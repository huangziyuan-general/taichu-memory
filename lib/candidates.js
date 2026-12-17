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

import { applyFactUpdates, verifyEvidence, normalizeOrigin, normalizeCommitment } from './facts.js';
import { TRUST_LEVELS } from './trust.js';

export const CANDIDATE_KINDS = ['fact', 'alias'];
export const CANDIDATE_STATUSES = ['pending', 'accepted', 'rejected'];
/**
 * 来源通道（写入时点打标的不可变维度，对标 agentmemory 的 origin channel）：
 * 这条候选是**谁的嘴**进来的——人工确认 / agent 自动抽取 / 工具产出 / 外部导入。
 * 证据闸管的是「内容出处」（evidence.source），origin 管的是「谁写的」，两者正交；
 * 缺省 user（手工路径旧行为不变），自动面必须显式打 agent，导入打 import。
 * 与 facts.ORIGIN_CHANNELS 单一口径（归一走 normalizeOrigin，这里多写一个死值
 * 只会让上游打标后炸在归一层——v0.27.0 收口删掉 shared）。
 */
export const CANDIDATE_ORIGINS = ['user', 'agent', 'tool', 'import'];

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
        // origin 在归一层校验（带 at 下标）：缺省不打字段（人工通道零漂移），显式值必须白名单
        const origin = p.origin === undefined ? undefined : normalizeOrigin(p.origin, `${at} origin`);
        const trust = normalizeTrust(p.trust, `${at} trust`);
        const commitment = normalizeCommitment(p.commitment, `${at} commitment`);
        return { kind, entity, key, value, importance, evidence: { source, quote }, note: str(p.note), ...(origin !== undefined ? { origin } : {}), ...(trust !== undefined ? { trust } : {}), ...(commitment !== undefined ? { commitment } : {}) };
    }
    const alias = str(p.alias);
    const canonical = str(p.canonical);
    if (alias === '') throw new Error(`${at}.alias 不能为空`);
    if (canonical === '') throw new Error(`${at}.canonical 不能为空`);
    if (alias === canonical) throw new Error(`${at}.alias 不能等于 canonical（自己指向自己不是别名）`);
    const aOrigin = p.origin === undefined ? undefined : normalizeOrigin(p.origin, `${at} origin`);
    const aTrust = normalizeTrust(p.trust, `${at} trust`);
    return { kind, alias, canonical, evidence: { source, quote }, note: str(p.note), ...(aOrigin !== undefined ? { origin: aOrigin } : {}), ...(aTrust !== undefined ? { trust: aTrust } : {}) };
}

// trust（v0.22.0）：信任级白名单（与 lib/trust.js 的 TRUST_LEVELS 单一来源）。
// 归一化输入（raw 提案）在此校验；已归一输入（带 evidence）在 addCandidates 只透传不重验
//（同 origin 纪律：脏值在源头已被拒）。缺省不打字段（旧数据零漂移）。
function normalizeTrust(raw, label) {
    if (raw === undefined) return undefined;
    if (typeof raw !== 'string' || !TRUST_LEVELS.includes(raw)) {
        throw new Error(`${label} 只认 ${TRUST_LEVELS.join(' / ')}（收到「${String(raw)}」）——信任级是枚举，不接受转述`);
    }
    return raw;
}

const sameProposal = (row, p) =>
    row.kind === p.kind &&
    (p.kind === 'fact'
        ? row.entity === p.entity && row.key === p.key && row.value === p.value
        : row.alias === p.alias && row.canonical === p.canonical);

/**
 * 把归一化后的候选追加进池（pending）。已存在的同内容 pending 候选跳过，不重复入池。
 *
 * 拒绝封锁（v0.22.0，借鉴 sleep 的 refused_collision：被拒想法不能靠换一批文件
 * 就当新条目回来）：同内容**已被人拒过**（池里有 status='rejected' 的相同候选）
 * 的提案不再入池——自动抽取把同一句再捞一遍就会反复回流刷屏。解锁是**内容变化**
 * （sameProposal 严格比对，值改一个字符 = 新事实，正常入池）或人清掉那条 rejected
 * 审计行（被拒是判断不是队列条目，重提等于推翻判断，必须显式）。
 *
 * @param opts.suppressRejected 缺省 true（拒绝封锁生效）；false = 老行为（同内容可再入池）
 * @returns {{rows: object[], added: object[], skipped: number, suppressed: object[], suppressedCount: number}}
 *   suppressed = [{index, matchedRowId, reason}]——被拒绝封锁挡下的提案（如实上报，不静默）。
 */
export function addCandidates(rows, proposals, { turn, now, maxPerCall = 20, suppressRejected = true } = {}) {
    if (!Array.isArray(rows)) throw new Error('候选池必须是数组');
    if (!Array.isArray(proposals)) throw new Error('proposals 必须是数组');
    if (proposals.length > maxPerCall) throw new Error(`一次最多提 ${maxPerCall} 条候选（收到 ${proposals.length}）——小步提，便于逐条确认`);
    const out = rows.slice();
    const added = [];
    let skipped = 0;
    const pending = out.filter((r) => r && r.status === 'pending');
    // 拒绝封锁（v0.22.0）：池里的 rejected 行 = 人做过的判断，同内容不回流
    const rejectedRows = suppressRejected
        ? out.filter((r) => r && r.status === 'rejected')
        : [];
    const suppressed = [];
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
        // 拒绝封锁：同内容被拒过 → 不入池，如实记一条（谁挡的、匹配了哪条审计行）
        const hit = rejectedRows.find((r) => sameProposal(r, p));
        if (hit !== undefined) {
            suppressed.push({
                index: i,
                matchedRowId: hit.rowId,
                reason: `内容与人第${hit.decidedTurn ?? '?'}轮拒过的 ${hit.rowId}（by ${hit.decidedBy ?? 'user'}）相同——被拒是判断不是队列条目，不回流；要重提就改内容（新事实）或清掉那条 rejected 审计行`,
            });
            continue;
        }
        const row = {
            rowId: `C${turn}-${next}`,
            kind: p.kind,
            status: 'pending',
            evidence: p.evidence,
            note: p.note ?? '',
            // origin 已在 normalizeProposal 层校验（归一化输入）或上游显式打标的已归一输入
            //（raw 直通分支），这里只透传不重验（脏值在源头已被拒）
            ...(p.origin !== undefined ? { origin: p.origin } : {}),
            // trust（v0.22.0）：上游（autoPropose/挖掘）用 capTrust 封顶后打在候选上的信任级，
            // 原样透传进池（不重验——封顶在源头已做，这里只是搬运）。缺省不写字段（零漂移）。
            ...(p.trust !== undefined ? { trust: p.trust } : {}),
            // commitment（v0.26.0，承诺轴）：与 trust 同纪律——上游显式打标才透传（autoPropose
            // 自动抽取在 commitmentAxis 开时打 considered；人 accept 时可升级 adopted）
            ...(p.commitment !== undefined ? { commitment: p.commitment } : {}),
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
    return { rows: out, added, skipped, suppressed, suppressedCount: suppressed.length };
}

export function pendingCandidates(rows, { limit = 20 } = {}) {
    return (Array.isArray(rows) ? rows : []).filter((r) => r && r.status === 'pending').slice(0, limit);
}

/**
 * 全量计数 pending 候选（不截断）。
 * 为什么单独一个：pendingCandidates 的 limit 是「展示截断」语义，池上限闸与
 * 上报计数误用它会让 `length >= 40` 永假（.length ≤ 20）。countPending 无截断。
 */
export function countPending(rows) {
    return (Array.isArray(rows) ? rows : []).filter((r) => r && r.status === 'pending').length;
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
                ...(candidate.origin !== undefined ? { origin: candidate.origin } : {}),
                // 承诺轴（v0.26.0）：候选上显式打的 commitment（autoPropose 开 commitmentAxis 时
                // 自动抽的 = considered）透传到落账行；人 accept 时可改（升级 adopted）
                ...(candidate.commitment !== undefined ? { commitment: candidate.commitment } : {}),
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