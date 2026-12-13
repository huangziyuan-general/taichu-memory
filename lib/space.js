// lib/space.js — 多 agent 共享记忆空间（契约层）。
//
// 一个空间 = 一个账本目录（与单机 root 同构：facts.json / cognition.json / …）。
// 这样「共享」不需要新存储：所有现有模块（briefing / factsAt / 撤销 / 检索）都
// 直接按目录工作，空间只是换了个 root。
//
// 契约定死的四条（先定契约，再谈同步）：
//   1. **追加写 + 行内溯源**：任何写入行必须带 `author`（谁写的）与 `space`（写在
//      哪个空间）；缺一个就拒绝落盘——共享记忆里「无主行」等于无法追责的谣言。
//   2. **冲突按时间线解**：同实体·键的多个值不互相覆盖，读侧按 turn/clock 排序取最新
//      （ledger-core 已有语义）；跨 agent 同时写只追加，不做原地改。
//   3. **撤销是原作者的权力**：撤销行必须带 `by`，且只能撤自己写的行（或人工裁决）——
//      共享空间里谁也不能删别人的记忆。
//   4. **空间隔离靠目录**：跨空间读是显式动作，默认工具只看配置的那个空间；
//      不提供「一次搜所有空间」的隐式行为。
//
// 本模块只做契约校验与目录管理，不做同步（同步属于传输层，后续实现）。

import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ledgerPaths, readLedger, writeLedger } from './store.js';

const SPACES_DIR = 'spaces';
const SPACE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

/** 空间根目录：<root>/spaces/<id>。 */
export function spaceRoot(root, spaceId) {
    if (!SPACE_ID_RE.test(String(spaceId ?? ''))) {
        throw new Error(`空间 id 非法：${spaceId ?? '(空)'}——只接受小写字母/数字/下划线/短横线（1-48 位）`);
    }
    return join(root, SPACES_DIR, spaceId);
}

/** 创建空间（幂等）。返回 {spaceId, root, created}。 */
export function createSpace(root, spaceId, { title = '' } = {}) {
    const dir = spaceRoot(root, spaceId);
    const created = !existsSync(dir);
    mkdirSync(dir, { recursive: true });
    const paths = ledgerPaths(dir);
    if (title !== '') writeSpaceMeta(dir, { spaceId, title });
    ensureSpaceMeta(dir, spaceId);
    return { spaceId, root: dir, created, paths };
}

function spaceMetaFile(dir) {
    return join(dir, 'space.json');
}

function ensureSpaceMeta(dir, spaceId) {
    const file = spaceMetaFile(dir);
    if (!existsSync(file)) writeSpaceMeta(dir, { spaceId, title: '' });
}

function writeSpaceMeta(dir, meta) {
    const file = spaceMetaFile(dir);
    writeFileSync(file, `${JSON.stringify({ ...meta, updatedAt: new Date().toISOString() }, null, 4)}\n`, 'utf8');
}

/** 列出所有空间（含行数概况）。 */
export function listSpaces(root) {
    const base = join(root, SPACES_DIR);
    if (!existsSync(base)) return [];
    return readdirSync(base)
        .filter((name) => SPACE_ID_RE.test(name) && existsSync(join(base, name)) && statSync(join(base, name)).isDirectory())
        .sort()
        .map((name) => {
            const dir = join(base, name);
            const paths = ledgerPaths(dir);
            let rows = 0;
            for (const key of ['facts', 'cognition', 'pledges', 'derivations', 'skills']) {
                rows += readLedger(paths[key]).rows.length;
            }
            return { spaceId: name, root: dir, rows };
        });
}

/**
 * 契约校验：一行在共享空间里必须带 owner 溯源。
 * @returns 校验后的行（补 space 字段）；不合法直接抛——共享空间不接无主行。
 */
export function sealRow(row, { spaceId, author }) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
        throw new Error('共享空间写入必须是对象行');
    }
    const who = String(author ?? '').trim();
    if (who === '') throw new Error('共享空间写入必须带 author（谁写的）——无主行等于无法追责的谣言');
    return { ...row, space: spaceId, author: who };
}

/**
 * 往共享空间追加行（append-only）。
 * @param p {spaceId, ledger, rows, author}
 */
export function appendToSpace(root, { spaceId, ledger, rows, author }) {
    const dir = spaceRoot(root, spaceId);
    if (!existsSync(dir)) throw new Error(`空间不存在：${spaceId}——先 createSpace`);
    const paths = ledgerPaths(dir);
    if (!(ledger in paths) || ledger === 'meta' || ledger === 'index') {
        throw new Error(`账本名非法：${ledger}`);
    }
    if (!Array.isArray(rows) || rows.length === 0) throw new Error('appendToSpace 需要非空行数组');
    const sealed = rows.map((r) => sealRow(r, { spaceId, author }));
    const current = readLedger(paths[ledger]).rows;
    writeLedger(paths[ledger], [...current, ...sealed]);
    return { spaceId, ledger, appended: sealed.length, total: current.length + sealed.length };
}

/** 读共享空间某账本（默认只读，不回写）。 */
export function readSpaceLedger(root, spaceId, ledger) {
    const paths = ledgerPaths(spaceRoot(root, spaceId));
    if (!(ledger in paths) || ledger === 'meta' || ledger === 'index') throw new Error(`账本名非法：${ledger}`);
    return readLedger(paths[ledger]);
}