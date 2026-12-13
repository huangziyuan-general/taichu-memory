// lib/cognition.js — 认知账本（谁以为世界是什么样）。
//
// 移植自 novel-forge cognition 账本。这层是 taichu-memory 与"文本片段记忆"的
// 分水岭：facts 记「世界是什么样」，cognition 记「**每个主体以为**世界是什么样」
// ——agent 被纠正后的认知转变、多 agent 间的信息差，都是同构事件。
//
// 数据：append-only 行日志：{ subject, verb: 'knows'|'doesNotKnow', info, turn, ts }
// 当前状态永远是视图函数算出来的派生物——knows 后声明自动顶掉同名 info 的
// doesNotKnow（认知转变是合法事件，不是冲突）。
//
// 泛化决策：
//   · chapter → turn；subject 从「人物」泛化为任意主体（agent / user / 角色）；
//   · 原版的「读者」特化删除——通用场景没有读者，信息差只存在于主体之间；
//   · 严格词表保留：verb 只认 knows / doesNotKnow，不做自然语言同义词解析
//     （代码强制 > 提示词自觉）；
//   · 认知倒退（对已知的 info 重申「不知道」）不拦但显形——agent 被要求"忘记"
//     是合法操作，但必须留痕。
//
// 纯函数，零 io，零依赖。

import { timeline as coreTimeline, snapshot as coreSnapshot } from './ledger-core.js';

/** 输入词表：verb 的两种合法声明。 */
export const COGNITION_VERBS = { knows: '知道', doesNotKnow: '不知道' };

/** 视图里每个主体的条目数封顶（负向条款不截断、只按条数限量）。 */
export const COGNITION_VIEW_CAP = 8;

/**
 * 追加认知更新（纯函数）。认知倒退不拦但显形。
 *
 * @param rows    既有行日志
 * @param updates [{subject, verb, info}]（verb 为机器值 knows/doesNotKnow）
 * @param ctx {turn, now} 时间锚与时间戳（纯函数不取钟，调用方传）
 * @returns {{rows, added, regressions}} regressions = 倒退提示（人话）
 */
export function applyCognitionUpdates(rows, updates, { turn, now } = {}) {
    if (!Array.isArray(rows)) throw new Error('cognition rows 必须是数组');
    if (!Number.isInteger(turn) || turn < 1) throw new Error('turn 必须是正整数');
    if (typeof now !== 'string' || now === '') throw new Error('now 必填（ISO 时间戳）');
    const next = [...rows];
    const added = [];
    const regressions = [];
    // 倒退判据的基线 = 截至本锚（含本锚更早一次调用落的行）的「已知」集合，
    // 且只排除 turn > 本锚的行：账本允许补录早期锚点，第 30 轮才知道的事不该拦住
    // 第 12 轮的「他还不知道」。本批 updates 不在基线里（循环后才追加），
    // 所以「同批先 knows 后 doesNotKnow」天然不算倒退。
    const knownBefore = new Set(cognitionFlatRows(rows, { atTurn: turn })
        .filter((r) => r.verb === 'knows')
        .map((r) => `${r.subject}\u0000${r.info}`));
    const knownAt = (subject, info) => knownBefore.has(`${subject}\u0000${info}`);
    const batchDeclared = new Map(); // "subject\0info" → verb
    for (const u of updates) {
        const subject = String(u?.subject ?? '').trim();
        const info = String(u?.info ?? '').trim();
        if (subject === '' || info === '') throw new Error('认知更新的 subject/info 不能为空');
        if (u.verb !== 'knows' && u.verb !== 'doesNotKnow') throw new Error(`认知动词非法：${String(u?.verb)}——只接受 knows / doesNotKnow，统一词表才对得上账`);
        const key = `${subject}\u0000${info}`;
        if (u.verb === 'doesNotKnow') {
            if (knownAt(subject, info)) {
                regressions.push(`${subject} 在此之前已经知道「${info}」——本次又声明「不知道」。「要求遗忘」是合法操作，但请确认这不是笔误（账本会如实记下这次倒退）`);
            }
            if (batchDeclared.get(key) === 'doesNotKnow') {
                regressions.push(`${subject} 在本批里已声明过「不知道「${info}」」——同一批重复声明了两次。如果是有意反复横跳，请拆到不同锚点；如果是笔误，删掉一条。`);
            }
        }
        batchDeclared.set(key, u.verb);
        // source 可选（纯库调用向后兼容），但工具层强制必填——认知是「谁知道什么」
        // 的可审计声明，没有出处就没法在事后判断这条到底该不该信。
        const source = typeof u.source === 'string' ? u.source.trim() : '';
        const row = { subject, verb: u.verb, info, turn, ts: now, ...(source !== '' ? { source } : {}) };
        next.push(row);
        added.push(row);
    }
    return { rows: next, added, regressions };
}

/**
 * 内部解析（单一真相源）：行日志 → 每个 (subject, info) 的最终声明。
 * 收敛到 ledger-core.timeline() + snapshot()——与 facts 同纪律。
 * cognition 特化：turn 非整数时降级为 0（畸形认知行不参与排序但不丢弃）。
 */
function resolveCognition(rows, { subjects = null, atTurn = null } = {}) {
    const at = Number.isInteger(atTurn) ? atTurn : null;
    const want = subjects === null ? null : new Set(subjects);
    const tl = coreTimeline(rows ?? [], {
        isValidRow: (r) => {
            if (r === null || typeof r !== 'object') return false;
            const subject = String(r.subject ?? '').trim();
            const info = String(r.info ?? '').trim();
            return subject !== '' && info !== '';
        },
        turnNorm: (t) => (Number.isInteger(t) ? t : 0),
        upTo: at,
    });
    const all = coreSnapshot(tl, (r) => `${String(r.subject ?? '').trim()}\u0000${String(r.info ?? '').trim()}`);
    const resolved = new Map();
    for (const [key, { r }] of all) {
        const subject = String(r.subject ?? '').trim();
        const info = String(r.info ?? '').trim();
        const turn = Number.isInteger(r.turn) ? r.turn : 0;
        if (want !== null && !want.has(subject)) continue;
        resolved.set(key, { subject, verb: r.verb, info, turn });
    }
    return { resolved };
}

/**
 * 当前认知视图：行日志 → { subjects:[{name, knows, doesNotKnow}] }。
 * 同一 (subject, info) 的多行由 resolveCognition 裁决（后声明胜）。
 */
export function cognitionView(rows, options = {}) {
    const { resolved } = resolveCognition(rows, options);
    const bySubject = new Map();
    for (const r of resolved.values()) {
        if (!bySubject.has(r.subject)) bySubject.set(r.subject, { knows: [], doesNotKnow: [] });
        bySubject.get(r.subject)[r.verb === 'knows' ? 'knows' : 'doesNotKnow'].push(r.info);
    }
    const subjects = [...bySubject.entries()].map(([name, slot]) => ({
        name,
        knows: slot.knows.slice(0, COGNITION_VIEW_CAP),
        doesNotKnow: slot.doesNotKnow.slice(0, COGNITION_VIEW_CAP),
    }));
    return { subjects };
}

/** 认知视图的扁平行形状（每行带 turn，供对账「这个认知是哪一轮变的」）。与 cognitionView 同源同判。 */
export function cognitionFlatRows(rows, options = {}) {
    const { resolved } = resolveCognition(rows, options);
    return [...resolved.values()];
}

/** 简报「主体认知边界」段（注入上下文用）。空视图返回 null（不占预算）。
 *  负向条款排前面——泄底缺陷都出在「不知道」上；整条呈现，绝不按字符截断
 *  （截断一条否定句会反转它的语义）。 */
export function cognitionSection(view) {
    const v = view ?? { subjects: [] };
    const lines = [];
    for (const c of v.subjects ?? []) {
        if (c.doesNotKnow.length > 0) lines.push(`${c.name} 不知道：${c.doesNotKnow.join('；')}`);
        if (c.knows.length > 0) lines.push(`${c.name} 知道：${c.knows.join('；')}`);
    }
    if (lines.length === 0) return null;
    lines.push('边界纪律：主体只能用自己知道的信息说话行事——「不知道」的事要么自然错过、要么明确表现出困惑，绝不能未卜先知。');
    return lines.join('\n');
}
