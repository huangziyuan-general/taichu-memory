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
import { fuseRanks } from './embedding.js';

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
        // 索引是派生物（红线①）：崩了重跑即得，不需要每次 insert 都 fsync。
        // WAL+NORMAL 把 1 万块建索引从「每条一次磁盘同步（十几秒）」压到亚秒级；
        // 真机事故之前没开，bench-perf 一量就露出来了。
        db.exec('PRAGMA journal_mode = WAL');
        db.exec('PRAGMA synchronous = NORMAL');
        db.exec('PRAGMA busy_timeout = 5000');
        db.exec(`CREATE TABLE IF NOT EXISTS chunks (
            source TEXT NOT NULL, anchor INTEGER NOT NULL, seq INTEGER NOT NULL,
            hash TEXT NOT NULL, text TEXT NOT NULL, label TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (source, anchor, seq))`);
        db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS seg USING fts5(source UNINDEXED, anchor UNINDEXED, seq UNINDEXED, body)');
        // 向量层（opt-in）：空表零成本；只在 syncVectors 被调用后才落内容
        db.exec(`CREATE TABLE IF NOT EXISTS vectors (
            source TEXT NOT NULL, anchor INTEGER NOT NULL, seq INTEGER NOT NULL,
            hash TEXT NOT NULL, dim INTEGER NOT NULL, norm REAL NOT NULL DEFAULT 0, vec BLOB NOT NULL,
            PRIMARY KEY (source, anchor, seq))`);
        // 老库补列：norm 是 0.13.0 加的（vecSearch 靠它省掉每次查询的模长重算），
        // ALTER 后老行为 0 行，vecSearch 会退化成「解码后现算」，不影响正确性。
        const vecCols = db.prepare('PRAGMA table_info(vectors)').all().map((c) => c.name);
        if (!vecCols.includes('norm')) db.exec('ALTER TABLE vectors ADD COLUMN norm REAL NOT NULL DEFAULT 0');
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
    // 单事务写入：每条 chunk 有 5 条语句，1 万块 = 5 万次隐式事务提交，
    // 即使 WAL+NORMAL 也要 9s（bench-perf 实测）。包一层事务后只剩一次提交。
    // 索引是派生物，整批失败就整批回滚，重跑即得——没有「写一半」的语义需求。
    db.exec('BEGIN IMMEDIATE');
    try {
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
            // 只有「已存在」才删：seg 是 FTS5 虚表，UNINDEXED 列没有索引，
            // DELETE ... WHERE source/anchor/seq 会全表扫描——新增块白删一次
            // 就让 1 万块建索引从 0.1s 变成 5.8s（bench-perf 实测）。
            if (prev !== undefined) {
                delChunk.run(source, anchor, seq);
                delSeg.run(source, anchor, seq);
            }
            insChunk.run(source, anchor, seq, hash, text, label);
            // 标签与正文进同一个检索列：标签增强不需要改查询语法
            const body = `${bigrams(text).join(' ')}${label !== '' ? ` ${bigrams(label).join(' ')}` : ''}`;
            insSeg.run(source, anchor, seq, body);
            if (prev === undefined) added += 1; else updated += 1;
        }
        db.exec('COMMIT');
    } catch (err) {
        db.exec('ROLLBACK');
        throw err;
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
 *
 * 模型绑定（v0.19.0，借鉴 Memvid 的 set_vec_model / ModelMismatch）：
 * 向量是模型输出的几何空间——**两个同维模型（都 384 维）的向量混在一个索引里，
 * 数字上能算余弦、语义上全错，且不报任何错**。所以模型名随 vecmeta 落库：
 *   · 已存模型 ≠ 新模型（含「老库无模型指纹 = 来源不明」）→ 向量表整体作废全量重嵌
 *     （不同模型 = 不同几何空间，没有「部分复用」这回事；派生物重嵌即得）；
 *   · 读侧 vecSearch 带 model 参数对账，不符 → degraded 显形（不静默出脏结果）。
 *
 * @param db       openIndex 产物
 * @param embedFn  makeEmbedder / makeLocalEmbedder 产物：(texts) => {ok, vectors, reason}
 * @param opts     { model?: string } —— 生成这些向量的模型标识（远程 = 模型名，本地 = 权重文件名）。
 *                  缺省 ''（不绑定，行为与 0.18.x 一致——库用户不传模型名时只按 dim 判）
 * @returns {embedded, skipped, degraded, reason, modelSwitched}
 *   modelSwitched=true = 检测到模型变更（含来源不明），向量表已整体作废并重嵌。
 */
export async function syncVectors(db, embedFn, { model = '' } = {}) {
    const chunks = db.prepare('SELECT source, anchor, seq, hash, text, label FROM chunks ORDER BY source, anchor, seq').all();
    if (chunks.length === 0) return { embedded: 0, skipped: 0, degraded: false, reason: null, modelSwitched: false, usage: null };
    const existing = new Map(
        db.prepare('SELECT source, anchor, seq, hash, dim FROM vectors').all()
            .map((r) => [`${r.source}:${r.anchor}:${r.seq}`, r]));
    // 模型指纹对账（v0.19.0，须在 embed **之前**判）：已存模型 ≠ 本次模型 → 向量整体作废。
    // 「老库无指纹」（storedModel === ''）且本次给了模型 = 来源不明，同样作废——
    // 宁可全量重嵌一次，不可把不同几何空间的向量混排进 RRF。
    const getMeta = (k) => db.prepare('SELECT value FROM vecmeta WHERE key = ?').get(k)?.value ?? '';
    const storedModel = model !== '' ? getMeta('model') : '';
    const modelSwitched = model !== '' && existing.size > 0 && storedModel !== model;
    // 待嵌清单：没向量或 hash 对不上（文本/标签变过 → 向量陈旧）；
    // 模型切换时**全量**块都要重嵌（旧向量是另一个模型的几何空间，逐条「陈旧判定」失效）
    const stale = modelSwitched
        ? chunks
        : chunks.filter((c) => {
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
    if (!res.ok) return { embedded: 0, skipped: chunks.length - stale.length, degraded: true, reason: res.reason, modelSwitched, usage: res.usage ?? null };
    // 模型/维度变更：向量表整体失效，整批重写（派生物，重嵌即得）
    const newDim = res.vectors[0]?.length ?? null;
    const prevDim = dimOf();
    if ((prevDim !== null && newDim !== null && prevDim !== newDim) || modelSwitched) {
        db.exec('DELETE FROM vectors');
        db.exec('DELETE FROM vecmeta');
    }
    const delVec = db.prepare('DELETE FROM vectors WHERE source = ? AND anchor = ? AND seq = ?');
    const insVec = db.prepare('INSERT INTO vectors (source, anchor, seq, hash, dim, norm, vec) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const setMeta = (k, v) => db.prepare('INSERT INTO vecmeta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v);
    let embedded = 0;
    for (let i = 0; i < stale.length; i += 1) {
        const c = stale[i];
        const vec = res.vectors[i];
        delVec.run(c.source, c.anchor, c.seq);
        insVec.run(c.source, c.anchor, c.seq, c.hash, vec.length, vecNorm(vec), encodeVec(vec));
        embedded += 1;
    }
    setMeta('dim', String(newDim));
    if (model !== '') setMeta('model', model);
    vecCacheOf(db).clear(); // 模型/维度可能换过，旧缓存的模长不再可信（清掉是 O(1) 的保险）
    return { embedded, skipped: chunks.length - stale.length, degraded: false, reason: null, modelSwitched, usage: res.usage ?? null };
}

/** 向量库当前绑定的模型指纹（vecmeta.model；老库无指纹 = ''——读侧据此判「来源不明」）。 */
export function vectorModel(db) {
    return db.prepare('SELECT value FROM vecmeta WHERE key = \'model\'').get()?.value ?? '';
}

/** L2 模长（存进库，vecSearch 只算点积）。 */
export function vecNorm(vec) {
    let s = 0;
    for (let i = 0; i < vec.length; i += 1) s += vec[i] * vec[i];
    return Math.sqrt(s);
}

// 向量解码缓存：重复查询不再读 BLOB、不再重复转 Float32Array。
// 缓存**按库句柄隔离**（WeakMap<db, Map>，键 = source:anchor:seq，值带 hash/dim）——
//   · 同进程多 root（一空间一库）各配不同 embedding 模型时，两个库的
//     source:anchor:seq/hash/dim 可能完全相同：模块级共享缓存会把 A 库的向量喂给
//     B 库的查询（sim 全错、零告警）。句柄隔离后物理上不可能串库；
//   · 库句柄被 GC 时缓存随之回收，无泄漏；
//   · 单库上限 2 万块（128 维 ≈ 10MB）；超了整体清空而不是做 LRU：召回是批查询，
//     LRU 的命中率与「清空重来」差别很小，复杂度不值那个钱。
const VEC_CACHE_MAX = 20000;
const dbVecCaches = new WeakMap();

function vecCacheOf(db) {
    let m = dbVecCaches.get(db);
    if (m === undefined) {
        m = new Map();
        dbVecCaches.set(db, m);
    }
    return m;
}

/** 清掉指定库句柄的解码缓存（重嵌/换模型后调用；句柄缺省 = 不清——缓存随句柄 GC 自动回收）。 */
export function clearVectorCache(db) {
    if (db === undefined || db === null) return;
    vecCacheOf(db).clear();
}

/**
 * 向量检索：按余弦相似度排序。返回 [{source, anchor, seq, sim}]（不掺词法信息）。
 *
 * 扫描口径（零依赖，不做 ANN——没有 HNSW 就老实 O(n)）：
 *   ① 先只取元数据（source/anchor/seq/hash/dim/norm），命中解码缓存的直接算；
 *   ② 有未命中才读 BLOB（一次查询），解码后连同模长进缓存；
 *   ③ 余弦 = 点积 / (查询模长 × 向量模长)——模长入库后每次查询只算一遍查询模长。
 *
 * @param queryVec Float32Array；维度与已索引不符 → {degraded, reason} 提示换模型
 * @param minSim   精度闸（默认 0.3）：余弦低于它的候选是噪声，不进榜——与词法侧
 *                 minHitRatio 同一角色。真实 embedding 无关文本对常在 0.2-0.4 浮动，
 *                 0.3 是保守起点；召回不足时调低，与 minHitRatio 同一调法。
 * @param model    本次查询向量的模型标识（v0.19.0）：与库内绑定模型（vecmeta.model）
 *                 不符 → degraded 显形（不同几何空间的余弦没有意义，宁降级不混排）。
 *                 缺省 '' = 不对账（老调用方零变化）；库内无指纹（老库）也对不上——
 *                 读侧按「来源不明」保守处理：给了模型名且库内有向量但无指纹 → 不拦，
 *                 由 syncVectors 下次跑时整体作废重嵌（写侧才是权威）。
 */
export function vecSearch(db, queryVec, { limit = 8, upTo = null, minSim = 0.3, model = '' } = {}) {
    if (!(queryVec instanceof Float32Array) || queryVec.length === 0) return { degraded: true, reason: '查询向量无效', hits: [] };
    const useUpTo = upTo !== null && upTo !== undefined;
    const metaRows = useUpTo
        ? db.prepare('SELECT source, anchor, seq, hash, dim, norm FROM vectors WHERE anchor <= ?').all(upTo)
        : db.prepare('SELECT source, anchor, seq, hash, dim, norm FROM vectors').all();
    if (metaRows.length === 0) return { degraded: false, reason: null, hits: [] };
    const dim = metaRows[0].dim;
    if (dim !== queryVec.length) {
        return { degraded: true, reason: `查询向量维度 ${queryVec.length} 与已索引维度 ${dim} 不符（换过 embedding 模型？重跑 taichu_index 重建向量）`, hits: [] };
    }
    // 模型对账（v0.19.0）：库内向量绑定的模型 ≠ 本次查询模型的 embedding 模型 → 拒排
    if (model !== '') {
        const stored = vectorModel(db);
        if (stored !== '' && stored !== model) {
            return {
                degraded: true,
                reason: `库内向量由「${stored}」生成，本次查询用「${model}」——不同模型的几何空间不可混排（余弦数字上能算、语义上全错）。重跑 taichu_index（自动作废重嵌）或把 embeddingModel 改回「${stored}」`,
                hits: [],
            };
        }
    }
    const keyOf = (r) => `${r.source}:${r.anchor}:${r.seq}`;
    const cache = vecCacheOf(db); // 句柄级缓存：跨库零共享（见上方模块注释）
    const entries = new Array(metaRows.length);
    let missing = 0;
    for (let i = 0; i < metaRows.length; i += 1) {
        const r = metaRows[i];
        const hit = cache.get(keyOf(r));
        if (hit !== undefined && hit.hash === r.hash && hit.dim === r.dim) {
            entries[i] = { r, vec: hit.vec, norm: hit.norm };
        } else {
            entries[i] = { r, vec: null, norm: 0 };
            missing += 1;
        }
    }
    if (missing > 0) {
        const blobRows = useUpTo
            ? db.prepare('SELECT source, anchor, seq, hash, dim, vec FROM vectors WHERE anchor <= ?').all(upTo)
            : db.prepare('SELECT source, anchor, seq, hash, dim, vec FROM vectors').all();
        const blobs = new Map(blobRows.map((r) => [keyOf(r), r]));
        if (cache.size + blobRows.length > VEC_CACHE_MAX) cache.clear();
        for (const e of entries) {
            if (e.vec !== null) continue;
            const b = blobs.get(keyOf(e.r));
            if (b === undefined || b.dim !== dim) continue;
            // 拷贝到自有 ArrayBuffer：BLOB 的 Buffer 可能是池化内存，长期持有视图不安全
            const view = decodeVec(b.vec);
            const vec = new Float32Array(view.length);
            vec.set(view);
            const norm = Number(e.r.norm) > 0 ? Number(e.r.norm) : vecNorm(vec);
            e.vec = vec;
            e.norm = norm;
            cache.set(keyOf(e.r), { hash: e.r.hash, dim, vec, norm });
        }
    }
    let qn = 0;
    for (let i = 0; i < queryVec.length; i += 1) qn += queryVec[i] * queryVec[i];
    qn = Math.sqrt(qn);
    if (qn === 0) return { degraded: false, reason: null, hits: [] };
    const hits = [];
    for (const e of entries) {
        if (e.vec === null || e.norm === 0) continue;
        let dot = 0;
        const vec = e.vec;
        for (let i = 0; i < vec.length; i += 1) dot += queryVec[i] * vec[i];
        const sim = dot / (qn * e.norm);
        if (Number.isFinite(sim) && sim >= minSim) hits.push({ source: e.r.source, anchor: e.r.anchor, seq: e.r.seq, sim });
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
export function hybridSearch(db, query, queryVec, { limit = 8, minHitRatio = 0.25, upTo = null, minSim = 0.3, model = '', entityHits = null, explain = false } = {}) {
    const lexical = searchChunks(db, query, { limit, minHitRatio, upTo });
    const entHits = Array.isArray(entityHits) ? entityHits : [];
    // 老路径（零变化红线）：无向量、无实体路 = 原样返回 lexical（sim=null）
    if (queryVec === null && entHits.length === 0) return lexical.map((h) => ({ ...h, sim: null }));
    const vec = queryVec !== null ? vecSearch(db, queryVec, { limit, upTo, minSim, model }) : { degraded: false, reason: null, hits: [] };
    if (vec.degraded && entHits.length === 0) return lexical.map((h) => ({ ...h, sim: null }));
    // 三路榜各自取 limit 条进 RRF：词法 / 向量 / 实体链接（v0.23.0，mem0 的第三信号；
    // 实体路不依赖向量——无 embedding 也能走，「查 user 命中 用户·部署环境」照样成立）
    const lexKeys = lexical.map((h) => `${h.source}:${h.anchor}:${h.seq}`);
    const vecKeys = (vec.hits ?? []).map((h) => `${h.source}:${h.anchor}:${h.seq}`);
    const entKeys = entHits.map((h) => `${h.source}:${h.anchor}:${h.seq}`);
    const fused = fuseRanks([lexKeys, vecKeys, entKeys]);
    const byKey = new Map(lexical.map((h) => [`${h.source}:${h.anchor}:${h.seq}`, h]));
    const vecByKey = new Map((vec.hits ?? []).map((h) => [`${h.source}:${h.anchor}:${h.seq}`, h]));
    const entByKey = new Map(entHits.map((h) => [`${h.source}:${h.anchor}:${h.seq}`, h]));
    // P1 分路归因：每条 hit 记住「哪几路把顶上的」（可解释检索，只标注不改账）
    const laneOf = (key) => {
        const lanes = [];
        if (byKey.has(key)) lanes.push('lexical');
        if (vecByKey.has(key)) lanes.push('vector');
        if (entByKey.has(key)) lanes.push('entity');
        return lanes;
    };
    const getText = db.prepare('SELECT text, label FROM chunks WHERE source = ? AND anchor = ? AND seq = ?');
    const out = [];
    for (const f of fused) {
        if (out.length >= limit) break;
        const known = byKey.get(f.key);
        if (known !== undefined) {
            const h = { ...known, sim: vecByKey.has(f.key) ? vecByKey.get(f.key).sim : null };
            if (explain) h.contrib = laneOf(f.key);
            out.push(h);
            continue;
        }
        // 实体路候选（ledger 行，不在 chunks 表）：直接取（派生路不冒充索引块）
        const ent = entByKey.get(f.key);
        if (ent !== undefined) {
            const h = { ...ent, score: finiteOr(f.score, 6), lane: 'entity' };
            if (explain) h.contrib = laneOf(f.key);
            out.push(h);
            continue;
        }
        // 向量独有候选：补全块信息，hitRatio 照算（只展示，不闸）
        const [source, anchor, seq] = f.key.split(':');
        const chunk = getText.get(source, Number(anchor), Number(seq));
        if (chunk === undefined) continue;
        const h = {
            source,
            anchor: Number(anchor),
            seq: Number(seq),
            score: finiteOr(f.score, 6),
            hitRatio: finiteOr(hitRatio(`${chunk.text} ${chunk.label ?? ''}`, query), 2),
            snippet: makeSnippet(chunk.text, query),
            label: chunk.label === '' ? null : chunk.label,
            sim: finiteOr(vecByKey.get(f.key)?.sim, 4),
        };
        if (explain) h.contrib = laneOf(f.key);
        out.push(h);
    }
    return out;
}

/**
 * 可解释检索（v0.23.0，借鉴 agentdb 的 explain_recall / feature-attributed results）：
 * hit 上带 contrib（哪几路把它顶上：lexical / vector / entity）时，渲染成
 * 可核对的一行——「这分怎么来的」不必靠猜。纯渲染，不改任何账本；
 * hit 无 contrib（explain 没开）= 原样老格式（零变化）。
 */
export function renderHitsExplain(hits) {
    return (hits ?? []).map((h) => {
        const base = `${h.source}#${h.anchor}:${h.seq}（命中 ${h.hitRatio ?? '-'}${h.label !== null && h.label !== undefined ? `·${h.label}` : ''}）：${h.snippet ?? ''}`;
        const lanes = Array.isArray(h.contrib) && h.contrib.length > 0 ? `［${h.contrib.join('+')}］` : '';
        return `${base}${lanes}`;
    });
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
 * `scope`（v0.20.0，借鉴 EverOS 的 user/agent/app/project/session 五维正交检索）：
 * 命中后按标签里的 scope 标记过滤——同一索引库内「按维度切」，不必整目录切。
 * 编码约定（写侧打标，读侧过滤）：
 *   · 块 label 带「project:alpha」式标记（upsertChunks 时写进 label，空格分隔多维）；
 *   · scope = { user?, agent?, app?, project?, session? }，缺省维度 = 不限制；
 *   · 缺省不传 scope = 全量（零行为变化）；
 * 注意：过滤是命中后内存筛，scope 收窄后结果可能 < limit（不假装凑满，如实返回）。
 *
 * @returns [{source, anchor, seq, score, hitRatio, snippet, label}]
 *          出处格式「source#anchor:seq」，与 novel-forge 的「第n章#m」同构
 */
export function searchChunks(db, query, { limit = 8, minHitRatio = 0.25, upTo = null, scope = null } = {}) {
    const match = ftsQuery(query);
    if (match === '') return [];
    // upTo / scope 过滤吃掉一部分候选 → 多取一些，避免把 limit 提前喂满在越界/越维块上
    const hasFilter = (upTo !== null && upTo !== undefined) || (scope !== null && scope !== undefined);
    const fetch = Math.max(limit * 4, 16) * (hasFilter ? 4 : 1);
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
        // scope 过滤（v0.20.0）：标签带 scope 标记的块按维度匹配；无标记块在
        // scope 检索下不可见（有维度约束的检索只认打过标的块——宁少勿混）
        if (scope !== null && scope !== undefined && !matchScope(chunk.label, scope)) continue;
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

// ── 五维正交检索（v0.20.0，借鉴 EverOS 的 user/agent/app/project/session 正交维度）──
//
// 太初的隔离此前是目录级（space.js：一个空间 = 一个 root）。多用户/多 agent 共享
// 同一个 root（共享空间）时，「同一库内按维度切」没有检索面。口径：
//   · 写侧打标：upsertChunks 的 label 里写「project:alpha user:zues」（空格分隔多维）；
//   · 读侧过滤：searchChunks(scope) 命中后按维度匹配——缺省维度不限制；
//   · 零变化红线：不传 scope = 全量；没打标的块在 scope 检索下不可见（如实少，不混入）。

export const SCOPE_DIMS = ['user', 'agent', 'app', 'project', 'session'];

/** scope → 标签串（写侧打标用，确定性：维度按固定序，冒号值内不含空格）。 */
export function scopeTag(scope) {
    if (scope === null || scope === undefined) return '';
    const parts = [];
    for (const d of SCOPE_DIMS) {
        const v = String(scope?.[d] ?? '').trim();
        if (v !== '') parts.push(`${d}:${v.replace(/\s+/g, '_')}`);
    }
    return parts.join(' ');
}

/** 一个标签是否满足 scope 约束（纯函数）：缺省维度不限制；有值的维度必须标签里**整 token** 命中。 */
export function matchScope(label, scope) {
    if (scope === null || scope === undefined) return true;
    const want = scopeTag(scope).trim();
    if (want === '') return true; // 全缺省 = 不限制
    // 标签按空格切 token，整 token 相等才算命中（避免 project:alpha 误配 project:alpha2）
    const have = new Set(String(label ?? '').toLowerCase().split(/\s+/).filter(Boolean));
    for (const part of want.split(' ')) {
        if (!have.has(part.toLowerCase())) return false;
    }
    return true;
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

// ── 断言 + 指针注入（v0.22.0，借鉴 sleep 的 indexed-by-default：
// 长观察注入「开头断言 + 取指针」，全量要 --full；实测省 ~28% 注入块）─────────
//
// 检索命中常带 snippet（截断摘录）+ 块全文（chunkFullTexts）。预算紧时全塞全文会
// 挤占简报；sleep 的做法是只给**开头断言**（信息最密的头 N 字）+ 一个「取全文」的
// 指针，调用方要全文时再拉。太初落法（纯函数，零 io）：
//   · `headClaim(text, n)` 取开头断言（不截在句中——按句界回退，避免半句断言误导）；
//   · `indexedHit(hit, fullText)` 产 `{claim, pointer, full}`：claim=开头断言、
//     pointer=「还有 M 字符：taichu_recall 取 source#anchor:seq 全文」、full=全文；
//   · 缺全文（fullText 空）= 退回 snippet（零变化）；缺省不调用 = 老 renderHits 不动。

/** 开头断言：取前 maxChars 字，但回退到最近的句界（不把断言截在句中半句）。 */
export function headClaim(text, maxChars = 80) {
    const s = String(text ?? '');
    if (s.length <= maxChars) return s;
    const cut = s.slice(0, maxChars);
    // 回退到最近的句末标点（。！？!?\n；;），避免「…集群版」这种半句
    const m = cut.match(/[。！？!?；;\n]/g);
    if (m !== null && m.length > 0) {
        const lastDot = cut.lastIndexOf(m[m.length - 1]);
        if (lastDot > maxChars * 0.4) return cut.slice(0, lastDot + 1).trim();
    }
    return `${cut}…`;
}

/**
 * 把一条命中渲染成「断言 + 指针」（v0.22.0）。
 * @param hit searchChunks/hybridSearch 的命中（{source, anchor, seq, snippet, ...}）
 * @param fullText 块全文（chunkFullTexts 产出；缺省 = 无全文，退回 snippet）
 * @param p {maxChars?, showFull?}
 *   maxChars  断言取开头多少字（缺省 80）
 *   showFull  true = 连全文一起给（等价 sleep 的 --full）；缺省 false = 断言 + 指针
 * @returns {claim, pointer, full, text}
 *   text = 最终注入串（claim；showFull 时 claim + 全文）
 */
export function indexedHit(hit, fullText = '', { maxChars = 80, showFull = false } = {}) {
    const ref = `${hit?.source}#${hit?.anchor}:${hit?.seq}`;
    const body = String(fullText ?? '');
    const claim = body !== '' ? headClaim(body, maxChars) : String(hit?.snippet ?? '');
    const overflow = Math.max(0, body.length - maxChars);
    const pointer = overflow > 0 && !showFull ? `（+${overflow} 字全文：taichu_recall ${ref} 取全块）` : '';
    const text = showFull && body !== '' ? `${claim}\n${body}` : `${claim}${pointer}`;
    return { claim, pointer, full: body, text };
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
