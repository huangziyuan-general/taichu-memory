// lib/trust.js — 来源信任封顶（v0.22.0，借鉴 sleep 的 safety.py trust ceiling）
//
// sleep 的方向很硬：**一条记录永远不可能比它的来源更可信**——
//   user 说的话最高可标 verified（人亲口说的就是裁决）；
//   agent 抽取的只能到 observed（机器观察，人没确认过）；
//   inferred/外部导入的只能到 speculative（推断，不能当事实）。
// 没有这条封顶，一条 agent 抽取的行可以被顺手打上高置信度，
// 「机器生成的提示」就悄悄混进了「人确认过的事实」——信任通胀。
//
// 太初落法（纯函数，零 io）：
//   · 信任级三档（与简报/候选排序可消费的 0-1 分数解耦）：
//     speculative（推断）< observed（观察，人未确认）< verified（人确认/亲口）；
//   · 出处上限（ceiling by provenance）：
//     user → verified（人的话可被确认）；
//     agent / tool → observed（机器产出，观测级封顶）；
//     import → speculative（外部黑箱蒸馏，太初红线「不背书别人的黑箱」）；
//   · capTrust(origin, requested) 钳制：请求的信任级高于来源上限就**降回上限**，
//     并如实回报降没降（降了 = 信任通胀被拦住，可审计）；
//   · 缺省零变化：不调用 = 老行为；调用方拿到的是 {trust, capped}。
//
// 与既有模块的关系：origin（v0.18.0 来源通道，管「谁写的」）是这里的上限来源；
// 本模块只管「这条能有多可信」，两者正交——同一条 import 行 origin 记录在案、
// trust 封顶 speculative，简报排序时降权。

/** 信任级（升序）。 */
export const TRUST_LEVELS = ['speculative', 'observed', 'verified'];

const RANK = Object.fromEntries(TRUST_LEVELS.map((t, i) => [t, i]));

/**
 * 来源信任上限（ceiling by provenance，sleep 的 CEILING 表）。
 * 未知来源按最保守 speculative 处理（fail-closed：没见过的出处不给高信任）。
 */
const TRUST_CEILING = {
    user: 'verified',      // 人亲口 = 可确认
    agent: 'observed',     // agent 抽取/观察 = 人未确认
    tool: 'observed',      // 工具产出 = 观测级
    import: 'speculative', // 外部系统导入 = 推断级（不背书黑箱蒸馏）
    shared: 'observed',    // 共享空间行 = 对端 agent 的观察，非本人确认
};

export { TRUST_CEILING };

/** 来源上限（未知出处 = speculative，fail-closed）。 */
export function trustCeiling(origin) {
    return TRUST_CEILING[String(origin ?? '')] ?? 'speculative';
}

/**
 * 信任钳制（纯函数）：请求的信任级超出来源上限 → 降回上限。
 * @param origin   来源通道（ORIGIN_CHANNELS：user/agent/tool/import/shared）
 * @param requested 请求的信任级（缺省 = observed；非法值 = speculative 保守起）
 * @returns {trust, capped, ceiling}
 *   trust = 钳制后的信任级；capped = 是否被降过（审计点）；ceiling = 该来源的上限。
 */
export function capTrust(origin, requested = 'observed') {
    const ceiling = trustCeiling(origin);
    const wantRank = RANK[requested] ?? RANK.speculative;
    const ceilRank = RANK[ceiling];
    const capped = wantRank > ceilRank;
    return {
        trust: capped ? ceiling : TRUST_LEVELS[Math.min(wantRank, 2)],
        capped,
        ceiling,
    };
}

/**
 * 行级有效信任（账本行上显式 trust 字段 + 行上 origin 封顶）。
 * 行没带 trust = 不调用本函数的调用方零感知（返回 undefined，不补字段不排序）。
 * @param row 账本行（带 origin、可选 trust）
 * @returns {trust, capped} | undefined（行未声明 trust 时）
 */
export function rowTrust(row) {
    if (row === null || typeof row !== 'object' || typeof row.trust !== 'string' || row.trust === '') {
        return undefined; // 未声明 = 不介入（零变化红线）
    }
    return capTrust(row.origin, row.trust);
}

/** 信任级 → 排序分（0..1，简报/候选排序可消费；speculative 最低）。 */
export function trustScore(trust) {
    return RANK[trust] !== undefined ? RANK[trust] / (TRUST_LEVELS.length - 1) : RANK.speculative / (TRUST_LEVELS.length - 1);
}
