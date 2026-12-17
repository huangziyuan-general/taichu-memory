// lib/forget-plan.js — 配额制自动遗忘计划（v0.21.0，借鉴 MemoryBear 的 ForgetService）
//
// MemoryBear 的遗忘不是「删掉最老的」，而是**配额制收敛**：给核心池一个
// memory_limit，每轮挑出超出配额的行做软删除——优先删无有效关系的节点、
// 实体保护阈值（关系数 ≥10 的实体不碰）、每批 ≤50、全部软删除 + 审计日志。
//
// 太初红线下的落法（与「遗忘不删账」同构）：
//   · 本模块**只出计划不落账**（纯函数，与 compactSuggestions 同纪律）——
//     计划是「如果要收敛到配额，该撤哪些行、为什么」，执行走既有 forget 通道
//     （revoke 软删 = 撤销账本行，人/agent 裁决 + 审计），物理删除仍只有那一条路；
//   · 候选按 ACT-R 激活值（decay.js，v0.21.0）从弱到强排——「该忘的」是可量化的，
//     不是按轮号一刀切；
//   · 三层保护：pinned 行永不进计划（⑤）；实体保护阈值（键数 ≥ N 的实体不碰，
//     防误删「用户」这种枢纽实体）；被顶旧版本（superseded）缺省不进计划
//     （它们已由版本冷退出默认召回，删不删不影响注入面）；
//   · 超配额收不满时如实报 `shortfall`（保护行 + pinned 占了名额），不假装凑齐。
//
// 零变化红线：本模块是独立入口，谁不调用谁不感知——现有 decay/compact/forget 全不动。

import { actrActivation, accessHistoryTurns } from './decay.js';
import { latestFactRows } from './facts.js';
import { obsoleteTargets } from './usage.js';

/** 每轮计划行数上限（MemoryBear 的「核心每批 ≤50」，防一轮撤太多）。 */
export const FORGET_PLAN_BATCH = 50;

/** 实体保护阈值：一个实体挂的键数 ≥ 它就不动（枢纽实体不删，MemoryBear entity_protection）。 */
export const ENTITY_PROTECTION_THRESHOLD = 10;

/**
 * 配额制遗忘计划（纯读侧，只出建议不裁决、不落账）。
 *
 * @param facts 已撤销过滤后的事实账本行
 * @param p {
 *   currentTurn,        当前轮号（激活值的时间锚；缺省 = 不衰减，全按重要度排）
 *   memoryLimit,       核心池配额（「想保留多少条现行事实」；缺省 = 不收敛，只出排序）
 *   batchSize,         一轮最多计划几条（缺省 50）
 *   entityProtection,  实体保护阈值（缺省 10，0 = 不保护）
 *   feedbackRows,      可选：feedback 账本（给激活值喂真实访问史，缺省 = 只按行自身算）
 *   obsoleteFirst,     可选（v0.24.0，缺省 null = 零变化）：obsoleteTargets(feedbackRows)
 *                      产物（Map）——被人显式声明过时的 entity·key 现行行排撤除队首
 *                      （强于弱激活序，pinned/枢纽保护仍不豁免；无 obsolete 行时排序键
 *                      空集，与 0.23.x 逐位一致）。
 * }
 * @returns {
 *   plan,               本轮要撤的行（弱激活优先），每条 {rowId, entity, key, value, turn,
 *                       importance, activation, reason}
 *   remaining,          全量撤完「可撤行」后的预期剩余数（= 现行事实数 - 可撤总数）
 *   overQuota,          撤完可撤行后是否仍超配额（>0 = shortfall，被保护行占着名额）
 *   protected,          被实体保护/pinned 挡下的行数（为什么收不满）
 *   total,              现行事实总数
 * }
 *   调用方把 plan 交给既有 forget（revoke）通道逐条执行（留审计）；
 *   memoryLimit 缺省时 plan 为空、只出 remaining/total——「只体检不动手」。
 */
export function forgetPlan(facts, {
    currentTurn = null,
    memoryLimit = null,
    batchSize = FORGET_PLAN_BATCH,
    entityProtection = ENTITY_PROTECTION_THRESHOLD,
    feedbackRows = null,
    obsoleteFirst = null,
} = {}) {
    if (!Array.isArray(facts)) throw new Error('facts 必须是数组');
    // latestFactRows 是 Map<entity·key, {f, i}>——取 values 才是「每键现行行」
    const current = [...latestFactRows(Array.isArray(facts) ? facts : []).values()].map(({ f }) => f);
    // 实体键数（枢纽判定：一个实体挂着几个现行键）
    const keyCount = new Map();
    for (const f of current) {
        if (typeof f.entity !== 'string' || f.entity === '') continue;
        keyCount.set(f.entity, (keyCount.get(f.entity) ?? 0) + 1);
    }

    // 逐行算激活值 + 分类（pinned / 枢纽实体 / 可撤）
    const scored = current.map((f) => {
        const source = Array.isArray(feedbackRows) ? f?.evidence?.source : null;
        const history = source ? accessHistoryTurns(feedbackRows, source) : [];
        const activation = actrActivation(f, history, currentTurn, { pinned: f.pinned === true });
        const entityProtected = entityProtection > 0 && (keyCount.get(f.entity) ?? 0) >= entityProtection;
        return { f, activation, entityProtected, pinned: f.pinned === true };
    });

    const total = scored.length;
    const removable = scored.filter((s) => !s.pinned && !s.entityProtected);
    const protectedCount = total - removable.length;

    // 弱激活优先；同分按轮号新→旧、再按 entity/key 稳定排序（确定性，可重放）
    // obsoleteFirst（v0.24.0，缺省 null = 零变化）：人声明过时的键排最前（强于弱激活序）
    const obsoleteSet = obsoleteFirst instanceof Map ? obsoleteFirst : null;
    const rankOf = (s) => (obsoleteSet !== null && obsoleteSet.has(`${s.f.entity}\u0000${s.f.key}`) ? 1 : 0);
    removable.sort((a, b) =>
        (rankOf(b) - rankOf(a))
        || (a.activation - b.activation)
        || (b.f.turn - a.f.turn)
        || String(a.f.entity).localeCompare(String(b.f.entity))
        || String(a.f.key).localeCompare(String(b.f.key)));

    let plan = [];
    let overQuota = 0;
    if (Number.isInteger(memoryLimit) && memoryLimit >= 0) {
        const need = Math.max(0, total - memoryLimit); // 要撤多少条才到配额
        const willRemove = removable.slice(0, Math.min(need, Math.max(1, Number(batchSize) || FORGET_PLAN_BATCH)));
        overQuota = Math.max(0, need - willRemove.length); // 撤不满的部分 = 保护行占的名额
        const reasonOf = (s) => (s.pinned ? 'pinned（永不遗忘）' : s.entityProtected ? '枢纽实体（键数≥阈值）' : '弱激活');
        plan = willRemove.map((s) => ({
            rowId: s.f.rowId ?? null,
            entity: s.f.entity,
            key: s.f.key,
            value: s.f.value,
            turn: s.f.turn,
            importance: s.f.importance,
            activation: Math.round(s.activation * 10000) / 10000,
            reason: reasonOf(s),
        }));
    }

    return {
        plan,
        remaining: removable.length === 0 ? total : total - removable.length, // 全撤可撤行后的剩余
        overQuota,
        protected: protectedCount,
        total,
    };
}

