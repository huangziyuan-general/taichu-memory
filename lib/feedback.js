/**
 * 检索反馈：召回命中之后，谁真的被用了、谁被忽略、谁是错的。
 *
 * 这是「从使用中学习」的最小闭环——系统不改召回算法，只把用户的判断
 * 变成确定性的排序权重：用过的来源下次略升，判错的来源下次略降。
 * 权重只重排已召回的候选集，不新增/删除候选——错了顶多排后面，不会把
 * 一条正确记忆永久埋掉（埋掉记忆的代价远大于排错一次）。
 */

export const FEEDBACK_VERDICTS = ['used', 'ignored', 'wrong', 'obsolete'];
/** obsolete（v0.24.0）= 人显式声明「这条记忆已过时」，带 target:{entity,key} 指认到键。
 *  它不评价来源（sourceScores 只认老三 verdict，obsolete 不进排序权重），只留撤除审计：
 *  forgetPlan 的 obsoleteFirst 让被指认的键排在撤除队首。 */

/** @typedef {{source:string, anchor?:number|null, verdict:'used'|'ignored'|'wrong', note?:string}} FeedbackHit */

function normVerdict(v) {
    return FEEDBACK_VERDICTS.includes(v) ? v : null;
}

/**
 * 规整一条反馈记录。校验失败抛错（调用方在工具层统一转成可读拒绝）。
 * @returns {{turn:number, now:string, query:string, hits:Array}}
 */
export function makeFeedbackRow({ turn, now, query = '', hits = [] } = {}) {
    if (!Array.isArray(hits) || hits.length === 0) {
        throw new Error('feedback 至少要给一条 { source, verdict }——没有命中的反馈没有信息量');
    }
    const out = [];
    for (let i = 0; i < hits.length; i += 1) {
        const h = hits[i];
        if (h === null || typeof h !== 'object') throw new Error(`feedback[${i}] 必须是对象`);
        const source = String(h.source ?? '').trim();
        if (source === '') throw new Error(`feedback[${i}] 缺 source——反馈必须指回它评价的那个来源`);
        const verdict = normVerdict(h.verdict);
        if (verdict === null) throw new Error(`feedback[${i}].verdict 必须是 ${FEEDBACK_VERDICTS.join(' / ')}（收到：${String(h.verdict ?? '')}）`);
        // obsolete（v0.24.0）必须指认到键：target.{entity,key} 缺一个 = 声明没有执行对象，拒收
        let target = null;
        if (verdict === 'obsolete') {
            const te = String(h?.target?.entity ?? '').trim();
            const tk = String(h?.target?.key ?? '').trim();
            if (te === '' || tk === '') {
                throw new Error(`feedback[${i}].verdict=obsolete 必须带 target:{entity,key}——「过时」要指认到具体键，泛泛声明没有执行对象`);
            }
            target = { entity: te, key: tk };
        }
        out.push({
            source,
            anchor: Number.isInteger(h.anchor) ? h.anchor : null,
            verdict,
            note: typeof h.note === 'string' ? h.note : '',
            ...(target !== null ? { target } : {}),
        });
    }
    return { turn: Number.isInteger(turn) ? turn : null, now: typeof now === 'string' ? now : '', query: String(query ?? ''), hits: out };
}

/** 半衰期内的权重：0.5^(轮差/半衰期)；不衰减时恒为 1。 */
function rowWeight(row, atTurn, halfLifeTurns) {
    if (atTurn === null || !Number.isFinite(halfLifeTurns) || halfLifeTurns <= 0) return 1;
    const t = Number.isFinite(row?.turn) ? row.turn : atTurn;
    const age = Math.max(0, atTurn - t);
    return Math.pow(0.5, age / halfLifeTurns);
}

/**
 * 来源统计 → 排序权重。
 * adjust 上限 ±0.24：一次误判不该把一条来源从榜首踢到榜尾，
 * 但连续判错（wrong ≥ 2）足以让它退到后面等复核。
 *
 * 时间衰减（v0.8.0）：越老的反馈权重越低——半衰期默认 100 轮，
 * 300 轮前的一次误判只剩约 12% 权重。没有衰减，「一次判错永久埋掉
 * 一条正确来源」就是记忆系统的慢性病。`halfLifeTurns: 0` 关闭衰减。
 *
 * @param feedbackRows 反馈行（含 turn）
 * @param atTurn 当前轮号（null = 不衰减，旧口径）
 * @param halfLifeTurns 半衰期轮数（0 = 不衰减）
 * @returns {Map<string, {used:number, ignored:number, wrong:number, adjust:number}>}
 */
export function sourceScores(feedbackRows = [], { atTurn = null, halfLifeTurns = 100 } = {}) {
    const map = new Map();
    for (const row of feedbackRows) {
        const w = rowWeight(row, atTurn, halfLifeTurns);
        for (const h of row?.hits ?? []) {
            const src = String(h?.source ?? '').trim();
            const verdict = normVerdict(h?.verdict);
            if (src === '' || verdict === null) continue;
            if (!map.has(src)) map.set(src, { used: 0, ignored: 0, wrong: 0, adjust: 0 });
            const st = map.get(src);
            // obsolete 是「键过时」的裁决（target 指认到键），不是对**来源**的评价——
            // 计进来会凭空多出 st.obsolete 字段、还参与不了 used/ignored/wrong 的三态评分。
            if (verdict === 'obsolete') continue;
            st[verdict] += 1;
            if (verdict === 'used') st._usedW = (st._usedW ?? 0) + w;
            if (verdict === 'wrong') st._wrongW = (st._wrongW ?? 0) + w;
        }
    }
    for (const st of map.values()) {
        const raw = 0.06 * (st._usedW ?? 0) - 0.12 * (st._wrongW ?? 0);
        st.adjust = Math.max(-0.24, Math.min(0.24, raw));
        delete st._usedW;
        delete st._wrongW;
    }
    return map;
}

/** 简报用的一行摘要（无反馈返回空数组）。 */
export function feedbackDigest(feedbackRows = [], limit = 6) {
    const stats = sourceScores(feedbackRows);
    return [...stats.entries()]
        .filter(([, s]) => s.wrong > 0)
        .sort((a, b) => (b[1].wrong - a[1].wrong) || (a[0] < b[0] ? -1 : 1))
        .slice(0, limit)
        .map(([source, s]) => `${source}: 用过 ${s.used} 次 / 判错 ${s.wrong} 次`);
}