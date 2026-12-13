// lib/derivations.js — 推论账本（从已知事实推到新知识，带前提可审计）。
//
// 为什么加：事实账本要求每条写入都带**原文引文**——这是防编造的正确设计，
// 但它有一个必然的副作用：系统只能存「别人说过的」，不能存「我从 A 和 B 推出来的」。
// AGI 的知识增长恰恰主要来自推论与抽象，而推论天然没有「一句原文」可引。
//
// 解法不是放宽证据闸（那会毁掉整个地基），而是**给推论单独的账本**：
//   · conclusion —— 结论（entity/key/value），与事实同形状，但不进 facts（来源不同）；
//   · rule       —— 用了什么规则/推理方式（人可读的一句话，不解析语义）；
//   · premises   —— 前提清单，每条必须指向**已落账的事实**或**更早的推论**；
//   · confidence —— 置信度 0-100（提示调用方：推论不是事实，别当事实用）。
//
// 写入门槛：前提在写入时点必须全部可解析（fail-closed），否则拒收并报缺哪条。
// 这不是「证明推论正确」（代码判不了语义），而是保证「推论可追到前提」——
// 前提后来失效，由 derivationWarnings 在简报里显形（只告警，不改结论）。
//
// 纯函数，零 io，零依赖。

import { latestFactRows } from './facts.js';

/** 置信度缺省值：推论默认是「有依据的猜测」，不是定论。 */
export const DEFAULT_CONFIDENCE = 60;

function nextId(list) {
    let max = 0;
    for (const d of list ?? []) {
        const m = /^D(\d+)$/.exec(String(d?.id ?? ''));
        if (m) max = Math.max(max, Number(m[1]));
    }
    return `D${max + 1}`;
}

function clip(s, max = 40) {
    const v = String(s ?? '');
    return v.length <= max ? v : `${v.slice(0, max)}…`;
}

/** 前提归一：[{entity,key,expected?}] 或 [{derivation:'D1'}]，二选一。 */
export function normalizePremise(p, label) {
    if (p === null || typeof p !== 'object' || Array.isArray(p)) {
        throw new Error(`${label}: 前提必须是对象 {entity,key,expected?} 或 {derivation:id}`);
    }
    if (p.derivation !== undefined) {
        const id = String(p.derivation ?? '').trim();
        if (id === '') throw new Error(`${label}: derivation 引用不能为空`);
        return { derivation: id };
    }
    const entity = String(p.entity ?? '').trim();
    const key = String(p.key ?? '').trim();
    if (entity === '' || key === '') throw new Error(`${label}: 前提必须给 entity + key（指向一条事实）`);
    const out = { entity, key };
    if (p.expected !== undefined && p.expected !== null) out.expected = String(p.expected);
    return out;
}

/**
 * 解析一条前提（内部）。
 * @returns {{ok:true, resolved:string} | {ok:false, reason:string}}
 */
function resolvePremise(premise, ctx) {
    if (premise.derivation !== undefined) {
        const d = ctx.byId.get(premise.derivation);
        if (d === undefined) return { ok: false, reason: `推论 ${premise.derivation} 不存在（不能引用自己或未来的推论）` };
        return { ok: true, resolved: `推论 ${d.id}：${d.conclusion?.entity}·${d.conclusion?.key}=${clip(d.conclusion?.value, 24)}` };
    }
    const row = ctx.factMap.get(`${premise.entity}\u0000${premise.key}`);
    if (row === undefined) {
        return { ok: false, reason: `前提事实「${premise.entity}·${premise.key}」在第${ctx.turn}轮时不存在——先把它落成事实，再来推` };
    }
    if (premise.expected !== undefined && row.value !== premise.expected) {
        return { ok: false, reason: `前提事实「${premise.entity}·${premise.key}」在第${ctx.turn}轮是「${clip(row.value)}」，不是声明的「${clip(premise.expected)}」` };
    }
    return { ok: true, resolved: `事实 ${premise.entity}·${premise.key}=${clip(row.value, 24)}` };
}

/**
 * 追加推论；前提不可解析的整条拒收（fail-closed）。
 *
 * @param derivations 既有推论行
 * @param inputs [{conclusion:{entity,key,value}, rule, premises:[...], confidence?, source?, note?}]
 * @param ctx {turn, now, facts}  facts = 事实账本行（调用方已按撤销过滤）
 * @returns {{derivations, added, rejected}}
 */
export function applyDerivations(derivations, inputs, { turn, now, facts = [] } = {}) {
    if (!Array.isArray(derivations)) throw new Error('derivations 必须是数组');
    if (!Number.isInteger(turn) || turn < 1) throw new Error('turn 必须是正整数');
    if (typeof now !== 'string' || now === '') throw new Error('now 必填（ISO 时间戳）');

    const factMap = new Map();
    for (const { f } of latestFactRows(facts, { upTo: turn }).values()) {
        factMap.set(`${f.entity}\u0000${f.key}`, f);
    }
    const byId = new Map(derivations.map((d) => [d.id, d]));
    const next = [...derivations];
    const added = [];
    const rejected = [];

    for (const [i, input] of (inputs ?? []).entries()) {
        const label = `derivations[${i}]`;
        try {
            if (input === null || typeof input !== 'object') throw new Error('推论必须是对象');
            const c = input.conclusion;
            if (c === null || typeof c !== 'object') throw new Error('conclusion 必填（{entity,key,value}）');
            const entity = String(c.entity ?? '').trim();
            const key = String(c.key ?? '').trim();
            if (entity === '' || key === '') throw new Error('conclusion.entity / conclusion.key 不能为空');
            if (c.value === undefined || c.value === null || String(c.value).trim() === '') throw new Error('conclusion.value 不能为空');
            const rule = String(input.rule ?? '').trim();
            if (rule === '') throw new Error('rule 必填——推论必须说清「凭什么这么推」（人可读的一句话）');
            if (!Array.isArray(input.premises) || input.premises.length === 0) {
                throw new Error('premises 必填且不能为空——没有前提的结论不是推论，是断言（断言走人工 asserted 通道）');
            }
            const premises = input.premises.map((p, n) => normalizePremise(p, `${label}.premises[${n}]`));
            const confidence = input.confidence === undefined
                ? DEFAULT_CONFIDENCE
                : Math.max(0, Math.min(100, Math.round(Number(input.confidence))));
            if (!Number.isFinite(confidence)) throw new Error('confidence 必须是 0-100 的数字');

            const ctx = { turn, factMap, byId };
            const gaps = [];
            for (const p of premises) {
                const r = resolvePremise(p, ctx);
                if (!r.ok) gaps.push(r.reason);
            }
            if (gaps.length > 0) throw new Error(gaps.join('；'));

            const row = {
                id: nextId(next),
                conclusion: { entity, key, value: String(c.value) },
                rule,
                premises,
                confidence,
                source: typeof input.source === 'string' ? input.source.trim() : '',
                note: typeof input.note === 'string' ? input.note : '',
                turn,
                ts: now,
            };
            next.push(row);
            added.push(row);
            byId.set(row.id, row); // 同批后续推论可以引用它
        } catch (error) {
            rejected.push({ index: i, reason: error.message });
        }
    }
    return { derivations: next, added, rejected };
}

/**
 * 推论前提失效检查（纯函数，零 io）：存储的推论，其前提在 currentTurn 时点
 * 已不存在或已改值 → 显形（不改结论、不删推论——否证权在人）。
 *
 * @returns [{id, conclusion, rule, turn, broken:[{entity,key}], stale:[{entity,key,current}]}]
 */
export function derivationWarnings(derivations, { facts = [], atTurn = null } = {}) {
    const upTo = atTurn === null || atTurn === undefined || atTurn === Number.POSITIVE_INFINITY ? null : atTurn;
    if (upTo !== null && (!Number.isInteger(upTo) || upTo < 1)) throw new Error('atTurn 必须是正整数或 null');
    const factMap = new Map();
    for (const { f } of latestFactRows(facts, { upTo }).values()) {
        factMap.set(`${f.entity}\u0000${f.key}`, f);
    }
    const byId = new Map(derivations.map((d) => [d.id, d]));
    const out = [];
    for (const d of derivations) {
        const broken = [];
        const stale = [];
        for (const p of d.premises ?? []) {
            if (p.derivation !== undefined) {
                if (!byId.has(p.derivation)) broken.push({ derivation: p.derivation });
                continue;
            }
            const row = factMap.get(`${p.entity}\u0000${p.key}`);
            if (row === undefined) broken.push({ entity: p.entity, key: p.key });
            else if (p.expected !== undefined && row.value !== p.expected) {
                stale.push({ entity: p.entity, key: p.key, current: row.value });
            }
        }
        if (broken.length === 0 && stale.length === 0) continue;
        out.push({ id: d.id, conclusion: d.conclusion, rule: d.rule, turn: d.turn, broken, stale });
    }
    return out;
}

/** 推论摘要行（简报用）。空账返回 []。 */
export function derivationsDigest(derivations, { limit = 8 } = {}) {
    if (!Array.isArray(derivations) || derivations.length === 0) return [];
    const rows = [...derivations].sort((a, b) => (b.turn - a.turn) || String(a.id).localeCompare(String(b.id)));
    return rows.slice(0, limit).map((d) => {
        const c = d.conclusion ?? {};
        const prem = (d.premises ?? []).length;
        const safe = d.confidence !== undefined ? `，置信${d.confidence}` : '';
        return `${d.id}·${c.entity}·${c.key}: ${c.value}（规则「${clip(d.rule, 30)}」；前提 ${prem} 条${safe}；第${d.turn}轮推）`;
    });
}