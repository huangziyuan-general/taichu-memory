// lib/eval-e2e.js — 端到端评测内核（纯函数，零模型判分，opt-in LLM 裁判）。
//
// 为什么：recall-eval / LongMemEval 适配器量的是「找不找得回来」（检索层），
// 量不了「记忆最终有没有帮上忙」。端到端口径是：**给定记忆系统提供的材料
// （简报 + 召回块全文），期望的答案要素在不在材料里**——在，说明记忆闭环
// 把「该知道的」送到了模型面前；不在，就是端到端缺口（简报预算裁掉了 /
// 召回没命中 / 时点闸门挡错了）。这是和 Mem0/Zep 打「问答质量」擂台时
// 缺的那把尺子，补上它才敢把检索分数说成「回答质量的回归防线」。
//
// 纪律与 eval.js 同源（零模型判分、可复跑、可回归）：
//   ① **材料用块全文，不用 snippet**——与 recall-eval 红线①同口径；
//   ② **归一化与 eval.js 同一函数（normalizeForGrade）**——判分侧不另起炉灶；
//   ③ **期望要素必须非空**（validateE2eSuite）——没有期望的端到端题是空题；
//   ④ **LLM 裁判 opt-in**：默认关闭；开启时裁判结论只是**参考列**（judge 字段），
//      判分仍以确定性口径为准——裁判挂了/换了模型，回归数字不能漂。
//
// 与 bench.js（长程回放）的分工：bench 验「记忆还在不在、状态机走没走」，
// e2e 验「答案要素到没送到材料里」。一个是行为回归，一个是质量回归。

import { normalizeForGrade, MIN_QUOTE_CHARS } from './eval.js';
import { parseLlmJsonArray } from './llm.js';

/** 端到端题的期望要素白名单。 */
export const E2E_EXPECT_KEYS = ['keywords', 'quotes'];

/**
 * 材料拼接（红线①：召回侧用块全文）。
 * @param p {briefing?: string, recalled?: Array<{text}>}
 * @returns 供判分与展示的材料文本
 */
export function buildE2eMaterial({ briefing = '', recalled = [] } = {}) {
    const parts = [String(briefing ?? '').trim()];
    for (const c of Array.isArray(recalled) ? recalled : []) {
        const t = String(c?.text ?? '').trim();
        if (t !== '') parts.push(t);
    }
    return parts.filter((s) => s !== '').join('\n');
}

/**
 * 注入成本（v0.19.0，借鉴 Memori LoCoMo 报告法：精度与上下文成本**同列**报——
 * 只报「要素命中率 96%」而每次注入 2 万字符会高估价值）。纯函数，零模型：
 *   · chars     = 材料字符数（CJK 为主，1 字符 ≈ 1 token，偏保守）；
 *   · tokens    = 启发式估算（CJK 按 1，ASCII 按 0.3——混合文本落两值之间，
 *                 报告口径写死「估算」，不冒充计费数字）；
 *   · ratioOfFull = 材料 / 全上下文（调用方传 fullContextChars），Memori 的 2.8% 同口径。
 * @param p {material?, fullContextChars?}
 * @returns {{chars, estTokens, ratioOfFull: number|null, budgetNote?}}
 */
export function contextFootprint({ material = '', fullContextChars = null } = {}) {
    const text = String(material ?? '');
    const chars = text.length;
    let cjk = 0;
    let ascii = 0;
    for (const ch of text) {
        const code = ch.codePointAt(0);
        if (code >= 0x4e00 && code <= 0x9fff) cjk += 1;
        else if (code < 0x7f) ascii += 1;
    }
    const estTokens = cjk + ascii * 0.3;
    return {
        chars,
        estTokens: Math.round(estTokens * 10) / 10,
        ratioOfFull: Number.isFinite(fullContextChars) && fullContextChars > 0 ? chars / fullContextChars : null,
    };
}

/**
 * 端到端题自检（先验题再判分，与 validateSuite 同纪律）。
 * @param suite {cases: [{id, question, expect: {keywords?, quotes?}, category?, material?}]}
 *   material 可以是字符串或 {briefing, recalled}——题集自带材料时判分不依赖外部检索。
 */
export function validateE2eSuite(suite) {
    const errors = [];
    const cases = Array.isArray(suite?.cases) ? suite.cases : [];
    if (cases.length === 0) errors.push('题集为空（suite.cases）');
    const seen = new Set();
    for (const c of cases) {
        const id = String(c?.id ?? '(无 id)');
        if (seen.has(id)) errors.push(`${id}: 题号重复`);
        seen.add(id);
        if (typeof c?.question !== 'string' || c.question.trim() === '') errors.push(`${id}: 缺 question`);
        const expect = c?.expect;
        if (expect === null || typeof expect !== 'object') {
            errors.push(`${id}: expect 必须是对象（keywords/quotes）`);
            continue;
        }
        const keys = Object.keys(expect);
        for (const k of keys) {
            if (!E2E_EXPECT_KEYS.includes(k)) errors.push(`${id}: expect 含未知键「${k}」（白名单：${E2E_EXPECT_KEYS.join('/')}）`);
        }
        const hasContent = keys.includes('keywords') || keys.includes('quotes');
        if (!hasContent) errors.push(`${id}: expect 必须至少给 keywords 或 quotes——没有期望要素的端到端题是空题`);
        if (Array.isArray(expect.keywords)) {
            for (const k of expect.keywords) {
                if (typeof k !== 'string' || normalizeForGrade(k).length === 0) errors.push(`${id}: keywords 含空项`);
            }
        } else if (expect.keywords !== undefined) {
            errors.push(`${id}: keywords 必须是字符串数组`);
        }
        if (Array.isArray(expect.quotes)) {
            for (const q of expect.quotes) {
                if (typeof q !== 'string' || normalizeForGrade(q).length < MIN_QUOTE_CHARS) {
                    errors.push(`${id}: 引文「${String(q).slice(0, 20)}」归一化后不足 ${MIN_QUOTE_CHARS} 字（与 eval.js 同口径）`);
                }
            }
        } else if (expect.quotes !== undefined) {
            errors.push(`${id}: quotes 必须是字符串数组`);
        }
        if (c.category !== undefined && c.category !== null && typeof c.category !== 'string') {
            errors.push(`${id}: category 必须是字符串`);
        }
    }
    return { ok: errors.length === 0, errors };
}

/**
 * 单题判分（确定性口径）。
 * @param p {question, material: string, expect: {keywords?, quotes?}}
 * @returns {pass, keywordHits, keywordTotal, quoteHits, quoteTotal, missing: string[]}
 *   pass = 所有期望要素全中（要素缺省的一侧不拖累）。
 */
export function gradeE2eCase({ question, material, expect = {} }) {
    if (typeof question !== 'string' || question.trim() === '') throw new Error('question 必填');
    const hay = normalizeForGrade(material ?? '');
    const missing = [];
    let keywordHits = 0;
    let keywordTotal = 0;
    for (const k of Array.isArray(expect.keywords) ? expect.keywords : []) {
        keywordTotal += 1;
        if (hay.includes(normalizeForGrade(k))) keywordHits += 1;
        else missing.push(`keyword:「${k}」`);
    }
    let quoteHits = 0;
    let quoteTotal = 0;
    for (const q of Array.isArray(expect.quotes) ? expect.quotes : []) {
        quoteTotal += 1;
        const nq = normalizeForGrade(q);
        if (nq.length < MIN_QUOTE_CHARS) { missing.push(`quote（太短）:「${q}」`); continue; }
        if (hay.includes(nq)) quoteHits += 1;
        else missing.push(`quote:「${q.slice(0, 30)}」`);
    }
    const total = keywordTotal + quoteTotal;
    return {
        pass: total > 0 && missing.length === 0,
        keywordHits, keywordTotal, quoteHits, quoteTotal,
        missing,
    };
}

/**
 * 全量汇总（与 scoreSuite 同形：逐要素口径的命中率比逐题通过率更细腻）。
 * @param graded [{item, grade}]
 */
export function scoreE2eSuite(graded) {
    const items = Array.isArray(graded) ? graded : [];
    const total = { cases: 0, passed: 0, keywordHits: 0, keywordTotal: 0, quoteHits: 0, quoteTotal: 0 };
    const byCategory = {};
    for (const { item, grade } of items) {
        const cat = String(item?.category ?? 'uncategorized');
        const b = byCategory[cat] ?? (byCategory[cat] = { cases: 0, passed: 0, keywordHits: 0, keywordTotal: 0, quoteHits: 0, quoteTotal: 0 });
        for (const t of [total, b]) {
            t.cases += 1;
            if (grade?.pass) t.passed += 1;
            t.keywordHits += Number(grade?.keywordHits) || 0;
            t.keywordTotal += Number(grade?.keywordTotal) || 0;
            t.quoteHits += Number(grade?.quoteHits) || 0;
            t.quoteTotal += Number(grade?.quoteTotal) || 0;
        }
    }
    const rate = (x, y) => (y === 0 ? null : x / y);
    return {
        cases: total.cases,
        passed: total.passed,
        passRate: rate(total.passed, total.cases),
        elementHitRate: rate(total.keywordHits + total.quoteHits, total.keywordTotal + total.quoteTotal),
        keywordHitRate: rate(total.keywordHits, total.keywordTotal),
        quoteHitRate: rate(total.quoteHits, total.quoteTotal),
        byCategory: Object.fromEntries(Object.entries(byCategory).map(([k, b]) => [k, {
            cases: b.cases, passed: b.passed, passRate: rate(b.passed, b.cases),
            elementHitRate: rate(b.keywordHits + b.quoteHits, b.keywordTotal + b.quoteTotal),
        }])),
    };
}

// ── 诚实回放 + 体检卫生（v0.22.0，借鉴 sleep 的两条测量纪律）────────────────
//
// ① 诚实 A/B（sleep replay）：「带记忆 vs 不带记忆」两臂回放，**两臂 prompt 必须
//    不同**才算了什么——同 prompt 跑出 0/0 要报「measured nothing」，不冒充
//    「无差异」；helps/hurts/ties 一行结论可跨轮次复核。
// ② 变更 vs 体检（sleep last_sleep ≠ last_attempt）：「最后一次**改**记忆」和
//    「最后一次**看**记忆」是两个事实，混成一个字段 = 十三夜静默装成健康库；
//    连续跳过计数 + 原因留痕，静默没跑不能装成健康。

/**
 * A/B 回放裁决（纯函数）。
 * @param p {
 *   withMemory,   带记忆臂 {pass: bool, note?}
 *   withoutMemory, 不带记忆臂 {pass: bool, note?}
 *   promptEqual,  两臂 prompt 是否**相同**（true = 没测任何东西）
 * }
 * @returns {verdict: 'helps'|'hurts'|'ties'|'measured-nothing', honest, note}
 *   verdict = 带记忆臂相对不带记忆臂的效果；promptEqual=true 时强制
 *   'measured-nothing'（honest=false）——两臂同 prompt 的差异不是记忆层的贡献。
 */
export function replayVerdict({ withMemory, withoutMemory, promptEqual = false } = {}) {
    const a = withMemory?.pass === true;
    const b = withoutMemory?.pass === true;
    if (promptEqual === true) {
        return { verdict: 'measured-nothing', honest: false, note: '两臂 prompt 相同——没测任何东西，报 0/0 是装样（要测差异两臂 prompt 必须不同）' };
    }
    if (a && !b) return { verdict: 'helps', honest: true, note: '带记忆全过、无记忆挂——记忆层挡掉了失败' };
    if (!a && b) return { verdict: 'hurts', honest: true, note: '带记忆反挂、无记忆过——记忆层在帮倒忙（查哪条注入在误导）' };
    return { verdict: 'ties', honest: true, note: a ? '两臂都过（记忆层无增量，可能该记忆不是这道题的关键）' : '两臂都挂（记忆层没接住，题本身或检索有问题）' };
}

/**
 * 体检卫生（纯函数）：「最后变更」与「最后体检」分列 + 连续跳过留痕。
 * @param p {
 *   lastChangeAt,    最后一次**写账本**的时点（缺省 null）
 *   lastHealthAt,    最后一次**体检/巡检**的时点（缺省 null）
 *   skipReason,      若最近一次体检被跳过：跳过原因（string）
 *   consecutiveSkips, 连续跳过计数（缺省 0）
 * }
 * @returns {healthy, note, lastChange, lastHealth, skipped}
 *   healthy = 最近一次体检**跑成了**（没跳过，且不落后于最后变更太久——
 *   具体「太久」由调用方判，这里只如实陈述四个事实）。
 */
export function healthHygiene({ lastChangeAt = null, lastHealthAt = null, skipReason = null, consecutiveSkips = 0 } = {}) {
    const skipped = skipReason !== null || consecutiveSkips > 0;
    const staleCheck = !skipped && lastHealthAt !== null && lastChangeAt !== null && lastChangeAt > lastHealthAt;
    const note = skipped
        ? `最后一次体检被跳过（${skipReason ?? '未知原因'}；连续 ${consecutiveSkips} 次）——静默没跑 ≠ 健康库，看 lastChange 对齐`
        : staleCheck
            ? '最后一次体检早于最后一次变更——变更后的账本还没被看，结论基于旧账'
            : '体检跟上变更节奏（最后体检不早于最后变更）';
    return { healthy: !skipped && !staleCheck, note, lastChange: lastChangeAt, lastHealth: lastHealthAt, skipped };
}

/**
 * LLM 裁判（opt-in）：给定材料 + 参考答案，判「材料足以支撑答案」与否。
 * 结论仅作参考列（不改变确定性判分）——裁判换模型/挂了，回归数字不漂。
 * @param chat     makeChatClient 产物
 * @param p        {question, material, reference}
 * @returns {ok, pass: boolean|null, verdict: string, reason}
 *   ok:false = 裁判不可用（调用方跳过 judge 列），不是题失败。
 */
export async function judgeE2eCase(chat, { question, material, reference }) {
    if (typeof chat !== 'function') throw new Error('judgeE2eCase：chat 必填（makeChatClient 产物）——LLM 裁判是 opt-in，默认关闭');
    const prompt = [
        '你是记忆系统评测的裁判。给你一个问题的期望答案、以及记忆系统当时提供给 agent 的全部材料。',
        '判断：仅凭这些材料，agent 能否给出与期望答案一致的回答？',
        '',
        `【问题】${question}`,
        `【期望答案】${reference}`,
        `【材料】\n${String(material ?? '').slice(0, 6000)}`,
        '',
        '输出且仅输出一个 JSON 对象：{"pass":true|false,"verdict":"一句话理由"}',
    ].join('\n');
    const res = await chat([{ role: 'user', content: prompt }], { temperature: 0, maxTokens: 300 });
    if (!res.ok) return { ok: false, pass: null, verdict: '', reason: res.reason };
    // 单对象回复：包一层数组复用既有解析器（围栏/前后废话容忍同一口径）
    const wrapped = parseLlmJsonArray(`[${res.content}]`);
    if (!wrapped.ok) {
        let obj = null;
        try { obj = JSON.parse(res.content.trim()); } catch { obj = null; }
        if (obj === null || typeof obj !== 'object' || typeof obj.pass !== 'boolean') {
            return { ok: false, pass: null, verdict: '', reason: `裁判回复无法解析为 {pass, verdict}：${res.content.slice(0, 120)}` };
        }
        return { ok: true, pass: obj.pass, verdict: String(obj.verdict ?? ''), reason: null };
    }
    const obj = wrapped.array[0];
    if (obj === null || typeof obj !== 'object' || typeof obj.pass !== 'boolean') {
        return { ok: false, pass: null, verdict: '', reason: '裁判回复缺少布尔 pass 字段' };
    }
    return { ok: true, pass: obj.pass, verdict: String(obj.verdict ?? ''), reason: null };
}
