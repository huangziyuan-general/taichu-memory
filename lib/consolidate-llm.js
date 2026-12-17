// lib/consolidate-llm.js — 巩固抽象的 LLM 拟稿（opt-in 配件）。
//
// 为什么：consolidate.js 的确定性候选只说「这里值得归纳」（同键变更 ≥3 次、实体 ≥3 键），
// 抽象文本要人/模型自己写。LLM 拟稿补齐这一环：给候选，产出一句话结论 + 归纳类型。
//
// 三条红线（与 candidates / facts 同一纪律）：
//   ① **LLM 只写 text 与 kind**：covers / evidence 由代码从候选与事实行**确定性绑定**
//      （rowId、逐字引文），模型没有机会编造前提或引文——它只能决定「怎么概括」，
//      不能决定「依据什么概括」。
//   ② **产物是 applyAbstractions 的输入，不是账本行**：仍走 covers 必须已落账、
//      禁未来前提、证据闸逐字回核的完整通道——拟稿再好，前提失效照样被代码判 stale。
//   ③ **默认关闭**：不传 chat 客户端时本模块不参与。
//
// 闭环因此是：确定性候选（零模型）→ LLM 拟稿（opt-in）→ applyAbstractions 代码闸 → 人确认。

import { parseLlmJsonArray } from './llm.js';

const SYSTEM = [
    '你是记忆系统的归纳器。给你一组「值得归纳的候选」（同键反复变更 / 某实体画像够厚）及其前提事实，',
    '为每个候选写一条一句话归纳。输出且仅输出一个 JSON 数组，每个元素：',
    '{"id":"<候选 id>","kind":"summary|pattern|preference","text":"<一句话，独立可读，标注规律而非罗列>"}',
    'kind 判据：pattern=「某事总在变/反复发生」；summary=「某实体的当前画像」；preference=「某人偏好/约定」。',
    'text 必须概括规律，不许把前提事实原样抄一遍；没有可归纳的就输出空数组 []。',
].join('\n');

/** 把候选与其前提事实渲染成给 LLM 的材料（确定性，不含模型自由发挥空间）。 */
function renderCandidate(c, factsById) {
    const premises = c.covers.map((rowId) => {
        const f = factsById.get(rowId);
        if (f === undefined) return null;
        return `${rowId}: ${f.entity}·${f.key}=${f.value}（第${f.turn ?? '?'}轮${f.evidence?.quote ? `，证据「${f.evidence.quote}」` : ''}）`;
    }).filter(Boolean);
    return `${c.id}（${c.kind}${c.entity ? `·${c.entity}` : ''}）：${c.text}\n  前提：\n${premises.map((s) => `  - ${s}`).join('\n')}`;
}

/**
 * 为确定性巩固候选拟稿。
 *
 * @param chat       makeChatClient 产物
 * @param candidates consolidationCandidates 的产物（每个带 id / kind / covers / reason）
 * @param facts      事实账本（用于把 covers 行渲染成材料、并取证据引文）
 * @param opts       {max?: 一次拟几条（默认 6）}
 * @returns {ok, drafts, reason}
 *   drafts = applyAbstractions 可直接接受的输入：
 *   [{kind, text, entity?, covers, evidence:[{source,quote}], confidence?}]
 *   covers/evidence 由代码确定性绑定：covers = 候选的 covers（须全部已落账），
 *   evidence = covers 行各自的 quote 类证据（asserted 行没有引文则整体降级，drafts 置空并给 reason）。
 */
export async function draftAbstractions(chat, candidates, facts, { max = 6 } = {}) {
    const list = (Array.isArray(candidates) ? candidates : []).slice(0, Math.max(1, Number(max) || 6));
    if (list.length === 0) return { ok: true, drafts: [], reason: null };
    const factsById = new Map((Array.isArray(facts) ? facts : []).filter((f) => typeof f?.rowId === 'string' && f.rowId !== '').map((f) => [f.rowId, f]));
    const material = list.map((c) => renderCandidate(c, factsById)).join('\n\n');
    const res = await chat([
        { role: 'system', content: SYSTEM },
        { role: 'user', content: material },
    ], { temperature: 0, maxTokens: 1000 });
    if (!res.ok) return { ok: false, drafts: [], reason: res.reason };
    const parsed = parseLlmJsonArray(res.content);
    if (!parsed.ok) return { ok: false, drafts: [], reason: parsed.reason };
    const drafts = [];
    const seen = new Map(parsed.array.map((d) => [String(d?.id ?? ''), d]));
    for (const c of list) {
        const d = seen.get(c.id);
        if (d === undefined) continue; // 候选没被拟到：不猜，留给人/下轮
        const kind = ['summary', 'pattern', 'preference'].includes(d.kind) ? d.kind : c.kind;
        const text = String(d.text ?? '').trim();
        if (text.length < 4) continue;
        // covers 确定性绑定：只用候选自己的 covers（模型不能扩大/缩窄前提）
        const covers = c.covers;
        // evidence 确定性绑定：covers 行里 quote 类证据逐字取来；没有任何引文 → 这条候选放弃拟稿
        const evidence = [];
        for (const rowId of covers) {
            const f = factsById.get(rowId);
            if (f === undefined || f.evidence?.kind === 'asserted') continue;
            if (typeof f.evidence?.source === 'string' && typeof f.evidence?.quote === 'string' && f.evidence.quote.trim() !== '') {
                evidence.push({ source: f.evidence.source, quote: f.evidence.quote });
            }
        }
        if (evidence.length === 0) continue;
        drafts.push({
            kind, text,
            ...(typeof c.entity === 'string' && c.entity !== '' ? { entity: c.entity } : {}),
            covers,
            evidence,
            note: `LLM 拟稿（${c.reason ?? c.id}）——covers/evidence 由代码绑定，text 出 LLM`,
        });
    }
    return { ok: true, drafts, reason: null };
}
