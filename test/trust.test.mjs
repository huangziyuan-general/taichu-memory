// test/trust.test.mjs — P0/P1 信任层：时钟打标（回填显形）/ 并发写锁 /
// 认知出处 / 撤销-擦除-物理删除 / 推论 / 技能 / 索引块删除。
// 这些是「记忆系统值不值得信」的地基：每一条都由代码判定，不靠模型自觉。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../lib/dsh-entry.js';

function mockCtx() {
    const tools = [];
    const sections = [];
    return {
        ctx: {
            tools: { register: (t) => tools.push(t) },
            systemPrompt: { section: (s) => sections.push(s) },
            logger: { info: () => {}, warn: () => {} },
        },
        tools,
        sections,
    };
}
const toolOf = (tools, n) => tools.find((t) => t.name === n);
const DOC = '我们生产环境跑在 TKE 集群上，集群版本是 1.28。';
const SOURCE = 'session-7';

function setup(extra = {}) {
    const root = mkdtempSync(join(tmpdir(), 'taichu-trust-'));
    const { ctx, tools } = mockCtx();
    apply(ctx, { root, allowAsserted: false, ...extra });
    return {
        root,
        tools,
        index: toolOf(tools, 'taichu_index'),
        remember: toolOf(tools, 'taichu_remember'),
        brief: toolOf(tools, 'taichu_brief'),
        recall: toolOf(tools, 'taichu_recall'),
        cleanup: () => rmSync(root, { recursive: true, force: true }),
    };
}
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
async function seed(t) {
    await t.index.execute({ docs: JSON.stringify([{ source: SOURCE, anchor: 1, seq: 0, text: DOC, label: '部署' }]) });
}
const fact = (entity, key, value, quote = '生产环境跑在 TKE 集群上') => ({
    entity, key, value, source: SOURCE, quote,
});

test('时钟：写入带 rowId/clock/recordedTurn，回填旧轮次被标 backfilled', async () => {
    const t = setup();
    try {
        await seed(t);
        const a = await t.remember.execute({ action: 'facts', turn: 5, facts: JSON.stringify([fact('用户', '环境', 'TKE')]) });
        assert.equal(a.addedCount, 1);
        assert.match(a.added[0].rowId, /^F\d+-0$/);
        assert.equal(a.added[0].backfilled, undefined);
        const b = await t.remember.execute({
            action: 'facts', turn: 3,
            facts: JSON.stringify([fact('用户', '旧环境', 'K8s')]),
        });
        assert.equal(b.added[0].backfilled, true);
        assert.equal(b.added[0].recordedTurn, 5);
        const meta = readJson(join(t.root, 'meta.json'));
        assert.equal(meta.lastTurn, 5); // 回填不把时钟拉回去
        assert.ok(meta.clock >= 2);
    } finally {
        t.cleanup();
    }
});

test('strictTurns：回填历史锚点直接拒收（TURN_OUT_OF_ORDER）', async () => {
    const t = setup({ strictTurns: true });
    try {
        await seed(t);
        await t.remember.execute({ action: 'facts', turn: 5, facts: JSON.stringify([fact('用户', '环境', 'TKE')]) });
        await assert.rejects(
            () => t.remember.execute({ action: 'facts', turn: 3, facts: JSON.stringify([fact('用户', '旧环境', 'K8s')]) }),
            /TURN_OUT_OF_ORDER/,
        );
    } finally {
        t.cleanup();
    }
});

test('并发写：同一账本两路同时落账，行不丢（文件锁串行化）', async () => {
    const t = setup();
    try {
        await seed(t);
        await Promise.all([
            t.remember.execute({ action: 'facts', turn: 2, facts: JSON.stringify([fact('甲', 'k', '1')]) }),
            t.remember.execute({ action: 'facts', turn: 2, facts: JSON.stringify([fact('乙', 'k', '2')]) }),
        ]);
        const rows = readJson(join(t.root, 'facts.json'));
        assert.equal(rows.length, 2, '两条并发写入都必须留在账本里');
        const meta = readJson(join(t.root, 'meta.json'));
        assert.equal(meta.clock, 2);
    } finally {
        t.cleanup();
    }
});

test('认知出处：cognition 缺 source 直接拒收', async () => {
    const t = setup();
    try {
        await assert.rejects(
            () => t.remember.execute({ action: 'cognition', turn: 2, cognition: JSON.stringify([{ subject: 'agent', verb: 'knows', info: '用户的发布节奏' }]) }),
            /缺 source/,
        );
        const ok = await t.remember.execute({
            action: 'cognition', turn: 2,
            cognition: JSON.stringify([{ subject: 'agent', verb: 'knows', info: '用户的发布节奏', source: '会话记录' }]),
        });
        assert.equal(ok.addedCount, 1);
        assert.equal(ok.added[0].source, '会话记录');
    } finally {
        t.cleanup();
    }
});

test('forget：未确认拒绝；revoke 后简报不再出现且留审计；redact 擦除原文；purge 物理删除', async () => {
    const t = setup();
    try {
        await seed(t);
        const a = await t.remember.execute({ action: 'facts', turn: 2, facts: JSON.stringify([fact('用户', '环境', 'TKE')]) });
        const rowId = a.added[0].rowId;

        await assert.rejects(
            () => t.remember.execute({ action: 'forget', turn: 3, target: 'facts', rowId, reason: '用户要求删除' }),
            /confirmedByUser/,
        );

        await t.remember.execute({ action: 'forget', turn: 3, target: 'facts', rowId, reason: '用户要求删除该条', confirmedByUser: true });
        const brief = await t.brief.execute({ turn: 4 });
        assert.doesNotMatch(brief.text, /TKE/);
        const revs = readJson(join(t.root, 'revocations.json'));
        assert.equal(revs.length, 1);
        assert.equal(revs[0].mode, 'revoke');
        assert.equal(revs[0].rowId, rowId);

        // redact：保留骨架、抹掉内容
        const b = await t.remember.execute({ action: 'facts', turn: 2, facts: JSON.stringify([fact('用户', '口令', 'S3cr3t', '生产环境跑在 TKE 集群上')]) });
        await t.remember.execute({ action: 'forget', turn: 4, target: 'facts', rowId: b.added[0].rowId, forgetMode: 'redact', reason: '口令不得留存', confirmedByUser: true });
        const redacted = readJson(join(t.root, 'facts.json')).find((r) => r.rowId === b.added[0].rowId);
        assert.equal(redacted.value, '[已擦除]');
        assert.equal(redacted.erased, true);

        // purge：整行物理删除
        const c = await t.remember.execute({ action: 'facts', turn: 2, facts: JSON.stringify([fact('用户', '地址', '北京', '生产环境跑在 TKE 集群上')]) });
        await t.remember.execute({ action: 'forget', turn: 4, target: 'facts', rowId: c.added[0].rowId, forgetMode: 'purge', reason: '用户要求彻底删除', confirmedByUser: true });
        assert.equal(readJson(join(t.root, 'facts.json')).some((r) => r.rowId === c.added[0].rowId), false);
    } finally {
        t.cleanup();
    }
});

test('forget 模糊意图拒收：没有 rowId/match 不许删', async () => {
    const t = setup();
    try {
        await assert.rejects(
            () => t.remember.execute({ action: 'forget', turn: 2, target: 'facts', reason: '清空全部记忆', confirmedByUser: true }),
            /rowId 或 match/,
        );
        await assert.rejects(
            () => t.remember.execute({ action: 'forget', turn: 2, target: 'facts', rowId: 'F99-0', reason: '删一条不存在的', confirmedByUser: true }),
            /没有命中/,
        );
    } finally {
        t.cleanup();
    }
});

test('derive：推论从事实推出、进简报的推论段；前提断链进 rejected', async () => {
    const t = setup();
    try {
        await seed(t);
        await t.remember.execute({
            action: 'facts', turn: 2,
            facts: JSON.stringify([fact('团队', '在册名单', '甲、乙、丙', '生产环境跑在 TKE 集群上')]),
        });
        const d = await t.remember.execute({
            action: 'derive', turn: 3,
            derivations: JSON.stringify([{
                conclusion: { entity: '团队', key: '规模', value: '3人' },
                rule: '在册名单计数', premises: [{ entity: '团队', key: '在册名单' }],
            }]),
        });
        assert.equal(d.addedCount, 1);
        const brief = await t.brief.execute({ turn: 4 });
        assert.match(brief.text, /推论/);
        assert.match(brief.text, /规模: 3人/);

        const bad = await t.remember.execute({
            action: 'derive', turn: 4,
            derivations: JSON.stringify([{
                conclusion: { entity: '团队', key: '规模', value: '10人' },
                rule: '瞎猜', premises: [{ entity: '团队', key: '不存在的键' }],
            }]),
        });
        assert.equal(bad.addedCount, 0);
        assert.equal(bad.rejected.length, 1);
    } finally {
        t.cleanup();
    }
});

test('skill：程序性记忆落账并进简报技能段', async () => {
    const t = setup();
    try {
        const s = await t.remember.execute({
            action: 'skill', turn: 2,
            skill: JSON.stringify({
                name: '迁移压测', goal: '验证切换后延迟',
                steps: ['跑基线', '灌 2 倍流量', '比对 p99'], outcome: 'success', source: '会话记录',
            }),
        });
        assert.equal(s.skill.outcome, 'success');
        assert.match(s.skill.rowId, /^K\d+-0$/);
        const brief = await t.brief.execute({ turn: 3 });
        assert.match(brief.text, /已积累技能/);
        assert.match(brief.text, /迁移压测/);
    } finally {
        t.cleanup();
    }
});

test('forget chunks：按 source 删索引块（召回不再命中）', async () => {
    const t = setup();
    try {
        await t.index.execute({ docs: JSON.stringify([
            { source: SOURCE, anchor: 1, seq: 0, text: DOC },
            { source: SOURCE, anchor: 2, seq: 0, text: '集群版本是 1.28，节点池两种规格。' },
        ]) });
        const r = await t.remember.execute({
            action: 'forget', turn: 2, target: 'chunks', source: SOURCE,
            reason: '用户要求删除来源原文', confirmedByUser: true,
        });
        assert.equal(r.removed, 2);
        const hits = await t.recall.execute({ q: 'TKE 集群版本', upto: 3 });
        assert.equal(hits.hits.length, 0);
    } finally {
        t.cleanup();
    }
});
test('entities extract：别名候选带证据、只提示不落账', async () => {
    const t = setup();
    const ents = toolOf(t.tools, 'taichu_entities');
    try {
        await t.index.execute({ docs: JSON.stringify([{ source: SOURCE, anchor: 1, seq: 0, text: '用户（user）要求今天把部署（deploy）流程记下来。' }]) });
        const r = await ents.execute({ extract: true });
        assert.equal(r.degraded, false);
        const byAlias = new Map(r.candidates.map((c) => [c.alias, c]));
        assert.equal(byAlias.get('user').canonical, '用户');
        assert.equal(byAlias.get('deploy').canonical, '部署');
        assert.equal(byAlias.get('user').evidence.source, SOURCE);
        assert.match(byAlias.get('user').evidence.quote, /用户（user）/);
        assert.equal(existsSync(join(t.root, 'ledger', 'aliases.json')), false, '候选不能落账');
    } finally {
        t.cleanup();
    }
});
