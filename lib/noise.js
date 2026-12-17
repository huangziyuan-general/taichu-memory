// lib/noise.js — 纯规则噪声闸（v0.24.0，借鉴 honcho organizer/bots.py 的形态纪律）。
//
// honcho 的噪声判定是**纯规则、零模型**（「no database and no model calls, so the
// server and the benchmark run the same rules on the same inputs」），两条可用形态：
//   · templated：≥70% 的最新消息在同一空白归一后**同一开头**（数字/链接/路径/代码被
//     抠空之后仍同构）——机器流的指纹（webhook/告警/集成账号的固定前缀）；
//   · schedule：消息间隔固定（各 gap 与均值差 ≤10%）——机器的节奏。
// 它的口径是「flagging a person as a bot costs more than missing a bot」：信号宁少
// 勿多，两条信号才 high，一条只 low。
//
// 太初落法（纯函数，缺省关）：autoPropose 在单用户会话里最该防的是**机器流混进
// 真人输入**（告警转发、CI 日志粘贴、集成 webhook）——它们过证据闸进候选池会污染
// 当事人偏好。本模块只给「这条消息所在的消息流是否机器形状」的判定，不猜意图：
//   · 缺省调用 = 零变化（dsh-entry 的 noiseGate 开关关时本模块一行不跑）；
//   · 判定只出信号清单，拦不拦（报告 / 跳过抽取）由调用方决定——与 selfIsolation
//     同一挂点纪律（报告与拦截分档，拦截必须留 warn）。

/** 空白归一 + 抠掉机器指纹变量位（数字串/URL/路径/代码块/引号内片段），留骨架。 */
export function messageSkeleton(text) {
    return String(text ?? '')
        .replace(/https?:\/\/\S+/g, ' § ')
        .replace(/[\w./-]+\/[\w./-]+/g, ' § ')          // 文件路径
        .replace(/`[^`]*`/g, ' `§` ')                     // 代码片段
        .replace(/\b\d+(\.\d+)?\b/g, ' N ')                // 数字（轮号/时间戳/占比）
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * templated 信号：messages 里**同一开头**（公共前缀）占 70% 以上。
 * 前缀多长由数据定（在 minHead..head 之间找支持率最高的那个）——机器流的
 * 前缀指纹通常是 2~6 字（"告警："、"Comment on"），固定长度切片会在第 N 字
 * 分叉后把同族判成异族。公共前缀 = 真正的「开头同构」。
 *
 * @param messages 同会话的近期消息文本（本函数只看占比，与顺序无关）
 * @param p {sample=20, head=16, share=0.7, minHead=2} head=前缀上限；minHead=下限
 *   （前缀太短没有指纹意义——单字「我」谁都会撞）；share=判定门槛（honcho 的 0.7）
 * @returns {templated: boolean, head?: string, share?: number, n?: number}
 */
export function templatedSignal(messages, { sample = 20, head = 16, share = 0.7, minHead = 2 } = {}) {
    const texts = (Array.isArray(messages) ? messages : []).map((m) => String(m ?? '').trim()).filter(Boolean).slice(0, sample);
    if (texts.length < 3) return { templated: false, n: texts.length };
    const skels = texts.map(messageSkeleton).filter((s) => s !== '');
    const n = skels.length;
    if (n < 3) return { templated: false, n };
    // 多数公共前缀：逐消息、逐长度枚举前缀，数「以此开头的消息数」，取支持率最高者
    // （同支持率取更长前缀——更具体；枚举顺序固定 = 结果可重放）
    let best = { k: 0, p: '', support: 0 };
    for (const s of skels) {
        const maxK = Math.min(head, s.length);
        for (let k = minHead; k <= maxK; k += 1) {
            const p = s.slice(0, k);
            let support = 0;
            for (const t of skels) if (t.startsWith(p)) support += 1;
            if (support > best.support || (support === best.support && k > best.k)) best = { k, p, support };
        }
    }
    const ratio = best.support / n;
    return { templated: best.k >= minHead && ratio >= share, head: best.p, share: Number(ratio.toFixed(2)), n };
}

/**
 * schedule 信号：带时间戳的消息流间隔是否固定（各 gap 与均值差 ≤10%，且 ≥4 条间隔）。
 * 无时间戳 = 信号不可判（如实返回 false，不猜）。
 *
 * @param atMs 与 messages 同序的 epoch ms 数组
 * @returns {scheduled: boolean, gaps?: number}
 */
export function scheduleSignal(atMs) {
    const xs = (Array.isArray(atMs) ? atMs : []).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
    if (xs.length < 5) return { scheduled: false };
    const gaps = [];
    for (let i = 1; i < xs.length; i += 1) gaps.push(xs[i] - xs[i - 1]);
    if (gaps.some((g) => g <= 0)) return { scheduled: false, gaps: gaps.length };
    const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    if (mean <= 0) return { scheduled: false, gaps: gaps.length };
    const spread = gaps.every((g) => Math.abs(g - mean) / mean <= 0.1);
    return { scheduled: spread, gaps: gaps.length };
}

/**
 * 一站式判定（honcho 的置信度分档：两信号 high / 一信号 low / 零信号 none）。
 * 缺省**只看 templated**（schedule 需要时间戳，宿主消息面通常没有）；给了 atMs 才并判。
 *
 * @returns {noisy: 'high'|'low'|'none', signals: string[], reasons: string[]}
 */
export function isNoisyStream(messages, { atMs = null } = {}) {
    const reasons = [];
    let n = 0;
    const t = templatedSignal(messages);
    if (t.templated) { n += 1; reasons.push(`templated：${t.n} 条消息里 ${Math.round(t.share * 100)}% 同一开头（「${(t.head ?? '').slice(0, 12)}…」）——机器流指纹`); }
    const s = atMs !== null ? scheduleSignal(atMs) : { scheduled: false };
    if (s.scheduled) { n += 1; reasons.push(`schedule：${s.gaps} 个间隔等距（±10%）——机器节奏`); }
    return { noisy: n >= 2 ? 'high' : n === 1 ? 'low' : 'none', signals: [t.templated ? 'templated' : null, s.scheduled ? 'schedule' : null].filter(Boolean), reasons };
}
