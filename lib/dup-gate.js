// lib/dup-gate.js — 写侧事实级近重复门控（v0.25.0，借鉴 llm-wiki ops librarian 的
// LLM-free 相似度闸：新候选先对邻居算相似度，≥dup 阈值=NOOP、<novel 阈值=ADD、
// 中间带才付一次 LLM 裁决——重复是积累型知识库的头号腐蚀源，这道闸拦住大头）。
//
// 太初红线下的落法（纯函数、零模型、报告不拦）：
//   · llm-wiki 的闸用**向量余弦**（0.89/0.30 对 36 个 supersession 场景标定，0 误判）。
//     太初缺省关 embedding、且零模型纪律——向量相似度偏模型味越线。落**词法 Jaccard**：
//     值的归一 char-bigram token 集（CJK 与拉丁通用，与 recall.js 的二元切分同源）
//     算 Jaccard，阈值词法可标定（拿自家账本回放误判数调，不猜）。
//   · 比的是**同实体不同键**：「用户·env=EKS」vs「用户·部署环境=EKS」是同件事的两个键，
//     写侧不拦账本只会越写越肿（detectConflicts 管的是实体名近重/分裂，管不到值近重）。
//   · **报告不拦**（与 check / surfaceConflicts 同纪律）：门控是「该合并不该重复写」的
//     信号，不拒收——拦写是 agent/人的裁决，代码只显形。dsh 挂点：check 动作出 duplicates
//     段 + autoPropose 进池前预筛（同实体已有等价键 → 提示合并，池不腐）。
//
// 零变化：本模块是独立纯函数，谁不调用谁不感知；调了也只在既有动作返回体里**加**字段，
// 老字段一个不动。

import { latestFactRows } from './facts.js';

/**
 * 值归一 token 集：小写、去标点空白、char-bigram 集（单字值退化为自身）。
 * 纯函数、确定性（可重放）；与 recall 的二元切分同源，CJK/拉丁通用。
 */
export function valueTokens(value) {
    const s = String(value ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    const out = new Set();
    if (s.length === 1) { out.add(s); return out; } // 单字值退化为自身（bigram 空集）
    const chars = Array.from(s);
    for (let i = 0; i < chars.length - 1; i += 1) out.add(chars[i] + chars[i + 1]);
    return out; // 统一返回 Set（空值 = 空集，调用方按 size===0 判「无从比」）
}

/** 两个值 token 集的 Jaccard 相似度（空集 = 0；全同 = 1）。纯函数。 */
export function valueSimilarity(a, b) {
    const ta = valueTokens(a);
    const tb = valueTokens(b);
    if (ta.size === 0 || tb.size === 0) return 0;
    let inter = 0;
    for (const t of ta) if (tb.has(t)) inter += 1;
    const union = ta.size + tb.size - inter;
    // 双空集在上面的 guard 已挡；但同构空查询 + 空值理论路径 union=0 → 0（不猜，不除零）
    return union === 0 ? 0 : inter / union;
}

/**
 * 写侧近重复门控（纯函数，零 io，报告不拦）。
 *
 * @param facts 已撤销过滤的事实账本（与简报同口径）
 * @param p {
 *   entity,   新事实的实体（必填）——只跟**同实体**现行值比（不同实体的同值是合法的，不拦）
 *   value,    新事实的值（必填）
 *   key,      新事实的键（可选）——命中同键同值 = 幂等（不算近重，跳过）；同键异值 = 改值（也不算近重，归 surfaceConflicts）
 *   upTo,     时点（缺省 = 现行全量）
 *   nearThreshold,   近重阈值（缺省 0.85：值相似度 ≥ 它 = 同件事换个键在写）
 *   similarThreshold, 疑似阈值（缺省 0.5：≥ 它但 < 近重 = 疑似相关，提示核对）
 * }
 * @returns {
 *   duplicates: [{rowId, key, value, turn, score}],   // 同实体**不同键**、值归一后相等（同件事异键，头号腐蚀）
 *   similar:    [{rowId, key, value, turn, score}],   // 值 Jaccard ≥ nearThreshold（近重）
 *   related:    [{rowId, key, value, turn, score}],   // Jaccard 落在 [similar, near)（疑似相关）
 * }  三类都不含同键（同键同值=幂等、同键异值=改值，都不是「近重」，交给 surfaceConflicts）。
 */
export function dupGate(facts, { entity, value, key, upTo = null, nearThreshold = 0.85, similarThreshold = 0.5 } = {}) {
    if (typeof entity !== 'string' || entity.trim() === '') throw new Error('dupGate.entity 不能为空');
    if (value === undefined || value === null) throw new Error('dupGate.value 必填');
    const rows = [...latestFactRows(Array.isArray(facts) ? facts : [], { upTo }).values()].map(({ f }) => f);
    const normValue = String(value ?? '');
    const duplicates = [];
    const similar = [];
    const related = [];
    for (const f of rows) {
        if (f.entity !== entity) continue;
        if (key !== undefined && key !== null && f.key === key) continue; // 同键：幂等/改值，不属近重
        const fv = String(f.value ?? '');
        const meta = { rowId: f.rowId ?? null, key: f.key, value: fv, turn: f.turn };
        // ① 值归一后相等 = 同件事异键（最硬近重，Jaccard 必为 1）
        if (normOf(fv) === normOf(normValue)) { duplicates.push({ ...meta, score: 1 }); continue; }
        const score = valueSimilarity(normValue, fv);
        if (score >= nearThreshold) similar.push({ ...meta, score: Number(score.toFixed(3)) });
        else if (score >= similarThreshold) related.push({ ...meta, score: Number(score.toFixed(3)) });
    }
    // 确定性排序：相似度降序、再按键升序——报告可重放
    const byScoreDesc = (a, b) => b.score - a.score || String(a.key).localeCompare(String(b.key));
    duplicates.sort(byScoreDesc); similar.sort(byScoreDesc); related.sort(byScoreDesc);
    return { duplicates, similar, related };
}

// 值归一（判「同件事异键」用：小写 + 去非字母数字）
function normOf(s) {
    return String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}
