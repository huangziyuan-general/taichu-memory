// lib/activity.js — 轮迹账本（v0.27.0）：宿主侧按轮记录「记忆有没有被用过」。
//
// 借鉴 dsh-mnemon 的 turn activity 纪律（host/activity.ts + dsh-mnemon.activity/v1）：
//   · **宿主自动记，不靠模型配合**——mnemon 从 session 事件流投影每轮的
//     recalls/writes/inspections，太初的对位物是：自动注入（inject）+ 显式检索
//     （recall）。这两类「读」此前只有内存足迹（recall-trace，重启即丢）或要等
//     模型显式 action=feedback 才有账——谁都不声明就没有账，usageStats 的
//     attempts 分母永远是残的。
//   · **观察值不写进被观察对象**（prime-memory sidecar 纪律）：轮迹是关于记忆的
//     观察，落独立账本 activity.json，不碰 facts/cognition 本体；撤除/修正仍走
//     既有通道。
//   · **只记「读了什么」，不判「真用了」**——判 used 是 feedback 账本（verdict
//     used/ignored/wrong/obsolete）的职责，两者在 usageStats 汇合：attempts 来自
//     轮迹（完整分母），verdict 来自反馈。mnemon 也停在这一步，我们不冒进。
//
// 口径：
//   · 一行 = 一次读事件（自动注入一轮 / 显式检索一次）；
//   · sources 是「进过榜」的来源（source#anchor），零命中也记账（n=0 如实），
//     否则「hook 没工作」和「跑过没命中」在账上分不清；
//   · 封顶 MAX_ROWS（默认 2000，FIFO）：轮迹是观察流不是证据流，比照 mnemon
//     review-ledger.json 的 200 上限同类处理——旧轮迹被裁掉不算丢账，事实与
//     反馈账本才是永久层。
//
// 失败隔离：appendActivityRow 的调用方一律 fire-and-forget + catch 记 warn——
// 轮迹写失败绝不影响对话（与自动注入同一纪律）。

import { readLedger, writeLedger, withLedgerLock } from './store.js';

/** 账本行版本。字段变更时升版，读侧按 v 判定。 */
export const ACTIVITY_ROW_VERSION = 1;

/** 轮迹行种类：inject=自动注入（宿主 hook），recall=显式检索（taichu_recall / brief query）。 */
export const ACTIVITY_KINDS = ['inject', 'recall'];

/** 账本封顶：FIFO 裁最旧的。 */
export const MAX_ACTIVITY_ROWS = 2000;

const MAX_QUERY_CHARS = 200;
const MAX_SOURCES = 12;
const MAX_SOURCE_CHARS = 300;

function clampText(v, max) {
    if (typeof v !== 'string') return null;
    const t = v.replace(/\s+/g, ' ').trim();
    if (t === '') return null;
    return t.length > max ? t.slice(0, max) : t;
}

/**
 * 规整一条轮迹行。畸形输入不抛——轮迹是观察流，坏一行丢弃即可，
 * 抛错反而会顺着 fire-and-forget 把对话路径弄挂。
 * @returns 行对象；完全无法成行（kind 非法）时返回 null。
 */
export function makeActivityRow(input = {}) {
    const { kind, sessionId = null, sessionTitle = null, turn = null, query = '', sources = [], injected = false, tool = null, at = null } = (input !== null && typeof input === 'object' && !Array.isArray(input)) ? input : {};
    if (!ACTIVITY_KINDS.includes(kind)) return null;
    const atIso = typeof at === 'string' && at !== '' ? at : new Date().toISOString();
    // sources：去重、截断、限量——「进过榜」就记，正文/摘要不带（观察行不复制记忆内容）
    const seen = new Set();
    const srcs = [];
    for (const s of Array.isArray(sources) ? sources : []) {
        const v = clampText(s, MAX_SOURCE_CHARS);
        if (v === null || seen.has(v)) continue;
        seen.add(v);
        srcs.push(v);
        if (srcs.length >= MAX_SOURCES) break;
    }
    return {
        v: ACTIVITY_ROW_VERSION,
        kind,
        ...(typeof sessionId === 'string' && sessionId.trim() !== '' ? { sessionId: sessionId.trim() } : {}),
        ...(typeof sessionTitle === 'string' && sessionTitle.trim() !== '' ? { sessionTitle: sessionTitle.trim() } : {}),
        ...(Number.isInteger(turn) && turn > 0 ? { turn } : {}),
        ...(clampText(query, MAX_QUERY_CHARS) !== null ? { query: clampText(query, MAX_QUERY_CHARS) } : {}),
        n: srcs.length,
        sources: srcs,
        injected: injected === true,
        ...(typeof tool === 'string' && tool !== '' ? { tool } : {}),
        at: atIso,
    };
}

/**
 * 追加一行轮迹（跨进程锁内 read-modify-write，FIFO 封顶）。
 * @param opts.maxRows 封顶行数（默认 MAX_ACTIVITY_ROWS；测试用小值，语义相同）
 * 观察流纪律：账本损坏 fail-closed 抛错（与全局口径一致），
 * 调用方 catch 后记 warn，本行丢弃。宁丢一行观察，不带病写账。
 */
export async function appendActivityRow(root, row, { maxRows = MAX_ACTIVITY_ROWS } = {}) {
    return withLedgerLock(root, async () => {
        const { rows } = readLedger(`${root}/activity.json`);
        const next = row === null ? rows : [...rows, row];
        const trimmed = next.length > maxRows ? next.slice(next.length - maxRows) : next;
        writeLedger(`${root}/activity.json`, trimmed);
        return trimmed.length;
    });
}

/** 读轮迹账本（新→旧投影由 activityView 负责，这里保持账本原生序 = 旧→新）。 */
export function readActivityRows(root) {
    return readLedger(`${root}/activity.json`).rows;
}

/**
 * 按来源的 attempts 计数（usageStats 的分母面）。
 * 口径与 usageStats 对齐：一行 = 一轮；同来源在一行里只计一次；
 * 零命中行（n=0）不贡献 attempts——没进过榜的来源无条目，不伪造。
 * @returns Map<source, attemptsRounds>
 */
export function attemptsFromActivity(activityRows = []) {
    const map = new Map();
    for (const row of Array.isArray(activityRows) ? activityRows : []) {
        if (row === null || typeof row !== 'object' || Array.isArray(row)) continue;
        const seen = new Set();
        for (const s of Array.isArray(row.sources) ? row.sources : []) {
            const key = String(s ?? '').trim();
            if (key === '' || seen.has(key)) continue;
            seen.add(key);
            map.set(key, (map.get(key) ?? 0) + 1);
        }
    }
    return map;
}

/**
 * 面板投影：最近 N 行（新→旧），带相对轮次信息。纯函数。
 */
export function activityView(activityRows = [], { limit = 40 } = {}) {
    const rows = (Array.isArray(activityRows) ? activityRows : []).filter(
        (r) => r !== null && typeof r === 'object' && !Array.isArray(r),
    );
    return rows.slice(-limit).reverse();
}
