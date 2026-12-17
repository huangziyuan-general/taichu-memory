#!/usr/bin/env node
// scripts/candidates.mjs — 抽取候选池的用户确认通道。
//
// 记忆的自动化收益（模型帮你抽）不能以拆掉「证据闸 + 人确认」为代价：
// 模型用 taichu_remember action=propose 把抽到的 facts/别名写进 pending 池，
// 这里是**你**逐条确认的地方——accept 才真正落账（落账前仍逐字再验一次证据），
// reject 只把候选标掉，不碰任何正式账本。
//
// 用法：
//   node scripts/candidates.mjs list   [--root DIR] [--all]
//   node scripts/candidates.mjs accept --ids C1,C2 [--root DIR] [--turn N]
//   node scripts/candidates.mjs reject --ids C3,C4 [--root DIR] [--turn N]
//
// 说明：
//   · 候选池文件 candidates.json 不参与召回、不进简报——没确认的候选对模型不可见；
//   · accept 时会把 quote 在「来源的索引原文」里逐字再核一次（fail-closed）；
//   · 确认的落账轮号缺省取 meta.lastTurn + 1（跨会话安全：补录成新锚点，不伪造历史）。

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ledgerPaths, readLedger, writeLedger, readMeta, withLedgerLock } from '../lib/store.js';
import { applyAcceptedCandidate, decideCandidate, pendingCandidates } from '../lib/candidates.js';
import { filterRevoked } from '../lib/revoke.js';
import { openIndex } from '../lib/recall.js';

const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = (name) => {
    const i = argv.indexOf(`--${name}`);
    return i === -1 ? undefined : argv[i + 1];
};
const die = (msg) => {
    console.error(`✖ ${msg}`);
    process.exit(1);
};

if (!cmd || cmd === 'help' || cmd === '--help') {
    console.log(`太初 · 抽取候选池

  node scripts/candidates.mjs list              列出待确认候选
  node scripts/candidates.mjs accept --ids C1,C2  确认并落账（仍过证据闸）
  node scripts/candidates.mjs reject --ids C3     丢弃候选（不碰正式账本）

  --root 缺省 ~/.taichu（或环境变量 TAICHU_ROOT）
  --turn 确认落账的轮号，缺省 meta.lastTurn + 1`);
    process.exit(0);
}

const root = flag('root') ?? process.env.TAICHU_ROOT ?? join(homedir(), '.taichu');
const paths = ledgerPaths(root);

const quoteCorpusOf = async (source) => {
    const { ok, db } = await openIndex(paths.index);
    if (!ok) return null;
    const rows = db.prepare('SELECT text, seq FROM chunks WHERE source = ? ORDER BY seq').all(String(source ?? ''));
    return rows.map((r) => r.text).join('\n');
};

const describe = (c) => c.kind === 'fact'
    ? `[${c.rowId}] fact  ${c.entity} · ${c.key} = ${c.value}   ← ${c.evidence.source}:「${c.evidence.quote.slice(0, 40)}」`
    : `[${c.rowId}] alias ${c.alias} → ${c.canonical}   ← ${c.evidence.source}:「${c.evidence.quote.slice(0, 40)}」`;

if (cmd === 'list') {
    if (!existsSync(root)) die(`账本目录不存在：${root}`);
    const rows = readLedger(paths.candidates).rows;
    const pending = pendingCandidates(rows, { limit: Number(flag('limit')) || 50 });
    const all = rows.filter((r) => r && r.status !== 'pending').slice(-20).reverse();
    console.log(`候选池：${root}`);
    console.log(`待确认 ${pending.length} 条${pending.length ? '：' : '（空）'}`);
    for (const c of pending) console.log(`  ${describe(c)}`);
    if (argv.includes('--all') && all.length > 0) {
        console.log(`\n最近已裁决 ${all.length} 条：`);
        for (const c of all) console.log(`  [${c.status}] ${describe(c)}`);
    }
    if (pending.length > 0) console.log('\n确认：node scripts/candidates.mjs accept --ids ' + pending.map((c) => c.rowId).join(','));
    process.exit(0);
}

const ids = String(flag('ids') ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '');
if (ids.length === 0) die('需要 --ids C1,C2');

const run = async () => {
    if (!existsSync(root)) die(`账本目录不存在：${root}`);
    await withLedgerLock(root, async () => {
    const meta = readMeta(paths.meta);
    const turn = Number(flag('turn')) || (Number(meta.lastTurn) || 0) + 1;
    const now = new Date().toISOString();
    let candidates = readLedger(paths.candidates).rows;
    let facts = filterRevoked(readLedger(paths.facts).rows, readLedger(paths.revocations).rows, 'facts');
    let aliases = readLedger(paths.aliases).rows;
    const decided = [];
    for (const id of ids) {
        const row = candidates.find((c) => c && c.rowId === id);
        if (row === undefined) throw new Error(`候选 ${id} 不存在`);
        if (row.status !== 'pending') throw new Error(`候选 ${id} 已经是 ${row.status}，不能重复裁决`);
        if (cmd === 'reject') {
            const r = decideCandidate(candidates, id, { status: 'rejected', turn, now, by: 'user' });
            candidates = r.rows;
            decided.push(r.row);
            console.log(`✖ 丢弃 ${id}`);
            continue;
        }
        // 顺序（与 web 面板同口径）：先落账（applyAcceptedCandidate 要求 accepted 行），
        // 成功后再 decideCandidate 标记 accepted——apply 阶段失败保持 pending 可重试。
        const decidedRow = decideCandidate(candidates, id, { status: 'accepted', turn, now, by: 'user' });
        try {
            const applied = await applyAcceptedCandidate(decidedRow.row, { facts, aliases, turn, now, quoteCorpusOf });
            facts = applied.facts;
            aliases = applied.aliases;
            candidates = decidedRow.rows;
            decided.push(decidedRow.row);
            console.log(`✔ 确认 ${id}（第 ${turn} 轮落账）`);
        } catch (err) {
            // 落账失败：保持 pending（candidates 不更新 = 该候选仍是待确认态，可重试），
            // 不静默吞——人能看到哪条没过闸、为什么
            console.error(`✖ ${id} 确认失败，保持 pending：${err.message}`);
        }
    }
    writeLedger(paths.candidates, candidates);
    writeLedger(paths.facts, facts);
    writeLedger(paths.aliases, aliases);
    console.log(`\n已裁决 ${decided.length} 条；待确认剩余 ${pendingCandidates(candidates).length} 条。`);
    });
};

run().catch((err) => die(err.message));