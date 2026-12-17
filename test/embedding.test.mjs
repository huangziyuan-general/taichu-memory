// test/embedding.test.mjs — embedding opt-in 配件（v0.4.0）。
// 覆盖：cosine / fuseRanks 纯函数、embedder 客户端（mock fetch）、syncVectors 增量与
// 陈旧重嵌、vecSearch 排序与维度闸、hybridSearch 救词法盲区（q10 同款形态）与
// 回归安全（queryVec=null ≡ 纯词法）、pruneSource 连向量清。

import test from 'node:test';
import assert from 'node:assert/strict';
import { cosine, fuseRanks, RRF_K, makeEmbedder } from '../lib/embedding.js';
import {
    openIndex, upsertChunks, syncVectors, vecSearch, hybridSearch,
    searchChunks, pruneSource, encodeVec, decodeVec,
} from '../lib/recall.js';

// ── 纯函数 ───────────────────────────────────────────────────────────────────

test('cosine：同向=1 / 正交=0 / 零向量=0 / 维度不一致抛错', () => {
    const a = new Float32Array([1, 0, 2]);
    assert.ok(Math.abs(cosine(a, new Float32Array([2, 0, 4])) - 1) < 1e-6);
    assert.equal(cosine(a, new Float32Array([0, 1, 0])), 0);
    assert.equal(cosine(a, new Float32Array([0, 0, 0])), 0);
    assert.throws(() => cosine(a, new Float32Array([1, 2])), /维度不一致/);
    assert.throws(() => cosine([1], [2]), /Float32Array/);
});

test('fuseRanks：双榜合并 / 并列稳定 / 只在一榜出现的候选得分', () => {
    // 榜A：a b c；榜B：b d——a 只在 A（rank1），d 只在 B（rank2），b 双榜
    const out = fuseRanks([['a', 'b', 'c'], ['b', 'd']], { k: 60 });
    const scoreOf = Object.fromEntries(out.map((x) => [x.key, x.score]));
    // b 双榜（1/61+1/62）→ 最高
    assert.equal(out[0].key, 'b');
    assert.ok(Math.abs(scoreOf.a - 1 / (RRF_K + 1)) < 1e-9);
    assert.ok(Math.abs(scoreOf.d - 1 / (RRF_K + 2)) < 1e-9);
    assert.ok(scoreOf.a > scoreOf.c); // c 在 A 的 rank3，分最低
});

// ── embedder 客户端 ──────────────────────────────────────────────────────────

/** 造一个 OpenAI 兼容 mock fetch：按文本长度返回 3 维向量（可预测、可断言）。 */
function mockFetchOk() {
    return async (url, init) => {
        const body = JSON.parse(init.body);
        const data = body.input.map((t) => ({ index: body.input.indexOf(t), embedding: [t.length, 1, 0] }));
        return { ok: true, status: 200, json: async () => ({ data }) };
    };
}

test('makeEmbedder：成功路径分批 + 顺序还原', async () => {
    const embed = makeEmbedder({ baseUrl: 'https://api.example.com/v1/', apiKey: 'sk-x', model: 'm1', batch: 2, fetchImpl: mockFetchOk() });
    const r = await embed(['aaa', 'b', 'ccccc']);
    assert.equal(r.ok, true);
    assert.equal(r.vectors.length, 3);
    assert.deepEqual([...r.vectors[0]], [3, 1, 0]); // 长度 3 → [3,1,0]，顺序没乱
    assert.deepEqual([...r.vectors[1]], [1, 1, 0]);
});

test('makeEmbedder：HTTP 错误 / 响应畸形 / 空文本 → ok:false，绝不返回半份向量', async () => {
    const embedFail = makeEmbedder({
        baseUrl: 'https://api.example.com/v1', model: 'm1',
        fetchImpl: async () => ({ ok: false, status: 401, text: async () => 'bad key' }),
    });
    const f = await embedFail(['x']);
    assert.equal(f.ok, false);
    assert.match(f.reason, /HTTP 401/);
    assert.equal(f.vectors, null);

    const embedBad = makeEmbedder({
        baseUrl: 'https://api.example.com/v1', model: 'm1',
        fetchImpl: async () => ({ ok: true, json: async () => ({ data: [{ index: 0, embedding: [1] }] }) }),
    });
    const b = await embedBad(['x', 'y']);
    assert.equal(b.ok, false); // 期望 2 条收到 1 条 → 整批作废
    assert.match(b.reason, /响应异常/);

    const embedEmpty = makeEmbedder({ baseUrl: 'https://api.example.com/v1', model: 'm1', fetchImpl: mockFetchOk() });
    const e = await embedEmpty([' ']);
    assert.equal(e.ok, false);

    assert.throws(() => makeEmbedder({ baseUrl: '', model: 'm1' }), /baseUrl 必填/);
    assert.throws(() => makeEmbedder({ baseUrl: 'https://x/v1', model: '' }), /model 必填/);
});

test('makeEmbedder：usage 捕获（单批透传 / 多批累加 / 空清单 / 失败 null）', async () => {
    // mock：usage.prompt_tokens = 本批输入总字符数（可预测、可断言逐批累加）
    const usageMock = () => async (url, init) => {
        const body = JSON.parse(init.body);
        const chars = body.input.join('').length;
        return {
            ok: true, status: 200,
            json: async () => ({
                data: body.input.map((t, i) => ({ index: i, embedding: [1, 0, 0] })),
                usage: { prompt_tokens: chars, total_tokens: chars },
            }),
        };
    };

    // 单批带 usage → 透传并归一（embedding 没有 completion，恒 null）
    const embed = makeEmbedder({ baseUrl: 'https://x/v1', model: 'm', batch: 2, fetchImpl: usageMock() });
    const r1 = await embed(['aaa', 'bb']);
    assert.equal(r1.ok, true);
    assert.deepEqual(r1.usage, { promptTokens: 5, completionTokens: null, totalTokens: 5 });

    // 多批（3 条 / batch=2 → 2 批）：usage 逐批累加（5 + 1）
    const r2 = await embed(['aaa', 'bb', 'c']);
    assert.equal(r2.vectors.length, 3);
    assert.deepEqual(r2.usage, { promptTokens: 6, completionTokens: null, totalTokens: 6 });

    // 空清单短路：没花钱 → 全 0（表示确实零调用零消耗）
    const e = await embed([]);
    assert.equal(e.ok, true);
    assert.deepEqual(e.vectors, []);
    assert.deepEqual(e.usage, { promptTokens: 0, completionTokens: null, totalTokens: 0 });

    // 成功但响应不带 usage → 全 null（「有就加、全 null 才 null」的锚点）
    const noUsage = makeEmbedder({
        baseUrl: 'https://x/v1', model: 'm',
        fetchImpl: async (url, init) => {
            const body = JSON.parse(init.body);
            return { ok: true, status: 200, json: async () => ({ data: body.input.map((t, i) => ({ index: i, embedding: [1, 0, 0] })) }) };
        },
    });
    const nu = await noUsage(['x']);
    assert.equal(nu.ok, true);
    assert.equal(nu.usage, null);

    // 累加规则锁定：有就加、全 null 才 null——一批缺 usage 不清零另一批的已知数
    let call = 0;
    const mixed = makeEmbedder({
        baseUrl: 'https://x/v1', model: 'm', batch: 1,
        fetchImpl: async (url, init) => {
            const body = JSON.parse(init.body);
            call += 1;
            const withUsage = call === 1; // 第一批带 usage，第二批不带
            return {
                ok: true, status: 200,
                json: async () => ({
                    data: body.input.map((t, i) => ({ index: i, embedding: [1, 0, 0] })),
                    ...(withUsage ? { usage: { prompt_tokens: 9, total_tokens: 9 } } : {}),
                }),
            };
        },
    });
    const mx = await mixed(['ab', 'cd']);
    assert.equal(mx.ok, true);
    assert.deepEqual(mx.usage, { promptTokens: 9, completionTokens: null, totalTokens: 9 });

    // 失败路径（HTTP 错误 / 空文本）→ ok:false 且 usage:null
    const fail = makeEmbedder({
        baseUrl: 'https://x/v1', model: 'm',
        fetchImpl: async () => ({ ok: false, status: 500, text: async () => 'boom' }),
    });
    const f = await fail(['x']);
    assert.equal(f.ok, false);
    assert.equal(f.usage, null);

    const emptyText = makeEmbedder({ baseUrl: 'https://x/v1', model: 'm', fetchImpl: usageMock() });
    const et = await emptyText([' ']);
    assert.equal(et.ok, false);
    assert.equal(et.usage, null);
});

// ── SQLite 向量层 ────────────────────────────────────────────────────────────

const CH = (source, anchor, text, label = '') => ({ source, anchor, seq: 0, text, label });

/** 确定性语义 mock：3 维，dims = [其它, 上新/灰度/影子库, 备份]。 */
function semanticEmbed() {
    return async (texts) => ({
        ok: true,
        vectors: texts.map((t) => {
            if (/上新|灰度|影子库|新规/.test(t)) return new Float32Array([0, 1, 0]);
            if (/备份|回滚/.test(t)) return new Float32Array([0, 0, 1]);
            return new Float32Array([1, 0, 0]);
        }),
    });
}

test('syncVectors：首次全嵌 → 未变跳过 → 文本变更重嵌 → 失败降级保持原状', async () => {
    const { ok, db } = await openIndex(':memory:');
    assert.ok(ok);
    const docs = [
        CH('s', 1, '迁移方案定了用 DTS 同步。'),
        CH('s', 2, '备份窗口定在凌晨两点。', '备份'),
    ];
    upsertChunks(db, docs);

    const r1 = await syncVectors(db, semanticEmbed());
    assert.equal(r1.embedded, 2);
    assert.equal(r1.skipped, 0);
    assert.equal(r1.degraded, false);

    // 未变：全跳过
    const r2 = await syncVectors(db, semanticEmbed());
    assert.equal(r2.embedded, 0);
    assert.equal(r2.skipped, 2);

    // 文本变更 → 只重嵌变更块
    upsertChunks(db, [CH('s', 2, '备份窗口改到凌晨三点。', '备份')]);
    const r3 = await syncVectors(db, semanticEmbed());
    assert.equal(r3.embedded, 1);
    assert.equal(r3.skipped, 1);

    // embedding 失败：向量表保持原状（陈旧但不被清），degraded 上报
    const broken = async () => ({ ok: false, vectors: null, reason: '网络炸了' });
    const r4 = await syncVectors(db, broken);
    assert.equal(r4.degraded, true);
    assert.match(r4.reason, /网络炸了/);
    assert.equal(r4.embedded, 0);
    const n = db.prepare('SELECT COUNT(*) AS n FROM vectors').get().n;
    assert.equal(n, 2);

    // 空语料：直接成功零嵌
    const { ok: ok2, db: db2 } = await openIndex(':memory:');
    await syncVectors(db2, semanticEmbed());
    const r5 = await syncVectors(db2, semanticEmbed());
    assert.equal(r5.embedded, 0);
});

test('vecSearch：余弦排序 + 维度不符降级', async () => {
    const { ok, db } = await openIndex(':memory:');
    upsertChunks(db, [
        CH('s', 1, '迁移方案定了用 DTS 同步。'),
        CH('s', 2, '上新必须先在影子库跑半小时。'),
        CH('s', 3, '备份窗口定在凌晨两点。'),
    ]);
    await syncVectors(db, semanticEmbed());
    const q = new Float32Array([0, 1, 0]); // 语义 = 上新簇
    const r = vecSearch(db, q, { limit: 8 });
    assert.equal(r.degraded, false);
    // 只有 anchor2 在该簇；anchor1/3 sim=0 被 minSim 闸掉——向量侧噪声不进榜
    assert.deepEqual(r.hits.map((h) => h.anchor), [2]);
    assert.ok(r.hits[0].sim > 0.999);
    // minSim 放开（=0）后零相似候选也会出现（排序垫底）
    const rLoose = vecSearch(db, q, { limit: 8, minSim: 0 });
    assert.deepEqual(rLoose.hits.map((h) => h.anchor), [2, 1, 3]);
    // 维度不符（换模型）→ degraded + 人话原因
    const bad = vecSearch(db, new Float32Array([1, 2, 3, 4]));
    assert.equal(bad.degraded, true);
    assert.match(bad.reason, /维度/);
    // upTo 时点闸门对向量榜同样有效
    const r2 = vecSearch(db, q, { limit: 8, upTo: 1 });
    assert.deepEqual(r2.hits, []);
});

test('hybridSearch：词法盲区被向量救回（q10 同款形态）', async () => {
    const { ok, db } = await openIndex(':memory:');
    // q10 同款：查询「上新流程是怎么规定的」，正文一个二元片段都撞不上
    upsertChunks(db, [
        CH('s', 1, '迁移方案定了用 DTS 同步，周五之前完成。'),
        CH('s', 8, '复盘会上定了一条新规：以后每次改索引，必须先在影子库跑半小时，再上灰度环境。', '教训-复盘新规'),
        CH('s', 9, '备份窗口定在凌晨两点，回滚预案每小时快照。'),
    ]);
    await syncVectors(db, semanticEmbed());

    // 对照：纯词法 0 命中（词法盲区确认）
    const lex = searchChunks(db, '上新流程是怎么规定的', { limit: 8 });
    assert.deepEqual(lex, []);

    // 混合：向量榜把 anchor 8 捞回来
    const q = new Float32Array([0, 1, 0]);
    const r = hybridSearch(db, '上新流程是怎么规定的', q, { limit: 8 });
    assert.equal(r.length, 1);
    assert.equal(r[0].anchor, 8);
    assert.ok(r[0].sim > 0.999);
    assert.ok(r[0].hitRatio < 0.25); // 词法闸门没用在这条候选上——这正是设计
    assert.match(r[0].snippet, /影子库/);

    // 双榜都命中的候选：RRF 融合排序 + sim 透出
    const q2 = new Float32Array([0, 0, 1]); // 备份簇，词法「备份窗口」也命中
    const r2 = hybridSearch(db, '备份窗口', q2, { limit: 8 });
    assert.equal(r2[0].anchor, 9);
    assert.ok(r2[0].sim > 0.999);

    // 双榜同命中另一簇：anchor1 词法（迁移方案/DTS）+ 向量（[1,0,0] 簇）都在榜
    const q3 = new Float32Array([1, 0, 0]);
    const r3 = hybridSearch(db, '迁移方案 DTS', q3, { limit: 8 });
    assert.equal(r3[0].anchor, 1);
    assert.ok(r3[0].sim > 0.999);
    // 不同簇的候选（sim=0 < minSim）不出现——向量侧闸门在融合里同样生效
    assert.ok(r3.every((h) => h.anchor !== 8));
});

test('回归安全：queryVec=null ≡ 纯 searchChunks（逐条对齐）', async () => {
    const { ok, db } = await openIndex(':memory:');
    upsertChunks(db, [
        CH('s', 1, '迁移方案定了用 DTS 同步，周五之前完成。'),
        CH('s', 2, '备份窗口定在凌晨两点。'),
    ]);
    const q = '迁移方案';
    const lex = searchChunks(db, q, { limit: 8, minHitRatio: 0.25 });
    const hyb = hybridSearch(db, q, null, { limit: 8, minHitRatio: 0.25 });
    assert.deepEqual(hyb.map((h) => `${h.source}:${h.anchor}:${h.seq}`), lex.map((h) => `${h.source}:${h.anchor}:${h.seq}`));
    assert.ok(hyb.every((h) => h.sim === null));
    // embedding 侧降级也不改词法结果（dsh-shell 测试覆盖工具层，这里测纯层等价）
    const hyb2 = hybridSearch(db, q, new Float32Array([9, 9, 9, 9, 9])); // 维度不符 → 降级
    assert.deepEqual(hyb2.map((h) => `${h.source}:${h.anchor}:${h.seq}`), lex.map((h) => `${h.source}:${h.anchor}:${h.seq}`));
});

test('pruneSource：向量与词法派生物一起清', async () => {
    const { ok, db } = await openIndex(':memory:');
    upsertChunks(db, [CH('s', 1, '迁移方案定了用 DTS。'), CH('t', 1, '备份窗口凌晨两点。')]);
    await syncVectors(db, semanticEmbed());
    const n = pruneSource(db, 's');
    assert.equal(n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM vectors').get().n, 1); // 只剩 t
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chunks').get().n, 1);
});

test('encode/decodeVec：Float32Array 往返无损', () => {
    const v = new Float32Array([0.5, -1.25, 3.75, 1e-7]);
    const back = decodeVec(encodeVec(v));
    assert.equal(back.length, 4);
    for (let i = 0; i < 4; i += 1) assert.equal(back[i], v[i]);
});
