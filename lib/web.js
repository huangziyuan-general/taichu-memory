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
//   GET  /panel-config  面板旋钮（autoOpenPanel）

import { readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ledgerPaths, readLedger, writeLedger, readMeta, writeMeta, withLedgerLock } from './store.js';
import { planStamp, stampRows } from './clock.js';
import { decideCandidate, applyAcceptedCandidate, pendingCandidates } from './candidates.js';
import { factsAt, factTimeline } from './facts.js';
import { cognitionFlatRows } from './cognition.js';
import { overduePledges } from './pledges.js';
import { filterRevoked, isRevoked, revocationSummary } from './revoke.js';
import { openIndex, upsertChunks, searchChunks, hybridSearch, chunkFullTexts, renderHits, indexedAnchors, sourceCorpus } from './recall.js';
import { redactSecrets } from './redact.js';
import { buildGraph } from './entities.js';
import { validateSuite, gradeCase, scoreSuite } from './eval.js';

/** REST 前缀——与 lib/client.js 的 API_BASE 必须一致。 */
export const PREFIX = '/api/taichu';
/** fence 头名：值不重要，存在即可（客户端恒带，缺失即 403）。 */
export const FENCE_HEADER = 'x-taichu-fence';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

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
    const revocations = readLedger(paths.revocations).rows;
    // 视图用「撤销后」的账（逻辑撤销的行仍在盘上，只是不再参与任何视图）；
    // /ledger 审计视图用 raw 并标注 _revoked——「被撤销过」本身要看得见。
    const rawFacts = readLedger(paths.facts).rows;
    const rawCognition = readLedger(paths.cognition).rows;
    const rawPledges = readLedger(paths.pledges).rows;
    const facts = filterRevoked(rawFacts, revocations, 'facts');
    const cognition = filterRevoked(rawCognition, revocations, 'cognition');
    const pledges = filterRevoked(rawPledges, revocations, 'pledges');
    const derivations = filterRevoked(readLedger(paths.derivations).rows, revocations, 'derivations');
    const skills = filterRevoked(readLedger(paths.skills).rows, revocations, 'skills');
    const aliases = readLedger(paths.aliases).rows;
    const feedback = readLedger(paths.feedback).rows;
    const candidates = readLedger(paths.candidates).rows;
    const turns = [
        ...facts.map((r) => r.turn), ...cognition.map((r) => r.turn), ...pledges.map((r) => r.createdTurn),
    ].filter((t) => Number.isInteger(t));
    const maxTurn = turns.length ? Math.max(...turns) : null;
    const meta = readMetaInfo(paths.meta);
    return {
        paths, facts, cognition, pledges, derivations, skills, revocations, aliases, feedback, candidates,
        rawFacts, rawCognition, rawPledges,
        maxTurn, currentTurn: meta.lastTurn ?? maxTurn, clock: meta.clock,
    };
}

function readMetaInfo(metaFile) {
    try {
        if (!existsSync(metaFile)) return { lastTurn: null, clock: null };
        const meta = JSON.parse(readFileSync(metaFile, 'utf8'));
        return {
            lastTurn: Number.isInteger(meta?.lastTurn) ? meta.lastTurn : null,
            clock: Number.isInteger(meta?.clock) ? meta.clock : null,
        };
    } catch { return { lastTurn: null, clock: null }; }
}

function fileStat(file) {
    try {
        if (!existsSync(file)) return null;
        return { bytes: statSync(file).size };
    } catch { return null; }
}

function buildOverview(world, indexInfo, config) {
    const { facts, cognition, pledges, derivations, skills, revocations, aliases, feedback, candidates, paths, currentTurn, clock } = world;
    const open = pledges.filter((p) => p.status === 'open');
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
        },
        index: indexInfo,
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
    const { root, config, version, getEmbedder, getIndex } = deps;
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
                    writeJson(res, 200, { ok: true, value: {
                        facts: factTimeline(world.rawFacts).map(({ f }) => f).filter(match).map(mark('facts')),
                        cognition: world.rawCognition.filter(match).map(mark('cognition')),
                        pledges: world.rawPledges.filter(match).map(mark('pledges')),
                        derivations: world.derivations.filter(match),
                        skills: world.skills.filter(match),
                    } });
                    return;
                }
                case 'factsat': {
                    const turn = intParam(q, 'turn');
                    if (turn === null) { fail(res, 400, 'BAD_TURN', '缺少或非法 turn 参数'); return; }
                    const atFacts = factsAt(world.facts, turn);
                    const atCognition = cognitionFlatRows(world.cognition.filter((r) => r.turn <= turn), { atTurn: turn });
                    const openP = world.pledges.filter((p) =>
                        p.createdTurn <= turn
                        && (p.status === 'open' || (p.settleTurn ?? Infinity) > turn));
                    writeJson(res, 200, { ok: true, value: { turn, facts: atFacts, cognition: atCognition, pledges: openP } });
                    return;
                }
                case 'pledges': {
                    const { currentTurn } = world;
                    const overdueIds = new Set(currentTurn !== null ? overduePledges(world.pledges, currentTurn).map((p) => p.id) : []);
                    const shape = (p) => ({ ...p, overdue: overdueIds.has(p.id) });
                    writeJson(res, 200, { ok: true, value: {
                        currentTurn,
                        open: world.pledges.filter((p) => p.status === 'open').map(shape),
                        fulfilled: world.pledges.filter((p) => p.status === 'fulfilled').map(shape),
                        broken: world.pledges.filter((p) => p.status === 'broken').map(shape),
                    } });
                    return;
                }
                case 'recall': {
                    const query = (q.get('q') ?? '').trim();
                    if (query === '') { fail(res, 400, 'BAD_QUERY', '缺少 q 参数'); return; }
                    const limit = intParam(q, 'limit', 8) ?? 8;
                    const upto = intParam(q, 'upto');
                    const { ok, db, reason } = await getIndex();
                    if (!ok) { writeJson(res, 200, { ok: true, value: { degraded: true, reason, mode: 'unavailable', hits: [], rendered: [] } }); return; }
                    const embedder = getEmbedder();
                    let hits, mode = 'lexical', degraded = false, degradedReason = null;
                    if (embedder) {
                        try {
                            const emb = await embedder([query]);
                            if (!emb.ok || !emb.vectors) throw new Error(emb.reason ?? '查询向量不可用');
                            hits = hybridSearch(db, query, emb.vectors[0], { limit, upTo: upto, minHitRatio: config.minHitRatio ?? 0.25 });
                            mode = 'hybrid';
                        } catch (error) {
                            degraded = true; degradedReason = String(error?.message ?? error);
                            hits = searchChunks(db, query, { limit, upTo: upto, minHitRatio: config.minHitRatio ?? 0.25 });
                        }
                    } else {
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
                case 'panel-config': {
                    writeJson(res, 200, { ok: true, value: { autoOpenPanel: config.autoOpenPanel !== false, version } });
                    return;
                }
                default:
                    fail(res, 404, 'NOT_FOUND', `未知资源「${seg || '(空)'}」——可用：overview/ledger/factsat/pledges/revocations/candidates/recall/eval/panel-config`);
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
    if (!ok) return { available: false, reason, chunks: 0, vectors: 0, mode: 'unavailable' };
    try {
        const chunks = db.prepare('SELECT COUNT(*) AS n FROM chunks').get().n;
        let vectors = 0;
        try { vectors = db.prepare('SELECT COUNT(*) AS n FROM vectors').get().n; } catch { /* 0.3.0 老索引无向量表 */ }
        return {
            available: true, chunks, vectors,
            mode: config.embeddingEnabled === true ? 'hybrid' : 'lexical',
        };
    } catch (error) {
        return { available: false, reason: String(error?.message ?? error), chunks: 0, vectors: 0, mode: 'unavailable' };
    }
}

/** 索引锚点清单（账本视图「来源」过滤用）。 */
export async function indexSources(getIndex) {
    const { ok, db } = await getIndex();
    if (!ok) return [];
    return indexedAnchors(db);
}
