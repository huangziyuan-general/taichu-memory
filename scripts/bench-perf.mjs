#!/usr/bin/env node
// 性能基准：把「账本写放大 / 读 parse / 检索扫描」三件开销变成可复现的数字。
//
//   node scripts/bench-perf.mjs [--n 10000] [--queries 50] [--keep]
//
// 量什么（都在临时目录里跑，不碰 ~/.taichu）：
//   ① 账本追加：n 条事实按每批 100 条「读全量 → 改 → 写回」（与工具写路径同形），
//      给总量与每行成本——这是 JSON 行日志的核心写放大。
//   ② 单条写入：账本满 n 行后，20 次单条写入的平均耗时（最坏情形的读+写）。
//   ③ 读路径：清缓存 vs 命中缓存各读 100 次（缓存键是 mtime+size）。
//   ④ 召回：索引 n 块后跑 queries 次查询（FTS5 bm25 + CJK bigram），给 p50/p95。
//   ⑤ 向量扫描：n 条 128 维向量，冷/热各 10 次全表扫描（热 = 解码缓存命中）。
//
// 输出是给人读的数字，不做通过/失败判定——性能阈值随机器变，断言在 test 里只锁
// 「缓存不改变正确性」，不锁绝对耗时。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ledgerPaths, readLedger, writeLedger, clearReadCache } from '../lib/store.js';
import { applyFactUpdates } from '../lib/facts.js';
import { openIndex, upsertChunks, searchChunks, vecSearch, encodeVec, hashChunk, vecNorm, clearVectorCache } from '../lib/recall.js';

const argv = process.argv.slice(2);
function arg(name, fallback) {
    const i = argv.indexOf(name);
    if (i === -1 || i + 1 >= argv.length) return fallback;
    return argv[i + 1];
}

const N = Math.max(Number(arg('--n', 10000)), 100);
const QUERIES = Math.max(Number(arg('--queries', 50)), 1);
const KEEP = argv.includes('--keep');

const root = mkdtempSync(join(tmpdir(), 'taichu-perf-'));
const paths = ledgerPaths(root);
const report = [];

const now = () => new Date().toISOString();
const t0 = () => process.hrtime.bigint();
const ms = (a, b) => Number(b - a) / 1e6;
const round = (v, d = 2) => Number(v.toFixed(d));

function pct(list, p) {
    if (list.length === 0) return 0;
    const sorted = [...list].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

const evidence = { kind: 'asserted', source: 'bench' };
const factOf = (i) => ({
    entity: `实体${i % 200}`, key: `键${i % 20}`, value: `值${i}`,
    evidence, note: '',
});

try {
    // ── ① 账本追加（每批 100 条，与 writeOp 同形：读全量 → 改 → 原子写回）──
    writeLedger(paths.facts, []);
    const batchSize = 100;
    const appendStart = t0();
    for (let start = 0; start < N; start += batchSize) {
        const batch = [];
        for (let i = start; i < Math.min(start + batchSize, N); i += 1) batch.push(factOf(i));
        const facts = readLedger(paths.facts).rows;
        const { facts: next } = applyFactUpdates(facts, batch, { turn: 1 + Math.floor(start / batchSize), now: now() });
        writeLedger(paths.facts, next);
    }
    const appendMs = ms(appendStart, t0());
    report.push({
        name: '账本追加（读全量→改→写回，每批 100 条）',
        rows: N,
        totalMs: round(appendMs),
        perRowMs: round(appendMs / N, 4),
        rowsPerSec: Math.round((N / appendMs) * 1000),
    });

    // ── ② 满账本上的单条写入 ──
    const singleTimes = [];
    let liveFacts = readLedger(paths.facts).rows;
    for (let i = 0; i < 20; i += 1) {
        const s = t0();
        const { facts: next } = applyFactUpdates(liveFacts, [{ ...factOf(N + i), value: `单条${i}` }], { turn: 2, now: now() });
        writeLedger(paths.facts, next);
        liveFacts = next;
        singleTimes.push(ms(s, t0()));
    }
    report.push({
        name: `满账本单条写入（${N} 行）`,
        avgMs: round(singleTimes.reduce((a, b) => a + b, 0) / singleTimes.length),
        p95Ms: round(pct(singleTimes, 0.95)),
    });

    // ── ③ 读路径：缓存命中 vs 每次重 parse ──
    const readRuns = 100;
    let s = t0();
    for (let i = 0; i < readRuns; i += 1) {
        clearReadCache();
        readLedger(paths.facts);
    }
    const coldReadMs = ms(s, t0()) / readRuns;
    s = t0();
    for (let i = 0; i < readRuns; i += 1) readLedger(paths.facts);
    const warmReadMs = ms(s, t0()) / readRuns;
    report.push({
        name: `读账本（${readRuns} 次平均，${liveFacts.length} 行）`,
        coldMs: round(coldReadMs, 3),
        warmMs: round(warmReadMs, 4),
        speedup: coldReadMs === 0 ? 0 : round(coldReadMs / Math.max(warmReadMs, 0.0001), 1),
    });

    // ── ④ 召回：FTS5 词法 ──
    const opened = await openIndex(join(root, 'index.db'));
    if (!opened.ok) throw new Error(`索引不可用：${opened.reason}`);
    const db = opened.db;
    const words = ['部署', '环境', '缓存', '迁移', '压测', '会议', '版本', '回滚', '值班', '接口'];
    const chunkBatch = [];
    for (let i = 0; i < N; i += 1) {
        const w = words[i % words.length];
        chunkBatch.push({
            source: `会话:${i % 50}`, anchor: Math.floor(i / 50), seq: i % 50,
            text: `第${i}块：${w}相关记录，变更点 ${i % 97}，负责人 张${i % 10}，结论按 ${w} 方案执行。`,
        });
    }
    const indexStart = t0();
    for (let i = 0; i < chunkBatch.length; i += 500) upsertChunks(db, chunkBatch.slice(i, i + 500));
    const indexMs = ms(indexStart, t0());
    const searchTimes = [];
    for (let q = 0; q < QUERIES; q += 1) {
        const query = `${words[q % words.length]} 方案 负责人`;
        const qs = t0();
        searchChunks(db, query, { limit: 8, minHitRatio: 0.2 });
        searchTimes.push(ms(qs, t0()));
    }
    report.push({
        name: `召回（${N} 块，${QUERIES} 次查询）`,
        indexTotalMs: round(indexMs),
        p50Ms: round(pct(searchTimes, 0.5), 3),
        p95Ms: round(pct(searchTimes, 0.95), 3),
        qps: Math.round(1000 / Math.max(pct(searchTimes, 0.5), 0.0001)),
    });

    // ── ⑤ 向量扫描（128 维，n 条）──
    const dim = 128;
    const insVec = db.prepare('INSERT INTO vectors (source, anchor, seq, hash, dim, norm, vec) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const vecStart = t0();
    for (let i = 0; i < N; i += 1) {
        // 确定性伪随机向量：xorshift，避免依赖 Math.random 的可复现性问题
        let x = (i + 1) * 2654435761 % 4294967296;
        const vec = new Float32Array(dim);
        for (let d = 0; d < dim; d += 1) {
            x ^= x << 13; x >>>= 0; x ^= x >> 17; x ^= x << 5; x >>>= 0;
            vec[d] = (x / 4294967296) - 0.5;
        }
        insVec.run(`vec:${i % 50}`, Math.floor(i / 50), i % 50, hashChunk(`v${i}`), dim, vecNorm(vec), encodeVec(vec));
    }
    const vecInsertMs = ms(vecStart, t0());
    const qvec = new Float32Array(dim).fill(0.1);
    clearVectorCache();
    const cold = [];
    for (let i = 0; i < 10; i += 1) {
        const vs = t0();
        vecSearch(db, qvec, { limit: 8, minSim: 0 });
        cold.push(ms(vs, t0()));
    }
    const warm = [];
    for (let i = 0; i < 10; i += 1) {
        const vs = t0();
        vecSearch(db, qvec, { limit: 8, minSim: 0 });
        warm.push(ms(vs, t0()));
    }
    report.push({
        name: `向量全表扫描（${N}×${dim} 维，10 次）`,
        insertMs: round(vecInsertMs),
        coldMs: round(cold.reduce((a, b) => a + b, 0) / cold.length, 2),
        warmMs: round(warm.reduce((a, b) => a + b, 0) / warm.length, 2),
        note: '零依赖不做 ANN；热 = 解码缓存命中',
    });

    console.log(`太初性能基准（root=${KEEP ? root : '临时目录，跑完即删'}）`);
    for (const r of report) {
        const { name, ...rest } = r;
        console.log(`  · ${name}`);
        for (const [k, v] of Object.entries(rest)) console.log(`      ${k}: ${v}`);
    }
} finally {
    if (!KEEP) rmSync(root, { recursive: true, force: true });
}