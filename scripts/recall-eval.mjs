#!/usr/bin/env node
// scripts/recall-eval.mjs — 太初召回评测入口。
//
// 用法：npm run recall-eval [-- --corpus <path> --suite <path> --json <out> --limit N]
//       [--min-hit-ratio F] [--embedding-base-url U --embedding-model M --embedding-api-key K]
//
// 流程：语料入内存索引 → 题集自检（假题拒收跑分）→ 逐题检索判分 → 出报告。
// 零模型、零网络（默认 :memory: 索引用完即弃）。
// 传 --embedding-base-url + --embedding-model 即切混合检索（词法+向量 RRF）——
// 这是 q10 词法盲区回归靶的翻转判据：embedding 开启后 q10 应从 ✗ 翻 ✓；
// 翻不动就是融合层有问题，先修融合再谈调参。

import { readFileSync, writeFileSync } from 'node:fs';
import { openIndex, upsertChunks, syncVectors, searchChunks, hybridSearch, chunkFullTexts } from '../lib/recall.js';
import { makeEmbedder } from '../lib/embedding.js';
import { validateSuite, gradeCase, scoreSuite } from '../lib/eval.js';

function argOf(name, fallback = null) {
    const i = process.argv.indexOf(name);
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const corpusPath = argOf('--corpus', new URL('../test/fixtures/eval/corpus.json', import.meta.url).pathname);
const suitePath = argOf('--suite', new URL('../test/fixtures/eval/suite.json', import.meta.url).pathname);
const jsonOut = argOf('--json');
const limit = Number(argOf('--limit', 8));
const minHitRatio = Number(argOf('--min-hit-ratio', 0.25));
const minSim = Number(argOf('--min-sim', 0.3));

// embedding opt-in：baseUrl+model 成对才启用；apiKey 可空（本地端点）
const embBase = argOf('--embedding-base-url');
const embModel = argOf('--embedding-model');
const embKey = argOf('--embedding-api-key', '');
if (Boolean(embBase) !== Boolean(embModel)) {
    console.error('--embedding-base-url 与 --embedding-model 必须成对给'); process.exit(2);
}
const embedFn = embBase ? makeEmbedder({ baseUrl: embBase, apiKey: embKey, model: embModel }) : null;

const corpus = JSON.parse(readFileSync(corpusPath, 'utf8'));
const suite = JSON.parse(readFileSync(suitePath, 'utf8'));
const docs = Array.isArray(corpus.docs) ? corpus.docs : [];
if (docs.length === 0) { console.error(`语料为空：${corpusPath}`); process.exit(2); }

const opened = await openIndex(':memory:');
if (!opened.ok) { console.error(`索引不可用：${opened.reason}`); process.exit(2); }
const db = opened.db;
const ins = upsertChunks(db, docs);
// embedding 开启：语料补向量（失败 → 降级纯词法并如实打印，不静默）
let embNote = null;
if (embedFn !== null) {
    const v = await syncVectors(db, embedFn);
    if (v.degraded) {
        console.error(`⚠ 向量同步失败，降级纯词法：${v.reason}`);
        embNote = { degraded: true, reason: v.reason };
    } else {
        embNote = { degraded: false, embedded: v.embedded, skipped: v.skipped };
    }
}

// 红线②：先验题，再跑分。假题（凭印象摘的引文）永远 0 分还会带偏调参方向。
const check = validateSuite(suite, docs);
if (!check.ok) {
    console.error('题集自检未通过——先修题，再跑分：');
    for (const e of check.errors) console.error(`  ✗ ${e}`);
    process.exit(2);
}

const graded = [];
for (const item of suite.cases) {
    let hits;
    if (embedFn === null) {
        hits = searchChunks(db, item.q, { limit, minHitRatio, upTo: item.upto ?? null });
    } else {
        const eq = await embedFn([item.q]);
        if (!eq.ok) { console.error(`⚠ 查询向量失败，本题降级词法：${eq.reason}`); hits = searchChunks(db, item.q, { limit, minHitRatio, upTo: item.upto ?? null }); }
        else hits = hybridSearch(db, item.q, eq.vectors[0], { limit, minHitRatio, upTo: item.upto ?? null, minSim });
    }
    const full = chunkFullTexts(db, hits); // 红线①：判分用块全文，不用 snippet
    const grade = gradeCase({ quotes: item.expectQuotes, expectAnchor: item.expectAnchor, expectSession: item.expectSession ?? null, recalled: full });
    graded.push({ item, grade, hits });
}

const scored = scoreSuite(graded.map(({ item, grade }) => ({ item, grade })));

// ── 报告 ─────────────────────────────────────────────────────────────────────
console.log(`太初召回评测  语料 ${docs.length} 块（索引新增 ${ins.added}）  题集 ${suite.cases.length} 题  limit=${limit} minHitRatio=${minHitRatio}${embedFn ? ` minSim=${minSim} [hybrid:${embModel}]` : ' [lexical]'}`);
console.log('');
for (const { item, grade, hits } of graded) {
    const mark = grade.pass ? '✓' : '✗';
    const upto = item.upto != null ? ` upto=${item.upto}` : '';
    const sess = item.expectSession != null ? ` sess=${item.expectSession}` : '';
    const diag = grade.pass
        ? `rank=${grade.bestRank}${grade.sessionHit === false ? ' session未召回' : ''}`
        : `引文 ${grade.quoteHits}/${grade.quoteTotal}${grade.anchorHit === false ? ' 锚未召回' : ''}${hits.length === 0 ? ' 零召回' : ''}`;
    console.log(`${mark} ${item.id} [${item.category}] ${item.q}${upto}${sess}  → ${diag}`);
    if (!grade.pass) {
        for (const pq of grade.perQuote) {
            if (!pq.found) console.log(`    缺引文${pq.short ? '（太短）' : ''}：「${pq.quote}」`);
        }
    } else if (grade.sessionHit === false) {
        console.log(`    ⚠ 跨 session 泄漏：期望来自 ${item.expectSession}，召回里没有任何块来自该 session`);
    }
}
console.log('');
console.log(`总分：${scored.passed}/${scored.total}（${(scored.passRate * 100).toFixed(1)}%）  引文命中：${scored.quoteHits}/${scored.quoteTotal}（${(scored.quoteHitRate * 100).toFixed(1)}%）`);
for (const [cat, b] of Object.entries(scored.byCategory)) {
    console.log(`  ${cat.padEnd(12)} ${b.passed}/${b.total}（${(b.passRate * 100).toFixed(0)}%）`);
}
if (scored.anchorMisses.length > 0) console.log(`跨锚复现（引文全中但期望锚不在召回集）：${scored.anchorMisses.join(', ')}`);
if (scored.sessionMisses.length > 0) console.log(`跨 session 泄漏（引文全中但期望 session 不在召回集）：${scored.sessionMisses.join(', ')}`);

if (jsonOut) {
    const report = {
        generatedAt: new Date().toISOString(),
        corpus: corpusPath,
        suite: suitePath,
        params: { limit, minHitRatio, minSim, embedding: embedFn ? { model: embModel, baseUrl: embBase } : null, embeddingSync: embNote },
        scored,
        cases: graded.map(({ item, grade, hits }) => ({
            id: item.id, q: item.q, upto: item.upto ?? null,
            expectSession: item.expectSession ?? null,
            pass: grade.pass, quoteHits: grade.quoteHits, quoteTotal: grade.quoteTotal,
            anchorHit: grade.anchorHit, bestRank: grade.bestRank,
            sessionHit: grade.sessionHit ?? null,
            recalled: hits.map((h) => `${h.source}#${h.anchor}:${h.seq}`),
        })),
    };
    writeFileSync(jsonOut, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`报告落盘：${jsonOut}`);
}
