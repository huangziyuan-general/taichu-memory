// lib/sync.js — 共享空间传输层（契约层的「传输层另立」，兑现 README 边界承诺）。
//
// 为什么：space.js 定死了四条契约（追加写+行内溯源 / 时间线解冲突 / 撤销归原作者 /
// 空间隔离靠目录），但「两个账本目录之间的行怎么搬」一直没实现——多 agent 共享
// 记忆的下一个堵点就在这。本模块只做**搬运与去重**，语义一行不动：
//
//   ① **交换包（exchange）= 一批已封存的行**：行必须已带 author+space（sealRow 的
//      契约产物）——无主行不允许进交换包。交换包不可变，发出去就是事实。
//   ② **接收端幂等**：按行指纹（sha1 of 规范化 JSON + author）记收据（receipts 行
//      日志），重放同一交换包零副作用。rowId 在跨 agent 时**不唯一**（各自时钟），
//      所以去重键是内容指纹，不是 rowId——两 agent 各写一条 F12-0 是合法共存。
//   ③ **冲突不裁决**：追加远程行即完成合并，同实体·键的新旧值由读侧时间线
//      （ledger-core 语义）解——传输层不替人决定「哪边对」，与契约②同纪律。
//   ④ **传输可插拔**：文件交换目录（dropbox 语义，零依赖）与 HTTP push/pull
//      （opt-in 出网）都只是一个「取/放交换包」的适配器，收发两侧的合并逻辑同一条。
//
// 与 store.js 的分工：本模块的 fs 只碰交换目录与收据文件（自己的两个文件），
// 不碰账本文件——账本写入仍走调用方的 writeLedger（锁、原子写、镜像一套纪律）。

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

/** 规范化 JSON：键序固定（Object.keys 序即构造序，行是代码生成的），指纹才稳定。 */
function canonicalJson(row) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) throw new Error('交换行必须是对象');
    const clean = {};
    for (const [k, v] of Object.entries(row)) if (v !== undefined) clean[k] = v;
    return JSON.stringify(clean);
}

/** 行指纹：sha1(规范化JSON + '\u0000' + author)——author 参与指纹，同名不同主不去重。 */
export function rowDigest(row) {
    const who = String(row.author ?? '').trim();
    return createHash('sha1').update(`${canonicalJson(row)}\u0000${who}`, 'utf8').digest('hex').slice(0, 24);
}

// ── 读写权限分离（v0.20.0，借鉴 MemOS 的 writable_cube_ids / readable_cube_ids）──
//
// 太初的交换包此前是**对等**搬运（谁都能写谁的账本，靠目录隔离）。多 agent 共享时
// 缺「我对 A 的 cube 只读、对 B 的 cube 可写」的权限面。MemOS 把读写分离：每个
// cube 有 owner，其他 agent 拿 readable / writable 两个位。这里落到交换包上：
//   · `buildExchange` 可选带 `grants = { readBy?: [..], writeBy?: [..] }`——发送方
//     声明「谁可读、谁可写」进自己的空间；
//   · `applyExchange` 的 `as`（接收方身份）对 grants 校验：writeBy 含 '*' 或含 as
//     才许 append；只读位（readBy 有、writeBy 无）→ 整包拒收（可读不可写，
//     要写的是自己的 cube，不是别人的）；
//   · **缺省零变化红线**：grants 缺省（老包）= 对等语义，放行——不破坏现有交换。

/**
 * 权限位校验（纯函数）。
 * @param grants 交换包的 grants（{ readBy?, writeBy? }，缺省 = 对等全开）
 * @param as     接收方身份（agent 名 / 空间 id）
 * @param mode   'write'（默认，append 到本地账本）/ 'read'（只取行不写）
 * @returns {ok, reason}
 *   缺省 grants = 全开（对等，零变化）；writeBy 优先于 readBy（可写必可读）；
 *   位里含 '*' = 通配（对所有人开放该位）。
 */
export function checkGrants(grants, as, mode = 'write') {
    // 缺省 / 空 grants = 老对等交换包，零变化全放行
    if (grants === null || grants === undefined || typeof grants !== 'object' || Array.isArray(grants)) {
        return { ok: true, reason: null };
    }
    const list = (arr) => Array.isArray(arr) ? arr.map((x) => String(x)) : null;
    const readBy = list(grants.readBy);
    const writeBy = list(grants.writeBy);
    const open = (arr) => arr !== null && (arr.includes('*') || (typeof as === 'string' && arr.includes(as)));
    // 显式声明了权限位（任一非 null）→ 进入受管模式：缺位 = 该方向关闭（fail-closed，
    // 与「无 grants = 对等」区分开——受管空间里「没写我」必须默认拒，不能默认放）
    const managed = (readBy !== null || writeBy !== null);
    if (!managed) return { ok: true, reason: null }; // 空对象 {} = 一个位都没声明 = 等同老对等，全开（零变化红线）
    if (mode === 'write') {
        // 可写位：writeBy 命中（'*' 或本身份）即放行；受管模式下 writeBy 缺省 = 不可写
        if (writeBy !== null && open(writeBy)) return { ok: true, reason: null };
        return { ok: false, reason: `受管交换包：writeBy 不含「${as}」——可读不可写，要写你自己的空间，别写进 ${writeBy === null ? '（任何受管）' : '对方'} 的 cube` };
    }
    // read 模式：readBy 命中放行；可写必可读（writeBy 命中也放行读）
    if (writeBy !== null && open(writeBy)) return { ok: true, reason: null };
    if (readBy !== null && open(readBy)) return { ok: true, reason: null };
    return { ok: false, reason: `受管交换包：readBy 不含「${as}」——无读权限，拒收` };
}

/** 造一个交换包（发送侧）。
 * @param p {from, to?, ledger, rows, space?, note?, grants?}
 *   grants 可选（v0.20.0）：{ readBy?: string[], writeBy?: string[] }——发送方声明
 *   谁可读/可写进本空间（'*' = 通配）。缺省 = 老对等语义（接收侧全放行，零变化）。
 */
export function buildExchange({ from, to = null, ledger, rows, space = null, note = '', grants = null } = {}) {
    if (typeof from !== 'string' || from.trim() === '') throw new Error('exchange.from 必填（发送方标识，进审计）');
    if (typeof ledger !== 'string' || ledger.trim() === '') throw new Error('exchange.ledger 必填（facts/cognition/…）');
    if (!Array.isArray(rows) || rows.length === 0) throw new Error('exchange.rows 必须是非空行数组');
    const sealed = rows.map((r) => {
        if (r === null || typeof r !== 'object' || Array.isArray(r)) throw new Error('交换行必须是对象');
        if (String(r.author ?? '').trim() === '') throw new Error('交换行缺 author——无主行不进交换包（契约①：行内溯源）');
        return r;
    });
    const digests = sealed.map(rowDigest);
    const id = createHash('sha1')
        .update([from, ledger, space ?? '', digests.join(':')].join('\u0000'), 'utf8')
        .digest('hex').slice(0, 16);
    return {
        v: 1, id, from, to, ledger, ...(space ? { space } : {}),
        note: String(note ?? ''), generatedAt: new Date().toISOString(),
        ...(grants !== null && grants !== undefined ? { grants } : {}),
        rows: sealed, digests,
    };
}

/**
 * 合并交换包到本地（接收侧，幂等）。
 * @param receipts   本地收据行日志（append-only：[{digest, exchangeId, at}]）
 * @param exchange   buildExchange 产物（或文件读回来的同形对象）
 * @param opts.targetFrom 可选：只接受指定发送方的交换包（空间隔离，契约④——
 *        跨空间读是显式动作，「to」不是我的就不处理）
 *   · grants（v0.20.0，借鉴 MemOS writable/readable cubes）：发送方在 buildExchange
 *     带 `grants = { readBy?: [..], writeBy?: [..] }` 声明权限位；接收侧传 `as`
 *     （本端身份）后校验——受管包里 writeBy 不含 as → 整包拒收（可读不可写：
 *     要写你自己的空间，别写进对方 cube）。**缺省 grants（老包）= 对等全开，零变化。**
 * @returns {appended: object[], receipts: object[], skipped, rejected: string[]}
 *   appended 是**要交给调用方 writeLedger 的行**（本模块不写账本文件）。
 *   形状不符的交换包整包拒收（rejected 非空，appended 为空）——半包合并比整包拒更毒。
 */
export function applyExchange(receipts, exchange, { targetFrom = null, as = null } = {}) {
    if (receipts === null || receipts === undefined || !Array.isArray(receipts)) throw new Error('receipts 必须是收据行日志（数组）');
    const ex = exchange;
    const problems = [];
    if (ex === null || typeof ex !== 'object' || Array.isArray(ex)) problems.push('交换包不是对象');
    if (problems.length === 0) {
        if (typeof ex.id !== 'string' || ex.id === '') problems.push('缺 id');
        if (typeof ex.from !== 'string' || ex.from === '') problems.push('缺 from');
        if (!Array.isArray(ex.rows) || ex.rows.length === 0) problems.push('rows 为空');
        if (!Array.isArray(ex.digests) || ex.digests.length !== ex.rows.length) problems.push('digests 与 rows 长度不符');
        if (ex.digests !== undefined) {
            for (let i = 0; i < ex.rows.length; i += 1) {
                let actual;
                try { actual = rowDigest(ex.rows[i]); } catch (err) { actual = `__bad__${err.message}`; }
                if (actual !== ex.digests[i]) { problems.push(`rows[${i}] 指纹不符（传输损坏或中途被改）`); break; }
            }
        }
    }
    if (problems.length > 0) return { appended: [], receipts, skipped: 0, rejected: problems };
    // to 定向：交换包指了别人，我不收（空间隔离靠显式，不做「发给所有」）
    if (typeof ex.to === 'string' && ex.to.trim() !== '' && targetFrom !== null && ex.to !== targetFrom) {
        return { appended: [], receipts, skipped: 0, rejected: [`交换包 to=${ex.to} 不是本端（targetFrom=${targetFrom}）——空间隔离，不收`] };
    }
    // 权限位（v0.20.0）：受管包 writeBy 不含本端 → 拒收；缺省 grants = 对等，零变化
    const grantCheck = checkGrants(ex.grants, as, 'write');
    if (!grantCheck.ok) return { appended: [], receipts, skipped: 0, rejected: [grantCheck.reason] };
    const seen = new Set(receipts.map((r) => r?.digest).filter(Boolean));
    const appended = [];
    const nextReceipts = receipts.slice();
    let skipped = 0;
    for (let i = 0; i < ex.rows.length; i += 1) {
        const digest = ex.digests[i];
        if (seen.has(digest)) { skipped += 1; continue; }
        seen.add(digest);
        appended.push(ex.rows[i]);
        nextReceipts.push({ digest, exchangeId: ex.id, from: ex.from, ledger: ex.ledger, at: new Date().toISOString() });
    }
    return { appended, receipts: nextReceipts, skipped, rejected: [] };
}

/** 收据行日志落盘（独立文件 <dir>/receipts.json，调用方管理目录）。 */
export function readReceipts(file) {
    if (!existsSync(file)) return [];
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (!Array.isArray(parsed)) throw new Error('收据顶层必须是数组');
        return parsed;
    } catch (error) {
        // 收据是幂等记账不是真相源（真相是账本 + 交换包）：损坏时宁可清空重收，
        // 后果是多收一次重复行（时间线语义下无害），而不是拒绝整个共享空间。
        throw new Error(`收据文件损坏（fail-closed 提示，清掉重建即可，账本不受影响）：${file} —— ${error.message}`);
    }
}

// ── 传输适配器 ①：文件交换目录（dropbox 语义，零依赖，默认路径）──────────
// 布局：<dir>/<from>--<ledger>--<id>.json。目录可以放 U 盘 / 共享盘 / 手动拷。
const EXCHANGE_RE = /^([a-z0-9][a-z0-9_-]{0,31})--([a-z0-9_]{0,31})--([a-f0-9]{16})\.json$/i;

export function exportExchange(exchange, dir, { fromLabel } = {}) {
    if (dir.trim() === '') throw new Error('交换目录路径不能为空');
    mkdirSync(dir, { recursive: true });
    const label = String(fromLabel ?? exchange.from).replace(/[^\w-]/g, '_');
    const file = join(dir, `${label}--${exchange.ledger}--${exchange.id}.json`);
    writeFileSync(file, `${JSON.stringify(exchange, null, 4)}\n`, 'utf8');
    return { file, exchangeId: exchange.id };
}

/** 取目录里「发给我（to 为空或 to=me）」的交换包（已按文件名排序，重放幂等）。 */
export function collectExchanges(dir, { me = null } = {}) {
    if (!existsSync(dir)) return [];
    const out = [];
    for (const name of readdirSync(dir).sort()) {
        const m = EXCHANGE_RE.exec(name);
        if (m === null) continue;
        let ex;
        try {
            ex = JSON.parse(readFileSync(join(dir, name), 'utf8'));
        } catch {
            out.push({ file: join(dir, name), exchange: null, reason: '交换包损坏（JSON 解析失败）——文件保留，人工处理' });
            continue;
        }
        const targeted = typeof ex.to === 'string' && ex.to.trim() !== '';
        if (targeted && me !== null && ex.to !== me) continue; // 发给别人的不碰
        out.push({ file: join(dir, name), exchange: ex, reason: null });
    }
    return out;
}

/** 处理完的交换包移走（防重复扫描；幂等收据保证移错了也能重收）。 */
export function retireExchange(file, { doneDir } = {}) {
    if (!existsSync(file)) return { moved: false, to: null };
    if (doneDir) mkdirSync(doneDir, { recursive: true });
    const dest = doneDir ? join(doneDir, file.split('/').pop()) : `${file}.done`;
    renameSync(file, dest);
    return { moved: true, to: dest };
}

// ── 传输适配器 ②：HTTP 交换（opt-in 出网，零依赖——Node 22+ 内置 fetch）────
// 约定极简 REST（对端自实现，本模块只做客户端）：
//   GET  {baseUrl}/exchanges?from=<me>&to=<peer>   → [{...exchange}]
//   POST {baseUrl}/exchanges                        → 201（对端落盘）
// 出网必须显式配置——与 embedding 同一纪律。

/** 拉取「我发给对方 / 对方发给我」方向的交换包。 */
export async function pullOverHttp(baseUrl, { me, peer, apiKey = '', timeoutMs = 30000, fetchImpl = null } = {}) {
    if (typeof baseUrl !== 'string' || baseUrl.trim() === '') throw new Error('HTTP 交换 baseUrl 必填');
    const q = new URLSearchParams();
    if (me) q.set('to', me);
    if (peer) q.set('from', peer);
    const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch;
    const res = await doFetch(`${baseUrl.replace(/\/+$/, '')}/exchanges?${q.toString()}`, {
        headers: typeof apiKey === 'string' && apiKey.trim() !== '' ? { authorization: `Bearer ${apiKey.trim()}` } : {},
        signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP 交换拉取失败：${res.status}`);
    const json = await res.json();
    if (!Array.isArray(json)) throw new Error('HTTP 交换响应必须是交换包数组');
    return json;
}

/** 推送一个交换包（对端接收）。 */
/**
 * 构建基线包（某空间某账本的全量行 + 全量指纹）。
 * @param rows 该账本当前全部已封存行（必须带 author，无主行进不了基线）
 * @param opts {from, space, ledger, to?, grants?}
 * @returns kind='baseline' 的交换包（与 buildExchange 同形，多 kind/baselineId 字段）
 */
export function buildBaseline(rows, { from, space, ledger, to = null, grants = null } = {}) {
    const ex = buildExchange({ from, to, ledger, rows, space, note: 'baseline', grants });
    return { ...ex, v: 2, kind: 'baseline', baselineId: ex.id };
}

/**
 * 构建增量包（基线之后的新行）。
 * @param rows 新增行（带 author）
 * @param opts {from, space, ledger, baselineId, to?, grants?}
 *   baselineId 必填——delta 没有基线参照会漏行，接收端据此校验。
 */
export function buildDelta(rows, { from, space, ledger, baselineId, to = null, grants = null } = {}) {
    if (typeof baselineId !== 'string' || baselineId.trim() === '') {
        throw new Error('delta 包必须带 baselineId——增量相对哪个基线，接收端才收得对');
    }
    const ex = buildExchange({ from, to, ledger, rows, space, note: 'delta', grants });
    return { ...ex, v: 2, kind: 'delta', baselineId: baselineId.trim() };
}

/**
 * 吸收基线（接收端，一次性幂等）：整包 digest 进收据。
 * 返回同 applyExchange 形状；基线行按普通交换包行合并（无主行在 build 侧已拦）。
 * @param opts {as?} 接收端身份，做 grants 权限位校验（缺省 = 对等，零变化）。
 */
export function absorbBaseline(receipts, baseline, { as = null } = {}) {
    const kind = String(baseline?.kind ?? '');
    if (kind !== 'baseline') return { appended: [], receipts, skipped: 0, rejected: ['只有 baseline 包能走 absorbBaseline（delta 先收基线）'] };
    const res = applyExchange(receipts, baseline, { as });
    const id = String(baseline?.id ?? '');
    if (id !== '') res.receipts = tagBaselineReceipt(res.receipts, id, 'baseline');
    return res;
}

/**
 * 吸收增量（接收端）：delta 包必须带 baselineId，且**收据里已吸收过该基线**，
 * 否则拒收（要重发基线）——delta 没有基线参照会漏行。
 * @param opts {as?} 接收端身份，做 grants 权限位校验（缺省 = 对等，零变化）。
 */
export function absorbDelta(receipts, delta, { as = null } = {}) {
    const kind = String(delta?.kind ?? '');
    if (kind !== 'delta') return { appended: [], receipts, skipped: 0, rejected: ['只有 delta 包能走 absorbDelta（全量请用 absorbBaseline/applyExchange）'] };
    const baselineId = String(delta.baselineId ?? '');
    if (baselineId === '') return { appended: [], receipts, skipped: 0, rejected: ['delta 缺 baselineId'] };
    const hasBaseline = (receipts ?? []).some((r) => r && r.exchangeId === baselineId && r.kind === 'baseline');
    if (!hasBaseline) {
        return { appended: [], receipts, skipped: 0, rejected: [`未吸收过基线 ${baselineId}——先收基线包（delta 缺基线参照会漏行）`] };
    }
    return applyExchange(receipts, delta, { as });
}

/** 给收据行补 kind 字段（基线收据带 kind，delta 校验用）。 */
export function tagBaselineReceipt(receipts, baselineId, kind = 'baseline') {
    return receipts.map((r) => (r && r.exchangeId === baselineId ? { ...r, kind } : r));
}

export async function pushOverHttp(baseUrl, exchange, { apiKey = '', timeoutMs = 30000, fetchImpl = null } = {}) {
    if (typeof baseUrl !== 'string' || baseUrl.trim() === '') throw new Error('HTTP 交换 baseUrl 必填');
    const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch;
    const res = await doFetch(`${baseUrl.replace(/\/+$/, '')}/exchanges`, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            ...(typeof apiKey === 'string' && apiKey.trim() !== '' ? { authorization: `Bearer ${apiKey.trim()}` } : {}),
        },
        body: JSON.stringify(exchange),
        signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok && res.status !== 201 && res.status !== 200) throw new Error(`HTTP 交换推送失败：${res.status}`);
    return { exchangeId: exchange.id, status: res.status };
}

// ── 基线 + 增量（v0.16.0）：团队共享从「整行搬运」升级到「基线 + delta」──────
//
// 为什么：交换包是整行搬运——N 个成员互相同步，同一行在 N 个包里重复出现，
// 收据去重靠逐个包处理。基线模式（codebase-memory-mcp 同款思路）：
//   · **基线包**（kind=baseline）= 某空间某账本的**全量行 + 全量指纹**，
//     接收端一次性吸收（整包 digest 进收据，幂等）；
//   · **增量包**（kind=delta）只带**基线之后新增的行**，带 baselineId——
//     接收端没吸收过那个基线就拒收（要重发基线）：delta 没有基线参照会漏行。
// 与整行交换包的关系：基线本身就是一个（更大的）交换包，合并/幂等/拒收
// 逻辑全复用 applyExchange——基线+delta 是「怎么分批发包」，不是另一套合并。
