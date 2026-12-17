// test/perf-cache.test.mjs — 性能改动（v0.13.0）的正确性回归。
//
// 优化只要改变语义就是 bug。这里锁三件事：
//   ① 读缓存：写后回填、外部改写（别的进程）按 mtime+size 失效、clearReadCache 有效；
//   ② applyFactUpdates 的批量快照与「逐条重算」结果完全一致（幂等/冲突/同锚覆盖）；
//   ③ 向量解码缓存：hash 变了必须重读（不能拿旧向量给新块打分）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ledgerPaths, readLedger, writeLedger, clearReadCache } from '../lib/store.js';
import { applyFactUpdates } from '../lib/facts.js';
import { openIndex, upsertChunks, syncVectors, vecSearch, clearVectorCache } from '../lib/recall.js';

const ev = { kind: 'asserted', source: 'test' };

test('store 读缓存：写后回填 / 外部改写失效 / clearReadCache', () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-cache-'));
    const paths = ledgerPaths(root);
    try {
        writeLedger(paths.facts, [{ entity: '用户', key: 'a', value: '1', turn: 1, evidence: ev }]);
        assert.equal(readLedger(paths.facts).rows.length, 1);

        // 写后回填：本进程再读不走 parse，但内容必须是刚写的
        const two = [
            { entity: '用户', key: 'a', value: '1', turn: 1, evidence: ev },
            { entity: '用户', key: 'b', value: '2', turn: 2, evidence: ev },
        ];
        writeLedger(paths.facts, two);
        assert.equal(readLedger(paths.facts).rows.length, 2);

        // 模拟别的进程改写：绕过 writeLedger 直接落盘（mtime+size 变化必须让缓存失效）
        writeFileSync(paths.facts, JSON.stringify([{ entity: '外部', key: 'x', value: 'y', turn: 3, evidence: ev }], null, 4));
        const external = readLedger(paths.facts).rows;
        assert.equal(external.length, 1);
        assert.equal(external[0].entity, '外部');

        clearReadCache();
        assert.equal(readLedger(paths.facts).rows[0].entity, '外部');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('applyFactUpdates 批量快照 ≡ 逐条重算（幂等 / 同锚冲突 / 同批覆盖）', () => {
    const base = [
        { entity: '用户', key: '环境', value: 'TKE', turn: 1, evidence: ev },
        { entity: '用户', key: '时区', value: 'UTC+8', turn: 2, evidence: ev },
    ];
    const updates = [
        { entity: '用户', key: '环境', value: 'EKS', evidence: ev },      // 新值覆盖
        { entity: '用户', key: '环境', value: 'EKS', evidence: ev },      // 同批幂等
        { entity: '用户', key: '环境', value: 'ACK', evidence: ev },      // 同锚改值 → 冲突
        { entity: '用户', key: '时区', value: 'UTC+8', evidence: ev },    // 与历史同值 → 跳过
        { entity: '团队', key: '人数', value: '6', evidence: ev },        // 新键
    ];
    const batch = applyFactUpdates(base, updates, { turn: 3, now: '2026-12-14T00:00:00.000Z' });

    // 逐条：每次只传一条，累积账本（这就是旧实现每条都重扫全账的语义）
    let facts = base;
    const added = [];
    const conflicts = [];
    for (const u of updates) {
        const r = applyFactUpdates(facts, [u], { turn: 3, now: '2026-12-14T00:00:00.000Z' });
        facts = r.facts;
        added.push(...r.added);
        conflicts.push(...r.conflicts);
    }
    assert.deepEqual(batch.facts.map((f) => [f.entity, f.key, f.value, f.turn]), facts.map((f) => [f.entity, f.key, f.value, f.turn]));
    assert.deepEqual(batch.added.map((f) => `${f.entity}.${f.key}=${f.value}`), added.map((f) => `${f.entity}.${f.key}=${f.value}`));
    assert.deepEqual(batch.conflicts.map((c) => c.attempted), conflicts.map((c) => c.attempted));
    assert.deepEqual(batch.conflicts.map((c) => c.attempted), ['ACK']);
});

test('向量解码缓存：hash 变化必须重读，不能拿旧向量打分', async () => {
    const { ok, db } = await openIndex(':memory:');
    assert.ok(ok);
    const embed = async (texts) => ({
        ok: true,
        vectors: texts.map((t) => (t.includes('上新') ? new Float32Array([0, 1, 0]) : new Float32Array([1, 0, 0]))),
    });
    upsertChunks(db, [{ source: 's', anchor: 1, seq: 0, text: '迁移用上新方案' }]);
    await syncVectors(db, embed);
    clearVectorCache();
    const q = new Float32Array([0, 1, 0]);
    const first = vecSearch(db, q, { limit: 5, minSim: 0 });
    assert.equal(first.hits.length, 1);
    assert.ok(first.hits[0].sim > 0.99);

    // 同 key 换文本 → hash 变 → 向量重嵌 → 缓存必须失效（否则旧向量还在打分）
    upsertChunks(db, [{ source: 's', anchor: 1, seq: 0, text: '改为回滚方案' }]);
    await syncVectors(db, embed);
    const second = vecSearch(db, q, { limit: 5, minSim: 0 });
    assert.equal(second.hits.length, 1);
    assert.equal(second.hits[0].sim, 0);

    // 热缓存路径与冷路径结果一致
    vecSearch(db, q, { limit: 5, minSim: 0 });
    const warm = vecSearch(db, q, { limit: 5, minSim: 0 });
    assert.equal(warm.hits[0].sim, second.hits[0].sim);
});