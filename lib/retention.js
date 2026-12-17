// lib/retention.js — 冷热分层（留存策略：默认只注入活跃记忆，陈旧自动降冷，**不物理删**）。
//
// 为什么：市场方案（TencentDB 的 l0l1RetentionDays / Cognee 的 session 暂存）管的是
// 「原文保几天再清」。太初的红线是**遗忘不删账**（append-only 账本只有 forget 一条
// 删除通道、由人发起），所以这里的「留存」不是删，是**降冷**：陈旧块默认不进自动
// 召回榜（冷 ≠ 丢——库里还在，显式全量检索仍可查，as-of 重放不受影响）。
//
// 口径与 decay.js 同源：按「块 anchor 距最新 anchor 的相对距离」判冷。
//   · anchor 是索引侧序号（跨 source 不可直接比，故用相对距离，时点判定仍归 upto）；
//   · 距最新 > retentionTurns 的块判冷；retentionTurns=0（默认）= 全热（行为与旧版一致）。
//
// 纪律：
//   ① 纯读侧标记：markCold 只给命中加 cold 布尔，不改数据、不删块、不碰账本；
//   ② 默认关闭：retentionTurns=0 时一切行为与 0.16.0 完全一致；
//   ③ 冷 ≠ 删：物理删除只有 forget 通道（人发起、留审计），冷块永远可 includeCold 找回。

/** 一个块是否冷（相对语料最新 anchor 的距离超过保留窗口）。 */
export function isCold(anchor, latestAnchor, { retentionTurns } = {}) {
    if (!Number.isInteger(anchor) || !Number.isInteger(latestAnchor)) return false;
    if (anchor < 0) return false; // anchor=-1 = 账本实体路命中（v0.23.0），无索引锚，冷热不适用
    if (!Number.isFinite(retentionTurns) || retentionTurns <= 0) return false; // 0 = 全热（默认）
    return (latestAnchor - anchor) > retentionTurns;
}

/** 给命中打冷标记（纯读侧；默认全热）。 */
export function markCold(hits, latestAnchor, { retentionTurns = 0 } = {}) {
    if (!Array.isArray(hits)) throw new Error('hits 必须是数组');
    const cold = Number.isFinite(retentionTurns) && retentionTurns > 0 && Number.isInteger(latestAnchor);
    return (hits ?? []).map((h) => ({ ...h, cold: cold ? isCold(h?.anchor, latestAnchor, { retentionTurns }) : false }));
}

/** 只留热块（自动召回默认注入面用它——陈旧记忆不进默认榜，冷 ≠ 丢）。 */
export function hotOnly(hits) {
    return (Array.isArray(hits) ? hits : []).filter((h) => h && !h.cold);
}

/** 冷块计数（注入段标注「另有 N 条冷记忆未注入，taichu_recall 全量可查」用）。 */
export function coldCount(hits) {
    return (Array.isArray(hits) ? hits : []).filter((h) => h && h.cold).length;
}

/** 显式找回冷块（includeCold 语义：全量榜含冷，冷块排热块之后——不删只是垫底）。 */
export function includeCold(hits) {
    const list = Array.isArray(hits) ? hits : [];
    return [...list.filter((h) => h && !h.cold), ...list.filter((h) => h && h.cold)];
}

// ── 版本口径（v0.18.0，借鉴 agentmemory 的 superseded recall hygiene）──────
//
// 时间冷管「多久没用」；版本冷管「是否已被同键新值顶掉」——同一个键改值 10 次后，
// 旧值按时间未必冷，按版本**必然**不该进默认召回（它已不是当前世界状态）。
// 口径纯读侧：行标记 superseded 布尔，不改数据；与 markCold 可叠加（取并集）。
// 缺 rowId 的历史行不参与版本判定（误标比漏标危险——漏标最多多召几条，
// 误标会把还在用的行判成废）。

/**
 * 给事实行打被顶标记（组内时间线非最新 = 被顶）。
 *
 * @param facts 已撤销过滤后的事实行
 * @param upTo  时点（缺省 = 全量）
 * @returns Array（同输入顺序，行加 superseded 布尔；无 rowId 的行 superseded=false）
 */
export function markSuperseded(facts, upTo = null) {
    if (!Array.isArray(facts)) throw new Error('facts 必须是数组');
    const rows = facts;
    // 组键 = entity\u0000key；时间线 = (turn, 下标) 升序（与 ledger-core 同口径）
    const groups = new Map();
    rows.forEach((f, i) => {
        if (f === null || typeof f !== 'object') return;
        if (Number.isInteger(upTo) && Number.isInteger(f.turn) && f.turn > upTo) return;
        const k = `${String(f.entity ?? '')}\u0000${String(f.key ?? '')}`;
        const g = groups.get(k) ?? { rows: [] };
        g.rows.push({ f, i });
        groups.set(k, g);
    });
    const supersededIds = new Set();
    for (const g of groups.values()) {
        const sorted = g.rows
            .filter(({ f }) => typeof f.rowId === 'string' && f.rowId !== '')
            .sort((a, b) => (Number(a.f.turn ?? 0) - Number(b.f.turn ?? 0)) || (a.i - b.i));
        for (let j = 0; j < sorted.length - 1; j += 1) supersededIds.add(sorted[j].f.rowId);
    }
    return rows.map((f) => ({ ...f, superseded: supersededIds.has(f?.rowId) }));
}

/** 只留当前值（被顶行不进默认注入面——召回卫生：旧版本退出默认榜，全史留在账本）。 */
export function currentOnly(facts) {
    return (Array.isArray(facts) ? facts : []).filter((f) => f && !f.superseded);
}

/** 被顶行计数（注入段标注「N 条旧版本已顶掉未注入」用，不静默）。 */
export function supersededCount(facts) {
    return (Array.isArray(facts) ? facts : []).filter((f) => f && f.superseded).length;
}
