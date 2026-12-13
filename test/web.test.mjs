// test/web.test.mjs — 面板节点半（lib/web.js）+ 客户端半契约（lib/client.js）。
//
// 节点半走真 HTTP 服务器（127.0.0.1 随机端口，真 fetch 全链路）；
// 客户端半是经典脚本，用 stub window/require 执行 factory 后验证装配契约。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createApiHandler, admissionCheck, PREFIX, FENCE_HEADER, writeJson, fail } from '../lib/web.js';
import { openIndex, upsertChunks } from '../lib/recall.js';

const FENCE = '1';

function mockReq({ host = 'localhost', origin = undefined, fence = FENCE, url = '/' } = {}) {
    const headers = { host };
    if (origin !== undefined) headers.origin = origin;
    if (fence !== null) headers[FENCE_HEADER] = fence; // fence: null = 不带（默认参数别用 undefined 触发）
    return { headers, url };
}

function mockRes() {
    const res = { statusCode: 0, headers: null, body: null };
    res.writeHead = (status, headers) => { res.statusCode = status; res.headers = headers; };
    res.end = (body) => { res.body = body; };
    return res;
}

test('admissionCheck：Host 白名单 / Origin / fence 三道闸', () => {
    const allowed = { allowedHosts: new Set(['localhost', '127.0.0.1']) };
    assert.equal(admissionCheck(mockReq(), allowed), undefined);                       // 全过
    assert.equal(admissionCheck(mockReq({ host: 'evil.example.com' }), allowed), 403); // rebinding
    assert.equal(admissionCheck(mockReq({ origin: 'https://evil.example.com' }), allowed), 403);
    assert.equal(admissionCheck(mockReq({ origin: 'not-a-url' }), allowed), 403);      // 畸形 Origin
    assert.equal(admissionCheck(mockReq({ fence: null }), allowed), 403);         // 缺 fence
    // 大写 Host 与带端口归一
    assert.equal(admissionCheck(mockReq({ host: 'LOCALHOST:3000' }), allowed), undefined);
});

// ── 全链路：临时 root + 真索引 + 真 HTTP 服务器 ────────────────────────────────

async function withServer(t, fn) {
    const root = mkdtempSync(join(tmpdir(), 'taichu-web-'));
    const handler = createApiHandler({
        root,
        version: '0.0.0-test',
        config: { minHitRatio: 0.25, embeddingEnabled: false, autoOpenPanel: true },
        getEmbedder: () => null,
        getIndex: async () => {
            const opened = await openIndex(join(root, 'index.db'));
            upsertChunks(opened.db, [
                { source: 's1', anchor: 1, seq: 0, text: '迁移方案定了用 DTS 同步，周五之前完成。' },
                { source: 's1', anchor: 8, seq: 0, label: '新规', text: '每次改索引必须先在影子库跑半小时再上灰度。' },
            ]);
            return opened;
        },
    });
    const server = createServer((req, res) => { handler(req, res); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    t.after(async () => { await new Promise((r) => server.close(r)); rmSync(root, { recursive: true, force: true }); });
    const get = async (action, params = {}, { headers = {} } = {}) => {
        const q = new URLSearchParams({ action, ...params });
        // 缺省恒带 fence（与面板 apiGet 同款）；不带 fence 的负例显式传 headers: { noFence: true }
        const finalHeaders = headers.noFence === true ? {} : { [FENCE_HEADER]: FENCE, ...headers };
        delete finalHeaders.noFence;
        const res = await fetch(`${base}${PREFIX}?${q}`, { headers: finalHeaders });
        return { status: res.status, body: await res.json() };
    };
    const req = async (method, action, { payload = {}, headers = {} } = {}) => {
        const finalHeaders = headers.noFence === true
            ? {}
            : { [FENCE_HEADER]: FENCE, 'content-type': 'application/json', ...headers };
        delete finalHeaders.noFence;
        const res = await fetch(`${base}${PREFIX}?action=${encodeURIComponent(action)}`, {
            method,
            headers: finalHeaders,
            body: method === 'GET' ? undefined : JSON.stringify(payload),
        });
        return { status: res.status, body: await res.json() };
    };
    const post = (action, payload = {}, opts = {}) => req('POST', action, { payload, ...opts });
    return fn(get, root, post, req);
}

async function seedLedgers(root) {
    writeFileSync(join(root, 'facts.json'), JSON.stringify([
        { turn: 2, now: 't2', entity: '用户', key: '部署环境', value: 'TKE', note: '', evidence: { kind: 'quote', source: 's1', quote: '迁移方案' } },
        { turn: 5, now: 't5', entity: '迁移', key: '方案', value: '影子库先行', note: '', evidence: { kind: 'quote', source: 's1', quote: '影子库' } },
    ]));
    writeFileSync(join(root, 'cognition.json'), JSON.stringify([
        { turn: 1, now: 't1', subject: 'agent', verb: 'doesNotKnow', info: '灰度流程' },
        { turn: 6, now: 't6', subject: 'agent', verb: 'knows', info: '灰度流程' },
    ]));
    writeFileSync(join(root, 'pledges.json'), JSON.stringify([
        { id: 'P1', subject: 'agent', action: '周五前交迁移报告', createdTurn: 3, dueTurn: 4, status: 'open', note: '' },
    ]));
}

test('web 全链路：overview / ledger / factsat / pledges / recall / eval / panel-config', async (t) => {
    await withServer(t, async (get, root) => {
        seedLedgers(root);

        // 未带 fence → 403（跨域 fetch 必须带）
        const noFence = await get('overview', {}, { headers: { noFence: true } });
        assert.equal(noFence.status, 403);

        // overview：三本账 + 索引 + 存储
        const ov = await get('overview');
        assert.equal(ov.body.ok, true);
        const v = ov.body.value;
        assert.equal(v.ledgers.facts.rows, 2);
        assert.equal(v.ledgers.pledges.open, 1);
        assert.equal(v.ledgers.pledges.overdue, 1); // P1 第4轮到期，当前轮 5/6 > 4
        assert.equal(v.currentTurn, 6);
        assert.equal(v.index.available, true);
        assert.equal(v.index.chunks, 2);
        assert.equal(v.index.mode, 'lexical');
        assert.equal(v.root, root);

        // revocations：撤销日志端点（空账本也必须有形状）
        const rv = await get('revocations');
        assert.equal(rv.body.ok, true);
        assert.equal(Array.isArray(rv.body.value.rows), true);
        assert.equal(typeof rv.body.value.summary.total, 'number');
        assert.ok(v.ledgers.revocations && Number.isInteger(v.ledgers.revocations.total));

        // entities：实体图（别名归一 + 共现边）
        const en = await get('entities');
        assert.equal(en.body.ok, true);
        assert.ok(en.body.value.nodes.some((n) => n.id === '用户' && n.facts >= 1));
        assert.equal(typeof en.body.value.stats.entities, 'number');

        // ledger：关键词过滤
        const lg = await get('ledger', { q: '部署环境' });
        assert.equal(lg.body.value.facts.length, 1);
        assert.equal(lg.body.value.facts[0].entity, '用户');

        // factsat：第 5 轮重放（as-of 含第 5 轮）——两条事实都在，未决 P1 在
        const fa = await get('factsat', { turn: '5' });
        assert.equal(fa.body.ok, true);
        assert.equal(fa.body.value.facts.length, 2);
        assert.ok(fa.body.value.facts.some((f) => f.entity === '用户'));
        assert.ok(fa.body.value.facts.some((f) => f.entity === '迁移' && f.value === '影子库先行'));
        assert.ok(fa.body.value.pledges.some((p) => p.id === 'P1'));

        // factsat：第 3 轮重放——第 5 轮的「影子库先行」还不存在（时点闸门）
        const fa3 = await get('factsat', { turn: '3' });
        assert.equal(fa3.body.value.facts.length, 1);
        assert.equal(fa3.body.value.facts[0].entity, '用户');

        // recall：词法命中
        const rc = await get('recall', { q: '影子库' });
        assert.equal(rc.body.value.mode, 'lexical');
        assert.ok(rc.body.value.hits.some((h) => h.anchor === 8));
        assert.ok(rc.body.value.rendered[0].includes('s1#'));

        // eval：随包题集，词法基线 10/11
        const ev = await get('eval');
        assert.equal(ev.body.value.available, true);
        assert.equal(ev.body.value.passed, 10);
        assert.equal(ev.body.value.total, 11);

        // panel-config
        const pc = await get('panel-config');
        assert.equal(pc.body.value.autoOpenPanel, true);
        assert.equal(pc.body.value.version, '0.0.0-test');

        // 未知 action → 404 人话
        const nf = await get('nope');
        assert.equal(nf.status, 404);
        assert.match(nf.body.error.message, /overview\/ledger/);
    });
});

// ── 面板写面：候选确认（唯一 POST 端点）──────────────────────────────────────

test('candidates 写面：采纳过证据闸 / 伪证据 409 / 拒绝 / 缺 fence 403 / 非 POST 405', async (t) => {
    await withServer(t, async (get, root, post, req) => {
        seedLedgers(root);
        writeFileSync(join(root, 'candidates.json'), JSON.stringify([
            {
                rowId: 'C2-0', kind: 'fact', status: 'pending', createdTurn: 2, ts: 't2',
                evidence: { source: 's1', quote: '迁移方案定了用 DTS 同步' },
                entity: '用户', key: '迁移工具', value: 'DTS', note: '',
            },
            {
                rowId: 'C2-1', kind: 'fact', status: 'pending', createdTurn: 2, ts: 't2',
                evidence: { source: 's1', quote: '这句原文里根本没有' },
                entity: '用户', key: '假事实', value: 'X', note: '',
            },
        ]));

        // 列表：pending + 计数
        const list = await get('candidates');
        assert.equal(list.body.ok, true);
        assert.equal(list.body.value.pending.length, 2);
        assert.equal(list.body.value.summary.pending, 2);

        // 采纳：过逐字证据闸 → 事实落账（带时钟打点）
        const acc = await post('candidates', { id: 'C2-0', action: 'accept' });
        assert.equal(acc.body.ok, true);
        assert.equal(acc.body.value.applied.kind, 'fact');
        assert.match(acc.body.value.applied.row.rowId, /^F\d+-\d+$/);
        const factsOnDisk = JSON.parse(readFileSync(join(root, 'facts.json'), 'utf8'));
        assert.equal(factsOnDisk.length, 3);
        assert.ok(factsOnDisk.some((f) => f.key === '迁移工具' && f.value === 'DTS'));

        // 伪证据：409，且账本不变（fail-closed）
        const bad = await post('candidates', { id: 'C2-1', action: 'accept' });
        assert.equal(bad.status, 409);
        assert.match(bad.body.error.message, /证据/);
        assert.equal(JSON.parse(readFileSync(join(root, 'facts.json'), 'utf8')).length, 3);

        // 拒绝：状态回写
        const rej = await post('candidates', { id: 'C2-1', action: 'reject' });
        assert.equal(rej.body.ok, true);
        assert.equal(rej.body.value.decided.status, 'rejected');
        const after = await get('candidates');
        assert.equal(after.body.value.summary.pending, 0);
        assert.equal(after.body.value.summary.accepted, 1);
        assert.equal(after.body.value.summary.rejected, 1);

        // 缺 fence：403（写面同样要过准入）
        const noFence = await post('candidates', { id: 'C2-0', action: 'accept' }, { headers: { noFence: true } });
        assert.equal(noFence.status, 403);

        // 已裁决不能重复裁决；未知 action / 缺 id → 400
        const again = await post('candidates', { id: 'C2-0', action: 'accept' });
        assert.equal(again.status, 400);
        const badAction = await post('candidates', { id: 'C2-0', action: 'maybe' });
        assert.equal(badAction.status, 400);
        const noId = await post('candidates', { action: 'accept' });
        assert.equal(noId.status, 400);

        // 写面只有 POST /candidates：PUT 一律 405
        const put = await req('PUT', 'candidates', { payload: { id: 'C2-0', action: 'accept' } });
        assert.equal(put.status, 405);

        // 超限请求体：413
        const huge = await post('candidates', { id: 'x', action: 'accept', pad: 'x'.repeat(70 * 1024) });
        assert.equal(huge.status, 413);
    });
});

// ── 客户端半契约：常量对账 + factory 执行 + apply 装配 ────────────────────────

test('client.js 契约：前缀/fence/版本与节点半、package.json 对账', () => {
    const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    assert.ok(code.includes('window.__ModuleLoader__.load'), '必须是经典脚本 factory 形态');
    assert.match(code, /id:\s*'taichu-memory'/);
    // 常量对账（防两端漂移）
    assert.match(code, new RegExp(`API_BASE = '${PREFIX}'`));
    assert.match(code, new RegExp(`FENCE = '${FENCE_HEADER}'`));
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.match(code, new RegExp(`PLUGIN_VERSION = '${pkg.version}'`));
});

test('client.js factory 执行 + apply 装配（stub React / 宿主 ctx）', async () => {
    const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    let loaded = null;
    const windowStub = { __ModuleLoader__: { load: (def) => { loaded = def; } } };
    new Function('window', code)(windowStub);
    assert.ok(loaded, '__ModuleLoader__.load 未被调用');

    const reactStub = {
        createElement: (type, props, ...children) => ({ type, props, children }),
        useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
        useEffect: () => {},
        useRef: () => ({ current: null }),
    };
    const exports = loaded.factory((name) => {
        if (name === 'react') return reactStub;
        throw new Error(`宿主模块表外的东西：${name}`);
    });
    assert.deepEqual(exports.inject, ['slots']);

    // mock 宿主 ctx：effect 立即执行；记录 slot inject / register 调用
    const registered = [];
    const ctx = {
        effect(fn) { fn(); return () => {}; },
        slots: {
            inject: (slot, fn) => { registered.push(['inject', slot]); fn(); },
            register: (o, component) => { registered.push([o.name, o]); return () => {}; },
        },
    };
    exports.apply(ctx);
    // 左侧导航项（sidebar.panellist 用 id dispatch）与主区面板（main 用 key 接收）必须同 ID
    const icon = registered.find((x) => Array.isArray(x) && x[0] === 'sidebar.panellist');
    const main = registered.find((x) => Array.isArray(x) && x[0] === 'main');
    assert.ok(icon, '左栏图标未注册');
    assert.ok(main, '主区面板未注册');
    assert.equal(icon[1].id, 'taichu-memory');
    assert.equal(main[1].key, 'taichu-memory');
    assert.ok(registered.some((x) => Array.isArray(x) && x[0] === 'inject' && x[1] === 'sidebar.panellist'));
    assert.ok(registered.some((x) => Array.isArray(x) && x[0] === 'inject' && x[1] === 'main'));
});

test('client.js apiGet：宿主取消请求时给友好文案，不漏底层 abort 串', async () => {
    const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    let loaded;
    const windowStub = { __ModuleLoader__: { load: (def) => { loaded = def; } } };
    new Function('window', code)(windowStub);
    const reactStub = { createElement: () => ({}), useState: () => [null, () => {}], useEffect: () => {}, useRef: () => ({ current: null }) };
    const ex = loaded.factory((name) => name === 'react' ? reactStub : null);
    const originalFetch = globalThis.fetch;
    const originalAbortController = globalThis.AbortController;
    try {
        // 宿主取消：AbortError 且 reason 非 'timeout'
        globalThis.AbortController = class {
            constructor() { this.signal = { reason: null }; }
            abort(reason) { this.signal.reason = reason; }
        };
        globalThis.fetch = () => {
            const err = new Error('signal is aborted without reason');
            err.name = 'AbortError';
            return Promise.reject(err);
        };
        await assert.rejects(ex.__internals.apiGet('eval'), /请求被宿主取消.*eval.*重试/);
        // 超时：reason 标记为 timeout
        globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
            init.signal.reason = 'timeout';
            const err = new Error('aborted'); err.name = 'AbortError'; reject(err);
        });
        await assert.rejects(ex.__internals.apiGet('overview'), /请求超时.*overview/);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.AbortController = originalAbortController;
    }
});

test('client.js 记忆星图：空账本 demo 图 + 真实账本建图 + 选中高亮', () => {
    const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    let loaded;
    const windowStub = { __ModuleLoader__: { load: (def) => { loaded = def; } } };
    new Function('window', code)(windowStub);
    const reactStub = { createElement: (t, p, ...k) => ({ type: t, props: p || {}, kids: k }), useState: () => [null, () => {}], useEffect: () => {}, useRef: () => ({ current: null }) };
    const ex = loaded.factory((name) => name === 'react' ? reactStub : null);
    const { buildStarGraph, StarGraph } = ex.__internals;

    const empty = buildStarGraph({ facts: [], cognition: [], pledges: [] });
    assert.equal(empty.demo, true, '空账本应返回 demo 图');
    assert.ok(empty.nodes.length > 0 && empty.edges.length > 0, 'demo 图不能是空的');
    const real = buildStarGraph({
        facts: [{ entity: '架构', key: '缓存', value: 'Redis', turn: 2 }],
        cognition: [{ subject: 'agent', verb: 'knows', info: '坑在 Lettuce', turn: 3 }],
        pledges: [{ id: 'P1', subject: 'agent', action: '补测试', status: 'open', createdTurn: 3 }],
    });
    assert.equal(real.demo, false, '有账本数据不应标 demo');
    assert.deepEqual([...new Set(real.nodes.map((n) => n.kind))].sort(), ['cognition', 'entity', 'fact', 'pledge']);

    // 力导向：每个节点必须有 x,y 坐标，且确定性（同输入两次建图坐标一致）
    assert.ok(real.nodes.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y)), '力导向未写回坐标');
    const again = buildStarGraph({
        facts: [{ entity: '架构', key: '缓存', value: 'Redis', turn: 2 }],
        cognition: [{ subject: 'agent', verb: 'knows', info: '坑在 Lettuce', turn: 3 }],
        pledges: [{ id: 'P1', subject: 'agent', action: '补测试', status: 'open', createdTurn: 3 }],
    });
    assert.deepEqual(real.nodes.map((n) => [n.id, Math.round(n.x), Math.round(n.y)]),
        again.nodes.map((n) => [n.id, Math.round(n.x), Math.round(n.y)]), '力导向布局不确定（同输入坐标漂移）');
    // 贝塞尔曲线边：每条边预计算 curve，且落在合理范围
    assert.ok(real.edges.every((e) => Number.isFinite(e.curve) && Math.abs(e.curve) <= 26), '边弧度未计算');
    // 违背承诺：节点标 broken、类别映射为 broken 红色
    const brokenReal = buildStarGraph({ facts: [], cognition: [], pledges: [{ id: 'P9', subject: 'x', action: '违约', status: 'broken', createdTurn: 1 }] });
    assert.ok(brokenReal.nodes.some((n) => n.kind === 'pledge' && n.broken === true), '违背承诺节点未标 broken');

    // 真渲染：svg 必须画出来，边(path)数 == edges，节点数 == nodes；选中时非邻接元素 dim
    const flat = (v, out = []) => {
        if (!v || typeof v !== 'object') return out;
        if (Array.isArray(v)) { v.forEach((x) => flat(x, out)); return out; }
        if (v.props) out.push(v);
        (v.kids ?? []).forEach((x) => flat(x, out));
        return out;
    };
    const view = StarGraph({ graph: real, active: real.nodes[0] });
    const els = flat(view);
    assert.ok(els.some((n) => n.props.className === 'tc-star-svg'), 'svg 未渲染');
    assert.equal(els.filter((n) => n.type === 'path').length, real.edges.length, '曲线边数对不上');
    assert.ok(els.filter((n) => n.type === 'path').every((p) => String(p.props.d).includes(' Q')), '边不是二次贝塞尔曲线');
    assert.equal(els.filter((n) => n.type === 'g' && String(n.props.className).includes('tc-node')).length, real.nodes.length, '节点数对不上');
    assert.ok(els.some((n) => String(n.props.className ?? '').includes('dim')), '选中节点后应有 dim 元素');
});

test('client.js 实体图：别名进标签 + 边按事实/推论着色 + as-of 轮号 + 空回落 demo', () => {
    const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    let loaded;
    const windowStub = { __ModuleLoader__: { load: (def) => { loaded = def; } } };
    new Function('window', code)(windowStub);
    const reactStub = { createElement: (t, p, ...k) => ({ type: t, props: p || {}, kids: k }), useState: () => [null, () => {}], useEffect: () => {}, useRef: () => ({ current: null }) };
    const ex = loaded.factory((name) => name === 'react' ? reactStub : null);
    const { buildEntityGraph } = ex.__internals;

    const payload = {
        nodes: [
            { id: '用户', facts: 2, cognition: 1, pledges: 1, derivations: 0, aliases: ['user'], firstTurn: 2, lastTurn: 9, total: 4 },
            { id: '项目', facts: 1, cognition: 0, pledges: 0, derivations: 1, aliases: [], firstTurn: 3, lastTurn: 3, total: 2 },
        ],
        edges: [
            { a: '用户', b: '项目', weight: 1, kinds: ['fact'], lastTurn: 4 },
            { a: '用户', b: '项目', weight: 1, kinds: ['derivation'], lastTurn: 9 },
        ],
        stats: { entities: 2, edges: 2, turn: 9 },
    };
    const g = buildEntityGraph(payload);
    assert.equal(g.demo, false);
    assert.equal(g.turn, 9);
    assert.equal(g.nodes.length, 2);
    assert.equal(g.edges.length, 2);
    const u = g.nodes.find((n) => n.id === 'e:用户');
    assert.ok(u.label.includes('user'), '别名应进节点标签');
    assert.equal(u.counts.facts, 2);
    assert.deepEqual(g.edges.map((e) => e.kind).sort(), ['derivation', 'fact']);
    assert.deepEqual(g.legend.map((l) => l.cls), ['entity', 'fact', 'derivation']);
    // 空 payload 回落 demo，且不 pretend 真实图
    const empty = buildEntityGraph(null);
    assert.equal(empty.demo, true);
    assert.ok(empty.nodes.length > 0);
});

test('client.js 星图 tab 装配：切到 star 渲染实体图（含 as-of 输入与图例）', () => {
    const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    let loaded;
    const windowStub = { __ModuleLoader__: { load: (def) => { loaded = def; } } };
    new Function('window', code)(windowStub);
    let stateIdx = 0;
    const states = ['star', null, null, null, null, null, null, null, null, null, 'force', null, null];
    const reactStub = {
        createElement: (t, p, ...k) => ({ type: t, props: p || {}, kids: k }),
        useState: () => [states[stateIdx++], () => {}],
        useEffect: () => {},
        useRef: () => ({ current: null }),
    };
    const ex = loaded.factory((name) => name === 'react' ? reactStub : null);
    const { TaichuPanel } = ex.__internals;
    const flat = (v, out = []) => {
        if (!v || typeof v !== 'object') return out;
        if (Array.isArray(v)) { v.forEach((x) => flat(x, out)); return out; }
        if (v.props) out.push(v);
        (v.kids ?? []).forEach((x) => flat(x, out));
        return out;
    };
    const view = TaichuPanel();
    const els = flat(view);
    assert.ok(els.some((n) => n.props && n.props['data-in'] === 'star-turn'), '缺 as-of 轮号输入');
    assert.ok(els.some((n) => n.props && n.props['data-action'] === 'star-asof'), '缺回放按钮');
    const starEl = els.find((n) => typeof n.type === 'function' && n.type.name === 'StarGraph');
    assert.ok(starEl, '缺 StarGraph 元素');
    assert.equal(starEl.props.graph.demo, true, '空实体数据应回落 demo 图');
    assert.deepEqual(starEl.props.graph.legend.map((l) => l.cls), ['entity']);
});

// 网格布局：确定性 + 与力导向结果不同（dsh-mnemon「均匀重置」等价物）
test('client.js 候选 tab：pending 渲染采纳/拒绝按钮，POST 走 /candidates', () => {
    const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    let loaded;
    const windowStub = { __ModuleLoader__: { load: (def) => { loaded = def; } } };
    new Function('window', code)(windowStub);

    const candidatesData = {
        pending: [{
            rowId: 'C2-0', kind: 'fact', entity: '用户', key: '时区', value: 'UTC+8', createdTurn: 2,
            evidence: { source: 's1', quote: '时区是 UTC+8' },
        }],
        decided: [],
        summary: { pending: 1, accepted: 0, rejected: 0 },
    };
    // useState 顺序：tab / overview / ledger / factsat / pledges / revocations / candidates / …
    const states = ['candidates', null, null, null, null, null, candidatesData, null, null, null, null, null, null, null];
    let stateIdx = 0;
    const reactStub = {
        createElement: (t, p, ...k) => ({ type: t, props: p || {}, kids: k }),
        useState: () => [states[stateIdx++], () => {}],
        useEffect: () => {},
        useRef: () => ({ current: null }),
    };
    const ex = loaded.factory((name) => name === 'react' ? reactStub : null);
    const { TaichuPanel, CandidatesView } = ex.__internals;
    const flat = (v, out = []) => {
        if (!v || typeof v !== 'object') return out;
        if (Array.isArray(v)) { v.forEach((x) => flat(x, out)); return out; }
        if (v.props) out.push(v);
        (v.kids ?? []).forEach((x) => flat(x, out));
        return out;
    };

    const panelEls = flat(TaichuPanel());
    const viewEl = panelEls.find((n) => typeof n.type === 'function' && n.type.name === 'CandidatesView');
    assert.ok(viewEl, '候选 tab 未渲染 CandidatesView');
    assert.equal(viewEl.props.data, candidatesData);

    const inner = flat(CandidatesView({ data: candidatesData }));
    assert.ok(inner.some((n) => n.props?.['data-action'] === 'cand-accept'), '缺采纳按钮');
    assert.ok(inner.some((n) => n.props?.['data-action'] === 'cand-reject'), '缺拒绝按钮');
    const acceptButton = inner.find((n) => n.type === 'button' && n.props?.['data-action'] === 'cand-accept');
    assert.equal(acceptButton.props['data-id'], 'C2-0', '按钮必须带候选 id');
    assert.ok(String((acceptButton.kids ?? []).join('')).includes('采纳'));
    // POST 接线：动作名与节点半路一致
    assert.match(code, /apiPost\('candidates'/);
    assert.match(code, /action: action === 'cand-accept' \? 'accept' : 'reject'/);
});

test('client.js 记忆星图网格布局：确定性 + 与力导向不同', () => {
    const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    let loaded;
    const windowStub = { __ModuleLoader__: { load: (def) => { loaded = def; } } };
    new Function('window', code)(windowStub);
    const reactStub = { createElement: (t, p, ...k) => ({ type: t, props: p || {}, kids: k }), useState: () => [null, () => {}], useEffect: () => {}, useRef: () => ({ current: null }) };
    const ex = loaded.factory((name) => name === 'react' ? reactStub : null);
    const { buildStarGraph } = ex.__internals;
    const ledger = {
        facts: [{ entity: '架构', key: '缓存', value: 'Redis', turn: 2 }],
        cognition: [{ subject: 'agent', verb: 'knows', info: '坑在 Lettuce', turn: 3 }],
        pledges: [{ id: 'P1', subject: 'agent', action: '补测试', status: 'open', createdTurn: 3 }],
    };
    const g1 = buildStarGraph(ledger, 'grid');
    const g2 = buildStarGraph(ledger, 'grid');
    assert.deepEqual(g1.nodes.map((n) => [n.id, Math.round(n.x), Math.round(n.y)]),
        g2.nodes.map((n) => [n.id, Math.round(n.x), Math.round(n.y)]), '网格布局不确定');
    assert.ok(g1.nodes.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y)), '网格未写回坐标');
    const gf = buildStarGraph(ledger, 'force');
    const same = gf.nodes.length === g1.nodes.length && gf.nodes.every((n, i) =>
        Math.abs(n.x - g1.nodes[i].x) < 2 && Math.abs(n.y - g1.nodes[i].y) < 2);
    assert.equal(same, false, '网格布局应与力导向结果不同');
    assert.ok(g1.edges.every((e) => Number.isFinite(e.curve)), '网格布局边弧度未计算');
});

test('writeJson / fail 基元', () => {
    const res = mockRes();
    writeJson(res, 200, { ok: true, value: 1 });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(res.body), { ok: true, value: 1 });
    fail(res, 400, 'X', '坏参数');
    assert.equal(res.statusCode, 400);
    assert.equal(JSON.parse(res.body).error.code, 'X');
});
