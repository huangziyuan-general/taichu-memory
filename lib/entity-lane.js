// lib/entity-lane.js — 实体链接检索路（v0.23.0，借鉴 mem0 新算法的 entity-linking retrieval
// + MCP memory server 的「沿实体拉 observations」）：
//
// mem0（April 2026）明说第三信号：「entities are extracted, embedded, and linked
// across memories for retrieval boosting」——语义 + BM25 + **实体匹配**三路并行打分再融合。
// 太初现状是「语义 + BM25 两路 RRF」（hybridSearch），recall.js 对 entity/alias **零引用**：
//   查「用户的部署环境」，若 chunk 正文没写「用户」二字，就召回不到 用户·部署环境 这条事实
//   ——它躺在账本里（别名「user」也归一指向它），检索路却够不着。
//
// 太初落法（纯函数、零模型、缺省关）：
//   · 查询词经 entities.js 的 resolveEntity/aliasTarget（已有，别名归一最多 3 跳）解成实体；
//   · 拉该实体的**现行事实**（latestFactRows，证据链原样带）→ 作为第三路候选并入 RRF；
//   · 事实候选是「账本行 + 出处」，不新造内容（派生路不冒充事实——与站页同红线）；
//   · 别名方向双向：查「user」能命中 用户·部署环境；查「用户」也能命中别名 user 归一的键。
//
// P2 时点感知（mem0 的 temporal reasoning，词法近似）：查询含「现在/当前」类触发词 →
// 走 latestFactRows（现行值）；含「之前/上周/第 N 轮」→ 走 as-of（upTo）。**纯词法触发词
// 闸，缺省关**——意图识别偏模型味，越线就退回词法；识别不了 = 全量（零变化）。

import { resolveEntity, aliasTarget } from './entities.js';
import { latestFactRows } from './facts.js';

/**
 * 查询里出现了哪些**已登记实体/别名**（纯词法：词出现在 alias/canonical 里即命中，
 * 不做语义猜测）。同一词命中别名与规范名各记一次。
 *
 * @param query  查询文本
 * @param aliasRows 别名账本（append-only）
 * @returns [{ term, entity, via: 'canonical'|'alias' }]
 *   entity = resolveEntity 后的规范名；via = 从哪条边进来的（审计用）。
 */
export function queryEntities(query, aliasRows) {
    const q = String(query ?? '').trim();
    if (q === '') return [];
    const out = [];
    const seen = new Set();
    // 扫描别名表里所有词（alias + canonical 双向），看查询里带没带它
    for (const row of Array.isArray(aliasRows) ? aliasRows : []) {
        if (row === null || typeof row !== 'object') continue;
        const alias = String(row.alias ?? '').trim();
        const canonical = String(row.canonical ?? '').trim();
        if (alias === '' || canonical === '') continue;
        for (const { term, via, entity } of [
            // 规范名：查询里直接带这个实体
            { term: canonical, via: 'canonical', entity: canonical },
            // 别名：查询里带别名 → 归一到规范名
            { term: alias, via: 'alias', entity: resolveEntity(alias, aliasRows) },
        ]) {
            if (term === '' || term.length < 1) continue;
            if (q.includes(term) && !seen.has(`${via}:${entity}`)) {
                seen.add(`${via}:${entity}`);
                out.push({ term, entity, via });
            }
        }
    }
    // 去重后按 term 长度降序（长词更具体），稳定
    out.sort((a, b) => b.term.length - a.term.length);
    return out;
}

/**
 * 实体链接检索路：查询 → 命中实体 → 该实体现行事实（第三路候选）。
 * 候选形状与 searchChunks 同构（source/anchor/seq + 出处串），但 **anchor 用 -1**
 * 标记「来自账本而非索引块」（RRF 融合时不跟真块混 key，snippet 给事实原文）。
 *
 * @param p {query, aliasRows, facts, upTo?, limit?}
 *   aliasRows  别名账本（append-only，未撤销过滤）
 *   facts      已撤销过滤的事实行
 *   upTo       时点（缺省 = 现行；P2 词法触发词会改这个，见 temporalLane）
 *   limit      最多几条实体候选（缺省 8，与检索 limit 同量级）
 * @returns {matched: 命中词, entities: 规范实体名, hits: [同 searchChunks 形状]}
 */
export function entityLane({ query, aliasRows, facts, upTo = null, limit = 8 } = {}) {
    const matched = queryEntities(query, aliasRows);
    const entities = [...new Set(matched.map((m) => m.entity))];
    if (entities.length === 0) return { matched, entities, hits: [] };
    // 现行事实（as-of 时点可传）——只取命中实体名下的键
    const rows = latestFactRows(Array.isArray(facts) ? facts : [], { upTo });
    const hits = [];
    for (const { f } of rows.values()) {
        if (!entities.includes(f.entity)) continue;
        // 出处 = 账本行本身（可回核），source 固定标记 'ledger'（不进索引块 key 空间）
        hits.push({
            source: 'ledger',
            anchor: -1,
            seq: 0,
            entity: f.entity,
            key: f.key,
            value: f.value,
            turn: f.turn,
            hitRatio: 1,
            snippet: `${f.entity}·${f.key} = ${f.value}（第${f.turn}轮）`,
            label: '账本事实·实体链接',
            via: matched.find((m) => m.entity === f.entity)?.via ?? 'canonical',
        });
        if (hits.length >= limit) break;
    }
    return { matched, entities, hits };
}

// ── P2：时点感知（纯词法触发词，缺省关）────────────────────────────────────
// mem0 的 temporal reasoning（「给 current/past/upcoming 选对那个 dated instance」）
// 在太初零模型纪律下的落点：不做意图识别，只认**词法触发词**——「现在/当前」→ 现行；
// 「之前/上周/第 N 轮」→ as-of。认不出 = 全量（零变化）。缺省 enabled=false 时本模块
// 一行不跑。

const TEMPORAL_PAT = /之前|上周|上轮|前几轮|当时|以前|第\s*(\d+)\s*轮/;

/**
 * 判断查询的时点意图（纯词法）。
 * @returns {intent: 'now'|'past'|'none', upTo?: number}
 *   'now'  = 现行值（latestFactRows 全量，缺省行为——不传 upTo）
 *   'past' = 带 upTo（触发词里带数字 = 那个轮号；不带 = 调用方给最近 as-of）
 *   'none' = 认不出 → 调用方按缺省处理（零变化）
 */
export function temporalIntent(query, { fallbackUpTo = null } = {}) {
    const q = String(query ?? '').trim();
    const m = TEMPORAL_PAT.exec(q);
    if (m !== null) {
        const num = m[1] ? Number(m[1]) : null;
        return { intent: 'past', upTo: Number.isInteger(num) && num > 0 ? num : fallbackUpTo };
    }
    if (/^(现在|当前|此刻|目前)(的)?/.test(q)) {
        return { intent: 'now' };
    }
    return { intent: 'none' };
}

/**
 * P2 一站式：查询 → 时点意图 → 实体链接候选（时点选实例）。缺省 enabled=false 时
 * 直接返回空（调用方走老两路检索，零变化）。
 * @param p {query, aliasRows, facts, fallbackUpTo?, limit?, enabled?}
 * @returns {intent, entities, hits}
 */
export function temporalEntityLane({ query, aliasRows, facts, fallbackUpTo = null, limit = 8, enabled = false } = {}) {
    if (!enabled) return { intent: 'none', entities: [], hits: [] };
    const t = temporalIntent(query, { fallbackUpTo });
    if (t.intent === 'none') return { intent: 'none', entities: [], hits: [] };
    const upTo = t.intent === 'past' ? t.upTo : null; // 'now' = 现行（不传 upTo）
    const r = entityLane({ query, aliasRows, facts, upTo, limit });
    return { intent: t.intent, entities: r.entities, hits: r.hits };
}
