// lib/doctor.js — 记忆树体检（v0.18.0，对标 letta 的 /doctor：放错层、重复、预算超支）。
//
// 为什么：规模化后记忆系统的典型病灶是「站页吃简报预算」「实体碎片化（同实体 N 个近义键）」「
// 候选池堆积无人确认」。/doctor 的价值是把这些病灶**摆到台面上**——只读、只出建议，
// 不改任何账本（与 storageAdvice 同口径：建议归建议，动手仍由人发起）。
//
// 纪律：
//   ① 纯函数零 io：收已加载的账本（facts/pages/candidates/abstractions），渲染归调用方；
//   ② 只出建议不裁决：findings 是 [{type, detail, advice}]，代码不自动修；
//   ③ 判据可配置：阈值全走参数（缺省值见下），不同规模的记忆树用不同判据。

import { latestFactRows } from './facts.js';
import { quietWindow, KIND_LIFETIME, KIND_LIFETIME_DEFAULT } from './decay.js';

/** 停摆队列「被服务了却无后续」的最小注入次数（sleep 的 MIN_SERVED_IGNORED=2：
 * 一次注入可能是没读完就结束的会话，不算证据；两次独立会话带着它且什么都没发生才算。） */
const MIN_SERVED_IGNORED = 2;

/** 停摆队列三问（v0.22.0，借鉴 sleep 的三个不同静默事实——各配一个动作，全 report-only）：
 * 一条久静候选同时可能是「没人再学」「从没被服务过」「塞了却没人理」三种不同事实，
 * 笼统报「候选堆积」会误配动作。这里按 kind 窗口（decay.quietWindow，理由随表走）拆三类：
 *   · stale-candidate-unrediscovered  没人再学它（超过 kind 的 staleTurns 静默）
 *   · unused-candidate-never-served   从没被服务过（servedCount=0 且超 unusedTurns）
 *   · served-ignored                   塞过 ≥2 次却无再发现（停摆队列形状，答案=裁决不是等待）
 * 人显式 keep（keptUntil 未到期）的候选三问全静默（停摆期豁免）；窗口外的记录保持原样。
 *
 * @param candidates 候选池行（带可选 kind/turn/lastActivityTurn/servedCount/keptUntil/status）
 * @param p {currentTurn?, minServedIgnored?}
 * @returns {findings: [{type, candidate, detail, advice, window}], counts: {stale, unused, servedIgnored}}
 */
export function stalledQueueFindings(candidates, { currentTurn = null, minServedIgnored = MIN_SERVED_IGNORED } = {}) {
    if (!Array.isArray(candidates)) throw new Error('candidates 必须是数组');
    const findings = [];
    const counts = { stale: 0, unused: 0, servedIgnored: 0 };
    for (const c of candidates) {
        if (c === null || typeof c !== 'object' || c.status !== 'pending') continue; // 只看待确认的
        const kind = typeof c.kind === 'string' ? c.kind : (c.kindOf ? c.kindOf : undefined);
        const w = quietWindow({ ...c, kind }, { currentTurn, keptUntil: c.keptUntil ?? 0 });
        if (w.kept) continue; // keep 窗口内：停摆三问全静默（决定本身可表达）
        const served = c.servedCount !== undefined && c.servedCount > 0;
        // 创建后有过再学习（lastActivity 比 turn 晚）= 被人捡起来过——它再静默是「忘了」不是「从没进过会话」
        const reactivated = Number.isInteger(c.lastActivityTurn) && Number.isInteger(c.turn) && c.lastActivityTurn > c.turn;
        // ③ 塞过 ≥N 次却无再发现（最该裁决的形状）——优先报，后两问让位
        if (served && c.servedCount >= minServedIgnored && Number.isInteger(c.lastServedTurn) && c.lastActivityTurn === c.lastServedTurn) {
            counts.servedIgnored += 1;
            findings.push({
                type: 'stalled-served-ignored',
                candidate: c.rowId ?? null,
                detail: `候选 ${c.rowId ?? '(未编号)'} 已服务 ${c.servedCount} 次却无再发现（第${c.lastServedTurn}轮后没人提它）——停摆队列形状，答案是裁决不是等待`,
                advice: 'promote / reject，或 keep <N 轮> 显式停放（停摆窗口到点后三问复活）',
                window: w.window,
            });
            continue;
        }
        // ② 从没进过会话（served=0 且创建后零活动）且建池超 unused 窗——比「忘了」更强的事实，先报
        if (w.unused && !served && !reactivated) {
            counts.unused += 1;
            findings.push({
                type: 'stalled-never-served',
                candidate: c.rowId ?? null,
                detail: `候选 ${c.rowId ?? '(未编号)'} 建池 ${w.window.unusedTurns} 轮以上从没被任何会话取用——停摆队列在堆积（只点名，报告项）`,
                advice: '这类候选挤占确认注意力：批量 reject 或 keep 停放，别让它永远挂着',
                window: w.window,
            });
            continue;
        }
        // ① 没人再学（创建后有过活动、如今超 kind 静默窗）——「学了又忘」
        if (w.stale) {
            counts.stale += 1;
            findings.push({
                type: 'stalled-unrediscovered',
                candidate: c.rowId ?? null,
                detail: `候选 ${c.rowId ?? '(未编号)'} 已 ${w.window.staleTurns} 轮以上无人再学（kind=${w.kind ?? '未标'}，理由：${w.window.why}）——只点名，不删不降权`,
                advice: '复核该条：仍有用就 confirm/keep，没用就 reject（拒绝封锁防回流）',
                window: w.window,
            });
        }
    }
    return { findings, counts };
}

/** 实体碎片度缺省阈值：一个实体的当前键数 ≥ N 时建议上 scenario 站页。 */
const FRAGILE_ENTITY_KEYS = 5;

/** 候选池堆积缺省阈值：pending 候选 ≥ N 条建议人集中确认一轮。 */
const PENDING_CANDIDATE_CAP = 20;

/** 站页预算估算缺省：每页渲染行数 × 字符上限（与 brief 注入预算同源纪律）。 */
const PAGE_BUDGET_CHARS = 240;

/**
 * 记忆树体检（只读，只出建议）。
 *
 * @param p {facts, standingPages?, candidates?, abstractions?, currentTurn?}
 *   账本均为**已撤销过滤后**的行（调用方传 filterRevoked 的产物，与简报同口径）。
 * @returns {findings: [{type, detail, advice}], healthScore: 0-100}
 *   findings 按严重度排序（budget-bleed > pending-stale > fragmented-entity）。
 *   healthScore：每条 finding 扣 25 分，下限 0——一个可读的总健康度，不假装精确。
 */
export function memoryDoctor(p = {}) {
    if (p === null || typeof p !== 'object') throw new Error('doctor 输入必须是对象');
    const facts = Array.isArray(p.facts) ? p.facts : [];
    const pages = Array.isArray(p.standingPages) ? p.standingPages : [];
    const candidates = Array.isArray(p.candidates) ? p.candidates : [];
    const abstractions = Array.isArray(p.abstractions) ? p.abstractions : [];
    const findings = [];

    // ① 站页吃简报预算：页多 × 每页行数多 = 注入预算被站页挤占（自动召回/教训段被压）
    const pageLines = pages.reduce((sum, pg) => sum + (Math.min(Number(pg?.recipe?.limit) || 8, 50) + 1), 0);
    const pageChars = pageLines * PAGE_BUDGET_CHARS / 10;
    if (pages.length >= 3 && pageChars > 1200) {
        findings.push({
            type: 'budget-bleed',
            severity: 1,
            detail: `${pages.length} 个常设问题页 ≈ ${pageLines} 行渲染（${pageChars} 字符估算）——站页正在挤占简报预算（自动召回/教训段被压）`,
            advice: '收窄 recipe.limit（每页取料行数）或合并同类页；站页是视图不是事实，少而准比多而全好',
        });
    }

    // ② 候选池堆积：pending 候选超过阈值 = 人侧确认停摆（自动化收益没兑现）
    const pending = candidates.filter((c) => c && c.status === 'pending');
    if (pending.length >= PENDING_CANDIDATE_CAP) {
        findings.push({
            type: 'pending-stale',
            severity: 2,
            detail: `${pending.length} 条 pending 候选待确认（≥ ${PENDING_CANDIDATE_CAP}）——候选池堆积，自动抽取的收益没兑现`,
            advice: '跑一轮 scripts/candidates.mjs list / accept：过了证据闸的确认，脏的显式 reject（不确认=不生效，堆积=装聋）',
        });
    }

    // ②′ 停摆队列三问（v0.22.0）：把「堆积」拆成三种不同静默——没人再学 / 从没被服务 /
    // 塞了却没人理。各配一个动作（promote/reject/keep），全 report-only；需 currentTurn
    // 才能判 kind 窗口（缺 currentTurn = 零变化，不产这三类）。
    if (Number.isInteger(p.currentTurn) && candidates.length > 0) {
        const sq = stalledQueueFindings(candidates, { currentTurn: p.currentTurn });
        for (const f of sq.findings) findings.push({ ...f, severity: 3 });
    }

    // ③ 实体碎片化：一个实体的当前键数 ≥ 阈值 = 该实体值得一个 scenario 站页（L2 场景层）
    const latest = [...latestFactRows(facts, { upTo: Number.isInteger(p.currentTurn) ? p.currentTurn : null }).values()].map(({ f }) => f);
    const byEntity = new Map();
    for (const f of latest) {
        const list = byEntity.get(f.entity) ?? new Set();
        list.add(f.key);
        byEntity.set(f.entity, list);
    }
    for (const [entity, keys] of byEntity) {
        if (keys.size >= FRAGILE_ENTITY_KEYS && !pages.some((pg) => pg?.recipe?.kind === 'scenario' && pg?.recipe?.entity === entity)) {
            findings.push({
                type: 'fragmented-entity',
                severity: 3,
                detail: `实体「${entity}」当前有 ${keys.size} 个键（≥ ${FRAGILE_ENTITY_KEYS}）且没有 scenario 站页——画像散在事实账本里`,
                advice: `登记一个常设问题页 { kind:'scenario', entity:'${entity}' }：同实体各键当前值归并一页（L2 场景层，只聚合不新造）`,
            });
        }
    }

    // ④ 抽象失效堆积：前提断裂的抽象 ≥ 3 条 = 归纳层在失效，该复核
    // （复用 abstractions 行上既有的 broken 标记，不重算）
    const brokenAbs = abstractions.filter((a) => Array.isArray(a?.broken) && a.broken.length > 0);
    if (brokenAbs.length >= 3) {
        findings.push({
            type: 'stale-abstractions',
            severity: 2,
            detail: `${brokenAbs.length} 条抽象的前提已断裂/失效（≥ 3）——归纳层在批量失效`,
            advice: '复核这批抽象：仍成立就更新 covers 重新提交，不成立就 forget target=abstractions（撤销留审计）',
        });
    }

    findings.sort((a, b) => a.severity - b.severity);
    const healthScore = Math.max(0, 100 - findings.length * 25);
    return { findings, healthScore };
}