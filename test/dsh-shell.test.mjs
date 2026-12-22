// test/dsh-shell.test.mjs — DSH 插件壳全链路（mock ctx，宿主包缺席走垫片路径）。
// 覆盖：装配注册 / 索引→证据闸闭环 / 冲突闸 / 认知转变 / 承诺状态机 / 时点召回 / 简报 / 持久化。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync, chmodSync, statSync } from 'node:fs';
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

test('装配：name/inject/Config 形状 + 7 工具 + 1 系统提示段', () => {
    assert.equal(name, 'taichu-memory');
    assert.deepEqual(inject, ['tools', 'systemPrompt']);
    assert.ok(Config !== undefined && Config !== null); // 宿主内是真 schemastery，库路径是壳

    const { ctx, tools, sections } = mockCtx();
    apply(ctx, { root: join(tmpdir(), `taichu-shape-${Date.now()}`) });
    assert.deepEqual(tools.map((t) => t.name).sort(),
        ['taichu_brief', 'taichu_deliberate', 'taichu_entities', 'taichu_facts', 'taichu_index', 'taichu_recall', 'taichu_remember']);
    assert.equal(sections.length, 1);
    assert.equal(sections[0].name, 'tool:taichu-memory');
});

// root 目录权限（R6 收口）：新建目录 0o700；**已存在目录一个位都不动**——
// 用户可能有意设 0o755 给备份进程/其他账号读，每次启动静默 chmod 回 0o700 是破坏性行为。
test('root 目录权限：新建 0o700，已存在目录不被静默改权', () => {
    const existing = mkdtempSync(join(tmpdir(), 'taichu-perm-exist-'));
    chmodSync(existing, 0o755); // 用户有意放宽的目录
    apply(mockCtx().ctx, { root: existing });
    assert.equal(statSync(existing).mode & 0o777, 0o755, '已存在目录权限必须原样保留');

    const fresh = join(tmpdir(), `taichu-perm-new-${Date.now()}`);
    try {
        apply(mockCtx().ctx, { root: fresh });
        assert.equal(statSync(fresh).mode & 0o777, 0o700, '新建目录收紧到 0o700');
    } finally {
        rmSync(fresh, { recursive: true, force: true });
    }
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

test('跨会话轮号翻译：新会话从第 1 轮写入仍然生效（不再被旧会话大 turn 压住）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-xsession-'));
    try {
        const { ctx, tools } = mockCtx();
        apply(ctx, { root, budgetChars: 6000, allowAsserted: false });
        const index = toolOf(tools, 'taichu_index');
        const remember = toolOf(tools, 'taichu_remember');
        const brief = toolOf(tools, 'taichu_brief');
        const factsTool = toolOf(tools, 'taichu_facts');
        const s1 = { agent: { session: { id: 's1' } } };
        const s2 = { agent: { session: { id: 's2' } } };

        await index.execute({ docs: JSON.stringify([
            { source: 's1', anchor: 5, seq: 0, text: '用户说：生产环境跑在 TKE 集群上。' },
            { source: 's2', anchor: 1, seq: 0, text: '用户说：生产环境改成 EKS 了。' },
        ]) });

        // 会话 1：第 5 轮
        const a = await remember.execute({ action: 'facts', turn: 5, facts: JSON.stringify([
            { entity: '用户', key: '生产环境', value: 'TKE', source: 's1', quote: '生产环境跑在 TKE 集群上' },
        ]) }, s1);
        assert.equal(a.turn, 5);

        // 会话 2：模型从第 1 轮重新数 → 账本翻译成第 6 轮（全局单调），且不算补录
        const b = await remember.execute({ action: 'facts', turn: 1, facts: JSON.stringify([
            { entity: '用户', key: '生产环境', value: 'EKS', source: 's2', quote: '生产环境改成 EKS 了' },
        ]) }, s2);
        assert.equal(b.turn, 6);
        assert.equal(b.sessionTurn, 1);
        assert.equal(b.added[0].backfilled, undefined);

        // 读数路径 ①：当前最新值必须是新会话写入的 EKS（修复前会被 TKE@5 压住）
        const cur = await factsTool.execute({ entity: '用户', key: '生产环境' });
        assert.equal(cur.rows.length, 1);
        assert.equal(cur.rows[0].value, 'EKS');
        // 读数路径 ②：时点重放第 5 轮仍是旧值（新写入没有污染过去）
        const old = await factsTool.execute({ entity: '用户', key: '生产环境', asOf: 5 });
        assert.equal(old.rows[0].value, 'TKE');
        // 读数路径 ③：简报同口径
        const br = await brief.execute({ turn: 6 });
        assert.match(br.text, /EKS/);

        // dueTurn 同基准平移：会话 2 说「第 3 轮到」→ 账本第 8 轮（相对期限不变）
        const p = await remember.execute({ action: 'pledge_setup', turn: 2, subject: 'agent', statement: '给出迁移方案', dueTurn: 3 }, s2);
        assert.equal(p.turn, 7);
        assert.equal(p.dueTurn, 8);
        assert.equal(p.sessionDueTurn, 3);
        assert.deepEqual(p.overdueNow, []); // 立约时不应立刻判超期

        // 读路径同样翻译：会话 2 第 1 轮拿简报 = 账本第 6 轮（看得见本会话刚写的 EKS）
        const br2 = await brief.execute({ turn: 1 }, s2);
        assert.equal(br2.currentTurn, 6);
        assert.match(br2.text, /EKS/);
        // 时点查询同样翻译：会话 2 第 2 轮 = 账本第 7 轮 → 已包含会话 2 第 1 轮写入
        const asOfShort = await factsTool.execute({ entity: '用户', key: '生产环境', asOf: 2 }, s2);
        assert.equal(asOfShort.rows[0].value, 'EKS');
        // 会话 2 第 4 轮 = 账本第 9 轮 → 承诺（第 8 轮到期）已超期
        const brOverdue = await brief.execute({ turn: 4 }, s2);
        assert.match(brOverdue.text, /超期承诺/);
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

test('召回遗忘曲线：给 turn 时旧块按新近度退后（anchor 是索引侧序号）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-decay-'));
    try {
        const { ctx, tools } = mockCtx();
        // 半衰期 1：anchor 1 与 anchor 10 的权重差 0.5^9，足以压过同文案的 bm25 差异
        apply(ctx, { root, decayHalfLifeTurns: 1, autoRecall: false });
        const index = toolOf(tools, 'taichu_index');
        const recall = toolOf(tools, 'taichu_recall');
        await index.execute({ docs: JSON.stringify([
            { source: 's', anchor: 1, seq: 0, text: '迁移方案定了用 DTS 同步。' },
            { source: 's', anchor: 10, seq: 0, text: '迁移方案定了用 DTS 同步。' },
        ]) });

        const noTurn = await recall.execute({ q: '迁移方案 DTS' });
        assert.ok(noTurn.hits.every((h) => h.recency === undefined)); // 不给轮号 = 不衰减

        const withTurn = await recall.execute({ q: '迁移方案 DTS', turn: 10 });
        assert.equal(withTurn.hits[0].anchor, 10);
        const old = withTurn.hits.find((h) => h.anchor === 1);
        assert.ok(old !== undefined && old.recency < 0.1, `旧块新近度应很低：${old?.recency}`);
        // 注意力只影响排序，命中集合不缩水
        assert.equal(withTurn.hits.length, noTurn.hits.length);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

// ── 学习闭环（v0.15.0）：pledge_settle 违约 → 教训自动进候选池 ─────────────
test('pledge_settle：违约自动产教训候选（pending 池），准时兑现不沉淀', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-learning-'));
    try {
        const { ctx, tools } = mockCtx();
        apply(ctx, { root });
        const remember = toolOf(tools, 'taichu_remember');
        const index = toolOf(tools, 'taichu_index');

        // 立两条承诺：一条违约、一条准时兑现
        await remember.execute({ action: 'pledge_setup', turn: 1, subject: 'agent', statement: '压测', dueTurn: 5 });
        await remember.execute({ action: 'pledge_setup', turn: 1, subject: 'agent', statement: '交付报告', dueTurn: 9 });

        // 违约结算 → 教训候选进池（pending，不进召回/简报）
        const broken = await remember.execute({ action: 'pledge_settle', turn: 5, id: 'P1', status: 'broken', note: '影子库未建，压测无法进行' });
        assert.equal(broken.lesson !== null, true);
        const cands = JSON.parse(readFileSync(join(root, 'candidates.json'), 'utf8'));
        assert.equal(cands.length, 1);
        assert.equal(cands[0].status, 'pending');
        assert.equal(cands[0].kind, 'fact');
        assert.equal(cands[0].entity, '教训');
        assert.match(cands[0].value, /影子库未建/); // 结算注记进了教训正文
        // 教训候选的 source 是结算记录（证据闸在 accept 时回核索引）
        assert.match(cands[0].evidence.source, /^settlement:/);

        // 准时兑现 → 不沉淀（无教训噪声）
        const ok = await remember.execute({ action: 'pledge_settle', turn: 7, id: 'P2', status: 'fulfilled' });
        assert.equal(ok.lesson, null);
        const cands2 = JSON.parse(readFileSync(join(root, 'candidates.json'), 'utf8'));
        assert.equal(cands2.length, 1); // 仍只有一条（P2 没进池）

        // facts 账本必须仍为空——教训没有直接落账（只进候选池）；没写过事实时文件不存在也合法
        const factPath = join(root, 'facts.json');
        const factsOnDisk = existsSync(factPath) ? JSON.parse(readFileSync(factPath, 'utf8')) : [];
        assert.deepEqual(factsOnDisk, []);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

// ── 常设问题页（v0.16.0）：page 登记 / pages 读时渲染（派生视图不落答案）────
test('page/pages：常设问题页登记与读时渲染（需开 pagesEnabled，默认关）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-pages-'));
    try {
        const { ctx, tools } = mockCtx();
        apply(ctx, { root, pagesEnabled: true });
        const remember = toolOf(tools, 'taichu_remember');

        // 落一条事实（quote 逐字命中索引原文——先 index 再 facts，证据闸闭环）
        const index = toolOf(tools, 'taichu_index');
        await index.execute({ docs: JSON.stringify([{ source: '会话', anchor: 1, seq: 0, text: '部署环境是 EKS。' }]) });
        await remember.execute({ action: 'facts', turn: 1, facts: JSON.stringify([
            { entity: '用户', key: '部署环境', value: 'EKS', source: '会话', quote: '部署环境是 EKS' },
        ]) });

        // 默认关：pagesEnabled 未开的壳不该有 page 动作（另起一个壳验证）
        const rootOff = mkdtempSync(join(tmpdir(), 'taichu-pages-off-'));
        const { ctx: ctxOff, tools: toolsOff } = mockCtx();
        apply(ctxOff, { root: rootOff }); // 默认 pagesEnabled=false
        const rememberOff = toolOf(toolsOff, 'taichu_remember');
        await assert.rejects(
            () => rememberOff.execute({ action: 'page', turn: 1, page: JSON.stringify({ question: 'x', recipe: { kind: 'facts' } }) }),
            /pagesEnabled/,
        );

        // 开：登记页
        const p1 = await remember.execute({ action: 'page', turn: 2, page: JSON.stringify({ question: '用户现在用什么部署环境？', recipe: { kind: 'facts', entity: '用户', keys: ['部署环境'] } }) });
        assert.equal(p1.id, 'PG1');
        const onDisk = JSON.parse(readFileSync(join(root, 'standing-pages.json'), 'utf8'));
        assert.equal(onDisk.length, 1);
        assert.equal(onDisk[0].question, '用户现在用什么部署环境？');

        // 读时渲染：答案来自账本（派生视图）
        const p2 = await remember.execute({ action: 'pages', turn: 3 });
        assert.equal(p2.pages, 1);
        const rendered = p2.rendered[0];
        assert.equal(rendered.asOf, 3);
        assert.ok(rendered.lines.some((l) => l.includes('EKS')), '确定性答案行带 EKS（读时现算）');
        assert.equal(rendered.prose, undefined); // LLM 未开：无拟稿，只有确定性行

        // 指定 pageId 渲染
        const p3 = await remember.execute({ action: 'pages', turn: 3, pageId: 'PG1' });
        assert.equal(p3.pages, 1);
        const miss = await remember.execute({ action: 'pages', turn: 3, pageId: 'PG99' });
        assert.equal(miss.pages, 0);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

// ── Memory Defense（v0.16.0）：写入前 PII 门三态（taichu_index 入口）──────────
test('piiPolicy：默认 off 直通；redact 脱敏入索引；block 拒收（写入前防线）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-pii-'));
    try {
        // 默认 off：原文直通（行为与 0.15.0 一致）
        const { ctx, tools } = mockCtx();
        apply(ctx, { root });
        const index = toolOf(tools, 'taichu_index');
        const dirty = [{ source: 's', anchor: 1, seq: 0, text: '部署 key sk-abcDEF1234567890abcdef 已轮换' }];
        const r1 = await index.execute({ docs: JSON.stringify(dirty) });
        assert.equal(r1.degraded, false);
        assert.equal(r1.added, 1);
        assert.equal(r1.pii, undefined); // off = 无 pii 注记

        // redact：命中脱敏入索引（原文一字不留）
        const root2 = mkdtempSync(join(tmpdir(), 'taichu-pii-redact-'));
        const { ctx: ctx2, tools: tools2 } = mockCtx();
        apply(ctx2, { root: root2, piiPolicy: 'redact' });
        const r2 = await toolOf(tools2, 'taichu_index').execute({ docs: JSON.stringify(dirty) });
        assert.equal(r2.added, 1);
        assert.equal(r2.pii.redacted, 1);
        assert.match(r2.pii.redactedSamples[0].patterns.join(','), /openai_key/);
        // 脱敏生效的验证走工具面：同 source 再 index 一次同文本，redact 计数不变（幂等指纹）
        // ——不读 index.db（SQLite），工具返回值是唯一可审计面

        // block：全部命中拒收
        const root3 = mkdtempSync(join(tmpdir(), 'taichu-pii-block-'));
        const { ctx: ctx3, tools: tools3 } = mockCtx();
        apply(ctx3, { root: root3, piiPolicy: 'block' });
        const r3 = await toolOf(tools3, 'taichu_index').execute({ docs: JSON.stringify(dirty) });
        assert.equal(r3.blocked, 1);
        assert.equal(r3.added, 0);
        assert.match(r3.pii, /PII/);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

// ── Memory Defense（v0.16.0）：remember 写入侧 PII 门（value/note/info/statement 自由文本）──
test('piiPolicy：remember 写入侧 value/info 命中 PII（block 拒收 / redact 脱敏 / off 直通）', async () => {
    const dirtyInfo = '用户手机号 13812345678 已更新';
    const root = mkdtempSync(join(tmpdir(), 'taichu-pii-remember-'));
    try {
        // off（默认）：自由文本直通，行为与 0.15.0 一致
        {
            const { ctx, tools } = mockCtx();
            apply(ctx, { root });
            const r = await toolOf(tools, 'taichu_remember').execute({
                action: 'cognition', turn: 1, cognition: JSON.stringify([{ subject: 'agent', verb: 'knows', info: dirtyInfo, source: 's' }]),
            });
            assert.equal(r.addedCount, 1);
            assert.equal(r.added[0].info, dirtyInfo, 'off 模式 info 原样入认知账');
        }
        // block：命中即拒收（抛出，账本不写入）
        {
            const { ctx, tools } = mockCtx();
            apply(ctx, { root, piiPolicy: 'block' });
            await assert.rejects(
                toolOf(tools, 'taichu_remember').execute({
                    action: 'cognition', turn: 1, cognition: JSON.stringify([{ subject: 'agent', verb: 'knows', info: dirtyInfo, source: 's' }]),
                }),
                /PII 门/,
            );
        }
        // redact：命中脱敏后入库（手机号换占位符，原文一字不留）
        {
            const { ctx, tools } = mockCtx();
            apply(ctx, { root, piiPolicy: 'redact' });
            const r = await toolOf(tools, 'taichu_remember').execute({
                action: 'cognition', turn: 1, cognition: JSON.stringify([{ subject: 'agent', verb: 'knows', info: dirtyInfo, source: 's' }]),
            });
            assert.equal(r.addedCount, 1);
            assert.match(r.added[0].info, /REDACTED:cn_phone/);
            assert.ok(!r.added[0].info.includes('13812345678'), 'redact 后原文手机号不得残留');
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
