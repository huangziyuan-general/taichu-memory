// lib/eval.js — 召回质量评测（纯函数，零模型，零 sqlite 依赖）。
//
// 为什么需要它：检索这条线（bigram 切分、BM25 排序、minHitRatio 闸门、limit 预算）
// 的调参此前只能靠手感——「第 6 轮那个改期的决定是什么」能不能找回来，没有数字。
// 判分口径照抄 Ornn8 第三方题库（novel-forge recall-eval 同源移植，chapter→anchor）：
//   出题（问题 + 期望引文）→ 检索 → 归一化引文包含检查 → 出分。
// 判分零模型：不请模型判「答案对不对」，只判「期望引文是否出现在召回材料里」——
// 同一套题在改参前后各跑一遍，分数说话，可复跑、可回归。评测随包发布，是太初的卖点。
//
// 三条红线（从 novel-forge 原样带过来，一条不动）：
//   ① **判分用块全文，不用 snippet**。snippet 是截断摘录，用它判分会把「引文在
//      块后半段」的题误判成失败——口径错误的评测比没有评测更害人。
//   ② **题集自检（validateSuite）先于判分**：每条期望引文归一化后必须能在期望
//      锚的语料全文里找到。凭印象写出来的假题永远 0 分，还会把调参方向带偏。
//   ③ **归一化两侧同口径**：题集引文与召回正文过同一个 normalizeForGrade，
//      禁止判分侧单独加规则（与 facts 的 normEvidence 同一纪律）。

/** 引文有效长度（归一化后）：Ornn8 口径——至少 5 字符的完整引文才参与判分。 */
export const MIN_QUOTE_CHARS = 5;

/** 题目分桶白名单。category 只影响报告分组，不影响判分。 */
export const EVAL_CATEGORIES = ['entity', 'event', 'timeline', 'relation', 'pledge', 'cognition'];

const finiteOr = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);

/**
 * 判分归一化：去全部空白与标点/符号（Unicode \p{P} + \p{S}）。
 * 中文无大小写可规范，标点差异（全半角、引号体例、顿号句号）是摘引文时最常见的
 * 「不是逐字」来源，两侧同删即可对齐。\p{P}/\p{S} 按整字删除，不会切出孤代理对。
 */
export function normalizeForGrade(s) {
    return String(s ?? '').replace(/[\s\p{P}\p{S}]+/gu, '');
}

/**
 * 单条引文包含检查。
 * @returns {found} 归一化后 text 是否包含 quote
 * @returns {short} quote 归一化后不足 MIN_QUOTE_CHARS——无效引文，不参与判分
 */
export function checkQuote(text, quote) {
    const q = normalizeForGrade(quote);
    if (q.length < MIN_QUOTE_CHARS) return { found: false, short: true };
    return { found: normalizeForGrade(text).includes(q), short: false };
}

/**
 * 单题判分。
 * @param opts.quotes        期望引文数组（题集 expectQuotes）
 * @param opts.expectAnchor  期望答案所在锚；null 表示不诊断锚命中
 * @param opts.expectSession 期望答案所在 session（source 值）；null 表示不诊断
 * @param opts.recalled      召回块数组 [{source, anchor, text}]，**必须按检索排序、用块全文**
 * @returns pass 判据：无无效引文，且每条引文都在召回材料里找到（全中才算过）。
 *   anchorHit / bestRank 只是诊断：答案在语料里但没被召回（anchorHit=false）是
 *   「召回缺口」；找到了但 rank 靠后是「排序缺口」——两者对应的调参手段不同。
 *   sessionHit：期望 session 不在召回集合（sessionHit=false）是「跨 session 泄漏」——
 *   答案应该来自 s2 但被 s3 的同名概念顶掉了。
 */
export function gradeCase({ quotes, expectAnchor = null, expectSession = null, recalled = [] }) {
    const list = Array.isArray(quotes) ? quotes : [];
    const texts = recalled.map((c) => String(c?.text ?? ''));
    const normalized = texts.map((t) => normalizeForGrade(t));
    const perQuote = [];
    let quoteHits = 0;
    let invalid = false;
    let bestRank = null;
    for (const quote of list) {
        const q = normalizeForGrade(quote);
        if (q.length < MIN_QUOTE_CHARS) {
            invalid = true;
            perQuote.push({ quote, found: false, short: true, rank: null });
            continue;
        }
        let rank = null;
        for (let i = 0; i < normalized.length; i += 1) {
            if (normalized[i].includes(q)) { rank = i + 1; break; }
        }
        // 逐块判定（rank !== null）。不要用「所有块拼起来再 includes」：
        // 拼接会把相邻两个块的边界抹平，引文一半在块 A 尾、一半在块 B 头时会被判成
        // 命中——而那两半可能来自不同锚。判分口径必须是「某一块的全文里包含引文」。
        const found = rank !== null;
        if (found) quoteHits += 1;
        if (rank !== null && (bestRank === null || rank < bestRank)) bestRank = rank;
        perQuote.push({ quote, found, short: false, rank });
    }
    const quoteTotal = list.length;
    const anchorHit = expectAnchor === null || expectAnchor === undefined
        ? null
        : recalled.some((c) => Number(c?.anchor) === Number(expectAnchor));
    // sessionHit：跨 session 隔离诊断——期望答案来自某个 session（source），
    // 但召回结果里没有任何块来自该 source → 隔离被破坏（跨 session 泄漏）。
    const sessionHit = expectSession === null || expectSession === undefined
        ? null
        : recalled.some((c) => String(c?.source ?? '') === String(expectSession));
    return {
        perQuote,
        quoteHits,
        quoteTotal,
        pass: !invalid && quoteTotal > 0 && quoteHits === quoteTotal,
        invalid,
        anchorHit,
        bestRank,
        sessionHit,
    };
}

/**
 * 题集自检：先验题，再跑分。
 * @param suite       {cases: [{id, q, expectSource?, expectSession?, expectAnchor, expectQuotes, category?, upto?}]}
 * @param corpusDocs  [{source, anchor, text}] 或 Map<'source#anchor', text>——**语料全文**
 * @returns {ok, errors[]} 假题 / 太短引文 / 缺字段 / 语料缺锚，全部在跑分前报出来
 */
export function validateSuite(suite, corpusDocs) {
    const errors = [];
    const cases = Array.isArray(suite?.cases) ? suite.cases : [];
    if (cases.length === 0) errors.push('题集为空（suite.cases）');
    const docs = corpusDocs instanceof Map
        ? [...corpusDocs].map(([k, text]) => {
            const i = String(k).lastIndexOf('#');
            return { source: k.slice(0, i), anchor: Number(k.slice(i + 1)), text: String(text) };
        })
        : (Array.isArray(corpusDocs) ? corpusDocs : []).map((d) => ({ source: String(d?.source ?? ''), anchor: Number(d?.anchor), text: String(d?.text ?? '') }));
    // source 为空 = 单语料/不歧义场景：按锚回退匹配，不强制每题填 expectSource
    const textOf = (source, anchor) => {
        if (source !== '') return docs.find((d) => d.source === source && d.anchor === anchor)?.text ?? null;
        return docs.find((d) => d.anchor === anchor)?.text ?? null;
    };
    const seen = new Set();
    for (const c of cases) {
        const id = c?.id ?? '(无 id)';
        if (typeof id === 'string' && id !== '(无 id)') {
            if (seen.has(id)) errors.push(`${id}: 题号重复`);
            seen.add(id);
        }
        if (typeof c?.q !== 'string' || c.q.trim() === '') errors.push(`${id}: 缺查询 q`);
        if (c?.category !== undefined && c?.category !== null && !EVAL_CATEGORIES.includes(c.category)) {
            errors.push(`${id}: 未知 category「${c.category}」（白名单：${EVAL_CATEGORIES.join('/')}）`);
        }
        if (c?.upto !== undefined && c?.upto !== null && (!Number.isInteger(c.upto) || c.upto < 0)) {
            errors.push(`${id}: upto 必须是非负整数（时点闸门）`);
        }
        // expectSession：字符串或 null；非空字符串必须能在语料的 source 集合里找到，
        // 否则跨 session 题自检无法验证引文归属。
        if (c?.expectSession !== undefined && c?.expectSession !== null
            && typeof c.expectSession !== 'string') {
            errors.push(`${id}: expectSession 必须是字符串或 null`);
        }
        // inferenceChain：可选推理链自检。每步 {conclusion, premise} 必须非空字符串；
        // 链头（第 0 步）的 premise 必须在语料锚对应的实体里可找到——
        // 凭印象写的链头永远 0 分，还会把调参方向带偏。
        if (c?.inferenceChain !== undefined && c?.inferenceChain !== null) {
            if (!Array.isArray(c.inferenceChain)) {
                errors.push(`${id}: inferenceChain 必须是数组`);
            } else {
                for (let i = 0; i < c.inferenceChain.length; i += 1) {
                    const s = c.inferenceChain[i];
                    if (s === null || typeof s !== 'object') {
                        errors.push(`${id}: inferenceChain[${i}] 必须是对象`);
                        continue;
                    }
                    if (typeof s.conclusion !== 'string' || s.conclusion.trim() === '') {
                        errors.push(`${id}: inferenceChain[${i}].conclusion 不能为空`);
                    }
                    if (typeof s.premise !== 'string' || s.premise.trim() === '') {
                        errors.push(`${id}: inferenceChain[${i}].premise 不能为空`);
                    }
                }
            }
        }
        const anchor = Number(c?.expectAnchor);
        if (!Number.isInteger(anchor) || anchor < 0) { errors.push(`${id}: expectAnchor 非法`); continue; }
        const quotes = Array.isArray(c?.expectQuotes) ? c.expectQuotes : [];
        if (quotes.length === 0) { errors.push(`${id}: expectQuotes 为空`); continue; }
        const corpus = textOf(c?.expectSource ?? '', anchor);
        if (corpus === null) { errors.push(`${id}: 语料里没有 ${c?.expectSource ?? ''}#${anchor}，自检无法进行`); continue; }
        const hay = normalizeForGrade(corpus);
        for (const quote of quotes) {
            const q = normalizeForGrade(quote);
            if (q.length < MIN_QUOTE_CHARS) {
                errors.push(`${id}: 引文归一化后不足 ${MIN_QUOTE_CHARS} 字：「${quote}」`);
                continue;
            }
            if (!hay.includes(q)) {
                errors.push(`${id}: 引文不在 ${c?.expectSource ?? ''}#${anchor} 语料全文里（疑似假题）：「${quote}」`);
            }
        }
    }
    return { ok: errors.length === 0, errors };
}

/**
 * 全量汇总。@param graded [{item: {id, category?, upto?, expectSession?}, grade: gradeCase 的产物}]
 * quoteHitRate 是逐引文口径（比逐题 pass 率更细腻：差一条引文的题不该和全空的题同权）。
 * anchorMisses 列出「引文全中但期望锚不在召回集合」的题——正常应为空；
 * 非空说明该引文在别的锚也出现了（跨锚复现），出题时要意识到这一点。
 * sessionMisses 列出「引文全中但期望 session 不在召回集合」的题——
 * 非空说明跨 session 泄漏：答案本该来自 s2，但被 s3 的同名概念顶掉了。
 */
export function scoreSuite(graded) {
    const items = Array.isArray(graded) ? graded : [];
    const newBucket = () => ({ total: 0, passed: 0, quoteHits: 0, quoteTotal: 0 });
    const total = newBucket();
    const byCategory = {};
    const anchorMisses = [];
    const sessionMisses = [];
    for (const { item, grade } of items) {
        const cat = String(item?.category ?? 'uncategorized');
        const b = byCategory[cat] ?? (byCategory[cat] = newBucket());
        for (const t of [total, b]) {
            t.total += 1;
            if (grade?.pass) t.passed += 1;
            t.quoteHits += finiteOr(grade?.quoteHits, 0);
            t.quoteTotal += finiteOr(grade?.quoteTotal, 0);
        }
        if (grade?.pass && grade?.anchorHit === false) anchorMisses.push(item?.id);
        if (grade?.pass && grade?.sessionHit === false) sessionMisses.push(item?.id);
    }
    const rate = (b) => (b.total === 0 ? null : b.passed / b.total);
    const quoteRate = (b) => (b.quoteTotal === 0 ? null : b.quoteHits / b.quoteTotal);
    return {
        total: total.total,
        passed: total.passed,
        passRate: rate(total),
        quoteHits: total.quoteHits,
        quoteTotal: total.quoteTotal,
        quoteHitRate: quoteRate(total),
        byCategory: Object.fromEntries(Object.entries(byCategory).map(([k, b]) => [k, {
            total: b.total, passed: b.passed, passRate: rate(b),
            quoteHitRate: quoteRate(b),
        }])),
        anchorMisses,
        sessionMisses,
    };
}

// ── 推理链零模型验证（借鉴 resimind residual reasoning）──────────────────
//
// 为什么：当前 eval 只判"期望引文是否在召回材料里"。
// 但实际场景更常见的问题是模型给了推理链"因为 A 所以 B，因为 B 所以 C"，
// A 和 C 在账本里有，B 是模型编的——中间步骤无证据。
// verifyInferenceChain 检查每一步的前提是否在已知事实/上一步结论里可找到，
// 找不到的步骤标记为"残差"——不自动修，只显形。

/**
 * 推理链零模型验证。
 *
 * @param opts.steps    [{conclusion: string, premise: string}]
 *   premise 是 entity.key 形式（如「用户.部署环境」）或上一步的 conclusion。
 * @param opts.facts    事实账本行数组（applyFactUpdates 的形状）
 * @param opts.atTurn   可选时点上限（只考虑 turn <= atTurn 的事实）
 * @returns {complete, gaps}
 *   complete=true 时 gaps=[]。
 *   gaps: [{stepIndex, premise, missingFrom: 'facts'|'previous-step', detail}]
 *   missingFrom 说明前提在哪找不到：
 *     'facts'——账本里没有这个 entity.key（词法严格，与 dependsOn 同一纪律）
 *     'previous-step'——上一步的 conclusion 不等于这个 premise，
 *       且也不是链头（第 0 步必须来自账本）
 */
export function verifyInferenceChain({ steps, facts, atTurn = null } = {}) {
    const list = Array.isArray(steps) ? steps : [];
    if (list.length === 0) return { complete: true, gaps: [] };

    // 构建事实键集合：entity.key → true（与 dependsOn 同一词法纪律）
    const factKeys = new Set();
    const factRows = Array.isArray(facts) ? facts : [];
    for (const f of factRows) {
        if (f === null || typeof f !== 'object') continue;
        if (!Number.isInteger(f.turn)) continue;
        if (atTurn !== null && atTurn !== undefined && f.turn > atTurn) continue;
        const e = String(f.entity ?? '').trim();
        const k = String(f.key ?? '').trim();
        if (e !== '' && k !== '') factKeys.add(`${e}.${k}`);
    }

    // 构建前一步结论集合（逐步累积——第 i 步只能引用第 0..i-1 步的结论）
    const prevConclusions = [];
    const gaps = [];

    for (let i = 0; i < list.length; i += 1) {
        const s = list[i];
        if (s === null || typeof s !== 'object') {
            gaps.push({ stepIndex: i, premise: '(畸形步骤)', missingFrom: 'previous-step', detail: '步骤不是对象' });
            continue;
        }
        const premise = String(s.premise ?? '').trim();
        const conclusion = String(s.conclusion ?? '').trim();
        if (premise === '') {
            gaps.push({ stepIndex: i, premise: '', missingFrom: 'facts', detail: '第 i 步缺 premise（推理前提必须非空）' });
            prevConclusions.push(conclusion);
            continue;
        }

        // 检查 1：premise 是否在事实键集合里
        if (factKeys.has(premise)) {
            prevConclusions.push(conclusion);
            continue;
        }

        // 检查 2：premise 是否等于上一步的 conclusion（链式推理）
        if (prevConclusions.length > 0 && prevConclusions[prevConclusions.length - 1] === premise) {
            prevConclusions.push(conclusion);
            continue;
        }

        // 两个都找不到 → gap。第 0 步无"上一步"，只能来自账本；
        // 后续步骤既不是 fact key 也不是上一步结论 → 残差。
        const missingFrom = i === 0 ? 'facts' : 'previous-step';
        gaps.push({
            stepIndex: i,
            premise,
            missingFrom,
            detail: i === 0
                ? `链头前提「${premise}」在账本里找不到对应事实`
                : `第 ${i} 步前提「${premise}」既不是上一步结论「${prevConclusions[prevConclusions.length - 1] ?? '(无)'}」也不在账本里`,
        });
        // gap 步骤的结论仍然进入 prevConclusions（下游步骤可能引用它，
        // 残差只显形不阻断——与太初"代码强制 > 提示词自觉"同一哲学：
        // 把问题摆到台面上，裁决权在人）
        prevConclusions.push(conclusion);
    }

    return { complete: gaps.length === 0, gaps };
}
