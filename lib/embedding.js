// lib/embedding.js — 向量召回的 opt-in 配件（embedding 开启时才参与）。
//
// 设计纪律（与 recall.js 三红线同源）：
//   ① **向量也是派生物**：真相是账本 + 来源文本，向量只是检索附件——清掉重嵌即得，
//      永不参与一致性判定。embedding 出错一律降级词法，绝不半开半坏。
//   ② **零依赖**：不引任何 SDK，Node 22+ 内置 fetch 直打 OpenAI 兼容 /embeddings。
//      依赖红线在 opt-in 配件上更要守住——「想试向量」不该让纯库用户多装一个包。
//   ③ **默认关闭、显式开启**：embedding 是「拿隐私换召回」的动作（文本要出网），
//      必须用户亲手配 baseUrl/model/apiKey 才生效。静默外发是背叛。
//
// 融合口径：RRF（Reciprocal Rank Fusion，k=60 经典值）。选它而不是加权分数：
//   bm25 分数与余弦相似度量纲不可通约，加权权重没法讲道理；RRF 只用排名，零参数、
//   可单测、换 embedding 模型不用重调。

/** RRF 常数：排名 r 的贡献是 1/(k+r)。60 是论文原值，实测稳健。 */
export const RRF_K = 60;

/**
 * 归一 OpenAI 兼容 usage 为 {promptTokens, completionTokens, totalTokens}。
 * embedding 没有 completion，恒 null；字段缺失/非对象 → null。
 */
function normalizeUsage(u) {
    if (!u || typeof u !== 'object') return null;
    const p = u.prompt_tokens;
    const t = u.total_tokens;
    if (p === undefined && t === undefined) return null;
    return { promptTokens: p ?? null, completionTokens: null, totalTokens: t ?? null };
}

/**
 * 累加 usage：有就加、全 null 才 null——一批缺 usage 不清零另一批的已知数。
 */
function mergeUsage(acc, u) {
    if (u === null) return acc;
    if (acc === null) return u;
    return {
        promptTokens: (acc.promptTokens ?? 0) + (u.promptTokens ?? 0),
        completionTokens: null,
        totalTokens: (acc.totalTokens ?? 0) + (u.totalTokens ?? 0),
    };
}

/** 余弦相似度。零向量（模长 0）返回 0——空向量不参与排序，也不炸。 */
export function cosine(a, b) {
    if (!(a instanceof Float32Array) || !(b instanceof Float32Array)) throw new Error('cosine 只接受 Float32Array');
    if (a.length !== b.length) throw new Error(`向量维度不一致：${a.length} vs ${b.length}`);
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < a.length; i += 1) {
        dot += a[i] * b[i];
        na += a[i] * a[i];
        nb += b[i] * b[i];
    }
    if (na === 0 || nb === 0) return 0;
    return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * RRF 排名融合（纯函数）。
 * @param rankLists 若干「按好→差排好的 key 数组」（词法榜、向量榜……）
 * @returns [{key, score}] 按 RRF 分数降序；并列时按首次出现顺序稳定排。
 *   只在某一榜出现的候选照样得分——这正是向量救词法盲区的机制。
 */
export function fuseRanks(rankLists, { k = RRF_K } = {}) {
    const scores = new Map();
    const firstSeen = new Map();
    for (const list of rankLists) {
        (list ?? []).forEach((key, i) => {
            const s = 1 / (k + i + 1); // rank 从 1 起
            scores.set(key, (scores.get(key) ?? 0) + s);
            if (!firstSeen.has(key)) firstSeen.set(key, firstSeen.size);
        });
    }
    return [...scores.entries()]
        .map(([key, score]) => ({ key, score }))
        .sort((x, y) => y.score - x.score || firstSeen.get(x.key) - firstSeen.get(y.key));
}

/**
 * 造一个 embedder（OpenAI 兼容 /embeddings 客户端）。
 * @param opts.baseUrl   如 https://api.openai.com/v1（结尾斜杠容忍）
 * @param opts.apiKey    Bearer token
 * @param opts.model     embedding 模型名
 * @param opts.batch     单次请求最多几条文本（默认 32）
 * @param opts.fetchImpl 可注入 fetch（测试用 mock）；缺省用全局 fetch
 * @returns async (texts: string[]) => {ok, vectors: Float32Array[]|null, reason}
 *   失败时 ok:false 且 vectors 为 null——调用方降级词法，绝不返回半份向量。
 */
export function makeEmbedder({ baseUrl, apiKey, model, batch = 32, timeoutMs = 30000, fetchImpl = null } = {}) {
    if (typeof baseUrl !== 'string' || baseUrl.trim() === '') throw new Error('embedding baseUrl 必填（OpenAI 兼容根路径，如 https://api.openai.com/v1）');
    if (typeof model !== 'string' || model.trim() === '') throw new Error('embedding model 必填');
    const base = baseUrl.trim().replace(/\/+$/, '');
    const url = `${base}/embeddings`;
    const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch;

    async function callBatch(texts) {
        const res = await doFetch(url, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                ...(typeof apiKey === 'string' && apiKey.trim() !== '' ? { authorization: `Bearer ${apiKey.trim()}` } : {}),
            },
            body: JSON.stringify({ model: model.trim(), input: texts }),
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
            const body = await res.text().catch(() => '');
            throw new Error(`embeddings HTTP ${res.status}${body ? `：${body.slice(0, 200)}` : ''}`);
        }
        const json = await res.json();
        const data = json?.data;
        if (!Array.isArray(data) || data.length !== texts.length) {
            throw new Error(`embeddings 响应异常：期望 ${texts.length} 条向量，收到 ${Array.isArray(data) ? data.length : '非数组'}`);
        }
        const out = new Array(texts.length);
        for (const item of data) {
            const idx = Number(item?.index);
            const vec = item?.embedding;
            if (!Number.isInteger(idx) || idx < 0 || idx >= texts.length || !Array.isArray(vec)) {
                throw new Error('embeddings 响应缺 index/embedding 字段（OpenAI 兼容格式）');
            }
            out[idx] = Float32Array.from(vec);
        }
        return { vectors: out, usage: normalizeUsage(json?.usage) };
    }

    return async function embed(texts) {
        const list = (texts ?? []).map((t) => String(t ?? ''));
        if (list.some((t) => t.trim() === '')) return { ok: false, vectors: null, reason: 'embed 收到空文本', usage: null };
        if (list.length === 0) return { ok: true, vectors: [], usage: { promptTokens: 0, completionTokens: null, totalTokens: 0 } };
        const vectors = [];
        let usage = null;
        try {
            for (let i = 0; i < list.length; i += batch) {
                const r = await callBatch(list.slice(i, i + batch));
                vectors.push(...r.vectors);
                usage = mergeUsage(usage, r.usage);
            }
        } catch (e) {
            return { ok: false, vectors: null, reason: `embedding 失败：${e.message}`, usage: null };
        }
        return { ok: true, vectors, usage };
    };
}
