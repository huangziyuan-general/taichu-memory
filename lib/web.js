// lib/web.js — 太初面板的节点半 REST API。
//
// 契约（与 dsh-novel-forge 的 server-api 同构，按太初的体量裁剪）：
//   - 挂载：宿主 `webServer.register({ kind: 'prefix', path: PREFIX, handler })`，
//     由 dsh-entry 用数组形式 `ctx.inject(['webServer'], …)` 的独立 fiber 交付——
//     webServer 缺席（MCP 独立模式/旧宿主）只让面板哑掉，账本四工具照常 mount。
//   - 安全：① Host 白名单（回环四项，DNS rebinding 防线）② Origin 存在即必须本机
//     ③ fence header（挡普通跨域 fetch）④ POST 端点再叠一层「方法白名单 + JSON 体上限」。
//     **账本写面只有一条**：`POST /candidates`（用户确认候选池里的抽取结果）；
//     另有一条**非账本**写面 `POST /panel-settings`，只写 <root>/settings.json 的
//     行为旋钮覆盖层——不碰任何账本文件，与账本写共用 withLedgerLock 防并发覆盖。
//     其余端点只读；账本写动作与 CLI 同一条路径（证据闸 + planStamp），不另开旁路。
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
//   GET  /recall-trace  自动召回注入足迹（内存足迹 + 落盘轮迹——自动化必须可解释）
//   GET  /panel-config  配置页快照（旋钮白名单 + 存储状态 + 备份命令/指纹，零写）
//   POST /panel-settings 改行为旋钮：{patch:{autoRecall:false,...}} → <root>/settings.json（非账本）
//   GET  /skills        技能只读视图（latestSkills + 可结晶建议，零写）

import { readFileSync, writeFileSync, renameSync, unlinkSync, existsSync, statSync } from 'node:fs';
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
import { latestSkills, crystallizableSkills } from './skills.js';
import { snapshotDigest } from './store.js';
import { CAPSULE_FORMAT, CAPSULE_VERSION, CAPSULE_LEDGER_KEYS } from './capsule.js';
import { validateSuite, gradeCase, scoreSuite } from './eval.js';
import { renderTaskCanvas, canvasLines } from './canvas.js';
import { memoryDoctor } from './doctor.js';
import { readActivityRows, activityView } from './activity.js';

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

// ── 配置页（v0.27.0，对标 dsh-mnemon 的插件配置面）──────────────────────────
//
// 纪律：配置页只**呈现**旋钮与存储状态，不做任何写入。太初的配置在 dsh 插件
// manifest 里（由人编辑配置改），面板没有「改配置」的写面——这与唯一写面
// POST /candidates 的红线一致。备份只给**命令指引 + 账本指纹**，不在 HTTP 面
// 打胶囊（胶囊含全部真相层，走本地 CLI，不经过面板端口）。

/**
 * 面板配置快照（纯函数，零 IO）：只挑能安全呈现的旋钮，不回传整份 config
 * （里面可能有 embedding apiKey 等机密）。白名单式挑字段——新增字段要显式加。
 * @param config createApiHandler 注入的 config（dsh-entry 已收口过）
 */
export function panelConfigView(config = {}) {
    return {
        autoOpenPanel: config.autoOpenPanel !== false,
        minHitRatio: Number.isFinite(config.minHitRatio) ? config.minHitRatio : null,
        embeddingEnabled: config.embeddingEnabled === true,
        embeddingModel: typeof config.embeddingModel === 'string' ? config.embeddingModel : null,
        autoRecall: config.autoRecall !== false,
        autoRecallHits: Number.isFinite(config.autoRecallHits) ? config.autoRecallHits : null,
        autoRecallChars: Number.isFinite(config.autoRecallChars) ? config.autoRecallChars : null,
        autoRecallMinRatio: Number.isFinite(config.autoRecallMinRatio) ? config.autoRecallMinRatio : null,
        autoPropose: config.autoPropose !== false,
        autoProposeMaxPerMessage: Number.isFinite(config.autoProposeMaxPerMessage) ? config.autoProposeMaxPerMessage : null,
        autoProposeSemantic: config.autoProposeSemantic === true,
        autoProposeScope: config.autoProposeScope === 'cue' ? 'cue' : 'broad', // 与 resolveConfig 同口径
        autoAccept: config.autoAccept !== false, // 与生产 resolveConfig 同口径（`!== false` 缺省开）
        autoAcceptMaxPerMessage: Number.isFinite(config.autoAcceptMaxPerMessage) ? config.autoAcceptMaxPerMessage : null,
        retentionTurns: Number.isFinite(config.retentionTurns) ? config.retentionTurns : 0,
        // 面板边距/限宽（纯 UI 旋钮，不碰行为语义）：四边像素 + 最大宽度（0=不限）
        panelMarginTop: Number.isFinite(config.panelMarginTop) ? config.panelMarginTop : 12,
        panelMarginRight: Number.isFinite(config.panelMarginRight) ? config.panelMarginRight : 12,
        panelMarginBottom: Number.isFinite(config.panelMarginBottom) ? config.panelMarginBottom : 12,
        panelMarginLeft: Number.isFinite(config.panelMarginLeft) ? config.panelMarginLeft : 12,
        panelMaxWidth: Number.isFinite(config.panelMaxWidth) ? config.panelMaxWidth : 0,
    };
}

// ── 配置写面：行为旋钮覆盖层（非账本）─────────────────────────────────────────
//
// dsh-entry 早就有 <root>/settings.json 覆盖层（resolveWithOverlay），只是没有写入口。
// 面板在这里补写口：只写纯行为旋钮，绝不碰 root/apiKey/model/账本文件。
// 写后**当前进程不热更新**——配置在 apply 时读一次，重启 dsh 才生效；UI 必须如实提示。

/** 面板可改旋钮白名单（纯数据）。键与 dsh-entry.resolveConfig 对齐；新增要显式加。 */
export const SETTINGS_FIELDS = {
    autoOpenPanel: { type: 'bool' },
    autoRecall: { type: 'bool' },
    autoRecallHits: { type: 'int', min: 1, max: 100 },
    autoRecallChars: { type: 'int', min: 1, max: 20000 },
    autoRecallMinRatio: { type: 'num', min: 0, max: 1 },
    autoPropose: { type: 'bool' },
    autoProposeMaxPerMessage: { type: 'int', min: 1, max: 20 },
    autoProposeScope: { type: 'enum', values: ['cue', 'broad'] },
    autoProposeSemantic: { type: 'bool' },
    autoAccept: { type: 'bool' },
    autoAcceptMaxPerMessage: { type: 'int', min: 1, max: 20 },
    retentionTurns: { type: 'int', min: 0, max: 100000 },
    minHitRatio: { type: 'num', min: 0, max: 1 },
    // 面板边距/限宽：UI 旋钮，保存后重开面板即生效（MainView 每次挂载拉 /panel-config）
    panelMarginTop: { type: 'int', min: 0, max: 200 },
    panelMarginRight: { type: 'int', min: 0, max: 200 },
    panelMarginBottom: { type: 'int', min: 0, max: 200 },
    panelMarginLeft: { type: 'int', min: 0, max: 200 },
    panelMaxWidth: { type: 'int', min: 0, max: 4096 },
};

/** 校验 patch：只认白名单键 + 现场类型/范围校验，坏值不进盘。 */
export function validateSettingsPatch(patch) {
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new PanelError(400, 'BAD_PATCH', 'patch 必须是对象，例如 {"patch":{"autoRecall":false}}');
    }
    const out = {};
    for (const [key, value] of Object.entries(patch)) {
        const spec = SETTINGS_FIELDS[key];
        if (!spec) throw new PanelError(400, 'SETTING_NOT_ALLOWED', `旋钮「${key}」不在面板可改白名单——root/apiKey/模型等请改 dsh 插件配置`);
        let v = value;
        if (spec.type === 'bool') {
            if (typeof v !== 'boolean') throw new PanelError(400, 'BAD_SETTING', `${key} 只能是 true/false`);
        } else if (spec.type === 'enum') {
            if (!spec.values.includes(v)) throw new PanelError(400, 'BAD_SETTING', `${key} 只能是 ${spec.values.join(' / ')}`);
        } else if (spec.type === 'int') {
            if (typeof v !== 'number' || !Number.isInteger(v)) throw new PanelError(400, 'BAD_SETTING', `${key} 只能是整数`);
            if (v < spec.min || v > spec.max) throw new PanelError(400, 'BAD_SETTING', `${key} 要在 ${spec.min}–${spec.max} 之间`);
        } else if (spec.type === 'num') {
            if (typeof v !== 'number' || !Number.isFinite(v)) throw new PanelError(400, 'BAD_SETTING', `${key} 只能是数字`);
            if (v < spec.min || v > spec.max) throw new PanelError(400, 'BAD_SETTING', `${key} 要在 ${spec.min}–${spec.max} 之间`);
        }
        out[key] = v;
    }
    if (Object.keys(out).length === 0) throw new PanelError(400, 'EMPTY_PATCH', 'patch 为空——没有要改的旋钮');
    return out;
}

/** 读盘上覆盖层，只取白名单键（坏文件按「无覆盖」降级，与 resolveWithOverlay 一致）。纯读。 */
export function readSettingsOverlay(root) {
    const file = join(root, 'settings.json');
    try {
        if (!existsSync(file)) return {};
        const raw = JSON.parse(readFileSync(file, 'utf8'));
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
        const out = {};
        for (const k of Object.keys(SETTINGS_FIELDS)) {
            if (Object.prototype.hasOwnProperty.call(raw, k)) out[k] = raw[k];
        }
        return out;
    } catch { return {}; }
}

/**
 * 写旋钮覆盖层：锁内读-合-写，保留 settings.json 里的未知键（不破坏用户其他覆盖），
 * 临时文件 + rename 原子落盘。坏 JSON 直接报错，不 silently 覆盖用户数据。
 * 与账本写共用 root/.lock，避免配置写与账本写互相踩。
 */
export async function writePanelSettings({ root, patch }) {
    const clean = validateSettingsPatch(patch);
    const file = join(root, 'settings.json');
    return withLedgerLock(root, async () => {
        let existing = {};
        if (existsSync(file)) {
            try {
                const raw = JSON.parse(readFileSync(file, 'utf8'));
                if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
                    throw new PanelError(422, 'BAD_SETTINGS_FILE', 'settings.json 顶层必须是对象——先手动修好它，面板不会覆盖不明数据');
                }
                existing = raw;
            } catch (error) {
                if (error instanceof PanelError) throw error;
                throw new PanelError(422, 'BAD_SETTINGS_FILE', `settings.json 不是合法 JSON（${error?.message ?? error}）——先手动修好它，面板不会覆盖不明数据`);
            }
        }
        const merged = { ...existing, ...clean };
        const tmp = `${file}.tmp-${process.pid}`;
        try {
            writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
            renameSync(tmp, file);
        } finally {
            try { unlinkSync(tmp); } catch { /* 已 rename 或没建成 */ }
        }
        return { applied: clean, unknownKeysKept: Object.keys(existing).filter((k) => !SETTINGS_FIELDS[k]).length };
    });
}

/**
 * panel-config 快照指纹缓存（P2#8）：snapshotDigest = 12 本账全量 sha256，大账本
 * 每次 GET 面板同步阻塞几十 ms。配置页不要求逐请求实时指纹——30s TTL 内回缓存，
 * 过期重算回流盘上真相。按 root 分键（多实例/测试互不串）；纯内存零写。
 */
const digestCache = new Map(); // root → { at, value }

/** snapshotDigest 的 TTL 缓存版。now/ttlMs 可注入（测试用假时钟）。 */
export function cachedSnapshotDigest(root, { ttlMs = 30000, now = Date.now() } = {}) {
    const hit = digestCache.get(root);
    if (hit !== undefined && now - hit.at < ttlMs) return hit.value;
    const value = snapshotDigest(root);
    digestCache.set(root, { at: now, value });
    return value;
}

/**
 * 备份指引（纯函数）：命令是给人抄到终端跑的，不在此执行。账本指纹纯读，
 * 给「备份前拍一张、恢复后对一张」一个可核对的凭证（与 snapshotDigest 同源）。
 */
function backupGuide(root, digest) {
    return {
        format: CAPSULE_FORMAT,
        version: CAPSULE_VERSION,
        ledgerKeys: [...CAPSULE_LEDGER_KEYS],
        snapshotDigest: digest,
        commands: {
            pack: `node scripts/capsule.mjs pack --root ${root}`,
            unpack: 'node scripts/capsule.mjs unpack --from <胶囊文件> --root <目标目录>',
        },
        note: '胶囊含全部真相层账本，只在本地 CLI 打/解，不经过面板端口；index.db 是派生物不入包，解包后重跑 taichu_index。',
    };
}

/** 技能只读视图（纯函数）：最新一版列表 + 可结晶建议，越权写不在此。 */
function skillsView(skills) {
    const latest = latestSkills(skills);
    return {
        total: Array.isArray(skills) ? skills.length : 0,
        latest: latest.map((s) => ({
            id: s.id, name: s.name, goal: s.goal,
            steps: Array.isArray(s.steps) ? s.steps : [],
            preconditions: Array.isArray(s.preconditions) ? s.preconditions : [],
            outcome: s.outcome, note: s.note ?? '', source: s.source ?? '',
            version: s.version, uses: s.uses ?? 0, successCount: s.successCount ?? 0,
            lastTurn: s.lastTurn, durable: s.durable === true,
        })),
        crystallizable: crystallizableSkills(skills),
        note: '技能是 append-only 账本：同名多行 = 多版本，面板只读。新增/固化仍走 taichu_remember action=skill 与 CLI，不经面板写面。',
    };
}

/** 来源会话归因（读侧纯函数）：面板「这条记忆来自哪个会话」的三级策略——
 *  ① source 是真会话 id（会话:session-…）→ 直连；
 *  ② turn 落在 meta.sessions 的 base 区间 → 区间归因（effectiveTurn = base + 会话轮号，
 *     行轮号必然 > 自己会话的 base、≤ 后继会话的 base——base 把轮号轴分段，确定性归属）；
 *  ③ 都不行 → null（面板回退显示生肉 source，不猜）。
 *  标题查 sessions.json 注册表（dsh-entry 维护）；查不到给 id 不给标题，绝不编造。 */
function sessionAttribution(world) {
    const meta = readMeta(world.paths.meta);
    const raw = meta.sessions !== null && typeof meta.sessions === 'object' ? meta.sessions : {};
    const bases = Object.entries(raw)
        .map(([id, base]) => ({ id: String(id), base: Number(base) }))
        .filter((e) => e.id !== '' && Number.isInteger(e.base))
        .sort((a, b) => a.base - b.base);
    let registry = { sessions: {} };
    try {
        const parsed = JSON.parse(readFileSync(world.paths.sessions, 'utf8'));
        if (parsed !== null && typeof parsed === 'object' && parsed.sessions !== null && typeof parsed.sessions === 'object') registry = parsed;
    } catch { /* 注册表缺失 = 暂无标题可查，归因照常走 id */ }
    const titleOf = (id) => {
        const t = registry.sessions[id]?.title;
        return typeof t === 'string' && t !== '' ? t : null;
    };
    const byTurn = (turn) => {
        if (!Number.isInteger(turn)) return null;
        let owner = null;
        for (const e of bases) {
            if (e.base >= turn) break;
            owner = e.id;
        }
        return owner;
    };
    const of = (row) => {
        if (row === null || typeof row !== 'object') return null;
        const src = row.evidence?.source ?? row.source;
        const m = typeof src === 'string' ? /^会话:(.+)$/.exec(src) : null;
        if (m !== null && /^session-/.test(m[1])) {
            const id = m[1];
            return { id, title: titleOf(id), how: 'source' };
        }
        const id = byTurn(Number.isInteger(row.turn) ? row.turn : row.createdTurn);
        if (id !== null) return { id, title: titleOf(id), how: 'turn' };
        return null;
    };
    return { of, sessions: bases.map((e) => ({ id: e.id, base: e.base, title: titleOf(e.id) })) };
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
            // 两条写面：① 账本（采纳/拒绝候选）② 配置覆盖层（行为旋钮，非账本）。
            // 其余方法一律 405（不给未知写面留口子）。
            if (seg === 'panel-settings' && method === 'POST') {
                // Origin 必带（浏览器 fetch POST 天然携带；curl/本机脚本不带）：FENCE 是
                // 硬编码常量挡不住任意本机页面，这条写面能改行为旋钮（如静默打开
                // autoAccept），必须证明请求来自浏览器。读面不要求 Origin。
                if (req.headers.origin === undefined) {
                    fail(res, 403, 'ORIGIN_REQUIRED', 'panel-settings 写面要求 Origin 头（浏览器 fetch 自带）；脚本改配置请直接编辑 <root>/settings.json');
                    return;
                }
                const body = await readJsonBody(req);
                const value = await writePanelSettings({ root, patch: body.patch });
                writeJson(res, 200, { ok: true, value: {
                    ...value,
                    note: '已写入 <root>/settings.json（非账本）。当前进程不热更新——重启 dsh 后生效。',
                } });
                return;
            }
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
            if (method !== 'GET') { fail(res, 405, 'METHOD_NOT_ALLOWED', `账本写面只有 POST /candidates，配置写面只有 POST /panel-settings；「${seg || '(空)'}」只接受 GET`); return; }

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
                    // 来源会话归因（读侧纯函数）：每行补 _session = { id, title?, how }，null = 无法归因。
                    const attr = sessionAttribution(world);
                    const withSess = (r) => ({ ...r, _session: attr.of(r) });
                    writeJson(res, 200, { ok: true, value: {
                        facts: factTimeline(world.rawFacts).map(({ f }) => f).filter(match).map(mark('facts')).map(maskRow).map(withSess),
                        cognition: world.rawCognition.filter(match).map(mark('cognition')).map(maskRow).map(withSess),
                        pledges: world.rawPledges.filter(match).map(mark('pledges')).map(maskRow).map(withSess),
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
                    // 注入足迹：内存缓冲（本进程最近 40 轮）+ 落盘轮迹（v0.27.0 activity.json，
                    // 跨重启持久、FIFO 2000 行）。落盘读失败按空处理——观察流不阻塞面板。
                    const trace = typeof getRecallTrace === 'function' ? getRecallTrace() : [];
                    let activity = null;
                    try {
                        const rows = readActivityRows(world.paths.root);
                        activity = { count: rows.length, entries: activityView(rows, { limit: 40 }) };
                    } catch {
                        activity = { count: 0, entries: [] };
                    }
                    writeJson(res, 200, { ok: true, value: {
                        available: typeof getRecallTrace === 'function',
                        entries: Array.isArray(trace) ? trace : [],
                        activity,
                    } });
                    return;
                }
                case 'panel-config': {
                    // 配置页只读快照：旋钮（白名单）+ 存储状态（复用 overview 口径）
                    // + 备份指引（命令 + 指纹）。零写、零胶囊打包。
                    const indexInfo = await describeIndex(getIndex, config);
                    const digestInfo = cachedSnapshotDigest(root); // 30s TTL：不每请求全量 sha256
                    // 读盘上覆盖层再呈现：面板保存后刷新能看到刚写的值，而不是进程启动时的旧快照。
                    const overlay = readSettingsOverlay(root);
                    const effective = { ...config, ...overlay };
                    writeJson(res, 200, { ok: true, value: {
                        ...panelConfigView(effective),
                        settings: overlay,
                        settingsPath: join(root, 'settings.json'),
                        editable: true,
                        restartRequired: true,
                        version,
                        root: world.paths.root,
                        storage: storageAdvice(world.paths.root),
                        index: indexInfo,
                        ledgerRows: {
                            facts: world.facts.length, cognition: world.cognition.length,
                            pledges: world.pledges.length, derivations: world.derivations.length,
                            skills: world.skills.length, revocations: world.revocations.length,
                            aliases: world.aliases.length, feedback: world.feedback.length,
                            candidates: world.candidates.length, abstractions: world.abstractions.length,
                        },
                        backup: backupGuide(world.paths.root, digestInfo?.digest ?? null),
                    } });
                    return;
                }
                case 'skills': {
                    writeJson(res, 200, { ok: true, value: skillsView(world.skills) });
                    return;
                }
                default:
                    fail(res, 404, 'NOT_FOUND', `未知资源「${seg || '(空)'}」——可用：overview/ledger/factsat/pledges/revocations/candidates/recall/eval/canvas/doctor/recall-trace/panel-config/skills/capabilities`);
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
