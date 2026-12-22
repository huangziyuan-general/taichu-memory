// test/web.test.mjs — 面板节点半（lib/web.js）+ 客户端半契约（lib/client.js）。
//
// 节点半走真 HTTP 服务器（127.0.0.1 随机端口，真 fetch 全链路）；
// 客户端半是经典脚本，用 stub window/require 执行 factory 后验证装配契约。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createApiHandler, admissionCheck, PREFIX, FENCE_HEADER, writeJson, fail } from '../lib/web.js';
import { openIndex, upsertChunks } from '../lib/recall.js';
import { appendActivityRow, makeActivityRow } from '../lib/activity.js';

const FENCE = '1';

function mockReq({ host = 'localhost', origin = undefined, fence = FENCE, url = '/', remote = undefined } = {}) {
    const headers = { host };
    if (origin !== undefined) headers.origin = origin;
    if (fence !== null) headers[FENCE_HEADER] = fence; // fence: null = 不带（默认参数别用 undefined 触发）
    return { headers, url, ...(remote !== undefined ? { socket: { remoteAddress: remote } } : {}) };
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

async function withServer(t, fn, { getRecallTrace } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'taichu-web-'));
    const handler = createApiHandler({
        root,
        version: '0.0.0-test',
        config: { minHitRatio: 0.25, embeddingEnabled: false, autoOpenPanel: true },
        getEmbedder: () => null,
        getRecallTrace,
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
        const noOrigin = headers.noOrigin === true;
        const finalHeaders = headers.noFence === true
            ? {}
            : { [FENCE_HEADER]: FENCE, 'content-type': 'application/json', ...headers };
        delete finalHeaders.noFence;
        delete finalHeaders.noOrigin;
        // 浏览器 fetch POST 必带 Origin；undici 不自动补（实测），测试手动对齐浏览器行为。
        // panel-settings 写面要求 Origin 必带——负例用 noOrigin 显式去掉。
        if (!noOrigin && finalHeaders.origin === undefined) finalHeaders.origin = base;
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

test('web /ledger 来源会话归因：真 id 直连 > 轮号区间归因 > 无法归因不猜', async (t) => {
    await withServer(t, async (get, root) => {
        writeFileSync(join(root, 'facts.json'), JSON.stringify([
            // source 是真会话 id → 直连（how=source），标题查注册表
            { turn: 6, now: 't6', entity: '用户', key: '偏好', value: '结论先行', note: '', evidence: { kind: 'quote', source: '会话:session-aaaa1111', quote: '结论' } },
            // 日期式 source + 轮号 5 > base 2 → 区间归因（how=turn）
            { turn: 5, now: 't5', entity: '迁移', key: '方案', value: '影子库先行', note: '', evidence: { kind: 'quote', source: '会话:2026-12-17', quote: '影子库' } },
            // 轮号 2 ≤ base 2 → 会话追踪前的旧账，无法归因 → null
            { turn: 2, now: 't2', entity: '用户', key: '城市', value: '北京', note: '', evidence: { kind: 'quote', source: 's1', quote: '北京' } },
        ]));
        writeFileSync(join(root, 'pledges.json'), JSON.stringify([
            { id: 'P1', subject: 'agent', action: '交报告', createdTurn: 3, dueTurn: 4, status: 'open', note: '' },
        ]));
        writeFileSync(join(root, 'meta.json'), JSON.stringify({ lastTurn: 6, clock: 2, sessions: { 'session-bbbb2222': 2 } }));
        writeFileSync(join(root, 'sessions.json'), JSON.stringify({
            version: 1,
            sessions: {
                'session-aaaa1111': { title: 'AGI 记忆系统方案分析', lastSeen: '2026-12-21T00:00:00.000Z' },
                'session-bbbb2222': { title: 'UI 重构', lastSeen: '2026-12-20T00:00:00.000Z' },
            },
        }));

        const lg = await get('ledger');
        assert.equal(lg.body.ok, true);
        const facts = lg.body.value.facts;
        const byVal = Object.fromEntries(facts.map((f) => [f.value, f._session]));
        assert.deepEqual(byVal['结论先行'], { id: 'session-aaaa1111', title: 'AGI 记忆系统方案分析', how: 'source' }, '真 id source 直连注册表标题');
        assert.deepEqual(byVal['影子库先行'], { id: 'session-bbbb2222', title: 'UI 重构', how: 'turn' }, '日期 source 走轮号区间归因');
        assert.equal(byVal['北京'], null, '轮号 ≤ 最小 base 的旧账不归因（不猜）');
        const p = lg.body.value.pledges[0];
        assert.deepEqual(p._session, { id: 'session-bbbb2222', title: 'UI 重构', how: 'turn' }, '承诺按 createdTurn 归因');
        // 注册表缺失时归因照常（给 id 不给标题），不 500
        unlinkSync(join(root, 'sessions.json'));
        const lg2 = await get('ledger');
        const f2 = lg2.body.value.facts.find((f) => f.value === '影子库先行');
        assert.deepEqual(f2._session, { id: 'session-bbbb2222', title: null, how: 'turn' }, '注册表缺失 → id 仍在、title=null');
    });
});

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

        // canvas：任务画布是派生物（Mermaid + node_id=账本行号），只读
        const cv = await get('canvas');
        assert.equal(cv.body.ok, true);
        assert.ok(cv.body.value.mermaid.startsWith('graph LR'), '缺 Mermaid 头');
        assert.ok(Array.isArray(cv.body.value.nodes));
        assert.ok(cv.body.value.nodes.some((n) => n.id === 'P1'), '画布应含未决承诺 P1');
        assert.ok(cv.body.value.lines[0].includes('任务画布'), '缺注入段抬头');
        assert.match(cv.body.value.note, /派生物/);
        const cvBad = await get('canvas', { root: 'P999' });
        assert.equal(cvBad.status, 400, '不存在的任务图应报错，不静默回空图');
        assert.equal(cvBad.body.error.code, 'BAD_ROOT');

        // doctor：只读体检，空账本也必须有形状（不假装 100 分靠的是没数据）
        const doc = await get('doctor');
        assert.equal(doc.body.ok, true);
        assert.ok(Array.isArray(doc.body.value.findings));
        assert.equal(typeof doc.body.value.healthScore, 'number');
        assert.equal(doc.body.value.healthScore, 100, '干净账本应满分');
        assert.equal(doc.body.value.root, root);

        // recall-trace：未提供注入源时如实 available=false（不伪造足迹）
        const rt = await get('recall-trace');
        assert.equal(rt.status, 200);
        assert.equal(rt.body.value.available, false);
        assert.deepEqual(rt.body.value.entries, []);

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

test('doctor：候选池堆积出 finding、排序按严重度、全程只读不改账', async (t) => {
    await withServer(t, async (get, root) => {
        // 21 条 pending → 触发 pending-stale（阈值 20）
        const pending = Array.from({ length: 21 }, (_, i) => ({
            rowId: `C1-${i}`, kind: 'fact', status: 'pending', createdTurn: 1, ts: 't1',
            evidence: { source: 's1', quote: '迁移方案' }, entity: '用户', key: `k${i}`, value: 'v', note: '',
        }));
        writeFileSync(join(root, 'candidates.json'), JSON.stringify(pending));
        const before = readFileSync(join(root, 'candidates.json'), 'utf8');

        const doc = await get('doctor');
        assert.equal(doc.body.ok, true);
        const types = doc.body.value.findings.map((f) => f.type);
        assert.ok(types.includes('pending-stale'), '堆积未显形');
        assert.ok(doc.body.value.healthScore < 100);
        // 只读：跑完体检账本一字未动
        assert.equal(readFileSync(join(root, 'candidates.json'), 'utf8'), before, 'doctor 不该写账本');

        // 同时有 budget-bleed（severity 1）时，它排在 pending-stale（severity 2）前
        writeFileSync(join(root, 'standing-pages.json'), JSON.stringify(
            Array.from({ length: 3 }, (_, i) => ({ id: `PG${i + 1}`, question: `q${i}`, recipe: { kind: 'facts', entity: '用户', limit: 50 } }))));
        const doc2 = await get('doctor');
        assert.equal(doc2.body.value.findings[0].type, 'budget-bleed', '严重度排序错了');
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
    // useState 顺序（0-based）：0 tab/1 overview/2 ledger/3 factsat/4 pledges/5 revocations/
    // 6 candidates/7 recallRes/8 evalRes/9 starNode/10 entitiesGraph/11 starLayout/12 err/
    // 13 busy/14 canvasData/15 doctorData/16 browserUI/17 recallTrace/18 sub/19 conn/20 tick/
    // 21 panelConfig/22 skillsData/23 cfgNotice/
    // 21 panelConfig/22 skillsData（配置域，只追加不插中间）
    const states = Array(24).fill(null);
    states[0] = 'memory'; states[11] = 'force'; states[18] = 'star'; states[19] = true;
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
    // useState 顺序（0-based）：0 tab/…/6 candidates/…/14 canvasData/15 doctorData（详见星图测试的注释）
    // 5 域导航：candidates 是域 key（无 sub），conn=19 位。
    const states = Array(24).fill(null);
    states[0] = 'candidates'; states[6] = candidatesData; states[19] = true;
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

// ── 回归：时点回放与总览的读侧口径 ───────────────────────────────────────────

test('factsat：已兑现承诺按 settledTurn 退出回放（不是 undefined 的 settleTurn）', async (t) => {
    await withServer(t, async (get, root) => {
        writeFileSync(join(root, 'pledges.json'), JSON.stringify([
            // P1 第 2 轮兑现；第 5 轮回放时它不该出现在「当时未决」
            { id: 'P1', subject: '已交报告', action: 'ship', createdTurn: 1, dueTurn: 3, settledTurn: 2, status: 'fulfilled', note: '' },
            // P2 第 8 轮才兑现；第 5 轮回放时仍是未决
            { id: 'P2', subject: '正在做', action: 'build', createdTurn: 2, dueTurn: 9, settledTurn: 8, status: 'fulfilled', note: '' },
            { id: 'P3', subject: '未结算', action: 'todo', createdTurn: 3, dueTurn: null, status: 'open', note: '' },
        ]));
        const r = await get('factsat', { turn: 5 });
        assert.equal(r.body.ok, true);
        const ids = r.body.value.pledges.map((p) => p.id);
        assert.equal(ids.includes('P1'), false, '第2轮已兑现的承诺不该在第5轮回放里冒充未决');
        assert.ok(ids.includes('P2'), '第8轮才兑现的承诺在第5轮仍是未决');
        assert.ok(ids.includes('P3'), '未结算承诺仍在未决');
    });
});

test('overview.open：子任务全兑现的父不算未决（读侧与 overdue 同口径）', async (t) => {
    await withServer(t, async (get, root) => {
        writeFileSync(join(root, 'pledges.json'), JSON.stringify([
            { id: 'P1', subject: '发布总目标', action: 'ship', createdTurn: 1, dueTurn: 9, status: 'open', note: '' },
            { id: 'P2', parentId: 'P1', subject: '子任务A', action: 'a', createdTurn: 2, dueTurn: 3, settledTurn: 3, status: 'fulfilled', note: '' },
            { id: 'P3', parentId: 'P1', subject: '子任务B', action: 'b', createdTurn: 2, dueTurn: 3, settledTurn: 3, status: 'fulfilled', note: '' },
            { id: 'P4', subject: '真未决', action: 'todo', createdTurn: 3, dueTurn: null, status: 'open', note: '' },
        ]));
        const ov = await get('overview');
        assert.equal(ov.body.ok, true);
        assert.equal(ov.body.value.ledgers.pledges.open, 1, '父承诺已被子任务兑现，只剩 P4 一条真未决');
        assert.equal(ov.body.value.ledgers.pledges.overdue, 0);
    });
});

// ── 系统状态首页（panel-reorg）：statusLevel 判定 + StatusView 渲染 ───────────

test('client.js statusLevel：表驱动（红先于黄，缺数据不误报）', () => {
    const { statusLevel } = loadClientWithStates(Array(24).fill(null));
    const cases = [
        [{}, undefined, 'green'],
        [null, undefined, 'green'],
        [{ ledgers: { candidates: { pending: 1 } } }, undefined, 'yellow'],
        [{ ledgers: { pledges: { overdue: 2 } } }, undefined, 'yellow'],
        [{ storage: { suggested: true } }, undefined, 'yellow'],
        [{ invalidRows: { total: 1 } }, undefined, 'red'],
        [{}, false, 'red'],
        // 红先于黄：同时有 invalidRows 与 pending 时判红
        [{ invalidRows: { total: 1 }, ledgers: { candidates: { pending: 3 } } }, undefined, 'red'],
    ];
    for (const [ov, conn, want] of cases) {
        assert.equal(statusLevel(ov, conn), want, `statusLevel(${JSON.stringify(ov)}, ${conn}) 应 ${want}`);
    }
});

test('client.js StatusView：完整 overview 渲染 4 张大数字卡（设计稿对齐：标题行无状态 chip）', () => {
    const overview = {
        version: '0.26.3',
        currentTurn: 17,
        root: '/Users/x/.workbuddy/memory',
        ledgers: {
            facts: { rows: 12, file: { bytes: 3072 } },
            cognition: { rows: 4, file: { bytes: 2048 } },
            pledges: { rows: 5, open: 2, overdue: 0, file: { bytes: 1024 } },
            derivations: { rows: 1, file: { bytes: 512 } },
            skills: { rows: 2, file: { bytes: 256 } },
            revocations: { revoked: 0, rows: 0 },
            aliases: { rows: 0 },
            feedback: { rows: 0 },
            candidates: { rows: 3, pending: 1, file: { bytes: 128 } },
            abstractions: { rows: 0 },
        },
        index: { available: true, chunks: 128, vectors: 0, mode: 'hybrid' },
        storage: { engine: 'json', suggested: false, maxLedgerRows: 12, reason: null },
        invalidRows: { facts: 0, cognition: 0, total: 0 },
    };
    const ex = loadClientWithStates(makeStates('status', 1, overview));
    // 4th card 召回命中率来自 /eval（随包题集跑分）：懒加载，evalRes 未到时显 '—'
    const els = flattenEls(ex.StatusView({ overview }));
    const kpis = els.filter((n) => n.props?.className === 'tc-kpi');
    assert.equal(kpis.length, 4, '设计稿对齐后应有 4 张大数字卡');
    // kpis 顺序固定：总量 / 候选 / 承诺 / 召回命中率
    const num = (i) => (flattenEls(kpis[i]).find((n) => n.props?.className === 'num')?.kids ?? []).join('');
    assert.equal(num(0), '23', '记忆总量 = 事实+认知+承诺+技能');
    assert.equal(num(1), '1', '候选数来自真值');
    assert.equal(num(2), '2', '未决数来自真值');
    assert.equal(num(3), '—', 'evalRes 未到时命中率显 —，不伪造');
    const withEval = flattenEls(ex.StatusView({ overview, evalRes: { available: true, mode: 'lexical', total: 11, passed: 8, passRate: 8 / 11 } }));
    const kpis2 = withEval.filter((n) => n.props?.className === 'tc-kpi');
    assert.equal((flattenEls(kpis2[3]).find((n) => n.props?.className === 'num')?.kids ?? []).join(''), '73%', '命中率来自 evalRes.passRate 真值');
    assert.ok(withEval.map((n) => (n.kids ?? []).join('')).join(' ').includes('词法基线 8/11'), '副行显示词法基线 passed/total');
    const badEval = flattenEls(ex.StatusView({ overview, evalRes: { available: false, reason: '随包题集缺失' } }));
    assert.ok(badEval.map((n) => (n.kids ?? []).join('')).join(' ').includes('随包题集缺失'), '题集不可用时如实显示原因');
    assert.ok(els.some((n) => (n.kids ?? []).join('').includes('总览')), '标题应为「总览」');
    assert.ok(els.some((n) => (n.kids ?? []).join('').includes('需要你处理')), '缺待办聚合');
    assert.ok(els.some((n) => (n.kids ?? []).join('').includes('记忆容量')), '缺容量卡');
    // 设计稿标题行无状态 chip（v0.29 对齐：chip 已删，statusLevel 函数保留供表驱动测试）
    assert.ok(!els.some((n) => n.props?.className?.includes('tc-statchip')), '标题行不该再有状态 chip');
});

test('client.js StatusView：标题行不再渲染状态 chip（设计稿对齐，异常可见性下沉到待办/容量卡）', () => {
    const ex = loadClientWithStates(Array(24).fill(null));
    const green = {
        version: '0.26.3', root: '/tmp/root',
        ledgers: { candidates: { pending: 0 }, pledges: { open: 0, overdue: 0 } },
        index: { available: true, chunks: 0, mode: 'lexical' },
        storage: { engine: 'json', suggested: false },
        invalidRows: { total: 0 },
    };
    const els = flattenEls(ex.StatusView({ overview: green }));
    assert.ok(!els.some((n) => n.props?.className?.includes('tc-statchip')), '全绿态也不渲染 chip');
});

test('client.js StatusView：overview 为 null 显示占位，version 为 null 不崩', () => {
    const { StatusView } = loadClientWithStates(Array(24).fill(null));
    const empty = flattenEls(StatusView({ overview: null }));
    assert.ok(empty.some((n) => (n.kids ?? []).join('').includes('读取系统状态…')), '缺数据应显示占位');
    assert.equal(empty.filter((n) => n.props?.className === 'tc-kpi').length, 0, '无数据不该渲染数字卡');
    const noVer = flattenEls(StatusView({ overview: { version: null, ledgers: {}, index: null, storage: null, root: '/tmp/root' } }));
    assert.ok(noVer.some((n) => n.props?.className === 'tc-kpi'), '版本号缺席也不该崩，仍渲染 4 张卡');
});

// ── 顶栏（panel-reorg）：路径 pill + 连接点 + 刷新 ────────────────────────────

test('client.js 系统状态首页：落地 tab=status 触发 overview 取数（不卡占位）', async () => {
    // 捕获 useEffect 回调 + 记录各 useState setter 调用（index 1 = overview）
    const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    let loaded;
    const windowStub = { __ModuleLoader__: { load: (def) => { loaded = def; } } };
    new Function('window', code)(windowStub);
    let stateIdx = 0;
    const effects = [];
    const setterCalls = [];
    const states = Array(24).fill(null);
    states[0] = 'status'; states[19] = true;
    const reactStub = {
        createElement: (t, p, ...k) => ({ type: t, props: p || {}, kids: k }),
        useState: () => {
            const i = stateIdx++;
            setterCalls[i] = [];
            return [states[i], (v) => setterCalls[i].push(v)];
        },
        useEffect: (fn) => { effects.push(fn); },
        useRef: () => ({ current: null }),
    };
    const ex = loaded.factory((name) => name === 'react' ? reactStub : null).__internals;
    ex.TaichuPanel();
    assert.ok(effects.length > 0, '未捕获取数 effect');
    const fakeOverview = { version: '0.26.3', root: '/tmp/root', ledgers: {}, index: { available: true, chunks: 0, mode: 'lexical' } };
    const fetchUrls = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
        fetchUrls.push(String(url));
        return { status: 200, json: async () => ({ ok: true, value: fakeOverview }) };
    };
    try {
        effects[0](); // 取数 effect（落地 tab=status）
        await new Promise((r) => setImmediate(r)); // 等 run() 链路把 fetch/setter 落定
        assert.ok(fetchUrls.some((u) => u.includes('action=overview')), '落地状态页未触发 overview 取数——首页永远卡占位');
        assert.ok(setterCalls[1].some((v) => v === fakeOverview), 'overview 未写入 state（状态页/顶栏路径 pill 拿不到数据）');
    } finally {
        globalThis.fetch = realFetch;
    }
});

test('client.js TaichuMainView：宽度/高度自适应，切到内容少的 tab 不塌', () => {
    const ex = loadClientWithStates(makeStates('status'));
    const main = resolveVNode(ex.TaichuMainView());
    assert.equal(main.props.style.width, '100%', '外层必须 width:100%，否则宿主 flex 里 shrink-to-fit');
    assert.equal(main.props.style.height, '100%');
    assert.equal(main.props.style.display, 'flex', '外层 flex column 才能让内层撑满高度');
    const inner = flattenEls(main).find((n) => n !== main && n.type === 'div');
    assert.equal(inner.props.style.width, '100%');
    assert.equal(inner.props.style.maxWidth, 'none', 'panel-config 未到时默认不限宽（四边留白靠可配边距）');
    assert.equal(inner.props.style.flex, '1', '内层 flex:1 撑满剩余高度');
    assert.equal(main.props.style.padding, '12px 12px 12px 12px', 'panel-config 未到时四边默认 12px');
    // v0.29.1 修复锁：宿主全局无 border-box 时，width:100%+padding 会把右 padding 推出视口
    // （表现恰好是「距右边框怎么调都看不见」）——两层容器必须显式 box-sizing:border-box。
    assert.equal(main.props.style.boxSizing, 'border-box', '外层缺 border-box → 右边距失效');
    const innerBox = flattenEls(main).find((n) => n !== main && n.type === 'div');
    assert.equal(innerBox.props.style.boxSizing, 'border-box', '内层缺 border-box → 限宽+minWidth 失效');
    assert.equal(innerBox.props.style.minWidth, 0, '内层 minWidth:0 防 flex min-content 撑爆');
    const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    assert.match(code, /\[data-taichu-panel\]\{[^}]*flex:1/, '根容器必须 flex:1，否则高度传不到 shell');
    assert.match(code, /\.tc-shell\{[^}]*flex:1/, 'shell 必须 flex:1，否则召回页高度塌成 420px');
});

test('client.js 顶栏：路径 pill（~ 缩写）+ 连接点 + 刷新按钮', () => {
    const overview = { version: '0.26.3', root: '/Users/x/.workbuddy/memory', ledgers: {} };
    const ex = loadClientWithStates(makeStates('status', 1, overview));
    const els = flattenEls(ex.TaichuPanel());
    const head = els.find((n) => n.props?.className === 'tc-phead');
    assert.ok(head, '缺顶栏行');
    const inside = flattenEls(head);
    assert.ok(inside.some((k) => k.props?.['data-action'] === 'panel-refresh'), '缺刷新按钮');
    assert.ok(inside.some((k) => (k.kids ?? []).join('').includes('~/')), '路径 pill 应 ~ 缩写');
    // 顶栏不能秃：logo（豆包矢量）+ 英文副标题，与设计稿一致
    const full = flattenEls(resolveVNode(ex.TaichuPanel()));
    const glyph = full.find((k) => k.props?.className === 'taichu-glyph');
    assert.ok(glyph, '顶栏缺 logo 图标');
    assert.equal(glyph.props.viewBox, '0 0 722 722', 'logo 应为豆包原稿矢量');
    assert.ok(full.some((k) => (k.kids ?? []).join('').includes('MEMORY CONSOLE')), '顶栏缺副标题');
    // 连接点：err=null（makeStates 默认）→ 无 off 类
    const dot = inside.find((k) => /tc-dot/.test(k.props?.className ?? ''));
    assert.ok(dot, '缺连接点');
    assert.ok(!dot.props.className.includes('off'), '无错误态时连接点应绿');
    assert.ok(inside.some((k) => (k.kids ?? []).join('').includes('已连接')), '顶栏应显示连接态文字（设计稿）');
    assert.ok(!inside.some((k) => k.props?.className === 'tc-phead-ver'), '版本号已下沉 rail 底部，顶栏不重复');
});

test('client.js 顶栏：错误态连接点转红（err 非空 → off 类）', () => {
    // 直接喂 err=12（index 12）模拟错误态
    const s = Array(24).fill(null);
    s[0] = 'status'; s[1] = { version: '0.26.3', root: '/tmp/root', ledgers: {} }; s[12] = '索引不可用'; s[19] = true;
    const ex2 = loadClientWithStates(s);
    const els = flattenEls(ex2.TaichuPanel());
    const head = els.find((n) => n.props?.className === 'tc-phead');
    const dot = flattenEls(head).find((k) => /tc-dot/.test(k.props?.className ?? ''));
    assert.ok(dot, '缺连接点');
    assert.ok(dot.props.className.includes('off'), '错误态连接点应红');
});

test('client.js 顶栏事件：panel-refresh 触发 setTick，tick 已入取数 effect deps', () => {
    const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    assert.match(code, /action === 'panel-refresh'/, '缺 panel-refresh 事件分支');
    assert.match(code, /setTick\(/, '刷新应自增 tick');
    assert.match(code, /\[tab, sub, tick\]/, '取数 effect 未含 tick（刷新不会重拉数据）');
});

// ── 面板装配：画布 / 体检两个新 tab ───────────────────────────────────────────

function loadClientWithStates(states) {
    const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    let loaded;
    const windowStub = { __ModuleLoader__: { load: (def) => { loaded = def; } } };
    new Function('window', code)(windowStub);
    let stateIdx = 0;
    const reactStub = {
        createElement: (t, p, ...k) => ({ type: t, props: p || {}, kids: k }),
        useState: () => [states[stateIdx++], () => {}],
        useEffect: () => {},
        useRef: () => ({ current: null }),
    };
    return loaded.factory((name) => name === 'react' ? reactStub : null).__internals;
}

function flattenEls(v, out = []) {
    if (!v || typeof v !== 'object') return out;
    if (Array.isArray(v)) { v.forEach((x) => flattenEls(x, out)); return out; }
    if (v.props) out.push(v);
    (v.kids ?? []).forEach((x) => flattenEls(x, out));
    return out;
}
// 函数组件不展开就拿不到内部 svg：递归 resolve 一次（这些纯展示组件无 hooks）
function resolveVNode(v) {
    if (Array.isArray(v)) return v.map(resolveVNode);
    if (!v || typeof v !== 'object' || !v.type) return v;
    if (typeof v.type === 'function') return resolveVNode(v.type(v.props || {}));
    return { ...v, kids: (v.kids ?? []).map(resolveVNode) };
}

// useState 顺序（14/15 位是 canvasData/doctorData，见上面的注释）。
// 域导航（v0.28 五入口）：tab 收 5 个入口 key（status/memory/govern/recall/system），
// 域内子视图走 sub（18 位）；makeStates 把「视图名」翻译成 (domain, sub) 双槽。
// 注意：总览域 key 仍是 status（无 sub，view=tab）；overview/ledger 是废弃子视图，保留映射供旧测试直调组件。
const VIEW_DOMAIN = { browse: 'memory', overview: 'memory', star: 'memory', canvas: 'memory', doctor: 'system', ledger: 'memory', pledges: 'govern', revocations: 'govern', candidates: 'govern', recall: 'recall', eval: 'recall', status: 'status', storage: 'system', skills: 'system' };
const makeStates = (view, slot, payload) => {
    const s = Array(24).fill(null);
    s[0] = VIEW_DOMAIN[view];
    s[18] = VIEW_DOMAIN[view] !== view ? view : null;
    s[19] = true; // conn
    if (payload !== undefined) s[slot] = payload;
    return s;
};

test('client.js 画布 tab：渲染 Mermaid + 节点追溯表，带派生物声明', () => {
    const canvasData = {
        mermaid: 'graph LR\n  P1["ship"]\n  P1 --> P2',
        nodes: [{ id: 'P1', status: 'open', label: 'P1 ship', trace: '账本行 P1' },
                { id: 'P2', status: 'broken', label: 'P2 build', trace: '账本行 P2' }],
        dropped: 1, asOf: 5,
        lines: ['任务画布（第5轮视图）:'],
        note: '画布是第 N 轮任务视图（派生物），不是事实本身',
    };
    const ex = loadClientWithStates(makeStates('canvas', 14, canvasData));
    const els = flattenEls(ex.TaichuPanel());
    const viewEl = els.find((n) => typeof n.type === 'function' && n.type.name === 'CanvasView');
    assert.ok(viewEl, '画布 tab 未渲染 CanvasView');
    assert.equal(viewEl.props.data, canvasData);
    const inner = flattenEls(ex.CanvasView({ data: canvasData }));
    const pre = inner.find((n) => n.type === 'pre' && n.props.className === 'tc-mermaid');
    assert.ok(pre, '缺 Mermaid 源码块');
    assert.equal((pre.kids ?? []).join(''), canvasData.mermaid);
    assert.ok(inner.some((n) => n.props?.className === 'tc-cnode-id' && (n.kids ?? []).join('') === 'P2'), '缺节点追溯行');
    assert.ok(inner.some((n) => (n.kids ?? []).join('').includes('派生物')), '缺派生物声明');
    // DOMAINS 记忆域必须有画布子视图，否则切不过去
    assert.match(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), /canvas:\s*'画布'/);
});

// ── 域导航（panel-reorg + 配置域）：一级域按钮 + 域内 sub-tab chips ─────────────

test('client.js 域导航：渲染 5 个一级域按钮（左 rail）', () => {
    const ex = loadClientWithStates(makeStates('status'));
    const els = flattenEls(ex.TaichuPanel());
    const doms = els.filter((n) => n.props?.['data-action'] === 'tab')
        .map((n) => n.props['data-tab']);
    assert.deepEqual(doms, ['status', 'memory', 'govern', 'recall', 'system'], '一级导航应是 5 个域 key');
});

test('client.js 记忆域：默认 sub=browse 渲染 BrowserView + 3 个 sub-tab chips', () => {
    const overview = { ...browserOverview, currentTurn: 3 };
    const ex = loadClientWithStates(makeStates('browse', 1, overview));
    const els = flattenEls(ex.TaichuPanel());
    const b = els.find((n) => typeof n.type === 'function' && n.type.name === 'BrowserView');
    assert.ok(b, '记忆域默认子视图应挂 BrowserView');
    const chips = els.filter((n) => n.props?.['data-action'] === 'sub-tab')
        .map((n) => n.props['data-sub']);
    assert.deepEqual(chips, ['browse', 'star', 'canvas'], '记忆域应有 3 个二级 chips');
    const on = els.filter((n) => n.props?.['data-action'] === 'sub-tab' && n.props['data-on'] === '1')
        .map((n) => n.props['data-sub']);
    assert.deepEqual(on, ['browse'], '默认选中 browse chip');
});

test('client.js 左 rail：5 个域图标按 DOMAINS.icon 映射，不全部 fallback 田字格', () => {
    const ex = loadClientWithStates(makeStates('status'));
    const els = flattenEls(resolveVNode(ex.TaichuPanel()));
    const rail = els.find((n) => n.props?.className === 'tc-rail');
    assert.ok(rail, '缺左 rail');
    const btns = flattenEls(rail).filter((n) => n.type === 'button');
    assert.equal(btns.length, 5, '左 rail 应有 5 个域按钮');
    const firstPaths = btns.map((b) => {
        const svg = flattenEls(b).find((n) => n.type === 'svg');
        assert.ok(svg, '域按钮缺图标 svg');
        return flattenEls(svg).find((n) => n.type === 'path')?.props?.d;
    });
    assert.equal(new Set(firstPaths).size, 5, `5 个域图标应各不相同，实际 ${JSON.stringify(firstPaths)}`);
});

test('client.js 域导航事件：sub-tab 代理切子视图，域切换重置 sub 到域首项', () => {
    const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    assert.match(code, /action === 'sub-tab'/, '缺 sub-tab 事件分支');
    // 域切换必须带 sub 重置（切进无 sub 的域再切回时 sub 不能悬空在别的域的子视图上）
    assert.match(code, /data-sub|setSub/, '缺 sub 状态接线');
});

test('client.js 体检 tab：健康度 + findings 排序，advice 原样呈现（只读）', () => {
    const doctorData = {
        healthScore: 50, currentTurn: 12, root: '/tmp/root',
        findings: [
            { type: 'budget-bleed', severity: 1, detail: '站页挤占预算', advice: '收窄 recipe.limit' },
            { type: 'pending-stale', severity: 2, detail: '候选池堆积', advice: '跑 candidates' },
        ],
    };
    const ex = loadClientWithStates(makeStates('doctor', 15, doctorData));
    const els = flattenEls(ex.TaichuPanel());
    const viewEl = els.find((n) => typeof n.type === 'function' && n.type.name === 'DoctorView');
    assert.ok(viewEl, '体检 tab 未渲染 DoctorView');
    assert.equal(viewEl.props.data, doctorData);
    const inner = flattenEls(ex.DoctorView({ data: doctorData }));
    const findings = inner.filter((n) => n.props?.className === 'tc-finding');
    assert.equal(findings.length, 2);
    assert.equal(findings[0].props['data-sev'], 1, 'findings 顺序应与后端严重度一致');
    assert.ok(inner.some((n) => (n.kids ?? []).join('').includes('收窄 recipe.limit')), '建议未呈现');
    // 只读纪律：视图里不得出现任何写按钮
    assert.ok(!inner.some((n) => n.type === 'button'), '体检视图不该有写操作按钮');
});

// ── 统一浏览器：统计条 + 三账合并列表 + 详情（默认 tab）─────────────────────
const browserOverview = {
    currentTurn: 17,
    root: '/tmp/root',
    ledgers: {
        facts: { rows: 1, file: { bytes: 507 } },
        cognition: { rows: 0, file: { bytes: 0 } },
        pledges: { rows: 1, open: 1, overdue: 0, file: { bytes: 120 } },
        candidates: { rows: 2, pending: 2 },
    },
    index: { available: true, mode: 'lexical', chunks: 3, vectors: 0 },
    storage: { suggested: false, maxLedgerRows: 10000 },
};
const browserLedger = {
    facts: [{ rowId: 'F1-0', entity: '用户', key: '记忆偏好', value: '自动记忆', turn: 17,
        ts: '2026-12-17T05:06:22.059Z',
        importance: 85, clock: 1, evidence: { source: '会话:2026-12-17', quote: '不能自动记忆吗' },
        _session: { id: 'session-1a064b61-cbc6-48cf-877a-29d7a6d21761', title: 'AGI 记忆系统方案分析', how: 'turn' } }],
    cognition: [],
    pledges: [{ rowId: 'P1-0', id: 'P1', subject: 'ship v2', action: 'ship', createdTurn: 12, status: 'open' }],
};

test('client.js 统一浏览器：默认 tab=browse 渲染 BrowserView，统计卡+列表+详情齐全（只读）', () => {
    // 5 域导航：browse = memory 域默认子视图（18 位 sub），browserUI 16 位
    const s = Array(24).fill(null);
    s[0] = 'memory'; s[1] = browserOverview; s[2] = browserLedger;
    s[16] = { kind: 'all', q: '', sel: null };
    s[18] = 'browse';
    const ex = loadClientWithStates(s);
    const panelEls = flattenEls(ex.TaichuPanel());
    const viewEl = panelEls.find((n) => typeof n.type === 'function' && n.type.name === 'BrowserView');
    assert.ok(viewEl, '默认 tab 未渲染 BrowserView（应默认浏览器）');
    assert.equal(viewEl.props.overview, browserOverview);
    assert.equal(viewEl.props.ledger, browserLedger);

    const els = flattenEls(ex.BrowserView(viewEl.props));
    // 统计条 + 4 张 KPI 卡
    assert.ok(els.some((n) => n.props?.className === 'tc-cap'), '缺记忆容量条');
    assert.equal(els.filter((n) => n.props?.className === 'tc-kpi').length, 4, '应有 4 张 KPI 卡');
    assert.ok(els.some((n) => (n.kids ?? []).join('').includes('507')), 'KPI 未显示体积/数值');
    // 三账合并成 2 条列表项（1 事实 + 1 承诺），按轮号倒序
    const rows = els.filter((n) => n.props?.className === 'tc-brow');
    assert.equal(rows.length, 2, '三账应拍平成 2 条可点条目');
    assert.ok(rows[0].props['data-key'].startsWith('f:'), '第17轮事实应排在最前');
    assert.ok(els.some((n) => n.props?.className === 'tc-detail-kicker'), '缺详情区');
    assert.ok(els.some((n) => (n.kids ?? []).join('').includes('引文：')), '事实详情应呈现引文');
    // 只读纪律：浏览器视图本身无写按钮（检索/过滤 chip 是 button，但 data-action 是浏览器内交互）
    const writes = els.filter((n) => n.type === 'button' && /accept|reject|forget|settle/.test(n.props['data-action'] ?? ''));
    assert.equal(writes.length, 0, '浏览器视图不该有写账按钮');
});

test('client.js 浏览器检索/过滤：q 与 kind 生效，选中态只读不改账', () => {
    const { BrowserView, browserRows } = loadClientWithStates(Array(24).fill(null));
    const all = browserRows(browserLedger);
    assert.equal(all.length, 2);
    // 写入可读性：列表轮次 chip 带短日期，详情字段表有「写入时间」和口语化来源
    const factRow = all.find((r) => r.kind === 'facts');
    assert.equal(factRow.when, '12-17', 'facts 行应带写入短日期（本地时区）');
    assert.ok((factRow.fields.map((f) => f.join(':'))).join('|').includes('写入时间'), '详情应有写入时间字段');
    const human = factRow.fields.find((f) => f[0] === '来源');
    assert.equal(human[1], '2026-12-17 的会话', '来源「会话:2026-12-17」应格式化为口语');
    // 来源会话归因展示：详情字段给「标题(短id)」，列表 chip 出会话名；无 _session 的行不造假
    const sess = factRow.fields.find((f) => f[0] === '来源会话');
    assert.equal(sess[1], '「AGI 记忆系统方案分析」(1a064b61)', '详情应显示会话标题 + 8 位短 id');
    assert.equal(factRow.session, '「AGI 记忆系统方案分析」(1a064b61)', '列表行应带会话标注');
    const pledgeRow = all.find((r) => r.kind === 'pledges');
    assert.equal(pledgeRow.session, null, '无 _session 的行不伪造会话标注');
    // kind 过滤只看承诺
    const elsP = flattenEls(ex_browser({ kind: 'pledges', q: '', sel: null }));
    assert.equal(elsP.filter((n) => n.props?.className === 'tc-brow').length, 1, '承诺过滤应剩 1 条');
    // 关键词过滤：命中 ship，不命中不存在词
    const elsQ = flattenEls(ex_browser({ kind: 'all', q: 'ship', sel: null }));
    assert.equal(elsQ.filter((n) => n.props?.className === 'tc-brow').length, 1, 'q=ship 应剩 1 条');
    const elsNone = flattenEls(ex_browser({ kind: 'all', q: '不存在的词xyz', sel: null }));
    assert.equal(elsNone.filter((n) => n.props?.className === 'tc-brow').length, 0);
    assert.ok(elsNone.some((n) => (n.kids ?? []).join('').includes('没有匹配的条目')), '空结果应有提示');

    function ex_browser(ui) {
        // 复用同一份组件，注入不同 browserUI
        const s = Array(24).fill(null);
        s[0] = 'memory'; s[1] = browserOverview; s[2] = browserLedger; s[16] = ui; s[18] = 'browse';
        const ex2 = loadClientWithStates(s);
        const v = ex2.TaichuPanel();
        const b = flattenEls(v).find((n) => typeof n.type === 'function' && n.type.name === 'BrowserView');
        return ex2.BrowserView(b.props);
    }
});

// ── 注入足迹端点：有 trace 源时如实上报（只读、零写账本）────────────────────
test('web /recall-trace：注入 getRecallTrace 后返回 entries，GET 只读', async (t) => {
    const entries = [
        { session: 's1', messageId: 'm1', n: 2, sources: ['运维笔记#1', '会话:x'], at: 1700000000000 },
    ];
    await withServer(t, async (get) => {
        const rt = await get('recall-trace');
        assert.equal(rt.status, 200);
        assert.equal(rt.body.value.available, true);
        assert.equal(rt.body.value.entries.length, 1);
        assert.equal(rt.body.value.entries[0].sources[0], '运维笔记#1');
        // v0.29.0：无轮迹账本时 activity 如实为空（不伪造）
        assert.deepEqual(rt.body.value.activity, { count: 0, entries: [] });
    }, { getRecallTrace: () => entries });
});

test('web /recall-trace：落盘轮迹入响应（count + 最近 40 行，新→旧）', async (t) => {
    await withServer(t, async (get, root) => {
        for (let i = 1; i <= 3; i += 1) {
            await appendActivityRow(root, makeActivityRow({ kind: 'inject', sessionId: 's1', query: `q${i}`, sources: [`部署环境#${i}`], injected: true }));
        }
        await appendActivityRow(root, makeActivityRow({ kind: 'recall', tool: 'taichu_recall', query: '显式查', sources: [] }));
        const rt = await get('recall-trace');
        assert.equal(rt.status, 200);
        assert.equal(rt.body.value.activity.count, 4, '落盘行数如实上报');
        const view = rt.body.value.activity.entries;
        assert.equal(view.length, 4);
        assert.equal(view[0].tool, 'taichu_recall', '新→旧：最新一行在最前');
        assert.equal(view[1].query, 'q3');
    });
});

test('client.js 浏览器注入足迹条：显示本轮注入来源与落账状态', () => {
    const trace = {
        available: true,
        entries: [{ session: 's1', n: 3, sources: ['运维笔记#1', '会话:x', '决策:y'], at: 1700000000000 }],
        activity: { count: 42, entries: [] },
    };
    const s = Array(24).fill(null);
    s[0] = 'memory'; s[1] = browserOverview; s[2] = browserLedger; s[16] = { kind: 'all', q: '', sel: null }; s[17] = trace; s[18] = 'browse';
    const ex = loadClientWithStates(s);
    const panelEls = flattenEls(ex.TaichuPanel());
    const b = panelEls.find((n) => typeof n.type === 'function' && n.type.name === 'BrowserView');
    assert.deepEqual(b.props.trace, trace, '足迹应传到 BrowserView');
    const els = flattenEls(ex.BrowserView(b.props));
    assert.ok(els.some((n) => n.props?.className === 'tc-trace'), '缺注入足迹条');
    assert.ok(els.some((n) => (n.kids ?? []).join('').includes('本轮向模型注入 3 条')), '未显示注入条数');
    assert.ok(els.some((n) => (n.kids ?? []).join('').includes('运维笔记#1')), '未显示注入来源');
    assert.ok(els.some((n) => (n.kids ?? []).join('').includes('已落账 42 行')), '未显示轮迹落账行数');
    // unavailable 时不显示足迹条（旧宿主降级）
    const s2 = Array(24).fill(null);
    s2[0] = 'memory'; s2[1] = browserOverview; s2[2] = browserLedger; s2[18] = 'browse';
    const ex2 = loadClientWithStates(s2);
    const b2 = flattenEls(ex2.TaichuPanel()).find((n) => typeof n.type === 'function' && n.type.name === 'BrowserView');
    const els2 = flattenEls(ex2.BrowserView(b2.props));
    assert.ok(!els2.some((n) => n.props?.className === 'tc-trace'), '不可用时不该显示足迹条');
});

test('client.js 浏览器：_revoked 行不复活（P0——撤销行不进现行浏览器视图）', () => {
    const { browserRows } = loadClientWithStates(Array(24).fill(null));
    const ledger = {
        facts: [
            { rowId: 'f1', entity: '用户', key: 'k1', value: 'v1', turn: 1 },
            { rowId: 'f2', entity: '用户', key: 'k2', value: 'v2', turn: 2, _revoked: true },
        ],
        cognition: [{ rowId: 'c1', subject: 's', verb: 'knows', info: 'i', turn: 1, _revoked: true }],
        pledges: [{ rowId: 'p1', id: 'P1', subject: 'sub', action: 'a', createdTurn: 1, _revoked: true }],
    };
    const rows = browserRows(ledger);
    assert.equal(rows.length, 1, '_revoked 行不得进浏览器（复活）');
    assert.equal(rows[0].key, 'f:f1', '只剩未撤销的事实');
    // 无 _revoked 的正常数据不受影响
    const normal = browserRows(browserLedger);
    assert.equal(normal.length, 2, '正常三账不受影响');
});

test('P1 /ledger：derivations/skills 撤销行也标 _revoked（审计视图不隐藏，与 facts/cognition/pledges 同口径）', async (t) => {
    await withServer(t, async (get, root) => {
        seedLedgers(root);
        writeFileSync(join(root, 'derivations.json'), JSON.stringify([
            { id: 'D1', conclusion: { entity: '用户', key: 'k', value: 'v' }, rule: 'r', premises: [], confidence: 60, turn: 1 },
        ]));
        writeFileSync(join(root, 'skills.json'), JSON.stringify([
            { id: 'K1', name: '压测', goal: 'g', steps: ['a'], preconditions: [], outcome: 'success', turn: 1 },
        ]));
        writeFileSync(join(root, 'revocations.json'), JSON.stringify([
            { id: 'R1', target: 'derivations', mode: 'revoke', match: { id: 'D1' }, turn: 3, reason: '前提失效了', by: 'agent', ts: 't3' },
            { id: 'R2', target: 'skills', mode: 'revoke', match: { id: 'K1' }, turn: 4, reason: '步骤过时了', by: 'agent', ts: 't4' },
        ]));
        const lg = await get('ledger');
        const d = lg.body.value.derivations;
        assert.equal(d.length, 1, '审计视图保留被撤销的推论行（不隐藏）');
        assert.equal(d[0]._revoked, true, '被撤销的推论行标注 _revoked');
        const s = lg.body.value.skills;
        assert.equal(s.length, 1, '审计视图保留被撤销的技能行（不隐藏）');
        assert.equal(s[0]._revoked, true, '被撤销的技能行标注 _revoked');
    });
});

test('admissionCheck：第四道闸——连接 IP 非回环即 403（面板不给跨机器访问）', () => {
    const allowed = { allowedHosts: new Set(['localhost']) };
    // 回环放行（含 IPv4-mapped IPv6）
    assert.equal(admissionCheck(mockReq({ remote: '127.0.0.1' }), allowed), undefined);
    assert.equal(admissionCheck(mockReq({ remote: '::1' }), allowed), undefined);
    assert.equal(admissionCheck(mockReq({ remote: '::ffff:127.0.0.1' }), allowed), undefined);
    // 非回环（面板被绑 0.0.0.0 时局域网访问）→ 403
    assert.equal(admissionCheck(mockReq({ remote: '192.168.1.10' }), allowed), 403);
    assert.equal(admissionCheck(mockReq({ remote: '10.0.0.5' }), allowed), 403);
    assert.equal(admissionCheck(mockReq({ remote: '2001:db8::1' }), allowed), 403);
    // 无 socket（纯 mock/单元测试环境）→ 不拦（Host/Origin/fence 三道闸已就位）
    assert.equal(admissionCheck(mockReq(), allowed), undefined);
});

test('P2 overview：invalidRows（畸形行显形）+ tokenUsage（用量账）', async (t) => {
    await withServer(t, async (get, root) => {
        seedLedgers(root);
        // 正常：无畸形行、无用量账
        const ov = await get('overview');
        assert.equal(ov.body.value.invalidRows.total, 0, '无畸形行');
        assert.equal(ov.body.value.tokenUsage, null, '无用量账 → null');
        // 畸形行：facts 混 null + 'junk'
        writeFileSync(join(root, 'facts.json'), JSON.stringify([
            { turn: 2, now: 't2', entity: '用户', key: '部署环境', value: 'TKE', note: '', evidence: { kind: 'quote', source: 's1', quote: '迁移方案' } },
            null,
            'junk',
        ]));
        const ov2 = await get('overview');
        assert.equal(ov2.body.value.invalidRows.facts, 2, 'facts 畸形行计数');
        assert.equal(ov2.body.value.invalidRows.total, 2, '合计');
        // 用量账：meta.tokenUsage 可见
        writeFileSync(join(root, 'meta.json'), JSON.stringify({
            lastTurn: 5,
            tokenUsage: { llm: { promptTokens: 100, completionTokens: 50, totalTokens: 150 }, embedding: { promptTokens: 20, completionTokens: 0, totalTokens: 20 }, updatedAt: 't9' },
        }));
        const ov3 = await get('overview');
        assert.equal(ov3.body.value.tokenUsage.llm.totalTokens, 150, 'llm 用量');
        assert.equal(ov3.body.value.tokenUsage.embedding.totalTokens, 20, 'embedding 用量');
        // 畸形 tokenUsage → null（不崩）
        writeFileSync(join(root, 'meta.json'), JSON.stringify({ lastTurn: 5, tokenUsage: 'garbage' }));
        const ov4 = await get('overview');
        assert.equal(ov4.body.value.tokenUsage, null, '畸形 tokenUsage → null');
    });
});

test('client.js 星图：80 节点总帽 + 布局模块级缓存（P2 性能）', () => {
    const { buildStarGraph, __layoutCache } = loadClientWithStates(Array(24).fill(null));
    // 1000 行 facts → 节点总帽 80（力导向 O(n²)×260 迭代，节点过多卡主线程）
    const big = {
        facts: Array.from({ length: 1000 }, (_, i) => ({ rowId: `f${i}`, entity: `E${i % 50}`, key: `k${i}`, value: `v${i}`, turn: 1 })),
        cognition: [],
        pledges: [],
    };
    const g = buildStarGraph(big);
    assert.ok(g.nodes.length <= 80, `节点总帽 80（实际 ${g.nodes.length}）`);
    assert.ok(g.edges.every((e) => g.nodes.some((n) => n.id === e.a) && g.nodes.some((n) => n.id === e.b)), '帽后边不悬挂');
    // 布局缓存：同输入第二次命中（模块级 Map 登记，不重算力导向）
    assert.equal(__layoutCache.size, 1, '首次调用登记布局缓存');
    const g2 = buildStarGraph(big);
    assert.equal(__layoutCache.size, 1, '同输入命中缓存不重复登记');
    assert.deepEqual(g2.nodes.map((n) => [n.id, n.x, n.y]), g.nodes.map((n) => [n.id, n.x, n.y]), '缓存返回同布局');
    // 小图正常（不被帽/缓存破坏）
    const small = { facts: [{ rowId: 'f1', entity: '用户', key: 'env', value: 'EKS', turn: 1 }], cognition: [], pledges: [] };
    const g3 = buildStarGraph(small);
    assert.ok(g3.nodes.length > 0 && g3.nodes.length <= 80);
    assert.ok(g3.edges.every((e) => Number.isFinite(e.curve)), '边弧度正常');
    assert.ok(__layoutCache.size >= 2, '不同图各自登记');
});

test('client.js 浏览器：大账本分页 cap（P2——万行不卡 DOM）', () => {
    const { BrowserView } = loadClientWithStates(Array(24).fill(null));
    const bigLedger = {
        facts: Array.from({ length: 500 }, (_, i) => ({ rowId: `f${i}`, entity: 'E', key: `k${i}`, value: `v${i}`, turn: i + 1 })),
        cognition: [],
        pledges: [],
    };
    const els = flattenEls(BrowserView({ overview: browserOverview, ledger: bigLedger, browserUI: { kind: 'all', q: '', sel: null }, trace: null }));
    const brows = els.filter((e) => e.props?.['data-action'] === 'browser-sel');
    assert.ok(brows.length <= 200, `渲染行 ≤200（实际 ${brows.length}）`);
    assert.ok(els.some((e) => String((e.kids ?? []).join('')).includes('未显示')), '有「还有 N 条未显示」提示');
    // 小账本不受影响（全量渲染）
    const els2 = flattenEls(BrowserView({ overview: browserOverview, ledger: browserLedger, browserUI: { kind: 'all', q: '', sel: null }, trace: null }));
    const brows2 = els2.filter((e) => e.props?.['data-action'] === 'browser-sel');
    assert.equal(brows2.length, 2, '小账本全量渲染');
});

test('P2 /doctor：能力健康 caps 并入（/capabilities 接线——能力健康是体检的一部分）', async (t) => {
    await withServer(t, async (get) => {
        const d = await get('doctor');
        assert.equal(d.body.ok, true);
        assert.ok(Array.isArray(d.body.value.caps), 'doctor 带能力健康 caps');
        const names = d.body.value.caps.map((c) => c.name);
        assert.deepEqual(names, ['index', 'lexical', 'hybrid'], '三能力固定顺序');
        assert.equal(typeof d.body.value.caps[0].ok, 'boolean');
        assert.ok(Array.isArray(d.body.value.degraded), '带 degraded 清单');
    });
});

test('client.js 体检 tab：渲染能力健康 caps（P2 /capabilities 接线）', () => {
    const doctorData = {
        healthScore: 90, currentTurn: 5, root: '/tmp/root', findings: [],
        caps: [
            { name: 'index', ok: true, reason: null },
            { name: 'lexical', ok: true, reason: null },
            { name: 'hybrid', ok: false, reason: 'embedding 未开启（config.embeddingEnabled ≠ true）', fix: '配置 embedding provider 且 embeddingEnabled=true' },
        ],
        degraded: ['hybrid'], healthy: ['index', 'lexical'],
    };
    const ex = loadClientWithStates(makeStates('doctor', 15, doctorData));
    const inner = flattenEls(ex.DoctorView({ data: doctorData }));
    const capRows = inner.filter((n) => n.props?.className === 'tc-cap-row');
    assert.equal(capRows.length, 3, '三能力各一行');
    assert.ok(inner.some((n) => (n.kids ?? []).join('').includes('embedding 未开启')), '降级原因呈现');
    assert.ok(inner.some((n) => (n.kids ?? []).join('').includes('embeddingEnabled=true')), '修法呈现');
    assert.ok(!inner.some((n) => n.type === 'button'), '只读：无写按钮');
    // 无 caps（旧后端）不崩
    const ex2 = loadClientWithStates(makeStates('doctor', 15, { healthScore: 80, currentTurn: 1, findings: [] }));
    const inner2 = flattenEls(ex2.DoctorView({ data: { healthScore: 80, currentTurn: 1, findings: [] } }));
    assert.ok(inner2.length > 0, '无 caps 不崩');
});

// ── 配置域（v0.27.0，对标 dsh-mnemon 配置面）：只读快照 + 技能视图 + 对话回执 ──

test('web /panel-config：旋钮白名单 + 存储状态 + 备份指纹（零写、无 apiKey 泄漏）', async (t) => {
    await withServer(t, async (get, root, post, req) => {
        const r = await get('panel-config');
        assert.equal(r.status, 200);
        const v = r.body.value;
        assert.equal(v.autoOpenPanel, true, '旋钮呈现');
        assert.equal(v.version, '0.0.0-test');
        assert.equal(v.autoRecall, true, '未注入的旋钮走安全默认（autoRecall 缺省开，与 dsh 一致）');
        // 生产 resolveConfig 是 `autoAccept = c.autoAccept !== false`（缺省开），panelConfigView
        // 必须同口径（!== false）；旧断言「缺省关」测的是 mock 路径，与生产相反。
        assert.equal(v.autoAccept, true, 'autoAccept 缺省开（与 resolveConfig !== false 一致）');
        // P2#9：后端 SETTINGS_FIELDS 允许改 autoProposeScope，视图必须回显（否则前端改不了/看不见）
        assert.equal(v.autoProposeScope, 'broad', '抽取范围默认 broad（与 resolveConfig 一致）');
        // dsh-entry 的 createApiHandler 白名单必须递这个字段（生产面板才可见）
        const entry = readFileSync(new URL('../lib/dsh-entry.js', import.meta.url), 'utf8');
        assert.match(entry, /autoProposeScope:\s*config\.autoProposeScope/, 'dsh-entry 面板配置白名单含 autoProposeScope');
        assert.ok(v.root, '带账本目录');
        assert.ok(v.storage && typeof v.storage.engine === 'string', '带存储引擎');
        assert.ok(v.index && typeof v.index.available === 'boolean', '带索引状态');
        assert.ok(v.ledgerRows && typeof v.ledgerRows.facts === 'number', '带各账行数');
        assert.ok(v.backup && v.backup.format === 'taichu-capsule', '带备份格式');
        assert.ok(v.backup.commands.pack.includes('capsule.mjs pack'), '带打胶囊命令');
        assert.ok(v.backup.commands.unpack.includes('capsule.mjs unpack'), '带解包命令');
        assert.ok(v.backup.snapshotDigest && typeof v.backup.snapshotDigest === 'string', '带快照指纹');
        assert.ok(!JSON.stringify(v).includes('apiKey'), '不泄漏 apiKey');
        // 写面红线：配置页与技能页都只读，POST 一律 405
        const p1 = await req('POST', 'panel-config', { payload: { autoOpenPanel: false } });
        assert.equal(p1.status, 405, '配置页不可写');
        const p2 = await req('POST', 'skills', { payload: { name: 'x' } });
        assert.equal(p2.status, 405, '技能页不可写');
    });
});

test('web /skills：只读视图 latest + crystallizable，零写', async (t) => {
    await withServer(t, async (get, root) => {
        const { writeFileSync } = await import('node:fs');
        writeFileSync(join(root, 'skills.json'), JSON.stringify([
            { id: 'K1', name: '迁移', goal: '迁库', steps: ['备份', '影子跑', '灰度'], outcome: 'success', turn: 1, ts: 't1' },
            { id: 'K2', name: '迁移', goal: '迁库', steps: ['备份', '影子跑', '灰度'], outcome: 'success', turn: 2, ts: 't2' },
            { id: 'K3', name: '迁移', goal: '迁库', steps: ['备份', '影子跑', '灰度'], outcome: 'success', turn: 3, ts: 't3' },
        ]));
        const r = await get('skills');
        assert.equal(r.status, 200);
        const v = r.body.value;
        assert.equal(v.total, 3, '原始行数');
        assert.equal(v.latest.length, 1, '同名折叠成最新一版');
        assert.equal(v.latest[0].uses, 3, '复用次数从全部行算');
        assert.equal(v.crystallizable.length, 1, '达到阈值进可结晶建议');
        assert.ok(v.crystallizable[0].advice.includes('固化'), '建议文案');
        assert.ok(v.note.includes('只读'), '声明只读');
    });
});

test('client.js ConfigView：旋钮可编辑（checkbox/number + 保存按钮），存储备份仍只读', () => {
    const data = {
        autoOpenPanel: true, autoRecall: true, autoRecallHits: 3, autoRecallChars: 800,
        autoRecallMinRatio: 0.18, autoPropose: true, autoProposeSemantic: false,
        autoProposeMaxPerMessage: 2, autoAccept: false, autoAcceptMaxPerMessage: 2,
        embeddingEnabled: false, minHitRatio: 0.25, retentionTurns: 0,
        root: '/Users/x/.taichu', settingsPath: '/Users/x/.taichu/settings.json',
        storage: { engine: 'json', sqliteAvailable: true, maxLedgerRows: 12, suggested: false },
        index: { available: true, chunks: 5, vectors: 0, mode: 'lexical' },
        ledgerRows: { facts: 2, skills: 3 },
        backup: { format: 'taichu-capsule', version: 1, snapshotDigest: 'abcdef1234567890', commands: { pack: 'node scripts/capsule.mjs pack --root X', unpack: 'node scripts/capsule.mjs unpack ...' }, note: '本地 CLI' },
    };
    const ex = loadClientWithStates(makeStates('status'));
    const inner = flattenEls(ex.ConfigView({ data }));
    const text = inner.map((n) => (n.kids ?? []).join('')).join(' ');
    const inputs = inner.filter((n) => n.type === 'input');
    const boxes = inputs.filter((n) => n.props?.type === 'checkbox');
    const nums = inputs.filter((n) => n.props?.type === 'number');
    assert.equal(boxes.length, 5, '5 个布尔开关');
    assert.equal(nums.length, 12, '12 个数值旋钮（7 行为 + 5 面板布局）');
    const uiKeys = ['panelMarginLeft', 'panelMarginRight', 'panelMarginTop', 'panelMarginBottom', 'panelMaxWidth'];
    assert.ok(uiKeys.every((k) => nums.some((n) => n.props['data-cfg-key'] === k)), '5 个面板布局旋钮（四边边距+限宽）');
    assert.ok(boxes.every((n) => typeof n.props['data-cfg-key'] === 'string'), '每个输入带 data-cfg-key');
    assert.equal(boxes.find((n) => n.props['data-cfg-key'] === 'autoRecall')?.props.defaultChecked, true, '开关呈现当前值');
    assert.equal(boxes.find((n) => n.props['data-cfg-key'] === 'autoAccept')?.props.defaultChecked, false, '关闭项不误勾');
    assert.equal(nums.find((n) => n.props['data-cfg-key'] === 'autoRecallHits')?.props.defaultValue, 3, '数值呈现当前值');
    assert.ok(inner.some((n) => n.props?.['data-action'] === 'cfg-save'), '保存按钮');
    // P2#9：autoProposeScope 后端 SETTINGS_FIELDS 已允许改，前端必须暴露（否则用户改不了）
    const sels = flattenEls(inner.filter((n) => n.type === 'select'));
    assert.equal(sels.filter((n) => n.type === 'select').length, 1, '1 个下拉（枚举旋钮用 select）');
    const sel = sels.find((n) => n.type === 'select');
    assert.equal(sel.props['data-cfg-key'], 'autoProposeScope', '抽取范围旋钮');
    assert.equal(sel.props.defaultValue, 'broad', '呈现当前值');
    assert.deepEqual(sels.filter((n) => n.type === 'option').map((n) => n.props.value), ['cue', 'broad'], '两档可选');
    // cfg-save 必须识别 select（枚举走字符串），否则被数字收口打成 NaN 拒存
    const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    const saveIdx = src.indexOf("action === 'cfg-save'");
    assert.ok(saveIdx > 0, 'cfg-save 分支存在');
    assert.match(src.slice(saveIdx, saveIdx + 1400), /tagName === 'SELECT'/, 'cfg-save 识别 select 走字符串');
    assert.ok(text.includes('重启 dsh 生效'), '如实提示不热更新');
    assert.ok(text.includes('abcdef123456') && text.includes('capsule.mjs pack'), '备份区仍只读呈现');
    assert.ok(!text.includes('自动入账已开'), 'autoAccept=false 不出风险警告');
    const on = flattenEls(ex.ConfigView({ data: { ...data, autoAccept: true } }));
    const onText = on.map((n) => (n.kids ?? []).join('')).join(' ');
    assert.ok(onText.includes('不经确认直接落账'), 'autoAccept=true 出风险警告');
    // P2#10：resolveConfig 有 `if (c.autoAccept) c.autoPropose = true`——警告必须如实说联动，
    // 否则用户关了 autoPropose 保存，重启被拉回 true，UI 与生效值不一致且无从知晓。
    assert.ok(onText.includes('联动'), '警告如实提示 autoAccept 会强制打开自动抽取（联动）');
    assert.ok(flattenEls(ex.ConfigView({ data: null })).length > 0, 'null 不崩');
});

test('client.js SkillsView：KPI + 成功率条 + 步骤 chip + 结晶建议，纯只读', () => {
    const data = {
        total: 4,
        latest: [
            { id: 'K1', name: '迁库', goal: '迁库', steps: ['备份', '灰度'], outcome: 'success', version: 2, uses: 3, successCount: 3, lastTurn: 5 },
            { id: 'K2', name: '排查', goal: '查超时', steps: ['看日志', '抓包'], outcome: 'failure', version: 1, uses: 2, successCount: 0, lastTurn: 3 },
        ],
        crystallizable: [{ name: '迁库', advice: '用过 3 次，值得固化' }],
    };
    const ex = loadClientWithStates(makeStates('status'));
    const inner = flattenEls(ex.SkillsView({ data }));
    const text = inner.map((n) => (n.kids ?? []).join('')).join(' ');
    assert.equal(inner.filter((n) => n.props?.className === 'tc-skill-kpi').length, 4, '4 个 KPI 卡');
    assert.ok(text.includes('累计复用') && text.includes('5次'), 'KPI 汇总全部执行行');
    assert.equal(inner.filter((n) => n.props?.className === 'tc-skill-card').length, 2, '技能卡按条渲染');
    const bars = inner.filter((n) => n.props?.className === 'tc-skill-bar');
    assert.ok(bars.length >= 2, '每条技能带成功率条');
    const fills = inner.filter((n) => n.type === 'i');
    assert.ok(fills.some((n) => n.props?.style?.width === '100%'), '成功技能满格');
    assert.ok(fills.some((n) => n.props?.style?.width === '0%'), '失败技能空条');
    const steps = inner.filter((n) => n.props?.className === 'tc-skill-step');
    assert.deepEqual(steps.map((n) => (n.kids ?? []).join('')), ['备份', '灰度', '看日志', '抓包'], '步骤拆成 chip');
    assert.ok(text.includes('值得固化'), '结晶建议呈现');
    assert.ok(!inner.some((n) => n.type === 'button' || n.type === 'input'), '纯只读');
    const empty = flattenEls(ex.SkillsView({ data: { total: 0, latest: [], crystallizable: [] } }));
    assert.ok(empty.some((n) => (n.kids ?? []).join('').includes('还没记过技能')), '空账提示');
});

test('client.js TaichuTurnTail：closed 回合显示足迹，未 closed / 无足迹不渲染', async () => {
    const ex = loadClientWithStates(makeStates('status'));
    const { TaichuTurnTail } = ex;
    assert.ok(typeof TaichuTurnTail === 'function', 'turnTail 组件已导出');
    // 用可控 useState stub 单独跑组件：0=open, 1=footprint, 2=ref 无（useRef 单列）
    const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    let loaded;
    new Function('window', code)({ __ModuleLoader__: { load: (d) => { loaded = d; } } });
    const run = (states, footprints) => {
        let idx = 0;
        const reactStub = {
            createElement: (t, p, ...k) => ({ type: t, props: p || {}, kids: k }),
            useState: () => [states[idx++], () => {}],
            useEffect: (fn) => { /* 不执行副作用：footprint 由 states 直接注入 */ },
            useRef: () => ({ current: null }),
        };
        const inst = loaded.factory((name) => name === 'react' ? reactStub : null);
        // 覆写 apiGet 不可行（闭包），这里 states[1] 直接给足迹
        return flattenEls(inst.__internals.TaichuTurnTail({ turn: { status: 'closed', turn: 3 }, seq: 1, sessionId: 's1' }));
    };
    const withData = run([false, { n: 2, query: '迁移方案', sources: ['s1#1', 's2#8'], session: 's1' }]);
    const text = withData.map((n) => (n.kids ?? []).join('')).join(' ');
    assert.ok(text.includes('最近注入 2 条'), '注入条数呈现');
    assert.ok(withData.some((n) => n.props?.['data-action'] === 'tc-tt-toggle'), '展开按钮');
    const noData = run([false, null]);
    assert.equal(noData.length, 0, '无足迹不渲染');
});

// ── TurnTail 取数纪律（P2#5/#6/#7）───────────────────────────────────────────

test('client.js TaichuTurnTail：足迹请求 TTL 内复用（长会话不再 O(回合²) 全量拉）', async () => {
    const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    let loaded;
    new Function('window', code)({ __ModuleLoader__: { load: (d) => { loaded = d; } } });
    const realNow = Date.now;
    const realFetch = globalThis.fetch;
    let now = 1_000_000;
    let recallFetches = 0;
    Date.now = () => now;
    globalThis.fetch = async (url) => {
        if (String(url).includes('recall-trace')) recallFetches += 1;
        return { ok: true, json: async () => ({ ok: true, value: { available: true, entries: [{ session: 's1', n: 1 }] } }) };
    };
    try {
        // 单 factory 实例 + 每渲染重置状态游标：模块级缓存跨渲染存活（真实宿主就是单实例）
        let idx = 0;
        let states = [false, null];
        const reactStub = {
            createElement: (t, p, ...k) => ({ type: t, props: p || {}, kids: k }),
            useState: () => [states[idx++], () => {}],
            useEffect: (fn) => { fn(); }, // 执行副作用：足迹请求真的会发
            useRef: () => ({ current: { addEventListener() {}, removeEventListener() {} } }),
        };
        const inst = loaded.factory((name) => name === 'react' ? reactStub : null);
        const render = (sessionId) => {
            idx = 0; states = [false, null];
            return inst.__internals.TaichuTurnTail({ turn: { status: 'closed', turn: 3 }, seq: 1, sessionId });
        };
        const settle = () => new Promise((r) => setTimeout(r, 5));
        render('s1'); await settle();
        render('s1'); await settle();
        assert.equal(recallFetches, 1, 'TTL 内连续回合复用同一次 /recall-trace（否则长会话每回合全量拉 = O(n²)）');
        now += 6000;
        render('s1'); await settle();
        assert.equal(recallFetches, 2, 'TTL 过期后重新拉取新鲜足迹');
    } finally {
        Date.now = realNow;
        globalThis.fetch = realFetch;
    }
});

test('client.js TaichuTurnTail：sessionId 缺席/不匹配一律不渲染（不冒充别的会话足迹）', () => {
    const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    let loaded;
    new Function('window', code)({ __ModuleLoader__: { load: (d) => { loaded = d; } } });
    const footprint = { n: 2, query: '迁移方案', sources: ['s1#1'], session: 'OTHER' };
    const run = (states, props) => {
        let idx = 0;
        const reactStub = {
            createElement: (t, p, ...k) => ({ type: t, props: p || {}, kids: k }),
            useState: () => [states[idx++], () => {}],
            useEffect: () => {},
            useRef: () => ({ current: null }),
        };
        const inst = loaded.factory((name) => name === 'react' ? reactStub : null);
        return flattenEls(inst.__internals.TaichuTurnTail({ turn: { status: 'closed', turn: 3 }, seq: 1, ...props }));
    };
    assert.equal(run([false, footprint], {}).length, 0, 'sessionId 缺席 → fail-closed 不渲染');
    assert.equal(run([false, footprint], { sessionId: 's1' }).length, 0, 'session 不匹配 → 不渲染别的会话足迹');
    assert.ok(run([false, { ...footprint, session: 's1' }], { sessionId: 's1' }).length > 0, '匹配才渲染');
});

test('client.js TaichuTurnTail：click 代理 useEffect 带 []（不每渲染 add/remove listener）', () => {
    const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    const idx = code.indexOf('ttRef.current');
    assert.ok(idx > 0, 'click 代理 effect 存在');
    const block = code.slice(idx, idx + 400);
    assert.match(block, /removeEventListener\('click', onClick\);\s*\}, \[\]\);/, 'effect deps 为空数组（ref 不变，只绑一次）');
});

// ── panel-config 快照指纹缓存（P2#8）─────────────────────────────────────────
// panel-config 每次 GET 都跑 snapshotDigest（12 本账全量 sha256），大账本同步阻塞
// 几十 ms。配置页不要求逐请求实时指纹——30s TTL 足够；过期即回流盘上真相。

test('web cachedSnapshotDigest：TTL 内回缓存，过期重算；panel-config 走缓存版', async () => {
    const { cachedSnapshotDigest } = await import('../lib/web.js');
    const root = mkdtempSync(join(tmpdir(), 'taichu-digest-'));
    try {
        seedLedgers(root);
        const a = cachedSnapshotDigest(root, { now: 1000 });
        writeFileSync(join(root, 'facts.json'), '[]'); // TTL 内改盘
        const b = cachedSnapshotDigest(root, { now: 1000 + 29000 });
        assert.deepEqual(b, a, 'TTL 内直接回缓存（不再每请求全量 sha256）');
        const c = cachedSnapshotDigest(root, { now: 1000 + 31000 });
        assert.notDeepEqual(c, a, 'TTL 过期重算（盘上真相回流）');
        const src = readFileSync(new URL('../lib/web.js', import.meta.url), 'utf8');
        assert.match(src, /cachedSnapshotDigest\(root\)/, 'panel-config 端点用缓存版');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

// ── 配置写面（POST /panel-settings）：白名单旋钮 → settings.json，非账本 ──

test('web POST /panel-settings：写旋钮后 GET 可见，保留未知键，不碰账本', async (t) => {
    await withServer(t, async (get, root, post) => {
        seedLedgers(root);
        const before = readFileSync(join(root, 'facts.json'), 'utf8');
        // 先埋一个未知键，验证合并写入不会抹掉用户其他覆盖
        writeFileSync(join(root, 'settings.json'), JSON.stringify({ customThing: 'keep-me', autoAccept: true }));

        const saved = await post('panel-settings', { patch: { autoRecall: false, autoRecallHits: 7, autoAccept: false, autoProposeScope: 'cue' } });
        assert.equal(saved.status, 200, JSON.stringify(saved.body));
        assert.equal(saved.body.value.applied.autoRecall, false);
        assert.equal(saved.body.value.applied.autoProposeScope, 'cue', '枚举旋钮可写');
        assert.equal(saved.body.value.unknownKeysKept, 1);
        assert.ok(saved.body.value.note.includes('重启 dsh'), '如实提示不热更新');

        const onDisk = JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8'));
        assert.equal(onDisk.customThing, 'keep-me', '未知键保留');
        assert.equal(onDisk.autoRecall, false);
        assert.equal(onDisk.autoRecallHits, 7);
        assert.equal(readFileSync(join(root, 'facts.json'), 'utf8'), before, '账本文件一个字节没动');

        const fresh = await get('panel-config');
        assert.equal(fresh.status, 200);
        assert.equal(fresh.body.value.autoRecall, false, '刷新看到刚写的值（非进程旧快照）');
        assert.equal(fresh.body.value.autoRecallHits, 7);
        assert.equal(fresh.body.value.autoAccept, false);
        assert.equal(fresh.body.value.autoProposeScope, 'cue', '刷新看到刚写的枚举值');
        assert.equal(fresh.body.value.settings.customThing, undefined, '覆盖层只回白名单，未知键不回显');
        assert.equal(fresh.body.value.settings.autoRecall, false);
        assert.equal(fresh.body.value.editable, true);
        assert.equal(fresh.body.value.restartRequired, true);
    });
});

test('web POST /panel-settings：白名单外旋钮 / 坏类型 / 坏 JSON 一律拒绝，且不留半截文件', async (t) => {
    await withServer(t, async (get, root, post) => {
        for (const [patch, code] of [
            [{ root: '/tmp/evil' }, 'SETTING_NOT_ALLOWED'],
            [{ apiKey: 'leak' }, 'SETTING_NOT_ALLOWED'],
            [{ embeddingModel: 'x' }, 'SETTING_NOT_ALLOWED'],
            [{ autoRecall: 'false' }, 'BAD_SETTING'],
            [{ autoRecallHits: 0 }, 'BAD_SETTING'],
            [{ autoRecallHits: 1.5 }, 'BAD_SETTING'],
            [{ minHitRatio: 2 }, 'BAD_SETTING'],
            [{ autoProposeScope: 'all' }, 'BAD_SETTING'],
            [{}, 'EMPTY_PATCH'],
        ]) {
            const r = await post('panel-settings', { patch });
            assert.equal(r.status, 400, `${JSON.stringify(patch)} → ${r.status}`);
            assert.equal(r.body.error.code, code, JSON.stringify(patch));
        }
        assert.equal(existsSync(join(root, 'settings.json')), false, '全被拒 → 没建文件');

        writeFileSync(join(root, 'settings.json'), '{not json');
        const broken = await post('panel-settings', { patch: { autoRecall: false } });
        assert.equal(broken.status, 422);
        assert.equal(broken.body.error.code, 'BAD_SETTINGS_FILE');
        assert.equal(readFileSync(join(root, 'settings.json'), 'utf8'), '{not json', '坏文件原样保留，不覆盖用户数据');
        assert.equal(existsSync(join(root, 'settings.json.tmp-1')), false, '没留临时文件');
    });
});

// ── panel-settings Origin 闸（P1）────────────────────────────────────────────
// 浏览器 fetch POST 必带 Origin，curl/本机脚本不带。FENCE 是硬编码常量（任何本机
// 页面都能带上），单靠它挡不住「静默改行为旋钮（如把 autoAccept 打开）」——写面
// 必须证明自己来自浏览器。读面不受影响（Origin 缺席仍放行）。

test('web POST /panel-settings：Origin 必带（缺席 403，非本机 Origin 仍拒）', async (t) => {
    await withServer(t, async (get, root, post) => {
        seedLedgers(root);
        const noOrigin = await post('panel-settings', { patch: { autoRecall: false } }, { headers: { noOrigin: true } });
        assert.equal(noOrigin.status, 403, '无 Origin = 脚本流量，拒');
        assert.equal(noOrigin.body.error.code, 'ORIGIN_REQUIRED');
        assert.equal(existsSync(join(root, 'settings.json')), false, '被拒的请求不落盘');

        const ok = await post('panel-settings', { patch: { autoRecall: false } });
        assert.equal(ok.status, 200, JSON.stringify(ok.body), '带 Origin（浏览器行为）放行');

        const evil = await post('panel-settings', { patch: { autoRecall: false } }, { headers: { origin: 'https://evil.example' } });
        assert.equal(evil.status, 403, 'Origin 非本机仍拒（既有 admissionCheck 闸）');

        // 读面不收紧：无 Origin 的 GET 照常（admissionCheck 原语义）
        const readNoOrigin = await get('panel-config', {}, { headers: { noOrigin: true } });
        assert.equal(readNoOrigin.status, 200, '只读端点不要求 Origin');
    });
});

// ── ConfigView 非受控输入回显（P1）───────────────────────────────────────────
// ConfigView 用 defaultChecked/defaultValue（非受控），React 只在首次挂载应用默认值。
// 保存/刷新拉到新数据后若不重挂载，输入框保留旧值（用户误以为已保存）。挂载 key 必须
// 随 tick 变化，强制重建 DOM；cfg-save 成功后 setTick 触发重挂载 + 重拉。

test('client.js ConfigView：挂载 key 随 tick 变化，cfg-save 成功后 bump tick', () => {
    const data = { autoRecall: true, autoRecallHits: 3, autoAccept: false, storage: {}, index: {}, backup: {}, ledgerRows: {} };
    const at = (tick) => {
        const s = makeStates('storage', 21, data);
        s[20] = tick;
        const els = flattenEls(loadClientWithStates(s).TaichuPanel());
        return els.find((n) => typeof n.type === 'function' && n.type.name === 'ConfigView');
    };
    const v0 = at(0);
    const v1 = at(1);
    assert.ok(v0 && v1, 'storage 域渲染 ConfigView');
    assert.match(String(v0.props.key), /^v-/, 'key 带 tick 前缀');
    assert.notEqual(v0.props.key, v1.props.key, 'tick 变 → key 变 → 强制重挂载（非受控输入回显新值）');

    // cfg-save 成功路径必须 bump tick（保存后回显服务端真相，而不是留着输入框旧值）
    const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    const idx = code.indexOf("action === 'cfg-save'");
    assert.ok(idx > 0, 'cfg-save 分支存在');
    const block = code.slice(idx, idx + 1600);
    assert.match(block, /setTick\(\(v\) => v \+ 1\)/, 'cfg-save 成功后 setTick 强制 ConfigView 重挂载');
    assert.match(block, /taichu-settings-saved/, 'cfg-save 成功后广播 settings-saved（边距/限宽即时生效）');
});

test('web 写面红线：POST 其他端点仍 405，GET /panel-config 不写盘', async (t) => {
    await withServer(t, async (get, root, post) => {
        for (const action of ['skills', 'panel-config', 'overview', 'doctor']) {
            const r = await post(action, { patch: { autoRecall: false } });
            assert.equal(r.status, 405, `${action} 不该可写`);
        }
        assert.equal(existsSync(join(root, 'settings.json')), false, '405 分支没偷偷写文件');
        const r = await get('panel-config');
        assert.equal(r.status, 200);
        assert.equal(existsSync(join(root, 'settings.json')), false, 'GET 零写');
    });
});

// ── 样式升级契约（2026-12-20 截图事故回归）──────────────────────────────────
// 旧版 ensureStyles「有元素就 return」：DSH 热重载 JS 后旧 <style> 仍在 DOM，
// 新 CSS 一行进不去 → 面板裸 HTML（开关堆成一堆）。改为内容指纹比对，旧元素原地升级。

test('client.js ensureStyles：旧 style 元素自动升级，不重复建元素', () => {
    const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    let loaded;
    new Function('window', code)({ __ModuleLoader__: { load: (d) => { loaded = d; } } });
    const reactStub = {
        createElement: (t, p, ...k) => ({ type: t, props: p || {}, kids: k }),
        useState: () => [null, () => {}], useEffect: () => {}, useRef: () => ({ current: null }),
    };
    const oldStyle = { id: 'taichu-panel-style', textContent: '/* OLD CSS — 没有配置域样式 */' };
    let appended = 0;
    const documentStub = {
        head: { appendChild: () => { appended += 1; } },
        getElementById: (id) => (id === 'taichu-panel-style' ? oldStyle : null),
        createElement: (tag) => ({ tag, id: '', textContent: '' }),
    };
    const prevDocument = globalThis.document;
    globalThis.document = documentStub;
    try {
        const ex = loaded.factory((name) => (name === 'react' ? reactStub : null));
        ex.apply({ effect: () => {}, slots: { inject: () => {}, register: () => {} } });
        assert.ok(oldStyle.textContent.includes('.tc-cfg-toggle'), '旧元素被原地升级成新 CSS');
        assert.ok(oldStyle.textContent.includes('.tc-skill-card'), '技能卡样式一并升级');
        assert.equal(appended, 0, '不重复建 style 元素');
        // 再 apply 一次：内容已一致，零写入
        const before = oldStyle.textContent;
        ex.apply({ effect: () => {}, slots: { inject: () => {}, register: () => {} } });
        assert.equal(oldStyle.textContent, before, '内容一致时不再覆写');
    } finally {
        if (prevDocument === undefined) delete globalThis.document;
        else globalThis.document = prevDocument;
    }
});

// ── 总览叙事层（v0.28 阶段一）：脉搏 / 待办 / 容量 / 注入轨迹 ─────────────────
// 红线：足迹是内存态纯读，不伪造轮号（footprint 只有 at，没有 turn 字段）。

test('client.js StatusView：有 trace 时渲染脉搏 + 注入轨迹，无命中如实显示', () => {
    const overview = {
        version: '0.26.3', root: '/tmp/root', currentTurn: 17,
        ledgers: {
            facts: { rows: 12 }, cognition: { rows: 4 }, skills: { rows: 2 },
            pledges: { rows: 5, open: 2, overdue: 1 },
            candidates: { rows: 3, pending: 2 },
        },
        index: { available: true, chunks: 128, vectors: 0, mode: 'hybrid' },
        storage: { engine: 'json', suggested: false, maxLedgerRows: 10000 },
        invalidRows: { total: 0 },
    };
    const trace = { available: true, entries: [
        { session: 's1', query: 'Redis 迁移方案', n: 3, sources: ['facts#f1', 'cognition#c2', 'candidates#c9'], injected: true, at: Date.now() - 5000 },
        { session: 's1', query: '无关问题', n: 0, sources: [], injected: false, at: Date.now() - 60000 },
    ] };
    const ex = loadClientWithStates(makeStates('status'));
    const els = flattenEls(ex.StatusView({ overview, trace }));
    const text = els.map((n) => (n.kids ?? []).join('')).join(' ');
    assert.ok(els.some((n) => n.props?.className === 'tc-pulse'), '有足迹应渲染脉搏条');
    assert.ok(text.includes('注入 3 条') && text.includes('事实'), '脉搏显示最近注入，来源 chip 语义化（facts#f1 → 事实）');
    assert.ok(!text.includes('facts#f1'), '原始 source#anchor 不直接上界面');
    assert.ok(text.includes('5 秒前'), '相对时间不冒充轮号');
    assert.ok(els.some((n) => n.props?.className === 'tc-tl-row'), '应渲染注入轨迹');
    assert.ok(text.includes('无命中 · 未注入'), '零命中轮次如实呈现');
    assert.ok(!text.includes('查询「'), '轨迹不再渲染查询行（设计稿对齐）');
    assert.ok(els.filter((n) => n.props?.className === 'tc-kpi').length === 4, '4 大数字卡不回归');
    assert.ok(els.some((n) => n.props?.className === 'tc-tl-turn'), '轨迹应有相对轮次列（不冒充真轮号）');
    // chip 配色按来源语义：facts→青 c，candidates→琥珀 a
    const chips = els.filter((n) => n.props?.className?.startsWith('tc-chip'));
    assert.ok(chips.some((n) => n.props.className.includes(' c') || n.props.className.endsWith(' c')), '事实 chip 应为青色');
    assert.ok(chips.some((n) => n.props.className.endsWith(' a')), '候选 chip 应为琥珀色');
});

test('client.js StatusView：无 trace / 端点缺席时叙事层不渲染，不伪造数据', () => {
    const overview = {
        version: '0.26.3', root: '/tmp/root',
        ledgers: { candidates: { pending: 0 }, pledges: { open: 0, overdue: 0 } },
        index: { available: true, chunks: 0, mode: 'lexical' },
        storage: { engine: 'json', suggested: false, maxLedgerRows: 10000 },
    };
    const ex = loadClientWithStates(makeStates('status'));
    // 完全没传 trace（旧宿主/测试直调）
    const noTrace = flattenEls(ex.StatusView({ overview }));
    assert.ok(!noTrace.some((n) => n.props?.className === 'tc-pulse'), '无 trace 不渲染脉搏');
    assert.ok(!noTrace.some((n) => n.props?.className === 'tc-tl-row'), '无 trace 不渲染轨迹');
    // 端点缺席
    const absent = flattenEls(ex.StatusView({ overview, trace: { available: false, entries: [] } }));
    assert.ok(!absent.some((n) => n.props?.className === 'tc-pulse'), '端点缺席不渲染脉搏');
    // 端点在但无足迹
    const empty = flattenEls(ex.StatusView({ overview, trace: { available: true, entries: [] } }));
    const emptyText = empty.map((n) => (n.kids ?? []).join('')).join(' ');
    assert.ok(empty.some((n) => n.props?.className === 'tc-pulse'), '端点在应渲染脉搏占位');
    assert.ok(emptyText.includes('发一条消息后'), '无足迹给引导文案，不伪造');
    assert.ok(emptyText.includes('尚无足迹'), '轨迹空占位');
});

test('client.js 总览落地：status 域并行拉 overview + recall-trace（复用 state 17）', async () => {
    const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    let loaded;
    new Function('window', code)({ __ModuleLoader__: { load: (d) => { loaded = d; } } });
    let stateIdx = 0;
    const effects = [];
    const states = Array(24).fill(null);
    states[0] = 'status'; states[19] = true;
    const reactStub = {
        createElement: (t, p, ...k) => ({ type: t, props: p || {}, kids: k }),
        useState: () => [states[stateIdx++], () => {}],
        useEffect: (fn) => { effects.push(fn); }, useRef: () => ({ current: null }),
    };
    const ex = loaded.factory((name) => (name === 'react' ? reactStub : null)).__internals;
    ex.TaichuPanel();
    const urls = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
        urls.push(String(url));
        const isTrace = String(url).includes('recall-trace');
        return { status: 200, json: async () => ({ ok: true, value: isTrace ? { available: true, entries: [] } : { version: '0.26.3', root: '/tmp/root', ledgers: {} } }) };
    };
    try {
        effects[0]();
        await new Promise((r) => setImmediate(r));
        assert.ok(urls.some((u) => u.includes('action=overview')), '落地状态页未拉 overview');
        assert.ok(urls.some((u) => u.includes('action=recall-trace')), '落地状态页未拉注入足迹——脉搏条永远空');
        assert.ok(urls.some((u) => u.includes('action=candidates')), 'KPI②「最久 N 轮」需要候选真值');
        assert.ok(urls.some((u) => u.includes('action=pledges')), 'KPI③「本轮到期」需要承诺真值');
    } finally {
        globalThis.fetch = realFetch;
    }
});
