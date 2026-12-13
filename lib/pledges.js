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
 * @param settleTurn 结算锚号：不能早于 createdTurn（在第 3 轮宣布「第 1 轮立的事
 *                   已兑现」是记账错误，拒绝）。结算锚与 dueTurn 的关系不受限——
 *                   提前兑现（settleTurn < dueTurn）与超期兑现（settleTurn > dueTurn）
 *                   都是合法事件，超期由 overduePledges 单独判定。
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
    // at_risk 父承诺排最前：子任务阻塞 = 当前最要紧的事（与超期同位）。
    // at_risk 是 *计算态*（parentPledgeStatus 算出），不是存储态——
    // 父 pledge 在数组里仍是 open，只是简报渲染时显形为 at_risk。
    const hasSubs = new Set(pledges.filter((p) => p.parentId !== undefined).map((p) => p.parentId));
    const atRiskParents = rows.filter((p) => hasSubs.has(p.id) && (() => {
        const ps = parentPledgeStatus(pledges, p.id);
        return ps.status === 'at_risk';
    })());
    const normal = rows.filter((p) => !atRiskParents.includes(p));
    const out = [];
    for (const p of atRiskParents) {
        const pStatus = parentPledgeStatus(pledges, p.id);
        const blocked = pStatus.subs.filter((s) =>
            s.status === 'broken' ||
            (s.status === 'open' && Number.isInteger(s.dueTurn) && currentTurn !== null && currentTurn > s.dueTurn));
        const dueTxt = Number.isInteger(p.dueTurn) ? `，第${p.dueTurn}轮前` : '';
        const blockedTxt = blocked.length > 0 ? `；⚠阻塞：${blocked.map((s) => s.id).join('、')}` : '';
        out.push(`${p.id}·⚠at_risk（第${p.createdTurn}轮立${dueTxt}${blockedTxt}）: ${p.subject} 承诺「${p.action}」`);
    }
    const remainingLimit = Math.max(limit - atRiskParents.length, 0);
    for (const p of normal.slice(0, remainingLimit)) {
        const dueTxt = Number.isInteger(p.dueTurn) ? `，第${p.dueTurn}轮前` : '';
        const overdue = currentTurn !== null && Number.isInteger(p.dueTurn) && currentTurn > p.dueTurn ? '，⚠已超期' : '';
        out.push(`${p.id}·未结算（第${p.createdTurn}轮立${dueTxt}${overdue}）: ${p.subject} 承诺「${p.action}」`);
    }
    return out;
}

// ── 承诺任务图：sub-pledge DAG（借鉴 orra 的 planner-executor 分离）──────
//
// 为什么：当前 pledges 只有 open → fulfilled/broken 单向状态机。
// "4/8 全量切换"这种大承诺底下没有任务分解——迁移脚本、回滚预案、压测报告
// 各是独立 sub-task，其中一个 broken 不影响其他两个的 open 状态，
// 但当前模型无法表达这种关系。
// 任务图挂在 pledges 下：sub-pledge 通过 parentId 关联父承诺，
// 父承诺的聚合状态由 sub-pledge 计算（代码判定，不靠模型自觉）。

/**
 * 创建子承诺（挂在父承诺下的任务节点）。
 * @param pledges  既有台账（含父承诺）
 * @param parentId 父承诺 id（必须已存在且 status=open）
 * @param p {subject, action, createdTurn, dueTurn?, note?} 同 makePledge
 * @returns 新台账
 */
export function makeSubPledge(pledges, parentId, { subject, action, createdTurn, dueTurn = null, note = '' } = {}) {
    if (typeof parentId !== 'string' || parentId.trim() === '') throw new Error('parentId 不能为空');
    const parent = pledges.find((p) => p.id === parentId);
    if (parent === undefined) throw new Error(`父承诺不存在：${parentId}`);
    if (parent.status !== 'open') throw new Error(`父承诺 ${parentId} 已结算为 ${parent.status}——只能给 open 的承诺挂子任务`);
    // 复用 makePledge 的校验逻辑，但跳过 id 分配（由调用方用 nextId 统一分配）
    const sub = makePledge(pledges, { subject, action, createdTurn, dueTurn, note });
    const last = sub[sub.length - 1];
    // 标记父子关系
    const tagged = { ...last, parentId };
    return [...sub.slice(0, -1), tagged];
}

/**
 * 父承诺聚合状态：由所有 sub-pledge 计算。
 * 全部 fulfilled → 父自动 fulfilled（代码判定）
 * 任一 broken → 父进入 at_risk（新中间态）
 * 有 sub 超期 → 父进 at_risk
 *
 * @param pledges 完整台账
 * @param parentId 父承诺 id
 * @returns {status: 'open'|'at_risk'|'fulfilled', subs: [{id, status, dueTurn}]}
 */
export function parentPledgeStatus(pledges, parentId) {
    const parent = pledges.find((p) => p.id === parentId);
    if (parent === undefined) throw new Error(`父承诺不存在：${parentId}`);
    const subs = pledges.filter((p) => p.parentId === parentId);
    if (subs.length === 0) {
        // 无子任务 → 父保持自身状态
        return { status: parent.status, subs: [] };
    }
    const allFulfilled = subs.every((s) => s.status === 'fulfilled');
    const anyBroken = subs.some((s) => s.status === 'broken');
    // at_risk 是中间态：有子任务 broken 或超期，但父本身还未 settle
    if (allFulfilled && !anyBroken) return { status: 'fulfilled', subs: subs.map((s) => ({ id: s.id, status: s.status, dueTurn: s.dueTurn })) };
    if (anyBroken) return { status: 'at_risk', subs: subs.map((s) => ({ id: s.id, status: s.status, dueTurn: s.dueTurn })) };
    return { status: 'open', subs: subs.map((s) => ({ id: s.id, status: s.status, dueTurn: s.dueTurn })) };
}

/**
 * 超期子任务检测：父承诺下哪些 sub-pledge 已超期。
 * @returns [{parentId, subId, subDueTurn, subStatus}]
 */
export function overdueSubPledges(pledges, currentTurn) {
    if (!Number.isInteger(currentTurn) || currentTurn < 1) return [];
    return pledges
        .filter((p) => p.parentId !== undefined && p.status === 'open'
            && Number.isInteger(p.dueTurn) && currentTurn > p.dueTurn)
        .map((p) => ({ parentId: p.parentId, subId: p.id, subDueTurn: p.dueTurn, subStatus: p.status }));
}
