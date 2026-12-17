// lib/skills.js — 程序性记忆（做过什么、怎么做的、成没成）。
//
// 为什么加：事实证明「世界是什么样」，认知证明「谁知道什么」，承诺证明「欠着什么」，
// 但没有任何一本账记得「我上次是怎么把这件事做成的」。智能体的能力复利恰恰
// 长在程序性记忆上：同一个任务第二次做，应该能调出第一次的步骤、前提与结果，
// 而不是从零重新摸索。
//
// 数据：append-only 行日志，同名技能多行 = 多个版本/多次执行：
//   { id:'K1', name, goal, steps:[…], preconditions:[…], outcome:'success'|'failure',
//     note, source, version, turn, ts }
// 视图：latestSkills 按 (turn, 写入序) 取每个 name 的最后一行；uses/successCount
// 由全部行算出来——「这条技能被复用了几次、成了几次」是可核对的数字，不是感觉。
//
// 纪律：
//   · name 是稳定键（「迁移压测」），goal 一句话说清适用场景，steps 是可复现的步骤；
//   · outcome 只认 success / failure——失败也是资产（知道这条路不通），不许美化；
//   · 纯函数，零 io，零依赖。

export const SKILL_OUTCOMES = ['success', 'failure'];

import { normalizeOrigin } from './facts.js';

/** 技能 id：K1、K2…（gap 安全）。 */
function nextId(rows) {
    let max = 0;
    for (const r of rows ?? []) {
        const m = /^K(\d+)$/.exec(String(r?.id ?? ''));
        if (m) max = Math.max(max, Number(m[1]));
    }
    return `K${max + 1}`;
}

function clip(s, max = 36) {
    const v = String(s ?? '');
    return v.length <= max ? v : `${v.slice(0, max)}…`;
}

/**
 * 记录一次技能执行（新版本 = 新行，旧版本永不覆盖）。
 * @param skills 既有行
 * @param input {name, goal, steps, preconditions?, outcome, note?, source?}
 * @param ctx {turn, now}
 * @returns {{skills, added, skill}}
 */
export function recordSkill(skills, input = {}, { turn, now } = {}) {
    if (!Array.isArray(skills)) throw new Error('skills 必须是数组');
    if (!Number.isInteger(turn) || turn < 1) throw new Error('turn 必须是正整数');
    if (typeof now !== 'string' || now === '') throw new Error('now 必填（ISO 时间戳）');

    const name = String(input.name ?? '').trim();
    const goal = String(input.goal ?? '').trim();
    if (name === '') throw new Error('skill.name 不能为空——技能名是稳定键，同名即同一技能的不同版本');
    if (goal === '') throw new Error('skill.goal 不能为空——一句话说清这个技能解决什么问题');
    if (!Array.isArray(input.steps) || input.steps.length === 0) {
        throw new Error('skill.steps 必须是非空数组——程序性记忆的核心就是「按什么步骤做」');
    }
    const steps = input.steps.map((s, i) => {
        const text = String(s ?? '').trim();
        if (text === '') throw new Error(`skill.steps[${i}] 不能为空`);
        return text;
    });
    if (steps.length > 20) throw new Error('skill.steps 最多 20 步——更长的流程请拆成多个技能');
    if (!SKILL_OUTCOMES.includes(input.outcome)) {
        throw new Error(`skill.outcome 只认 ${SKILL_OUTCOMES.join(' / ')}（收到：${String(input.outcome)}）——失败也要记，失败是资产`);
    }
    const preconditions = Array.isArray(input.preconditions)
        ? input.preconditions.map((p) => String(p ?? '').trim()).filter((p) => p !== '')
        : [];
    const version = skills.filter((s) => s.name === name).length + 1;
    const row = {
        id: nextId(skills),
        name,
        goal,
        steps,
        preconditions,
        outcome: input.outcome,
        note: typeof input.note === 'string' ? input.note : '',
        source: typeof input.source === 'string' ? input.source.trim() : '',
        ...(input.origin !== undefined ? { origin: normalizeOrigin(input.origin, `skill「${name}」origin`) } : {}),
        version,
        turn,
        ts: now,
    };
    return { skills: [...skills, row], added: [row], skill: row };
}

/** 行守卫：畸形技能行不参与视图。 */
function isValidSkillRow(r) {
    return r !== null && typeof r === 'object'
        && typeof r.name === 'string' && r.name !== ''
        && Number.isInteger(r.turn);
}

/**
 * 每个 name 的最新一版（按 turn 升序、同 turn 按写入序，后写胜）。
 * @returns Array<{...row, uses, successCount, lastTurn}>
 */
export function latestSkills(skills) {
    const byName = new Map();
    const sorted = (skills ?? [])
        .map((r, i) => ({ r, i }))
        .filter(({ r }) => isValidSkillRow(r))
        .sort((a, b) => (a.r.turn - b.r.turn) || (a.i - b.i));
    for (const { r } of sorted) byName.set(r.name, r);
    const stats = new Map();
    for (const s of skills ?? []) {
        if (!isValidSkillRow(s)) continue;
        const cur = stats.get(s.name) ?? { uses: 0, successCount: 0 };
        cur.uses += 1;
        if (s.outcome === 'success') cur.successCount += 1;
        stats.set(s.name, cur);
    }
    const out = [];
    for (const [name, row] of byName) {
        const st = stats.get(name) ?? { uses: 0, successCount: 0 };
        out.push({ ...row, uses: st.uses, successCount: st.successCount, lastTurn: row.turn });
    }
    return out.sort((a, b) => (b.lastTurn - a.lastTurn) || (b.successCount - a.successCount) || a.name.localeCompare(b.name));
}

/**
 * 按查询找技能（纯词法打分，零模型）：name 精确 > name 包含 > goal 包含 > steps 包含。
 * @returns 最多 limit 条（带 score）
 */
export function findSkills(skills, query, { limit = 3 } = {}) {
    const q = String(query ?? '').trim();
    if (q === '') return [];
    const scored = [];
    for (const s of latestSkills(skills)) {
        let score = 0;
        if (s.name === q) score = 100;
        else if (s.name.includes(q)) score = 60;
        else if (s.goal.includes(q)) score = 40;
        else if (s.steps.some((step) => step.includes(q))) score = 20;
        if (score > 0) scored.push({ ...s, score });
    }
    return scored.sort((a, b) => (b.score - a.score) || (b.successCount - a.successCount)).slice(0, limit);
}

/** 技能摘要行（简报用）。 */
export function skillsDigest(skills, { limit = 5 } = {}) {
    const rows = latestSkills(skills).slice(0, limit);
    if (rows.length === 0) return [];
    return rows.map((s) => {
        const rate = s.uses > 0 ? `${s.successCount}/${s.uses} 成功` : '未执行';
        return `${s.name}（${rate}，第${s.lastTurn}轮用）：${clip(s.goal)}`;
    });
}
// ── 技能固化阶梯（v0.20.0，借鉴 MemOS 的 L1 traces → L2 policies → crystallized）─────
//
// 太初的 skills 此前是**扁平**的：同名多行 = 执行史（L1），但没有「执行史积累到
// 阈值 → 该结晶成 durable 技能（L2）」的固化层级。MemOS 的分层是：L1 原始 trace、
// L2 策略/政策、L3 世界模型、结晶技能——执行得够多且成功率够高的 trace 值得固化
// 成「我会做这件事」的确定能力。
//
// 口径（与 compactSuggestions 同一纪律：只出建议，不自动跳层）：
//   · `crystallizableSkills` 纯读侧扫描执行史，把「用过 ≥ N 次且成功率 ≥ 阈值」的
//     技能标成「可结晶」（durable），**不自动把行标记成 L2**——跳层是人的裁决
//     （人 confirm 后给技能行加 durable:true，或走 consolidate 把它抽象成世界知识）；
//   · 零模型：判据是纯计数（uses/successCount 由账本统计），不靠 LLM 判「这技能值不值得留」；
//   · 缺省阈值：minUses=3、minSuccessRate=0.5（用过 3 次且多半成 = 值得固化；调参归调用方）。

/**
 * 可结晶技能（L1 执行史 → L2 固化建议，纯读侧只出建议）。
 *
 * @param skills 已撤销过滤后的技能行
 * @param p {minUses?, minSuccessRate?, limit?}
 * @returns [{name, goal, version, uses, successCount, successRate, lastTurn, advice}]
 *   按 uses 降序（用得最多的先结晶）；空账本 = 空数组。
 */
export function crystallizableSkills(skills, { minUses = 3, minSuccessRate = 0.5, limit = 20 } = {}) {
    if (!Array.isArray(skills)) throw new Error('skills 必须是数组');
    const latest = latestSkills(skills);
    const out = [];
    for (const s of latest) {
        const uses = s.uses ?? 0;
        const successCount = s.successCount ?? 0;
        const rate = uses === 0 ? 0 : successCount / uses;
        if (uses < minUses || rate < minSuccessRate) continue;
        out.push({
            name: s.name,
            goal: s.goal,
            version: s.version,
            uses,
            successCount,
            successRate: Math.round(rate * 1000) / 1000,
            lastTurn: s.lastTurn,
            advice: `技能「${s.name}」用过 ${uses} 次、成功 ${successCount} 次（${Math.round(rate * 100)}%）——值得固化成 durable 技能（L1→L2：人确认后给该行标 durable，或走 consolidate 抽象成「我会做 X」的世界知识）`,
        });
    }
    out.sort((a, b) => (b.uses - a.uses) || a.name.localeCompare(b.name));
    // limit 口径：limit=0/负数 = 不限条数返回全部（此前 0 得 20、负数得 1，纯属怪癖）；
    // 非数字 = 默认 20。
    const n = Number(limit);
    return Number.isFinite(n) ? (n > 0 ? out.slice(0, n) : out) : out.slice(0, 20);
}
