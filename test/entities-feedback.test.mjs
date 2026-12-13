// test/entities-feedback.test.mjs — 实体图（别名归一并成边）与检索反馈（用过的升、判错的降）。
// 两者都是「派生视图 + 确定性重排」：不改写账本，错的合并/排序都能被推翻。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../lib/dsh-entry.js';
import { buildGraph, resolveEntity, aliasTarget } from '../lib/entities.js';
import { makeFeedbackRow, sourceScores, feedbackDigest } from '../lib/feedback.js';

function mockCtx() {
    const tools = [];
    return {
        ctx: {
            tools: { register: (t) => tools.push(t) },
            systemPrompt: { section: () => {} },
            logger: { info: () => {}, warn: () => {} },
        },
        tools,
    };
}
const toolOf = (tools, n) => tools.find((t) => t.name === n);
const DOC = '我们生产环境跑在 TKE 集群上，集群版本是 1.28。';

function setup() {
    const root = mkdtempSync(join(tmpdir(), 'taichu-graph-'));
    const { ctx, tools } = mockCtx();
    apply(ctx, { root, allowAsserted: false });
    return {
        root,
        tools,
        index: toolOf(tools, 'taichu_index'),
        remember: toolOf(tools, 'taichu_remember'),
        recall: toolOf(tools, 'taichu_recall'),
        entities: toolOf(tools, 'taichu_entities'),
        cleanup: () => rmSync(root, { recursive: true, force: true }),
    };
}
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

test('别名解析：链式解析、环不死循环、后登记覆盖', () => {
    const rows = [
        { alias: 'user', canonical: '用户', turn: 1 },
        { alias: 'U', canonical: 'user', turn: 2 },
    ];
    assert.equal(resolveEntity('U', rows), '用户');
    assert.equal(resolveEntity('用户', rows), '用户');
    assert.equal(aliasTarget('user', rows), '用户');
    // 环：a→b, b→a —— 最多 3 跳就停，不死循环
    const cyc = [{ alias: 'a', canonical: 'b' }, { alias: 'b', canonical: 'a' }];
    assert.equal(typeof resolveEntity('a', cyc), 'string');
});

test('建图：别名归并成单节点、来源共现成边、推论前提成边、as-of 截断', () => {
    const facts = [
        { turn: 2, entity: '用户', key: '环境', value: 'TKE', evidence: { source: 's1' } },
        { turn: 4, entity: 'user', key: '版本', value: '1.28', evidence: { source: 's1' } },
        { turn: 9, entity: '用户', key: '迁移', value: '已完成', evidence: { source: 's2' } },
    ];
    const derivations = [{
        turn: 5, id: 'D1',
        conclusion: { entity: '迁移', key: '紧迫度', value: '高' },
        premises: [{ entity: '用户', key: '环境' }],
    }];
    const aliasRows = [{ alias: 'user', canonical: '用户', turn: 1 }];
    const g = buildGraph({ facts, derivations, aliasRows });
    const user = g.nodes.find((n) => n.id === '用户');
    assert.equal(user.facts, 3); // 用户×2 + user 归并成同一节点
    assert.deepEqual(user.aliases, ['user']);
    assert.ok(g.nodes.some((n) => n.id === '迁移' && n.derivations === 1));
    // 同一来源 s1 里的两个实体 → 共现边（用户 与 迁移 都在 s1？否——s1 只有用户；推论给用户↔迁移边）
    assert.ok(g.edges.some((e) => (e.a === '用户' && e.b === '迁移' && e.kinds.includes('derivation'))));
    // as-of 第 6 轮：第 9 轮那条不在图里
    const early = buildGraph({ facts, derivations, aliasRows, turn: 6 });
    assert.ok(!early.edges.some((e) => e.lastTurn === 9));
    // 边权重来自同来源共现：再补一条同来源 s2 的认知
    const g2 = buildGraph({ facts, cognition: [{ turn: 9, subject: '迁移', source: 's1' }], aliasRows });
    assert.equal(g2.edges.length, 1);
    assert.deepEqual(g2.edges[0].kinds, ['source']);
});

test('反馈规整：缺 source / 非法 verdict / 空列表都拒绝', () => {
    assert.throws(() => makeFeedbackRow({ hits: [] }), /至少要给一条/);
    assert.throws(() => makeFeedbackRow({ hits: [{ source: 's', verdict: 'good' }] }), /verdict 必须是/);
    assert.throws(() => makeFeedbackRow({ hits: [{ verdict: 'used' }] }), /缺 source/);
    const row = makeFeedbackRow({ turn: 3, now: 't', query: '部署', hits: [{ source: 's1', verdict: 'used' }] });
    assert.equal(row.hits[0].verdict, 'used');
});

test('反馈权重：判错降权、用过的升权，封顶 ±0.24', () => {
    const rows = [
        { hits: [{ source: 'a', verdict: 'wrong' }, { source: 'a', verdict: 'wrong' }, { source: 'a', verdict: 'wrong' }] },
        { hits: [{ source: 'b', verdict: 'used' }, { source: 'b', verdict: 'used' }] },
    ];
    const stats = sourceScores(rows);
    assert.equal(stats.get('a').adjust, -0.24);
    assert.equal(stats.get('b').adjust, 0.12);
    assert.match(feedbackDigest(rows)[0], /a: 用过 0 次 \/ 判错 3 次/);
});

test('插件内：登记别名后实体图合并、原样回读', async () => {
    const t = setup();
    try {
        await t.index.execute({ docs: JSON.stringify([
            { source: 's1', anchor: 1, seq: 0, text: DOC },
            { source: 's2', anchor: 2, seq: 0, text: '用户要求周五前给出迁移方案。' },
        ]) });
        await t.remember.execute({ action: 'facts', turn: 2, facts: JSON.stringify([
            { entity: '用户', key: '环境', value: 'TKE', source: 's1', quote: '生产环境跑在 TKE 集群上' },
            { entity: 'user', key: '版本', value: '1.28', source: 's1', quote: '集群版本是 1.28' },
        ]) });
        await t.remember.execute({ action: 'alias', turn: 3, aliases: JSON.stringify([{ alias: 'user', canonical: '用户' }]) });
        const g = await t.entities.execute({});
        assert.equal(g.nodes.find((n) => n.id === '用户').facts, 2);
        // 冲突别名必须显式 replace
        await assert.rejects(t.remember.execute({ action: 'alias', turn: 4, aliases: JSON.stringify([{ alias: 'user', canonical: '团队' }]) }), /replace=true/);
        await t.remember.execute({ action: 'alias', turn: 4, replace: true, aliases: JSON.stringify([{ alias: 'user', canonical: '团队' }]) });
        assert.equal(readJson(join(t.root, 'aliases.json')).length, 2); // 历史留痕，后登记的生效
        const g2 = await t.entities.execute({});
        assert.equal(g2.nodes.find((n) => n.id === '团队').facts, 1);
    } finally { t.cleanup(); }
});

test('插件内：feedback 落账后召回重排——判错的来源退到后面，trust 可见', async () => {
    const t = setup();
    try {
        await t.index.execute({ docs: JSON.stringify([
            { source: 'bad-src', anchor: 1, seq: 0, text: '部署环境是 TKE 集群，旧文档。' },
            { source: 'good-src', anchor: 1, seq: 0, text: '部署环境是 TKE 集群，新文档。' },
        ]) });
        const before = await t.recall.execute({ q: '部署环境 TKE', limit: 5 });
        assert.equal(before.hits.length, 2);
        await t.remember.execute({
            action: 'feedback', turn: 5, query: '部署环境 TKE',
            feedback: JSON.stringify([{ source: 'bad-src', anchor: 1, verdict: 'wrong', note: '过期文档' }]),
        });
        const after = await t.recall.execute({ q: '部署环境 TKE', limit: 5 });
        assert.equal(after.hits[0].source, 'good-src');
        const bad = after.hits.find((h) => h.source === 'bad-src');
        assert.equal(bad.trust.wrong, 1);
    } finally { t.cleanup(); }
});