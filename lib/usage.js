// lib/usage.js — 召回使用口径 + 显式过时声明（v0.24.0）。
//
// 借鉴 dsh-prime-memory 的两条 sidecar 纪律（store/recall-usage / recall-feedback）：
//   · **进 topN 才算被使用**：attempts（该来源进入过召回榜的轮数）≠ used（人判
//     used 的轮数），使用率 = used/attempts——「召回了但没人用」是被遗忘的前兆，
//     与「没被召回到」是两个不同事实，混在一个计数里两边都看不见；
//   · **人显式声明过时**（prime 的 -1 分）：太初落成新 verdict `obsolete`，带
//     `target:{entity,key}` 指名到键——声明只写 feedback 账本（关于记忆的观察，
//     与记忆本体分离，prime 的 sidecar 纪律：观察值不写进被观察对象的快照），
//     撤除仍走 forget 通道（revoke 审计），本模块不删任何行。
//
// 太初数据面：全部从既有 feedback 账本行（makeFeedbackRow 产物）读——零新文件、
// 零新管道；`obsolete` verdict 是 feedback.js 扩出来的（老三 verdict 零感知）。

const VERDICTS = new Set(['used', 'ignored', 'wrong', 'obsolete']);

/**
 * 按来源的使用率口径（纯函数，确定性排序）。
 *
 * 口径：一轮反馈行 = 一次召回轮的评估（hits = 该轮进 topN 的候选）。
 *   attempts(source) = 该来源进过榜的轮数（一行里同来源多 hit 只计一轮）；
 *   used/ignored/wrong/obsolete(source) = 该来源在行内任一个 hit 被判此 verdict 的轮数；
 *   rate = 使用率百分比（整数；attempts=0 不出现——没进过榜的来源无条目，不伪造）。
 *
 * v0.27.0 接轮迹账本（第二参，可选）：activityRows 是宿主侧自动记的读事件
 * （auto-inject + 显式检索，lib/activity.js）。attempts 分母 = feedback 轮 ∪
 * activity 轮（同来源同轮去重），verdict 仍只认 feedback——「宿主看见它进过榜」
 * 与「有人判它被用了」是两份独立账，混着数两边都会失真。没有轮迹的调用方
 * （老调用、纯 feedback 测试）不传第二参，行为与 v0.28 完全一致。
 *
 * @param feedbackRows feedback 账本行（makeFeedbackRow 产物）
 * @param activityRows 轮迹账本行（makeActivityRow 产物），可选
 * @returns [{source, attempts, used, ignored, wrong, obsolete, rate}] 按 attempts 降序、
 *          同数按来源名升序（可重放）。
 */
export function usageStats(feedbackRows = [], activityRows = []) {
    const map = new Map();
    const ensure = (source) => {
        if (!map.has(source)) map.set(source, { source, attempts: 0, used: 0, ignored: 0, wrong: 0, obsolete: 0 });
        return map.get(source);
    };
    // 分母面（轮迹）：一行 = 一轮，同来源单轮只计一次；零命中行无 sources 不贡献
    for (const row of Array.isArray(activityRows) ? activityRows : []) {
        if (row === null || typeof row !== 'object' || Array.isArray(row)) continue;
        const seen = new Set();
        for (const s of Array.isArray(row.sources) ? row.sources : []) {
            const source = String(s ?? '').trim();
            if (source === '' || seen.has(source)) continue;
            seen.add(source);
            ensure(source).attempts += 1;
        }
    }
    // 分子面（反馈）：verdict 只来自 feedback；attempts 用「并集」口径——feedback
    // 轮里出现而轮迹没有的来源照旧计 attempts（反馈行本身就是一次进榜的证明）
    for (const row of Array.isArray(feedbackRows) ? feedbackRows : []) {
        const seen = new Set();
        for (const h of row?.hits ?? []) {
            if (h === null || typeof h !== 'object') continue;
            const source = String(h.source ?? '').trim();
            if (source === '' || seen.has(source)) continue;
            seen.add(source);
            const st = ensure(source);
            st.attempts += 1;
            if (VERDICTS.has(h.verdict)) st[h.verdict] += 1; // 与 makeFeedbackRow 同白名单
        }
    }
    return [...map.values()]
        .map((st) => ({ ...st, rate: st.attempts > 0 ? Math.round((st.used / st.attempts) * 100) : 0 }))
        .sort((a, b) => b.attempts - a.attempts || a.source.localeCompare(b.source));
}

/**
 * 人显式声明过时的键集合（obsolete verdict + target 指认到 entity·key）。
 * 只认结构完整的声明（entity/key 都非空字符串）——指认不到键的过时声明没有
 * 执行对象，如实丢弃（不猜）。
 *
 * @returns Map<`${entity}\u0000${key}`, {entity, key, count, lastTurn}>
 */
export function obsoleteTargets(feedbackRows = []) {
    const map = new Map();
    for (const row of Array.isArray(feedbackRows) ? feedbackRows : []) {
        for (const h of row?.hits ?? []) {
            if (h?.verdict !== 'obsolete') continue;
            const entity = String(h?.target?.entity ?? '').trim();
            const key = String(h?.target?.key ?? '').trim();
            if (entity === '' || key === '') continue;
            const k = `${entity}\u0000${key}`;
            const cur = map.get(k) ?? { entity, key, count: 0, lastTurn: null };
            cur.count += 1;
            if (Number.isInteger(row?.turn) && (cur.lastTurn === null || row.turn > cur.lastTurn)) cur.lastTurn = row.turn;
            map.set(k, cur);
        }
    }
    return map;
}
