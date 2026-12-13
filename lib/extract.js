// lib/extract.js — 别名候选抽取（零模型、确定性、只读）
//
// 为什么存在：别名账本只接受「显式登记」——防止模型把猜测写进实体时间线。
// 但人不会主动想起登记每个缩写。折中是：**从已入索引的原文里抽候选**，
// 每条候选都带证据（source/anchor/quote），人看一眼再决定要不要登记。
//
// 抽取规则刻意保守（宁可漏，不可猜）：
//   · 只认全角括号里的拉丁缩写：「中文（user）」；
//   · canonical 必须是 2–8 个连续汉字、alias 必须是 2–16 个拉丁字母数字；
//   · 同一 alias 指多个 canonical 时不合并、保留两条让人判断（冲突可见）；
//   · 已在别名账本里的 alias 不重复出现。
//
// 这不是实体识别，是「登记提示」——候选不落账，登记仍走 remember action=alias。

const CJK = '\\u4e00-\\u9fff';
const PATTERN = new RegExp(`([${CJK}]{2,8})（([A-Za-z][A-Za-z0-9_-]{1,15})）`, 'g');
// 括号前的汉字常带「要求把」「让」这类动词/虚词，剥掉再当 canonical——
// 这是提示器不是解析器：剥错了人登记时会看出来，剥干净了候选才像实体名。
const LEAD = /^(要求|推荐|称为|简称|包括|今天|昨天|明天|现在|目前|本周|上周|下次|这次|本次|把|由|让|叫|即|和|与|及|或|是|为|对|从|将)/;
function stripLead(text) {
    let out = text;
    let prev = null;
    while (prev !== out) {
        prev = out;
        out = out.replace(LEAD, '');
    }
    return out;
}

/**
 * 从索引块抽别名候选。
 * @param chunks [{source, anchor, text}]
 * @param {{limit?:number, knownAliases?:Set<string>}} opts
 * @returns {Array<{alias:string, canonical:string, score:number, evidence:{source:string, anchor:number, quote:string}}>}
 */
export function extractAliasCandidates(chunks = [], { limit = 20, knownAliases = new Set() } = {}) {
    if (!Array.isArray(chunks)) throw new Error('chunks 必须是数组');
    const known = new Set([...knownAliases].map((a) => String(a).toLowerCase()));
    const byAlias = new Map();
    for (const c of chunks) {
        if (c === null || typeof c !== 'object') continue;
        const text = String(c.text ?? '');
        if (text === '') continue;
        const source = String(c.source ?? '').trim();
        const anchor = Number.isInteger(c.anchor) ? c.anchor : 0;
        for (const m of text.matchAll(PATTERN)) {
            const canonical = stripLead(String(m[1]).trim());
            const alias = String(m[2]).trim();
            if (alias === '' || canonical === '' || canonical.length > 8) continue;
            if (alias === canonical) continue; // 自己指向自己不是别名
            const key = alias.toLowerCase();
            if (known.has(key)) continue;
            const quote = text.slice(Math.max(0, m.index - 30), m.index + m[0].length + 30).trim();
            const prev = byAlias.get(key);
            if (prev === undefined) {
                byAlias.set(key, { alias, canonical, score: 1, evidence: { source, anchor, quote } });
            } else {
                prev.score += 1;
                // 同一 alias 指不同 canonical = 冲突候选，保留第二条（人裁决），但不再累加
                if (prev.canonical !== canonical && !prev.conflicts) {
                    byAlias.set(`${key}\u0000${canonical}`, { alias, canonical, score: 1, evidence: { source, anchor, quote }, conflictWith: prev.canonical });
                }
            }
        }
    }
    return [...byAlias.values()]
        .sort((a, b) => (b.score - a.score) || (a.alias < b.alias ? -1 : 1))
        .slice(0, Math.max(1, Math.min(limit, 100)));
}