// lib/consolidate.js — 巩固与抽象（episodic → semantic，纯函数，零 io，零模型）。
//
// 为什么：账本只增不改，事实越攒越多，模型每轮只能看到「前 40 条摘要」——
// 「这个用户总是要求先灰度」「这套环境改过三次口径」这类**跨事实的规律**永远浮不出来。
// 巩固不是再写一条事实，而是**带前提的归纳**：
//   · 每条抽象必须挂 covers（从哪些账本行归纳来的）与 evidence（原文引文）；
//   · covers 必须是提交时点已存在的前提（禁未来前提）；
//   · 前提后来被改值/撤销 → 代码把这条抽象标 stale，不静默当真。
//
// 两条入口：
//   ① consolidationCandidates：确定性候选（同键变更 ≥3 次、实体画像 ≥3 键），零模型，
//      只给「这里值得归纳」的信号 + 覆盖行，采不采由模型/人决定；
//   ② applyAbstractions：模型提交抽象，形状与前提由代码强制（不过闸不入账）。
//
// 抽象永远不是事实：简报里单独一段，标注归纳自几条前提；失效单独告警。

import { latestFactRows, factTimeline } from './facts.js';

export const ABSTRACTION_KINDS = ['summary', 'pattern', 'preference'];

/** 同键变更几次才值得归纳成一条 pattern。 */
export const MIN_CHANGE_CHAIN = 3;

/** 实体至少几个键才值得归纳成一份 summary。 */
export const MIN_PROFILE_KEYS = 3;

const clip = (v, max = 24) => {
    const s = String(v ?? '');
    return s.length <= max ? s : `${s.slice(0, max)}…`;
};

/**
 * 确定性巩固候选（零模型）。
 * @param p.facts   事实账本（已撤销过滤）
 * @param p.atTurn  可选时点：只看第 N 轮及以前
 * @returns [{kind, entity, text, covers:[rowId], reason}]
 *   covers 只收有 rowId 的行（没有 rowId 的库用户数据无法挂前提，候选里如实跳过）。
 */
export function consolidationCandidates({ facts = [], atTurn = null, limit = 20 } = {}) {
    const upTo = Number.isInteger(atTurn) ? atTurn : null;
    const tl = factTimeline(facts, { upTo }).map(({ f }) => f).filter((f) => typeof f.rowId === 'string' && f.rowId !== '');
    const out = [];

    // ① 同键变更链：一个键被改过 ≥3 次 → 「这个口径总在变」值得记成 pattern
    const byKey = new Map();
    for (const f of tl) {
        const k = `${f.entity}\u0000${f.key}`;
        const list = byKey.get(k) ?? [];
        list.push(f);
        byKey.set(k, list);
    }
    for (const list of byKey.values()) {
        if (list.length < MIN_CHANGE_CHAIN) continue;
        const entity = list[0].entity;
        const key = list[0].key;
        const values = list.map((f) => String(f.value));
        out.push({
            kind: 'pattern',
            entity,
            text: `「${entity}·${key}」变更过 ${list.length} 次（${values.map((v) => clip(v, 12)).join(' → ')}）——值总在变，做决定前先确认当前值`,
            covers: list.map((f) => f.rowId),
            reason: `同键变更 ${list.length} 次（阈值 ${MIN_CHANGE_CHAIN}）`,
        });
    }

    // ② 实体画像：一个实体有 ≥3 个键的当前值 → 值得归纳成一份 summary
    const latest = latestFactRows(facts, { upTo });
    const byEntity = new Map();
    for (const { f } of latest.values()) {
        if (typeof f.rowId !== 'string' || f.rowId === '') continue;
        const list = byEntity.get(f.entity) ?? [];
        list.push(f);
        byEntity.set(f.entity, list);
    }
    for (const [entity, list] of byEntity) {
        if (list.length < MIN_PROFILE_KEYS) continue;
        out.push({
            kind: 'summary',
            entity,
            text: `「${entity}」已知画像：${list.map((f) => `${f.key}=${clip(f.value, 12)}`).join('；')}`,
            covers: list.map((f) => f.rowId),
            reason: `实体 ${list.length} 个键（阈值 ${MIN_PROFILE_KEYS}）`,
        });
    }

    return out.sort((a, b) => b.covers.length - a.covers.length).slice(0, limit);
}

/**
 * 确定性证据绑定（零模型版拟稿，v0.18.0）：给巩固候选（已带 kind/text/covers），
 * 代码把 evidence 从 covers 行的 quote 类证据逐字取来——与 draftAbstractions
 * （LLM 版）同一口径：covers 不许扩大/缩窄，引文全部来自已落账行的原文，
 * 没有任何一行是模型新造的。sleeptime 触发器（dsh-entry 自动整合）用它，
 * 不碰出网面。
 *
 * @param candidates consolidationCandidates 的产物（每个 {kind, text, covers, ...}）
 * @param facts      事实账本（已撤销过滤）
 * @returns applyAbstractions 可直接接受的输入数组（covers/evidence 已绑定；
 *   covers 行全是 asserted（无引文）的候选被跳过——没有引文的归纳不背书，留给人）
 */
export function bindConsolidationEvidence(candidates, facts) {
    if (!Array.isArray(candidates)) throw new Error('candidates 必须是数组');
    const factsById = new Map((Array.isArray(facts) ? facts : []).filter((f) => typeof f?.rowId === 'string' && f.rowId !== '').map((f) => [f.rowId, f]));
    const out = [];
    for (const c of candidates) {
        if (c === null || typeof c !== 'object') continue;
        const covers = Array.isArray(c.covers) ? c.covers.map((r) => String(r ?? '').trim()).filter(Boolean) : [];
        if (covers.length === 0) continue;
        const evidence = [];
        for (const rowId of covers) {
            const f = factsById.get(rowId);
            if (f === undefined || f.evidence?.kind === 'asserted') continue;
            if (typeof f.evidence?.source === 'string' && typeof f.evidence?.quote === 'string' && f.evidence.quote.trim() !== '') {
                evidence.push({ source: f.evidence.source, quote: f.evidence.quote });
            }
        }
        if (evidence.length === 0) continue; // 无引文可绑：这条候选放弃（不背书无出处归纳）
        out.push({
            kind: c.kind,
            text: String(c.text ?? '').trim(),
            ...(typeof c.entity === 'string' && c.entity.trim() !== '' ? { entity: c.entity.trim() } : {}),
            covers,
            evidence,
            note: `确定性绑定（covers/evidence 由代码从已落账行取，零模型）：${String(c.reason ?? '')}`,
        });
    }
    return out;
}

/** 前提行索引（facts + cognition 的 rowId → 行）。 */
function premiseIndex(facts, cognitionRows) {
    const map = new Map();
    for (const f of facts ?? []) if (typeof f.rowId === 'string' && f.rowId !== '') map.set(f.rowId, f);
    for (const c of cognitionRows ?? []) if (typeof c.rowId === 'string' && c.rowId !== '') map.set(c.rowId, c);
    return map;
}

function normalizeEvidenceList(raw, label) {
    if (!Array.isArray(raw) || raw.length === 0) {
        throw new Error(`${label}: 抽象必须带 evidence 数组（至少一条原文引文）——归纳也要有出处`);
    }
    return raw.map((e, i) => {
        if (e === null || typeof e !== 'object') throw new Error(`${label}: evidence[${i}] 必须是 {source, quote}`);
        const source = String(e.source ?? '').trim();
        const quote = String(e.quote ?? '').trim();
        if (source === '' || quote === '') throw new Error(`${label}: evidence[${i}] 的 source/quote 都不能为空——抽象也要逐字可回查`);
        return { source, quote };
    });
}

/**
 * 提交抽象（形状 + 前提由代码强制）。
 *
 * @param abstractions 既有抽象账本
 * @param inputs [{kind, text, entity?, covers:[rowId], evidence:[{source,quote}], confidence?}]
 * @param ctx {turn, now, facts, cognitionRows}
 * @returns {abstractions, added, rejected, skipped}
 *   rejected / skipped 都带原因：拒收不是静默吞，是让调用方知道哪条前提没对上。
 */
export function applyAbstractions(abstractions, inputs, { turn, now, facts = [], cognitionRows = [] } = {}) {
    if (!Number.isInteger(turn) || turn < 1) throw new Error('turn 必须是正整数');
    if (typeof now !== 'string' || now === '') throw new Error('now 必填（ISO 时间戳）');
    if (!Array.isArray(inputs)) throw new Error('abstractions 必须是数组');
    const premises = premiseIndex(facts, cognitionRows);
    const existing = new Set((abstractions ?? []).map((a) => `${a.kind}\u0000${a.text}`));
    const next = [...(abstractions ?? [])];
    const added = [];
    const rejected = [];
    const skipped = [];
    for (let i = 0; i < inputs.length; i += 1) {
        const input = inputs[i];
        const label = `abstractions[${i}]`;
        if (input === null || typeof input !== 'object' || Array.isArray(input)) {
            rejected.push({ index: i, reason: `${label} 必须是对象` });
            continue;
        }
        const kind = String(input.kind ?? '');
        if (!ABSTRACTION_KINDS.includes(kind)) {
            rejected.push({ index: i, reason: `${label}.kind 只能是 ${ABSTRACTION_KINDS.join(' / ')}` });
            continue;
        }
        const text = String(input.text ?? '').trim();
        if (text.length < 4) {
            rejected.push({ index: i, reason: `${label}.text 太短（至少 4 字）——抽象要能独立读懂` });
            continue;
        }
        const covers = Array.isArray(input.covers) ? [...new Set(input.covers.map((c) => String(c ?? '').trim()).filter(Boolean))] : [];
        if (covers.length === 0) {
            rejected.push({ index: i, reason: `${label}.covers 不能为空——没有前提的归纳是猜测，不是巩固` });
            continue;
        }
        let evidence;
        try {
            evidence = normalizeEvidenceList(input.evidence, label);
        } catch (err) {
            rejected.push({ index: i, reason: err.message });
            continue;
        }
        // 前提必须此刻已存在，且不得是「未来」的行（补录未来的前提等于用后见之明冒充当时归纳）
        const missing = [];
        const future = [];
        for (const rowId of covers) {
            const row = premises.get(rowId);
            if (row === undefined) { missing.push(rowId); continue; }
            if (Number.isInteger(row.turn) && row.turn > turn) future.push(rowId);
        }
        if (missing.length > 0) {
            rejected.push({ index: i, reason: `${label}.covers 指向不存在的行：${missing.join('、')}——前提必须已落账（撤销/擦除过的不算）` });
            continue;
        }
        if (future.length > 0) {
            rejected.push({ index: i, reason: `${label}.covers 含未来前提：${future.join('、')}——归纳只能用提交时点已知的事实` });
            continue;
        }
        const dedupeKey = `${kind}\u0000${text}`;
        if (existing.has(dedupeKey)) {
            skipped.push({ index: i, reason: '同 kind+text 已存在（幂等跳过）' });
            continue;
        }
        const row = {
            kind,
            text,
            ...(typeof input.entity === 'string' && input.entity.trim() !== '' ? { entity: input.entity.trim() } : {}),
            covers,
            evidence,
            ...(input.confidence !== undefined ? { confidence: clampConfidence(input.confidence, label) } : {}),
            turn,
            ts: now,
        };
        existing.add(dedupeKey);
        next.push(row);
        added.push(row);
    }
    return { abstractions: next, added, rejected, skipped };
}

function clampConfidence(raw, label) {
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new Error(`${label}.confidence 必须是 0-100 的数字`);
    return Math.max(0, Math.min(100, Math.round(n)));
}

/**
 * 前提失效检测：抽象挂的 covers 行被改值 / 撤销 / 物理删除后，抽象就不再可信。
 *
 * @param ctx {facts, cognitionRows, atTurn?}
 * @returns [{rowId, text, kind, broken:[rowId], stale:[{cover, entity, key, currentValue, currentTurn, byRowId}]}]
 */
export function abstractionWarnings(abstractions, { facts = [], cognitionRows = [], atTurn = null } = {}) {
    const upTo = Number.isInteger(atTurn) ? atTurn : null;
    const current = latestFactRows(facts, { upTo });
    const present = premiseIndex(facts, cognitionRows);
    const latestByGroup = new Map();
    for (const { f } of current.values()) latestByGroup.set(`${f.entity}\u0000${f.key}`, f);
    const out = [];
    for (const a of abstractions ?? []) {
        if (a === null || typeof a !== 'object' || !Array.isArray(a.covers)) continue;
        const broken = [];
        const stale = [];
        for (const rowId of a.covers) {
            if (!present.has(rowId)) { broken.push(rowId); continue; }
            const cover = present.get(rowId);
            if (typeof cover.entity !== 'string' || typeof cover.key !== 'string') continue; // 认知行不做值比对
            const latest = latestByGroup.get(`${cover.entity}\u0000${cover.key}`);
            if (latest === undefined || latest.rowId === rowId) continue;
            // 同键已有更新的一行 → 前提变了（同值重写不算：那只是重复落账）
            if (String(latest.value) === String(cover.value)) continue;
            stale.push({
                cover: rowId, entity: cover.entity, key: cover.key,
                currentValue: latest.value, currentTurn: latest.turn, byRowId: latest.rowId ?? null,
            });
        }
        if (broken.length === 0 && stale.length === 0) continue;
        out.push({ rowId: a.rowId ?? null, kind: a.kind, text: a.text, turn: a.turn, broken, stale });
    }
    return out;
}

/** 简报段：抽象（非事实）。 */
export function abstractionDigest(abstractions, { limit = 8 } = {}) {
    const rows = (abstractions ?? []).slice(0, limit);
    if (rows.length === 0) return [];
    return rows.map((a) => `${a.kind}·${clip(a.text, 80)}（归纳自 ${a.covers?.length ?? 0} 条前提，第${a.turn}轮）`);
}

/** 简报段：抽象前提失效（硬告警位）。 */
export function abstractionStaleDigest(warnings, { limit = 12 } = {}) {
    const list = (warnings ?? []).slice(0, limit);
    if (list.length === 0) return [];
    const lines = [`⚠ 抽象前提失效 ${warnings.length} 条（归纳可能已不成立，需复核）：`];
    for (const w of list) {
        const parts = [];
        if (w.broken.length > 0) parts.push(`前提已不可见 ${w.broken.join('、')}`);
        if (w.stale.length > 0) parts.push(`前提变了 ${w.stale.map((s) => `${s.entity}·${s.key}→${clip(s.currentValue)}`).join('、')}`);
        lines.push(`  ${w.kind}「${clip(w.text, 60)}」: ${parts.join('；')}`);
    }
    return lines;
}