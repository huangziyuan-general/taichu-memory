// lib/facts.js — 事实账本（谁的世界是什么样）。
//
// 移植自 novel-forge facts 账本。泛化决策（与原版的三处不同，都是有意为之）：
//   ① chapter → turn：语义锚点从「第 N 章」换成「第 N 轮时间锚」。
//   ② **证据写入强制**：原版「提供了才校验、不提供不拦」（向后兼容口子）；
//      这里收紧为**每条写入必须带 evidence**——通用 agent 场景没有「本章正文」
//      兜底，模型编一条事实、后面所有推演跟着错，这个口子不留。
//      界定两类合法写入：
//        · kind:'quote'（默认）—— evidence = { source, quote }，quote 必须
//          在 source 文本里逐字（忽略空白）找到，verifyEvidence 负责；
//        · kind:'asserted' —— 人工/设定迁移类写入，quote 可省，但 source 必填
//          且账本里显形（谁也不能悄悄「手动」一条）。裁决权在人，不在模型。
//   ③ 不做 status 三态：通用场景暂不需要 unknown/pending，要了再加。
//
// 纯函数，零 io，零依赖。

import { timeline as coreTimeline, latestRows as coreLatestRows } from './ledger-core.js';
import { canonicalEvidencePayload } from './evidence-sign.js';

// Ed25519 签名（opt-in）：为什么加——quote 逐字校验的前提是「原文还在本地且没被改」。
// 原文一旦被篡改，所有依赖它的 evidence 静默失效，账本不会报错。
// 签名字段 evidence.sig 是 { kind, source, quote } 的 Ed25519 签名（hex），
// 验签失败 → 拒收（比 quote 不命中更硬的告警）。
// 默认关闭：不传 signer/verifier 时行为与 0.4.x 完全一致，零依赖红线不变。
// 签名器/验签器由调用方注入（evidence-sign.js 提供工厂函数），
// 库本身不持密钥——纯函数纪律不变。

function clipValue(v, max = 40) {
    const s = String(v ?? '');
    return s.length <= max ? s : `${s.slice(0, max)}…`;
}

/** 证据归一化（忽略全部空白差异）——写入校验与 verifyEvidence 共用同一口径。 */
export const normEvidence = (s) => String(s ?? '').replace(/\s+/g, '');

/** quote 类证据归一后的最小长度：4 字以下几乎必然在文本里撞上，是仪式不是证据。 */
export const MIN_EVIDENCE_CHARS = 4;

/** 事实重要度缺省值（0-100）：只有显式传入才落 importance 字段，旧行不漂移。 */
export const DEFAULT_IMPORTANCE = 50;

/** 重要度归一：非数字/超界一律夹到 0-100 的整数，畸形直接抛（不静默改数）。 */
export function normalizeImportance(raw, label = 'importance') {
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new Error(`${label} 必须是 0-100 的数字（收到：${String(raw)}）`);
    return Math.max(0, Math.min(100, Math.round(n)));
}

/**
 * 校验一条证据是否真的在来源文本里。
 * 返回 null = 通过；字符串 = 违规原因。asserted 类直接通过（不验引文）。
 *
 * @param verifier 可选：(payload: string, sigHex: string) => boolean。
 *   如果 evidence.sig 存在且 verifier 可用，先验签——验签失败直接拒收，
 *   不再走 quote 逐字校验（签名被篡改比引文缺失更硬）。
 */
export function verifyEvidence(evidence, sourceText, verifier = null) {
    if (evidence === null || typeof evidence !== 'object') throw new Error('evidence 必须是对象');
    // 签名字段存在 → 先验签，比 quote 缺失更硬的告警
    if (typeof evidence.sig === 'string' && evidence.sig !== '' && verifier !== null) {
        if (typeof verifier !== 'function') throw new Error('verifier 必须是函数');
        const payload = canonicalEvidencePayload(evidence);
        if (!verifier(payload, evidence.sig)) {
            return '证据签名校验失败（原文可能已被篡改）——拒收';
        }
    }
    const kind = evidence.kind === 'asserted' ? 'asserted' : 'quote';
    if (kind === 'asserted') return null;
    if (typeof sourceText !== 'string') throw new Error('sourceText 必须是字符串（quote 类证据必须有来源文本可比）');
    const q = normEvidence(evidence.quote);
    if (q.length < MIN_EVIDENCE_CHARS) {
        return `证据太短（忽略空白后 ${q.length} 字，至少 ${MIN_EVIDENCE_CHARS} 字）——请摘一条能定位到「这条事实从哪来」的完整短句`;
    }
    if (!normEvidence(sourceText).includes(q)) {
        return '证据在来源文本里逐字找不到（忽略空白差异）——证据必须摘自来源原句，不许改写转述；要么改 quote，要么这条事实不落账';
    }
    return null;
}

/** 证据形状校验 + 归一。非法直接抛（fail-closed）。 */
function normalizeEvidence(e, label) {
    if (e === null || typeof e !== 'object') {
        throw new Error(`${label}: facts 写入必须带 evidence { source, quote } 或 { kind:'asserted', source }——没有证据的事实不落账`);
    }
    const kind = e.kind === 'asserted' ? 'asserted' : 'quote';
    const source = typeof e.source === 'string' ? e.source.trim() : '';
    if (source === '') throw new Error(`${label}: evidence.source 不能为空——每条事实必须注明从哪来（会话 id / 消息引用 / 文档名）`);
    if (kind === 'quote') {
        const quote = typeof e.quote === 'string' ? e.quote.trim() : '';
        if (quote === '') throw new Error(`${label}: quote 类证据必须带 quote（来源原句）——改写转述不算证据`);
        return { kind, source, quote };
    }
    return { kind, source, quote: typeof e.quote === 'string' ? e.quote.trim() : '' };
}

/**
 * 追加事实更新；返回 {facts, added, conflicts}。
 *
 * 冲突规则：同 entity+key 的最新记录与本次值不同、且 latest.turn === turn
 * —— 同一时间锚内改值视为可疑（重写未换锚点），拒绝；补录更早锚点或跨锚点
 * 改值是合法的世界知识更新（「用户改口了」「文档过期了」），放行并留历史。
 *
 * 注意：本函数只做**形状**校验（证据必须带、字段必须齐）；quote 是否真的在
 * 来源文本里，由调用方拿 sourceText 调 verifyEvidence 判定（纯函数不读文件）。
 *
 * @param facts   既有账本行数组
 * @param updates [{entity, key, value, note?, evidence}]
 * @param ctx {turn, now, signer?} 时间锚与时间戳（纯函数不取钟，调用方传入）
 *   signer 可选：(payload: string) => string(hex)。传入后自动对 evidence 签名，
 *   写入 evidence.sig 字段。不传 = 与 0.4.x 行为一致。
 */
export function applyFactUpdates(facts, updates, { turn, now, signer = null } = {}) {
    if (!Number.isInteger(turn) || turn < 1) throw new Error('turn 必须是正整数');
    if (typeof now !== 'string' || now === '') throw new Error('now 必填（ISO 时间戳）——纯函数不取钟，由调用方传入');
    if (signer !== null && typeof signer !== 'function') throw new Error('signer 必须是函数或 null');
    const next = [...facts];
    const added = [];
    const conflicts = [];
    for (const u of updates) {
        if (u === null || typeof u !== 'object') throw new Error('fact 更新必须是对象');
        const { entity, key, value } = u;
        if (typeof entity !== 'string' || entity.trim() === '') throw new Error('fact.entity 不能为空');
        if (typeof key !== 'string' || key.trim() === '') throw new Error('fact.key 不能为空');
        if (value === undefined || value === null || String(value).trim() === '') {
            throw new Error(`fact.value 不能为空（${entity}.${key}）`);
        }
        const note = typeof u.note === 'string' ? u.note : '';
        const evidence = normalizeEvidence(u.evidence, `${entity}.${key}`);
        // opt-in 签名：signer 可用时自动签 evidence，写入 sig 字段
        if (signer !== null) {
            evidence.sig = signer(canonicalEvidencePayload(evidence));
        }
        // 依赖声明（可选）：「这条事实的成立依赖另一条事实仍成立」。词法严格
        // （实体+键全名），不做模糊匹配——依赖是硬关系，模糊匹配会让失效告警不可对账。
        const dependsOn = normalizeDependsOn(u.dependsOn, `${entity}.${key}`);
        const history = next.filter((f) => f.entity === entity && f.key === key);
        const latest = history[history.length - 1];
        if (latest !== undefined && latest.value !== value && latest.turn === turn) {
            conflicts.push({
                entity,
                key,
                current: latest.value,
                attempted: value,
                reason: `「${entity}.${key}」当前为「${clipValue(latest.value)}」（第${latest.turn}轮起），同一时间锚内改为「${clipValue(value)}」被拒绝`
                    + '——同一键在同一锚点只落一行终态；世界知识真的变了，请落到实际变化的轮号并备注。',
            });
            continue;
        }
        if (latest !== undefined && latest.value === value) continue; // 同值幂等跳过
        const fact = {
            entity, key, value: String(value), turn, note, ts: now, evidence,
            ...(u.importance !== undefined ? { importance: normalizeImportance(u.importance, `${entity}.${key} importance`) } : {}),
            ...(dependsOn !== undefined ? { dependsOn } : {}),
        };
        next.push(fact);
        added.push(fact);
    }
    return { facts: next, added, conflicts };
}

/** 依赖声明归一：[{entity, key, expected?}] 严格词法；缺省 / 空数组 = 无依赖（不写字段，旧数据不漂移）。 */
function normalizeDependsOn(raw, label) {
    if (raw === undefined || raw === null) return undefined;
    if (!Array.isArray(raw)) throw new Error(`${label}: dependsOn 必须是数组（缺省请省略，不要传 null 以外的脏值）`);
    if (raw.length === 0) return undefined;
    return raw.map((d, i) => {
        if (d === null || typeof d !== 'object') throw new Error(`${label}: dependsOn[${i}] 必须是 {entity, key} 对象`);
        const e = String(d.entity ?? '').trim();
        const k = String(d.key ?? '').trim();
        if (e === '' || k === '') throw new Error(`${label}: dependsOn[${i}] 缺 entity 或 key——依赖必须指向具体实体·键`);
        const o = { entity: e, key: k };
        if (d.expected !== undefined && d.expected !== null) o.expected = String(d.expected);
        return o;
    });
}

/**
 * 依赖失效检查（纯函数，零 io）。某条事实声明了 dependsOn，而被依赖方截至
 * currentTurn 已断链或改值——该事实进入「失效待复核」，由调用方（briefing /
 * 门禁）决定阻断还是告警。
 *
 * 判据（TME 依赖传播同思想，但只告警不改值——世界知识不是任务图，依赖失效是
 * 语义事件，裁决权在人，代码只把「哪条依赖断了」摆到台面上）：
 *   · 被依赖键截至 currentTurn 没有最新值 → broken（依赖断链）
 *   · 声明了 expected 且被依赖方当前值 ≠ expected → stale（前提变了）
 * 无 dependsOn 声明的事实不参与检查。
 *
 * @returns [{entity, key, value, turn, dependsOn, broken:[{entity,key}], stale:[{entity,key,current}]}]
 *   broken/stale 都为空的事实不出现。
 */
export function dependencyWarnings(facts, currentTurn) {
    // Infinity / 缺省 = 不设时点上限（briefing 在「此刻」看全量失效）；其他非正整数 fail-closed
    const upTo = currentTurn === null || currentTurn === undefined || currentTurn === Number.POSITIVE_INFINITY ? null : currentTurn;
    if (upTo !== null && (!Number.isInteger(upTo) || upTo < 1)) throw new Error('currentTurn 必须是正整数或 Infinity/缺省');
    const latest = latestFactRows(facts, { upTo });
    const out = [];
    for (const { f } of latest.values()) {
        if (!Array.isArray(f.dependsOn) || f.dependsOn.length === 0) continue;
        const broken = [];
        const stale = [];
        for (const dep of f.dependsOn) {
            const depRow = latest.get(dep.entity + "\u0000" + dep.key);
            if (depRow === undefined) {
                broken.push({ entity: dep.entity, key: dep.key });
            } else if (dep.expected !== undefined && depRow.f.value !== dep.expected) {
                stale.push({ entity: dep.entity, key: dep.key, current: depRow.f.value });
            }
        }
        if (broken.length === 0 && stale.length === 0) continue;
        out.push({ entity: f.entity, key: f.key, value: f.value, turn: f.turn, dependsOn: f.dependsOn, broken, stale });
    }
    return out;
}

/** 依赖失效的简报段（与超期承诺同位——代码算出来的硬告警，置顶优先）。 */
export function dependencyDigest(facts, currentTurn, { limit = 20 } = {}) {
    const list = dependencyWarnings(facts, currentTurn).slice(0, limit);
    if (list.length === 0) return [];
    const lines = [`⚠ 事实依赖失效 ${list.length} 条（前提变了 / 依赖断链，需复核）：`];
    for (const w of list) {
        const parts = [];
        if (w.broken.length > 0) parts.push(`断链 ${w.broken.map((b) => `${b.entity}·${b.key}`).join('、')}`);
        if (w.stale.length > 0) parts.push(`前提变了 ${w.stale.map((x) => `${x.entity}·${x.key}→${x.current}`).join('、')}`);
        lines.push(`  ${w.entity}·${w.key}（第${w.turn}轮）：${parts.join('；')}`);
    }
    return lines;
}

/** 事实行守卫：畸形行不参与时间线（与 ledger-core 共享纪律）。 */
function isValidFactRow(f) {
    return f !== null && typeof f === 'object'
        && typeof f.entity === 'string' && f.entity !== ''
        && typeof f.key === 'string' && f.key !== ''
        && Number.isInteger(f.turn);
}

/**
 * 账本时间线（唯一一份「哪些行参与当前值竞逐、按什么顺序」的判据）。
 * 排序逻辑收敛到 ledger-core.timeline()。
 * @returns Array<{ f: object, i: number }> 时间升序
 */
export function factTimeline(facts, { upTo = null } = {}) {
    const tl = coreTimeline(facts, { isValidRow: isValidFactRow, upTo });
    return tl.map(({ r, i }) => ({ f: r, i }));
}

/**
 * 截至第 n 轮，每个 entity·key 的最新一行。
 * @returns Map<string, {f, i}> key = `${entity}\u0000${key}`
 */
export function latestFactRows(facts, { upTo = null } = {}) {
    const map = coreLatestRows(facts, {
        isValidRow: isValidFactRow,
        upTo,
        getGroupKey: (r) => `${r.entity}\u0000${r.key}`,
    });
    const out = new Map();
    for (const [k, { r, i }] of map) out.set(k, { f: r, i });
    return out;
}

/** 查询：按 entity/key 过滤，取每个 entity+key 的最新值。
 *  `sinceTurn` 只做结果过滤：当前值锚号小于它就当作没这条账。 */
export function queryFacts(facts, { entity, key, sinceTurn } = {}) {
    const rows = [];
    for (const { f } of latestFactRows(facts).values()) {
        if (entity !== undefined && f.entity !== entity) continue;
        if (key !== undefined && f.key !== key) continue;
        if (sinceTurn !== undefined && f.turn < sinceTurn) continue;
        rows.push({ ...f });
    }
    return rows.sort((a, b) => a.entity.localeCompare(b.entity) || a.key.localeCompare(b.key));
}

/**
 * 第 n 轮时点的状态快照（时点推演）。
 * 取 turn <= n 的全部记录，每个 entity+key 保留锚号最大的一条（同锚多条取最后写入）。
 */
export function factsAt(facts, turn, { entities, keys } = {}) {
    if (!Number.isInteger(turn) || turn < 1) throw new Error('turn 必须是正整数');
    const wantEntities = Array.isArray(entities) && entities.length > 0 ? entities : null;
    const wantKeys = Array.isArray(keys) && keys.length > 0 ? keys : null;
    const picked = [];
    for (const { f } of latestFactRows(facts, { upTo: turn }).values()) {
        if (wantEntities !== null && !wantEntities.includes(f.entity)) continue;
        if (wantKeys !== null && !wantKeys.includes(f.key)) continue;
        picked.push(f);
    }
    return picked
        .sort((a, b) => String(a.entity).localeCompare(String(b.entity)) || String(a.key).localeCompare(String(b.key)))
        .map((f) => ({
            entity: f.entity, key: f.key, value: f.value, turn: f.turn, note: f.note ?? '',
            // 双时间戳：recordedTurn 是「写这条时账本推进到第几轮」，backfilled 是「事后补记」。
            // 时点重放要区分「当时就知道」与「后来补记成当时」，这两个字段是唯一判据。
            ...(f.recordedTurn !== undefined ? { recordedTurn: f.recordedTurn } : {}),
            ...(f.backfilled === true ? { backfilled: true } : {}),
        }));
}

/** 单实体的状态演化线：全部变更记录按锚号升序（回答「X 的世界认知怎么一步步变成这样」）。 */
export function statusTimeline(facts, entity, { keys } = {}) {
    if (typeof entity !== 'string' || entity.trim() === '') throw new Error('entity 不能为空');
    const wantKeys = Array.isArray(keys) && keys.length > 0 ? keys : null;
    return factTimeline(facts)
        .filter(({ f }) => f.entity === entity && (wantKeys === null || wantKeys.includes(f.key)))
        .map(({ f }) => ({ turn: f.turn, key: f.key, value: f.value, note: f.note ?? '' }));
}

/** 紧凑摘要行：「用户·时区: UTC+8（第3轮起）」。注入上下文用。
 *
 *  排序纪律（v0.7.0 修正）：cast 命中优先 → importance 降序 → turn 降序 → 实体/键。
 *  原实现按实体字母序，超预算时被砍掉的是「字母靠后」的事实而不是「不重要」的
 *  ——静默丢弃最要紧的东西，是上下文里最隐蔽的错误。截断时显式说明截了多少条，
 *  让调用方知道该去检索而不是以为这就是全部。 */
export function factsDigest(facts, { entities, limit = 40, canon = null } = {}) {
    const rows = queryFacts(facts, {});
    const norm = typeof canon === 'function' ? canon : (x) => x;
    const cast = Array.isArray(entities) && entities.length > 0 ? new Set(entities.map(norm)) : null;
    const castWeight = (r) => (cast === null || cast.has(norm(r.entity)) ? 0 : 1);
    rows.sort((a, b) =>
        (castWeight(a) - castWeight(b))
        || ((b.importance ?? DEFAULT_IMPORTANCE) - (a.importance ?? DEFAULT_IMPORTANCE))
        || (b.turn - a.turn)
        || String(a.entity).localeCompare(String(b.entity))
        || String(a.key).localeCompare(String(b.key)));
    const shown = rows.slice(0, limit);
    const lines = shown.map((r) => {
        // transition 行渲染「旧值 → 新值（第 N 轮变更）」，正常行渲染「值（第 N 轮起）」
        if (r.kind === 'transition') return renderTransition(r);
        const kind = r.evidence?.kind === 'asserted' ? '·人工' : '';
        const backfill = r.backfilled === true ? '·补录' : '';
        return `${r.entity}·${r.key}: ${r.value}（第${r.turn}轮起${kind}${backfill}）`;
    });
    if (rows.length > shown.length) {
        lines.push(`（共 ${rows.length} 条事实，按重要度/新近度取前 ${shown.length} 条；其余用 taichu_recall 检索，或 brief 的 entities 过滤）`);
    }
    return lines;
}

// ── 冲突感知摄取：状态迁移（借鉴 inite-brain conflict-aware ingest）─────────
//
// 为什么：同锚改值拒绝是终态账纪律（「同一键在同一锚点只落一行终态」）。
// 但「用户说部署在 TKE，后来改成了 ACK」是合法的状态迁移，不是错误。
// applyFactTransition 是显式调用：我知道旧值是什么，我主动做迁移。
// 写入的 transition 行 kind:'transition'，时点快照里参与竞逐（同锚取 turn 最大），
// 但 briefing 渲染时标成「TKE → ACK（第 9 轮变更）」，让「值变了」成为可审计事件。

/**
 * 追加一条状态迁移记录。与 applyFactUpdates 的区别：
 * ① 必须显式声明 from（旧值）——调用方已知旧值，不是猜测。
 * ② from 与最新值不一致时仍允许写入（记录的是「从 X 变成 Y」，不是「Y 覆盖 X」）。
 * ③ 写入行 kind 标记为 transition，briefing 渲染有独立分支。
 *
 * @param facts   既有账本行数组
 * @param opts {entity, key, from, to, evidence, note?}
 * @param ctx {turn, now, signer?}
 * @returns {facts, added, conflict}
 *   conflict: null = 正常写入；对象 = from 与最新值不匹配（警告不拒收，记录差异）。
 */
export function applyFactTransition(facts, { entity, key, from, to, evidence, note = '' }, { turn, now, signer = null } = {}) {
    if (typeof entity !== 'string' || entity.trim() === '') throw new Error('fact.entity 不能为空');
    if (typeof key !== 'string' || key.trim() === '') throw new Error('fact.key 不能为空');
    if (typeof from !== 'string' || from === '') throw new Error('transition.from 不能为空——状态迁移必须声明旧值');
    if (to === undefined || to === null || String(to).trim() === '') throw new Error('transition.to 不能为空');
    if (!Number.isInteger(turn) || turn < 1) throw new Error('turn 必须是正整数');
    if (typeof now !== 'string' || now === '') throw new Error('now 必填（ISO 时间戳）');

    const toStr = String(to);
    if (from === toStr) {
        // 同值迁移无意义，不写
        return { facts, added: [], conflict: null };
    }

    const normEv = normalizeEvidence(evidence, `${entity}.${key}`);
    if (signer !== null) {
        if (typeof signer !== 'function') throw new Error('signer 必须是函数或 null');
        normEv.sig = signer(canonicalEvidencePayload(normEv));
    }

    // 取最新值对比 from：不匹配不拒收（调用方可能基于更早的时点做迁移），
    // 但记录差异让 briefing 能显形「你声明的旧值与实际不符」。
    const history = facts.filter((f) => f.entity === entity && f.key === key);
    const latest = history[history.length - 1];
    let conflict = null;
    if (latest !== undefined && latest.value !== from) {
        conflict = {
            entity,
            key,
            declaredFrom: from,
            actualLatest: latest.value,
            actualTurn: latest.turn,
            reason: `「${entity}.${key}」你声明的旧值是「${clipValue(from)}」，但账本里最新值是「${clipValue(latest.value)}」（第${latest.turn}轮起）——迁移基准可能已过期`,
        };
    }

    const transition = {
        entity,
        key,
        value: toStr,
        turn,
        note: note || '',
        ts: now,
        evidence: normEv,
        kind: 'transition',
        from,
    };
    const next = [...facts, transition];
    return { facts: next, added: [transition], conflict };
}

/**
 * 迁移行渲染：「TKE → ACK（第 9 轮变更）」。
 * 给 briefing 用——transition 行在摘要里与正常行同位，但标注了变更方向。
 */
export function renderTransition(fact) {
    const kind = fact.evidence?.kind === 'asserted' ? '·人工' : '';
    return `${fact.entity}·${fact.key}: ${fact.from} → ${fact.value}（第${fact.turn}轮变更${kind}）`;
}
