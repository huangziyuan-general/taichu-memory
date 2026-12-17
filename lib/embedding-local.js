// lib/embedding-local.js — 本地 ONNX embedding（opt-in 配件，第二档向量源）。
//
// 为什么：太初的向量召回是 opt-in 且必须连外部 OpenAI 兼容端点（文本出网）。
// 「local-first」定位下这是个硬伤——MemPalace 用本地 ONNX 模型做到「96.6% R@5
// 零 API 调用」。本模块补上中间档：**本地 ONNX 模型（onnxruntime-node + 小模型
// 权重），不配外部 API，文本不出网**。
//
// 三档向量源（与词法检索的组合关系）：
//   词法 FTS5（默认，永远可用）
//   + 本地 ONNX（本模块，opt-in：npm i -D onnxruntime-node，权重本地文件）
//   + 远程 OpenAI 兼容 API（embedding.js，opt-in：文本出网）
// 三档共用 syncVectors / hybridSearch（同一 RRF 融合），换档只换 embedFn。
//
// 纪律（与 embedding.js 同一出网口径）：
//   ① **opt-in、缺席即降级**：onnxruntime-node 未安装 → loadLocalEmbedder 返回
//      {ok:false}，调用方降级词法（零依赖内核不被本地配件绑架）；
//   ② **零出网**：权重是本地文件路径，推理在本进程内跑——「本地档」与「远程档」
//      的分界线就是「文本有没有离开机器」；
//   ③ **纯函数工厂**：makeLocalEmbedder 产物与 makeEmbedder 同形（(texts) =>
//      {ok, vectors: Float32Array[], reason}），syncVectors/hybridSearch 零改动直接用。

/**
 * 造一个本地 ONNX embedder（与 makeEmbedder 同形的 embed 函数）。
 *
 * @param opts.modelPath   本地 .onnx 权重文件路径（必填）
 * @param opts.dim         模型输出维度（如 all-MiniLM-L6-v2 = 384）
 * @param opts.normalize   输出是否 L2 归一（默认 true：余弦检索需要）
 * @param opts.tokenizer   (text: string) => number[] 分词器（必填——ONNX 模型只吃
 *                         整数 id 序列，分词归调用方；缺省给一个「取 Unicode 码点」
 *                         的粗分词，对 MiniLM 这类 BERT 系模型调用方应换真 tokenizer）
 * @returns async (texts: string[]) => {ok, vectors, reason}
 *   与 makeEmbedder 完全同形——syncVectors / vecSearch / hybridSearch 直接接。
 */
export async function makeLocalEmbedder({ modelPath, dim, normalize = true, tokenizer = null } = {}) {
    if (typeof modelPath !== 'string' || modelPath.trim() === '') throw new Error('本地 embedding 需要 modelPath（.onnx 权重文件）');
    let ort;
    try {
        // 动态 import：onnxruntime-node 是可选配件，缺席（未 npm i）不炸内核
        ort = await import('onnxruntime-node');
    } catch {
        return {
            ok: false,
            embed: null,
            reason: 'onnxruntime-node 未安装（npm i -D onnxruntime-node）——本地 embedding 缺席，检索降级纯词法',
        };
    }
    if (dim === undefined || dim === null) throw new Error('dim 必填（模型输出维度，如 384）');
    const model = await ort.InferenceSession.create(modelPath);

    // 粗分词兜底：没有真 tokenizer 时用码点（BERT 系模型会失准，调用方自负责换）
    const tokenOf = typeof tokenizer === 'function'
        ? tokenizer
        : (text) => Array.from(String(text ?? '').slice(0, 512)).map((ch) => ch.charCodeAt(0));

    const doEmbed = async (texts) => {
        const list = (texts ?? []).map((t) => String(t ?? ''));
        if (list.some((t) => t.trim() === '')) return { ok: false, vectors: null, reason: 'embed 收到空文本' };
        if (list.length === 0) return { ok: true, vectors: [] };
        // 本地模型一次喂一条（ONNX 动态 batch 各模型行为不一，逐条最稳）
        const vectors = [];
        for (const t of list) {
            const ids = tokenOf(t).slice(0, 512);
            if (ids.length === 0) return { ok: false, vectors: null, reason: `分词为空：「${t.slice(0, 20)}」` };
            const inputName = model.inputNames[0] ?? 'input_ids';
            const inputTensor = new ort.Tensor('int64', BigInt64Array.from(ids, (n) => BigInt(n)), [1, ids.length]);
            const out = await model.run({ [inputName]: inputTensor });
            let data;
            let dims;
            for (const key of Object.keys(out)) {
                data = out[key].data;
                dims = out[key].dims;
                break;
            }
            if (data === undefined) return { ok: false, vectors: null, reason: 'ONNX 模型无输出张量' };
            // 取最后一个 token 的隐藏层（BERT 惯例；池化策略调用方可自行扩展）
            let vec;
            if (dims && dims.length >= 3) {
                const [batch, seq, hidden] = dims;
                vec = Array.from(data.slice(seq * hidden, seq * hidden + hidden));
            } else {
                vec = Array.from(data.slice(0, dim));
            }
            if (vec.length !== dim) vec = vec.slice(0, dim);
            if (normalize) {
                const norm = Math.sqrt(vec.reduce((a, b) => a + b * b, 0)) || 1;
                vec = vec.map((v) => v / norm);
            }
            vectors.push(new Float32Array(vec));
        }
        return { ok: true, vectors };
    };
    return { ok: true, embed: doEmbed, reason: null };
}
