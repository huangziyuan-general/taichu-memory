#!/usr/bin/env node
// 存储引擎迁移：JSON 行日志 → SQLite(WAL)。
//
//   node scripts/migrate-sqlite.mjs [--root DIR] [--status]
//
// 迁移后 `<root>/storage.json` 写 {"engine":"sqlite"}，此后读取以 ledger.db 为准，
// JSON 文件继续作为镜像落盘。回滚：删 storage.json（或 TAICHU_STORE=json）。

import { homedir } from 'node:os';
import { join } from 'node:path';
import { migrateToSqlite, readStorageMarker, sqliteCtor } from '../lib/store-sqlite.js';

const argv = process.argv.slice(2);
const rootArg = argv.indexOf('--root');
const root = rootArg !== -1 ? argv[rootArg + 1] : (process.env.TAICHU_ROOT ?? join(homedir(), '.taichu'));

if (argv.includes('--status')) {
    const marker = readStorageMarker(root);
    console.log(`root: ${root}`);
    console.log(`engine: ${marker.engine}${marker.migratedAt ? `（迁移于 ${marker.migratedAt}）` : ''}`);
    console.log(`node:sqlite: ${sqliteCtor() !== null ? '可用' : '不可用（需要 Node 22.3+）'}`);
    process.exit(marker.engine === 'sqlite' ? 0 : 0);
}

let result;
try {
    result = migrateToSqlite(root);
} catch (err) {
    console.error(`迁移失败：${err?.message ?? err}`);
    process.exit(2);
}
if (result.migrated === false) {
    console.error(`迁移失败：${result.reason}`);
    process.exit(2);
}
console.log(`已迁移到 SQLite(WAL)：${root}/ledger.db`);
console.log(`  账本：${result.ledgers.join('，') || '（无）'}`);
console.log(`  总行数：${result.rows}；跳过：${result.skipped.join('，') || '（无）'}`);
console.log('  回滚：删除 storage.json（或设 TAICHU_STORE=json）');
process.exit(0);