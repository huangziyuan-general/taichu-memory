// lib/decay.js — 遗忘曲线（纯函数，零 io，零依赖）。
//
// 为什么需要：append-only 账本不删东西，时间一长「全部事实等权」——三个月前的一次性
// 设定和昨天的部署口径坐在同一排。这不是记忆，是档案堆。遗忘曲线在这里**只做注意力**：
// 按「多久没变 + 多重要」算出权重，影响排序与简报取舍，**永不删账、永不改账**。
// 要真的删，走 forget（用户裁决 + 审计），那是另一条通道。
//
// 口径：
//   · recency = 2^(-Δt / 半衰期)，越过半衰期权重减半；Δt <= 0 视为刚发生；
//   · attention = 0.5 × 重要度 + 0.5 × 新近度（重要的事可以「老而不忘」）；
//   · 休眠 = 新近度低于阈值且重要度不高——只是排到后面，简报把它计数显形。
//
// 「时间」由调用方传入（账本轮号），本模块不读系统时钟——与账本家族同一纪律。

/** 默认半衰期（账本轮）。100 轮≈几个会话的量级；配置可覆盖，0 = 关闭衰减。 */
export const DEFAULT_HALF_LIFE_TURNS = 100;

/** 休眠阈值：新近度低于它就认为「久未变更」。 */
export const DORMANT_RECENCY = 0.15;

/** 休眠的重要度上限：重要度高的事实即使很久没变，也不该被当成休眠（老而不忘）。 */
export const DORMANT_IMPORTANCE_CEIL = 60;

/**
 * 新近度权重：0..1。
 * @param turn        条目发生/最后变更的轮号
 * @param currentTurn 当前轮号；null/缺省 = 不衰减（返回 1，调用方按全量处理）
 * @param opts.halfLifeTurns 半衰期（<=0 = 关闭）
 */
export function recencyWeight(turn, currentTurn, { halfLifeTurns = DEFAULT_HALF_LIFE_TURNS } = {}) {
    const halfLife = Number(halfLifeTurns);
    if (!Number.isFinite(halfLife) || halfLife <= 0) return 1;
    if (!Number.isInteger(currentTurn) || !Number.isInteger(turn)) return 1;
    const age = currentTurn - turn;
    if (age <= 0) return 1;
    return 0.5 ** (age / halfLife);
}

/** 重要度归一（0..1）；缺省 50，与 facts.DEFAULT_IMPORTANCE 同口径。 */
function importanceOf(row) {
    const n = Number(row?.importance);
    return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) / 100 : 0.5;
}

/**
 * 注意力分数：0..1（0.5 重要度 + 0.5 新近度）。
 * @param row 任意带 turn/importance 的行（事实、认知、推论都可以用）
 */
export function attentionScore(row, currentTurn, { halfLifeTurns = DEFAULT_HALF_LIFE_TURNS } = {}) {
    return 0.5 * importanceOf(row) + 0.5 * recencyWeight(row?.turn, currentTurn, { halfLifeTurns });
}

/** 是否休眠：久未变更 且 重要度不高。只用于计数与提示，不用于删除/隐藏。 */
export function isDormant(row, currentTurn, {
    halfLifeTurns = DEFAULT_HALF_LIFE_TURNS,
    dormantRecency = DORMANT_RECENCY,
    importanceCeil = DORMANT_IMPORTANCE_CEIL,
} = {}) {
    if (!Number.isInteger(currentTurn)) return false;
    const recency = recencyWeight(row?.turn, currentTurn, { halfLifeTurns });
    const importance = Number(row?.importance ?? 50);
    return recency < dormantRecency && importance <= importanceCeil;
}

// ── 访问加权（v0.19.0，借鉴 ai-memory 的 access reinforcement）────────────────
//
// ai-memory 的方向性很讲究：「你打开过/检索到的记忆衰减得更慢」——访问信号
// 只能让记忆**活得更长**（安全方向：只提权不降权，误计一次访问的后果是少衰
// 减一点，绝不是加速遗忘），所以它可以默认常开。太初同一安全侧：
//   · 访问次数来自 feedback 账本里该来源的 verdict='used' 命中（真实使用信号，
//     不是「被注入过」——注入不等于用了）；
//   · boost 只乘不加：attention ×= (1 + log2(1+n)/4)——n=1 倍 1.25、n=3 倍 1.5、
//     n=15 倍 2.0（对数封顶：常用记忆提权有上限，不挤垮时间衰减的主序）；
//   · 缺 feedback 账本 = 全 boost 1，行为与 0.18.x 完全一致（零变化红线）。

/** 访问加权因子：1 + log2(1+n)/4（n=0 → 1.0；只增不减，对数封顶 2.0 量级）。 */
export function accessFactor(usedCount = 0) {
    const n = Number.isInteger(usedCount) && usedCount > 0 ? usedCount : 0;
    return 1 + Math.log2(1 + n) / 4;
}

/**
 * 来源的 used 命中数（feedback 账本 → 访问次数）。
 * 口径与 feedback.js 同源：只数 verdict='used'（真用了），ignored/wrong 不算访问。
 *
 * @param feedbackRows feedback 账本行（makeFeedbackRow 产物）
 * @param source 来源键（与 feedback.hits[].source 同口径）
 * @returns 非负整数
 */
export function usedAccess(feedbackRows = [], source) {
    if (typeof source !== 'string' || source === '') return 0;
    let n = 0;
    for (const row of Array.isArray(feedbackRows) ? feedbackRows : []) {
        for (const h of Array.isArray(row?.hits) ? row.hits : []) {
            if (h?.source === source && h?.verdict === 'used') n += 1;
        }
    }
    return n;
}

/**
 * 注意力分数（带访问加权，v0.19.0）：
 *   (0.5 重要度 + 0.5 新近度) × accessFactor(used) × originFactor
 * 缺 accessUsed = 原 attentionScore 行为（零变化）；只提权不降权。
 * origin=auto（未经用户确认的自动入账）天然比 user 确认过的权重低一档：
 * 这是读侧降权的唯一落点——排序靠后，但账本行不删不改（撤销走 forget 通道）。
 */
export function attentionScoreWithAccess(row, currentTurn, { halfLifeTurns = DEFAULT_HALF_LIFE_TURNS, accessUsed = 0 } = {}) {
    const base = attentionScore(row, currentTurn, { halfLifeTurns });
    const originFactor = row?.origin === 'auto' ? 0.9 : 1.0;
    return base * accessFactor(accessUsed) * originFactor;
}

// ── ACT-R 统一激活值（v0.21.0，借鉴 MemoryBear 遗忘引擎 actr_calculator）────────
//
// 太初现有的衰减（recencyWeight + accessFactor）是两件独立的事：新近度只看「最后一次
// 变更」，访问增强只数「用过几次」。MemoryBear 用 ACT-R 认知架构把**最近度 + 完整访问史
// + 重要度**熔进一个激活值，且有 offset 保底项——「老而不忘」有数学落点，不是调参玄学。
//
// 公式（MemoryBear 统一式，轮号制不读时钟）：
//   R = offset + (1-offset)·exp( -λ·t / Σ_k ( I·t_k^(-d) ) )
//   t     = 距最近一次访问的轮距（currentTurn - lastAccess）
//   t_k   = 第 k 次访问到现在的轮距（访问史里每条）
//   I     = 重要度（0..1）——越重要 Σ 越大、指数越不负、激活越高
//   d     = 衰减常数（缺省 0.5，ACT-R 人类记忆典型值）
//   λ     = 遗忘率（缺省 0.3）
//   offset= 保底（缺省 0.1）：再久没碰也不降到 0
//
// 纪律：纯函数零 io；**opt-in 缺省关闭**——调用方不传 = 行为与 0.20.x 完全一致；
// 访问史由调用方从 feedback 账本取（见 accessHistoryTurns），本模块不读账本。

/** ACT-R 缺省参数（可配，0 值即关闭对应效应）。 */
export const ACR_DEFAULTS = { offset: 0.1, decayConstant: 0.5, lambda: 0.3 };

/**
 * 来源的真实访问史（feedback 账本 → 轮号列表）。
 * 口径与 usedAccess 同源：只收 verdict='used'（真用了），ignored/wrong 不算访问；
 * 返回的是**各次 used 命中的 turn 列表**（升序），供 ACT-R 算 t_k。
 * @param feedbackRows feedback 账本行（makeFeedbackRow 产物，带 turn）
 * @param source 来源键
 * @returns number[]（可能为空 = 无真实访问史）
 */
export function accessHistoryTurns(feedbackRows = [], source) {
    if (typeof source !== 'string' || source === '') return [];
    const out = [];
    for (const row of Array.isArray(feedbackRows) ? feedbackRows : []) {
        if (!Number.isInteger(row?.turn)) continue; // 无 turn 的行进不了激活计算
        for (const h of Array.isArray(row.hits) ? row.hits : []) {
            if (h?.source === source && h?.verdict === 'used') { out.push(row.turn); break; } // 同轮多 hit 只记一次
        }
    }
    return out.sort((a, b) => a - b);
}

/**
 * ACT-R 统一记忆激活值（0..1）。
 * @param row 任意带 turn/importance 的行（事实/认知/推论）
 * @param accessHistoryTurns 该行的真实访问史（轮号列表；空 = 只有行自身那一次）
 * @param currentTurn 当前轮号（null/缺省 = 不衰减，返回 1）
 * @param p { offset?, decayConstant?, lambda?, pinned? }
 *   pinned = true → 恒 1（永久标记不吃衰减，v0.21.0）；缺省 false。
 * @returns 0..1 的激活值；pinned 或缺 currentTurn = 1（不衰减）
 */
export function actrActivation(row, accessHistoryTurns = [], currentTurn, {
    offset = ACR_DEFAULTS.offset,
    decayConstant = ACR_DEFAULTS.decayConstant,
    lambda = ACR_DEFAULTS.lambda,
    pinned = false,
} = {}) {
    if (pinned === true) return 1; // 永久标记：衰减地板 = 1，完全不衰减
    if (!Number.isInteger(currentTurn)) return 1; // 无时间锚 = 不衰减（与 recencyWeight 同口径）
    const imp = importanceOf(row);
    // 收集全部访问轮号（行自身创建/最后变更 也算一次）
    const turns = [];
    if (Number.isInteger(row?.turn)) turns.push(row.turn);
    for (const t of Array.isArray(accessHistoryTurns) ? accessHistoryTurns : []) {
        if (Number.isInteger(t)) turns.push(t);
    }
    if (turns.length === 0) return 1; // 连行自身 turn 都没有 = 无从起算，不衰减
    const lastAccess = Math.max(...turns);
    const t = Math.max(0, currentTurn - lastAccess); // 最近度
    // 基础级求和 Σ I·t_k^(-d)（每条访问相对当前轮的轮距；t_k 至少 1 防 0^(-d) 发散）
    let sum = 0;
    for (const tk of turns) {
        const age = Math.max(1, currentTurn - tk);
        sum += imp * Math.pow(age, -decayConstant);
    }
    if (sum <= 0) sum = imp * 1; // imp=0 时兜底（无重要度的行按中性）
    const r = offset + (1 - offset) * Math.exp((-lambda * t) / sum);
    return Math.max(0, Math.min(1, r));
}

/** 统计一批行的休眠数（简报里的「休眠 M 条」）。 */
export function dormantCount(rows, opts = {}) {
    let n = 0;
    for (const r of rows ?? []) if (isDormant(r, opts.currentTurn, opts)) n += 1;
    return n;
}

/**
 * 注意力排序（稳定）：分数降序，同分按原顺序。
 * 调用方先用它排出「先看什么」，再交给预算裁剪——裁剪从此不再按字母序丢条目。
 */
export function sortByAttention(rows, opts = {}) {
    return (rows ?? [])
        .map((r, i) => ({ r, i, s: attentionScore(r, opts.currentTurn, opts) }))
        .sort((a, b) => b.s - a.s || a.i - b.i)
        .map((x) => x.r);
}

// ── kind 感知生命周期（v0.22.0，借鉴 sleep 的 KIND_LIFETIME_WEEKS 表）────────────
//
// 一条事实「安静多久算异常」不是同一个数：fact 便宜可重学（短窗口）、preference
// 是关于人的陈述、人慢（长窗口，短窗过期会删掉一个真东西）、procedure 耐久但可测试、
// warning 常在没人碰很久后仍成立。sleep 把每个数字的**理由**和数字绑在一起存
// （「裸常量会引诱下一个人把它改回去」）——太初同纪律：理由随表走。
//
// 太初口径（与「遗忘不删账」红线同构）：
//   · 纯读侧**点名**：quietWindow 只算「该 kind 安静多久算 stale / 从没被服务算
//     unused」，供 doctor 把「候选停摆」拆成三个不同事实（停摆队列三问）；
//   · **不 drop、不 demote**——超窗只被点名，删只有 forget 一条路；
//   · 未知 kind = 缺省 flat 窗口（旧数据零漂移）；keep 窗口（人显式「停在这里 N 轮」）
//     内静默期豁免（对应 sleep 的 `sleepctl keep`：留着的决定本身要可表达）。

/** 各 kind 的 (staleTurns, unusedTurns) 窗口 + 理由（理由随表走，防后人改回去）。
 * 以「轮」为单位（账本时间轴）。数值取 sleep 周制的 1/2（1 轮 ≈ 1 交互量级，折半防过度敏感）。 */
export const KIND_LIFETIME = {
    fact:       { staleTurns: 2, unusedTurns: 4,  why: '事实重学便宜、丢弃也便宜——静默久了该复核（sleep 4/8 周折半）' },
    preference: { staleTurns: 6, unusedTurns: 13, why: '偏好是关于人的陈述、人慢——短窗过期会删掉一个真东西（sleep 13/26 周折半）' },
    procedure:  { staleTurns: 4, unusedTurns: 6,  why: '程序耐久但可测试：久不执行的可疑程度介于事实与偏好之间（sleep 8/12 周折半）' },
    warning:    { staleTurns: 13, unusedTurns: 26, why: '环境告警常在没人碰很久后仍成立，重推代价是一次失败尝试（sleep 52/52 周折半）' },
};

/** 未知 kind 的 flat 缺省（= 不区分 kind 的旧行为）。 */
export const KIND_LIFETIME_DEFAULT = { staleTurns: 2, unusedTurns: 4, why: 'kind 未知 = flat 缺省（与 0.21 同口径）' };

/**
 * 一条行的静默窗口（纯读，不删不降权）。
 * @param row 带 kind（可选）、turn（创建/最后变更）、lastActivityTurn（可选）、servedCount（可选）的行
 * @param p {currentTurn?, keptUntil?, default?}
 *   currentTurn  当前轮号（缺省 = 不判，stale/unused 恒 false——零变化）
 *   keptUntil    人显式 keep 的截止轮号（缺省 = 未 keep）；currentTurn < keptUntil 时静默期豁免
 * @returns {stale, unused, kind, kept, window}
 *   stale  = 距最后活动 > staleTurns（「没人再学」，报告项）
 *   unused = 从没被服务过 且 距创建 > unusedTurns（「停摆队列」，报告项）
 *   kept   = 是否在 keep 窗口内（豁免两种静默判定）
 *   window = 实际用的 (staleTurns, unusedTurns, why)（审计：为什么用这个数）
 */
export function quietWindow(row, { currentTurn = null, keptUntil = 0 } = {}) {
    const kind = typeof row?.kind === 'string' && KIND_LIFETIME[row.kind] ? row.kind : null;
    const win = kind ? KIND_LIFETIME[kind] : KIND_LIFETIME_DEFAULT;
    if (!Number.isInteger(currentTurn)) {
        return { stale: false, unused: false, kind, kept: false, window: { staleTurns: win.staleTurns, unusedTurns: win.unusedTurns, why: win.why } };
    }
    const lastActivity = Number.isInteger(row?.lastActivityTurn) ? row.lastActivityTurn : (Number.isInteger(row?.turn) ? row.turn : null);
    const created = Number.isInteger(row?.turn) ? row.turn : lastActivity;
    const served = row?.servedCount !== undefined && row.servedCount > 0;
    const kept = Number.isInteger(keptUntil) && currentTurn < keptUntil;
    const ageSince = (anchor) => (anchor === null || anchor === undefined ? null : currentTurn - anchor);
    const since = ageSince(lastActivity);
    const sinceCreated = ageSince(created);
    return {
        stale: !kept && since !== null && since > win.staleTurns,
        unused: !kept && !served && sinceCreated !== null && sinceCreated > win.unusedTurns,
        kind,
        kept,
        window: { staleTurns: win.staleTurns, unusedTurns: win.unusedTurns, why: win.why },
    };
}