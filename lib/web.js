// lib/web.js — 太初面板的节点半 REST API。
//
// 契约（与 dsh-novel-forge 的 server-api 同构，按太初的体量裁剪）：
//   - 挂载：宿主 `webServer.register({ kind: 'prefix', path: PREFIX, handler })`，
//     由 dsh-entry 用数组形式 `ctx.inject(['webServer'], …)` 的独立 fiber 交付——
//     webServer 缺席（MCP 独立模式/旧宿主）只让面板哑掉，账本四工具照常 mount。
//   - 安全：① Host 白名单（回环四项，DNS rebinding 防线）② Origin 存在即必须本机
//     ③ fence header（挡普通跨域 fetch）④ POST 端点再叠一层「方法白名单 + JSON 体上限」。
//     **写面只有一条**：`POST /candidates`（用户确认候选池里的抽取结果），其余端点只读；
//     写动作与 CLI 同一条路径（withLedgerLock + 证据闸 + planStamp），不另开旁路。
//   - 响应统一 `{ ok: true, value } | { ok: false, error: { code, message } }`。
//   - 账本逐请求重读：面板显示的永远是盘上真相，不做缓存一致性。
//
// 端点：
//   GET  /overview      三本账+索引+存储的状态卡数据
//   GET  /ledger        账本原始行（from/to turn 过滤 + 关键词过滤）
//   GET  /factsat       第 N 轮时点重放（factsAt + cognitionFlatRows + 当时未决承诺）
//   GET  /pledges       承诺看板（open/fulfilled/broken 分组，超期标注）
//   GET  /recall        召回试验场（词法或混合，按配置如实上报 mode/degraded）
//   GET  /eval          随包题集跑分（红线①口径：判分用块全文）
//   GET  /candidates    抽取候选池（pending + 最近裁决）
//   POST /candidates    确认候选：{ id, action: 'accept' | 'reject', turn? }
//   GET  /canvas        任务画布（派生物：pledges+skills → Mermaid，node_id=账本行号）
//   GET  /doctor        记忆树体检（只读建议，不改账本）
//   GET  /recall-trace  自动召回注入足迹（纯内存，零写账本——自动化必须可解释）
//   GET  /panel-config  面板旋钮（autoOpenPanel）

import { readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ledgerPaths, readLedger, writeLedger, readMeta, writeMeta, withLedgerLock, storageAdvice } from './store.js';
import { planStamp, stampRows } from './clock.js';
import { decideCandidate, applyAcceptedCandidate, pendingCandidates } from './candidates.js';
import { factsAt, factTimeline } from './facts.js';
import { cognitionFlatRows } from './cognition.js';
import { overduePledges, isSettledBySubs, unsettledOpenPledges } from './pledges.js';
import { filterRevoked, isRevoked, revocationSummary } from './revoke.js';
import { openIndex, upsertChunks, searchChunks, hybridSearch, chunkFullTexts, renderHits, indexedAnchors, sourceCorpus, vectorModel } from './recall.js';
import { redactSecrets } from './redact.js';
import { buildGraph } from './entities.js';
import { validateSuite, gradeCase, scoreSuite } from './eval.js';
import { renderTaskCanvas, canvasLines } from './canvas.js';
import { memoryDoctor } from './doctor.js';

/** REST 前缀——与 lib/client.js 的 API_BASE 必须一致。 */
export const PREFIX = '/api/taichu';
/** fence 头名：值不重要，存在即可（客户端恒带，缺失即 403）。 */
export const FENCE_HEADER = 'x-taichu-fence';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** 连接来源是否回环（127.0.0.0/8 / ::1 / ::ffff:127.x）。面板只服务本机。 */
function isLoopbackAddr(addr) {
    if (typeof addr !== 'string' || addr === '') return false;
    if (addr === '::1') return true;
    if (addr.startsWith('::ffff:127.')) return true; // IPv4-mapped loopback
    return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(addr);
}

// ── http 基元 ────────────────────────────────────────────────────────────────

export function writeJson(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(body);
}

export function fail(res, status, code, message) {
    writeJson(res, status, { ok: false, error: { code, message } });
}

export function parseQuery(url) {
    try { return new URL(url, 'http://localhost').searchParams; } catch { return new URLSearchParams(); }
}

function intParam(q, name, fallback = null) {
    const raw = q.get(name);
    if (raw === null || raw === '') return fallback;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 0 ? n : fallback;
}

// ── 安全闸（共享逻辑，可单测）────────────────────────────────────────────────

/**
 * 请求准入三连：Host 白名单 → Origin 白名单 → fence header。
 * @returns {number|undefined} undefined=放行；数字=要回的 HTTP 状态码
 */
export function admissionCheck(req, { allowedHosts }) {
    const hostname = String(req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '');
    if (!allowedHosts.has(hostname)) return 403;
    const origin = req.headers.origin;
    if (origin !== undefined) {
        try {
            if (!allowedHosts.has(new URL(String(origin)).hostname)) return 403;
        } catch { return 403; }
    }
    // 第四道闸（v0.26.0）：连接 IP 非回环即拒。面板只服务本机——Host/Origin 可被
    // 自定义客户端伪造，socket.remoteAddress 才是连接层事实。无 socket 的 mock/单元
    // 测试环境不拦（前三道闸已就位）。
    const remote = req.socket?.remoteAddress;
    if (remote !== undefined && !isLoopbackAddr(remote)) return 403;
    if (req.headers[FENCE_HEADER] === undefined) return 403;
    return undefined;
}

// ── 数据组装 ─────────────────────────────────────────────────────────────────

/** 面板写端点的可映射错误（status 原样回给客户端，不吞成 500）。 */
export class PanelError extends Error {
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

const MAX_BODY_BYTES = 64 * 1024;

/** 读 JSON 请求体（上限 64KB）：面板只提交 id/action 这类小对象，超限即拒。
 *  超限时不 destroy 连接——继续把流读干但不再缓冲（丢弃），读完再回 413，
 *  否则客户端拿到的是 "other side closed" 而不是能读的 JSON 错误。 */
export function readJsonBody(req, { maxBytes = MAX_BODY_BYTES } = {}) {
    return new Promise((resolve, reject) => {
        let size = 0;
        let overflow = false;
        const chunks = [];
        req.on('data', (chunk) => {
            if (overflow) return; // 超限后只排空、不缓冲
            size += chunk.length;
            if (size > maxBytes) {
                overflow = true;
                chunks.length = 0;
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (overflow) {
                reject(new PanelError(413, 'BODY_TOO_LARGE', `请求体超过 ${maxBytes} 字节`));
                return;
            }
            const raw = Buffer.concat(chunks).toString('utf8').trim();
            if (raw === '') { resolve({}); return; }
            try {
                const value = JSON.parse(raw);
                if (value === null || typeof value !== 'object' || Array.isArray(value)) {
                    reject(new PanelError(400, 'BAD_BODY', '请求体必须是 JSON 对象'));
                    return;
                }
                resolve(value);
            } catch {
                reject(new PanelError(400, 'BAD_BODY', '请求体不是合法 JSON'));
            }
        });
        req.on('error', reject);
    });
}

function readWorld(root) {
    const paths = ledgerPaths(root);
    // 畸形行计数（P2 显形）：readLedger 过滤 null/非对象行，invalidCount 必须上总览——
    // 「静默丢账」要看得见。readAll 统一读并收集。
    const invalidRows = {};
    const readAll = (key, file) => {
        const r = readLedger(file);
        invalidRows[key] = r.invalidCount;
        return r.rows;
    };
    const revocations = readAll('revocations', paths.revocations);
    // 视图用「撤销后」的账（逻辑撤销的行仍在盘上，只是不再参与任何视图）；
    // /ledger 审计视图用 raw 并标注 _revoked——「被撤销过」本身要看得见。
    const rawFacts = readAll('facts', paths.facts);
    const rawCognition = readAll('cognition', paths.cognition);
    const rawPledges = readAll('pledges', paths.pledges);
    const facts = filterRevoked(rawFacts, revocations, 'facts');
    const cognition = filterRevoked(rawCognition, revocations, 'cognition');
    const pledges = filterRevoked(rawPledges, revocations, 'pledges');
    const rawDerivations = readAll('derivations', paths.derivations);
    const rawSkills = readAll('skills', paths.skills);
    const derivations = filterRevoked(rawDerivations, revocations, 'derivations');
    const skills = filterRevoked(rawSkills, revocations, 'skills');
    const aliases = readAll('aliases', paths.aliases);
    const feedback = readAll('feedback', paths.feedback);
    const candidates = readAll('candidates', paths.candidates);
    const abstractions = readAll('abstractions', paths.abstractions);
    // 常设问题页：与 dsh-entry 的 loadStandingPages 同口径（撤销过滤），供 /doctor 用。
    const standingPages = filterRevoked(readAll('standingPages', paths.standingPages), revocations, 'pages');
    const turns = [
        ...facts.map((r) => r.turn), ...cognition.map((r) => r.turn), ...pledges.map((r) => r.createdTurn),
    ].filter((t) => Number.isInteger(t));
    const maxTurn = turns.length ? Math.max(...turns) : null;
    const meta = readMetaInfo(paths.meta);
    return {
        paths, facts, cognition, pledges, derivations, skills, revocations, aliases, feedback, candidates, abstractions, standingPages,
        rawFacts, rawCognition, rawPledges, rawDerivations, rawSkills,
        invalidRows,
        maxTurn, currentTurn: meta.lastTurn ?? maxTurn, clock: meta.clock, tokenUsage: meta.tokenUsage,
    };
}

function readMetaInfo(metaFile) {
    try {
        if (!existsSync(metaFile)) return { lastTurn: null, clock: null, tokenUsage: null };
        const meta = JSON.parse(readFileSync(metaFile, 'utf8'));
        return {
            lastTurn: Number.isInteger(meta?.lastTurn) ? meta.lastTurn : null,
            clock: Number.isInteger(meta?.clock) ? meta.clock : null,
            tokenUsage: normalizeTokenUsage(meta?.tokenUsage),
        };
    } catch { return { lastTurn: null, clock: null, tokenUsage: null }; }
}

/** meta.tokenUsage 形状归一：{llm?, embedding?, updatedAt?}，非法/缺失 → null。 */
function normalizeTokenUsage(u) {
    if (u === null || typeof u !== 'object' || Array.isArray(u)) return null;
    const bucket = (b) => (b !== null && typeof b === 'object' && !Array.isArray(b) && Number.isFinite(b.totalTokens))
        ? { promptTokens: Number.isFinite(b.promptTokens) ? b.promptTokens : 0, completionTokens: Number.isFinite(b.completionTokens) ? b.completionTokens : 0, totalTokens: b.totalTokens }
        : null;
    const llm = bucket(u.llm);
    const embedding = bucket(u.embedding);
    if (llm === null && embedding === null) return null;
    return { ...(llm !== null ? { llm } : {}), ...(embedding !== null ? { embedding } : {}), updatedAt: typeof u.updatedAt === 'string' ? u.updatedAt : null };
}

function fileStat(file) {
    try {
        if (!existsSync(file)) return null;
        return { bytes: statSync(file).size };
    } catch { return null; }
}

function buildOverview(world, indexInfo, config) {
    const { facts, cognition, pledges, derivations, skills, revocations, aliases, feedback, candidates, abstractions, paths, currentTurn, clock, invalidRows, tokenUsage } = world;
    // 读侧统一口径（与 overduePledges / pledgesDigest 同源）：子任务全兑现的父
    // 在计算层已还清，不该在总览的「未决」计数里冒充欠账。
    const open = unsettledOpenPledges(pledges);
    const overdue = currentTurn !== null ? overduePledges(pledges, currentTurn) : [];
    const pending = candidates.filter((c) => c && c.status === 'pending');
    return {
        version: config.version ?? null,
        root: paths.root,
        currentTurn,
        clock,
        ledgers: {
            facts: { rows: facts.length, file: fileStat(paths.facts) },
            cognition: { rows: cognition.length, file: fileStat(paths.cognition) },
            pledges: {
                rows: pledges.length,
                open: open.length,
                overdue: overdue.length,
                file: fileStat(paths.pledges),
            },
            derivations: { rows: derivations.length, file: fileStat(paths.derivations) },
            skills: { rows: skills.length, file: fileStat(paths.skills) },
            revocations: { ...revocationSummary(revocations), file: fileStat(paths.revocations) },
            aliases: { rows: aliases.length, file: fileStat(paths.aliases) },
            feedback: { rows: feedback.length, file: fileStat(paths.feedback) },
            candidates: {
                rows: candidates.length,
                pending: pending.length,
                file: fileStat(paths.candidates),
            },
            abstractions: { rows: abstractions.length, file: fileStat(paths.abstractions) },
        },
        index: indexInfo,
        // 畸形行显形（P2）：每本账被过滤的 null/非对象行数 + 合计——静默丢账要看得见
        invalidRows: { ...invalidRows, total: Object.values(invalidRows).reduce((a, b) => a + b, 0) },
        // Token 用量账（P2）：meta.tokenUsage 累积值（llm/embedding 分桶），无 → null
        tokenUsage,
        // 规模化体检（v0.14.0）：行数上万时提示切换 SQLite 引擎（只给建议，迁移仍由人显式跑）
        storage: storageAdvice(paths.root),
    };
}

// ── 评测（随包题集，红线①口径）───────────────────────────────────────────────

async function runBundledEval(world, config) {
    const here = new URL('.', import.meta.url).pathname;
    const pkgRoot = join(here, '..');
    const corpusPath = join(pkgRoot, 'test/fixtures/eval/corpus.json');
    const suitePath = join(pkgRoot, 'test/fixtures/eval/suite.json');
    if (!existsSync(corpusPath) || !existsSync(suitePath)) {
        return { available: false, reason: '随包题集缺失（npm 包未含 test/fixtures/eval）' };
    }
    const corpus = JSON.parse(readFileSync(corpusPath, 'utf8'));
    const suite = JSON.parse(readFileSync(suitePath, 'utf8'));
    const suiteErr = validateSuite(suite, corpus.docs);
    if (suiteErr && !suiteErr.ok) {
        return { available: false, reason: `题集不合法：${(suiteErr.errors ?? []).join('；')}` };
    }

    const opened = await openIndex(':memory:');
    if (!opened.ok) return { available: false, reason: `索引不可用：${opened.reason}` };
    try {
        upsertChunks(opened.db, corpus.docs);
        const graded = [];
        for (const item of suite.cases) {
            const hits = searchChunks(opened.db, item.q, { limit: 8, upTo: item.upto ?? null });
            const full = chunkFullTexts(opened.db, hits); // 红线①：判分用块全文，不用 snippet
            const grade = gradeCase({ quotes: item.expectQuotes, expectAnchor: item.expectAnchor, recalled: full });
            graded.push({ item, grade });
        }
        const scored = scoreSuite(graded);
        return {
            available: true,
            mode: 'lexical',
            total: scored.total,
            passed: scored.passed,
            passRate: scored.passRate,
            byCategory: scored.byCategory,
            cases: graded.map(({ item, grade }) => ({
                id: item.id, q: item.q, pass: grade.pass,
                expectAnchor: item.expectAnchor ?? null,
                quoteHits: grade.quoteHits ?? 0, quoteTotal: grade.quoteTotal ?? 0,
                reason: grade.reason ?? null,
            })),
        };
    } finally { opened.db?.close?.(); }
}

// ── 面板写面：确认候选（与 CLI 同一条通道）──────────────────────────────────

/**
 * 采纳/拒绝一条抽取候选。落账路径与 `scripts/candidates.mjs` 完全一致：
 * 文件锁 → 时钟打点 → 证据闸（逐字引文）→ facts/aliases 追加 → 候选状态回写。
 * @returns {Promise<{id:string, action:string, decided:object, applied?:object}>}
 */
export async function decideCandidateFromPanel({ root, getIndex, id, action, turn }) {
    const now = new Date().toISOString();
    return withLedgerLock(root, async () => {
        const paths = ledgerPaths(root);
        const meta = readMeta(paths.meta);
        const stampTurn = Number.isInteger(turn) && turn >= 0 ? turn : (meta.lastTurn ?? 0) + 1;
        let plan;
        try {
            plan = planStamp(meta, { turn: stampTurn });
        } catch (error) {
            throw new PanelError(400, 'BAD_TURN', String(error?.message ?? error));
        }
        const candidates = readLedger(paths.candidates).rows;
        let decided;
        try {
            decided = decideCandidate(candidates, id, {
                status: action === 'accept' ? 'accepted' : 'rejected',
                turn: stampTurn,
                now,
                by: 'panel',
            });
        } catch (error) {
            throw new PanelError(400, 'CANDIDATE_NOT_FOUND', String(error?.message ?? error));
        }

        const commitMeta = () => writeMeta(paths.meta, { ...plan.nextMeta, updatedAt: now });

        if (action === 'reject') {
            writeLedger(paths.candidates, decided.rows);
            commitMeta();
            return { id, action, decided: decided.row };
        }

        const facts = readLedger(paths.facts).rows;
        const aliases = readLedger(paths.aliases).rows;
        const quoteCorpusOf = async (source) => {
            const { ok, db } = await getIndex();
            if (!ok) return null;
            const corpus = sourceCorpus(db, source);
            return corpus === '' ? null : corpus; // 来源不在索引 = 无法核验，交给下游 fail-closed
        };
        let applied;
        try {
            applied = await applyAcceptedCandidate(decided.row, { facts, aliases, turn: stampTurn, now, quoteCorpusOf });
        } catch (error) {
            throw new PanelError(409, 'EVIDENCE_GATE', String(error?.message ?? error));
        }
        const isFact = applied.applied.kind === 'fact';
        const stamped = stampRows([applied.applied.row], plan.stamp, isFact ? 'F' : 'A');
        if (isFact) writeLedger(paths.facts, [...facts, stamped[0]]);
        else writeLedger(paths.aliases, [...aliases, stamped[0]]);
        writeLedger(paths.candidates, decided.rows);
        commitMeta();
        return { id, action, decided: decided.row, applied: { kind: applied.applied.kind, row: stamped[0] } };
    });
}

// ── 路由表 ───────────────────────────────────────────────────────────────────

/**
 * @param deps { root, config, version, getEmbedder: () => (texts) => Promise<vectors>|null, getIndex }
 *   getIndex: 惰性共享索引（dsh-entry 闭包注入），返回 openIndex 的结果
 */
export function createApiHandler(deps) {
    const { root, config, version, getEmbedder, getIndex, getRecallTrace } = deps;
    const allowedHosts = new Set(LOOPBACK_HOSTS);

    return async function handler(req, res) {
        const denied = admissionCheck(req, { allowedHosts });
        if (denied !== undefined) {
            fail(res, denied, denied === 403 ? 'FORBIDDEN' : 'FORBIDDEN', '请求未通过面板准入（Host 白名单 / Origin / fence header）');
            return;
        }
        const q = parseQuery(req.url);
        const seg = (q.get('action') ?? '').replace(/^\//, '');
        const method = String(req.method ?? 'GET').toUpperCase();
        const world = readWorld(root);

        try {
            // 唯一写面：采纳/拒绝抽取候选。其余方法一律 405（不给未知写面留口子）。
            if (seg === 'candidates' && method === 'POST') {
                const body = await readJsonBody(req);
                const id = typeof body.id === 'string' ? body.id.trim() : '';
                const action = typeof body.action === 'string' ? body.action.trim() : '';
                if (id === '') { fail(res, 400, 'BAD_ID', '缺少候选 id'); return; }
                if (action !== 'accept' && action !== 'reject') { fail(res, 400, 'BAD_ACTION', "action 只能是 'accept' 或 'reject'"); return; }
                const turn = body.turn === undefined || body.turn === null || body.turn === '' ? undefined : Number(body.turn);
                const value = await decideCandidateFromPanel({ root, getIndex, id, action, turn });
                writeJson(res, 200, { ok: true, value });
                return;
            }
            if (method !== 'GET') { fail(res, 405, 'METHOD_NOT_ALLOWED', `只有 POST /candidates 可写；「${seg || '(空)'}」只接受 GET`); return; }

            switch (seg) {
                case 'overview': {
                    const indexInfo = await describeIndex(getIndex, config);
                    writeJson(res, 200, { ok: true, value: buildOverview(world, indexInfo, { version }) });
                    return;
                }
                case 'ledger': {
                    const from = intParam(q, 'from');
                    const to = intParam(q, 'to');
                    const kw = (q.get('q') ?? '').trim().toLowerCase();
                    const inRange = (t) => (from !== null && t < from) || (to !== null && t > to) ? false : true;
                    const match = (row) => {
                        if (!inRange(row.turn ?? row.createdTurn ?? 0)) return false;
                        if (kw === '') return true;
                        return JSON.stringify(row).toLowerCase().includes(kw);
                    };
                    // 审计视图保留被撤销行并标注 _revoked（撤销是事件，不是销毁证据）。
                    const mark = (target) => (row) => (isRevoked(row, world.revocations, target) ? { ...row, _revoked: true } : row);
                    // 读侧兜底脱敏（与 /recall 同纪律）：面板是给**人**看的，账本行混进密钥还
                    // 原样回显等于把秘密钉在默认首屏上。只脱字符串字段（一层嵌套，evidence.quote
                    // 这类），行结构不动、盘上原文不变（写侧才是权威）；检索在脱敏前做。
                    const maskRow = (row) => {
                        if (row === null || typeof row !== 'object') return row;
                        const out = { ...row };
                        for (const k of Object.keys(out)) {
                            const v = out[k];
                            if (typeof v === 'string') out[k] = redactSecrets(v);
                            else if (v !== null && typeof v === 'object') {
                                const sub = Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? redactSecrets(x) : x)) : { ...v };
                                if (!Array.isArray(sub)) {
                                    for (const k2 of Object.keys(sub)) {
                                        if (typeof sub[k2] === 'string') sub[k2] = redactSecrets(sub[k2]);
                                    }
                                }
                                out[k] = sub;
                            }
                        }
                        return out;
                    };
                    writeJson(res, 200, { ok: true, value: {
                        facts: factTimeline(world.rawFacts).map(({ f }) => f).filter(match).map(mark('facts')).map(maskRow),
                        cognition: world.rawCognition.filter(match).map(mark('cognition')).map(maskRow),
                        pledges: world.rawPledges.filter(match).map(mark('pledges')).map(maskRow),
                        derivations: world.rawDerivations.filter(match).map(mark('derivations')).map(maskRow),
                        skills: world.rawSkills.filter(match).map(mark('skills')).map(maskRow),
                    } });
                    return;
                }
                case 'factsat': {
                    const turn = intParam(q, 'turn');
                    if (turn === null) { fail(res, 400, 'BAD_TURN', '缺少或非法 turn 参数'); return; }
                    const atFacts = factsAt(world.facts, turn);
                    const atCognition = cognitionFlatRows(world.cognition.filter((r) => r.turn <= turn), { atTurn: turn });
                    // 字段名必须是 settledTurn（makePledge/settlePledge 写的就是这个）——
                    // 用 settleTurn（无 d）永远读到 undefined，已兑现承诺会一直冒充「当时未决」。
                    const openP = world.pledges.filter((p) =>
                        p.createdTurn <= turn
                        && (p.status === 'open' || (p.settledTurn ?? Infinity) > turn));
                    writeJson(res, 200, { ok: true, value: { turn, facts: atFacts, cognition: atCognition, pledges: openP } });
                    return;
                }
                case 'pledges': {
                    const { currentTurn } = world;
                    const overdueIds = new Set(currentTurn !== null ? overduePledges(world.pledges, currentTurn).map((p) => p.id) : []);
                    // settledBySubs：子任务全兑现 → 计算层已还清，「未决」里标出来但不算欠账
                    const shape = (p) => ({
                        ...p,
                        overdue: overdueIds.has(p.id),
                        settledBySubs: p.status === 'open' ? isSettledBySubs(world.pledges, p) : false,
                    });
                    writeJson(res, 200, { ok: true, value: {
                        currentTurn,
                        open: world.pledges.filter((p) => p.status === 'open').map(shape),
                        fulfilled: world.pledges.filter((p) => p.status === 'fulfilled').map(shape),
                        broken: world.pledges.filter((p) => p.status === 'broken').map(shape),
                    } });
                    return;
                }
                case 'capabilities': {
                    // 能力健康报告（v0.20.0 fail-loud）：index/lexical/hybrid 逐项
                    // ok + reason + fix。恒 200——健康报告本身不该 4xx，缺能力体现在
                    // caps 里；调用方要 fail-fast 走 /recall?expect=hybrid。
                    const indexInfo = await describeIndex(getIndex, config);
                    const health = capabilityHealth({
                        indexInfo,
                        embeddingModel: config.embeddingModel ?? '',
                        embeddingEnabled: config.embeddingEnabled === true,
                    });
                    writeJson(res, 200, { ok: true, value: { ...health, indexInfo } });
                    return;
                }
                case 'recall': {
                    const query = (q.get('q') ?? '').trim();
                    if (query === '') { fail(res, 400, 'BAD_QUERY', '缺少 q 参数'); return; }
                    const limit = intParam(q, 'limit', 8) ?? 8;
                    const upto = intParam(q, 'upto');
                    const expect = (q.get('expect') ?? '').trim(); // v0.20.0：'hybrid'/'lexical'，缺省 = 旧静默降级
                    const { ok, db, reason } = await getIndex();
                    if (!ok) {
                        if (expect === 'hybrid') { fail(res, 422, 'CAPABILITY_UNAVAILABLE', `要 hybrid 但索引不可用（${reason}）——fail-loud，不静默退词法`); return; }
                        writeJson(res, 200, { ok: true, value: { degraded: true, reason, mode: 'unavailable', hits: [], rendered: [] } });
                        return;
                    }
                    const embedder = getEmbedder();
                    let hits, mode = 'lexical', degraded = false, degradedReason = null;
                    if (embedder) {
                        try {
                            const emb = await embedder([query]);
                            if (!emb.ok || !emb.vectors) throw new Error(emb.reason ?? '查询向量不可用');
                            hits = hybridSearch(db, query, emb.vectors[0], { limit, upTo: upto, minHitRatio: config.minHitRatio ?? 0.25 });
                            mode = 'hybrid';
                        } catch (error) {
                            if (expect === 'hybrid') {
                                const msg = String(error?.message ?? error);
                                fail(res, 422, 'CAPABILITY_UNAVAILABLE', `要 hybrid 但向量侧失败（${msg}）——fail-loud，不静默退词法`);
                                return;
                            }
                            degraded = true; degradedReason = String(error?.message ?? error);
                            hits = searchChunks(db, query, { limit, upTo: upto, minHitRatio: config.minHitRatio ?? 0.25 });
                        }
                    } else {
                        if (expect === 'hybrid') {
                            fail(res, 422, 'CAPABILITY_UNAVAILABLE', '要 hybrid 但 embedding 未配置（getEmbedder()=null）——fail-loud：先配 embedding provider 或改传 expect=lexical / 不传 expect');
                            return;
                        }
                        hits = searchChunks(db, query, { limit, upTo: upto, minHitRatio: config.minHitRatio ?? 0.25 });
                    }
                    // 面板与 agent 同一信任域：召回渲染件脱敏，库内凭据不回显进界面。
                    writeJson(res, 200, { ok: true, value: { mode, degraded, reason: degradedReason, hits, rendered: renderHits(hits).map((s) => redactSecrets(s)) } });
                    return;
                }
                case 'eval': {
                    // 评测走词法口径（与随包基线同轴）；混合评测走 CLI --embedding-*
                    const result = await runBundledEval(world, config);
                    writeJson(res, 200, { ok: true, value: result });
                    return;
                }
                case 'entities': {
                    const asOf = intParam(q, 'turn');
                    const g = buildGraph({
                        facts: world.facts, cognition: world.cognition, pledges: world.pledges,
                        derivations: world.derivations, aliasRows: world.aliases,
                        turn: asOf,
                    });
                    writeJson(res, 200, { ok: true, value: g });
                    return;
                }
                case 'revocations': {
                    writeJson(res, 200, { ok: true, value: {
                        summary: revocationSummary(world.revocations),
                        rows: [...world.revocations].sort((a, b) => (a.turn - b.turn)),
                    } });
                    return;
                }
                case 'candidates': {
                    const decidedRows = world.candidates.filter((c) => c && c.status !== 'pending');
                    writeJson(res, 200, { ok: true, value: {
                        pending: pendingCandidates(world.candidates, { limit: 50 }),
                        decided: decidedRows.slice(-50).reverse(),
                        summary: {
                            pending: world.candidates.filter((c) => c?.status === 'pending').length,
                            accepted: world.candidates.filter((c) => c?.status === 'accepted').length,
                            rejected: world.candidates.filter((c) => c?.status === 'rejected').length,
                        },
                    } });
                    return;
                }
                case 'canvas': {
                    // 任务画布是派生物（pledges+skills 纯代码渲染），零模型零写入。
                    // root 给 = 单任务 DAG；不给 = 全量未决承诺视图。
                    const root = (q.get('root') ?? '').trim() || null;
                    const budget = intParam(q, 'budget', 1200) ?? 1200;
                    let rendered;
                    try {
                        rendered = renderTaskCanvas({
                            rootId: root,
                            pledges: world.pledges,
                            skills: world.skills,
                            facts: world.facts,
                            currentTurn: world.currentTurn,
                            budgetChars: Math.max(200, Math.min(budget, 8000)),
                        });
                    } catch (error) {
                        fail(res, 400, 'BAD_ROOT', String(error?.message ?? error));
                        return;
                    }
                    writeJson(res, 200, { ok: true, value: {
                        ...rendered,
                        lines: canvasLines(rendered),
                        note: '画布是第 N 轮任务视图（派生物），不是事实本身；node_id 即账本行号，核对原文走 taichu_recall / taichu_facts',
                    } });
                    return;
                }
                case 'doctor': {
                    // 记忆树体检：只读、只出建议；账本传撤销过滤后的视图，与简报同口径。
                    const report = memoryDoctor({
                        facts: world.facts,
                        standingPages: world.standingPages,
                        candidates: world.candidates,
                        abstractions: world.abstractions,
                        currentTurn: world.currentTurn,
                    });
                    // 能力健康并入体检（P2 接线）：/capabilities 的报告本就是体检素材，
                    // 面板体检页一处看全（记忆树病灶 + 检索能力降级），不必两处翻。
                    const indexInfo = await describeIndex(getIndex, config);
                    const capHealth = capabilityHealth({
                        indexInfo,
                        embeddingModel: config.embeddingModel ?? '',
                        embeddingEnabled: config.embeddingEnabled === true,
                    });
                    writeJson(res, 200, { ok: true, value: { ...report, ...capHealth, root: world.paths.root, currentTurn: world.currentTurn } });
                    return;
                }
                case 'recall-trace': {
                    // 注入足迹：从 node 侧自动召回状态读内存缓冲。纯读、零写账本。
                    // 未提供（MCP 独立模式/测试）时如实返回空，不伪造。
                    const trace = typeof getRecallTrace === 'function' ? getRecallTrace() : [];
                    writeJson(res, 200, { ok: true, value: {
                        available: typeof getRecallTrace === 'function',
                        entries: Array.isArray(trace) ? trace : [],
                    } });
                    return;
                }
                case 'panel-config': {
                    writeJson(res, 200, { ok: true, value: { autoOpenPanel: config.autoOpenPanel !== false, version } });
                    return;
                }
                default:
                    fail(res, 404, 'NOT_FOUND', `未知资源「${seg || '(空)'}」——可用：overview/ledger/factsat/pledges/revocations/candidates/recall/eval/canvas/doctor/recall-trace/panel-config/capabilities`);
            }
        } catch (error) {
            if (error instanceof PanelError) {
                fail(res, error.status, error.code, error.message);
                return;
            }
            fail(res, 500, 'INTERNAL', String(error?.message ?? error));
        }
    };
}

async function describeIndex(getIndex, config) {
    const { ok, db, reason } = await getIndex();
    if (!ok) return { available: false, reason, chunks: 0, vectors: 0, storedModel: null, mode: 'unavailable' };
    try {
        const chunks = db.prepare('SELECT COUNT(*) AS n FROM chunks').get().n;
        let vectors = 0;
        try { vectors = db.prepare('SELECT COUNT(*) AS n FROM vectors').get().n; } catch { /* 0.3.0 老索引无向量表 */ }
        let storedModel = null;
        try { storedModel = vectorModel(db); } catch { /* 0.3.0 老索引无 vecmeta 表 = 来源不明，null */ }
        return {
            available: true, chunks, vectors, storedModel,
            mode: config.embeddingEnabled === true ? 'hybrid' : 'lexical',
        };
    } catch (error) {
        return { available: false, reason: String(error?.message ?? error), chunks: 0, vectors: 0, storedModel: null, mode: 'unavailable' };
    }
}

// ── 能力健康报告（v0.20.0，借鉴 EverOS / MemOS 的 fail-loud）──────────────
//
// 静默降级是坑：embedding 没配好时混合检索悄悄退成词法，调用方拿到「看着正常」
// 的结果却根本不知道向量侧缺席。fail-loud 原则：每个能力独立判「配齐没有 / 为什么
// 没有 / 怎么修」，报告一次给全。
//
// 纯函数（零 I/O，可单测）：吃 indexInfo（describeIndex 输出）+ 配置位，产出各能力
// 的 ok / reason / fix。端点 /capabilities 恒 200（健康报告本身不该 4xx）；
// /recall 的 `expect` 参数才走 422 fail-loud（显式要了没给到的能力）。

/**
 * @param p { indexInfo: describeIndex 输出, embeddingModel?: string, embeddingEnabled?: boolean }
 * @returns { caps: [{ name, ok, reason, fix? }], degraded: string[], healthy: string[] }
 *   caps 顺序固定 index→lexical→hybrid；degraded/healthy 是名字清单，便于调用方断言。
 */
export function capabilityHealth({ indexInfo, embeddingModel = '', embeddingEnabled = false } = {}) {
    const idx = indexInfo ?? {};
    const indexOk = idx.available === true;
    const chunks = idx.chunks ?? 0;
    const vectors = idx.vectors ?? 0;
    const storedModel = idx.storedModel; // null = 老索引无 vecmeta（来源不明）
    const caps = [];

    // ① 索引（词法 + 向量的共同底座）
    caps.push(indexOk
        ? { name: 'index', ok: true, reason: null }
        : { name: 'index', ok: false, reason: `索引不可用：${idx.reason ?? '未初始化'}`, fix: '先跑 taichu_index 建索引' });

    // ② 词法（底座在即可用；空库 = 可用但无料，不算不健康）
    caps.push(indexOk
        ? { name: 'lexical', ok: true, reason: chunks === 0 ? '索引为空（0 chunks），词法检索无料可召回' : null }
        : { name: 'lexical', ok: false, reason: '索引不可用', fix: '先跑 taichu_index 建索引' });

    // ③ 混合（embedding 开 + 底座在 + 向量表有内容 + 模型对得上）
    let hOk = false; let hReason = null; let hFix = null;
    if (!embeddingEnabled) {
        hReason = 'embedding 未开启（config.embeddingEnabled ≠ true）';
        hFix = '配置 embedding provider 且 embeddingEnabled=true，再跑 taichu_index 建向量';
    } else if (!indexOk) {
        hReason = '索引不可用';
        hFix = '先跑 taichu_index 建索引';
    } else if (vectors === 0) {
        hReason = '向量表为空（vectors=0）——开了 embedding 但还没建向量';
        hFix = '跑 taichu_index / syncVectors 建向量表';
    } else if (embeddingModel !== '' && storedModel !== null && storedModel !== embeddingModel) {
        hReason = `查询模型「${embeddingModel}」与库内绑定「${storedModel}」不符——换过 embedding 模型，余弦无意义`;
        hFix = '重跑 taichu_index 用新模型重建向量（模型切换整体作废重嵌）';
    } else if (embeddingModel !== '' && storedModel === null) {
        hReason = '库内无模型指纹（老索引 vecmeta 缺失），来源不明——不敢混排';
        hFix = '重跑 taichu_index 重建向量并写入模型指纹';
    } else {
        hOk = true; // 配齐（embeddingModel 空 = 未声明模型约束，向量在即用）
    }
    caps.push({ name: 'hybrid', ok: hOk, reason: hReason, fix: hFix });

    const degraded = caps.filter((c) => !c.ok).map((c) => c.name);
    const healthy = caps.filter((c) => c.ok).map((c) => c.name);
    return { caps, degraded, healthy };
}

/** 索引锚点清单（账本视图「来源」过滤用）。 */
export async function indexSources(getIndex) {
    const { ok, db } = await getIndex();
    if (!ok) return [];
    return indexedAnchors(db);
}
