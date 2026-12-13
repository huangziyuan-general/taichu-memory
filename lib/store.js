// lib/store.js — JSON 持久化 io 层（唯一的 node:fs 收口）。
//
// 布局沿 novel-forge 账本目录模式，路径参数化（不绑死 ~/.taichu）：
//   {root}/facts.json        append-only 行日志
//   {root}/cognition.json    append-only 行日志
//   {root}/pledges.json      承诺台账
//   {root}/derivations.json  推论账本（append-only）
//   {root}/skills.json       程序性记忆（append-only）
//   {root}/revocations.json  撤销/擦除审计（append-only）
//   {root}/meta.json         机器状态（lastTurn / clock / …）
//   {root}/index.db          召回索引（派生物，由 recall.js 管理，删了重跑即得）
//
// 纪律：
//   · **原子写**：先写 `${file}.tmp` 再 rename——进程中断不留半个 JSON；
//   · **读 fail-closed**：JSON 解析失败或顶层不是数组 → 抛，不静默回空数组
//     （把损坏账本当空账继续写，等于用清白账本盖住脏历史）；
//   · **行守卫在读侧执行**：畸形行被剔除并计数返回——「不参与当前值竞逐」的
//     纪律在内存层（ledger-core），io 层只负责让它们看得见；
//   · 纯内核（facts/cognition/pledges）不 import 本文件——io 永远在内核外面。

import {
    readFileSync, writeFileSync, renameSync, mkdirSync, existsSync,
    openSync, closeSync, writeSync, unlinkSync, statSync,
} from 'node:fs';
import { dirname, basename } from 'node:path';
import {
    sqliteCtor, sqliteEnabled, openStoreDb, readRows, writeRows, readMetaRow, writeMetaRow,
} from './store-sqlite.js';

// SQLite 句柄按 root 缓存：同一进程内一次打开，WAL 下多连接也安全。
const dbCache = new Map();
function storeDb(root) {
    if (dbCache.has(root)) return dbCache.get(root);
    const Ctor = sqliteCtor();
    if (Ctor === null) return null;
    const db = openStoreDb(Ctor, root);
    dbCache.set(root, db);
    return db;
}

/** 账本文件 → (root, 账本名)。 */
function ledgerInfo(file) {
    return { root: dirname(file), ledger: basename(file, '.json') };
}

/** 账本目录布局。 */
export function ledgerPaths(root) {
    return {
        root,
        facts: `${root}/facts.json`,
        cognition: `${root}/cognition.json`,
        pledges: `${root}/pledges.json`,
        derivations: `${root}/derivations.json`,
        skills: `${root}/skills.json`,
        revocations: `${root}/revocations.json`,
        aliases: `${root}/aliases.json`,
        feedback: `${root}/feedback.json`,
        candidates: `${root}/candidates.json`,
        meta: `${root}/meta.json`,
        index: `${root}/index.db`,
    };
}

/**
 * 读一行日志账本。
 * @param file 账本文件路径；不存在 → 空账（首次使用是合法状态）
 * @param isValidRow 可选行守卫；畸形行剔除、计数返回（不抛——畸形行不参与竞逐，
 *        但必须看得见）
 * @returns {rows, invalidCount}
 */
export function readLedger(file, { isValidRow = null } = {}) {
    const { root, ledger } = ledgerInfo(file);
    if (sqliteEnabled(root)) {
        const db = storeDb(root);
        if (db) {
            const rows = [];
            let invalidCount = 0;
            for (const r of readRows(db, ledger)) {
                const ok = r !== null && typeof r === 'object' && !Array.isArray(r) && (isValidRow === null || isValidRow(r));
                if (ok) rows.push(r); else invalidCount += 1;
            }
            return { rows, invalidCount };
        }
        // node:sqlite 缺失：退回 JSON（不假装成功，行为与未启用一致）
    }
    if (!existsSync(file)) return { rows: [], invalidCount: 0 };
    let parsed;
    try {
        parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
        throw new Error(`账本损坏（fail-closed，拒绝当空账继续写）：${file} —— ${error.message}`);
    }
    if (!Array.isArray(parsed)) throw new Error(`账本顶层必须是数组（行日志）：${file}`);
    // null / 非对象行一律当无效行处理（真机事故：一行 null 让后续所有写入都崩在
    // `f.entity` 上）。默认口径也过滤，invalidCount 把损坏量暴露给调用方，不静默吞。
    const rows = [];
    let invalidCount = 0;
    for (const r of parsed) {
        const ok = r !== null && typeof r === 'object' && !Array.isArray(r) && (isValidRow === null || isValidRow(r));
        if (ok) rows.push(r); else invalidCount += 1;
    }
    return { rows, invalidCount };
}

/**
 * 原子写一行日志账本：tmp + rename，写前确保目录存在。
 * @param rows 行数组（顶层必须可序列化为数组；行内含 undefined 字段由 JSON 序列化自然剔除）
 */
export function writeLedger(file, rows) {
    if (!Array.isArray(rows)) throw new Error(`账本写入必须是行数组：${file}`);
    // 写侧也拦一道：undefined / null 行一旦落盘，后续每次读取都要为它付代价。
    if (rows.some((r) => r === null || typeof r !== 'object' || Array.isArray(r))) {
        throw new Error(`账本写入含无效行（null/undefined/非对象）：${file} —— 拒绝落盘`);
    }
    const { root, ledger } = ledgerInfo(file);
    if (sqliteEnabled(root)) {
        const db = storeDb(root);
        if (db) {
            writeRows(db, ledger, rows);
            writeJsonAtomic(file, rows); // JSON 镜像：人可读/可 diff，读取以 db 为准
            return;
        }
    }
    writeJsonAtomic(file, rows);
}

/** 读 meta（任意对象）。不存在 → {}；损坏 fail-closed（与账本同一口径）。 */
export function readMeta(file) {
    const { root } = ledgerInfo(file);
    if (sqliteEnabled(root)) {
        const db = storeDb(root);
        if (db) return readMetaRow(db);
    }
    if (!existsSync(file)) return {};
    let parsed;
    try {
        parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
        throw new Error(`meta 损坏（fail-closed）：${file} —— ${error.message}`);
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`meta 顶层必须是对象：${file}`);
    }
    return parsed;
}

/** 原子写 meta。 */
export function writeMeta(file, obj) {
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`meta 写入必须是对象：${file}`);
    const { root } = ledgerInfo(file);
    if (sqliteEnabled(root)) {
        const db = storeDb(root);
        if (db) {
            writeMetaRow(db, obj);
            writeJsonAtomic(file, obj);
            return;
        }
    }
    writeJsonAtomic(file, obj);
}

/** 原子写 JSON 的唯一实现：目录确保 → tmp 写 → rename 覆盖。 */
function writeJsonAtomic(file, data) {
    const dir = dirname(file);
    if (dir !== '' && dir !== '.') mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(data, null, 4)}\n`, 'utf8');
    renameSync(tmp, file);
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * 账本写锁：跨进程互斥的 read-modify-write 临界区。
 *
 * 为什么必须：账本写是「读全量 → 改 → 原子写回」。原子写只保证文件不写坏，
 * 不保证更新不丢——两个写者同时读到同一份旧账，后写者覆盖前者，前者凭空消失。
 * ~/.taichu 是跨会话全局的，并行会话/面板/CLI 同时写是常态。
 *
 * 实现：`${root}/.lock` 以 O_EXCL 创建（跨进程原子），写入 pid 便于排障；
 * 陈旧锁（mtime 超过 staleMs，持有者崩溃）自动回收；等不到释放则超时抛错
 * （fail-closed——宁可报错，不可静默丢写）。
 *
 * 异步而非自旋：临界区里可能有 await（证据校验要查索引），同步自旋会卡死事件
 * 循环，让持锁者永远等不到那个 await 完成。
 *
 * 纪律：fn 内部不要再嵌套 withLedgerLock（同进程重入会自锁）；纯读路径不加锁。
 *
 * @param root 账本目录
 * @param fn   临界区（可返回 Promise）
 */
export async function withLedgerLock(root, fn, { timeoutMs = 15000, staleMs = 60000 } = {}) {
    mkdirSync(root, { recursive: true });
    const lockFile = `${root}/.lock`;
    const startedAt = Date.now();
    let fd = null;
    for (;;) {
        try {
            fd = openSync(lockFile, 'wx');
            break;
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            let stale = false;
            try {
                stale = Date.now() - statSync(lockFile).mtimeMs > staleMs;
            } catch {
                stale = true; // 刚被释放：下一轮重试
            }
            if (stale) {
                try { unlinkSync(lockFile); } catch { /* 别人先回收了 */ }
                continue;
            }
            if (Date.now() - startedAt > timeoutMs) {
                throw new Error(`账本写锁等待超时（${timeoutMs}ms，${lockFile}）——另一个写者可能卡住；锁文件超过 ${Math.round(staleMs / 1000)}s 视为陈旧自动回收`);
            }
            await sleep(8 + Math.random() * 12);
        }
    }
    try {
        try { writeSync(fd, String(process.pid)); } catch { /* pid 只是排障线索 */ }
        return await fn();
    } finally {
        try { closeSync(fd); } catch { /* 已关闭 */ }
        try { unlinkSync(lockFile); } catch { /* 已被回收 */ }
    }
}

/** 存储引擎状态（面板/CLI 用）：{engine, sqliteAvailable}。 */
export function storageEngine(root) {
    return { engine: sqliteEnabled(root) ? 'sqlite' : 'json', sqliteAvailable: sqliteCtor() !== null };
}

export { migrateToSqlite, readStorageMarker } from './store-sqlite.js';
