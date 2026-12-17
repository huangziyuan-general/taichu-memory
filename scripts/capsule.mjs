#!/usr/bin/env node
// scripts/capsule.mjs — 单文件记忆胶囊（v0.19.0，Memvid 式「拷走就能用」的迁移通道）。
//
// 用法：
//   node scripts/capsule.mjs pack   --root DIR [--out FILE.json]   # 打胶囊（真相层单文件）
//   node scripts/capsule.mjs unpack --from FILE.json --root DIR    # 解包（逐账本指纹验，不符整包拒收）
//
// 纪律（与 sync 交换包同一传输红线）：
//   · 包里只有**真相层**（12 本账本 + meta）——index.db 是派生物不进包，unpack 后重跑 taichu_index；
//   · unpack 前逐账本验 SHA-256 指纹，任何不符 = 整包拒收（备份拷残/被改过都不静默解）；
//   · unpack 是**人发起的迁移**（与 migrate:sqlite 同纪律）：目标 root 已有账本时拒写
//     （不覆盖活账本，要合并走 sync 交换包通道，不混两个语义）。

import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, basename } from 'node:path';
import { ledgerPaths, readLedger, readMeta, writeLedger, writeMeta } from '../lib/store.js';
import { CAPSULE_LEDGER_KEYS, buildCapsule, verifyCapsule, renderCapsule } from '../lib/capsule.js';

const argv = process.argv.slice(2);
const flag = (name) => {
    const i = argv.indexOf(`--${name}`);
    return i === -1 ? undefined : argv[i + 1];
};
const die = (msg) => { console.error(`✖ ${msg}`); process.exit(1); };

const cmd = argv[0];
if (!['pack', 'unpack'].includes(cmd)) {
    die('用法：node scripts/capsule.mjs pack --root DIR [--out FILE]\n      node scripts/capsule.mjs unpack --from FILE --root DIR');
}

if (cmd === 'pack') {
    const root = flag('root') ?? process.env.TAICHU_ROOT ?? join(homedir(), '.taichu');
    const out = flag('out') ?? join(root, `taichu-capsule-${new Date().toISOString().slice(0, 10)}.json`);
    const paths = ledgerPaths(root);
    const ledgers = {};
    for (const key of CAPSULE_LEDGER_KEYS) {
        ledgers[key] = readLedger(paths[key]).rows; // 真相层全量（含审计行，撤销行也是账本行）
    }
    const meta = readMeta(paths.meta);
    const capsule = buildCapsule({ ledgers, meta, packedAt: new Date().toISOString() });
    writeFileSync(out, renderCapsule(capsule), 'utf8');
    const kb = Math.round(statSync(out).size / 1024 * 10) / 10;
    console.log(`✔ 胶囊已打：${out}（${kb} KB，${CAPSULE_LEDGER_KEYS.length} 本账本 + meta）`);
    console.log(`  指纹：${capsule.digest.slice(0, 16)}…`);
    console.log(`  unpack：node scripts/capsule.mjs unpack --from ${basename(out)} --root <目标目录>（index.db 是派生物不在包里，解包后重跑 taichu_index 建索引）`);
} else {
    const from = flag('from');
    const root = flag('root') ?? process.env.TAICHU_ROOT ?? join(homedir(), '.taichu');
    if (!from) die('unpack 需要 --from <胶囊文件>');
    if (!existsSync(from)) die(`胶囊文件不存在：${from}`);
    let capsule;
    try {
        capsule = JSON.parse(readFileSync(from, 'utf8'));
    } catch {
        die(`胶囊不是合法 JSON（文件拷残？）：${from}`);
    }
    const check = verifyCapsule(capsule);
    if (!check.ok) die(`指纹校验失败，整包拒收：${check.reason}`);
    // 人发起的迁移：目标 root 已有活账本 = 拒写（要合并走 sync 通道，不覆盖）
    const paths = ledgerPaths(root);
    const nonEmpty = CAPSULE_LEDGER_KEYS.filter((k) => (readLedger(paths[k]).rows.length > 0));
    if (nonEmpty.length > 0) {
        die(`目标 root 已有活账本（${nonEmpty.join('、')}）——unpack 不覆盖活账本；要合并用 sync 交换包通道（npm run sync），要重置先人工清空并留备份`);
    }
    for (const key of CAPSULE_LEDGER_KEYS) {
        writeLedger(paths[key], capsule.ledgers[key] ?? []);
    }
    // meta（机器状态：lastTurn/clock/sessions/sleeptime）——整包恢复，时钟不回退
    writeMeta(paths.meta, capsule.meta ?? {});
    const total = CAPSULE_LEDGER_KEYS.reduce((s, k) => s + (capsule.ledgers[k] ?? []).length, 0);
    console.log(`✔ 胶囊已解包到 ${root}（指纹 ${capsule.digest.slice(0, 16)}… 逐账本验过；${total} 行账本，packedAt=${capsule.packedAt}）`);
    console.log(`  index.db 不在胶囊里（派生物）——需要检索时把来源块存进目标 root 重建索引（taichu_index / upsertChunks）`);
}
