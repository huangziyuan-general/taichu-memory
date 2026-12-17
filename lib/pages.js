// lib/pages.js — 常设问题页（standing pages：定义一次问题，答案随账本自动刷新）。
//
// 为什么：Hindsight 的 mental model / pages 是「给 bank 定义一个常设问题
// （『这个用户的偏好是什么』），系统后台写答案、随学习重写，agent 开 session
// 读一次 DB 就拿到一页已定论知识，不必每轮重新发现」。太初用**确定性纪律**做同一件事：
//
//   页 = 一个常设问题 + 一个**确定性配方**（recipe：从哪本账的哪些行取料）。
//   答案**不是存下来的旧文本，是读时现算的派生视图**——账本变了答案就变了，
//   没有「后台重写任务」可以挂掉、没有「答案与账本脱节」的可能。这比 Hindsight
//   的后台重写更硬：它的答案可能落后于 bank，你的答案永远与账本同刻。
//
// 纪律（与实体图/索引同一红线）：
//   ① **页是派生物**：standing-pages.json 只存「问题 + 配方」，答案渲染不落盘——
//      页文件删了重注册即得，永不参与一致性判定；
//   ② **配方确定性**：取料范围（entity/key/limit/时点）由代码执行，模型不碰；
//      LLM 拟稿（refreshPage）只改写**呈现**，不能改**取材**——拟稿明确标注
//      refreshedBy:'llm'，确定性行永远先于拟稿呈现，不信拟稿看确定性行即可；
//   ③ **页不是事实**：页是「截至第 N 轮的视图」，写进简报时标注视图属性，
//      与 abstractions 同一口径（归纳/视图不冒充事实）；
//   ④ 纯函数零 io：读时渲染收已加载的账本，持久化归调用方（store.js 纪律）。

import { factsDigest, latestFactRows } from './facts.js';
import { skillsDigest } from './skills.js';
import { abstractionDigest } from './consolidate.js';
import { resolveEntity } from './entities.js';

/**
 * 配方类型白名单。
 * scenario / persona = 记忆金字塔两层（对标 TencentDB L2 情景层 / L3 用户画像层）：
 *   scenario：同一 (entity, key) 跨场景值归并成一页（「该实体在此场景当前值是什么」）；
 *   persona：实体全当前事实 + 已落账抽象 = 跨会话画像（只聚合已落账内容，不新造）。
 */
export const PAGE_RECIPES = ['facts', 'skills', 'abstractions', 'mixed', 'scenario', 'persona'];

const str = (v) => (typeof v === 'string' ? v.trim() : '');

/**
 * 登记一个常设问题（新账本行；append-only，改名/换配方 = 新行，旧行可撤销）。
 *
 * @param pages 既有页行
 * @param p {question, recipe, note?}
 *   recipe 形状按 kind：
 *     facts:       { kind:'facts', entity?, keys?:[string], limit? }
 *     skills:      { kind:'skills', name?, limit? }
 *     abstractions:{ kind:'abstractions', limit? }
 *     mixed:       { kind:'mixed', entity?, limit? }（实体画像 + 该实体的技能与抽象）
 *     scenario:    { kind:'scenario', entity, keys?:[string], limit? }
 *                   （L2 场景层：该实体各键的当前值 + 最近一次改值记录，实体必填）
 *     persona:     { kind:'persona', entity, limit? }
 *                   （L3 画像层：实体全当前事实 + 提到该实体的已落账抽象，实体必填；
 *                   只聚合已落账内容，不新造事实）
 * @param ctx {turn, now}
 * @returns {pages, added}
 */
export function makePage(pages, p = {}, { turn, now } = {}) {
    if (!Array.isArray(pages)) throw new Error('pages 必须是数组');
    if (!Number.isInteger(turn) || turn < 1) throw new Error('turn 必须是正整数');
    if (typeof now !== 'string' || now === '') throw new Error('now 必填（ISO 时间戳）');
    const question = str(p.question);
    if (question === '') throw new Error('question 不能为空——常设问题必须一句话说清要回答什么');
    if (question.length > 120) throw new Error('question 最多 120 字——常设问题要能被一眼读懂');
    const recipe = p.recipe ?? {};
    if (recipe === null || typeof recipe !== 'object' || Array.isArray(recipe)) throw new Error('recipe 必须是对象');
    const kind = recipe.kind;
    if (!PAGE_RECIPES.includes(kind)) throw new Error(`recipe.kind 必须是 ${PAGE_RECIPES.join(' / ')}（收到「${String(kind)}」）`);
    if (kind === 'facts' || kind === 'mixed') {
        if (recipe.entity !== undefined && str(recipe.entity) === '') throw new Error('recipe.entity 给了就不能是空串');
        if (recipe.keys !== undefined && !Array.isArray(recipe.keys)) throw new Error('recipe.keys 必须是字符串数组');
    }
    if (kind === 'skills' && recipe.name !== undefined && str(recipe.name) === '') throw new Error('recipe.name 给了就不能是空串');
    if (kind === 'scenario' || kind === 'persona') {
        if (str(recipe.entity) === '') throw new Error(`${kind} 配方的 recipe.entity 必填——画像/场景页必须锚定一个实体，不锚实体的「画像」是空集`);
        if (kind === 'scenario' && recipe.keys !== undefined && !Array.isArray(recipe.keys)) throw new Error('recipe.keys 必须是字符串数组');
    }
    const limit = recipe.limit === undefined ? 8 : Number(recipe.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('recipe.limit 必须是 1-50 的整数');
    const id = (() => {
        let max = 0;
        for (const r of pages) {
            const m = /^PG(\d+)$/.exec(String(r?.id ?? ''));
            if (m) max = Math.max(max, Number(m[1]));
        }
        return `PG${max + 1}`;
    })();
    const row = {
        id,
        question,
        recipe: { kind, limit, ...(str(recipe.entity) ? { entity: str(recipe.entity) } : {}), ...(Array.isArray(recipe.keys) ? { keys: recipe.keys.map(String) } : {}), ...(kind === 'skills' && str(recipe.name) ? { name: str(recipe.name) } : {}) },
        note: str(p.note),
        turn,
        ts: now,
    };
    return { pages: [...pages, row], added: [row] };
}

/**
 * 渲染一页（读时现算——页的答案永远与账本同刻，不存在「后台重写」的滞后）。
 *
 * @param page   makePage 产物（含 recipe）
 * @param p {facts, skills, abstractions, currentTurn?} 已加载的账本（撤销过滤后）
 * @returns {id, question, asOf, lines: string[], factsUsed: number}
 *   lines 是**确定性答案行**；asOf = 渲染时点的轮号（读账本截至 currentTurn）
 */
export function renderPage(page, { facts = [], skills = [], abstractions = [], currentTurn = null, aliasRows = [] } = {}) {
    const r = page?.recipe;
    if (r === undefined || r === null) throw new Error('页缺 recipe——派生视图必须说清从哪取料');
    const upTo = Number.isInteger(currentTurn) ? currentTurn : null;
    const limit = Number(r.limit) || 8;
    // 页配方 entity 过别名归一（v0.27.0）：配方登记「user」也要能匹配到账本规范名「用户」——
    // taichu_facts/brief 的取料都走 resolveEntity，页面不归一就会漏取（别名两侧各看半个世界）。
    // 无别名登记时 resolveEntity 是恒等映射（零变化）。
    const entity = (r.entity !== undefined && r.entity !== null && r.entity !== '')
        ? resolveEntity(r.entity, aliasRows)
        : r.entity;
    const lines = [];
    let factsUsed = 0;

    if (r.kind === 'facts') {
        const latest = [...latestFactRows(facts, { upTo }).values()].map(({ f }) => f);
        const rows = latest
            .filter((f) => (entity ? f.entity === entity : true))
            .filter((f) => (Array.isArray(r.keys) && r.keys.length > 0 ? r.keys.includes(f.key) : true))
            .slice(0, limit);
        factsUsed = rows.length;
        lines.push(...(rows.length > 0 ? rows.map((f) => `${f.entity}·${f.key}=${f.value}（第${f.turn ?? '?'}轮）`) : ['（账本里还没有该范围的事实）']));
    } else if (r.kind === 'skills') {
        const rows = (r.name ? (skills ?? []).filter((s) => s.name === r.name) : (skills ?? [])).slice(0, limit);
        const byName = new Map();
        for (const s of rows) byName.set(s.name, s); // 账本按时间线升序，后写胜 = 最新版
        const latest = [...byName.values()];
        factsUsed = 0;
        lines.push(...(latest.length > 0
            ? latest.map((s) => `${s.name}（${s.successCount}/${s.uses} 成功）：${s.goal}`)
            : ['（还没有该技能的执行史）']));
    } else if (r.kind === 'abstractions') {
        const rows = (abstractions ?? []).slice(0, limit);
        lines.push(...(rows.length > 0 ? rows.map((a) => `[${a.kind}] ${a.text}`) : ['（还没有巩固抽象——先看确定性候选再归纳）']));
    } else if (r.kind === 'mixed') {
        const latest = [...latestFactRows(facts, { upTo }).values()].map(({ f }) => f)
            .filter((f) => (entity ? f.entity === entity : true)).slice(0, limit);
        factsUsed = latest.length;
        lines.push(...(latest.length > 0 ? latest.map((f) => `· ${f.entity}·${f.key}=${f.value}（第${f.turn ?? '?'}轮）`) : ['（账本里还没有该范围的事实）']));
        const relSkills = skillsDigest(skills, { limit: Math.min(3, limit) }).filter((l) => entity ? l.includes(entity) : true);
        if (relSkills.length > 0) lines.push(`技能：${relSkills.join('；')}`);
        const relAbs = abstractionDigest(abstractions, { limit: Math.min(3, limit) }).filter((l) => entity ? l.includes(entity) : true);
        if (relAbs.length > 0) lines.push(`归纳：${relAbs.join('；')}`);
    } else if (r.kind === 'scenario') {
        // L2 场景层：该实体各键的**当前值** + 最近一次改值记录（跨场景归并）。
        // 取料 = latestFactRows 按实体过滤（keys 可选），每键一行「键=当前值（第N轮）」；
        // 改值行 = 该键历史上值发生变化的最早一次（append-only 时间线，不猜不补）。
        const latest = [...latestFactRows(facts, { upTo }).values()].map(({ f }) => f)
            .filter((f) => f.entity === entity)
            .filter((f) => (Array.isArray(r.keys) && r.keys.length > 0 ? r.keys.includes(f.key) : true));
        factsUsed = latest.length;
        const byKey = new Map();
        for (const f of latest) byKey.set(f.key, f);
        const keys = [...byKey.keys()].slice(0, limit);
        lines.push(...(keys.length > 0
            ? keys.map((k) => {
                const f = byKey.get(k);
                return `· ${k}=${f.value}（第${f.turn ?? '?'}轮起）`;
            })
            : ['（账本里还没有该实体的事实——场景页暂无可归并的键）']));
    } else if (r.kind === 'persona') {
        // L3 画像层：实体全当前事实（聚合，不新造）+ 提到该实体的已落账抽象。
        // 与 mixed 的差别：mixed 是「画像 + 技能 + 抽象」三块拼页；persona 只做
        // 「该实体截至本时点的完整确定性画像」——跨会话画像，抽象只收 entity 命中
        // 的已落账行（covers 可回核），视图不冒充事实。
        const latest = [...latestFactRows(facts, { upTo }).values()].map(({ f }) => f)
            .filter((f) => f.entity === entity).slice(0, limit);
        factsUsed = latest.length;
        lines.push(...(latest.length > 0
            ? latest.map((f) => `· ${f.key}=${f.value}（第${f.turn ?? '?'}轮起）`)
            : ['（账本里还没有该实体的事实——画像页暂无可聚合内容）']));
        const relAbs = (abstractions ?? [])
            .filter((a) => a.entity === entity || String(a.text ?? '').includes(entity))
            .slice(0, Math.min(3, limit));
        for (const a of relAbs) lines.push(`归纳：[${a.kind}] ${a.text}（已落账，非新造）`);
    } else {
        throw new Error(`未知配方类型：${r.kind}`);
    }

    return {
        id: page.id,
        question: page.question,
        asOf: upTo,
        lines,
        factsUsed,
    };
}

/**
 * LLM 拟稿（opt-in，与语义层同一出网纪律）：把确定性答案行交给 LLM 改写成一段
 * 「人话」呈现。**只改呈现，不改取材**——模型看到的材料就是 renderPage 的行，
 * 它不能引入材料外的事实（提示词约束 + 呈现层显式标注 refreshedBy，读侧永远
 * 把确定性行放在拟稿前面：不信拟稿看行）。
 *
 * @param chat makeChatClient 产物（不传 = 不调用，直接返回确定性结果——默认零模型）
 * @returns {id, question, asOf, lines, prose?: string, refreshedBy?: 'llm', reason?}
 *   prose 缺失 = 未拟稿或拟稿失败（reason 如实报），lines 永远在。
 */
export async function refreshPage(chat, page, p = {}) {
    const rendered = renderPage(page, p);
    if (typeof chat !== 'function') return rendered; // 默认零模型：确定性行即答案
    const material = rendered.lines.map((l) => `  ${l}`).join('\n');
    const res = await chat([
        { role: 'system', content: '你是记忆系统的答案呈现器。把给定的账本行改写成一段简洁的中文回答（不超过 120 字）。只许用材料里出现的信息，不得补充材料外的内容；材料不足的方面明说「账本暂无记录」。' },
        { role: 'user', content: `【常设问题】${rendered.question}\n【账本行（截至第${rendered.asOf ?? '?'}轮）】\n${material}` },
    ], { temperature: 0, maxTokens: 300 });
    if (!res.ok) return { ...rendered, reason: `LLM 拟稿失败（确定性行仍可用）：${res.reason}`, usage: res.usage ?? null };
    return { ...rendered, prose: String(res.content).trim(), refreshedBy: 'llm', usage: res.usage ?? null };
}

/** 简报段：把一页塞进上下文（视图属性标注，不冒充事实）。 */
export function pageDigest(rendered, { label = '' } = {}) {
    const head = label ? `${label}：` : '';
    const body = rendered.prose !== undefined
        ? `页「${rendered.question}」：${rendered.prose}（LLM 拟稿，取材见下）`
        : `页「${rendered.question}」（截至第${rendered.asOf ?? '?'}轮的视图，非事实本身）`;
    return [`${head}${body}`, ...rendered.lines.map((l) => `  ${l}`)];
}
