// lib/store.js — JSON 持久化 io 层（唯一的 node:fs 收口）。
//
// 布局沿 novel-forge 账本目录模式，路径参数化（不绑死 ~/.taichu）：
//   {root}/facts.json       append-only 行日志
//   {root}/cognition.json   append-only 行日志
//   {root}/pledges.json     承诺台账
//   {root}/meta.json        机器状态（任意对象）
//   {root}/index.db         召回索引（派生物，由 recall.js 管理，删了重跑即得）
//
// 纪律：
//   · **原子写**：先写 `${file}.tmp` 再 rename——进程中断不留半个 JSON；
//   · **读 fail-closed**：JSON 解析失败或顶层不是数组 → 抛，不静默回空数组
//     （把损坏账本当空账继续写，等于用清白账本盖住脏历史）；
//   · **行守卫在读侧执行**：畸形行被剔除并计数返回——「不参与当前值竞逐」的
//     纪律在内存层（ledger-core），io 层只负责让它们看得见；
//   · 纯内核（facts/cognition/pledges）不 import 本文件——io 永远在内核外面。

import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';

/** 账本目录布局。 */
export function ledgerPaths(root) {
    return {
        root,
        facts: `${root}/facts.json`,
        cognition: `${root}/cognition.json`,
        pledges: `${root}/pledges.json`,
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
    if (!existsSync(file)) return { rows: [], invalidCount: 0 };
    let parsed;
    try {
        parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
        throw new Error(`账本损坏（fail-closed，拒绝当空账继续写）：${file} —— ${error.message}`);
    }
    if (!Array.isArray(parsed)) throw new Error(`账本顶层必须是数组（行日志）：${file}`);
    if (isValidRow === null) return { rows: parsed, invalidCount: 0 };
    const rows = [];
    let invalidCount = 0;
    for (const r of parsed) {
        if (isValidRow(r)) rows.push(r); else invalidCount += 1;
    }
    return { rows, invalidCount };
}

/**
 * 原子写一行日志账本：tmp + rename，写前确保目录存在。
 * @param rows 行数组（顶层必须可序列化为数组；行内含 undefined 字段由 JSON 序列化自然剔除）
 */
export function writeLedger(file, rows) {
    if (!Array.isArray(rows)) throw new Error(`账本写入必须是行数组：${file}`);
    writeJsonAtomic(file, rows);
}

/** 读 meta（任意对象）。不存在 → {}；损坏 fail-closed（与账本同一口径）。 */
export function readMeta(file) {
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
