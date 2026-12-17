// lib/semantic-extract.js — 语义抽取（opt-in LLM 配件，零模型内核的「捞得更准」补强）。
//
// 为什么：auto-propose 的确定性抽取靠触发词/第一人称+情态词，实体推断只落到
// 「用户/团队/系统」几个桶——覆盖不了「把 K8s 的副本数调到 8」这类没有触发词、
// 实体键又不稳定的句子。语义层把 LLM 请回来做「抽得准」，但三条红线一条不动：
//   ① **LLM 只产候选，不直接落账**：输出是候选池形状的 proposal，仍进 pending、
//      仍逐字过证据闸、仍等人 accept——治理通道与确定性抽取完全同一条。
//   ② **quote 必须回原文**：提示词强制 LLM 摘原句（逐字，不转述），证据闸在
//      addCandidates 侧再核一次——LLM 编的 quote 过不了闸就被丢，不会进池。
//   ③ **默认关闭**：不配 chat 客户端时本模块根本不参与（调用方不传就不调）。
//
// 与 auto-propose 的分工：确定性抽取零 token、永远可用；语义抽取花 token、覆盖
// 更广。两者产物都是候选池行，接受口径一致——语义抽取是「捞得更多」，不是「绕过闸」。

import { parseLlmJsonArray } from './llm.js';

const SYSTEM = [
    '你是记忆系统的语义抽取器。给你一段对话或文档，找出「值得长期记住的世界状态」。',
    '只抽**事实/约定/偏好**，不抽任务指令、不抽疑问句、不抽对模型下指令的句子。',
    '输出且仅输出一个 JSON 数组（不要 ``` 围栏、不要解释文字），每个元素：',
    '{"kind":"fact","entity":"<稳定实体名，如 用户/团队/系统/某产品>","key":"<稳定属性键>","value":"<状态值>","quote":"<从原文逐字摘录的原句，不许改写>"}',
    '或 {"kind":"alias","alias":"<某实体的别名/缩写>","canonical":"<规范名>","quote":"<原文逐字摘录>"}。',
    'quote 必须是原文里的原句（允许忽略空白的逐字一致），这是证据闸校验的依据——编造的 quote 会被拒。',
    '没有值得抽的就输出空数组 []。',
].join('\n');

/**
 * 从原文抽候选（LLM 语义层，opt-in）。
 *
 * @param chat       makeChatClient 产物：(messages, extra?) => {ok, content, reason}
 * @param text       要抽的原文（真人消息 / 文档）
 * @param opts.source  证据来源名（进候选池 evidence.source，与 quote 同口径）
 * @param opts.max     一次最多抽几条（默认 4，小步确认不刷屏）
 * @returns {ok, proposals, reason}
 *   ok:false 时 proposals 为空——调用方降级确定性抽取，不静默吞。
 *   proposals 是**未进池**的候选（带 kind/entity/key/value/quote/source），
 *   交 addCandidates 走与 propose 同一条证据闸 + 时钟通道。
 */
export async function extractSemantic(chat, text, { source = '会话', max = 4 } = {}) {
    const body = String(text ?? '').trim();
    if (body === '') return { ok: true, proposals: [], reason: null, usage: null };
    const res = await chat([
        { role: 'system', content: SYSTEM },
        { role: 'user', content: body },
    ], { temperature: 0, maxTokens: 800 });
    if (!res.ok) return { ok: false, proposals: [], reason: res.reason, usage: res.usage ?? null };
    const parsed = parseLlmJsonArray(res.content);
    if (!parsed.ok) return { ok: false, proposals: [], reason: parsed.reason, usage: res.usage ?? null };
    const out = [];
    const seen = new Set();
    for (const p of parsed.array) {
        if (out.length >= max) break;
        const q = String(p?.quote ?? '').trim();
        if (q.length < 4) continue; // 证据闸最低线（与 facts 同口径：4 字以下不是证据）
        const kind = p.kind === 'alias' ? 'alias' : 'fact';
        if (kind === 'fact') {
            const entity = String(p.entity ?? '').trim();
            const key = String(p.key ?? '').trim();
            const value = String(p.value ?? '').trim();
            if (entity === '' || key === '' || value === '') continue;
            const fp = `fact\u0000${entity}\u0000${key}\u0000${value}`;
            if (seen.has(fp)) continue;
            seen.add(fp);
            out.push({ kind, entity, key, value, quote: q, source });
        } else {
            const alias = String(p.alias ?? '').trim();
            const canonical = String(p.canonical ?? '').trim();
            if (alias === '' || canonical === '' || alias === canonical) continue;
            const fp = `alias\u0000${alias}\u0000${canonical}`;
            if (seen.has(fp)) continue;
            seen.add(fp);
            out.push({ kind, alias, canonical, quote: q, source });
        }
    }
    return { ok: true, proposals: out, reason: null, usage: res.usage ?? null };
}

/** 提示词与常量随包导出，便于宿主自定义抽取口径。 */
export { SYSTEM as SEMANTIC_EXTRACT_SYSTEM };
