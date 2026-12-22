// lib/store-sqlite.js — 可选存储引擎：SQLite(WAL)。
//
// 为什么：JSON 行日志的写入是「读全量 → 改 → 原子重写整文件」。行数上万后
// 每次写入都要重写全部行，单写者靠 <root>/.lock 外部互斥；进程崩在 rename
// 之前虽然不坏账，但吞吐与并发都受限。SQLite 提供事务、行级写、WAL 快照读，
// 且仍是单文件本地库——账本语义（append-only 行日志）不变，只换持久化方式。
//
// 口径：
//   · 只有 `<root>/storage.json` 标记 `{"engine":"sqlite"}`（或 `TAICHU_STORE=sqlite`）
//     时才启用；默认仍是 JSON，切回只需删标记；
//   · JSON 文件继续作为**镜像**落盘（人可读、可 diff、可备份），但读取以 db 为准；
//   · 迁移是一次性脚本（`npm run migrate:sqlite`）：每个账本 JSON 灌进 db，
//     写标记后再不回头读 JSON；
//   · node:sqlite 缺失（Node < 22.3）→ 自动退回 JSON，不报错、不假装成功。
//
// 表结构：
//   rows(ledger TEXT, seq INTEGER, data TEXT, PRIMARY KEY(ledger, seq))
//   meta(key TEXT PRIMARY KEY, value TEXT)
//
// 本模块不 import store.js（避免环）：JSON 侧的读口径在这里本地实现一份，
// 与 store.js 的 fail-closed 语义保持一致。

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

export const STORAGE_MARKER = 'storage.json';
export const LEDGER_NAMES = ['facts', 'cognition', 'pledges', 'derivations', 'skills', 'revocations', 'aliases', 'feedback', 'candidates', 'abstractions', 'standing-pages', 'handoffs', 'activity'];

/** 从 Node 拿 node:sqlite 构造函数；不可用返回 null。 */
export function sqliteCtor() {
    try {
        const mod = process.getBuiltinModule?.('node:sqlite');
        return mod?.DatabaseSync ? mod.DatabaseSync : null;
    } catch {
        return null;
    }
}

/** 读存储标记：{engine:'sqlite'|'json'}；文件缺失或损坏 → json。 */
export function readStorageMarker(root) {
    const file = join(root, STORAGE_MARKER);
    if (!existsSync(file)) return { engine: 'json' };
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        return { engine: parsed?.engine === 'sqlite' ? 'sqlite' : 'json', migratedAt: parsed?.migratedAt ?? null };
    } catch {
        return { engine: 'json' };
    }
}

/** 是否启用 sqlite（标记优先；`TAICHU_STORE=json|sqlite` 是逃生口/强制口）。 */
export function sqliteEnabled(root) {
    if (process.env.TAICHU_STORE === 'json') return false;
    if (process.env.TAICHU_STORE === 'sqlite') return true;
    return readStorageMarker(root).engine === 'sqlite';
}

/**
 * 真相源存在性检查：`ledger.db` 缺失时返回拒绝理由（null = 可以安全打开）。
 *
 * 为什么：SQLite 引擎下读数**以 db 为准**，db 缺失时 `openStoreDb` 会 `CREATE TABLE`
 * 建一个空库——读返回 []，下一次写把 `[]+新行` 写回 JSON 镜像，全部历史一次性蒸发。
 * （JSON 镜像还在，但没有任何人会先看一眼。）
 *
 * 口径：
 *   · storage.json 标记 engine=sqlite → db 必须在（迁移一定先建库再写标记，缺 = 事故）；
 *   · `TAICHU_STORE=sqlite` 强制口 + JSON 账本里有数据 → 拒绝（先 migrate，不许绕过）；
 *   · 全新 root（无标记、无数据）→ 放行（合法的从零启动）。
 */
export function storeDbMissingReason(root) {
    const dbFile = join(root, 'ledger.db');
    if (existsSync(dbFile)) return null;
    const hint = '——拒绝静默建空库（空库会盖掉 JSON 镜像里的全部历史）：恢复 ledger.db，或删 storage.json 回退 JSON 引擎（镜像是全的），或清空 root 后重来';
    if (readStorageMarker(root).engine === 'sqlite') {
        return `ledger.db 缺失（storage.json 标记 engine=sqlite）${hint}`;
    }
    if (process.env.TAICHU_STORE === 'sqlite') {
        const hasData = LEDGER_NAMES.some((name) => {
            const file = join(root, `${name}.json`);
            if (!existsSync(file)) return false;
            try {
                const parsed = JSON.parse(readFileSync(file, 'utf8'));
                if (!Array.isArray(parsed)) return true; // 形状不对也算「有东西」，拒
                return parsed.length > 0;
            } catch {
                return true; // JSON 损坏也算有数据，拒——不给绕行开口
            }
        });
        if (hasData) return `ledger.db 缺失而 JSON 账本有数据（TAICHU_STORE=sqlite 强制口）${hint}：先 npm run migrate:sqlite`;
    }
    return null;
}

/** 打开某 root 下的 ledger.db（WAL + 建表）。 */
export function openStoreDb(Ctor, root) {
    const db = new Ctor(join(root, 'ledger.db'));
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('CREATE TABLE IF NOT EXISTS rows (ledger TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (ledger, seq))');
    db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    return db;
}

export function readRows(db, ledger) {
    const stmt = db.prepare('SELECT data FROM rows WHERE ledger = ? ORDER BY seq ASC');
    return stmt.all(ledger).map((r) => JSON.parse(r.data));
}

export function writeRows(db, ledger, rows) {
    db.exec('BEGIN IMMEDIATE');
    try {
        db.prepare('DELETE FROM rows WHERE ledger = ?').run(ledger);
        const ins = db.prepare('INSERT INTO rows (ledger, seq, data) VALUES (?, ?, ?)');
        rows.forEach((row, i) => ins.run(ledger, i, JSON.stringify(row)));
        db.exec('COMMIT');
    } catch (err) {
        db.exec('ROLLBACK');
        throw err;
    }
}

export function readMetaRow(db) {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('meta');
    return row ? JSON.parse(row.value) : {};
}

export function writeMetaRow(db, obj) {
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run('meta', JSON.stringify(obj));
}

/** 本地 JSON 读（与 store.js 同口径：损坏/非数组 → 抛）。 */
function readJsonArray(file) {
    let parsed;
    try {
        parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
        throw new Error(`账本损坏（fail-closed，拒绝当空账继续写）：${file} —— ${error.message}`);
    }
    if (!Array.isArray(parsed)) throw new Error(`账本顶层必须是数组（行日志）：${file}`);
    return parsed.filter((r) => r !== null && typeof r === 'object' && !Array.isArray(r));
}

/**
 * 一次性迁移：JSON 账本 → SQLite，再写标记。
 * @returns {migrated, rows, ledgers, skipped, reason?}
 */
export function migrateToSqlite(root) {
    const Ctor = sqliteCtor();
    if (Ctor === null) {
        return { migrated: false, reason: 'node:sqlite 不可用（需要 Node 22.3+），保持 JSON 存储' };
    }
    mkdirSync(root, { recursive: true });
    const db = openStoreDb(Ctor, root);
    try {
        const rowsBefore = db.prepare('SELECT COUNT(*) AS n FROM rows').get().n;
        let rows = 0;
        const ledgers = [];
        const skipped = [];
        for (const name of LEDGER_NAMES) {
            const file = join(root, `${name}.json`);
            if (!existsSync(file)) { skipped.push(`${name}（无文件）`); continue; }
            const parsed = readJsonArray(file);
            const existing = readRows(db, name);
            if (existing.length > 0) {
                skipped.push(`${name}（db 已有 ${existing.length} 行，不覆盖）`);
                continue;
            }
            writeRows(db, name, parsed);
            rows += parsed.length;
            ledgers.push(`${name}:${parsed.length}`);
        }
        if (Object.keys(readMetaRow(db)).length === 0) {
            const metaFile = join(root, 'meta.json');
            if (existsSync(metaFile)) {
                try {
                    const jsonMeta = JSON.parse(readFileSync(metaFile, 'utf8'));
                    if (jsonMeta && typeof jsonMeta === 'object' && !Array.isArray(jsonMeta)) writeMetaRow(db, jsonMeta);
                } catch { /* meta 损坏不阻断迁移：账本才是真相 */ }
            }
        }
        const marker = `${JSON.stringify({ engine: 'sqlite', migratedAt: new Date().toISOString() }, null, 4)}\n`;
        const tmp = join(root, `${STORAGE_MARKER}.tmp`);
        writeFileSync(tmp, marker, 'utf8');
        renameSync(tmp, join(root, STORAGE_MARKER));
        return { migrated: true, rows, ledgers, skipped, rowsBefore };
    } finally {
        db.close();
    }
}