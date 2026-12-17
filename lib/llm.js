// lib/llm.js — LLM 语义层（opt-in 配件，与 embedding 同一出网纪律）。
//
// 为什么：太初的内核零模型可判定，但语义层（抽得更准的候选、抽象草稿）靠宿主 LLM。
// 这个模块是「把 LLM 接回来」的唯一出网口子：
//   ① **默认关闭、显式开启**：不配 baseUrl/model 时一切行为与零模型版完全一致；
//   ② **LLM 只负责「捞得准」**：它的产物一律进候选池 / 草稿，仍过证据闸，
//      绝不直接落账——治理红线不在语义层放宽；
//   ③ **零依赖**：Node 22+ 内置 fetch 直打 OpenAI 兼容 /chat/completions，
//      不引任何 SDK；失败一律降级（ok:false + reason），绝不半开半坏。

/**
 * 造一个 chat 客户端（OpenAI 兼容 /chat/completions）。
 * @param opts.baseUrl   如 https://api.openai.com/v1
 * @param opts.apiKey    Bearer token（可空：本地端点不需要鉴权）
 * @param opts.model     模型名
 * @param opts.timeoutMs 请求超时（默认 60s——LLM 比 embedding 慢）
 * @param opts.fetchImpl 可注入 fetch（测试用 mock）
 * @returns async (messages, extra = {}) => {ok, content: string|null, reason: string|null, usage}
 *   失败时 ok:false 且 content 为 null——调用方降级确定性路径，不静默吞。
 *   usage = {promptTokens, completionTokens, totalTokens}（OpenAI 兼容 usage 归一，
 *   字段缺失/非对象 → null；失败路径一律 null）——token 消耗可观测，不白烧。
 */
export function makeChatClient({ baseUrl, apiKey = '', model, timeoutMs = 60000, fetchImpl = null } = {}) {
    if (typeof baseUrl !== 'string' || baseUrl.trim() === '') throw new Error('llm baseUrl 必填（OpenAI 兼容根路径，如 https://api.openai.com/v1）');
    if (typeof model !== 'string' || model.trim() === '') throw new Error('llm model 必填');
    const url = `${baseUrl.trim().replace(/\/+$/, '')}/chat/completions`;
    const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch;

    // OpenAI 兼容 usage 归一：prompt_tokens/completion_tokens/total_tokens → 驼峰；
    // 单字段非有限数字 → null（能取多少取多少，不猜）。非对象（含 null/数组）→ null。
    const normalizeUsage = (u) => {
        if (u === null || typeof u !== 'object' || Array.isArray(u)) return null;
        const pick = (k) => (Number.isFinite(u[k]) ? u[k] : null);
        return { promptTokens: pick('prompt_tokens'), completionTokens: pick('completion_tokens'), totalTokens: pick('total_tokens') };
    };
    const fail = (reason) => ({ ok: false, content: null, reason, usage: null });

    return async function chat(messages, { temperature = 0, maxTokens = null } = {}) {
        if (!Array.isArray(messages) || messages.length === 0) {
            return fail('messages 不能为空');
        }
        for (const m of messages) {
            if (m === null || typeof m !== 'object' || !['system', 'user', 'assistant'].includes(m.role)
                || typeof m.content !== 'string') {
                return fail('messages 元素必须是 {role, content: string}');
            }
        }
        const body = {
            model: model.trim(),
            messages,
            temperature,
            ...(maxTokens !== null && Number.isInteger(maxTokens) ? { max_tokens: maxTokens } : {}),
        };
        let res;
        try {
            res = await doFetch(url, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    ...(typeof apiKey === 'string' && apiKey.trim() !== '' ? { authorization: `Bearer ${apiKey.trim()}` } : {}),
                },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(timeoutMs),
            });
        } catch (e) {
            return fail(`chat 请求失败：${e?.message ?? e}`);
        }
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            return fail(`chat HTTP ${res.status}${text ? `：${text.slice(0, 200)}` : ''}`);
        }
        let json;
        try {
            json = await res.json();
        } catch (e) {
            return fail(`chat 响应不是 JSON：${e?.message ?? e}`);
        }
        const content = json?.choices?.[0]?.message?.content;
        if (typeof content !== 'string' || content.trim() === '') {
            return fail('chat 响应缺 choices[0].message.content');
        }
        return { ok: true, content, reason: null, usage: normalizeUsage(json?.usage) };
    };
}

/**
 * 从 LLM 回复里解析 JSON 数组（容忍 ```json 围栏与前后废话）。
 * 解析失败 → {ok:false, reason}——调用方降级，不猜。
 */
export function parseLlmJsonArray(content) {
    let s = String(content ?? '').trim();
    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/u.exec(s);
    if (fence !== null) s = fence[1].trim();
    // 模型偶尔在数组前后加解释：从第一个 [ 到最后一个 ] 截取
    const lo = s.indexOf('[');
    const hi = s.lastIndexOf(']');
    if (lo < 0 || hi < lo) return { ok: false, array: null, reason: '回复里找不到 JSON 数组' };
    try {
        const parsed = JSON.parse(s.slice(lo, hi + 1));
        if (!Array.isArray(parsed)) return { ok: false, array: null, reason: '顶层不是 JSON 数组' };
        return { ok: true, array: parsed, reason: null };
    } catch (e) {
        return { ok: false, array: null, reason: `JSON 解析失败：${e?.message ?? e}` };
    }
}
