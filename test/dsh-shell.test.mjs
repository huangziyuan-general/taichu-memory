// test/dsh-shell.test.mjs — DSH 插件壳全链路（mock ctx，宿主包缺席走垫片路径）。
// 覆盖：装配注册 / 索引→证据闸闭环 / 冲突闸 / 认知转变 / 承诺状态机 / 时点召回 / 简报 / 持久化。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { apply, name, inject, Config } from '../lib/dsh-entry.js';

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

const SOURCE = 'session-42';
const DOC = '用户说：我们生产环境跑在 TKE 集群上，集群版本是 1.28。';

test('装配：name/inject/Config 形状 + 5 工具 + 1 系统提示段', () => {
    assert.equal(name, 'taichu-memory');
    assert.deepEqual(inject, ['tools', 'systemPrompt']);
    assert.ok(Config !== undefined && Config !== null); // 宿主内是真 schemastery，库路径是壳

    const { ctx, tools, sections } = mockCtx();
    apply(ctx, { root: join(tmpdir(), `taichu-shape-${Date.now()}`) });
    assert.deepEqual(tools.map((t) => t.name).sort(),
        ['taichu_brief', 'taichu_deliberate', 'taichu_entities', 'taichu_index', 'taichu_recall', 'taichu_remember']);
    assert.equal(sections.length, 1);
    assert.equal(sections[0].name, 'tool:taichu-memory');
});

test('全链路：index → facts 证据闸 → 冲突闸 → 认知 → 承诺 → 召回 upto → 简报', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-shell-'));
    try {
        const { ctx, tools } = mockCtx();
        apply(ctx, { root, budgetChars: 6000, limit: 8, minHitRatio: 0.25, allowAsserted: false });
        const index = toolOf(tools, 'taichu_index');
        const remember = toolOf(tools, 'taichu_remember');
        const recall = toolOf(tools, 'taichu_recall');
        const brief = toolOf(tools, 'taichu_brief');

        // ① 索引来源块
        const ins = await index.execute({ docs: JSON.stringify([
            { source: SOURCE, anchor: 3, seq: 0, label: '部署环境', text: DOC },
            { source: SOURCE, anchor: 5, seq: 0, label: '工期', text: '用户要求周五之前给出迁移方案。' },
        ]) });
        assert.equal(ins.degraded, false);
        assert.equal(ins.added, 2);

        // ② facts：quote 逐字命中 → 落账；改写转述 → 拒收（fail-closed）
        const ok1 = await remember.execute({ action: 'facts', turn: 4, facts: JSON.stringify([
            { entity: '用户', key: '生产环境', value: 'TKE', source: SOURCE, quote: '生产环境跑在 TKE 集群上' },
        ]) });
        assert.equal(ok1.addedCount, 1);
        assert.deepEqual(ok1.rejected, []);
        const onDisk1 = JSON.parse(readFileSync(join(root, 'facts.json'), 'utf8'));
        assert.equal(onDisk1.length, 1);

        const bad = await remember.execute({ action: 'facts', turn: 5, facts: JSON.stringify([
            { entity: '用户', key: '集群版本', value: '1.30', source: SOURCE, quote: '集群版本是 1.30（凭印象改写的）' },
        ]) });
        assert.equal(bad.addedCount, 0);
        assert.equal(bad.rejected.length, 1);
        assert.match(bad.rejected[0].reason, /逐字找不到|证据/);
        const onDisk2 = JSON.parse(readFileSync(join(root, 'facts.json'), 'utf8'));
        assert.equal(onDisk2.length, 1); // 拒收行不落账

        // asserted 默认禁用——模型不许绕证据闸
        await assert.rejects(
            () => remember.execute({ action: 'facts', turn: 6, facts: JSON.stringify([
                { entity: '用户', key: '口味', value: '清淡', asserted: true, source: SOURCE },
            ]) }),
            /人工裁决权/,
        );

        // ③ 冲突闸：同锚改值拒绝
        const conflict = await remember.execute({ action: 'facts', turn: 4, facts: JSON.stringify([
            { entity: '用户', key: '生产环境', value: 'ACK', source: SOURCE, quote: '生产环境跑在 TKE 集群上' },
        ]) });
        assert.equal(conflict.conflicts.length, 1);
        assert.match(conflict.conflicts[0].reason, /同一时间锚/);

        // ④ 认知转变：doesNotKnow → knows 顶掉
        await remember.execute({ action: 'cognition', turn: 6, cognition: JSON.stringify([
            { subject: 'agent', verb: 'doesNotKnow', info: '用户的发布节奏', source: '会话记录' },
        ]) });
        await remember.execute({ action: 'cognition', turn: 9, cognition: JSON.stringify([
            { subject: 'agent', verb: 'knows', info: '用户的发布节奏', source: '会话记录' },
        ]) });

        // ⑤ 承诺：立约 → 超期 → 结算
        const p = await remember.execute({ action: 'pledge_setup', turn: 5, subject: 'agent', statement: '给出迁移方案', dueTurn: 8 });
        assert.equal(p.id, 'P1');
        const b1 = await brief.execute({ turn: 12 });
        assert.match(b1.text, /超期承诺/);
        await remember.execute({ action: 'pledge_settle', turn: 12, id: 'P1', status: 'fulfilled', note: '已交付' });
        const b2 = await brief.execute({ turn: 13 });
        assert.doesNotMatch(b2.text, /超期承诺/);

        // ⑥ 召回 + 时点闸门：upto=4 看不到第 5 轮才存的工期块
        const r1 = await recall.execute({ q: '迁移方案什么时候给' });
        assert.equal(r1.degraded, false);
        assert.ok(r1.hits.some((h) => h.anchor === 5));
        const r2 = await recall.execute({ q: '迁移方案什么时候给', upto: 4 });
        assert.ok(r2.hits.every((h) => h.anchor <= 4));

        // ⑦ 简报整包：事实/认知/召回齐全
        const b3 = await brief.execute({ turn: 14, query: '生产环境' });
        assert.match(b3.text, /生产环境/);
        assert.ok(b3.usedChars > 0 && b3.usedChars <= 6000);

        // ⑧ 换一个 mock ctx 同 root 重挂：账本持久（跨会话）
        const again = mockCtx();
        apply(again.ctx, { root });
        const briefAgain = toolOf(again.tools, 'taichu_brief');
        const b4 = await briefAgain.execute({ turn: 15 });
        assert.match(b4.text, /TKE/);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('参数纪律：未知字段拒收 / turn 非法拒收 / 坏 JSON 报人话', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-args-'));
    try {
        const { ctx, tools } = mockCtx();
        apply(ctx, { root });
        const remember = toolOf(tools, 'taichu_remember');
        const index = toolOf(tools, 'taichu_index');

        const rejectsSync = (fn, re) => assert.rejects(async () => fn(), re);
        await rejectsSync(() => remember.execute({ action: 'facts', turn: 1, facts: '[]', bogus: 1 }), /未知字段/);
        // 真 dsh-tools 在 execute 前硬校验必填（missing required property）；垫片路径报「turn 必填」
        await rejectsSync(() => remember.execute({ action: 'facts', facts: '[]' }), /turn 必填|missing required property/);
        await rejectsSync(() => index.execute({ docs: '{not json' }), /不是合法 JSON/);
        await rejectsSync(() => index.execute({ docs: '{"a":1}' }), /顶层必须是 JSON 数组/);
        const emptyIdx = await remember.execute({ action: 'facts', turn: 1, facts: JSON.stringify([
            { entity: 'a', key: 'b', value: 'c', source: SOURCE, quote: 'q' },
        ]) });
        assert.equal(emptyIdx.addedCount, 0);
        assert.match(emptyIdx.rejected[0].reason, /还没进索引/); // 空索引：来源不可验 → 拒（fail-closed）
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

// ── v0.4.0：embedding opt-in（工具层全链路，真 HTTP 端到端）────────────────────

/** 本地起一个 OpenAI 兼容 /embeddings 端点。mode='ok' 按语义 mock；'500' 恒报错。 */
async function mockEmbeddingServer(mode = 'ok') {
    const server = createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            if (mode === '500') { res.writeHead(500); res.end('boom'); return; }
            const parsed = JSON.parse(body);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
                data: parsed.input.map((t) => ({
                    index: parsed.input.indexOf(t),
                    embedding: /上新|灰度|影子库|新规/.test(t) ? [0, 1, 0] : (/备份|回滚/.test(t) ? [0, 0, 1] : [1, 0, 0]),
                })),
            }));
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { server, port: server.address().port, close: () => new Promise((r) => server.close(r)) };
}

test('embedding fail-fast：enabled 但缺 baseUrl/model → 挂载直接抛', () => {
    const { ctx } = mockCtx();
    assert.throws(() => apply(ctx, { root: join(tmpdir(), `taichu-emb-${Date.now()}`), embeddingEnabled: true, embeddingModel: 'm1' }), /embeddingBaseUrl/);
    const { ctx: ctx2 } = mockCtx();
    assert.throws(() => apply(ctx2, { root: join(tmpdir(), `taichu-emb2-${Date.now()}`), embeddingEnabled: true, embeddingBaseUrl: 'https://x/v1' }), /embeddingModel/);
    // 关闭时其它键忽略、不抛
    const { ctx: ctx3 } = mockCtx();
    apply(ctx3, { root: join(tmpdir(), `taichu-emb3-${Date.now()}`), embeddingEnabled: false, embeddingModel: 'm1' });
});

test('embedding 全链路：index 补向量 → recall hybrid 救词法盲区 → 模式如实上报', async () => {
    const ep = await mockEmbeddingServer('ok');
    const root = mkdtempSync(join(tmpdir(), 'taichu-hybrid-'));
    try {
        const { ctx, tools } = mockCtx();
        apply(ctx, {
            root,
            embeddingEnabled: true,
            embeddingBaseUrl: `http://127.0.0.1:${ep.port}/v1`,
            embeddingApiKey: 'test-key',
            embeddingModel: 'mock-emb',
        });
        const index = toolOf(tools, 'taichu_index');
        const recall = toolOf(tools, 'taichu_recall');

        await index.execute({ docs: JSON.stringify([
            { source: 's', anchor: 1, seq: 0, text: '迁移方案定了用 DTS 同步，周五之前完成。' },
            { source: 's', anchor: 8, seq: 0, label: '教训-复盘新规', text: '复盘会上定了一条新规：以后每次改索引，必须先在影子库跑半小时，再上灰度环境。' },
        ]) });
        // index 返回 embedding 计数：两块都嵌了
        const ins2 = await index.execute({ docs: JSON.stringify([
            { source: 's', anchor: 1, seq: 0, text: '迁移方案定了用 DTS 同步，周五之前完成。' },
        ]) });
        assert.equal(ins2.embedding.degraded, false);
        assert.equal(ins2.embedding.embedded, 0); // 未变 → 增量跳过
        assert.equal(ins2.embedding.skipped, 2);

        // q10 同款词法盲区：hybrid 捞回 anchor 8
        const r = await recall.execute({ q: '上新流程是怎么规定的' });
        assert.equal(r.mode, 'hybrid');
        assert.equal(r.degraded, false);
        assert.ok(r.hits.some((h) => h.anchor === 8), '词法盲区候选必须被向量榜救回');

        // 正常词法查询不受影响，且带 sim
        const r2 = await recall.execute({ q: '迁移方案' });
        assert.equal(r2.mode, 'hybrid');
        assert.equal(r2.hits[0].anchor, 1);
        assert.ok(r2.hits[0].sim > 0.999);
    } finally {
        await ep.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test('embedding 降级：端点 500 → 词法兜底 + degraded 上报，绝不吞错', async () => {
    const ep = await mockEmbeddingServer('500');
    const root = mkdtempSync(join(tmpdir(), 'taichu-emb-deg-'));
    try {
        const { ctx, tools } = mockCtx();
        apply(ctx, {
            root,
            embeddingEnabled: true,
            embeddingBaseUrl: `http://127.0.0.1:${ep.port}/v1`,
            embeddingApiKey: 'k',
            embeddingModel: 'm',
        });
        const index = toolOf(tools, 'taichu_index');
        const recall = toolOf(tools, 'taichu_recall');
        await index.execute({ docs: JSON.stringify([
            { source: 's', anchor: 1, seq: 0, text: '迁移方案定了用 DTS 同步。' },
        ]) });
        const ins = await index.execute({ docs: JSON.stringify([
            { source: 's', anchor: 2, seq: 0, text: '备份窗口定在凌晨两点。' },
        ]) });
        assert.equal(ins.embedding.degraded, true); // 嵌不上如实报，词法索引不受影响
        assert.match(ins.embedding.reason, /HTTP 500/);

        const r = await recall.execute({ q: '迁移方案' });
        assert.equal(r.mode, 'hybrid');
        assert.equal(r.degraded, true); // 查询向量拿不到 → 降级词法且上报
        assert.match(r.reason, /HTTP 500/);
        assert.ok(r.hits.some((h) => h.anchor === 1)); // 词法兜底照常出结果
    } finally {
        await ep.close();
        rmSync(root, { recursive: true, force: true });
    }
});
