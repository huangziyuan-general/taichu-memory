#!/usr/bin/env node
// scripts/eval-trust.mjs — 基准可信度工程（held-out 分割 + 调参只看 dev + 逐题落盘 + 过拟合自曝）。
//
// 为什么：Hindsight 的分数有 Virginia Tech / Washington Post 独立复现背书，MemPalace
// 把逐题结果 commit 进仓库、用 held-out 450q 分割、并且**公开承认最后 0.6% 是
// 盯着错题调出来的（teaching to the test）**——这种自我披露的可信度工程比刷分
// 重要。本脚本把这套做进太初，零依赖、可复跑：
//
//   ① **held-out 分割**：题按 id 哈希确定性分到 dev / holdout（同一题永远同一桶，
//      可复现、无随机漂移）；调参只看 dev，holdout 分数是「没见过的题」的诚实数字；
//   ② **参数扫描**：limit × minHitRatio 在 dev 上扫（网格），选 dev 最优，
//      再报告同一参数组合在 holdout 上的分——两列并排，过拟合差距一目了然；
//   ③ **逐题落盘**：每题的召回块 + 引文命中明细写 benchmarks/results/（可 commit，
//      复现 = 同参数重跑一遍对账）；
//   ④ **过拟合自曝**：报告显式给 dev-holdout gap；gap 大就明说「调参盯过了 dev，
//      通用性以 holdout 为准」——不把 dev 数字当宣传数字。
//
// 用法：
//   node scripts/eval-trust.mjs                     # 默认题集 + 默认网格
//   node scripts/eval-trust.mjs --suite test/fixtures/eval/cross-session/suite.json
//   node scripts/eval-trust.mjs --dev-ratio 0.6
//
// 口径：判分与 recall-eval 完全同源（gradeCase / scoreSuite / 块全文红线），
// 本脚本不另起判分炉灶——可信度工程只改「参数怎么选、结果给谁看」，不改「怎么判」。

import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openIndex, upsertChunks, searchChunks } from '../lib/recall.js';
import { validateSuite, gradeCase, scoreSuite } from '../lib/eval.js';

const argv = process.argv.slice(2);
const flag = (name, fb = null) => {
    const i = argv.indexOf(name);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fb;
};
const DEV_RATIO = Math.max(0.2, Math.min(0.8, Number(flag('--dev-ratio', 0.6)) || 0.6));

const corpusPath = flag('--corpus', new URL('../test/fixtures/eval/corpus.json', import.meta.url).pathname);
const suitePath = flag('--suite', new URL('../test/fixtures/eval/suite.json', import.meta.url).pathname);

// ① held-out 分割：id 的 FNV-1a 哈希对 100 取模——确定性、可复现（同一题永远同一桶）
function bucketOf(id) {
    let h = 2166136261 >>> 0;
    for (const ch of String(id)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
    return h % 100; // 0..99
}
const threshold = Math.round(DEV_RATIO * 100);

const corpus = JSON.parse(await import('node:fs').then((fs) => fs.readFileSync(corpusPath, 'utf8')));
const suite = JSON.parse(await import('node:fs').then((fs) => fs.readFileSync(suitePath, 'utf8')));
const docs = Array.isArray(corpus.docs) ? corpus.docs : [];
if (docs.length === 0 || !Array.isArray(suite.cases) || suite.cases.length === 0) {
    console.error('语料/题集为空——无可评');
    process.exit(2);
}

const opened = await openIndex(':memory:');
if (!opened.ok) { console.error(`索引不可用：${opened.reason}`); process.exit(2); }
upsertChunks(opened.db, docs);

const check = validateSuite(suite, docs);
if (!check.ok) {
    console.error('题集自检未通过（假题先修）：');
    for (const e of check.errors.slice(0, 10)) console.error(`  ✗ ${e}`);
    process.exit(2);
}

const dev = suite.cases.filter((c) => bucketOf(c.id) < threshold);
const holdout = suite.cases.filter((c) => bucketOf(c.id) >= threshold);
console.log(`太初基准可信度工程  题 ${suite.cases.length}（dev ${dev.length} / holdout ${holdout.length}，dev-ratio=${DEV_RATIO}，哈希确定性分割）`);

// 跑一遍全题给定参数组合（判分与 recall-eval 同源：块全文 + 归一化引文包含）
function runWith(cases, limit, minHitRatio) {
    const graded = cases.map((item) => {
        const hits = searchChunks(opened.db, item.q, { limit, minHitRatio, upTo: item.upto ?? null });
        const full = hits.map((h) => ({ source: h.source, anchor: h.anchor, text: (openText(h) ?? '').replace(/\u0000/g, '') }));
        return { item, grade: gradeCase({ quotes: item.expectQuotes, expectAnchor: item.expectAnchor, expectSession: item.expectSession ?? null, recalled: full }) };
    });
    return { scored: scoreSuite(graded), graded };
}
// 块全文（红线①判分用全文不用 snippet）
const textStmt = openIndexText();
function openText(h) {
    const row = textStmt.get(h.source, h.anchor, h.seq);
    return row ? row.text : null;
}
function openIndexText() {
    return opened.db.prepare('SELECT text FROM chunks WHERE source = ? AND anchor = ? AND seq = ?');
}

// ② 参数扫描：网格在 dev 上选优，holdout 同参数报分
const LIMITS = [4, 8];
const RATIOS = [0.2, 0.25, 0.3];
const scan = [];
for (const limit of LIMITS) {
    for (const minHitRatio of RATIOS) {
        const d = runWith(dev, limit, minHitRatio).scored;
        const h = runWith(holdout, limit, minHitRatio).scored;
        scan.push({ limit, minHitRatio, devPassRate: d.passRate, devQuoteRate: d.quoteHitRate, holdoutPassRate: h.passRate, holdoutQuoteRate: h.quoteHitRate });
    }
}
// dev 最优（quoteHitRate 为主口径——比逐题通过率细腻）
const best = [...scan].sort((a, b) => (b.devQuoteRate ?? -1) - (a.devQuoteRate ?? -1))[0];
const gap = (best.holdoutQuoteRate ?? 0) - (best.devQuoteRate ?? 0);
console.log('');
console.log('参数扫描（dev 选优 / holdout 同参数报分）：');
for (const s of scan) {
    const mark = s === best ? ' ★dev最优' : '';
    console.log(`  limit=${s.limit} minHitRatio=${s.minHitRatio}  dev ${pct(s.devQuoteRate)} / holdout ${pct(s.holdoutQuoteRate)}${mark}`);
}
console.log('');
console.log(`过拟合差距（holdout - dev，dev 最优参数）：${(gap * 100).toFixed(1)}pp——` +
    (Math.abs(gap) < 0.05 ? '两集表现接近，参数稳健' : gap < 0 ? '调参盯过了 dev 集：通用性以 holdout 数字为准（这是诚实数字）' : 'holdout 更好（dev 恰好偏难）'));

// ③ 逐题落盘（可 commit，复现 = 同参数重跑对账）。默认必落盘——落盘是本脚本的
// 存在意义（MemPalace 口径：结果文件进仓库当复现基线）；--keep 只是语义标记（不落盘也保留）。
const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const resultsDir = 'benchmarks/results';
mkdirSync(resultsDir, { recursive: true });
const resultFile = join(resultsDir, `recall-trust-${ts}.json`);
const fullRun = runWith(suite.cases, best.limit, best.minHitRatio);
const payload = {
    generatedAt: new Date().toISOString(),
    suite: suitePath, corpus: corpusPath,
    split: { devRatio: DEV_RATIO, devIds: dev.map((c) => c.id), holdoutIds: holdout.map((c) => c.id), method: 'fnv1a(id)%100 < dev*100' },
    bestParams: { limit: best.limit, minHitRatio: best.minHitRatio, selectedOn: 'dev', metric: 'quoteHitRate' },
    dev: { cases: dev.length, quoteHitRate: best.devQuoteRate },
    holdout: { cases: holdout.length, quoteHitRate: best.holdoutQuoteRate },
    overfitGap: gap,
    cases: fullRun.graded.map(({ item, grade }) => ({
        id: item.id, q: item.q, bucket: bucketOf(item.id) < threshold ? 'dev' : 'holdout',
        pass: grade.pass, quoteHits: grade.quoteHits, quoteTotal: grade.quoteTotal,
        anchorHit: grade.anchorHit, bestRank: grade.bestRank,
        recalled: [],
    })),
};
// 逐题召回块（判分明细，可逐题对账）
for (const c of payload.cases) {
    const item = suite.cases.find((x) => x.id === c.id);
    const hits = searchChunks(opened.db, item.q, { limit: best.limit, minHitRatio: best.minHitRatio, upTo: item.upto ?? null });
    c.recalled = hits.map((h) => `${h.source}#${h.anchor}:${h.seq}`);
}
writeFileSync(resultFile, `${JSON.stringify(payload, null, 2)}\n`);
console.log(`逐题结果落盘：${resultFile}（commit 进仓库即可当复现基线——同参数重跑应逐题一致）`);
console.log('');
console.log('诚实边界（写进 README 的话）：');
console.log(`  · holdout 只有 ${holdout.length} 题——小样本数字方差大，方向可信、幅度要打折`);
console.log(`  · 判分是零模型引文包含（块全文），量「找没找回来」，不含量问答端到端（那是 e2e-eval 的口径）`);
console.log('  · 无第三方复现背书——有条件找一个人独立跑一遍再引用数字');
function pct(v) { return v === null || v === undefined ? '-' : `${(v * 100).toFixed(1)}%`; }
