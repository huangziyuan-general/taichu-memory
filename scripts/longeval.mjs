#!/usr/bin/env node
// scripts/longeval.mjs — 用公开基准（LongMemEval 格式）量太初的检索层。
//
// 用法：
//   node scripts/longeval.mjs --data longmemeval_s.json
//   node scripts/longeval.mjs --data data.json --limit 50 --k 1,5,10 --json result.json
//
// 输入格式（LongMemEval 官方字段）：
//   [{ "question_id":"q1", "question":"…", "haystack_sessions":[[{"role":"user","content":"…"}]],
//      "haystack_session_ids":["session_1"], "answer_session_ids":["session_1"] }]
// 也接受 { instances: [...] } 与 JSONL。
//
// 指标：会话级 recall@k / MRR。只是检索层——不量摘要、改写与推理。

import { readFileSync, writeFileSync } from 'node:fs';
import { parseDataset, evaluate, renderReport } from '../lib/longeval.js';

const argv = process.argv.slice(2);
const flag = (name) => {
    const i = argv.indexOf(`--${name}`);
    return i === -1 ? undefined : argv[i + 1];
};
const die = (msg) => {
    console.error(`✖ ${msg}`);
    process.exit(1);
};

if (!flag('data')) die('需要 --data <数据集路径>（LongMemEval 风格 JSON/JSONL）');
const dataPath = String(flag('data'));
let raw;
try {
    raw = readFileSync(dataPath, 'utf8');
} catch (err) {
    die(`读不到数据集：${err.message}`);
}
let instances;
try {
    instances = parseDataset(raw);
} catch (err) {
    die(`数据集格式不对：${err.message}`);
}
const ks = String(flag('k') ?? '1,5,10').split(',').map((v) => Number(v.trim())).filter((n) => Number.isInteger(n) && n > 0);
const limit = flag('limit') === undefined ? null : Number(flag('limit'));
const minRecall = flag('min-recall') === undefined ? 0 : Number(flag('min-recall'));

const result = await evaluate(instances, { ks, limit, root: flag('root') ?? null, keepIndex: argv.includes('--keep-index'), progress: !argv.includes('--quiet') });
console.log(renderReport(result));
if (flag('json')) {
    writeFileSync(String(flag('json')), JSON.stringify({ metrics: result.metrics, n: result.n, perQuestion: result.perQuestion }, null, 2));
    console.log(`\n明细已写入 ${flag('json')}`);
}
if (Number.isFinite(minRecall) && minRecall > 0) {
    const key = `recall@${ks[0]}`;
    const value = result.metrics[key] ?? 0;
    if (value < minRecall) {
        console.error(`\n✖ ${key}=${(value * 100).toFixed(1)}% 低于门槛 ${(minRecall * 100).toFixed(1)}%`);
        process.exit(1);
    }
}