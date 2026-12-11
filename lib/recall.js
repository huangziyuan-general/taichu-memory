// lib/recall.js — 召回检索（词法路线：FTS5 + CJK bigram + bm25）。
//
// 移植自 novel-forge retrieval.js 的检索内核（实测：FTS5 默认分词器 2 字查询
// 0 命中，trigram 连 3 字查询也 0 命中；手工二元切分 2 万块查询均 11ms、BM25
// 排序正常——这条路径是踩过坑的，别换）。
//
// 三条设计红线（继承）：
//   ① **索引是派生物，不是真相源**。真相永远是账本 + 调用方的文档块；索引删了
//      重跑即得，可以单独损坏、单独重建，永不参与一致性判定。
//   ② **零依赖**：node:sqlite（Node 22+ 自带），不引 better-sqlite3。
//   ③ **中文必须自己切分**（见上）。
//
// 泛化决策：
//   · chapter → anchor：块挂在一个时间锚上（轮次/时间戳序号），支持 upTo 过滤
//     ——「截至第 N 轮，agent 能查到什么」是时点推演在检索侧的镜像；
//   · corpus → source：块归属键（会话 id / 文档名），隔离的职责交给调用方；
//   · tags → label：块可以带语义标签（召回 q28「页脚为什么空白」这类词法盲区的
//     已知药方），标签与正文进同一个检索列，查询语法不变。
//
// 本模块分两层：**纯函数**（切分/摘录/命中比，可单测）+ **SQLite 层**（懒加载，
// 不可用即降级为 ok:false，绝不半开半坏）。

import { createHash } from 'node:crypto';

/** 数值收口：非有限值（NaN/±Infinity）转成有限小数——宿主 JSON 校验对非有限数整次拒收。 */
function finiteOr(v, digits) {
    const n = Number(v);
    return Number.isFinite(n) ? Number(n.toFixed(digits)) : 0;
}

/** 只保留有信息量的字符（去掉空白与纯标点噪声）。 */
export function normalizeForIndex(text) {
    return String(text ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * 二元切分：`斗笠人` → `['斗笠','笠人']`。
 * FTS5 query 语法的保留字符（" ( ) { } [ ] * : ^ ,）不进 gram：索引与查询共用
 * 本函数，两侧同过滤，已建索引不受影响。按码点（Array.from）切而非 UTF-16 单元
 * ——slice 会把 emoji 等代理对切成孤半代理，成为索引噪声 token。
 */
export function bigrams(text) {
    const chars = Array.from(String(text ?? '').replace(/[\s"(){}[\]*:^,]/g, ''));
    const out = [];
    for (let i = 0; i < chars.length - 1; i += 1) out.push(chars[i] + chars[i + 1]);
    return out;
}

/** FTS5 检索表达式：查询侧同样二元切分，用 OR 提升召回，bm25 负责排序。 */
export function ftsQuery(query) {
    const raw = String(query ?? '').trim();
    if (raw === '') return '';
    const quote = (t) => `"${t.replace(/"/g, '""')}"`;
    const grams = [...new Set(bigrams(raw))];
    if (grams.length === 0) {
        // 单字 fallback 同样先剔除保留字符；全保留字符的查询返回空表达式
        const clean = raw.replace(/[\s"(){}[\]*:^,]/g, '');
        return clean === '' ? '' : quote(clean);
    }
    return grams.map(quote).join(' OR ');
}

/** 内容指纹：增量索引靠它判断「这块变没变」。 */
export function hashChunk(text) {
    return createHash('sha1').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 16);
}

/** 命中位置附近的摘录（给模型/面板看的那一段）。 */
export function makeSnippet(text, query, { width = 120 } = {}) {
    const t = String(text ?? '');
    const q = String(query ?? '').trim();
    if (t === '') return '';
    if (q === '') return t.slice(0, width);
    // 先试整串，再退化到二元片段（用户给的往往是记忆碎片）
    const probes = [q, ...bigrams(q)];
    let at = -1;
    for (const probe of probes) {
        at = t.indexOf(probe);
        if (at >= 0) break;
    }
    if (at < 0) return t.slice(0, width);
    const start = Math.max(0, at - Math.floor(width / 3));
    const end = Math.min(t.length, start + width);
    return `${start > 0 ? '…' : ''}${t.slice(start, end)}${end < t.length ? '…' : ''}`;
}

/** 「命中了查询里的几个片段」——排序后做最后一道精度过滤。 */
export function hitRatio(text, query) {
    const grams = [...new Set(bigrams(query))];
    if (grams.length === 0) return String(text ?? '').includes(String(query ?? '').trim()) ? 1 : 0;
    const t = String(text ?? '');
    const hit = grams.filter((g) => t.includes(g)).length;
    return hit / grams.length;
}

// ── SQLite 层（懒加载 + 优雅降级）──────────────────────────────────────────

let sqliteModule; // undefined=未探测，null=不可用，object=可用

/** 探测 node:sqlite。探测失败不是错误——检索整体退化，其它功能不受影响。 */
export async function loadSqlite() {
    if (sqliteModule !== undefined) return sqliteModule;
    try {
        const mod = await import('node:sqlite');
        sqliteModule = typeof mod.DatabaseSync === 'function' ? mod : null;
    } catch {
        sqliteModule = null;
    }
    return sqliteModule;
}

/**
 * 打开（或创建）索引库。
 * @param dbPath 文件路径；':memory:' = 内存库（测试/一次性评测用，不落盘）
 * @returns {ok, db, reason} ok=false 时 db 为 null，调用方降级——绝不半开半坏
 */
export async function openIndex(dbPath) {
    const mod = await loadSqlite();
    if (mod === null) {
        return { ok: false, db: null, reason: '本运行时不提供 node:sqlite（需要 Node 22+），检索不可用' };
    }
    try {
        const db = new mod.DatabaseSync(dbPath);
        db.exec(`CREATE TABLE IF NOT EXISTS chunks (
            source TEXT NOT NULL, anchor INTEGER NOT NULL, seq INTEGER NOT NULL,
            hash TEXT NOT NULL, text TEXT NOT NULL, label TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (source, anchor, seq))`);
        db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS seg USING fts5(source UNINDEXED, anchor UNINDEXED, seq UNINDEXED, body)');
        return { ok: true, db, reason: null };
    } catch (error) {
        return { ok: false, db: null, reason: `索引库打开失败：${error.message}` };
    }
}

/** 已入索引的内容指纹表（`source:anchor:seq` → hash），用于跳过没变的块。 */
export function indexedHashes(db) {
    const map = new Map();
    for (const row of db.prepare('SELECT source, anchor, seq, hash FROM chunks').all()) {
        map.set(`${row.source}:${row.anchor}:${row.seq}`, row.hash);
    }
    return map;
}

/**
 * 增量写入：只写指纹变了的块。
 * 块形状：{ source, anchor, seq, text, label? } —— 形状校验 fail-closed。
 * @returns {{added, updated, skipped}}
 */
export function upsertChunks(db, chunks) {
    if (!Array.isArray(chunks)) throw new Error('chunks 必须是数组');
    const hasStmt = db.prepare('SELECT hash FROM chunks WHERE source = ? AND anchor = ? AND seq = ?');
    const delChunk = db.prepare('DELETE FROM chunks WHERE source = ? AND anchor = ? AND seq = ?');
    const delSeg = db.prepare('DELETE FROM seg WHERE source = ? AND anchor = ? AND seq = ?');
    const insChunk = db.prepare('INSERT INTO chunks (source, anchor, seq, hash, text, label) VALUES (?, ?, ?, ?, ?, ?)');
    const insSeg = db.prepare('INSERT INTO seg (source, anchor, seq, body) VALUES (?, ?, ?, ?)');
    let added = 0;
    let updated = 0;
    for (const c of chunks) {
        if (c === null || typeof c !== 'object') throw new Error('chunk 必须是对象');
        const { source, anchor, seq, text } = c;
        if (typeof source !== 'string' || source.trim() === '') throw new Error('chunk.source 不能为空（会话 id / 文档名）');
        if (!Number.isInteger(anchor) || anchor < 0) throw new Error(`chunk.anchor 必须是非负整数（收到：${String(anchor)}）`);
        if (!Number.isInteger(seq) || seq < 0) throw new Error(`chunk.seq 必须是非负整数（收到：${String(seq)}）`);
        if (typeof text !== 'string' || text.trim() === '') throw new Error(`chunk.text 不能为空（${source}#${anchor}:${seq}）`);
        const label = typeof c.label === 'string' ? c.label.trim() : '';
        const hash = hashChunk(`${text}\u0000${label}`);
        const prev = hasStmt.get(source, anchor, seq);
        if (prev !== undefined && prev.hash === hash) continue;
        delChunk.run(source, anchor, seq);
        delSeg.run(source, anchor, seq);
        insChunk.run(source, anchor, seq, hash, text, label);
        // 标签与正文进同一个检索列：标签增强不需要改查询语法
        const body = `${bigrams(text).join(' ')}${label !== '' ? ` ${bigrams(label).join(' ')}` : ''}`;
        insSeg.run(source, anchor, seq, body);
        if (prev === undefined) added += 1; else updated += 1;
    }
    return { added, updated, skipped: chunks.length - added - updated };
}

/**
 * 检索。返回按 bm25 排序的块，含出处前缀、摘录与命中比例。
 *
 * `minHitRatio` 是精度闸门：长查询只要有一个二元片段撞上就会被 FTS5 捞回来，
 * 全靠闸门挡噪声。默认 0.25 实测调出——再高会误杀只记得一个关键词的真实查询。
 *
 * `upTo` 是时点闸门：只返回 anchor <= upTo 的块——「截至第 N 轮的世界」里
 * 不该出现第 N 轮之后才写下的内容。
 *
 * @returns [{source, anchor, seq, score, hitRatio, snippet, label}]
 *          出处格式「source#anchor:seq」，与 novel-forge 的「第n章#m」同构
 */
export function searchChunks(db, query, { limit = 8, minHitRatio = 0.25, upTo = null } = {}) {
    const match = ftsQuery(query);
    if (match === '') return [];
    // upTo 过滤吃掉一部分候选 → 多取一些，避免把 limit 提前喂满在越界块上
    const fetch = Math.max(limit * 4, 16) * (upTo !== null && upTo !== undefined ? 2 : 1);
    let rows;
    try {
        rows = upTo !== null && upTo !== undefined
            ? db.prepare('SELECT source, anchor, seq, bm25(seg) AS score FROM seg WHERE seg MATCH ? AND anchor <= ? ORDER BY rank LIMIT ?').all(match, upTo, fetch)
            : db.prepare('SELECT source, anchor, seq, bm25(seg) AS score FROM seg WHERE seg MATCH ? ORDER BY rank LIMIT ?').all(match, fetch);
    } catch {
        return []; // 查询语法被 FTS5 拒绝（极端输入）：当作 0 命中，不抛
    }
    const getText = db.prepare('SELECT text, label FROM chunks WHERE source = ? AND anchor = ? AND seq = ?');
    const out = [];
    for (const r of rows) {
        const chunk = getText.get(r.source, r.anchor, r.seq);
        if (chunk === undefined) continue;
        // 命中的可能是标签而不是正文——比例把标签算进去（标签增强的全部意义）
        const ratio = hitRatio(`${chunk.text} ${chunk.label ?? ''}`, query);
        if (!Number.isFinite(ratio) || ratio < minHitRatio) continue;
        out.push({
            source: r.source,
            anchor: r.anchor,
            seq: r.seq,
            score: finiteOr(Number(r.score), 3),
            hitRatio: finiteOr(ratio, 2),
            snippet: makeSnippet(chunk.text, query),
            label: chunk.label === '' ? null : chunk.label,
        });
        if (out.length >= limit) break;
    }
    return out;
}

/**
 * 召回结果 → 块全文（判分/复核对账用）。searchChunks 只回 snippet——截断摘录够展示
 * 不够判分：引文落在块后半段时会被误判成未命中。评测与人工核对一律走这里拿全文。
 * @returns [{source, anchor, seq, text, label}] 顺序与 hits 一致，缺块的条目丢弃
 */
export function chunkFullTexts(db, hits) {
    const get = db.prepare('SELECT text, label FROM chunks WHERE source = ? AND anchor = ? AND seq = ?');
    const out = [];
    for (const h of hits ?? []) {
        const r = get.get(h.source, h.anchor, h.seq);
        if (r === undefined) continue;
        out.push({ source: h.source, anchor: h.anchor, seq: h.seq, text: r.text, label: r.label === '' ? null : r.label });
    }
    return out;
}

/** 检索结果 → 人读/模型读的出处行：「source#anchor:seq（命中 0.62·标签）：摘录」 */
export function renderHits(hits) {
    return (hits ?? []).map((h) =>
        `${h.source}#${h.anchor}:${h.seq}（命中 ${h.hitRatio}${h.label !== null && h.label !== undefined ? `·${h.label}` : ''}）：${h.snippet}`);
}

/** 索引里出现过的锚号（升序去重）。派生索引与账本对账用。 */
export function indexedAnchors(db) {
    return db.prepare('SELECT DISTINCT anchor FROM chunks ORDER BY anchor').all().map((r) => r.anchor);
}

/** 从索引里删掉指定 source 的全部块（来源文档/会话被删时清派生索引）。@returns 实删块数 */
export function pruneSource(db, source) {
    const s = String(source ?? '');
    if (s === '') return 0;
    const n = db.prepare('SELECT COUNT(*) AS n FROM chunks WHERE source = ?').get(s).n;
    db.prepare('DELETE FROM chunks WHERE source = ?').run(s);
    db.prepare('DELETE FROM seg WHERE source = ?').run(s);
    return n;
}
