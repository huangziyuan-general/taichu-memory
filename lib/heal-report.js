// lib/heal-report.js — heal 行动清单（v0.25.0，llm-wiki 的 heal 遍词法版：
// 「查出来 → 给动作」，不是 v0.24 reconcile 那种「查出来就完了」）。
//
// llm-wiki 的 heal 是记忆梳理遍：找矛盾、降级 stale claim、标记 obsolete 待删——
// 每条判定都落到**一个动作**（downgraded/deleted 带 confidence），让人知道该干嘛。
// 太初现状：reconcileFacts（v0.24）只出三态报告，人看完不知道该干嘛；
// quietWindow（v0.22）只点名静默窗，不合成决策；usageStats（v0.24）只给使用率。
// 三块各自是信号，缺一层「合成审阅队列 + 每行一个动作」。
//
// 太初落法（纯函数、零模型、只出建议不裁决）：
//   · 输入 = reconcileFacts 的 verdicts（unverifiable/superseded 现行值）
//     × quietWindow 静默判定 × usageStats 使用率，合成**审阅队列**；
//   · 每行给**唯一动作**（按严重度择一，确定性规则，不猜）：
//       reaffirm  现行值 unverifiable + 仍在用（使用率 ≥ 中）→ 重新确认（pin + 补新证据）；
//       re-revise 现行值 unverifiable + 使用率低或已静默 → 撤旧值重写（forget + 重新落账）；
//       forget    superseded（已被顶旧值）→ 可撤（若配额紧），留痕不删默认不动；
//   · 只读不写：本模块不撤不改不 pin——动作是建议，执行走既有通道
//     （forget=revoke 审计、pin/补证据=remember facts），与 check / forget-plan 同纪律。
//
// 零变化：独立纯函数，谁不调用谁不感知；进 memoryDoctor 是加一个 ③′ 段（缺 currentTurn
// 时零产出，老调用方传参不变则不产这一段，与 ②′ 停摆队列同口径）。

/** 动作优先级（severity 越小越该先处理）：unverifiable 现行值 > 静默最久 > 使用率最低。 */
const ACTION_RANK = { 're-revise': 0, reaffirm: 1, forget: 2 };

/**
 * 合成 heal 行动清单（纯函数，确定性可重放）。
 *
 * @param p {
 *   verdicts,       reconcileFacts(...).verdicts（三态判定）
 *   quietRows,      可选：[{rowId, stale, unused}] 静默判定（quietWindow 产物）；缺 = 不掺静默
 *   usage,          可选：usageStats(...) 使用率行；缺 = 不掺使用率
 *   currentTurn,    当前轮号（静默/使用率判定的时间锚；缺 = 只按 unverifiable 出）
 * }
 * @returns {
 *   queue: [{rowId, entity, key, value, turn, state, action, why}],   // 按 severity 排序
 *   counts: { reaffirm, revise, forget },
 * }
 *   queue 只收**需要人动手**的行：supported（全通过）不进队列——heal 是「该干嘛」清单，
 *   不是全量 dump。superseded 旧值默认给 forget（可撤）但排在最后（留痕优先）。
 */
export function healReport({ verdicts = [], quietRows = null, usage = null, currentTurn = null } = {}) {
    if (!Array.isArray(verdicts)) throw new Error('verdicts 必须是数组');
    const usageBySource = new Map((usage ?? []).map((u) => [u.source, u]));
    const quietByRow = new Map((quietRows ?? []).filter((q) => q?.rowId).map((q) => [q.rowId, q]));
    const now = Number.isInteger(currentTurn) ? currentTurn : null;

    const queue = [];
    const counts = { reaffirm: 0, revise: 0, forget: 0 };
    for (const v of verdicts) {
        if (v === null || typeof v !== 'object') continue;
        // supported = 全通过，不需动手（heal 只列「该干嘛」的）
        if (v.state === 'supported') continue;
        if (v.state === 'superseded') {
            // 被顶旧值：可撤但留痕优先——排最后，默认不动（as-of 重放仍可见）
            counts.forget += 1;
            queue.push({ rowId: v.rowId, entity: v.entity, key: v.key, value: v.value, turn: v.turn, state: 'superseded', action: 'forget', why: '已被同键新值顶掉——配额紧时可撤（forget 留审计），默认留痕不删' });
            continue;
        }
        // unverifiable：现行值核不上/语料没了 → 二选一（reaffirm / re-revise），按静默窗 + 使用率判
        let action;
        let why;
        if (now === null) {
            // 无时间锚：不出「该不该撤」的判断，保守给 reaffirm（先让人确认，不误撤）
            action = 'reaffirm';
            why = '引文回核不上且无当前轮号可判使用率——保守先人工确认（pin + 补证据），不擅自撤';
        } else {
            const q = quietByRow.get(v.rowId) ?? {};
            const stale = q.stale === true;
            // 使用率：来源使用率为 0 = 撤了也没人疼 → 倾向 re-revise；在用 → 倾向 reaffirm
            const lowUse = usageBySource.size > 0 && [...usageBySource.values()].every((u) => u.used === 0);
            action = stale || lowUse ? 're-revise' : 'reaffirm';
            why = (stale || lowUse)
                ? `静默超窗或来源使用率为 0（currentTurn=${now}）且引文核不上——撤旧值重写（forget + 重新落账，revoke 留审计）`
                : '引文核不上但仍在活跃使用——重新确认（pin + 补新证据），别撤一个还在用的值';
        }
        counts[action] += 1;
        queue.push({ rowId: v.rowId, entity: v.entity, key: v.key, value: v.value, turn: v.turn, state: 'unverifiable', action, why });
    }
    // severity 排序：动作优先级 × 轮号新→旧（同动作下越新的越该先看）
    queue.sort((a, b) => (ACTION_RANK[a.action] - ACTION_RANK[b.action]) || (b.turn - a.turn));
    return { queue, counts };
}
