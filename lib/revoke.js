// lib/revoke.js — 撤销与擦除（append-only 账本的唯一「减法」通道）。
//
// 为什么必须有：append-only 账本只增不删，写错一条事实、记错一条承诺、
// 或者把不该留的个人信息写进账本，就永久留在盘上——「用户可在事后删除/纠正」
// 如果没有代码通道，就是一句空话。隐私擦除更是硬需求：留存本身就是伤害。
//
// 三种模式（每次撤销都写一条审计行，撤销本身也是 append-only）：
//   · revoke —— 逻辑撤销：行留在盘上（审计完整），但不再参与任何视图/时点重放；
//   · redact —— 内容擦除：把 value/info/action/quote/note 清成 [已擦除]，保留骨架
//               （谁知道「这个键存在过」）；原文内容物理消失；
//   · purge  —— 物理删除：整行从账本移除，只留撤销审计行。
//
// 目标（target）与账本一一对应：facts / cognition / pledges / derivations / skills。
// 索引块（chunks）不走本模块——那由 recall.removeChunks 处理（索引是派生物）。
//
// 纯函数，零 io，零依赖。

export const REVOCATION_TARGETS = ['facts', 'cognition', 'pledges', 'derivations', 'skills', 'abstractions', 'pages', 'handoffs', 'chunks'];
export const REVOCATION_MODES = ['revoke', 'redact', 'purge'];

/** 撤销行 id：R1、R2…（gap 安全）。 */
export function nextRevocationId(revocations) {
    let max = 0;
    for (const r of revocations ?? []) {
        const m = /^R(\d+)$/.exec(String(r?.id ?? ''));
        if (m) max = Math.max(max, Number(m[1]));
    }
    return `R${max + 1}`;
}

/**
 * 登记一条撤销。
 *
 * @param revocations 既有撤销日志
 * @param p {target, rowId?, match?, mode?, turn, reason, by?}
 *   rowId 与 match 二选一（都给时以 rowId 为准）：match 是精确字段等值表，
 *   `{entity:'用户', key:'手机号'}` 只命中同时满足的行——不做模糊匹配。
 * @param ctx {now}
 */
export function makeRevocation(revocations, p = {}, { now } = {}) {
    const target = String(p.target ?? '');
    if (!REVOCATION_TARGETS.includes(target)) {
        throw new Error(`撤销目标非法：${target || '(空)'}——只接受 ${REVOCATION_TARGETS.join(' / ')}`);
    }
    const mode = p.mode === undefined ? 'revoke' : String(p.mode);
    if (!REVOCATION_MODES.includes(mode)) {
        throw new Error(`撤销模式非法：${mode}——只接受 ${REVOCATION_MODES.join(' / ')}`);
    }
    if (!Number.isInteger(p.turn) || p.turn < 1) throw new Error('撤销的 turn 必须是正整数');
    const reason = String(p.reason ?? '').trim();
    if (reason.length < 4) throw new Error('撤销必须写 reason（至少 4 字）——撤销是审计事件，不是静默删除');
    const rowId = typeof p.rowId === 'string' && p.rowId.trim() !== '' ? p.rowId.trim() : null;
    const match = p.match === undefined || p.match === null ? null : p.match;
    if (rowId === null && match === null) throw new Error('撤销必须指定 rowId 或 match——不接受「删掉全部」这种模糊意图');
    if (match !== null) {
        if (typeof match !== 'object' || Array.isArray(match)) throw new Error('match 必须是对象（字段等值表）');
        const keys = Object.keys(match);
        if (keys.length === 0) throw new Error('match 不能是空对象——撤销必须能定位到具体行');
    }
    return {
        id: nextRevocationId(revocations),
        target,
        mode,
        ...(rowId !== null ? { rowId } : { match }),
        turn: p.turn,
        reason,
        by: typeof p.by === 'string' && p.by.trim() !== '' ? p.by.trim() : 'agent',
        ts: typeof now === 'string' && now !== '' ? now : null,
    };
}

/** 一行是否被某条撤销命中（rowId 优先；否则 match 全字段等值）。 */
export function matchesRevocation(row, revocation) {
    if (row === null || typeof row !== 'object') return false;
    if (typeof revocation?.rowId === 'string' && revocation.rowId !== '') {
        return row.rowId === revocation.rowId;
    }
    const match = revocation?.match;
    if (match === null || typeof match !== 'object') return false;
    const keys = Object.keys(match);
    if (keys.length === 0) return false;
    return keys.every((k) => String(row[k] ?? '') === String(match[k] ?? ''));
}

/** 单行是否已被撤销（面板给审计行打 _revoked 标记用）。 */
export function isRevoked(row, revocations, target) {
    const list = (revocations ?? []).filter((r) => r?.target === target);
    return list.some((r) => matchesRevocation(row, r));
}

/** 逻辑撤销：从视图里剔除被 revoke/redact/purge 的行（三种模式在「是否可见」上一致）。 */
export function filterRevoked(rows, revocations, target) {
    const list = (revocations ?? []).filter((r) => r?.target === target);
    if (list.length === 0) return rows;
    return rows.filter((row) => !list.some((r) => matchesRevocation(row, r)));
}

/** 物理删除：purge 模式把命中行整行移除。 */
export function purgeRows(rows, revocations, target) {
    const list = (revocations ?? []).filter((r) => r?.target === target && r.mode === 'purge');
    if (list.length === 0) return rows;
    return rows.filter((row) => !list.some((r) => matchesRevocation(row, r)));
}

/** 内容擦除：把命中行的可读内容清空，保留骨架（rowId/turn/entity/key/subject/verb）。 */
export function redactRow(row) {
    if (row === null || typeof row !== 'object') return row;
    const out = { ...row, erased: true, value: '[已擦除]', note: '', ts: row.ts };
    if ('info' in out) out.info = '[已擦除]';
    if ('action' in out) out.action = '[已擦除]';
    if ('statement' in out) out.statement = '[已擦除]';
    // 证据/规则/步骤/目标里都可能留原文
    if (out.evidence !== undefined) out.evidence = { kind: 'erased', source: '[已擦除]', quote: '' };
    if ('rule' in out) out.rule = '[已擦除]';
    if (Array.isArray(out.steps)) out.steps = [];
    if ('goal' in out) out.goal = '[已擦除]';
    if ('conclusion' in out) out.conclusion = { ...(out.conclusion ?? {}), value: '[已擦除]' };
    // 交接/常设页的正文字段（v0.27.0 补全）：此前 redact 模式对 handoffs/pages 只标
    // erased 不擦内容——summary/from/question 留在盘上，「内容擦除」名不副实。
    if ('summary' in out) out.summary = '[已擦除]';
    if ('handoffSummary' in out) out.handoffSummary = '[已擦除]';
    if ('question' in out) out.question = '[已擦除]';
    if ('text' in out) out.text = '[已擦除]';
    if (out.recipe !== undefined) out.recipe = '[已擦除]';
    delete out.dependsOn;
    delete out.premises;
    return out;
}

/** 对账本行应用全部 redact 撤销（写侧调用：擦除后落盘，原文物理消失）。 */
export function applyRedactions(rows, revocations, target) {
    const list = (revocations ?? []).filter((r) => r?.target === target && r.mode === 'redact');
    if (list.length === 0) return rows;
    return rows.map((row) => (list.some((r) => matchesRevocation(row, r)) ? redactRow(row) : row));
}

/** 撤销日志的审计视图（面板/简报用）：按目标分组计数。 */
export function revocationSummary(revocations) {
    const byTarget = {};
    for (const r of revocations ?? []) {
        const t = String(r?.target ?? '');
        byTarget[t] = (byTarget[t] ?? 0) + 1;
    }
    return { total: (revocations ?? []).length, byTarget };
}