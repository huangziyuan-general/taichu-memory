// lib/web.js — 太初面板的节点半 REST API。
//
// 契约（与 dsh-novel-forge 的 server-api 同构，按太初的体量裁剪）：
//   - 挂载：宿主 `webServer.register({ kind: 'prefix', path: PREFIX, handler })`，
//     由 dsh-entry 用数组形式 `ctx.inject(['webServer'], …)` 的独立 fiber 交付——
//     webServer 缺席（MCP 独立模式/旧宿主）只让面板哑掉，账本四工具照常 mount。
//   - 安全（全端点只读，无写面）：① Host 白名单（回环四项，DNS rebinding 防线）
//     ② Origin 存在即必须本机 ③ fence header（挡普通跨域 fetch）。
//     没有宿主准入闸依赖（那是为写端点设的）——README 如实披露「路由只读」。
//   - 响应统一 `{ ok: true, value } | { ok: false, error: { code, message } }`。
//   - 账本逐请求重读：面板显示的永远是盘上真相，不做缓存一致性。
//
// 端点（全 GET）：
//   /overview      三本账+索引+存储的状态卡数据
//   /ledger        账本原始行（from/to turn 过滤 + 关键词过滤）
//   /factsat       第 N 轮时点重放（factsAt + cognitionFlatRows + 当时未决承诺）
//   /pledges       承诺看板（open/fulfilled/broken 分组，超期标注）
//   /recall        召回试验场（词法或混合，按配置如实上报 mode/degraded）
//   /eval          随包题集跑分（红线①口径：判分用块全文）
//   /panel-config  面板旋钮（autoOpenPanel）

import { readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ledgerPaths, readLedger } from './store.js';
import { factsAt, factTimeline } from './facts.js';
import { cognitionFlatRows } from './cognition.js';
import { overduePledges } from './pledges.js';
import { filterRevoked, isRevoked, revocationSummary } from './revoke.js';
import { openIndex, upsertChunks, searchChunks, hybridSearch, chunkFullTexts, renderHits, indexedAnchors } from './recall.js';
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
    const turns = [
        ...facts.map((r) => r.turn), ...cognition.map((r) => r.turn), ...pledges.map((r) => r.createdTurn),
    ].filter((t) => Number.isInteger(t));
    const maxTurn = turns.length ? Math.max(...turns) : null;
    const meta = readMetaInfo(paths.meta);
    return {
        paths, facts, cognition, pledges, derivations, skills, revocations, aliases, feedback,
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
    const { facts, cognition, pledges, derivations, skills, revocations, aliases, feedback, paths, currentTurn, clock } = world;
    const open = pledges.filter((p) => p.status === 'open');
    const overdue = currentTurn !== null ? overduePledges(pledges, currentTurn) : [];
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
        const world = readWorld(root);

        try {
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
                case 'panel-config': {
                    writeJson(res, 200, { ok: true, value: { autoOpenPanel: config.autoOpenPanel !== false, version } });
                    return;
                }
                default:
                    fail(res, 404, 'NOT_FOUND', `未知资源「${seg || '(空)'}」——可用：overview/ledger/factsat/pledges/revocations/recall/eval/panel-config`);
            }
        } catch (error) {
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
