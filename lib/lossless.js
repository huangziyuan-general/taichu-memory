// 工具输出边界：DSH 会把工具返回值过一遍「无损 JSON」快照（snapshotJsonValue）。
// 规则比 JSON.stringify 严：undefined、NaN/Infinity、-0 都不算无损
// （JSON.stringify(-0) === '0'，符号丢失；undefined 的键会被静默丢掉）。
// 真机教训（v0.11.0）：SQLite bm25() 返回 -0，taichu_recall 整条链路因此
// 报 invalid output: value is not lossless JSON——工具本身没错，错在输出了
// 一个 JSON 表达不了的数。所有工具在返回前统一过这道闸。
//
// 口径：不可表达的标量降级为 null（-0 归一为 0），非纯对象（Date/Map/BigInt/
// 函数/类实例）同样降级为 null——宁可少给一个字段，也不让整次工具调用作废。

const FALLBACK = null;

/** 深拷贝成「无损 JSON」：拒绝 undefined / NaN / Infinity / -0 / 非纯对象。 */
export function toLosslessJson(value, fallback = FALLBACK) {
    const walk = (v) => {
        if (v === null) return null;
        switch (typeof v) {
            case 'string':
            case 'boolean':
                return v;
            case 'number':
                if (!Number.isFinite(v)) return fallback;
                return Object.is(v, -0) ? 0 : v;
            case 'undefined':
            case 'function':
            case 'symbol':
            case 'bigint':
                return fallback;
            default:
                break;
        }
        if (Array.isArray(v)) return v.map((entry) => walk(entry));
        const proto = Object.getPrototypeOf(v);
        if (proto !== Object.prototype && proto !== null) return fallback;
        const out = {};
        for (const key of Object.keys(v)) out[key] = walk(v[key]);
        return out;
    };
    return walk(value);
}

/** 只判断不改动：值是否已经无损（测试与自检用）。 */
export function isLosslessJson(value) {
    const probe = (v) => {
        if (v === null) return true;
        switch (typeof v) {
            case 'string':
            case 'boolean':
                return true;
            case 'number':
                return Number.isFinite(v) && !Object.is(v, -0);
            case 'undefined':
            case 'function':
            case 'symbol':
            case 'bigint':
                return false;
            default:
                break;
        }
        if (Array.isArray(v)) return v.every(probe);
        const proto = Object.getPrototypeOf(v);
        if (proto !== Object.prototype && proto !== null) return false;
        return Object.keys(v).every((key) => probe(v[key]));
    };
    return probe(value);
}