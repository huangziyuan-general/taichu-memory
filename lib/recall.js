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
//
// 向量层（v0.4.0 opt-in）：
//   · vectors 表存 Float32Array 的字节 + 生成时的 chunk hash——hash 对不上 = 陈旧向量，
//     syncVectors 会重嵌；红线①同样适用：向量是派生物，清掉重嵌即得。
//   · hybridSearch = 词法榜 + 向量榜 RRF 融合（embedding.js 提供 fuseRanks）。
//     minHitRatio 闸门只作用于词法榜——向量候选没有二元片段可比，闸门会误杀。
//   · embedding 关闭时本模块行为与 v0.3.0 完全一致（vectors 表只是空表）。

import { createHash } from 'node:crypto';
import { cosine, fuseRanks } from './embedding.js';

/** 数值收口：非有限值（NaN/±Infinity）转成有限小数——宿主 JSON 校验对非有限数整次拒收。 */
function finiteOr(v, digits) {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    const rounded = Number(n.toFixed(digits));
    // -0 不是无损 JSON（JSON.stringify(-0) === '0'）：bm25 在零分文档上正好返回 -0，
    // 不归一的话宿主会把整条工具返回值判为 invalid output。
    return Object.is(rounded, -0) ? 0 : rounded;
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
        // 向量层（opt-in）：空表零成本；只在 syncVectors 被调用后才落内容
        db.exec(`CREATE TABLE IF NOT EXISTS vectors (
            source TEXT NOT NULL, anchor INTEGER NOT NULL, seq INTEGER NOT NULL,
            hash TEXT NOT NULL, dim INTEGER NOT NULL, vec BLOB NOT NULL,
            PRIMARY KEY (source, anchor, seq))`);
        db.exec('CREATE TABLE IF NOT EXISTS vecmeta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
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

// ── 向量层（opt-in；embedding 关闭时全部不参与）─────────────────────────────

/** Float32Array ↔ BLOB 编解码（node:sqlite 绑定 Buffer 即 BLOB）。 */
export function encodeVec(vec) {
    return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}
export function decodeVec(blob) {
    const buf = blob instanceof Buffer ? blob : Buffer.from(blob);
    return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4));
}

/**
 * 向量同步：把「没向量 / 向量陈旧」的块补齐。
 * @param db       openIndex 产物
 * @param embedFn  makeEmbedder 产物：(texts) => {ok, vectors, reason}
 * @returns {embedded, skipped, degraded, reason}
 *   degraded=true 时 vectors 表保持原状（可能缺/旧），检索侧自动按缺向量处理。
 */
export async function syncVectors(db, embedFn) {
    const chunks = db.prepare('SELECT source, anchor, seq, hash, text, label FROM chunks ORDER BY source, anchor, seq').all();
    if (chunks.length === 0) return { embedded: 0, skipped: 0, degraded: false, reason: null };
    const existing = new Map(
        db.prepare('SELECT source, anchor, seq, hash, dim FROM vectors').all()
            .map((r) => [`${r.source}:${r.anchor}:${r.seq}`, r]));
    // 待嵌清单：没向量或 hash 对不上（文本/标签变过 → 向量陈旧）
    const stale = chunks.filter((c) => {
        const v = existing.get(`${c.source}:${c.anchor}:${c.seq}`);
        return v === undefined || v.hash !== c.hash;
    });
    const dimOf = () => {
        const any = db.prepare('SELECT dim FROM vectors LIMIT 1').get();
        return any?.dim ?? null;
    };
    // 内容与标签都进 embedding 输入——与词法侧「标签增强」同一口径
    const texts = stale.map((c) => `${c.text}${c.label !== '' ? `\n标签：${c.label}` : ''}`);
    const res = await embedFn(texts);
    if (!res.ok) return { embedded: 0, skipped: chunks.length - stale.length, degraded: true, reason: res.reason };
    // 模型/维度变更：向量表整体失效，整批重写（派生物，重嵌即得）
    const newDim = res.vectors[0]?.length ?? null;
    const prevDim = dimOf();
    if (prevDim !== null && newDim !== null && prevDim !== newDim) {
        db.exec('DELETE FROM vectors');
        db.exec('DELETE FROM vecmeta');
    }
    const delVec = db.prepare('DELETE FROM vectors WHERE source = ? AND anchor = ? AND seq = ?');
    const insVec = db.prepare('INSERT INTO vectors (source, anchor, seq, hash, dim, vec) VALUES (?, ?, ?, ?, ?, ?)');
    const setMeta = (k, v) => db.prepare('INSERT INTO vecmeta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v);
    let embedded = 0;
    for (let i = 0; i < stale.length; i += 1) {
        const c = stale[i];
        delVec.run(c.source, c.anchor, c.seq);
        insVec.run(c.source, c.anchor, c.seq, c.hash, res.vectors[i].length, encodeVec(res.vectors[i]));
        embedded += 1;
    }
    setMeta('dim', String(newDim));
    return { embedded, skipped: chunks.length - stale.length, degraded: false, reason: null };
}

/**
 * 向量检索：按余弦相似度排序。返回 [{source, anchor, seq, sim}]（不掺词法信息）。
 * @param queryVec Float32Array；维度与已索引不符 → {degraded, reason} 提示换模型
 * @param minSim   精度闸（默认 0.3）：余弦低于它的候选是噪声，不进榜——与词法侧
 *                 minHitRatio 同一角色。真实 embedding 无关文本对常在 0.2-0.4 浮动，
 *                 0.3 是保守起点；召回不足时调低，与 minHitRatio 同一调法。
 */
export function vecSearch(db, queryVec, { limit = 8, upTo = null, minSim = 0.3 } = {}) {
    if (!(queryVec instanceof Float32Array) || queryVec.length === 0) return { degraded: true, reason: '查询向量无效', hits: [] };
    const rows = upTo !== null && upTo !== undefined
        ? db.prepare('SELECT source, anchor, seq, dim, vec FROM vectors WHERE anchor <= ?').all(upTo)
        : db.prepare('SELECT source, anchor, seq, dim, vec FROM vectors').all();
    if (rows.length === 0) return { degraded: false, reason: null, hits: [] };
    const dim = rows[0].dim;
    if (dim !== queryVec.length) {
        return { degraded: true, reason: `查询向量维度 ${queryVec.length} 与已索引维度 ${dim} 不符（换过 embedding 模型？重跑 taichu_index 重建向量）`, hits: [] };
    }
    const hits = [];
    for (const r of rows) {
        const sim = cosine(queryVec, decodeVec(r.vec));
        if (Number.isFinite(sim) && sim >= minSim) hits.push({ source: r.source, anchor: r.anchor, seq: r.seq, sim });
    }
    hits.sort((a, b) => b.sim - a.sim);
    return { degraded: false, reason: null, hits: hits.slice(0, Math.max(limit, 1)) };
}

/**
 * 混合检索：词法榜 + 向量榜 RRF 融合。embedding 缺席（queryVec 为 null）或向量侧
 * 降级时，行为 = 纯 searchChunks（词法闸门照常）——opt-in 的回归安全来自这里。
 *
 * @param queryVec Float32Array | null
 * @returns 与 searchChunks 同形状的 hits（多一个 sim 字段：向量候选带余弦，
 *          纯词法候选 null）。vecOnly 候选不受 minHitRatio 拦截（无二元片段可比）。
 */
export function hybridSearch(db, query, queryVec, { limit = 8, minHitRatio = 0.25, upTo = null, minSim = 0.3 } = {}) {
    const lexical = searchChunks(db, query, { limit, minHitRatio, upTo });
    if (queryVec === null) return lexical.map((h) => ({ ...h, sim: null }));
    const vec = vecSearch(db, queryVec, { limit, upTo, minSim });
    if (vec.degraded) return lexical.map((h) => ({ ...h, sim: null }));
    // 两榜各自取 limit 条进入融合
    const lexKeys = lexical.map((h) => `${h.source}:${h.anchor}:${h.seq}`);
    const vecKeys = vec.hits.map((h) => `${h.source}:${h.anchor}:${h.seq}`);
    const fused = fuseRanks([lexKeys, vecKeys]);
    const byKey = new Map(lexical.map((h) => [`${h.source}:${h.anchor}:${h.seq}`, h]));
    const vecByKey = new Map(vec.hits.map((h) => [`${h.source}:${h.anchor}:${h.seq}`, h]));
    const getText = db.prepare('SELECT text, label FROM chunks WHERE source = ? AND anchor = ? AND seq = ?');
    const out = [];
    for (const f of fused) {
        if (out.length >= limit) break;
        const known = byKey.get(f.key);
        if (known !== undefined) { out.push({ ...known, sim: vecByKey.has(f.key) ? vecByKey.get(f.key).sim : null }); continue; }
        // 向量独有候选：补全块信息，hitRatio 照算（只展示，不闸）
        const [source, anchor, seq] = f.key.split(':');
        const chunk = getText.get(source, Number(anchor), Number(seq));
        if (chunk === undefined) continue;
        out.push({
            source,
            anchor: Number(anchor),
            seq: Number(seq),
            score: finiteOr(f.score, 6),
            hitRatio: finiteOr(hitRatio(`${chunk.text} ${chunk.label ?? ''}`, query), 2),
            snippet: makeSnippet(chunk.text, query),
            label: chunk.label === '' ? null : chunk.label,
            sim: finiteOr(vecByKey.get(f.key)?.sim, 4),
        });
    }
    return out;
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
/** 某个来源的全文（按 seq 拼接）——证据闸的比对语料。来源不在索引里返回 ''。 */
export function sourceCorpus(db, source) {
    const rows = db.prepare('SELECT text FROM chunks WHERE source = ? ORDER BY seq').all(String(source ?? ''));
    return rows.map((r) => r.text).join('\n');
}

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
    db.prepare('DELETE FROM vectors WHERE source = ?').run(s); // 向量同属派生物，一并清
    return n;
}

/**
 * 精确删除单个块（擦除通道用：隐私信息进了索引，只删账本不够）。
 * @param db     索引库
 * @param p.source 来源键；p.anchor 锚号（null = 只按 source）
 * @returns 实删块数
 */
export function removeChunks(db, { source, anchor = null } = {}) {
    const s = String(source ?? '');
    if (s === '') return 0;
    const hasAnchor = anchor !== null && anchor !== undefined && Number.isFinite(Number(anchor));
    const a = hasAnchor ? Number(anchor) : null;
    const n = hasAnchor
        ? db.prepare('SELECT COUNT(*) AS n FROM chunks WHERE source = ? AND anchor = ?').get(s, a).n
        : db.prepare('SELECT COUNT(*) AS n FROM chunks WHERE source = ?').get(s).n;
    if (hasAnchor) {
        db.prepare('DELETE FROM chunks WHERE source = ? AND anchor = ?').run(s, a);
        db.prepare('DELETE FROM seg WHERE source = ? AND anchor = ?').run(s, a);
        db.prepare('DELETE FROM vectors WHERE source = ? AND anchor = ?').run(s, a);
    } else {
        db.prepare('DELETE FROM chunks WHERE source = ?').run(s);
        db.prepare('DELETE FROM seg WHERE source = ?').run(s);
        db.prepare('DELETE FROM vectors WHERE source = ?').run(s);
    }
    return n;
}
