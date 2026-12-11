// lib/pledges.js — 承诺账本（欠着什么账、什么时候还）。
//
// 记忆不只是「过去发生了什么」，还有「欠着什么」。「周五前给方案」「下轮补上
// 那个测试」——文本片段记忆存得下这句话，但不会**到期告警**；这里把它变成
// 可代码判定的状态机：open → fulfilled / broken，单向推进，不许倒退。
//
// 泛化决策：从 novel-forge 伏笔台账（foreshadow setup/payoff/plan）同构映射——
//   埋设 → make（谁承诺了什么）、回收 → settle（兑现/违约）、预计回收章 → dueTurn。
//
// 纯函数，零 io，零依赖。

/** 自动 id：已用最大编号+1（gap 安全），不会和手工删条目留下的 id 静默碰撞。 */
function nextId(list) {
    let max = 0;
    for (const p of list) {
        const m = /^P(\d+)$/.exec(String(p?.id ?? ''));
        if (m) max = Math.max(max, Number(m[1]));
    }
    return `P${max + 1}`;
}

/**
 * 登记承诺。
 * @param pledges 既有台账
 * @param p {subject, action, createdTurn, dueTurn?, note?}
 *          dueTurn 必须是正整数；不填 = 无期限承诺（永不进超期告警，但可显式 settle）。
 * @returns 新台账
 */
export function makePledge(pledges, { subject, action, createdTurn, dueTurn = null, note = '' } = {}) {
    if (typeof subject !== 'string' || subject.trim() === '') throw new Error('pledge.subject 不能为空');
    if (typeof action !== 'string' || action.trim() === '') throw new Error('pledge.action 不能为空');
    if (!Number.isInteger(createdTurn) || createdTurn < 1) throw new Error('createdTurn 必须是正整数');
    if (dueTurn !== null && (!Number.isInteger(dueTurn) || dueTurn < 1)) {
        throw new Error(`dueTurn 必须是正整数锚号（收到：${String(dueTurn)}）——不设期限请省略，不要传 0/负数`);
    }
    if (Number.isInteger(dueTurn) && dueTurn < createdTurn) {
        throw new Error(`dueTurn（${dueTurn}）早于 createdTurn（${createdTurn}）——到期锚不能早于承诺锚`);
    }
    const id = nextId(pledges);
    return [...pledges, { id, subject, action: action.trim(), createdTurn, dueTurn, settledTurn: null, status: 'open', note }];
}

/**
 * 结算承诺（单向状态机）。status 只认 'fulfilled' | 'broken'；已结算的不能再改——
 * 兑现/违约是事实，不是可以反复横跳的偏好。要纠正就新开一条并备注关联。
 *
 * @param settleTurn 结算锚号；传了 dueTurn 的承诺必须 >= settledTurn 逻辑自洽
 *                   （在第 3 轮宣布「第 5 轮到期的事已兑现」是记账错误，拒绝）。
 */
export function settlePledge(pledges, id, status, settleTurn, { note = '' } = {}) {
    if (status !== 'fulfilled' && status !== 'broken') {
        throw new Error(`status 只认 fulfilled / broken（收到：${String(status)}）`);
    }
    if (!Number.isInteger(settleTurn) || settleTurn < 1) throw new Error('settleTurn 必须是正整数');
    const idx = pledges.findIndex((p) => p.id === id);
    if (idx === -1) throw new Error(`承诺不存在：${id}`);
    const p = pledges[idx];
    if (p.status !== 'open') throw new Error(`承诺 ${id} 已在第${p.settledTurn}轮结算为 ${p.status}，不能再改——要纠正请新开一条并备注关联`);
    if (Number.isInteger(p.dueTurn) && settleTurn < p.createdTurn) {
        throw new Error(`settleTurn（${settleTurn}）早于 createdTurn（${p.createdTurn}）——结算锚不能早于承诺锚`);
    }
    const next = [...pledges];
    next[idx] = { ...p, status, settledTurn: settleTurn, note: note || p.note };
    return next;
}

/** 未结算的承诺。 */
export function openPledges(pledges) {
    return pledges.filter((p) => p.status === 'open');
}

/** 超期承诺：已过 dueTurn 仍未结算（到期告警的硬判据）。 */
export function overduePledges(pledges, currentTurn) {
    if (!Number.isInteger(currentTurn) || currentTurn < 1) return [];
    return openPledges(pledges)
        .filter((p) => Number.isInteger(p.dueTurn) && currentTurn > p.dueTurn)
        .sort((a, b) => a.dueTurn - b.dueTurn);
}

/** 简报段（注入上下文用）：先超期、再按到期锚排序——先还旧账再开新账。 */
export function pledgesDigest(pledges, { currentTurn = null, limit = 8 } = {}) {
    const rows = openPledges(pledges).sort((a, b) => {
        const da = Number.isInteger(a.dueTurn) ? a.dueTurn : Number.POSITIVE_INFINITY;
        const db = Number.isInteger(b.dueTurn) ? b.dueTurn : Number.POSITIVE_INFINITY;
        return (da - db) || (a.createdTurn - b.createdTurn);
    });
    return rows.slice(0, limit).map((p) => {
        const dueTxt = Number.isInteger(p.dueTurn) ? `，第${p.dueTurn}轮前` : '';
        const overdue = currentTurn !== null && Number.isInteger(p.dueTurn) && currentTurn > p.dueTurn ? '，⚠已超期' : '';
        return `${p.id}·未结算（第${p.createdTurn}轮立${dueTxt}${overdue}）: ${p.subject} 承诺「${p.action}」`;
    });
}
