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
    if (settleTurn < p.createdTurn) {
        throw new Error(`settleTurn（${settleTurn}）早于 createdTurn（${p.createdTurn}）——结算锚不能早于承诺锚`);
    }
    const next = [...pledges];
    // 结算清租约：fulfilled/broken 后认领字段全部失效（工作已结束，租约无意义）
    const { claimedBy, claimedTurn, leaseUntil, claimedSession, ...settledBase } = p;
    next[idx] = { ...settledBase, status, settledTurn: settleTurn, note: note || p.note };
    return next;
}

/** 未结算的承诺。 */
export function openPledges(pledges) {
    return pledges.filter((p) => p.status === 'open');
}

/**
 * 子任务全部兑现的父承诺：在计算层已经还清，不该再被当成「未结算/超期」顶出来。
 * 这是 parentPledgeStatus 的读侧接入口——聚合状态不落盘，但读数必须一致。
 * 导出：web 面板 / 客户端的账本视图与简报共用同一口径，否则「未结算」在
 * 欠账段和账本页会各答各的（一个滤了子全兑现的父，一个没滤）。
 * @param pledges 全部承诺行（含子任务）
 * @param p 单条父承诺
 * @returns {boolean} 有子任务且子任务全部 fulfilled → 计算层已还清
 */
export function isSettledBySubs(pledges, p) {
    if (p.parentId !== undefined) return false; // 子任务自身不参与父结算判定
    const subs = pledges.filter((s) => s.parentId === p.id);
    return subs.length > 0 && subs.every((s) => s.status === 'fulfilled');
}

/** 过滤掉「子任务全兑现」的未决父承诺——读侧统一口径。 */
export function unsettledOpenPledges(pledges) {
    return openPledges(pledges).filter((p) => !isSettledBySubs(pledges, p));
}

/** 超期承诺：已过 dueTurn 仍未结算（到期告警的硬判据）。 */
export function overduePledges(pledges, currentTurn) {
    if (!Number.isInteger(currentTurn) || currentTurn < 1) return [];
    return unsettledOpenPledges(pledges)
        .filter((p) => Number.isInteger(p.dueTurn) && currentTurn > p.dueTurn)
        .sort((a, b) => a.dueTurn - b.dueTurn);
}

/** 简报段（注入上下文用）：先超期、再按到期锚排序——先还旧账再开新账。 */
export function pledgesDigest(pledges, { currentTurn = null, limit = 8 } = {}) {
    // 子任务全部兑现的父承诺已在计算层还清 → 不再出现在「未结算」里
    // （不然父承诺会永远挂在欠账段，直到人去 settle 一次，与 at_risk 的显形口径不一致）。
    const rows = unsettledOpenPledges(pledges)
        .sort((a, b) => {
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

// ── 认领原语（借鉴 beads 的 bd ready / bd claim 协作面）────────────────────
//
// 为什么：太初的 pledges DAG 之前只服务**单会话**（文件锁串行化读写）。
// 多 agent / 多会话协作时缺一个「这活已经被 A 领了」的表达——两个会话同时
// 开工同一任务，账本里看不出冲突。认领语义补齐这块：
//
//   · 认领是**账本行字段**（claimedBy / claimedTurn / leaseUntil），不是新账本——
//     与「画布/聚合状态是计算态不落盘」不同，认领有竞争者必须看到对方，必须落盘；
//   · **租约**（leaseTurns）：认领不是终身制，租约到期自动失效，下一个 agent
//     可直接接管（beads 的「claim 超时接管」同口径，时间锚由调用方注入，纯函数判）；
//   · ready = 无 open 阻塞器 + 无活跃租约 + 父链未 broken——可认领工作查询面。
//
// 纪律不变：认领是**工作分配**不是事实写入，不碰证据闸；settle 时清租约。

/** 一条承诺的租约是否仍活跃（纯判定：租约到期即失效，谁都能再领）。 */
export function claimActive(p, asOf) {
    if (p?.claimedBy === undefined || p?.claimedBy === null || p?.claimedBy === '') return false;
    if (p.status !== 'open') return false;
    if (Number.isInteger(p.leaseUntil) && Number.isInteger(asOf) && asOf > p.leaseUntil) return false;
    return true;
}

/**
 * 原子认领一条承诺（单会话内读-改-写由调用方同一把锁串起，跨会话由文件锁保证）。
 *
 * @param pledges  完整台账
 * @param id       承诺 id
 * @param p {by, session?, leaseTurns?, turn, now}
 *   by        认领者标识（agent 名 / 会话 id，必填——匿名认领无审计可言）
 *   leaseTurns 租约长度（轮数，缺省 = 无租约，领了就一直占着）
 * @returns {pledges, row, reason?}
 *   拒收情形（不改账本，reason 显形）：不存在 / 已结算 / 他人租约未到期 / 父链 broken。
 */
export function claimPledge(pledges, id, { by, session = '', leaseTurns = null, turn, now } = {}) {
    if (!Array.isArray(pledges)) throw new Error('pledges 必须是数组');
    if (typeof by !== 'string' || by.trim() === '') throw new Error('by 必填（认领者标识，匿名认领无审计可言）');
    if (!Number.isInteger(turn) || turn < 1) throw new Error('turn 必须是正整数');
    if (typeof now !== 'string' || now === '') throw new Error('now 必填（ISO 时间戳）');
    if (leaseTurns !== null && (!Number.isInteger(leaseTurns) || leaseTurns < 1)) {
        throw new Error('leaseTurns 缺省为 null（无租约）或 ≥1 的整数');
    }
    const idx = pledges.findIndex((p) => p.id === id);
    if (idx === -1) throw new Error(`承诺不存在：${id}`);
    const p = pledges[idx];
    if (p.status !== 'open') return { pledges, row: p, reason: `承诺 ${id} 已结算为 ${p.status}——没有可认领的工作` };
    // 父链：父承诺 broken 则子任务不是可认领工作（先处置 broken 父）
    if (p.parentId !== undefined) {
        const parent = pledges.find((q) => q.id === p.parentId);
        if (parent?.status === 'broken') return { pledges, row: p, reason: `父承诺 ${p.parentId} 已 broken——先处置父任务，子任务暂不可认领` };
    }
    // 他人活跃租约 = 拒收（本人的租约可续约）；同认领者的子任务不互斥
    // （一个 agent 领整张任务图是合法的，所以只拦**本行**的他人租约）
    if (claimActive(p, turn) && p.claimedBy !== by && p.claimedBy !== session) {
        const until = Number.isInteger(p.leaseUntil) ? `（租约至第${p.leaseUntil}轮）` : '（无租约）';
        return { pledges, row: p, reason: `承诺 ${id} 已被「${p.claimedBy}」认领${until}——租约未到期不可抢，等失效或请对方释放` };
    }
    const next = [...pledges];
    const claimed = {
        ...p,
        claimedBy: by,
        claimedTurn: turn,
        leaseUntil: leaseTurns !== null ? turn + leaseTurns : null,
        ...(session !== '' ? { claimedSession: session } : {}),
    };
    // 续约场景：覆盖旧租约字段（同一行更新，不追加——认领是工作分配态不是事件史）
    next[idx] = claimed;
    return { pledges: next, row: claimed };
}

/** 释放认领（主动放手；结算通道由 settlePledge 负责清租约，这里只服务「领了不干」）。 */
export function releasePledge(pledges, id, { by, turn, now } = {}) {
    if (!Array.isArray(pledges)) throw new Error('pledges 必须是数组');
    if (typeof by !== 'string' || by.trim() === '') throw new Error('by 必填');
    if (!Number.isInteger(turn) || turn < 1) throw new Error('turn 必须是正整数');
    if (typeof now !== 'string' || now === '') throw new Error('now 必填（ISO 时间戳）');
    const idx = pledges.findIndex((p) => p.id === id);
    if (idx === -1) throw new Error(`承诺不存在：${id}`);
    const p = pledges[idx];
    if (p.claimedBy === undefined) return { pledges, row: p, reason: `承诺 ${id} 没有活跃认领` };
    if (p.claimedBy !== by) {
        // 租约失效后他人走 claim 接管（claimPledge 允许过期租约被抢），不是 release——
        // 文案与实现一致（v0.27.0 对齐）：release 只认认领者本人。
        return { pledges, row: p, reason: `承诺 ${id} 由「${p.claimedBy}」认领——只有认领者本人可释放；租约已失效的可直接 claim 接管` };
    }
    const next = [...pledges];
    const { claimedBy, claimedTurn, leaseUntil, claimedSession, ...rest } = p;
    next[idx] = rest;
    return { pledges: next, row: rest };
}

/**
 * 可认领工作查询面（对标 beads 的 bd ready：无 open 阻塞器的任务）。
 * 口径：status=open + 无活跃租约 + 父链（若有）open 或 fulfilled。
 * 超期任务**不挡**（到期未还仍是要干的活，overdue 显形供排序），与 bd 的
 * dated-deferral 同精神——超期是告警不是锁。
 *
 * @returns [{id, subject, action, dueTurn, overdue, claimedBy}]
 *   排序：超期在前（先还旧账）、再到期最近、租约持有者显形。
 */
export function readyPledges(pledges, asOf = null) {
    if (!Array.isArray(pledges)) throw new Error('pledges 必须是数组');
    const open = openPledges(pledges);
    const byId = new Map(pledges.map((p) => [p.id, p]));
    const out = [];
    for (const p of open) {
        if (claimActive(p, asOf)) continue; // 有人正占着 = 不是可认领工作
        if (p.parentId !== undefined) {
            const parent = byId.get(p.parentId);
            if (parent === undefined || (parent.status !== 'open' && parent.status !== 'fulfilled')) continue;
        }
        out.push({
            id: p.id,
            subject: p.subject,
            action: p.action,
            dueTurn: p.dueTurn,
            overdue: Number.isInteger(p.dueTurn) && Number.isInteger(asOf) && asOf > p.dueTurn,
        });
    }
    out.sort((a, b) => (Number(b.overdue ? 1 : 0) - Number(a.overdue ? 1 : 0))
        || ((Number.isInteger(a.dueTurn) ? a.dueTurn : Number.POSITIVE_INFINITY) - (Number.isInteger(b.dueTurn) ? b.dueTurn : Number.POSITIVE_INFINITY))
        || (a.id < b.id ? -1 : 1));
    return out;
}
