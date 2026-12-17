// lib/compact.js — 抽取式冷压缩（v0.19.0，借鉴 ai-memory 的 extractive compaction：
// 冷的注记不删，压成耐久的 durable fact；零 LLM，只出建议不裁决）。
//
// 为什么：append-only 账本不删东西，同一键改值 10 次后，9 个旧值 + 1 个当前值
// 一起背着走，简报/召回为「改值史」付 token。ai-memory 的口径：冷的注记压缩成
// 「durable facts」而不是丢弃，且**原文留着可回**（supersede-not-delete）。
// 太初的红线是「遗忘不删账」，所以这里同样**不删任何旧行**——只做两件事：
//
//   ① **纯读侧出建议**（默认可用，零行为变化）：`compactSuggestions` 把「被顶且
//      已休眠」的改值链压成一条 durable 建议（当前值 + 变更次数 + 值域 run），
//      只摆到台面上，不写账本、不删旧值——裁决权在人（与 doctor 同一口径）。
//   ② **opt-in 转候选**（`compactFactsToCandidates`）：建议要真正沉淀成「该键当前值
//      =X、历史 N 次」的 durable 事实，走**候选池**（addCandidates，人 confirm 才落账，
//      accept 仍过证据闸）——压缩产物与自动抽取同一通道，不直接进事实账本。
//
// 纪律：纯函数零 io；零模型（纯计数 + 值域拼接，不 LLM 抽「硬料」——太初事实行本身
// 已是结构化 entity·key=value，durable fact = 当前值，没有散文可抽）；被压的旧值行
// 一条不删（物理删除仍只有 forget 一条通道，人发起留审计）。

import { markSuperseded, currentOnly } from './retention.js';
import { isDormant } from './decay.js';

/** 建议里最多列几行值域（超出显形「共 N 次」，不刷屏）。 */
const RUN_CAP = 6;

/**
 * 冷压缩建议（纯读侧，只出建议不裁决）。
 *
 * @param facts 已撤销过滤后的事实行（与简报同口径）
 * @param p {upTo?, halfLifeTurns?, minRuns?, dormantOnly?}
 *   upTo         时点（缺省 = 全量）
 *   minRuns      改值链 ≥ 几次才建议压缩（缺省 3，与 consolidate 同阈值）
 *   dormantOnly  只挑「被顶的旧值里已休眠」的键（缺省 false = 任何改值链都建议）
 * @returns [{entity, key, currentValue, runs, run, firstTurn, lastTurn, advice}]
 *   runs = 该键时间线内的版本数（含当前）；run = 值域摘要（首尾 + 次数）；
 *   按 runs 降序（改值最多的键最该压）。
 */
export function compactSuggestions(facts, { upTo = null, halfLifeTurns = 100, minRuns = 3, dormantOnly = false } = {}) {
    if (!Array.isArray(facts)) throw new Error('facts 必须是数组');
    // 被顶标记（组内非最新）；时间线取 (turn, 下标) 升序（与 ledger-core 同口径）
    const marked = markSuperseded(facts, upTo);
    const groups = new Map();
    marked.forEach((f, i) => {
        if (f === null || typeof f !== 'object') return;
        if (Number.isInteger(upTo) && Number.isInteger(f.turn) && f.turn > upTo) return;
        const k = `${f.entity}\u0000${f.key}`;
        const g = groups.get(k) ?? { entity: f.entity, key: f.key, rows: [] };
        g.rows.push(f);
        groups.set(k, g);
    });
    const out = [];
    for (const g of groups.values()) {
        const sorted = g.rows.sort((a, b) => (Number(a.turn ?? 0) - Number(b.turn ?? 0)));
        if (sorted.length < minRuns) continue;
        // 被顶的旧值 = 除时间线最后一行外的全部
        const supersededRows = sorted.slice(0, -1);
        if (supersededRows.length === 0) continue;
        // dormantOnly：只压「旧值已休眠」的键（老而忘，压了不心疼）；
        // 缺 currentTurn 时用 upTo 兜底，仍没有就不判休眠（保守不压）。
        if (dormantOnly) {
            const cur = Number.isInteger(upTo) ? upTo : (sorted[sorted.length - 1].turn ?? null);
            const anyDormant = supersededRows.some((r) => isDormant(r, cur, { halfLifeTurns }));
            if (!anyDormant) continue;
        }
        const values = sorted.map((r) => String(r.value));
        const run = values.length > RUN_CAP
            ? `${values[0]} → … → ${values[values.length - 1]}（共 ${values.length} 版）`
            : values.join(' → ');
        out.push({
            entity: g.entity,
            key: g.key,
            currentValue: values[values.length - 1],
            runs: sorted.length,
            run,
            firstTurn: sorted[0].turn,
            lastTurn: sorted[sorted.length - 1].turn,
            superseded: supersededRows.length,
            // covers（v0.21.0，借鉴 MemoryBear 的融合保留溯源）：被压掉的旧版本 rowId 清单。
            // 缺 rowId 的旧行如实跳过（误挂比漏挂危险）；有了它，压缩产物就能接进
            // 抽象前提追踪——前提（旧版本行）被改/撤时，代码显形「这条压缩结论的
            // 依据动过了」。没有 covers 的压缩 = 断链，宁可少挂不造假。
            covers: supersededRows.map((r) => (typeof r.rowId === 'string' && r.rowId !== '' ? r.rowId : null)).filter(Boolean),
            advice: `「${g.entity}·${g.key}」改过 ${sorted.length} 次，当前 ${values[values.length - 1]}——压成一条 durable fact 后旧版本退默认召回（旧行不删，as-of 重放仍可见）`,
        });
    }
    out.sort((a, b) => b.runs - a.runs);
    return out;
}

/**
 * 建议 → 候选（opt-in，走候选池，人 confirm 才落账）。
 * 每条建议产出一条 fact 候选：value = 当前值，note 记「压缩 N 版改值史」，
 * evidence.source 指向账本（accept 时证据闸按 source 回核——调用方须先把该
 * entity/key 的原文入库，或用 asserted 走人工裁决）。
 *
 * @param suggestions compactSuggestions 的产物
 * @param p {provider?, source?}
 * @returns {candidates}（addCandidates 可接受的形状；空建议 = 空数组）
 */
export function compactFactsToCandidates(suggestions, { provider = 'compact', source = 'compact' } = {}) {
    if (!Array.isArray(suggestions)) throw new Error('suggestions 必须是数组');
    return suggestions.map((s) => ({
        kind: 'fact',
        entity: s.entity,
        key: s.key,
        value: s.currentValue,
        source,
        // 压缩候选是「该键当前值」的再确认，不是新事实——quote 用值占位，
        // accept 时证据闸会如实报「未回核」，由人补一条真引文或走 asserted 裁决。
        quote: s.currentValue,
        origin: 'tool', // 来源通道：程序性压缩产出（与 user/agent/import 正交）
        note: `${provider}：「${s.entity}·${s.key}」压缩自 ${s.runs} 版改值史（${s.run}）——当前值确认，旧版本退默认召回（未删）`
            + (Array.isArray(s.covers) && s.covers.length > 0 ? `；covers=${s.covers.length} 条被顶旧行（前提追踪，改/撤会显形）` : ''),
    }));
}

/** 被压掉的旧值计数（压缩后「还有 N 个旧版本在账本里、可 as-of 找回」的显形）。 */
export function compactSupersededCount(facts, { upTo = null, minRuns = 3 } = {}) {
    const marked = markSuperseded(facts, upTo);
    const groups = new Map();
    marked.forEach((f) => {
        if (f === null || typeof f !== 'object') return;
        if (Number.isInteger(upTo) && Number.isInteger(f.turn) && f.turn > upTo) return;
        const k = `${f.entity}\u0000${f.key}`;
        groups.set(k, (groups.get(k) ?? 0) + 1);
    });
    let n = 0;
    for (const c of groups.values()) if (c >= minRuns) n += c - 1; // 每键被顶的旧值数
    return n;
}

// ── 选择性归档（v0.22.0，借鉴 sleep 的 selective-archive：半程不排空缓冲）────────
//
// sleep 的纪律：consolidate 只归档**它真出了提案的行**——读不到/归不到/失败的留下
// 轮次，半晚不排空 buffer、不重读已归档。太初同纪律落到压缩：一轮压缩**只消费**
// 出建议的那些键，被顶旧行退冷（归档）也只动已消费键的旧版本，其余键的历史行
// 留在热区等下一轮（不重读已归档、不静默排空）。
//
// 本原语只做选择与报告（纯函数）：搬哪、留哪、报告数对得上——「归档了什么」可
// 对账，是防「半程排空缓冲」的关键。

/**
 * 选择性归档（纯函数）：从全量行里挑出「本轮被消费」的键的旧版本行，只归档这些。
 * @param p {
 *   all,          全部行（带 entity/key/rowId/superseded 等，markSuperseded 的产物或任意行）
 *   consumed,     本轮真出了建议/提案的键（'entity·key' 或 {entity,key} 皆可）
 *   keyOf?        行 → 键（缺省：'entity\u0000key'）
 *   onlySuperseded? 只归档被顶旧行（缺省 true：当前值不归档——它还活着）
 * }
 * @returns {moved, remaining, report: {moved, archived, remaining, unconsumed}}
 *   moved = 本轮归档的行；remaining = 留在缓冲的行（下轮再算）；
 *   report.unconsumed = 没被本轮消费、原样留在缓冲的键数（半程不排空的可对账证据）。
 */
export function selectiveArchive({ all, consumed, keyOf = (r) => `${r?.entity ?? ''}\u0000${r?.key ?? ''}`, onlySuperseded = true } = {}) {
    if (!Array.isArray(all)) throw new Error('all 必须是数组');
    const consumedKeys = new Set();
    for (const c of Array.isArray(consumed) ? consumed : []) {
        consumedKeys.add(typeof c === 'object' && c !== null ? `${c.entity ?? ''}\u0000${c.key ?? ''}` : String(c ?? ''));
    }
    const moved = [];
    const remaining = [];
    const unconsumedKeys = new Set();
    for (const r of all) {
        const k = keyOf(r);
        if (consumedKeys.has(k) && (!onlySuperseded || r?.superseded === true)) {
            moved.push(r);
            continue;
        }
        remaining.push(r);
        if (!consumedKeys.has(k)) unconsumedKeys.add(k);
    }
    return {
        moved,
        remaining,
        report: {
            moved: moved.length,
            archived: moved.length,
            remaining: remaining.length,
            unconsumed: unconsumedKeys.size,
        },
    };
}

// currentOnly 再导出（调用方常在压缩同一处要「只留当前值」）
export { currentOnly };
