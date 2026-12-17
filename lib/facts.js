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
import { attentionScore, dormantCount, DEFAULT_HALF_LIFE_TURNS, attentionScoreWithAccess, usedAccess } from './decay.js';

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
 * 来源通道（v0.18.0，写入时点打标的不可变维度，对标 agentmemory 的 origin channel）：
 * 这条记忆是**谁的嘴**进来的——与 evidence.source（内容出处）正交：
 *   user   人工直接确认/录入（缺省，旧行不漂）
 *   agent  模型自动抽取的产物（自动面必须显式打，人一眼分清「agent 说的」与「人说的」）
 *   import 外部记忆系统导入（迁移通道，导入不背书但来源维度要留痕）
 *   tool   工具产出（技能结算/推导回流这类结构化写入）
 * 账本行缺 origin 字段 = 历史行视为 user，读侧过滤用「缺省即 user」口径，
 * 不给旧数据补字段（零行为变化红线）。
 */
export const ORIGIN_CHANNELS = ['user', 'agent', 'import', 'tool', 'auto'];

/** origin 归一：缺省 user；显式值必须在白名单（不认识的通道直接抛，不静默归 user）。 */
export function normalizeOrigin(raw, label = 'origin') {
    if (raw === undefined || raw === null) return 'user';
    if (!ORIGIN_CHANNELS.includes(raw)) {
        throw new Error(`${label} 只认 ${ORIGIN_CHANNELS.join(' / ')}（收到「${String(raw)}」）——来源通道是审计维度，不认识的宁可直接报错`);
    }
    return raw;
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
    // 一次快照，边写边更新——不能每条 update 都重扫全账：写入 100 条事实时
    // 每条都调 latestFactRows 是 O(N·M)，1e4 行账本上单次批量写入要几百毫秒。
    // 语义与逐条重算完全一致：快照按 (turn, 下标) 取截至本锚的最新行，新追加的行
    // 下标最大，同锚覆盖旧行（append-only 数组序即写入序）。
    const latest = latestFactRows(next, { upTo: turn });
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
        // 归一延迟到 effDependsOn（升级行要继承原行依赖，见下）。
        // 当前值必须按**时间线**取（turn + 原始下标），不能用数组尾：
        // 账本允许补录早期锚点，数组尾 ≠ 时间最新。用数组尾会出两种错：
        //   ① 补录一行后它成了「最新」，之后再写回更晚轮次的值会被误判成重复值静默跳过；
        //   ② 补录之后同锚改值再也拦不住（latest.turn 已经不是本锚）。
        const groupKey = `${entity}\u0000${key}`;
        const latestRow = latest.get(groupKey)?.f;
        if (latestRow !== undefined && latestRow.value !== value && latestRow.turn === turn) {
            conflicts.push({
                entity,
                key,
                current: latestRow.value,
                attempted: value,
                reason: `「${entity}.${key}」当前为「${clipValue(latestRow.value)}」（第${latestRow.turn}轮起），同一时间锚内改为「${clipValue(value)}」被拒绝`
                    + '——同一键在同一锚点只落一行终态；世界知识真的变了，请落到实际变化的轮号并备注。',
            });
            continue;
        }
        // 同值幂等跳过；例外：不改值、只升级 hard/pinned 标记不算重复——铁律要能后补。
        // 升级不是「重写一条裸行」：原行的维度元数据必须随行继承（否则升个 hard
        // 会把 importance/dependsOn/origin/hard 全剥掉——依赖告警静默消失、硬约束
        // 审计被下一次改值绕过）。
        const sameValue = latestRow !== undefined && latestRow.value === value;
        const markerUpgrade = sameValue
            && ((u.hard === true && latestRow.hard !== true) || (u.pinned === true && latestRow.pinned !== true));
        if (sameValue && !markerUpgrade) continue;
        // 升级行的继承基底：原行已有维度 > 本次显式传入 > 缺省不写。硬位只升不降
        // （hard/pinned 一旦为 true，后续升级不得把对方冲掉）。
        const inherited = markerUpgrade ? latestRow : null;
        const effImportance = u.importance !== undefined ? u.importance : inherited?.importance;
        const effOrigin = u.origin !== undefined ? u.origin : inherited?.origin;
        const effEventAt = u.eventAt !== undefined ? u.eventAt : inherited?.eventAt;
        const effValidUntil = u.validUntil !== undefined ? u.validUntil : inherited?.validUntil;
        const effCommitment = u.commitment !== undefined ? u.commitment : inherited?.commitment;
        const effHard = u.hard === true || inherited?.hard === true;
        const effPinned = u.pinned === true || inherited?.pinned === true;
        // 升级不改值：本次没带 note 就沿袭原行的 note（「为什么是这个值」的上下文不因补标记而断）
        const effNote = markerUpgrade && note === '' && typeof inherited?.note === 'string' ? inherited.note : note;
        // 依赖归一一次（u.dependsOn 或继承自原行——原行已是归一形状，再过一遍闸无妨）
        const effDependsOn = normalizeDependsOn(
            u.dependsOn !== undefined ? u.dependsOn : inherited?.dependsOn,
            `${entity}.${key}`,
        );
        // 硬约束（v0.21.0，借鉴 Trail-code 的 always-follow）：跨轮覆盖 hard 事实必须带
        // overrideNote（≥4 字说明理由）——铁律能被改，但改动必须留审计，不悄悄绕。
        // 同锚改值走上面的拒绝纪律（hard 不豁免「同一锚点只落一行终态」）。
        // supersedes（v0.25.0，llm-wiki 的 derived_events 纪律词法版）：跨轮改值时新行
        // **显式指认被顶掉的行 rowId**——as-of 谱系可沿链行走，不靠同键轮序推断。
        // 同值标记升级（含同轮）也落链：升级行顶掉原行成为现行代表，不落链则
        // versionChain 从 head 走不到历史行，forget chain 会漏撤。只在被顶行真带
        // rowId（dsh 壳 stampRows 打的时钟号）时写字段：纯函数直用不打戳的调用方
        // 被顶行无 rowId，不写（旧数据零漂移，不猜号）。
        const supersedesOf = (latestRow !== undefined && typeof latestRow.rowId === 'string' && latestRow.rowId !== ''
            && (markerUpgrade || (latestRow.value !== value && latestRow.turn !== turn)))
            ? latestRow.rowId : null;
        const hardOverrideOf = (latestRow !== undefined && latestRow.hard === true
            && latestRow.value !== value && latestRow.turn !== turn) ? latestRow : null;
        let overrideNote = null;
        if (hardOverrideOf !== null) {
            overrideNote = typeof u.overrideNote === 'string' ? u.overrideNote.trim() : '';
            if (overrideNote.length < 4) {
                conflicts.push({
                    entity,
                    key,
                    current: latestRow.value,
                    attempted: value,
                    reason: `「${entity}.${key}」是硬约束（hard，第${hardOverrideOf.turn}轮起）——跨轮覆盖必须带 ≥4 字 overrideNote 说明理由（Trail-code always-follow 纪律：改铁律可以，悄悄绕不行）`,
                });
                continue;
            }
        }
        const fact = {
            entity, key, value: String(value), turn, note: effNote, ts: now, evidence,
            ...(effImportance !== undefined ? { importance: normalizeImportance(effImportance, `${entity}.${key} importance`) } : {}),
            ...(effDependsOn !== undefined ? { dependsOn: effDependsOn } : {}),
            ...(effOrigin !== undefined ? { origin: normalizeOrigin(effOrigin, `${entity}.${key} origin`) } : {}),
            // 硬约束 / 永久标记（v0.21.0）：只存显式 true（缺省不写字段，旧数据零漂移）。
            // hard = 跨轮改值须 overrideNote；pinned = 衰减地板 1 + 排除自动遗忘计划。
            // 升级路径继承原行硬位：hard 行补 pinned 不许把 hard 冲掉（只升不降）。
            ...(effHard ? { hard: true } : {}),
            ...(effPinned ? { pinned: true } : {}),
            // 双时钟 + 有效区间（v0.22.0，借鉴 sleep 的 ts/event_at + Zep 的 valid 区间）：
            // 只在**显式给出**时写字段（缺省不写，旧数据零漂移）——
            //   eventAt：这条事实描述的是**第几轮时点的状态**（记录时 turn ≠ 事件时；
            //            补录「上周定的」= turn 是当前、eventAt 是更早的锚）。空 = 没说明事件时，绝不猜；
            //   validUntil：事实显式失效的轮号（bi-temporal「失效不删」：行仍在账本、
            //            as-of 重放可见，只是读侧可标「已过期」）。升级路径随行继承。
            ...(Number.isInteger(effEventAt) ? { eventAt: effEventAt } : {}),
            ...(Number.isInteger(effValidUntil) ? { validUntil: effValidUntil } : {}),
            // 覆盖审计（v0.21.0）：谁盖掉了一条 hard 事实、第几轮、为什么——事后可对账
            ...(hardOverrideOf !== null ? { hardOverride: { of: hardOverrideOf.turn, note: overrideNote } } : {}),
            // 版本链（v0.25.0，llm-wiki derived_events 纪律词法版）：跨轮改值 / 同值升级时
            // 指认被顶行——as-of 谱系沿链行走、forget 可按链撤整版本线，不靠轮序推「顶掉了谁」
            ...(supersedesOf !== null ? { supersedes: supersedesOf } : {}),
            // 承诺程度轴（v0.26.0，cairn claim-qualification 词法版）：显式给出才写字段，
            // 旧行零漂移；rejected 的现行值读侧摘出（不进简报/召回），留痕不删。
            // 升级路径随行继承（不改值只补标记，承诺程度不变）。
            ...(effCommitment !== undefined ? { commitment: normalizeCommitment(effCommitment, `${entity}.${key} commitment`) } : {}),
        };
        next.push(fact);
        added.push(fact);
        // 新行是本锚内最后写入的一行 → 它就是该键的新快照（与重扫一次等价）
        latest.set(groupKey, { f: fact, i: next.length - 1 });
    }
    return { facts: next, added, conflicts };
}

// ── 承诺程度轴（v0.26.0，借鉴 cairn claim-qualification 的 commitment 枚举）──────
// 一条主张被以什么程度主张——adopted（已采纳，现行主张）/ considered（仅考虑过，
// 不是决定）/ rejected（已否决：留痕但绝不再当现行主张注入）。旧行无该字段 =
// adopted（缺省不打字段，零漂移）。rejected 是「否决也是判断」——删了下次还得重判，
// 但读侧视图必须把它从「世界状态」里摘出去（进账本与审计，不进简报/召回面）。
export const COMMITMENTS = ['adopted', 'considered', 'rejected'];

/** 承诺程度归一：显式给出才写字段，值必须白名单（脏值直接报错，不猜不降档）。 */
export function normalizeCommitment(raw, label = 'commitment') {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== 'string' || !COMMITMENTS.includes(raw)) {
        throw new Error(`${label} 只认 ${COMMITMENTS.join(' / ')}（收到「${String(raw)}」）——承诺程度是枚举，不接受转述`);
    }
    return raw;
}

/** 一行事实的承诺程度（旧数据无字段 = adopted，缺省行为不变）。 */
export function commitmentOf(row) {
    const c = row?.commitment;
    return COMMITMENTS.includes(c) ? c : 'adopted';
}

/** 读侧谓词：该键的现行值是否可当「现行主张」注入（rejected 的现行值摘出简报/召回）。 */
export function isCurrentClaim(row) {
    return commitmentOf(row) !== 'rejected';
}

/**
 * 过滤出「可注入的现行事实」（v0.26.0）：rejected 承诺的现行键不参与
 * 简报/召回（否决也是判断，留痕不删，但绝不再当现行主张注入）。
 * 旧数据无 commitment 字段 = 全 adopted = 本函数对旧账本是恒等映射（零变化）。
 */
export function filterRejectedClaims(facts) {
    if (!Array.isArray(facts)) throw new Error('facts 必须是数组');
    return facts.filter((f) => isCurrentClaim(f));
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
 *   · 被依赖键截至 currentTurn 没有最新值 → broken（依赖断链，前提**没了**）
 *   · 声明了 expected 且被依赖方当前值 ≠ expected → stale（前提**改值**）
 * 无 dependsOn 声明的事实不参与检查。
 *
 * reconfirmation 分型（v0.26.0，cairn CONTEXT.md 的 Reconfirmation suggestion 概念）：
 *   · stale（前提改值）= **challenge**——「新证据挑战了记录的前提，但不足以判结论已失效」，
 *     结论可能仍成立，动作是**重新确认**（reaffirm）而非撤销；stale 行带 `challenge: true`。
 *   · broken（前提没了）= 前提本身撤销/断链，结论失去支撑，动作是复核是否要撤。
 * 两型语义不同，话术跟着分——不能把「前提改了」一律当「已失效」（会把仍成立的结论误杀）。
 *
 * @returns [{entity, key, value, turn, dependsOn,
 *            broken:[{entity,key}], stale:[{entity,key,current,challenge:true}]}]
 *   broken/stale 都为空的事实不出现。
 */
export function dependencyWarnings(facts, currentTurn) {
    // Infinity / 缺省 = 不设时点上限（briefing 在「此刻」看全量失效）；其他非正整数 fail-closed
    const upTo = currentTurn === null || currentTurn === undefined || currentTurn === Number.POSITIVE_INFINITY ? null : currentTurn;
    if (upTo !== null && (!Number.isInteger(upTo) || upTo < 1)) throw new Error('currentTurn 必须是正整数或 Infinity/缺省');
    const latest = latestFactRows(facts, { upTo });
    const out = [];
    for (const { f } of latest.values()) {
        // rejected 承诺的现行键不参与依赖检查（v0.27.0 收口）：被否决的主张已不是
        // 现行断言，它的 dependsOn 不该再触发「前提变了」告警——与简报/召回的
        // filterRejectedClaims 同一口径，否则 rejected 行在 brief 面隐形、在告警面还活着。
        if (f.commitment === 'rejected') continue;
        if (!Array.isArray(f.dependsOn) || f.dependsOn.length === 0) continue;
        const broken = [];
        const stale = [];
        for (const dep of f.dependsOn) {
            const depRow = latest.get(dep.entity + "\u0000" + dep.key);
            if (depRow === undefined) {
                broken.push({ entity: dep.entity, key: dep.key });
            } else if (dep.expected !== undefined && depRow.f.value !== dep.expected) {
                // 前提改值 = challenge（需重新确认，结论可能仍成立），不是「已失效」
                stale.push({ entity: dep.entity, key: dep.key, current: depRow.f.value, challenge: true });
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
        if (w.broken.length > 0) parts.push(`断链 ${w.broken.map((b) => `${b.entity}·${b.key}`).join('、')}（前提没了，结论失去支撑）`);
        if (w.stale.length > 0) {
            // reconfirmation 分型（v0.26.0）：前提改值 ≠ 结论已失效——结论可能仍成立，
            // 动作是「重新确认」不是「撤销」。话术如实分，不把 challenge 当成已失效。
            parts.push(`前提变了 ${w.stale.map((x) => `${x.entity}·${x.key}→${x.current}`).join('、')}（结论需重新确认，不一定是错）`);
        }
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

/**
 * 版本链（v0.25.0，llm-wiki 的 derived_events/谱系纪律词法版）：
 * 沿 `supersedes` 指认走一个 entity·key 的全部版本线（新→旧）。
 * 与「同键按轮序排」不同：只认**显式指认**的链——没写 supersedes 的历史行
 * （旧数据）不靠轮序猜，链里如实缺环（`gaps` 报断链处，as-of 谱系不造假）。
 *
 * @param facts 已撤销过滤的事实账本
 * @param p {entity, key, upTo?, maxDepth?}
 * @returns {
 *   chain: [{rowId, value, turn, head: boolean}],   // 新→旧；head = 链首（现行值）
 *   gaps: number,                                     // 断链数（某行的 supersedes 指到不存在的行）
 * }
 */
export function versionChain(facts, { entity, key, upTo = null, maxDepth = 64 } = {}) {
    if (typeof entity !== 'string' || entity.trim() === '') throw new Error('versionChain.entity 不能为空');
    if (typeof key !== 'string' || key.trim() === '') throw new Error('versionChain.key 不能为空');
    // 走 factTimeline（isValidFactRow 行守卫 + ledger-core 的 (turn, 下标) 双键序）：
    // 不能只按 turn 排——同值 hard/pinned 升级会在同一轮造出第二行，裸 turn 排序
    // 会把「先写入」的那条当 head，现行值行反而不在链里（forget chain 会漏撤现行行）。
    const rows = factTimeline(facts, { upTo })
        .filter(({ f }) => f.entity === entity && f.key === key);
    // 同 rowId 的重复行（畸形数据）：先到先得——后到的冒名行不许劫持链的走向
    const byId = new Map();
    for (const { f } of rows) {
        if (typeof f.rowId === 'string' && f.rowId !== '' && !byId.has(f.rowId)) byId.set(f.rowId, f);
    }
    const head = rows.length > 0 ? rows[rows.length - 1].f : null;
    const chain = [];
    let gaps = 0;
    let cur = head;
    let depth = 0;
    while (cur !== null && depth < maxDepth) {
        chain.push({ rowId: cur.rowId ?? null, value: cur.value, turn: cur.turn, head: depth === 0 });
        const parentId = typeof cur.supersedes === 'string' && cur.supersedes !== '' ? cur.supersedes : null;
        if (parentId === null) break; // 无指认 = 到链尾（正常，不算断）
        const parent = byId.get(parentId);
        if (parent === undefined) { gaps += 1; break; } // supersedes 指到不存在的行 = 断链，如实报
        cur = parent;
        depth += 1;
    }
    return { chain, gaps };
}

/**
 * 按版本线收集整链 rowId（forget 的 chain 撤除用：「撤这个值的整个演化史」
 * 一次指认，revoke 逐行留审计）。返回与账本序无关的去重 id 集合。
 */
export function chainRowIds(facts, { entity, key, upTo = null, maxDepth = 64 } = {}) {
    const { chain } = versionChain(facts, { entity, key, upTo, maxDepth });
    const seen = new Set();
    const out = [];
    for (const c of chain) {
        if (typeof c.rowId === 'string' && c.rowId !== '' && !seen.has(c.rowId)) {
            seen.add(c.rowId);
            out.push(c.rowId);
        }
    }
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
 *  让调用方知道该去检索而不是以为这就是全部。
 *
 *  遗忘曲线（v0.13.0）：给 currentTurn 时，importance 与 turn 合成注意力分数
 *  （0.5×重要度 + 0.5×2^(-Δt/半衰期)）排序——重要的事「老而不忘」，随手记的琐事
 *  自然退到后面。**不删任何一条**；休眠（久未变更且不重要）只计数显形。
 *  不给 currentTurn = 与旧版完全一致（库用户不受默认行为变化影响）。
 *
 *  访问加权（v0.19.0，借鉴 ai-memory access reinforcement）：可选 feedbackRows ——
 *  按每行证据来源在 feedback 账本里的 used 命中数提权（1+log2(1+n)/4，只增不减，
 *  对数封顶）。真实「被用过」的事实衰减得更慢；缺 feedbackRows = 旧行为零变化。
 */
export function factsDigest(facts, {
    entities, limit = 40, canon = null,
    currentTurn = null, halfLifeTurns = DEFAULT_HALF_LIFE_TURNS,
    feedbackRows = null,
} = {}) {
    // 承诺程度轴（v0.26.0）：rejected 的现行值摘出注入面（否决也是判断，绝不再当
    // 现行主张注入）；旧数据无 commitment 字段 = 全 adopted，本过滤对旧账本是恒等映射。
    const rows = filterRejectedClaims(queryFacts(facts, {}));
    const norm = typeof canon === 'function' ? canon : (x) => x;
    const cast = Array.isArray(entities) && entities.length > 0 ? new Set(entities.map(norm)) : null;
    const castWeight = (r) => (cast === null || cast.has(norm(r.entity)) ? 0 : 1);
    const decay = Number.isInteger(currentTurn);
    // 访问加权（v0.19.0）：按证据来源的 used 命中数提权（只增不减）。
    // feedbackRows 缺省 = 全 0，attn 退回原 attentionScore（零行为变化）。
    const withAccess = Array.isArray(feedbackRows) && feedbackRows.length > 0;
    const accessUsed = withAccess ? new Map() : null;
    if (withAccess) {
        // 只统计出现过一次的来源（避免全账本 × 全反馈 O(N×M)）
        const sources = new Set();
        for (const r of rows) {
            const s = r?.evidence?.source;
            if (typeof s === 'string' && s !== '') sources.add(s);
        }
        for (const s of sources) accessUsed.set(s, usedAccess(feedbackRows, s));
    }
    const attn = (r) => (decay
        ? attentionScoreWithAccess(r, currentTurn, { halfLifeTurns, accessUsed: withAccess ? (accessUsed.get(r?.evidence?.source) ?? 0) : 0 })
        : 0);
    rows.sort((a, b) =>
        (castWeight(a) - castWeight(b))
        || (decay ? attn(b) - attn(a) : 0)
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
        // 承诺轴（v0.26.0）：considered = 只是考虑过不是决定，显形出来（不冒充现行主张）
        const commit = commitmentOf(r) === 'considered' ? '·仅考虑' : '';
        return `${r.entity}·${r.key}: ${r.value}（第${r.turn}轮起${kind}${backfill}${commit}）`;
    });
    if (rows.length > shown.length) {
        lines.push(`（共 ${rows.length} 条事实，按重要度/新近度取前 ${shown.length} 条；其余用 taichu_recall 检索，或 brief 的 entities 过滤）`);
    }
    const dormant = decay ? dormantCount(rows, { currentTurn, halfLifeTurns }) : 0;
    if (dormant > 0) {
        lines.push(`（其中 ${dormant} 条久未变更且重要度低——未删除，只是排序靠后；判断前用 taichu_facts 查准确值，别把靠后当成过期或不存在）`);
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
    // 与 applyFactUpdates 同口径：按时间线取最新，不按数组尾（补录会让数组尾失真）。
    const latest = latestFactRows(facts).get(`${entity}\u0000${key}`)?.f;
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

// ── 写前冲突显形（v0.21.0，借鉴 engram 的 conflict surfacing + Trail-code 的 trail check）──
//
// engram 的方向：写入**当时**就把库里相关/矛盾的记忆行 ID 端出来给 agent 判断，
// 而不是事后读时才发现。Trail-code 的 trail check 更进一步——把「这条改动撞了谁定下
// 的决策」带出「谁·何时·为什么」。
//
// 太初落法（纯读、零模型、不拦写）：给一条**即将写入**的更新，扫既有账本，端出两类：
//   · conflicts = 同 entity+key 当前值不同、会被本条顶掉的行（若该行 hard/pinned 则显形）；
//   · related   = 同实体其他键 / 同键其他实体的现行事实（「这实体还知道这些」，供 agent
//                 判断「新值会不会和其中某条打架」）。
// 本模块只读不写、不裁决——冲突是信号不是拒收（拒收走 applyFactUpdates 的既有纪律）。
// 缺省（不传 update）= 零调用，零行为变化；旧调用方完全不感知。

// ── 双时钟与有效区间（v0.22.0，借鉴 sleep 的 ts/event_at + Zep 的 bi-temporal valid 区间）──
//
// 太初的账本行只有一个钟（turn = 记录时）。sleep 的两条纪律正好补洞：
//   ① event_at 只在记录**明说了日期**才写（空 = 没说，绝不猜）——「今天补记一个
//      早已被取代的状态」时，记录时是今天、事件时是上周，矛盾裁决/新旧判定要按
//      **事件时**排，否则补录行会被当成「更新的断言」喂回去；
//   ② 失效不删（Zep 的 invalid_at 区间）：事实带 validUntil = 显式失效轮号，行仍
//      在账本（as-of 重放可见），只是读侧可以标「已过期」。
// 两者都是**可选字段**（缺省不写，旧数据零漂移），判定纯函数。

/** 行的事件时钟（eventAt 优先、缺失退回记录 turn；双钟都缺 = undefined）。 */
export function eventClockOf(row) {
    if (row === null || typeof row !== 'object') return undefined;
    if (Number.isInteger(row.eventAt)) return row.eventAt;
    if (Number.isInteger(row.turn)) return row.turn;
    return undefined;
}

/** 双钟比较：a 是否在事件时间上**不晚于** b（缺钟的行排前，保守——没说明事件时不当最新）。 */
export function eventNotLater(a, b) {
    const ca = eventClockOf(a);
    const cb = eventClockOf(b);
    if (ca === undefined || cb === undefined) return ca === undefined || ca <= cb;
    return ca <= cb;
}

/**
 * 事实是否已显式过期（v0.22.0）：validUntil 是「失效发生在第几轮」——当前时点
 * 到达该轮（>=）即过期（与 dueTurn 的「到期日当天已超期」同一口径）。
 * 只判「读侧该不该标过期」，不删行（as-of 重放仍可见——失效不删，Zep 区间语义）。
 * 缺 validUntil / 缺 currentTurn = false（零变化）。
 */
export function isExpired(row, currentTurn) {
    if (row === null || typeof row !== 'object') return false;
    if (!Number.isInteger(row.validUntil) || !Number.isInteger(currentTurn)) return false;
    return currentTurn >= row.validUntil;
}

/**
 * 矛盾对裁决（sleep doctor 的「event_at 指名旧的一方」）：两条同键事实谁描述的是
 * **更旧的状态**——按事件时钟（eventClockOf），不是记录时间戳。
 * 用于「拿部分记忆的 agent 别把已取代的旧状态当新断言」的显形，纯读不裁决。
 * @returns 'a' | 'b' | 'simultaneous' | 'unknown'（双方都缺钟 = 无从比，unknown）
 */
export function adjudicateByEvent(a, b) {
    const ca = eventClockOf(a);
    const cb = eventClockOf(b);
    if (ca === undefined && cb === undefined) return 'unknown';
    if (ca === cb) return 'simultaneous';
    return ca < cb ? 'a' : 'b';
}

// ── 写前冲突显形（v0.21.0，借鉴 engram 的 conflict surfacing + Trail-code 的 trail check）──
// 本模块只读不写、不裁决——冲突是信号不是拒收；缺省不传 = 零调用零变化。

/**
 * 把一条**即将写入**的提案对着账本扫，端出会顶掉的现行事实 + 同实体相关事实。
 * @param facts 已撤销过滤的事实账本
 * @param p {entity, key, value, upTo?, limit?}  即将写入的那条（entity/key 定位，value 判冲突）
 * @returns {conflicts: [...], related: [...]}
 *   conflicts = 会被本条顶掉的同键现行行（带 hard/pinned/turn 标记）；
 *   related = 同实体其他键 + 同键其他实体的现行行（各 cap limit，缺省 5）。
 *   每项含 {entity, key, value, turn, rowId, hard, pinned, importance}。
 */
export function surfaceConflicts(facts, { entity, key, value, upTo = null, limit = 5 } = {}) {
    if (typeof entity !== 'string' || entity.trim() === '') throw new Error('surfaceConflicts.entity 不能为空');
    if (typeof key !== 'string' || key.trim() === '') throw new Error('surfaceConflicts.key 不能为空');
    const latest = latestFactRows(Array.isArray(facts) ? facts : [], { upTo });
    // shape：带「谁·何时·为什么」——Trail-code trail check 的冲突引用要能指名「谁定的、
    // 第几轮、当初为什么」。origin/turn 行上就有；note 是写账时人/agent 留的理由。
    const shape = (f) => ({
        entity: f.entity, key: f.key, value: f.value, turn: f.turn,
        rowId: f.rowId ?? null, hard: f.hard === true, pinned: f.pinned === true, importance: f.importance,
        origin: f.origin ?? null,
        note: typeof f.note === 'string' && f.note !== '' ? f.note : null,
        hardOverride: f.hardOverride ?? null, // 若该行本身是盖掉 hard 的，把审计带出来
    });
    // ① 冲突：同 entity+key 的现行行，且当前值 ≠ 本条值（会被顶掉）。同值 = 幂等，不算冲突。
    const conflicts = [];
    const self = latest.get(`${entity}\u0000${key}`);
    if (self !== undefined && self.f.value !== value) {
        conflicts.push(shape(self.f));
    }
    // ② 相关：同实体的其他键 + 同键的其他实体（确定性分组，各取前 limit 行）
    const related = [];
    const seen = new Set([`${entity}\u0000${key}`]);
    for (const { f } of latest.values()) {
        const gk = `${f.entity}\u0000${f.key}`;
        if (seen.has(gk)) continue;
        if (f.entity === entity || f.key === key) {
            seen.add(gk);
            related.push(shape(f));
        }
        if (related.length >= limit * 2) break;
    }
    related.sort((a, b) => (String(b.entity).localeCompare(String(a.entity))) || (b.turn - a.turn));
    return { conflicts, related: related.slice(0, limit) };
}
