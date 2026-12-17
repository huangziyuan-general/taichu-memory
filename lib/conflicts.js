// lib/conflicts.js — 矛盾检测（纯函数，零 io，零模型，只读不写账）。
//
// 记忆系统最危险的错误不是「忘了」，而是**同时相信两件互斥的事**还理直气壮：
// 同名实体被拆成两条时间线、推论与后来落账的事实对不上、两个实体其实是同一个
// 却没登记别名。这些都不是模型「感觉」得出来的，而是账本结构本身能算出来的。
//
// 四类确定性检测（每类都给出「为什么算矛盾」与修复方向）：
//   ① alias-split            同一别名先后指向不同规范名 —— 时间线被劈成两条；
//   ② derivation-vs-fact     推论结论与同键事实取值不一致 —— 前提或换算可能过期；
//   ③ duplicate-entity       两个实体在 ≥2 个键上取值完全一致 —— 疑似同一实体；
//   ④ near-duplicate-entity  实体名只差空白/大小写 —— 别名没登记，时间线会分叉。
//
// 纪律：只显形，不裁决。检测结果进 brief / deliberate，由调用方或人决定怎么修；
// 本模块永远不写账、不改账、不删账。

import { factsAt, queryFacts } from './facts.js';
import { latestRows as coreLatestRows } from './ledger-core.js';

export const CONFLICT_TYPES = ['alias-split', 'derivation-vs-fact', 'duplicate-entity', 'near-duplicate-entity'];

/** 比较实体数上限：超出后跳过 O(E²) 的两类检测（宁可少报，不把简报拖死）。 */
const MAX_ENTITIES_FOR_PAIR = 300;

const isDerivationRow = (r) => r !== null && typeof r === 'object'
    && r.conclusion !== null && typeof r.conclusion === 'object'
    && typeof r.conclusion.entity === 'string' && r.conclusion.entity !== ''
    && typeof r.conclusion.key === 'string' && r.conclusion.key !== ''
    && Number.isInteger(r.turn);

/**
 * 检测矛盾。
 * @param p.facts       事实账本（已撤销过滤）
 * @param p.derivations 推论账本
 * @param p.aliases     别名账本（append-only，同一 alias 可能有多条）
 * @param p.atTurn      可选时点：检「截至第 N 轮」的矛盾；缺省 = 当前最新
 * @returns [{type, detail, ...payload}]（type 见 CONFLICT_TYPES）
 */
export function detectConflicts({ facts = [], derivations = [], aliases = [], atTurn = null } = {}) {
    const asOf = Number.isInteger(atTurn) ? atTurn : null;
    const current = asOf === null ? queryFacts(facts) : factsAt(facts, asOf);
    const out = [];

    // ① 别名分裂：同一 alias 指向过多个 canonical（append-only 别名账本天然留痕）
    const seen = new Map(); // alias → {canonicals:Set, turns:[]}
    for (const a of aliases ?? []) {
        if (a === null || typeof a !== 'object') continue;
        const alias = String(a.alias ?? '').trim();
        const canonical = String(a.canonical ?? '').trim();
        if (alias === '' || canonical === '') continue;
        if (asOf !== null && Number.isInteger(a.turn) && a.turn > asOf) continue;
        const cur = seen.get(alias) ?? { canonicals: new Set(), turns: [] };
        cur.canonicals.add(canonical);
        cur.turns.push(canonical);
        seen.set(alias, cur);
    }
    for (const [alias, s] of seen) {
        if (s.canonicals.size < 2) continue;
        out.push({
            type: 'alias-split',
            entity: alias,
            canonicals: [...s.canonicals],
            detail: `别名「${alias}」先后指向 ${[...s.canonicals].map((c) => `「${c}」`).join('、')}——同一实体被拆成 ${s.canonicals.size} 条时间线，读数会各答各的`,
        });
    }

    // ② 推论 vs 事实：同一 entity·key 的结论与账本当前值不一致
    const latestDerivations = coreLatestRows(derivations, {
        isValidRow: isDerivationRow,
        upTo: asOf,
        getGroupKey: (r) => `${r.conclusion.entity}\u0000${r.conclusion.key}`,
    });
    const factOf = new Map(current.map((f) => [`${f.entity}\u0000${f.key}`, f]));
    for (const { r } of latestDerivations.values()) {
        const f = factOf.get(`${r.conclusion.entity}\u0000${r.conclusion.key}`);
        if (f === undefined) continue;
        if (String(f.value) === String(r.conclusion.value)) continue;
        out.push({
            type: 'derivation-vs-fact',
            entity: r.conclusion.entity,
            key: r.conclusion.key,
            derivationValue: r.conclusion.value,
            factValue: f.value,
            factTurn: f.turn,
            derivationId: r.id ?? r.rowId ?? null,
            detail: `推论${r.id ? ` ${r.id}` : ''} 认为 ${r.conclusion.entity}·${r.conclusion.key} 是「${r.conclusion.value}」，`
                + `但第${f.turn}轮落账的事实是「${f.value}」——推论前提或换算已过期，别拿它当事实用`,
        });
    }

    // ③④ 实体对比较（同值异实体 / 近似重复实体）
    const byEntity = new Map();
    for (const f of current) {
        const m = byEntity.get(f.entity) ?? new Map();
        m.set(f.key, String(f.value));
        byEntity.set(f.entity, m);
    }
    const entities = [...byEntity.keys()];
    const normOf = (e) => e.replace(/\s+/g, '').toLowerCase();

    // 近似重复：去掉空白、统一小写后同名，但原文不同
    const nearGroups = new Map();
    for (const e of entities) {
        const norm = normOf(e);
        const g = nearGroups.get(norm) ?? [];
        g.push(e);
        nearGroups.set(norm, g);
    }
    for (const g of nearGroups.values()) {
        if (g.length < 2) continue;
        out.push({
            type: 'near-duplicate-entity',
            entities: g,
            detail: `实体 ${g.map((e) => `「${e}」`).join(' 与 ')} 只差空白/大小写——登记别名（remember action=alias）合并，否则时间线会分叉`,
        });
    }

    if (entities.length <= MAX_ENTITIES_FOR_PAIR) {
        for (let i = 0; i < entities.length; i += 1) {
            for (let j = i + 1; j < entities.length; j += 1) {
                const a = entities[i];
                const b = entities[j];
                if (normOf(a) === normOf(b)) continue; // 近似重复已单独报，不重复计数
                const ka = byEntity.get(a);
                const kb = byEntity.get(b);
                const shared = [];
                for (const [key, value] of ka) {
                    if (kb.get(key) === value) shared.push(key);
                }
                if (shared.length < 2) continue;
                out.push({
                    type: 'duplicate-entity',
                    entities: [a, b],
                    sharedKeys: shared,
                    detail: `实体「${a}」与「${b}」在 ${shared.length} 个键上取值完全一致（${shared.join('、')}）——疑似同一实体，登记别名后合并时间线`,
                });
            }
        }
    }

    return out;
}

/** 一句话结论（面板/CLI 用）。 */
export function conflictSummary(conflicts) {
    const byType = {};
    for (const c of conflicts ?? []) byType[c.type] = (byType[c.type] ?? 0) + 1;
    return { total: (conflicts ?? []).length, byType };
}

// ── 确定性反思通道（v0.21.0，借鉴 MemoryBear 反思引擎 Layer 2 的离线巡检）──────
//
// MemoryBear 的反思引擎把「一致性检查」从只读告警升级成**可行动的候选**：检出
// 的矛盾生成「该登记的别名 / 该归一的实体」候选，人 confirm 才落账。太初此前
// detectConflicts 只显形不裁决——人看完告警还得手工拼 alias 提案。
//
// 落法（纯函数，零模型，与「只出建议不裁决」同纪律）：
//   · 把 alias-split / near-duplicate-entity 两类**确定性可修复**的矛盾转成
//     alias 候选（addCandidates 可直接接受），进候选池走人工 confirm——修复
//     仍过证据闸（accept 时如实核验），不自动落账；
//   · derivation-vs-fact / duplicate-entity 出「复核建议」文本（该推论前提过期 /
//     两个实体该人工裁决是否合并），不入池（合并实体是语义裁决，代码不越界）；
//   · 零变化：独立函数，sleeptime/人 显式调用才跑。
//
// 口径说明：候选的 evidence.source='reflection'（反思产出，非会话原文）——
// accept 时证据闸会如实报「来源不在索引」，由人补引文或裁决（与 compact 候选
// 「不背书无引文产物」同纪律：产物进池 ≠ 背书它已核验）。

/**
 * 把矛盾检测结果转成可行动产物（纯函数）。
 * @param conflicts detectConflicts 的输出
 * @param p {origin?, limit?}  origin 缺省 'tool'（反思通道产出）
 * @returns {
 *   candidates,  可直接交 addCandidates 的候选（kind='alias'，evidence.source='reflection'）
 *   reviews,     需人裁决的复核建议文本（推论过期 / 疑似同实体合并）
 * }
 */
export function reflectionCandidates(conflicts, { origin = 'tool', limit = 20 } = {}) {
    const cands = [];
    const reviews = [];
    for (const c of (Array.isArray(conflicts) ? conflicts : []).slice(0, 200)) {
        if (c === null || typeof c !== 'object') continue;
        if (c.type === 'alias-split') {
            // 别名分裂：该别名先后指向过多个规范名——出「登记到最新指向」的候选
            // （alias 时间线 append-only，候选的 canonical 取**最新一条**的指向）
            const canonicals = Array.isArray(c.canonicals) ? c.canonicals : [];
            const latest = canonicals[canonicals.length - 1];
            if (typeof c.entity === 'string' && typeof latest === 'string') {
                cands.push({
                    kind: 'alias',
                    alias: c.entity,
                    canonical: latest,
                    origin,
                    source: 'reflection',
                    quote: `反思巡检：别名「${c.entity}」先后指向 ${canonicals.join('、')}——登记到最新指向`,
                    note: '反思通道产出（alias-split）：该别名历史指向分裂，登记到最新指向以收敛时间线',
                });
            }
        } else if (c.type === 'near-duplicate-entity') {
            const es = Array.isArray(c.entities) ? c.entities : [];
            // 归一：组内成员只差空白/大小写（detectConflicts 已归组）——取「内部空白最少」
            // 那条做 canonical（干净形，确定性、不用模型猜哪个对），其余变体当 alias 指回去。
            // 同空白数再按长度短者优先、locale 稳定——同输入同输出，可重放。
            const wsOf = (s) => (String(s).match(/\s/g) || []).length;
            const sorted = [...es].sort((a, b) => (wsOf(a) - wsOf(b)) || (String(a).length - String(b).length) || String(a).localeCompare(String(b)));
            const canonical = String(sorted[0] ?? '').trim();
            for (let i = 1; i < sorted.length; i += 1) {
                const variant = String(sorted[i]);
                if (variant === canonical) continue;
                // 折叠守卫：两侧只差**首尾空白**的变体，trim 后就是同一串——别名闸
                // 入库时会 trim，这种候选是「自己指向自己」（no-op），跳过（内部空格/
                // 大小写差异才是要归一的近重复）
                if (variant.trim() === canonical) continue;
                cands.push({
                    kind: 'alias',
                    alias: variant,
                    canonical: String(canonical),
                    origin,
                    source: 'reflection',
                    quote: `反思巡检：实体「${variant}」与「${canonical}」只差空白/大小写——归一`,
                    note: `反思通道产出（near-duplicate）：${es.join(' 与 ')} 疑似同名，归一到「${canonical}」`,
                });
            }
        } else if (c.type === 'derivation-vs-fact') {
            reviews.push(`复核（derivation-vs-fact）：${c.detail}——要么用 forget 撤销过期推论，要么确认事实改值`);
        } else if (c.type === 'duplicate-entity') {
            reviews.push(`复核（duplicate-entity）：${c.detail}——是否同一实体需人工裁决（合并时间线不可自动）`);
        }
    }
    return { candidates: cands.slice(0, limit), reviews: reviews.slice(0, limit) };
}

/**
 * 简报段：与超期承诺/依赖失效同属「代码算出来的硬告警」。
 * @returns 行数组（空 = 无矛盾，调用方不建段）
 */
export function conflictDigest(conflicts, { limit = 12 } = {}) {
    const list = (conflicts ?? []).slice(0, limit);
    if (list.length === 0) return [];
    const lines = [`⚠ 账本矛盾 ${conflicts.length} 处（代码检出，不裁决——请核对后修正其一）：`];
    for (const c of list) lines.push(`  [${c.type}] ${c.detail}`);
    if (conflicts.length > list.length) lines.push(`  （另有 ${conflicts.length - list.length} 处未显示）`);
    return lines;
}