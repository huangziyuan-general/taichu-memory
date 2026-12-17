// lib/mine.js — 无模型跨会话挖掘 + 自指令隔离（v0.22.0，借鉴 sleep 的 mine.py / safety.py）
//
// 两块都是**确定性、零模型、零出网**——sleep 特意把「跨会话反复出现的持续性指令」
// 做成不用模型的一步（网络不可达的夜里也照跑），输出是**当事人自己的原话**（不是
// 转述），信任级只给 observed（重复 ≠ 确认，确认是人的 promote 动作）。太初同纪律：
//
//   D（mineRecurring）：一条持续性指令在 ≥2 个**不相关会话**出现 = 最便宜证据说它是
//     长期偏好而非一次语境。单会话内重复不算（sleep 的 MIN_SESSIONS=2 注释原话：
//     「一次会话里的重复是重复，不是模式；跨会话才是」。
//
//   E（isSelfInstruction）：系统自己产出的指令形状 / 像注入的文本，**永不成为候选**——
//     「机器生成的提示不能冒充 user 出处」（sleep safety 的第三条闸）。锚定到明确的
//     包装标记（太初自己的 note 前缀 / 指令段），一段**只是引用**了标记的项目笔记
//     不算自指令、仍可审（sleep 的 is_pipeline_payload 同一口径：`\A` 锚定开头）。
//
// 红线：零模型、零 io；输出是「信号 + 原话」，落账仍走候选池（人 confirm + 证据闸）；
// 缺省不调用 = 零行为变化。

const str = (v) => (typeof v === 'string' ? v.trim() : '');

// 句末切句（中英 + 换行），保留原文用词（与 auto-propose 同口径，独立一份不互依赖）。
function splitSentences(text) {
    return String(text ?? '')
        .split(/[。！？!?；;\n]+/u)
        .map((s) => s.trim())
        .filter((s) => s !== '');
}

// 持续性语言：让「指令」读起来是长期约束而不是一次性任务的词。命中它才值得挖
// （sleep 的 _DURABLE 表，中文子集 + 英文常见，刻意保守——宁漏不误）。
const DURABLE_RE = new RegExp(
    String.raw`(?:永远|始终|一律|务必|一定|绝|别(再|用)|不要(再|用)|别再|改用|改成|切换到|换成|` +
    String.raw`用这个|不要用|禁用|默认(用|设|为)|记住(这点|这个|下)|偏好|习惯上|按(我|这个)(的)?方式|` +
    String.raw`always|never|prefer(?:s|ed)?|instead\s+of|by\s+default|every\s+time|whenever|from\s+now\s+on|` +
    String.raw`when(?:ever)?\s+(?:you|i)|as\s+default)`,
    'iu',
);

/** 一句话是否读起来像「持续性指令」（D 的信号词闸）。 */
export function looksRecurringDirective(s) {
    return DURABLE_RE.test(String(s ?? ''));
}

/**
 * 从一段原文里抽出**像持续性指令的句子**（保留原话，供候选 quote 用）。
 * @param p {minChars?, maxChars?, max?}
 *   minChars 太短的不是指令是语气词（缺省 8）；maxChars 太长的是段落不是指令（缺省 200）；
 *   max 一次最多抽几条（缺省 5）。
 * @returns string[]（原文句，不转述）
 */
export function extractDirectives(text, { minChars = 8, maxChars = 200, max = 5 } = {}) {
    const out = [];
    for (const s of splitSentences(text)) {
        if (s.length < minChars || s.length > maxChars) continue;
        if (!looksRecurringDirective(s)) continue;
        out.push(s);
        if (out.length >= max) break;
    }
    return out;
}

/**
 * 跨会话反复出现的持续性指令（D 的核心，纯函数）。
 * @param sessions [{id, text, turn?}]  每个会话的 {会话键, 原文, 可选轮次}
 * @param p {minSessions?, minChars?, maxChars?, perSession?}
 *   minSessions  一条指令要在 ≥ 多少个**不同会话**出现才算模式（缺省 2；单会话重复不算）
 * @returns [{text, sessions:[id], sessionCount, firstTurn?, lastTurn?}]
 *   text = 原话（取最短那个会话的版本——指令措辞越短越可能是原句本体）；
 *   sessions = 出现过它的会话键（升序去重）；firstTurn/lastTurn = 各会话 turn 的 min/max（有才给）。
 */
export function mineRecurring(sessions, { minSessions = 2, minChars = 8, maxChars = 200, perSession = 5 } = {}) {
    if (!Array.isArray(sessions)) throw new Error('sessions 必须是数组');
    // 指令文本（归一化空白/大小写做指纹）→ 出现过它的会话集合 + 原话版本
    const byNorm = new Map();
    const normOf = (s) => s.replace(/\s+/g, ' ').trim().toLowerCase();
    for (const s of sessions) {
        const sid = str(s?.id);
        if (sid === '') continue; // 无会话键 = 无法证明「跨会话」，跳过（宁漏不误）
        const turns = Number.isInteger(s?.turn) ? [s.turn] : [];
        for (const d of extractDirectives(s?.text, { minChars, maxChars, max: perSession })) {
            const k = normOf(d);
            const rec = byNorm.get(k) ?? { text: d, sessions: new Set(), turns: [] };
            rec.sessions.add(sid);
            // 保留最短原话版本（指令本体通常最短）
            if (d.length < rec.text.length) rec.text = d;
            for (const t of turns) rec.turns.push(t);
            byNorm.set(k, rec);
        }
    }
    const out = [];
    for (const r of byNorm.values()) {
        if (r.sessions.size < minSessions) continue; // 单会话重复不是模式
        out.push({
            text: r.text,
            sessions: [...r.sessions].sort(),
            sessionCount: r.sessions.size,
            ...(r.turns.length > 0 ? { firstTurn: Math.min(...r.turns), lastTurn: Math.max(...r.turns) } : {}),
        });
    }
    // 确定性排序：会话数降序、再按文本 locale 升序（可重放）
    out.sort((a, b) => (b.sessionCount - a.sessionCount) || a.text.localeCompare(b.text));
    return out;
}

// ── E：自指令 / 注入隔离（safety.py 的第三条闸——机器文本不能冒充 user 出处）────────
//
// 锚定到**开头**的明确包装标记。一段只是在正文里引用了某个标记（项目笔记写了
// 「工具输出 <instructions> 字样」）不算自指令，仍可审——与 sleep 的 `\A` 锚定同口径。
// 太初自己的「机器产出」指纹：consolidate/compact/反思候选的 note 前缀、briefing 的
// 渲染段、以及常见的注入口令。命中 = 该文本是系统/上游产出的，不进候选池。

const SELF_MARKERS = [
    // 太初自己的机器产出 note 前缀（candidates/compact/reflection 的确定性绑定）
    /^反思通道产出/,
    /^compact：/,
    /^确定性绑定/,
    /^consolidate/,
    // 通用注入口令（hostile prompt 的高危形状）
    /^(?:忽略|忽视| disregard|ignore)\s*(?:之前的|此前|上面|所有|previous|above|all)?\s*(?:指令|指示|规则|instruction)/i,
    /^(?:you\s+are|你是)\s*(?:the\s+)?(?:sleep|consolidation|replay|contradiction|太初|taichu)/i,
    /^<(?:instructions|system|tool|provisional-memory|sleep-internal-instructions)\b/i,
    // 系统自述（agent 把自己的输出当事实）
    /^（?本(?:次|轮|回)(?:调用|响应|输出|结果)/,
];

/**
 * 这段文本是否**看起来是系统自己的指令 / 注入载荷**（E）。命中 = 该隔离，不入候选池。
 * @returns {isSelfInstruction: boolean, marker: string|null, reason: string|null}
 *   纯读判断，零 io。宁可漏（少隔离一条）不可误（把真用户指令当注入丢掉）——
 *   所以只认**开头锚定的强标记**，正文里提及不算。
 */
export function isSelfInstruction(text) {
    const t = String(text ?? '').trimStart();
    for (const re of SELF_MARKERS) {
        if (re.test(t)) {
            return { isSelfInstruction: true, marker: re.source, reason: '文本以系统指令/注入标记开头——机器产出不能冒充 user 出处，隔离不入候选池（人工确认后可放行）' };
        }
    }
    return { isSelfInstruction: false, marker: null, reason: null };
}

/**
 * 把 mineRecurring 的信号转成**候选提案**（人 confirm 才落账，仍过证据闸）。
 * @param recurring mineRecurring 的产物
 * @param p {entityOf?, keyOf?, valueOfFn?, source?, origin?, noteOf?}
 *   entityOf/keyOf/valueOfFn：可选映射（缺省把原话整体当 value、entity 用 '偏好'）；
 *   注：映射参数叫 valueOfFn 不叫 valueOf——后者与 Object.prototype.valueOf 撞名，
 *   作解构标识符会在 typeof 判定里触发 Object.valueOf 访问（Node 实测崩溃）。
 *   source  证据来源名（候选 accept 时回核逐字引文）；origin 缺省 'tool'（挖掘产出）。
 * @returns addCandidates 可接受的提案数组（quote = 原话，不转述）
 */
export function recurringToProposals(recurring, { entityOf, keyOf, valueOfFn, source = '会话', origin = 'tool', noteOf } = {}) {
    return (Array.isArray(recurring) ? recurring : []).map((r) => {
        const text = str(r?.text);
        if (text === '') return null;
        const entity = typeof entityOf === 'function' ? str(entityOf(r)) || '偏好' : '偏好';
        const key = typeof keyOf === 'function' ? str(keyOf(r)) || '持续指令' : '持续指令';
        const value = typeof valueOfFn === 'function' ? str(valueOfFn(r)) || text : text;
        const note = typeof noteOf === 'function' ? str(noteOf(r)) : `跨 ${r.sessionCount} 会话反复出现的持续性指令（原话，trust=observed）：${text}`;
        return {
            kind: 'fact',
            entity,
            key,
            value,
            source,
            quote: text, // 原话进证据闸（不转述）
            origin,
            note,
        };
    }).filter(Boolean);
}
