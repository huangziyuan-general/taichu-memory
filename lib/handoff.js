// lib/handoff.js — 工作流交接协议（v0.19.0，借鉴 ai-memory 的 claim-once handoff）。
//
// 为什么：太初的 pledge 认领（v0.18.0）是**任务级**（这条活谁干）；但整个 session
// 结束时「走到哪了、什么失败了、还开着什么」没有任何类型化的移交通道——换 agent
// 接棒只能靠聊天记录重读。ai-memory 的 handoff 是协议不是文档：每条交接有 owner、
// 可被下一棒**恰好领取一次**（claim-once），接棒方看到的是「上一棒停在哪、哪些路走不通」。
//
// 太初的口径（与画布/站页同一派生纪律）：
//   ① **交接快照 = 账本确定性计算态**：open 承诺 / 超期 / at_risk / pending 候选数——
//      全是既有的代码判定，不新造任何「记忆」；交接行本身只是「这些计算态在 T 时刻的
//      快照 + 移交声明」，append-only 可撤销；
//   ② **claim-once 单向**：status open → claimed 单向状态机（与 pledge 同一纪律），
//      已 claim 的交接不能再被第二棒抢——两棒争抢同一份交接 = 谁接了谁没接说不清；
//   ③ 纯函数零 io：行构造/状态机归本模块，落盘与锁归调用方（store.js 纪律）。

/** 交接状态（单向：open → claimed → 终态；无回退，无第二棒再 claim）。 */
export const HANDOFF_STATUSES = ['open', 'claimed'];

function nextId(list) {
    let max = 0;
    for (const h of list ?? []) {
        const m = /^H(\d+)$/.exec(String(h?.id ?? ''));
        if (m) max = Math.max(max, Number(m[1]));
    }
    return `H${max + 1}`;
}

/**
 * 生成一条工作流交接（新账本行，append-only）。
 *
 * @param handoffs 既有交接行
 * @param h {from, subject, summary?, openPledges?: [...], overdue?: [...], atRisk?: [...],
 *          pendingCandidates?: number, turn, now}
 *   from     交接发起方（agent 名 / 会话 id，必填——无主交接无审计可言）
 *   subject  一句话写清交接的是什么工作（必填）
 *   openPledges / overdue / atRisk 是调用方用 openPledges / overduePledges /
 *            parentPledgeStatus 算出的**计算态**（传摘要行即可，不塞原始账本行）
 * @returns {handoffs, added}
 */
export function makeHandoff(handoffs, h = {}, { turn, now } = {}) {
    if (!Array.isArray(handoffs)) throw new Error('handoffs 必须是数组');
    if (typeof h.from !== 'string' || h.from.trim() === '') throw new Error('handoff.from 必填（交接发起方，无主交接无审计可言）');
    if (typeof h.subject !== 'string' || h.subject.trim() === '') throw new Error('handoff.subject 必填（一句话说清交接的是什么）');
    if (!Number.isInteger(turn) || turn < 1) throw new Error('turn 必须是正整数');
    if (typeof now !== 'string' || now === '') throw new Error('now 必填（ISO 时间戳）');
    const summary = typeof h.summary === 'string' ? h.summary : '';
    const id = nextId(handoffs);
    const row = {
        id,
        from: h.from.trim(),
        subject: h.subject.trim(),
        summary,
        // 快照段：全可空（一条空交接 = 只交接「这件事在推进」，不强塞计算态）
        openPledges: Array.isArray(h.openPledges) ? h.openPledges : [],
        overdue: Array.isArray(h.overdue) ? h.overdue : [],
        atRisk: Array.isArray(h.atRisk) ? h.atRisk : [],
        ...(Number.isInteger(h.pendingCandidates) ? { pendingCandidates: h.pendingCandidates } : {}),
        status: 'open',
        turn,
        ts: now,
    };
    return { handoffs: [...handoffs, row], added: [row] };
}

/**
 * 领取一条交接（claim-once，单向）。
 * 已 claimed 的交接拒收——第二棒不能抢第一棒的交接（谁接了必须说得清）。
 *
 * @param handoffs 完整账本
 * @param id       交接 id（H1…）
 * @param p {by, turn, now}
 *   by   领取方标识（agent 名 / 会话 id，必填）
 * @returns {handoffs, row}
 *   已领取 / 不存在 直接抛（状态机单向，错误要显形不静默）。
 */
export function claimHandoff(handoffs, id, { by, turn, now } = {}) {
    if (!Array.isArray(handoffs)) throw new Error('handoffs 必须是数组');
    if (typeof by !== 'string' || by.trim() === '') throw new Error('by 必填（领取方标识）');
    if (!Number.isInteger(turn) || turn < 1) throw new Error('turn 必须是正整数');
    if (typeof now !== 'string' || now === '') throw new Error('now 必填（ISO 时间戳）');
    const idx = handoffs.findIndex((h) => h?.id === id);
    if (idx === -1) throw new Error(`交接不存在：${id}`);
    const h = handoffs[idx];
    if (h.status !== 'open') {
        throw new Error(`交接 ${id} 已被「${h.claimedBy}」在第${h.claimedTurn}轮领取（claim-once）——第二棒不能抢第一棒的交接`);
    }
    const next = [...handoffs];
    next[idx] = { ...h, status: 'claimed', claimedBy: by.trim(), claimedTurn: turn, claimedAt: now };
    return { handoffs: next, row: next[idx] };
}

/** 未领取的交接（下一棒开工前先看这榜——与 readyPledges 同位）。 */
export function pendingHandoffs(handoffs) {
    return (Array.isArray(handoffs) ? handoffs : []).filter((h) => h && h.status === 'open');
}

/** 交接 → 简报段（纯文本行，注入时标注「交接是快照视图非事实」，与站页同一口径）。 */
export function handoffDigest(handoff, { limit = 8 } = {}) {
    const head = `交接「${handoff.id}」：${handoff.from} → 下一棒（第${handoff.turn}轮快照，视图非事实；领取 action=handoff_claim）`;
    const lines = [head];
    if (handoff.summary !== '') lines.push(`  ${handoff.summary}`);
    for (const o of (handoff.overdue ?? []).slice(0, limit)) {
        lines.push(`  超期 ${o.id ?? o}（第${o.dueTurn ?? '?'}轮到期）`);
    }
    for (const r of (handoff.atRisk ?? []).slice(0, limit)) {
        lines.push(`  at_risk ${r.id ?? r}（子任务阻塞）`);
    }
    const open = (handoff.openPledges ?? []).slice(0, limit);
    for (const o of open) lines.push(`  未决 ${o.id ?? o}·${o.action ?? o.subject ?? ''}`);
    if (Number.isInteger(handoff.pendingCandidates)) lines.push(`  候选池待确认 ${handoff.pendingCandidates} 条（accept 才落账）`);
    return lines;
}
