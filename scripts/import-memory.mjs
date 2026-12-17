#!/usr/bin/env node
// scripts/import-memory.mjs — 外部记忆系统导入（迁移通道，走候选池不绕过证据闸）。
//
// 用法：
//   node scripts/import-memory.mjs --from <path.json> [--provider mem0] [--source import:<provider>]
//                                  [--turn N] [--all] [--root DIR]
//
// 纪律（与 candidates.mjs 同一通道，导入不是免检）：
//   ① 导入行进 **pending 候选池**（不进事实账本、不进召回、不进简报），
//      人 `node scripts/candidates.mjs accept` 才落账（accept 仍逐字过证据闸）；
//   ② 缺 entity/key 的外部结论**不猜**——列进 unverifiable，人工补全后再导；
//   ③ 有引文的行 quote 按导入原文库回核（先把原文库 upsert 进 index.db，
//      或 --no-verify 跳过回核、标记 unverified 由人裁决）；
//   ④ 时钟：turn 缺省 = meta.lastTurn + 1（补录新锚点，不伪造历史）。

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { ledgerPaths, readLedger, writeLedger, readMeta, withLedgerLock } from '../lib/store.js';
import { addCandidates, pendingCandidates } from '../lib/candidates.js';
import { importFacts, importMem0, importTurn } from '../lib/import.js';
import { openIndex, upsertChunks } from '../lib/recall.js';
import { normEvidence, MIN_EVIDENCE_CHARS } from '../lib/facts.js';

const argv = process.argv.slice(2);
const flag = (name) => {
    const i = argv.indexOf(`--${name}`);
    return i === -1 ? undefined : argv[i + 1];
};
const has = (name) => argv.includes(`--${name}`);
const die = (msg) => { console.error(`✖ ${msg}`); process.exit(1); };

const from = flag('from');
if (!from) die('用法：node scripts/import-memory.mjs --from <path.json> [--provider mem0] [--source import:x] [--turn N] [--no-verify]');
const provider = flag('provider') ?? 'external';
const source = flag('source') ?? `import:${provider}`;
const root = flag('root') ?? process.env.TAICHU_ROOT ?? join(homedir(), '.taichu');
if (!existsSync(from)) die(`文件不存在：${from}`);

const raw = JSON.parse(readFileSync(from, 'utf8'));
// 两种形状：Mem0（{memories:[{id,text,metadata?}]}）或通用（{items:[{entity,key,value,...}]}）
const res = raw.memories !== undefined
    ? importMem0({ memories: raw.memories, provider, source })
    : importFacts({ items: raw.items ?? (Array.isArray(raw) ? raw : null), provider, source });
// 证据闸预筛（与 candidates.js 同一口径）：引文（忽略空白后）≥ MIN_EVIDENCE_CHARS
// 才可逐字回核 → 进池；引文不足（含 value 占位的自引）不进池，列出来交人补证据。
// 短引文静默进池 = 证据闸形同虚设，比拒收更糟。
const poolable = res.candidates.filter((c) => normEvidence(c.quote).length >= MIN_EVIDENCE_CHARS);
const noVerifiableQuote = res.candidates.length - poolable.length;
if (res.rejected.length > 0) {
    console.log(`⚠ 拒绝 ${res.rejected.length} 行（形状不合法，不猜）：`);
    for (const rj of res.rejected.slice(0, 10)) console.log(`  ✗ ${rj}`);
}
if (res.unverifiable.length > 0) {
    console.log(`⚠ ${res.unverifiable.length} 行缺引文/实体（导入不背书外部蒸馏，人工补全后重导）：`);
    for (const u of res.unverifiable.slice(0, 10)) console.log(`  • ${u}`);
}
if (noVerifiableQuote > 0) {
    console.log(`⚠ ${noVerifiableQuote} 行引文不足 ${MIN_EVIDENCE_CHARS} 字（含 value 占位自引）不进池——补一条能定位原文的完整短句后重导；`);
}
if (poolable.length === 0) {
    console.log('没有可导入的候选——全部被拒、缺实体或引文不足。');
    process.exit(0);
}

const paths = ledgerPaths(root);
await withLedgerLock(root, async () => {
    const meta = readMeta(paths.meta);
    const turn = importTurn({ turn: Number(flag('turn')) || null }, meta.lastTurn ?? 0);
    // 导入原文库：外部行进 pending 前，把 source 块进索引（证据闸回核的原文）——
    // 无引文的行 quote 用 value 占位，原文库存 value 本身（self-citing，显式标 unverified）
    if (!has('no-verify')) {
        const { ok, db } = await openIndex(paths.index);
        if (!ok) die(`索引不可用（证据闸需要原文库）：${ok}`);
        const maxRow = db.prepare('SELECT MAX(anchor) AS max FROM chunks WHERE source = ?').get(source);
        const base = Number(maxRow?.max ?? 0);
        const docs = poolable.map((c, i) => ({ source, anchor: base + i + 1, seq: 0, text: c.quote || c.value, label: '导入原文' }));
        if (docs.length > 0) upsertChunks(db, docs);
    }
    const now = new Date().toISOString();
    const pool = addCandidates(readLedger(paths.candidates).rows, poolable, { turn, now, maxPerCall: Math.max(20, poolable.length) });
    writeLedger(paths.candidates, pool.rows);
    console.log(`✔ ${pool.added.length} 条导入候选进 pending 池（turn=${turn}，source=${source}）${pool.skipped ? `，去重跳过 ${pool.skipped}` : ''}`);
    console.log(`  原文库：${has('no-verify') ? '跳过（--no-verify，accept 时无法逐字回核，仅人工裁决）' : `已存 ${poolable.length} 块进 index.db（source=${source}）`}`);
    const pending = pendingCandidates(pool.rows, { limit: 1000 }).length;
    console.log(`  确认：node scripts/candidates.mjs list / accept --ids <rowId>（accept 仍过证据闸）`);
    console.log(`  pending 池当前 ${pending} 条`);
});
