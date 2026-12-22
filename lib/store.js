// lib/store.js — JSON 持久化 io 层（唯一的 node:fs 收口）。
//
// 布局沿 novel-forge 账本目录模式，路径参数化（不绑死 ~/.taichu）：
//   {root}/facts.json        append-only 行日志
//   {root}/cognition.json    append-only 行日志
//   {root}/pledges.json      承诺台账
//   {root}/derivations.json  推论账本（append-only）
//   {root}/skills.json       程序性记忆（append-only）
//   {root}/revocations.json  撤销/擦除审计（append-only）
//   {root}/meta.json         机器状态（lastTurn / clock / …）
//   {root}/index.db          召回索引（派生物，由 recall.js 管理，删了重跑即得）
//
// 纪律：
//   · **原子写**：先写 `${file}.tmp` 再 rename——进程中断不留半个 JSON；
//   · **读 fail-closed**：JSON 解析失败或顶层不是数组 → 抛，不静默回空数组
//     （把损坏账本当空账继续写，等于用清白账本盖住脏历史）；
//   · **行守卫在读侧执行**：畸形行被剔除并计数返回——「不参与当前值竞逐」的
//     纪律在内存层（ledger-core），io 层只负责让它们看得见；
//   · 纯内核（facts/cognition/pledges）不 import 本文件——io 永远在内核外面。

import {
    readFileSync, writeFileSync, renameSync, mkdirSync,
    openSync, closeSync, writeSync, unlinkSync, statSync, existsSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, basename } from 'node:path';
import {
    sqliteCtor, sqliteEnabled, openStoreDb, readRows, writeRows, readMetaRow, writeMetaRow,
    storeDbMissingReason,
} from './store-sqlite.js';

// SQLite 句柄按 root 缓存：同一进程内一次打开，WAL 下多连接也安全。
const dbCache = new Map();
function storeDb(root) {
    if (dbCache.has(root)) return dbCache.get(root);
    const Ctor = sqliteCtor();
    if (Ctor === null) return null;
    // 真相源存在性闸：db 缺失时 openStoreDb 会建空库 → 读 [] → 下次写盖掉全部历史。
    // fail-closed：宁可报错，不静默清账（store-sqlite.storeDbMissingReason 给出恢复路径）。
    const missing = storeDbMissingReason(root);
    if (missing !== null) throw new Error(`${missing}（root: ${root}）`);
    const db = openStoreDb(Ctor, root);
    dbCache.set(root, db);
    return db;
}

// ── 进程内解析缓存（v0.13.0）─────────────────────────────────────────────
// 一次工具调用要读 5-8 个账本（facts/cognition/pledges/derivations/skills/revocations），
// 每个都是「读全量 JSON → parse」。行数上万后 parse 是读路径的主要开销，而同一份
// 账本在一次调用里会被反复读（loadFacts 每次 die 都重读 facts + revocations）。
//
// 缓存键是 (mtimeMs, size)：**任何写者落盘后 stat 必然变**（本进程、别的进程、CLI
// 都一样），命中即同一份字节。只缓存「解析产物」，不在缓存里做行守卫——守卫是每次
// 调用的参数，过滤 O(n) 便宜，parse O(bytes) 贵。
//
// 写后回填：writeJsonAtomic 落盘后直接记住这次写的内容，避免「写完立刻读」付一次 parse。
const PARSED_CACHE_MAX = 32;
const parsedCache = new Map(); // file → {mtimeMs, size, value}

function statOf(file) {
    try {
        const st = statSync(file);
        return { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
        return null; // 不存在 / 不可 stat
    }
}

function rememberParsed(file, st, value) {
    // 简单 FIFO 淘汰：账本文件数量有界（每个 root 十来本），32 足够覆盖多 root 的测试。
    if (!parsedCache.has(file) && parsedCache.size >= PARSED_CACHE_MAX) {
        parsedCache.delete(parsedCache.keys().next().value);
    }
    parsedCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, value });
}

/** 读并缓存「parse 后的 JSON」；文件不存在 → null。parse 失败照常抛（坏结果不进缓存）。 */
function readParsed(file, parse) {
    const st = statOf(file);
    if (st === null) return null;
    const hit = parsedCache.get(file);
    if (hit !== undefined && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.value;
    const value = parse();
    rememberParsed(file, st, value);
    return value;
}

/** 账本文件 → (root, 账本名)。 */
function ledgerInfo(file) {
    return { root: dirname(file), ledger: basename(file, '.json') };
}

/** 账本目录布局。 */
export function ledgerPaths(root) {
    return {
        root,
        facts: `${root}/facts.json`,
        cognition: `${root}/cognition.json`,
        pledges: `${root}/pledges.json`,
        derivations: `${root}/derivations.json`,
        skills: `${root}/skills.json`,
        revocations: `${root}/revocations.json`,
        aliases: `${root}/aliases.json`,
        feedback: `${root}/feedback.json`,
        candidates: `${root}/candidates.json`,
        abstractions: `${root}/abstractions.json`,
        standingPages: `${root}/standing-pages.json`,
        handoffs: `${root}/handoffs.json`,
        sessions: `${root}/sessions.json`,
        activity: `${root}/activity.json`,
        meta: `${root}/meta.json`,
        index: `${root}/index.db`,
    };
}

/**
 * 读一行日志账本。
 * @param file 账本文件路径；不存在 → 空账（首次使用是合法状态）
 * @param isValidRow 可选行守卫；畸形行剔除、计数返回（不抛——畸形行不参与竞逐，
 *        但必须看得见）
 * @returns {rows, invalidCount}
 */
export function readLedger(file, { isValidRow = null } = {}) {
    const { root, ledger } = ledgerInfo(file);
    if (sqliteEnabled(root)) {
        const db = storeDb(root);
        if (db) {
            const rawRows = readRows(db, ledger); // 原样（含畸形行）——全量改写回写用，append-only 不丢账
            const rows = [];
            let invalidCount = 0;
            for (const r of rawRows) {
                const ok = r !== null && typeof r === 'object' && !Array.isArray(r) && (isValidRow === null || isValidRow(r));
                if (ok) rows.push(r); else invalidCount += 1;
            }
            return { rows, invalidCount, rawRows };
        }
        // node:sqlite 缺失：退回 JSON（不假装成功，行为与未启用一致）
    }
    const parsed = readParsed(file, () => {
        try {
            return JSON.parse(readFileSync(file, 'utf8'));
        } catch (error) {
            throw new Error(`账本损坏（fail-closed，拒绝当空账继续写）：${file} —— ${error.message}`);
        }
    });
    if (parsed === null) return { rows: [], invalidCount: 0, rawRows: [] };
    if (!Array.isArray(parsed)) throw new Error(`账本顶层必须是数组（行日志）：${file}`);
    // null / 非对象行一律当无效行处理（真机事故：一行 null 让后续所有写入都崩在
    // `f.entity` 上）。默认口径也过滤，invalidCount 把损坏量暴露给调用方，不静默吞。
    // rawRows 保留文件原样（含畸形行）：全量改写类调用方（rawOf/accept/forget）用它回写，
    // 畸形行只被读侧隔离、不被写侧抹掉——「看得见」与「不丢账」同时成立。
    // 缓存别名防线（v0.27.0）：readParsed 返回的是**进程级缓存里的数组本体**，行对象与
    // 缓存共享引用——调用方「读 → 原地改 → 不写」会污染缓存，后续读拿到内存态而非盘上
    // 真相（stat 未变，缓存命中）。每次读把行浅拷贝一层（O(n) 复制 ≈1ms/万行，远比
    // JSON.parse 便宜）：改写只影响本次读的结果，缓存只随 writeLedger 回填失效。
    const rawRows = [];
    const rows = [];
    let invalidCount = 0;
    for (const r of parsed) {
        const copy = (r !== null && typeof r === 'object' && !Array.isArray(r)) ? { ...r } : r;
        rawRows.push(copy);
        const ok = copy !== null && typeof copy === 'object' && !Array.isArray(copy) && (isValidRow === null || isValidRow(copy));
        if (ok) rows.push(copy); else invalidCount += 1;
    }
    return { rows, invalidCount, rawRows };
}

/**
 * 原子写一行日志账本：tmp + rename，写前确保目录存在。
 * @param rows 行数组（顶层必须可序列化为数组；行内含 undefined 字段由 JSON 序列化自然剔除）
 */
export function writeLedger(file, rows) {
    if (!Array.isArray(rows)) throw new Error(`账本写入必须是行数组：${file}`);
    // 写侧只拦「无法原样落盘」的值：undefined/function/symbol 经 JSON 序列化会静默变形
    // （undefined → null），调用方必须知情。null/数组行是合法 JSON 值——读侧隔离、
    // 写侧原样保留（rawRows 回写通道），append-only 不因一次写入抹掉畸形行。
    if (rows.some((r) => r === undefined || typeof r === 'function' || typeof r === 'symbol')) {
        throw new Error(`账本写入含无效行（undefined/function/symbol 无法原样落盘）：${file} —— 拒绝落盘`);
    }
    const { root, ledger } = ledgerInfo(file);
    if (sqliteEnabled(root)) {
        const db = storeDb(root);
        if (db) {
            writeRows(db, ledger, rows);
            writeJsonAtomic(file, rows); // JSON 镜像：人可读/可 diff，读取以 db 为准
            return;
        }
    }
    writeJsonAtomic(file, rows);
}

/** 读 meta（任意对象）。不存在 → {}；损坏 fail-closed（与账本同一口径）。 */
export function readMeta(file) {
    const { root } = ledgerInfo(file);
    if (sqliteEnabled(root)) {
        const db = storeDb(root);
        if (db) return readMetaRow(db);
    }
    const parsed = readParsed(file, () => {
        try {
            return JSON.parse(readFileSync(file, 'utf8'));
        } catch (error) {
            throw new Error(`meta 损坏（fail-closed）：${file} —— ${error.message}`);
        }
    });
    if (parsed === null) return {};
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`meta 顶层必须是对象：${file}`);
    }
    // 缓存别名防线（与 readLedger 同口径）：meta 是高频「读→改→写」对象（writeOp 里
    // meta.sessions = … 直接改读出对象），浅拷贝一层，改写只影响本次读、不污染缓存。
    return { ...parsed };
}

/** 原子写 meta。 */
export function writeMeta(file, obj) {
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`meta 写入必须是对象：${file}`);
    const { root } = ledgerInfo(file);
    if (sqliteEnabled(root)) {
        const db = storeDb(root);
        if (db) {
            writeMetaRow(db, obj);
            writeJsonAtomic(file, obj);
            return;
        }
    }
    writeJsonAtomic(file, obj);
}

/** 原子写 JSON 的唯一实现：目录确保 → tmp 写 → rename 覆盖。 */
function writeJsonAtomic(file, data) {
    const dir = dirname(file);
    if (dir !== '' && dir !== '.') mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(data, null, 4)}\n`, 'utf8');
    renameSync(tmp, file);
    // 写后回填：刚写的内容就是盘上的内容，不必再读一遍（写路径本身已持锁，
    // 不会与同进程其它写者交错；跨进程写者的 stat 差异仍由 mtime/size 兜住）。
    const st = statOf(file);
    if (st !== null) rememberParsed(file, st, data);
}

/** 清空进程内解析缓存（测试/长驻进程主动释放内存用）。 */
export function clearReadCache() {
    parsedCache.clear();
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * 账本写锁：跨进程互斥的 read-modify-write 临界区。
 *
 * 为什么必须：账本写是「读全量 → 改 → 原子写回」。原子写只保证文件不写坏，
 * 不保证更新不丢——两个写者同时读到同一份旧账，后写者覆盖前者，前者凭空消失。
 * ~/.taichu 是跨会话全局的，并行会话/面板/CLI 同时写是常态。
 *
 * 实现：`${root}/.lock` 以 O_EXCL 创建（跨进程原子），写入 pid 便于排障；
 * 陈旧锁（mtime 超过 staleMs，持有者崩溃）自动回收；等不到释放则超时抛错
 * （fail-closed——宁可报错，不可静默丢写）。
 *
 * 异步而非自旋：临界区里可能有 await（证据校验要查索引），同步自旋会卡死事件
 * 循环，让持锁者永远等不到那个 await 完成。
 *
 * 纪律：fn 内部不要再嵌套 withLedgerLock（同进程重入会自锁）；纯读路径不加锁。
 *
 * @param root 账本目录
 * @param fn   临界区（可返回 Promise）
 */
export async function withLedgerLock(root, fn, { timeoutMs = 15000, staleMs = 60000 } = {}) {
    mkdirSync(root, { recursive: true });
    const lockFile = `${root}/.lock`;
    const startedAt = Date.now();
    let fd = null;
    for (;;) {
        try {
            fd = openSync(lockFile, 'wx');
            break;
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            let stale = false;
            try {
                stale = Date.now() - statSync(lockFile).mtimeMs > staleMs;
            } catch {
                stale = true; // 刚被释放：下一轮重试
            }
            if (stale) {
                try { unlinkSync(lockFile); } catch { /* 别人先回收了 */ }
                continue;
            }
            if (Date.now() - startedAt > timeoutMs) {
                throw new Error(`账本写锁等待超时（${timeoutMs}ms，${lockFile}）——另一个写者可能卡住；锁文件超过 ${Math.round(staleMs / 1000)}s 视为陈旧自动回收`);
            }
            await sleep(8 + Math.random() * 12);
        }
    }
    try {
        try { writeSync(fd, String(process.pid)); } catch { /* pid 只是排障线索 */ }
        return await fn();
    } finally {
        try { closeSync(fd); } catch { /* 已关闭 */ }
        try { unlinkSync(lockFile); } catch { /* 已被回收 */ }
    }
}

/** 存储引擎状态（面板/CLI 用）：{engine, sqliteAvailable}。 */
export function storageEngine(root) {
    return { engine: sqliteEnabled(root) ? 'sqlite' : 'json', sqliteAvailable: sqliteCtor() !== null };
}

/**
 * 规模化体检（v0.14.0）：行数上万后 JSON 引擎的「读全量→改→原子重写」写放大
 * 是常数成本（bench-perf：1 万行单条写 ~8ms），SQLite(WAL) 把它换成事务行级写。
 * 本函数只给**建议**，不动任何文件——迁移仍由人显式跑 `npm run migrate:sqlite`
 * （破坏性操作由人发起，与 forget 同一纪律）。
 *
 * @param root 账本目录
 * @param opts.threshold 建议切换的行数阈值（默认 10000，bench-perf 的实测分界线）
 * @returns {{engine, sqliteAvailable, maxLedgerRows, suggested, reason: string|null}}
 */
export function storageAdvice(root, { threshold = 10000 } = {}) {
    const st = storageEngine(root);
    const paths = ledgerPaths(root);
    // 只读真实账本文件（白名单，与 store-sqlite.LEDGER_NAMES 同口径）。
    // ledgerPaths 里还混着 root(目录)/meta(对象)/index(db)，不能当行日志读。
    // activity（v0.27.0 轮迹）刻意不在列：观察流有 FIFO 封顶，行数不代表记忆规模，
//    不进存储建议——指纹白名单同理（每轮注入都追加，指纹会失去回滚比对意义）。
    const LEDGER_FILES = ['facts', 'cognition', 'pledges', 'derivations', 'skills', 'revocations', 'aliases', 'feedback', 'candidates', 'abstractions', 'standingPages', 'handoffs'];
    let maxRows = 0;
    let biggest = '(空账本)';
    for (const key of LEDGER_FILES) {
        const rows = readLedger(paths[key]).rows.length;
        if (rows > maxRows) { maxRows = rows; biggest = key; }
    }
    if (st.engine === 'sqlite') {
        return { ...st, maxLedgerRows: maxRows, suggested: false, reason: null };
    }
    if (maxRows >= threshold) {
        return {
            ...st, maxLedgerRows: maxRows, suggested: true,
            reason: `${biggest} 已 ${maxRows} 行（≥ 建议阈值 ${threshold}）——JSON 引擎每次写入重写全账，建议 npm run migrate:sqlite（一次性，可回滚：删 storage.json）`,
        };
    }
    return { ...st, maxLedgerRows: maxRows, suggested: false, reason: null };
}

export { migrateToSqlite, readStorageMarker } from './store-sqlite.js';

/**
 * 记忆树快照指纹（v0.18.0，借鉴 letta 的 git 版本化的可守纪律子集）。
 *
 * 为什么：太初的撤销是**行级**（revocations 账本），但没有「整棵记忆树在 T 时刻
 * 长什么样、回滚前对一下」的**树级凭证**。直接 git 化 ~/.taichu 会把快照语义
 * 耦合进库（且破零依赖），所以只取最有用的子集——**内容指纹**：
 *
 *   · 每本账本 + meta 的 SHA-256 一行，指纹串是确定性的（同内容必同指纹）；
 *   · 回滚/迁移/大批量 forget **之前**先拍一张，事后比指纹，"回到没改之前"
 *     从口头保证变成可核对的凭证；
 *   · 纯读零写：本函数不改任何文件（store.js 的写通道纪律不变），指纹怎么存
 *     （meta 里 / 调用方落盘）归调用方。
 *
 * 口径：JSON 引擎读账本原文行（readLedger 同白名单），SQLite 引擎读行日志表
 * 序列化后指纹（两引擎同一内容同指纹——按行 JSON 规范化，不按引擎原始字节）。
 *
 * @param root 账本目录
 * @returns {{digest, perLedger: Record<string, string>, at}}
 *   digest = 全部 perLedger 的联合 SHA-256（一行，方便贴进 commit message / 审计）
 */
export function snapshotDigest(root) {
    const paths = ledgerPaths(root);
    // 账本白名单（与 storageAdvice / store-sqlite.LEDGER_NAMES 同口径；standing-pages 走驼峰键）
    const LEDGER_KEYS = ['facts', 'cognition', 'pledges', 'derivations', 'skills', 'revocations', 'aliases', 'feedback', 'candidates', 'abstractions', 'standingPages', 'handoffs'];
    const perLedger = {};
    for (const key of LEDGER_KEYS) {
        let digest = null;
        try {
            // 「文件没建过」与「建了但是空账本（[]）」都由 readLedger 正常返回空行数
            // （不抛），产出同一空数组指纹——指纹只证明「内容相同」，不区分两者，这是口径不是缺陷。
            // 只有**读失败**（损坏 / 真相源丢失 / IO 权限等）才 null：指纹显形为空，
            // 提醒比对方「这张快照的这本账不可信」。
            let rows = readLedger(paths[key]).rows;
            digest = sha256(JSON.stringify(rows));
        } catch {
            // v0.27.0 收口：此前未知错误兜「空账指纹」，EACCES/IO 类错误会被当成
            // 「合法空账本」参与联合指纹——读不了的账被误判成空的，回滚比对直接假绿。
            // 未知错误同样 fail-closed 记 null（损坏/缺失的分支并入此处，判定依据只剩
            // 「readLedger 有没有成功」，不再按错误文案猜）。
            digest = null;
        }
        perLedger[key] = digest;
    }
    let metaDigest = null;
    try {
        metaDigest = sha256(JSON.stringify(readMeta(paths.meta)));
    } catch {
        metaDigest = null;
    }
    const combined = JSON.stringify({ ledgers: perLedger, meta: metaDigest });
    return {
        digest: sha256(combined),
        perLedger,
        at: new Date().toISOString(),
    };
}

function sha256(text) {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}
