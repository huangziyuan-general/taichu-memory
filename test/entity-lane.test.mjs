// test/entity-lane.test.mjs — v0.23.0 实体链接检索路（mem0 第三信号「entities linked
// across memories for retrieval boosting」+ MCP memory server「沿实体拉 observations」）。
// 纪律：纯函数、零 io；三开关缺省全关 = 老两路检索零变化。

import test from 'node:test';
import assert from 'node:assert/strict';
import { queryEntities, entityLane, temporalIntent, temporalEntityLane } from '../lib/entity-lane.js';
import { openIndex, upsertChunks, hybridSearch, renderHits, renderHitsExplain } from '../lib/recall.js';

// 别名账本（append-only 行形状，与 dsh-entry loadAliases 同形）
const aliasRows = [
    { alias: 'user', canonical: '用户', turn: 1 },
    { alias: '生产', canonical: '生产环境', turn: 1 },
];
// 事实：正文里**不含**「用户」二字——词法/向量都够不着，实体路才够得着
const facts = [
    { entity: '用户', key: 'env', value: 'EKS 影子集群', turn: 3 },
    { entity: '用户', key: 'env', value: 'EKS 双活', turn: 5 },
    { entity: '生产环境', key: 'region', value: 'ap-north-1', turn: 2 },
];

test('queryEntities：规范名与别名双向命中（别名归一到规范名）', () => {
    const byAlias = queryEntities('user 的部署环境', aliasRows);
    assert.ok(byAlias.some((m) => m.term === 'user' && m.entity === '用户' && m.via === 'alias'), '查别名 → 规范实体');
    const byCanon = queryEntities('用户的部署环境', aliasRows);
    assert.ok(byCanon.some((m) => m.term === '用户' && m.entity === '用户' && m.via === 'canonical'), '查规范名直接命中');
    // 二级归一：别名链 user→用户，「生产」→「生产环境」
    assert.ok(queryEntities('生产 region', aliasRows).some((m) => m.term === '生产' && m.entity === '生产环境' && m.via === 'alias'));
    assert.deepEqual(queryEntities('无关词', aliasRows), []);
    assert.deepEqual(queryEntities('', aliasRows), []);
    assert.deepEqual(queryEntities(null, aliasRows), []);
});

test('entityLane：查「user」够得着 用户·部署环境（词法盲区补全）', () => {
    const r = entityLane({ query: 'user', aliasRows, facts });
    assert.deepEqual(r.matched, [{ term: 'user', entity: '用户', via: 'alias' }]);
    assert.deepEqual(r.entities, ['用户']);
    // latestFactRows 只给**现行**值：env 键只有第 5 轮一条
    assert.equal(r.hits.length, 1, '现行值一条');
    const h = r.hits[0];
    assert.equal(h.source, 'ledger', '账本路来源标记（不进索引块 key 空间）');
    assert.equal(h.anchor, -1, 'anchor=-1 = 非索引块（RRF key 隔离 + 冷热/衰减豁免）');
    assert.equal(h.lane === undefined, true, 'lane 由 hybridSearch 融合侧打');
    assert.equal(h.value, 'EKS 双活', '现行值');
    assert.ok(h.snippet.includes('用户·env = EKS 双活'), 'snippet = 事实原文（派生不冒充事实）');
    assert.equal(h.hitRatio, 1);
    // as-of：upTo=3 → 现行值（第5轮）不可见，回退到第3轮值
    const past = entityLane({ query: 'user', aliasRows, facts, upTo: 3 });
    assert.equal(past.hits.length, 1);
    assert.equal(past.hits[0].value, 'EKS 影子集群');
    assert.equal(past.hits[0].turn, 3, 'hit 带 turn（as-of 审计）');
    // 实体不在账本 = 空路（不造假）
    assert.deepEqual(entityLane({ query: 'ghost', aliasRows, facts }).hits, []);
    assert.deepEqual(entityLane({ query: 'user', aliasRows, facts: [] }).hits, []);
});

test('temporalIntent：纯词法触发词（零模型；认不出 = none = 零变化）', () => {
    assert.deepEqual(temporalIntent('现在的环境'), { intent: 'now' });
    assert.deepEqual(temporalIntent('当前的状态'), { intent: 'now' });
    assert.equal(temporalIntent('第 3 轮的部署环境', {}).intent, 'past');
    assert.equal(temporalIntent('第 3 轮的部署环境', {}).upTo, 3, '带数字 = 那个轮号');
    assert.equal(temporalIntent('之前的环境', { fallbackUpTo: 9 }).upTo, 9, '不带数字 = 调用方 as-of');
    assert.equal(temporalIntent('上周的配置', {}).upTo, null, '不带数字且不传 fallback = null（调用方缺省 as-of）');
    assert.deepEqual(temporalIntent('部署环境的文档'), { intent: 'none' }, '认不出 = 全量（零变化）');
});

test('temporalEntityLane：缺省关一行不跑；开 + 触发词才选时点', () => {
    const off = temporalEntityLane({ query: '第 3 轮的 user', aliasRows, facts });
    assert.deepEqual(off, { intent: 'none', entities: [], hits: [] }, 'enabled 缺省 false = 空路');
    const on = temporalEntityLane({ query: '第 3 轮的 user', aliasRows, facts, enabled: true });
    assert.equal(on.intent, 'past');
    assert.deepEqual(on.hits.map((h) => h.value), ['EKS 影子集群']);
    const now = temporalEntityLane({ query: '现在 user 的环境', aliasRows, facts, enabled: true });
    assert.equal(now.intent, 'now');
    assert.deepEqual(now.hits.map((h) => h.value), ['EKS 双活'], 'now = 现行值');
    const none = temporalEntityLane({ query: '随便看看 user', aliasRows, facts, enabled: true });
    assert.deepEqual(none, { intent: 'none', entities: [], hits: [] }, '认不出时点 = 空路（调用方走老检索）');
});

test('hybridSearch 三路 RRF：实体候选无向量也进榜；老调用零变化', async () => {
    const { ok, db } = await openIndex(':memory:');
    assert.equal(ok, true);
    upsertChunks(db, [
        { source: 'doc', anchor: 1, seq: 0, text: '部署文档：集群跑在 EKS，回滚建在影子库。' },
        { source: 'doc', anchor: 2, seq: 0, text: '运维手册：值班表与告警阈值。' },
    ]);
    // 老调用（无 entityHits、无 explain）：形状与 v0.22 完全一致
    const old = hybridSearch(db, '部署文档', null, {});
    assert.ok(old.every((h) => h.sim === null), 'sim=null（词法候选）');
    assert.ok(old.every((h) => !('contrib' in h)), 'explain 缺省关 = 无 contrib 字段');
    assert.ok(old.every((h) => !('lane' in h)), 'lane 缺省不打');
    // 带实体路：ledger 候选并进 RRF（词法够不着「user」，实体路够得着）
    const ent = entityLane({ query: 'user', aliasRows, facts }).hits;
    const fused = hybridSearch(db, '部署', null, { entityHits: ent });
    const ledger = fused.filter((h) => h.lane === 'entity');
    assert.ok(ledger.length > 0, '实体路候选并进榜');
    assert.ok(ledger.every((h) => h.source === 'ledger' && h.anchor === -1));
    assert.ok(ledger.every((h) => Number.isFinite(h.score)), 'RRF 分落在 hit.score');
    // explain：每条带 contrib（三路归因）
    const explained = hybridSearch(db, '部署', null, { entityHits: ent, explain: true });
    assert.ok(explained.every((h) => Array.isArray(h.contrib)), 'explain=true 每条带 contrib');
    const lanes = new Set(explained.flatMap((h) => h.contrib));
    assert.ok(lanes.has('entity') && lanes.has('lexical'), '词法+实体两路归因');
    db.close();
});

test('renderHitsExplain：有 contrib 加路标签；无 contrib 与老 renderHits 同格式', async () => {
    const { ok, db } = await openIndex(':memory:');
    upsertChunks(db, [{ source: 'doc', anchor: 1, seq: 0, text: '部署文档：EKS。' }]);
    const ent = entityLane({ query: 'user', aliasRows, facts }).hits;
    const explained = hybridSearch(db, '部署', null, { entityHits: ent, explain: true });
    const lines = renderHitsExplain(explained);
    assert.ok(lines.some((l) => l.includes('［lexical')), '词法候选带［...］路标签');
    assert.ok(lines.some((l) => l.includes('entity')), '实体候选带 entity 标签');
    // 老 hit（无 contrib）= 与 renderHits 逐字一致（零变化）
    const plain = hybridSearch(db, '部署', null, {});
    assert.deepEqual(renderHitsExplain(plain), renderHits(plain), '无 contrib 时两种渲染同串');
    db.close();
});
