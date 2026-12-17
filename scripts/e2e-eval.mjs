#!/usr/bin/env node
// scripts/e2e-eval.mjs — 端到端评测入口（「答案要素到没送到材料里」）。
//
// 用法：npm run e2e-eval [-- --suite <path> --corpus <corpus.json> --recall-suite <suite.json>
//       --judge-base-url U --judge-model M --judge-api-key K]
//
// 两种跑法：
//   ① 纯材料判分（缺省）：e2e-suite.json 的题自带 material，直接判分——零网络、零模型。
//   ② 接检索层：给 --corpus + --recall-suite（检索题集），把每题的检索结果全文当材料
//      喂给对应 e2e 题（question 匹配）——量「检索 + 简报这条链有没有把答案送到」。
// 判分恒为确定性（keywords/quotes 归一化包含检查）；--judge-* 全给齐才开 LLM 裁判
// （opt-in，裁判结论只作参考列，不改判分）。

import { readFileSync } from 'node:fs';
import { openIndex, upsertChunks, searchChunks } from '../lib/recall.js';
import { makeChatClient } from '../lib/llm.js';
import { buildE2eMaterial, validateE2eSuite, gradeE2eCase, scoreE2eSuite, judgeE2eCase, contextFootprint } from '../lib/eval-e2e.js';

function argOf(name, fallback = null) {
    const i = process.argv.indexOf(name);
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const suitePath = argOf('--suite', new URL('../test/fixtures/eval/e2e-suite.json', import.meta.url).pathname);
const corpusPath = argOf('--corpus');
const recallSuitePath = argOf('--recall-suite');
const limit = Number(argOf('--limit', 8));

// LLM 裁判 opt-in：三件套全齐才开（裁判出网，与 embedding 同一纪律）
const judgeBase = argOf('--judge-base-url');
const judgeModel = argOf('--judge-model');
const judgeKey = argOf('--judge-api-key', '');
let judgeChat = null;
if (judgeBase !== null) {
    if (judgeModel === null) { console.error('judge-base-url 需配 judge-model'); process.exit(2); }
    judgeChat = makeChatClient({ baseUrl: judgeBase, apiKey: judgeKey, model: judgeModel });
}

const suite = JSON.parse(readFileSync(suitePath, 'utf8'));
const check = validateE2eSuite(suite);
if (!check.ok) {
    console.error('端到端题集自检未通过——先修题：');
    for (const e of check.errors) console.error(`  ✗ ${e}`);
    process.exit(2);
}

// 接检索层：把检索题集的命中块全文作为对应 e2e 题的材料
let recallByQuestion = null;
if (corpusPath !== null || recallSuitePath !== null) {
    if (corpusPath === null || recallSuitePath === null) {
        console.error('--corpus 与 --recall-suite 必须成对给'); process.exit(2);
    }
    const docs = JSON.parse(readFileSync(corpusPath, 'utf8')).docs ?? [];
    const recallSuite = JSON.parse(readFileSync(recallSuitePath, 'utf8'));
    const opened = await openIndex(':memory:');
    if (!opened.ok) { console.error(`索引不可用：${opened.reason}`); process.exit(2); }
    upsertChunks(opened.db, docs);
    recallByQuestion = new Map();
    for (const item of recallSuite.cases ?? []) {
        const hits = searchChunks(opened.db, item.q, { limit, minHitRatio: 0.25, upTo: item.upto ?? null });
        recallByQuestion.set(String(item.q).trim(), hits.map((h) => ({ text: h.text ?? h.snippet ?? '' })));
    }
}

const graded = [];
const row_materials = [];
for (const item of suite.cases) {
    const recalled = Array.isArray(item.material?.recalled) ? item.material.recalled
        : (recallByQuestion !== null ? (recallByQuestion.get(String(item.question).trim()) ?? []) : []);
    const material = buildE2eMaterial({ briefing: item.material?.briefing, recalled });
    const grade = gradeE2eCase({ question: item.question, material, expect: item.expect });
    row_materials.push(material); // 注入成本统计（v0.19.0：精度与成本同列报）
    const row = { item, grade, material };
    if (judgeChat !== null) {
        row.judge = await judgeE2eCase(judgeChat, { question: item.question, material, reference: JSON.stringify(item.expect) });
    }
    graded.push(row);
}

const scored = scoreE2eSuite(graded.map(({ item, grade }) => ({ item, grade })));
console.log(`太初端到端评测  题 ${scored.cases} 道  ${judgeChat ? `[judge:${judgeModel}]` : '[zero-model]'}`);
console.log('');
for (const { item, grade, judge } of graded) {
    const mark = grade.pass ? '✓' : '✗';
    let line = `${mark} ${item.id} [${item.category ?? 'uncategorized'}] ${item.question}  → 要素 ${grade.keywordHits + grade.quoteHits}/${grade.keywordTotal + grade.quoteTotal}`;
    if (judge) line += `  裁判${judge.ok ? (judge.pass ? '✓ ' : '✗ ') + judge.verdict : `不可用（${judge.reason}）`}`;
    console.log(line);
    if (!grade.pass && grade.missing.length > 0) {
        for (const m of grade.missing) console.log(`    缺${m}`);
    }
}
console.log('');
const fp = row_materials.map((m) => contextFootprint({ material: m }));
const avgChars = row_materials.length === 0 ? 0 : fp.reduce((sum, x) => sum + x.chars, 0) / row_materials.length;
const avgTokens = row_materials.length === 0 ? 0 : fp.reduce((sum, x) => sum + x.estTokens, 0) / row_materials.length;
console.log(`总通过率：${scored.passed}/${scored.cases}（${scored.passRate === null ? '-' : (scored.passRate * 100).toFixed(1)}%）  要素命中率：${scored.elementHitRate === null ? '-' : (scored.elementHitRate * 100).toFixed(1)}%`);
console.log(`注入成本（估算，非计费数字）：平均每题 ${Math.round(avgChars)} 字符 ≈ ${Math.round(avgTokens)} token（精度与成本同列报——只报命中率会掩盖「每次塞多少上下文才换到的」）`);
if (scored.byCategory && Object.keys(scored.byCategory).length > 1) {
    for (const [cat, b] of Object.entries(scored.byCategory)) {
        console.log(`  ${cat.padEnd(12)} ${b.passed}/${b.cases}  要素 ${b.elementHitRate === null ? '-' : (b.elementHitRate * 100).toFixed(0)}%`);
    }
}
