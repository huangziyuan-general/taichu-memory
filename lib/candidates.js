// 太初记忆 · 抽取候选池
//
// 问题：全文手写 facts 的成本高到没人愿意用——「自动抽取」是记忆产品的必选项。
// 但自动抽取与「证据闸 + 时点 + 可撤销」是本项目的底线，不能为了自动化把它们拆掉。
//
// 所以这里做的是「候选池」而不是「自动落账」：
//   模型抽取 → 每条候选在网络索引里做逐字证据核验（不过就不进池）
//   → 进 pending 池（不参与任何召回/简报）
//   → 用户用 CLI 逐条 accept/reject（accept 才真正写入 facts/aliases，仍过证据闸）
//
// 这样自动化的收益（模型帮你抽）和治理的底线（人确认、可追溯、可撤销）同时成立。

import { applyFactUpdates, verifyEvidence } from './facts.js';

export const CANDIDATE_KINDS = ['fact', 'alias'];
export const CANDIDATE_STATUSES = ['pending', 'accepted', 'rejected'];

const str = (v) => (typeof v === 'string' ? v.trim() : '');

/**
 * 校验并归一化一条候选。字段错误直接抛错（带下标，便于模型自纠）。
 */
export function normalizeProposal(p, index = 0) {
    const at = `candidates[${index}]`;
    if (p === null || typeof p !== 'object' || Array.isArray(p)) throw new Error(`${at} 必须是对象`);
    const kind = str(p.kind);
    if (!CANDIDATE_KINDS.includes(kind)) throw new Error(`${at}.kind 必须是 fact 或 alias（收到「${kind}」）`);
    const source = str(p.source);
    const quote = str(p.quote);
    if (source === '') throw new Error(`${at}.source 不能为空——候选必须说清从哪段原文抽出来`);
    if (quote.length < 4) throw new Error(`${at}.quote 太短（至少 4 字，需逐字摘录原文）——证据闸不接受转述`);
    if (kind === 'fact') {
        const entity = str(p.entity);
        const key = str(p.key);
        if (entity === '') throw new Error(`${at}.entity 不能为空`);
        if (key === '') throw new Error(`${at}.key 不能为空`);
        const value = p.value === undefined || p.value === null ? '' : String(p.value).trim();
        if (value === '') throw new Error(`${at}.value 不能为空`);
        const importance = Number.isInteger(p.importance) ? p.importance : undefined;
        return { kind, entity, key, value, importance, evidence: { source, quote }, note: str(p.note) };
    }
    const alias = str(p.alias);
    const canonical = str(p.canonical);
    if (alias === '') throw new Error(`${at}.alias 不能为空`);
    if (canonical === '') throw new Error(`${at}.canonical 不能为空`);
    if (alias === canonical) throw new Error(`${at}.alias 不能等于 canonical（自己指向自己不是别名）`);
    return { kind, alias, canonical, evidence: { source, quote }, note: str(p.note) };
}

const sameProposal = (row, p) =>
    row.kind === p.kind &&
    (p.kind === 'fact'
        ? row.entity === p.entity && row.key === p.key && row.value === p.value
        : row.alias === p.alias && row.canonical === p.canonical);

/**
 * 把归一化后的候选追加进池（pending）。已存在的同内容 pending 候选跳过，不重复入池。
 * @returns {{rows: object[], added: object[], skipped: number}}
 */
export function addCandidates(rows, proposals, { turn, now, maxPerCall = 20 } = {}) {
    if (!Array.isArray(rows)) throw new Error('候选池必须是数组');
    if (!Array.isArray(proposals)) throw new Error('proposals 必须是数组');
    if (proposals.length > maxPerCall) throw new Error(`一次最多提 ${maxPerCall} 条候选（收到 ${proposals.length}）——小步提，便于逐条确认`);
    const out = rows.slice();
    const added = [];
    let skipped = 0;
    const pending = out.filter((r) => r && r.status === 'pending');
    let next = 1;
    for (const r of out) {
        const m = /^C\d+-(\d+)$/.exec(String(r?.rowId ?? ''));
        if (m) next = Math.max(next, Number(m[1]) + 1);
    }
    for (let i = 0; i < proposals.length; i += 1) {
        const raw = proposals[i];
        // 兼容两种输入：未归一化的原始候选（带 source/quote）与已归一化的候选（带 evidence）。
        // 插件路径先 normalize 再过证据闸，这里不能再报「source 不能为空」。
        const p = raw && raw.evidence && (raw.entity !== undefined || raw.alias !== undefined)
            ? raw
            : normalizeProposal(raw, i);
        if (pending.some((r) => sameProposal(r, p))) {
            skipped += 1;
            continue;
        }
        const row = {
            rowId: `C${turn}-${next}`,
            kind: p.kind,
            status: 'pending',
            evidence: p.evidence,
            note: p.note ?? '',
            createdTurn: turn,
            ts: now,
            ...(p.kind === 'fact'
                ? { entity: p.entity, key: p.key, value: p.value, ...(p.importance !== undefined ? { importance: p.importance } : {}) }
                : { alias: p.alias, canonical: p.canonical }),
        };
        next += 1;
        out.push(row);
        added.push(row);
        pending.push(row);
    }
    return { rows: out, added, skipped };
}

export function pendingCandidates(rows, { limit = 20 } = {}) {
    return (Array.isArray(rows) ? rows : []).filter((r) => r && r.status === 'pending').slice(0, limit);
}

export function decideCandidate(rows, rowId, { status, turn, now, by = 'user' } = {}) {
    if (!CANDIDATE_STATUSES.includes(status) || status === 'pending') throw new Error(`status 只能是 accepted 或 rejected（收到「${status}」）`);
    const out = rows.slice();
    const idx = out.findIndex((r) => r && r.rowId === rowId);
    if (idx < 0) throw new Error(`候选 ${rowId} 不存在`);
    if (out[idx].status !== 'pending') throw new Error(`候选 ${rowId} 已经是 ${out[idx].status}，不能重复裁决`);
    out[idx] = { ...out[idx], status, decidedTurn: turn, decidedBy: by, decidedAt: now };
    return { rows: out, row: out[idx] };
}

/**
 * 应用一条 accepted 候选：fact 走 applyFactUpdates（内部做同轮冲突判定 + 证据核验），
 * alias 追加一条别名行。任何一步失败都抛错——CLI 会把错误原样打给用户，不静默吞。
 *
 * @param {object} candidate 池里的候选行
 * @param {{facts: object[], aliases: object[], turn: number, now: string, quoteCorpusOf: (source: string) => Promise<string|null>}} input
 */
export async function applyAcceptedCandidate(candidate, { facts, aliases, turn, now, quoteCorpusOf }) {
    if (!candidate || candidate.status !== 'accepted') throw new Error('只能应用 accepted 状态的候选');
    const evidence = { kind: 'quote', source: candidate.evidence.source, quote: candidate.evidence.quote };
    const corpus = await quoteCorpusOf(evidence.source);
    if (corpus === null) throw new Error(`候选 ${candidate.rowId}：来源「${evidence.source}」不在索引里，无法核验引文——先 taichu_index 存入原文`);
    const err = verifyEvidence(evidence, corpus);
    if (err !== null) throw new Error(`候选 ${candidate.rowId} 的证据在来源「${evidence.source}」里找不到：${err}`);
    if (candidate.kind === 'fact') {
        const res = applyFactUpdates(facts, [
            {
                entity: candidate.entity,
                key: candidate.key,
                value: candidate.value,
                evidence,
                ...(candidate.importance !== undefined ? { importance: candidate.importance } : {}),
            },
        ], { turn, now });
        if (res.conflicts.length > 0) throw new Error(`候选 ${candidate.rowId} 落账被拒：${res.conflicts[0].reason}`);
        if (res.added.length === 0) throw new Error(`候选 ${candidate.rowId} 与已有事实同值（幂等跳过）——无需重复确认`);
        return { facts: res.facts, aliases, applied: { kind: 'fact', row: res.added[0] } };
    }
    const current = aliases.find((r) => r && r.alias === candidate.alias);
    if (current && current.canonical !== candidate.canonical) {
        throw new Error(`候选 ${candidate.rowId}：别名「${candidate.alias}」已指向「${current.canonical}」，要改必须显式 replace（这是历史映射，不许悄悄改）`);
    }
    if (current) throw new Error(`候选 ${candidate.rowId}：别名「${candidate.alias}」已存在`);
    const row = { alias: candidate.alias, canonical: candidate.canonical, turn, now, note: candidate.note ?? '' };
    return { facts, aliases: [...aliases, row], applied: { kind: 'alias', row } };
}