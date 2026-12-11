// lib/ledger-core.js — append-only 账本家族的共享纪律（纯函数，零 io，零依赖）。
//
// 移植自 novel-forge（dsh-novel-forge/lib/ledger-core.js），泛化点只有一处：
//   语义锚点 chapter → turn。turn 是单调递增的时间锚（消息序号 / 会话轮次 /
//   任意调用方定义的 tick）——「第 N 轮时世界是什么样」。
//
// 账本家族（facts / cognition / pledges）共享三条无争议纪律：
//   ① 行守卫：畸形行不参与当前值竞逐；
//   ② 时间线排序：按 (turn, 原始下标) 升序——数组序不是时间序（账本允许补录早期
//      时间锚），排序这一件事只能有一份实现；
//   ③ 时点快照：按 groupKey 取每个键在时间线上最后一条（最新值）。
//
// 冲突拒绝**不进**本文件——各账本纪律不同：
//   · facts 改值冲突=同 turn 拒绝（终态账）；
//   · cognition knows 顶掉 doesNotKnow（认知转变是合法事件）；
//   · pledges 状态机单向推进（open → fulfilled/broken），不许倒退。
// 各账本自己写冲突闸。

/**
 * 时间线：过滤 + 排序。
 *
 * 规则（账本家族共享，不可各写各的）：
 *   · 行必须过 isValidRow；
 *   · turn 必须是整数；允许经 turnNorm 归一后再判整数；
 *   · upTo 可选时点锚号（含），null = 不设上限；
 *   · 输出按 (turn 升序, 原始下标升序) —— 同 turn 多条保留原始写入序
 *     （append-only 数组序即写入序）。
 *
 * @param rows      行日志数组（null/undefined → []）
 * @param opts.isValidRow 行守卫函数（null = 不过滤，调用方自己保证行合法）
 * @param opts.turnField  turn 字段名（默认 'turn'）
 * @param opts.turnNorm   可选：turn 归一化函数；null = 非整数直接跳过
 * @param opts.upTo 可选时点锚号（含）；null = 不设上限
 * @returns Array<{ r: object, i: number }>
 */
export function timeline(rows, { isValidRow = null, turnField = 'turn', turnNorm = null, upTo = null } = {}) {
    const out = [];
    const list = rows ?? [];
    for (let i = 0; i < list.length; i++) {
        const r = list[i];
        if (isValidRow !== null && !isValidRow(r)) continue;
        let t = r[turnField];
        if (turnNorm !== null) t = turnNorm(t);
        if (!Number.isInteger(t)) continue;
        if (upTo !== null && t > upTo) continue;
        // 存归一化后的 turn 用于排序；输出时去掉内部字段
        out.push({ r, i, _sortT: t });
    }
    // 主排序按归一化后的 turn 升序。|| a.i - b.i 是防御性保留：
    // ECMAScript 2019+ 规范要求 Array.prototype.sort 为稳定排序，同 turn 的相对顺序
    // 自动保持输入序（即 append-only 写入序）。这行显式写出来是让纪律可见，
    // 万一未来换成非稳定排序实现也不会默默丢掉同轮顺序。
    return out.sort((a, b) => a._sortT - b._sortT || a.i - b.i).map(({ r, i }) => ({ r, i }));
}

/**
 * 时点快照：从已排序的时间线里按 groupKey 取每个键的**最后一条**。
 *
 * timeline 输出已是时间升序，后遍历到的自动覆盖先遍历到的（"后声明胜"）。
 *
 * @param timelineRows timeline() 的返回值
 * @param getGroupKey  从一行（行对象 r）提取唯一 groupKey 的函数
 * @returns Map<groupKey, { r, i }>
 */
export function snapshot(timelineRows, getGroupKey) {
    const out = new Map();
    for (const row of timelineRows) {
        const key = getGroupKey(row.r);
        out.set(key, row);
    }
    return out;
}

/**
 * latestRows：timeline + snapshot 的便捷封装。
 * @returns Map<groupKey, {r, i}>
 */
export function latestRows(rows, opts = {}) {
    const { getGroupKey, ...tlOpts } = opts;
    const tl = timeline(rows, tlOpts);
    return snapshot(tl, getGroupKey);
}
