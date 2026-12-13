#!/usr/bin/env node
// scripts/forget.mjs — 用户行使「遗忘权」的命令行通道。
//
// 撤销/擦除不该是模型的自选动作：模型只能在你明确要求后调 forget 工具，
// 而这里是你自己动手的通道（模型没有 shell，删账这件事绕不开人）。
//
// 用法：
//   node scripts/forget.mjs list   [--root DIR]
//   node scripts/forget.mjs revoke --target facts --row F12-0 --reason "..."
//   node scripts/forget.mjs redact --target cognition --match '{"subject":"agent","info":"手机号"}'
//   node scripts/forget.mjs purge  --target facts --match '{"entity":"用户","key":"手机号"}' --reason "..."
//
// 三种模式：
//   revoke  逻辑撤销——行还在盘上（审计可查），但视图/工具/简报一律不再可见；
//   redact  内容擦除——保留骨架（谁、第几轮、哪个键），可读内容清空；
//   purge   物理删除——整行从账本里消失（撤销日志仍留一条审计）。
//
// 所有模式都会追加一行到 revocations.json（谁、何时、为什么、删了什么）。

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ledgerPaths, readLedger, writeLedger, withLedgerLock } from '../lib/store.js';
import {
    REVOCATION_TARGETS, makeRevocation, matchesRevocation,
    filterRevoked, purgeRows, applyRedactions,
} from '../lib/revoke.js';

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
    console.log(`太初 · 撤销/擦除通道

  node scripts/forget.mjs list   [--root DIR]
  node scripts/forget.mjs revoke --target ${REVOCATION_TARGETS.join('|')} --row ID|--match JSON --reason TEXT
  node scripts/forget.mjs redact --target ... --row ID|--match JSON --reason TEXT
  node scripts/forget.mjs purge  --target ... --row ID|--match JSON --reason TEXT

  --root 缺省 ~/.taichu（或环境变量 TAICHU_ROOT）
  说明见 README「撤销通道」一节。`);
    process.exit(0);
}

const root = flag('root') ?? process.env.TAICHU_ROOT ?? join(homedir(), '.taichu');
const paths = ledgerPaths(root);
const now = new Date().toISOString();

if (cmd === 'list') {
    if (!existsSync(root)) die(`账本目录不存在：${root}`);
    const revocations = readLedger(paths.revocations).rows;
    for (const target of ['facts', 'cognition', 'pledges', 'derivations', 'skills']) {
        const rows = filterRevoked(readLedger(paths[target]).rows, revocations, target);
        console.log(`\n# ${target}（${rows.length} 行可见）`);
        for (const row of rows) {
            const id = row.rowId ?? '(无 rowId·旧数据)';
            const brief = row.entity !== undefined
                ? `${row.entity}·${row.key} = ${String(row.value)}`
                : row.subject !== undefined
                    ? `${row.subject} ${row.verb} ${row.info}`
                    : row.id !== undefined
                        ? `${row.id} ${row.status ?? row.action ?? row.name ?? ''}`
                        : JSON.stringify(row).slice(0, 80);
            console.log(`  ${id}\t第${row.turn ?? row.createdTurn ?? '?'}轮\t${brief}`);
        }
    }
    console.log(`\n撤销日志：${revocations.length} 条（${paths.revocations}）`);
    process.exit(0);
}

if (!['revoke', 'redact', 'purge'].includes(cmd)) die(`未知命令：${cmd}`);

const target = flag('target');
if (!REVOCATION_TARGETS.includes(target) || target === 'chunks') {
    die(`--target 必须是 ${REVOCATION_TARGETS.filter((t) => t !== 'chunks').join(' / ')} 之一（索引块请在会话里让模型用 forget target=chunks）`);
}
const reason = (flag('reason') ?? '').trim();
const rowId = flag('row');
const matchRaw = flag('match');
let match = null;
if (matchRaw !== undefined) {
    try {
        match = JSON.parse(matchRaw);
    } catch {
        die('--match 必须是 JSON 对象，例如 \'{"entity":"用户","key":"手机号"}\'');
    }
}
if (!rowId && !match) die('必须给 --row <rowId> 或 --match <JSON> 精确定位（不做模糊删除）');

await withLedgerLock(root, async () => {
    const revocations = readLedger(paths.revocations).rows;
    const revocation = makeRevocation(revocations, {
        target, mode: cmd, turn: 1, reason: reason || '用户命令行撤销', by: 'user',
        ...(rowId ? { rowId } : { match }),
    }, { now });

    const raw = readLedger(paths[target]).rows;
    const affected = raw.filter((row) => matchesRevocation(row, revocation));
    if (affected.length === 0) die(`没有命中任何行（target=${target}）`);

    let next = raw;
    if (cmd === 'purge') next = purgeRows(raw, [revocation], target);
    else if (cmd === 'redact') next = applyRedactions(raw, [revocation], target);

    writeLedger(paths[target], next);
    writeLedger(paths.revocations, [...revocations, revocation]);
    console.log(`✔ ${cmd} 完成：命中 ${affected.length} 行（${affected.map((r) => r.rowId ?? '?').join(', ')}）`);
    console.log(`  审计：${revocation.id} → ${paths.revocations}`);
});