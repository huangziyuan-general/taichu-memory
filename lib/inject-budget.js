// lib/inject-budget.js — 注入预算 + 同会话去重（纯函数）。
//
// 为什么：taichu_recall / taichu_brief 的渲染结果会被注入回模型上下文。
// 无总字符帽时 8 条 × snippet 全文一次性进上下文无上限；每轮重复调 brief
// 会反复吃同一批账本。对齐竞品：
//   · prime-memory  maxTotalRecallChars=2000 整轮注入总帽（按相关性丢尾部）
//   · 灵枢          同一条记忆单会话内最多注入 2 次（issue #739）
// 两者都是内存预算/过滤，零模型、零依赖，不违背纯函数红线。

/**
 * 对一批已渲染的注入条目施加整轮总字符帽（按相关性=输入顺序，保留头部、丢尾部）。
 * @param {string[]} renderedItems 已渲染好的条目（顺序即相关性序，越前越相关）
 * @param {number} maxChars 整轮注入总字符帽；0/缺省 = 不限
 * @returns {{ items: string[], truncated: boolean, usedChars: number }}
 */
export function applyInjectionBudget(renderedItems, maxChars) {
    const items = Array.isArray(renderedItems) ? renderedItems : [];
    const cap = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : 0;
    if (cap === 0) return { items, truncated: false, usedChars: items.join('\n').length };
    const kept = [];
    let used = 0;
    let truncated = false;
    for (const it of items) {
        const cost = kept.length === 0 ? it.length : it.length + 1; // \n 分隔符
        if (used + cost > cap) { truncated = true; break; }
        kept.push(it);
        used += cost;
    }
    return { items: kept, truncated, usedChars: kept.length ? kept.join('\n').length : 0 };
}

/**
 * 同会话注入去重器：同一条记忆（以稳定 key 标识）单会话内最多注入 maxTimes 次。
 * 返回新实例用 `makeInjectionDeduper`，跨会话不复用（对齐灵枢：/compact 后重置）。
 * @param {number} [maxTimes=2] 同一条单会话最多注入次数；0 = 永不注入（仅计数）
 * @returns {{ shouldInject(key: string): boolean, seen: Map<string, number> }}
 */
export function makeInjectionDeduper(maxTimes = 2) {
    const cap = Number.isInteger(maxTimes) && maxTimes >= 0 ? maxTimes : 2;
    const seen = new Map();
    return {
        seen,
        shouldInject(key) {
            const k = String(key ?? '');
            const n = seen.get(k) ?? 0;
            if (n >= cap) return false;
            seen.set(k, n + 1);
            return true;
        },
    };
}
