// lib/dsh-entry.js — taichu-memory 的 DSH 宿主入口（cordis 插件）。
//
// 装载即做三件事：
//   ① 注册 6 个 taichu_* 工具（证据闸 / 时点闸门 / 状态机 / 动作治理全部在工具层强制）；
//   ② 注入一段常驻系统提示：记忆纪律（提示词只是补充，闸门才是防线）；
//   ③ 账本与索引落在 config.root（缺省 ~/.taichu），跨会话持久。
//
// 宿主契约（与 dsh-novel-forge 同款）：export name 与 cordis.patch.yml 行 id 一致；
// Config 走 schemastery；apply 里 fail-fast 校验配置。
//
// 依赖口径：@deepseek-ai/schemastery 与 @deepseek-ai/dsh-tools 都是**宿主运行时提供**，
// 不进 peerDependencies——taichu 同时是纯库（npm i taichu-memory 不该拖宿主包）。
// 两个包缺席时走垫片/直通：宿主内永远拿真实现，库场景只被测试的 mock ctx 装配。

let z;
try {
    z = (await import('@deepseek-ai/schemastery')).default;
} catch {
    // schemastery 缺席壳：只支持构建、不支持求值——Config 只被宿主装配评估，
    // 库/测试路径里 apply() 用 resolveConfig 兜默认值，从不读这个壳的产物。
    const node = () => { const n = {}; n.default = () => n; return n; };
    z = {
        object: () => node(), string: () => node(), number: () => node(),
        boolean: () => node(), const: () => node(), union: () => node(),
        array: () => node(),
    };
}

let hostDefineTool = null;
try {
    ({ defineTool: hostDefineTool } = await import('@deepseek-ai/dsh-tools'));
} catch { /* 缺席：直通工具对象（mock ctx / 测试路径） */ }

import { ledgerPaths, readLedger, writeLedger, readMeta, writeMeta, withLedgerLock } from './store.js';
import { toLosslessJson } from './lossless.js';
import { applyFactUpdates, verifyEvidence, dependencyWarnings } from './facts.js';
import { applyCognitionUpdates, cognitionFlatRows } from './cognition.js';
import { makePledge, settlePledge, overduePledges } from './pledges.js';
import { planStamp, stampRows } from './clock.js';
import {
    REVOCATION_TARGETS, matchesRevocation, makeRevocation,
    filterRevoked, purgeRows, applyRedactions,
} from './revoke.js';
import { applyDerivations } from './derivations.js';
import { recordSkill } from './skills.js';
import { resolveEntity, aliasTarget, buildGraph } from './entities.js';
import { makeFeedbackRow, sourceScores } from './feedback.js';
import { extractAliasCandidates } from './extract.js';
import { AutoRecallState, AUTO_RECALL_CONTEXT_NAME, upsertAssembledContext, userTextOf } from './auto-recall.js';
import { AutoProposeState, AUTO_PROPOSE_SOURCE } from './auto-propose.js';
import { addCandidates, pendingCandidates, normalizeProposal } from './candidates.js';
import { openIndex, upsertChunks, searchChunks, hybridSearch, syncVectors, renderHits, removeChunks } from './recall.js';
import { makeEmbedder } from './embedding.js';
import { assembleBriefing } from './briefing.js';
import { applyInjectionBudget, makeInjectionDeduper } from './inject-budget.js';
import { redactSecrets } from './redact.js';
import { createApiHandler, PREFIX } from './web.js';
import { homedir } from 'node:os';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

/** Cordis 插件名——必须与 cordis.patch.yml 的行 id 一致。 */
export const name = 'taichu-memory';

/** 依赖的宿主服务。故意**不声明 fs**（账本走 node:fs 落 ~/.taichu，跨会话全局，不在会话沙箱里）、
 *  **不声明 llm**（太初零模型——声明了可能让 mount 被无限推迟，novel-forge 同款教训）。 */
export const inject = ['tools', 'systemPrompt'];

export const Config = z.object({
    /** 账本与索引根目录。空 = ~/.taichu（跨会话全局记忆，不放会话沙箱里）。 */
    root: z.string().default(''),
    /** taichu_brief 的上下文预算（字符）。默认 1500=「存在性锚点」档；要全量账本显式调大。 */
    budgetChars: z.number().default(1500),
    /** taichu_recall 默认返回条数。 */
    limit: z.number().default(8),
    /** 召回精度闸门（0-1）：长查询靠它挡噪声，记不清时调低。 */
    minHitRatio: z.number().default(0.25),
    /** taichu_recall 整轮注入总字符帽（对齐 prime-memory maxTotalRecallChars）：超限按相关性丢尾部。0=不限。 */
    maxTotalRecallChars: z.number().default(2000),
    /** asserted 类事实（人工声明、免引文）是否允许经工具写入。默认 false：
     *  asserted 是**人**的裁决权——模型不许用「转为人工声明」绕过证据闸。 */
    allowAsserted: z.boolean().default(false),
    /** 拒绝回填历史锚点（默认 false）：turn 是会话局部序号，跨会话会重置，全局强制
     *  单调会把新会话的第 1 轮误判成回填。默认只把回填**标记出来**（backfilled /
     *  recordedTurn），严谨场景再显式开启硬拒。 */
    strictTurns: z.boolean().default(false),
    /** forget 是否必须由用户明确确认（默认 true）：撤销/擦除是破坏性操作，
     *  模型不能凭自己的判断删账。 */
    forgetRequiresConfirmation: z.boolean().default(true),
    // ── 自动召回 hook（v0.6.0）：默认开——「模型自觉检索」是市场公认的失效点 ──────
    /** 每条真人输入自动检索一次并注入相关记忆（system-prompt/assemble 的 contexts）。 */
    autoRecall: z.boolean().default(true),
    /** 自动召回注入几条命中（不会全量灌）。 */
    autoRecallHits: z.number().default(3),
    /** 自动召回段落字符帽（含提示语）——超了就按相关性截断，并明说截断。 */
    autoRecallChars: z.number().default(800),
    /** 自动召回的精度闸门，低于它不注入（自动召回宁缺毋滥，注入噪声比不注入更贵）。 */
    autoRecallMinRatio: z.number().default(0.18),
    // ── 自动抽取候选（v0.10.0）：会话里「记住/以后/约定」类指令句自动进候选池 ──
    /** 是否自动把记忆指令句写进候选池（只进 pending：不落账、不进召回、不进简报，用户 accept 才生效）。 */
    autoPropose: z.boolean().default(true),
    /** 每条用户消息最多自动抽几条候选（小步确认，不刷屏）。 */
    autoProposeMaxPerMessage: z.number().default(2),
    autoProposeScope: z.union([z.const('cue'), z.const('broad')]).default('broad'),
    // ── embedding opt-in（v0.4.0）：默认全关，零行为变化 ──────────────────────
    // 显式开启才生效：embedding 是「文本出网」的动作，静默外发 = 背叛。
    // 接口口径：OpenAI 兼容 POST {baseUrl}/embeddings，Bearer 鉴权。
    /** 是否开启向量召回（混合检索：词法 + 向量 RRF 融合）。默认 false = 纯词法。 */
    embeddingEnabled: z.boolean().default(false),
    /** OpenAI 兼容根路径，如 https://api.openai.com/v1。 */
    embeddingBaseUrl: z.string().default(''),
    /** Bearer token。 */
    embeddingApiKey: z.string().default(''),
    /** embedding 模型名（如 text-embedding-3-small）。 */
    embeddingModel: z.string().default(''),
    // ── web 面板（v0.5.0）：默认开，webServer 缺席自动哑掉 ─────────────────────
    /** 是否挂载面板 REST API（/api/taichu/*，全端点只读）。 */
    panelEnabled: z.boolean().default(true),
    /** 会话加载后是否自动展开「太初」右侧栏 tab（关掉只是那一次，下次加载仍开）。 */
    autoOpenPanel: z.boolean().default(true),
});

/** fail-fast 解析配置：shim 壳给不了默认值，这里兜底并校验（宿主内 Config 已是真值，双保险）。 */
function resolveConfig(config = {}) {
    const c = { ...config };
    if (typeof c.root !== 'string') c.root = '';
    if (!Number.isFinite(Number(c.budgetChars)) || Number(c.budgetChars) <= 0) c.budgetChars = 1500;
    if (!Number.isFinite(Number(c.limit)) || Number(c.limit) <= 0) c.limit = 8;
    if (!Number.isFinite(Number(c.minHitRatio)) || Number(c.minHitRatio) < 0 || Number(c.minHitRatio) > 1) c.minHitRatio = 0.25;
    if (!Number.isFinite(Number(c.maxTotalRecallChars)) || Number(c.maxTotalRecallChars) < 0) c.maxTotalRecallChars = 2000;
    c.allowAsserted = c.allowAsserted === true;
    c.strictTurns = c.strictTurns === true;
    c.forgetRequiresConfirmation = c.forgetRequiresConfirmation !== false;
    c.autoRecall = c.autoRecall !== false;
    if (!Number.isFinite(Number(c.autoRecallHits)) || Number(c.autoRecallHits) <= 0) c.autoRecallHits = 3;
    if (!Number.isFinite(Number(c.autoRecallChars)) || Number(c.autoRecallChars) <= 0) c.autoRecallChars = 800;
    if (!Number.isFinite(Number(c.autoRecallMinRatio)) || Number(c.autoRecallMinRatio) < 0 || Number(c.autoRecallMinRatio) > 1) c.autoRecallMinRatio = 0.18;
    c.autoPropose = c.autoPropose !== false;
    if (!Number.isFinite(Number(c.autoProposeMaxPerMessage)) || Number(c.autoProposeMaxPerMessage) <= 0) c.autoProposeMaxPerMessage = 2;
    c.autoProposeScope = c.autoProposeScope === 'cue' ? 'cue' : 'broad';
    c.feedbackHalfLifeTurns = Number.isFinite(c.feedbackHalfLifeTurns) && c.feedbackHalfLifeTurns >= 0 ? c.feedbackHalfLifeTurns : 100;
    // embedding opt-in：开则三件套必齐（fail-fast），关则忽略其余键
    c.embeddingEnabled = c.embeddingEnabled === true;
    if (c.embeddingEnabled) {
        c.embeddingBaseUrl = String(c.embeddingBaseUrl ?? '').trim();
        c.embeddingApiKey = String(c.embeddingApiKey ?? '').trim();
        c.embeddingModel = String(c.embeddingModel ?? '').trim();
        if (c.embeddingBaseUrl === '' || c.embeddingModel === '') {
            throw new Error('embeddingEnabled 已开启但 embeddingBaseUrl / embeddingModel 缺失——baseUrl 与 model 必须配齐才允许文本出网');
        }
        // apiKey 可空：本地端点（ollama/lmstudio）不需要鉴权，只在有值时带 Bearer 头
    } else {
        c.embeddingBaseUrl = '';
        c.embeddingApiKey = '';
        c.embeddingModel = '';
    }
    // 面板开关：缺省开（webServer 缺席时结构化降级，不是错误）
    c.panelEnabled = c.panelEnabled !== false;
    c.autoOpenPanel = c.autoOpenPanel !== false;
    return c;
}

function defineTool(options) {
    // 输出边界兜底（v0.11.0）：宿主对工具返回值做「无损 JSON」快照，-0/NaN/undefined
    // 会让整次调用作废（真机教训：bm25 返回 -0 打挂 taichu_recall）。这里统一归一，
    // 工具实现可以继续诚实返回自己的数值。
    if (typeof options?.execute === 'function') {
        const rawExecute = options.execute;
        options = { ...options, execute: async (args, exec) => toLosslessJson(await rawExecute(args, exec)) };
    }
    if (typeof options?.execute === 'function' && options.parameters && Object.keys(options.parameters).length > 0) {
        const allowed = new Set(Object.keys(options.parameters));
        const userExecute = options.execute;
        options = {
            ...options,
            execute: (args, exec) => {
                const unknown = Object.keys(args ?? {}).filter((k) => !allowed.has(k));
                if (unknown.length > 0) {
                    throw new Error(`无效参数（未知字段）：${unknown.join('、')}；可用参数：${[...allowed].join('、')}`);
                }
                return userExecute(args, exec);
            },
        };
    }
    // 真 dsh-tools 的 defineTool 强制要求 output（schema + render）——novel-forge 同款契约。
    // 太初的工具不做花哨展示：默认契约 = 透传 JSON 文本块。库场景（hostDefineTool 缺席）
    // 与 mock ctx 路径原样直通，不受影响。
    if (hostDefineTool !== null && options?.output === undefined) {
        options = {
            ...options,
            output: {
                schema: { type: 'object', additionalProperties: true },
                render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
            },
        };
    }
    return hostDefineTool !== null ? hostDefineTool(options) : options;
}

/** JSON 字符串参数解析：模型传来的复杂载荷统一走这里，坏 JSON 报人话。 */
function parseJsonParam(raw, label) {
    if (typeof raw !== 'string' || raw.trim() === '') throw new Error(`${label} 必须是非空 JSON 字符串`);
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        throw new Error(`${label} 不是合法 JSON：${e.message}`);
    }
    if (!Array.isArray(parsed)) throw new Error(`${label} 顶层必须是 JSON 数组`);
    return parsed;
}

export function apply(ctx, rawConfig) {
    const config = resolveConfig(rawConfig);
    const root = config.root.trim() !== '' ? config.root.trim() : `${homedir()}/.taichu`;
    // root 目录必须存在，否则 better-sqlite3 打不开索引库（ENOENT）——挂载时兜底创建
    try { mkdirSync(root, { recursive: true }); } catch { /* 只读环境由调用方自担 */ }
    // 启动探针（v0.10.0）：把挂载进度写进 <root>/plugin-boot.json。
    // 面板 /api/taichu/* 报 404 时，看这个文件就知道是「apply 没跑」「工具注册后挂了」
    // 还是「webServer 注入没回」。只写诊断，不参与任何记忆逻辑。
    const requireFromHere = createRequire(import.meta.url);
    const pluginVersion = (() => { try { return requireFromHere('../package.json').version; } catch { return 'unknown'; } })();
    const markBoot = (stage) => {
        try {
            writeFileSync(`${root}/plugin-boot.json`, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, version: pluginVersion, stage }, null, 2));
        } catch { /* 只读环境：诊断文件写不了就算了，不影响挂载 */ }
    };
    markBoot('apply-start');
    const paths = ledgerPaths(root);
    const logger = ctx.logger;

    // ── 账本 io（惰性：首次调用才读盘）─────────────────────────────────────
    // 视图读「撤销后」的账；写路径同时需要 raw（审计行不能被写回时顺手抹掉）。
    const nowIso = () => new Date().toISOString();
    const rawOf = (file) => readLedger(file).rows;
    const revocations = () => rawOf(paths.revocations);
    const loadFacts = () => filterRevoked(rawOf(paths.facts), revocations(), 'facts');
    const loadCognition = () => filterRevoked(rawOf(paths.cognition), revocations(), 'cognition');
    const loadPledges = () => filterRevoked(rawOf(paths.pledges), revocations(), 'pledges');
    const loadDerivations = () => filterRevoked(rawOf(paths.derivations), revocations(), 'derivations');
    const loadSkills = () => filterRevoked(rawOf(paths.skills), revocations(), 'skills');
    const loadAliases = () => rawOf(paths.aliases);
    const loadFeedback = () => rawOf(paths.feedback);
    const loadCandidates = () => rawOf(paths.candidates);

    // ── 写事务：锁 → 读时钟 → 打标 → 落账 → 写回 meta ──────────────────────
    // 读-改-写必须在同一把锁内：原子写只保证文件不坏，不保证并发更新不丢。
    const writeOp = (turn, fn) => withLedgerLock(root, async () => {
        const meta = readMeta(paths.meta);
        const plan = planStamp(meta, { turn, strict: config.strictTurns });
        const result = await fn(plan.stamp);
        writeMeta(paths.meta, { ...plan.nextMeta, updatedAt: nowIso() });
        return result;
    });

    // ── 召回索引（惰性 + 降级：node:sqlite 缺席时账本照常，检索报 degraded）──
    let indexPromise = null;
    const getIndex = () => {
        if (indexPromise === null) indexPromise = openIndex(paths.index);
        return indexPromise;
    };
    // ── embedding opt-in：构建一次，检索闭包统一走这里 ─────────────────────────
    // embedFn 为 null = embedding 关闭：hybridSearch 收 null 直接走纯词法，零行为变化。
    const embedFn = config.embeddingEnabled
        ? makeEmbedder({ baseUrl: config.embeddingBaseUrl, apiKey: config.embeddingApiKey, model: config.embeddingModel })
        : null;
    const embedQuery = async (q) => {
        if (embedFn === null) return { vec: null, degraded: false, reason: null };
        const r = await embedFn([q]);
        if (!r.ok) return { vec: null, degraded: true, reason: r.reason };
        return { vec: r.vectors[0], degraded: false, reason: null };
    };
    /** 统一检索入口：词法 / 混合（embedding 开启时）。所有工具的检索都走这里。 */
    /** 检索反馈重排：用过的来源略升、判错的略降；只重排已召回集，不新增/删除候选。 */
    const rerankWithFeedback = (hits, feedbackRows, atTurn = null) => {
        const stats = sourceScores(feedbackRows, { atTurn, halfLifeTurns: config.feedbackHalfLifeTurns });
        if (stats.size === 0) return hits;
        const adj = (h) => (Number.isFinite(h.hitRatio) ? h.hitRatio : 0) + (stats.get(String(h.source))?.adjust ?? 0);
        return hits
            .map((h) => {
                const st = stats.get(String(h.source));
                return st ? { ...h, trust: { used: st.used, ignored: st.ignored, wrong: st.wrong } } : h;
            })
            .sort((a, b) => adj(b) - adj(a));
    };
    const doSearch = async (db, q, { limit, minHitRatio, upTo = null, turn = null } = {}) => {
        const fb = loadFeedback();
        // 有反馈时多取几条，让「被判错的来源」有机会被挤出榜单，而不是只改标签。
        const fetchLimit = fb.length > 0 ? limit + 4 : limit;
        let out;
        if (embedFn === null) {
            out = { degraded: false, reason: null, hits: searchChunks(db, q, { limit: fetchLimit, minHitRatio, upTo }) };
        } else {
            const eq = await embedQuery(q);
            if (eq.degraded) {
                // 向量侧降级：词法兜底，降级原因如实上报——绝不静默吞
                out = { degraded: true, reason: eq.reason, hits: searchChunks(db, q, { limit: fetchLimit, minHitRatio, upTo }) };
            } else {
                out = { degraded: false, reason: null, hits: hybridSearch(db, q, eq.vec, { limit: fetchLimit, minHitRatio, upTo }) };
            }
        }
        return { ...out, hits: rerankWithFeedback(out.hits, fb, turn).slice(0, limit) };
    };
    const quoteCorpusOf = async (source) => {
        const { ok, db } = await getIndex();
        if (!ok) return null; // 索引不可用：无法验引文，调用方 fail-closed
        const rows = db.prepare('SELECT text, seq FROM chunks WHERE source = ? ORDER BY seq').all(String(source ?? ''));
        return rows.map((r) => r.text).join('\n');
    };

    // ── 自动召回 hook（M7）：不靠模型自觉，每条真人输入自动注入相关记忆 ────────
    // 与官方 working-directory 插件同机制：system-prompt/assemble 的 contexts
    // （动态模型上下文物化成 user-role 快照）。失败一律降级为「不注入」，不影响对话。
    const autoRecall = config.autoRecall
        ? new AutoRecallState({
            budgetChars: config.autoRecallChars,
            recallFor: async (text) => {
                try {
                    const { ok, db, reason: why } = await getIndex();
                    if (!ok) {
                        logger?.warn?.(`[taichu-memory] 自动召回降级：索引不可用（${why}）`);
                        return [];
                    }
                    const res = await doSearch(db, text, { limit: config.autoRecallHits, minHitRatio: config.autoRecallMinRatio, turn: null });
                    return res.hits;
                } catch (err) {
                    logger?.warn?.(`[taichu-memory] 自动召回检索失败，跳过注入：${err?.message ?? err}`);
                    return [];
                }
            },
        })
        : null;
    if (autoRecall !== null && typeof ctx.on === 'function') {
        ctx.on('session/event', (session, event) => {
            if (event.type !== 'user/message') return;
            autoRecall.observe(session.id, event.data);
        });
        ctx.on('agent/disposed', ({ agent } = {}) => {
            if (agent?.session) autoRecall.forget(agent.session.id);
        });
        ctx.on('system-prompt/assemble', async (assembly, context, next) => {
            if (!context.agent) return next();
            const out = await next();
            try {
                const section = await autoRecall.sectionFor(context.agent.session.id);
                if (section !== '') upsertAssembledContext(out, AUTO_RECALL_CONTEXT_NAME, section);
            } catch (err) {
                logger?.warn?.(`[taichu-memory] 自动召回注入失败，跳过：${err?.message ?? err}`);
            }
            return out;
        }, { prepend: true });
    }

    // ── 自动抽取候选（v0.10.0）：会话里「记住/以后/约定」类指令句 → 候选池 ────
    // 与自动召回同一触发口：只认真人输入。抽取是确定性的（零模型），进池前过证据闸：
    // 消息原文先写进索引（source=会话, anchor=sessionId），quote 逐字回核后进 pending。
    // 失败只降级为「这次不抽」，绝不打断对话。
    const autoPropose = config.autoPropose && typeof ctx.on === 'function'
        ? new AutoProposeState({ maxPerMessage: config.autoProposeMaxPerMessage, scope: config.autoProposeScope })
        : null;
    const proposeTurns = new Map();
    const proposeAnchors = new Map();
    if (autoPropose !== null) {
        ctx.on('session/event', (session, event) => {
            if (event.type !== 'user/message') return;
            let proposals;
            try {
                proposals = autoPropose.forMessage(session.id, event.data);
            } catch { return; }
            if (proposals.length === 0) return;
            const sessionKey = String(session.id ?? '会话');
            (async () => {
                try {
                    const { ok, db, reason: why } = await getIndex();
                    if (!ok) {
                        logger?.warn?.(`[taichu-memory] 自动抽取降级：索引不可用（${why}）`);
                        return;
                    }
                    const text = userTextOf(event.data);
                    // 会话原文入索引：source=会话:<sessionId>，anchor=本会话第几则（单调递增，不覆盖历史）。
                    // 证据闸按 source 回查原文时，same source 的 chunk 里能逐字找到 quote。
                    const sourceName = `${AUTO_PROPOSE_SOURCE}:${sessionKey}`;
                    const anchorSeq = (proposeAnchors.get(sessionKey) ?? 0) + 1;
                    proposeAnchors.set(sessionKey, anchorSeq);
                    upsertChunks(db, [{ source: sourceName, anchor: anchorSeq, seq: 0, text }]);
                    const verified = [];
                    for (const p of proposals) {
                        const bad = verifyEvidence({ kind: 'quote', source: sourceName, quote: p.quote }, text);
                        if (bad !== null) {
                            logger?.warn?.(`[taichu-memory] 自动候选未过证据闸，丢弃：${bad}`);
                            continue;
                        }
                        verified.push({ ...p, source: sourceName });
                    }
                    if (verified.length === 0) return;
                    if (pendingCandidates(loadCandidates()).length >= 40) return;
                    const turn = (proposeTurns.get(sessionKey) ?? 0) + 1;
                    proposeTurns.set(sessionKey, turn);
                    await writeOp(turn, async () => {
                        const res = addCandidates(loadCandidates(), verified, { turn, now: nowIso() });
                        if (res.added.length === 0) return;
                        writeLedger(paths.candidates, res.rows);
                        logger?.info?.(`[taichu-memory] 自动抽取 ${res.added.length} 条候选进待确认池（pending）`);
                    });
                } catch (err) {
                    logger?.warn?.(`[taichu-memory] 自动抽取失败，跳过：${err?.message ?? err}`);
                }
            })();
        });
        ctx.on('agent/disposed', ({ agent } = {}) => {
            if (agent?.session) autoPropose.forget(agent.session.id);
        });
    }

    const needTurn = (t) => {
        if (!Number.isInteger(t) || t < 1) throw new Error('turn 必填且是正整数——当前会话轮号（时间锚），记忆没有锚点就不可能时点重放');
        return t;
    };
    const needNow = () => new Date().toISOString();

// ── ① taichu_remember ──────────────────────────────────────────────────
    // 九个动作共用一条写事务：文件锁 → 时钟打标 → 落账 → meta 回写。
    // 读-改-写在同一把锁内，并发会话不会互相覆盖（原子写只保证不坏，不保证不丢）。
    const rememberTool = defineTool({
        name: 'taichu_remember',
        description: [
            '太初记忆账本：把「世界的状态」落账（不是聊天记录）。**由你（agent）自主写入，无需用户批——带原文证据过闸即自动入账**。十一个动作：',
            'facts=事实（世界是什么样；每条必须带 source+quote 证据，quote 逐字回已索引的来源文本校验，改写转述会被拒；可选 importance 0-100 决定简报里的排序权重）；',
            'cognition=认知（谁以为世界是什么样，verb 只有 knows/doesNotKnow；必须带 source 说明你从哪知道的；被纠正后 knows 自动顶掉 doesNotKnow）；',
            'pledge_setup=立承诺（subject+statement+dueTurn，到期未结算会被 brief 置顶点名）；',
            'pledge_settle=结算承诺（id+status: fulfilled/broken，单向状态机）；',
            'derive=推论（从已落账的事实推出新结论：conclusion+rule+premises，前提按 entity+key 解析、任一解析不了整条拒收；推论单独成账、带置信度，不冒充事实）；',
            'skill=程序性记忆（name+goal+steps+outcome，记「这件事怎么做的、成没成」；同名即同一技能的新版本，失败也照记）；',
            'forget=撤销/擦除（按 rowId 或 match 精确命中；mode revoke 逻辑撤销 / redact 内容擦除 / purge 物理删除；target=chunks 时按 source+anchor 删索引块）。**只能在用户明确要求时调用**，必须带 reason。',
            'alias=登记实体别名（alias+canonical，把「user/TKE 集群」这类同一实体的不同写法归并成一条时间线；已指向别的规范名时必须显式 replace=true，别名是时间线的锚，不许悄悄改）；',
            'feedback=检索反馈（对召回结果逐条打 used/ignored/wrong——用过的来源下次略升、判错的略降；反馈只重排已召回集，不删记忆）；',
            'propose=抽取候选（会话收尾对账时把抽到的 facts/别名候选写进候选池：每条必须带 source+quote 且逐字过证据闸，才进 pending；**候选不进任何召回与简报**，等用户用 CLI 逐条确认后才真正落账）；',
            'candidates=看待确认候选（只读，返回 pending 行与下一步命令）；',
            '先 taichu_index 存来源块，再 remember 落账——证据闸靠索引里的原文闭环。',
        ].join(''),
        parameters: {
            action: { type: 'string', required: true, enum: ['facts', 'cognition', 'pledge_setup', 'pledge_settle', 'derive', 'skill', 'alias', 'feedback', 'propose', 'candidates', 'forget'], description: '十一选一。' },
            turn: { type: 'integer', required: true, description: '当前会话轮号（时间锚）。账本记下 recordedTurn/clock；把事实回填到更早轮次会被标 backfilled。strictTurns 开启时回填直接拒收。' },
            facts: { type: 'string', description: 'action=facts 必填：JSON 数组字符串 [{"entity":"用户","key":"部署环境","value":"TKE","note":"","importance":80,"source":"会话id或文档名","quote":"来源原句","dependsOn":[{"entity":"迁移","key":"方案","expected":"影子库先行"}]}]。quote 必须摘自来源原句（忽略空白差异逐字命中）；asserted 类写入默认禁用（见插件配置 allowAsserted）；dependsOn 可选，声明「本事实成立依赖某实体·键」，断链/前提变了由代码算出硬告警。' },
            cognition: { type: 'string', description: 'action=cognition 必填：JSON 数组字符串 [{"subject":"agent","verb":"knows|doesNotKnow","info":"一句话","source":"从哪知道的（消息/文档/指令）"}]。source 必填——认知也是可审计的声明。' },
            subject: { type: 'string', description: 'pledge_setup 必填：承诺主体。' },
            statement: { type: 'string', description: 'pledge_setup 必填：一句话写清承诺了什么。' },
            dueTurn: { type: 'integer', description: 'pledge_setup：到期轮号（正整数）。到期未结算 = 代码可判定的硬告警。' },
            id: { type: 'string', description: 'pledge_settle 必填：承诺 id（P1、P2…，setup 返回）。' },
            status: { type: 'string', description: 'pledge_settle 必填：fulfilled（兑现）/ broken（违约）。' },
            derivations: { type: 'string', description: 'action=derive 必填：JSON 数组字符串 [{"conclusion":{"entity":"团队","key":"规模","value":"8人"},"rule":"在册名单加总","premises":[{"entity":"团队","key":"在册名单"}],"confidence":75,"source":"可选"}]。前提指向已落账的事实（entity+key，可带 expected）或更早的推论（{"derivation":"D1"}）；任一前提解析不了整条拒收。' },
            skill: { type: 'string', description: 'action=skill 必填：JSON 对象字符串 {"name":"迁移压测","goal":"验证切换后延迟","steps":["跑基线","灌 2 倍流量","比对 p99"],"preconditions":["影子库可用"],"outcome":"success|failure","note":"","source":""}。outcome 必须如实——失败也是资产。' },
            aliases: { type: 'string', description: 'action=alias 必填：JSON 数组字符串 [{"alias":"user","canonical":"用户","note":"可选"}]。alias≠canonical；已指向别的规范名时须 replace=true。' },
            replace: { type: 'boolean', description: 'action=alias：true 时允许改写「同一别名已指向别的规范名」的旧映射（留痕，不删历史）。' },
            feedback: { type: 'string', description: 'action=feedback 必填：JSON 数组字符串 [{"source":"来源键","anchor":3,"verdict":"used|ignored|wrong","note":"可选"}]——评价刚才召回命中的来源。' },
            candidates: { type: 'string', description: 'action=propose 必填：JSON 数组字符串 [{"kind":"fact","entity":"用户","key":"部署环境","value":"EKS","source":"文档名","quote":"逐字原句"} | {"kind":"alias","alias":"k8s","canonical":"K8s 集群","source":"…","quote":"…"}]。每条候选都过证据闸（quote 必须在索引来源里逐字命中），不过就不进池。' },
            query: { type: 'string', description: 'action=feedback：可选，这次召回用的查询词（进审计，便于回看「为什么给这条打分」）。' },
            target: { type: 'string', description: 'action=forget 必填：facts | cognition | pledges | derivations | skills | chunks。' },
            rowId: { type: 'string', description: 'action=forget：要撤销的行 id（账本行的 rowId 字段，或先 recall/brief 拿到）。' },
            match: { type: 'string', description: 'action=forget：JSON 对象字符串，字段等值定位，如 {"entity":"用户","key":"手机号"}；不做模糊匹配。' },
            forgetMode: { type: 'string', description: 'action=forget：revoke（逻辑撤销，默认）| redact（内容擦除，保留骨架）| purge（物理删除）。' },
            source: { type: 'string', description: 'action=forget target=chunks 必填：要删的来源键。' },
            anchor: { type: 'integer', description: 'action=forget target=chunks：只删这个锚号的块；不给 = 删整个 source。' },
            reason: { type: 'string', description: 'action=forget 必填：用户为什么要求撤销（至少 4 字，进审计）。' },
            confirmedByUser: { type: 'boolean', description: 'action=forget：用户已明确要求撤销（默认配置下必须为 true，否则拒绝）。' },
            note: { type: 'string', description: '可选备注。' },
        },
        async execute(args) {
            const turn = needTurn(args.turn);
            const now = needNow();

            if (args.action === 'facts') {
                return writeOp(turn, async (stamp) => {
                    const items = parseJsonParam(args.facts, 'facts');
                    const prepared = items.map((u) => {
                        if (u === null || typeof u !== 'object') throw new Error('facts 数组元素必须是对象');
                        if (u.asserted === true && !config.allowAsserted) {
                            throw new Error(`「${u.entity}.${u.key}」要求 asserted 写入（免引文）——那是人工裁决权，模型不可用。带 source+quote 走 quote 证据；确属人工迁移让用户在配置里开 allowAsserted`);
                        }
                        return {
                            entity: u.entity, key: u.key, value: u.value,
                            note: typeof u.note === 'string' ? u.note : '',
                            ...(u.importance !== undefined ? { importance: u.importance } : {}),
                            evidence: u.asserted === true
                                ? { kind: 'asserted', source: u.source }
                                : { source: u.source, quote: u.quote },
                            ...(Array.isArray(u.dependsOn) ? { dependsOn: u.dependsOn } : {}),
                        };
                    });
                    const { added, conflicts } = applyFactUpdates(loadFacts(), prepared, { turn, now });
                    // 证据闭环：quote 逐字回索引里的来源文本校验（fail-closed——验不了就拒）
                    const rejected = [];
                    const verified = [];
                    for (const f of added) {
                        if (f.evidence.kind === 'asserted') { verified.push(f); continue; }
                        const corpus = await quoteCorpusOf(f.evidence.source);
                        if (corpus === null) {
                            rejected.push({ entity: f.entity, key: f.key, reason: '召回索引不可用，无法核验引文——先跑 taichu_index 存来源块，或检查 node 版本（需 22+）' });
                            continue;
                        }
                        if (corpus === '') {
                            rejected.push({ entity: f.entity, key: f.key, reason: `来源「${f.evidence.source}」还没进索引——先 taichu_index 把它存进来，证据闸才有原文可比` });
                            continue;
                        }
                        const err = verifyEvidence(f.evidence, corpus);
                        if (err !== null) rejected.push({ entity: f.entity, key: f.key, reason: err });
                        else verified.push(f);
                    }
                    stampRows(verified, stamp, 'F');
                    writeLedger(paths.facts, [...rawOf(paths.facts), ...verified]);
                    return { action: 'facts', turn, addedCount: verified.length, added: verified, conflicts, rejected, ledger: paths.facts };
                });
            }

            if (args.action === 'cognition') {
                const items = parseJsonParam(args.cognition, 'cognition');
                for (const [i, u] of items.entries()) {
                    if (u === null || typeof u !== 'object') throw new Error('cognition 数组元素必须是对象');
                    if (typeof u.source !== 'string' || u.source.trim() === '') {
                        throw new Error(`cognition[${i}] 缺 source——认知是可审计的声明，必须写清从哪知道的（消息/文档/指令）`);
                    }
                }
                return writeOp(turn, async (stamp) => {
                    const { added, regressions } = applyCognitionUpdates(loadCognition(), items, { turn, now });
                    stampRows(added, stamp, 'C');
                    writeLedger(paths.cognition, [...rawOf(paths.cognition), ...added]);
                    return { action: 'cognition', turn, addedCount: added.length, added, regressions, ledger: paths.cognition };
                });
            }

            if (args.action === 'pledge_setup') {
                if (typeof args.subject !== 'string' || args.subject.trim() === '') throw new Error('subject 必填（承诺主体）');
                if (typeof args.statement !== 'string' || args.statement.trim() === '') throw new Error('statement 必填（一句话写清承诺）');
                if (!Number.isInteger(args.dueTurn) || args.dueTurn < 1) {
                    throw new Error('dueTurn 必填（正整数）——没有到期轮号，承诺就永远不会显形，欠账治理就失效了');
                }
                return writeOp(turn, async (stamp) => {
                    const live = loadPledges();
                    const created = makePledge(live, {
                        subject: args.subject, action: args.statement,
                        createdTurn: turn, dueTurn: args.dueTurn,
                        note: typeof args.note === 'string' ? args.note : '',
                    });
                    const pledge = created[created.length - 1];
                    stampRows([pledge], stamp, 'P');
                    writeLedger(paths.pledges, [...rawOf(paths.pledges), pledge]);
                    return {
                        action: 'pledge_setup', turn, id: pledge.id, rowId: pledge.rowId, dueTurn: pledge.dueTurn,
                        overdueNow: overduePledges(created, turn).map((o) => o.id), ledger: paths.pledges,
                    };
                });
            }

            if (args.action === 'pledge_settle') {
                if (typeof args.id !== 'string' || args.id.trim() === '') throw new Error('id 必填（要结算的承诺 id）');
                if (args.status !== 'fulfilled' && args.status !== 'broken') throw new Error('status 只能 fulfilled/broken（单向状态机，登记是留痕，兑现与否由你判断）');
                return writeOp(turn, async () => {
                    const live = loadPledges();
                    const next = settlePledge(live, args.id, args.status, turn, { note: typeof args.note === 'string' ? args.note : '' });
                    const updated = next.find((p) => p.id === args.id);
                    writeLedger(paths.pledges, rawOf(paths.pledges).map((p) => (p.id === args.id ? updated : p)));
                    return { action: 'pledge_settle', turn, id: args.id, status: args.status, overdue: overduePledges(next, turn).map((o) => o.id) };
                });
            }

            if (args.action === 'derive') {
                const inputs = parseJsonParam(args.derivations, 'derivations');
                return writeOp(turn, async (stamp) => {
                    const live = loadDerivations();
                    const { added, rejected } = applyDerivations(live, inputs, { turn, now, facts: loadFacts() });
                    stampRows(added, stamp, 'D');
                    writeLedger(paths.derivations, [...rawOf(paths.derivations), ...added]);
                    return { action: 'derive', turn, addedCount: added.length, added, rejected, ledger: paths.derivations };
                });
            }

            if (args.action === 'skill') {
                let input;
                try {
                    input = JSON.parse(args.skill);
                } catch {
                    throw new Error('skill 必须是 JSON 对象字符串（形如 {"name":...}）');
                }
                if (input === null || typeof input !== 'object' || Array.isArray(input)) {
                    throw new Error('skill 必须是 JSON 对象字符串（形如 {"name":...}）');
                }
                return writeOp(turn, async (stamp) => {
                    const live = loadSkills();
                    const { added, skill } = recordSkill(live, input, { turn, now });
                    stampRows(added, stamp, 'K');
                    writeLedger(paths.skills, [...rawOf(paths.skills), ...added]);
                    return { action: 'skill', turn, skill, ledger: paths.skills };
                });
            }

            if (args.action === 'alias') {
                const inputs = parseJsonParam(args.aliases, 'aliases');
                return writeOp(turn, async () => {
                    const current = loadAliases();
                    const added = [];
                    for (let i = 0; i < inputs.length; i += 1) {
                        const a = inputs[i];
                        if (a === null || typeof a !== 'object') throw new Error(`aliases[${i}] 必须是对象`);
                        const alias = String(a.alias ?? '').trim();
                        const canonical = String(a.canonical ?? '').trim();
                        if (alias === '' || canonical === '') throw new Error(`aliases[${i}] 的 alias/canonical 都不能为空`);
                        if (alias === canonical) throw new Error(`aliases[${i}] 的 alias 不能等于 canonical（自己指向自己不是别名）`);
                        const cur = aliasTarget(alias, current);
                        if (cur !== null && cur !== canonical && args.replace !== true) {
                            throw new Error(`别名「${alias}」已指向「${cur}」——要改请显式传 replace=true（别名是实体时间线的锚，不允许悄悄改）`);
                        }
                        added.push({ alias, canonical, turn, now: nowIso(), note: typeof a.note === 'string' ? a.note : '' });
                    }
                    writeLedger(paths.aliases, [...current, ...added]);
                    return { action: 'alias', turn, addedCount: added.length, added, ledger: paths.aliases };
                });
            }

            if (args.action === 'feedback') {
                const inputs = parseJsonParam(args.feedback, 'feedback');
                return writeOp(turn, async () => {
                    const row = makeFeedbackRow({ turn, now: nowIso(), query: typeof args.query === 'string' ? args.query : '', hits: inputs });
                    writeLedger(paths.feedback, [...rawOf(paths.feedback), row]);
                    return { action: 'feedback', turn, recorded: row.hits.length, row, ledger: paths.feedback };
                });
            }

            if (args.action === 'propose') {
                const inputs = parseJsonParam(args.candidates, 'candidates');
                return writeOp(turn, async () => {
                    const rejected = [];
                    const acceptedProposals = [];
                    for (let i = 0; i < inputs.length; i += 1) {
                        let p;
                        try {
                            p = normalizeProposal(inputs[i], i);
                        } catch (err) {
                            rejected.push({ index: i, reason: err.message });
                            continue;
                        }
                        const corpus = await quoteCorpusOf(p.evidence.source);
                        const why = corpus === null
                            ? `来源「${p.evidence.source}」不在索引里，无法核验引文——先 taichu_index 存原文`
                            : verifyEvidence({ kind: 'quote', source: p.evidence.source, quote: p.evidence.quote }, corpus);
                        if (why !== null) {
                            rejected.push({ index: i, reason: why });
                            continue;
                        }
                        acceptedProposals.push(p);
                    }
                    if (acceptedProposals.length === 0 && rejected.length > 0) {
                        throw new Error(`候选全部未过证据闸：${rejected[0].reason}`);
                    }
                    const res = addCandidates(loadCandidates(), acceptedProposals, { turn, now });
                    writeLedger(paths.candidates, res.rows);
                    return {
                        action: 'propose', turn,
                        added: res.added.map((c) => ({ rowId: c.rowId, kind: c.kind })),
                        skipped: res.skipped,
                        rejected,
                        pending: pendingCandidates(res.rows).length,
                        next: '候选已进池（不参与召回/简报）。用户确认：node scripts/candidates.mjs list / accept --ids C1',
                    };
                });
            }

            if (args.action === 'candidates') {
                const pending = pendingCandidates(loadCandidates(), { limit: 50 });
                return {
                    action: 'candidates', turn, pending: pending.length,
                    rows: pending,
                    next: pending.length === 0 ? '没有待确认候选' : 'node scripts/candidates.mjs accept --ids <rowId,...> 逐条确认（accept 仍过证据闸）',
                };
            }

            // forget：撤销/擦除。破坏性动作必须由用户明确发起（confirmedByUser），
            // 且只能精确命中——不接受「删掉全部」这种模糊意图。
            const target = String(args.target ?? '').trim();
            if (!REVOCATION_TARGETS.includes(target)) {
                throw new Error(`target 必须是 ${REVOCATION_TARGETS.join(' / ')} 之一`);
            }
            if (config.forgetRequiresConfirmation && args.confirmedByUser !== true) {
                throw new Error('撤销/擦除是破坏性操作：必须由用户明确要求后传 confirmedByUser=true');
            }
            const reason = String(args.reason ?? '').trim();
            if (reason.length < 4) throw new Error('forget 必须带 reason（至少 4 字，进审计）');
            const mode = args.forgetMode ?? 'revoke';
            if (!['revoke', 'redact', 'purge'].includes(mode)) throw new Error('forgetMode 只能是 revoke/redact/purge');

            let match = null;
            if (args.match !== undefined && args.match !== null) {
                try {
                    match = JSON.parse(args.match);
                } catch {
                    throw new Error('match 必须是 JSON 对象字符串');
                }
                if (match === null || typeof match !== 'object' || Array.isArray(match) || Object.keys(match).length === 0) {
                    throw new Error('match 必须是非空 JSON 对象字符串');
                }
            }

            if (target === 'chunks') {
                const source = String(args.source ?? '').trim();
                if (source === '') throw new Error('target=chunks 需要 source（来源键）');
                const anchor = Number.isInteger(args.anchor) ? args.anchor : null;
                return writeOp(turn, async () => {
                    const revs = revocations();
                    const revocation = makeRevocation(revs, {
                        target, match: { source, ...(anchor !== null ? { anchor } : {}) },
                        mode, turn, reason, by: 'agent',
                    }, { now });
                    writeLedger(paths.revocations, [...revs, revocation]);
                    const { ok, db, reason: why } = await getIndex();
                    if (!ok) return { action: 'forget', turn, target, source, anchor, revocation, removed: 0, degraded: true, reason: why };
                    const removed = removeChunks(db, { source, anchor });
                    return { action: 'forget', turn, target, source, anchor, revocation, removed };
                });
            }

            const rowId = typeof args.rowId === 'string' && args.rowId.trim() !== '' ? args.rowId.trim() : null;
            if (rowId === null && match === null) throw new Error('forget 需要 rowId 或 match 精确定位（不做模糊删除）');
            return writeOp(turn, async () => {
                const revs = revocations();
                const revocation = makeRevocation(revs, {
                    target, mode, turn, reason, by: 'agent',
                    ...(rowId !== null ? { rowId } : { match }),
                }, { now });
                const raw = rawOf(paths[target]);
                const affected = raw.filter((row) => matchesRevocation(row, revocation));
                if (affected.length === 0) {
                    throw new Error(`没有命中任何行（target=${target}）——撤销必须精确命中，先用 recall/brief 核对 rowId`);
                }
                let next = raw;
                if (mode === 'purge') next = purgeRows(raw, [revocation], target);
                else if (mode === 'redact') next = applyRedactions(raw, [revocation], target);
                writeLedger(paths[target], next);
                writeLedger(paths.revocations, [...revs, revocation]);
                return {
                    action: 'forget', turn, target, mode, affected: affected.length,
                    rowIds: affected.map((r) => r.rowId ?? null), revocation,
                };
            });
        },
    });

    // ── ② taichu_recall ─────────────────────────────────────────────────────
    // 同会话注入去重（对齐灵枢 #739）：同一条记忆单会话内最多注入 2 次。
    // deduper 随 apply() 作用域创建，会话结束即弃——/compact 后宿主重挂即重置。
    const injectDeduper = makeInjectionDeduper(2);
    const recallTool = defineTool({
        name: 'taichu_recall',
        description: '太初召回：从已索引的来源块里检索「以前发生过什么/谁说过什么」。带 upto 只看截至第 N 轮的世界（时点闸门——回溯旧状态时用它，不要拿最新值糊）。引用结果时带出处（source#anchor:seq）。',
        parameters: {
            q: { type: 'string', required: true, description: '查询词。没命中就换更短的词或调低 minHitRatio。' },
            upto: { type: 'integer', description: '可选：只看 anchor ≤ upto 的块——「截至第 N 轮能知道什么」。' },
            limit: { type: 'integer', description: `可选：最多返回几条（默认 ${config.limit}）。` },
            minHitRatio: { type: 'number', description: `可选：精度闸门（默认 ${config.minHitRatio}）。` },
            turn: { type: 'integer', description: `可选：当前轮号——仅用于反馈重排的时间衰减（越旧的 used/wrong 权重越低，半衰期 ${config.feedbackHalfLifeTurns} 轮；不给 = 不衰减）。` },
        },
        async execute(args) {
            const { ok, db, reason } = await getIndex();
            if (!ok) return { degraded: true, reason, hits: [], rendered: [] };
            const limit = Number.isInteger(args.limit) && args.limit > 0 ? args.limit : config.limit;
            const minHitRatio = Number.isFinite(args.minHitRatio) ? args.minHitRatio : config.minHitRatio;
            const upTo = Number.isInteger(args.upto) && args.upto >= 0 ? args.upto : null;
            const r = await doSearch(db, args.q, { limit, minHitRatio, upTo, turn: Number.isInteger(args.turn) ? args.turn : null });
            // 渲染前逐条脱敏（写侧没脱的库内原文读侧兜底），再过去重 + 整轮注入帽。
            const lines = r.hits
                .map((h) => ({ key: `${h.source}#${h.anchor}:${h.seq}`, text: redactSecrets(renderHits([h])[0] ?? '') }))
                .filter((l) => l.text !== '')
                .filter((l) => injectDeduper.shouldInject(l.key));
            const capped = applyInjectionBudget(lines.map((l) => l.text), config.maxTotalRecallChars);
            return {
                degraded: r.degraded,
                reason: r.reason,
                hits: r.hits,
                rendered: capped.items,
                truncated: capped.truncated,
                mode: embedFn === null ? 'lexical' : 'hybrid',
            };
        },
    });

    // ── ③ taichu_brief ──────────────────────────────────────────────────────
    const briefTool = defineTool({
        name: 'taichu_brief',
        description: '太初简报：一次拿齐「世界状态 + 谁知道什么 + 欠着什么账 +（可选）相关召回」。会话开工、接手旧任务前先调它。超期承诺置顶——先处理欠的账，再谈新的。',
        parameters: {
            turn: { type: 'integer', description: '当前轮号（超期判定与时点标注用；不给 = 不判超期）。' },
            query: { type: 'string', description: '可选：顺带把「与这话题相关」的召回块也装进简报。' },
            entities: { type: 'string', description: '可选：只看这些实体（顿号分隔）。' },
            budgetChars: { type: 'integer', description: `可选：上下文预算（默认 ${config.budgetChars}）。` },
        },
        async execute(args) {
            const facts = loadFacts();
            const cognitionRows = loadCognition();
            const pledges = loadPledges();
            let hits = null;
            if (typeof args.query === 'string' && args.query.trim() !== '') {
                const { ok, db } = await getIndex();
                if (ok) {
                    const r = await doSearch(db, args.query, { limit: config.limit, minHitRatio: config.minHitRatio, turn: Number.isInteger(args.turn) ? args.turn : null });
                    hits = r.hits;
                }
            }
            const entities = typeof args.entities === 'string' && args.entities.trim() !== ''
                ? args.entities.split(/[、,]/).map((s) => s.trim()).filter(Boolean)
                : undefined;
            const aliasRows = loadAliases();
            const b = assembleBriefing({
                facts, cognitionRows, pledges, hits,
                canon: (e) => resolveEntity(e, aliasRows),
                derivations: loadDerivations(),
                skills: loadSkills(),
                currentTurn: Number.isInteger(args.turn) ? args.turn : null,
                entities,
                budgetChars: Number.isInteger(args.budgetChars) && args.budgetChars > 0 ? args.budgetChars : config.budgetChars,
            });
            // 注入副本脱敏：brief 的召回段可能带库内原文，凭据不得原样回显进模型上下文。
            return { text: redactSecrets(b.text), sections: b.sections, usedChars: b.usedChars, budgetChars: b.budgetChars };
        },
    });

    // ── ④ taichu_index ──────────────────────────────────────────────────────
    const indexTool = defineTool({
        name: 'taichu_index',
        description: '太初索引：把来源文本块存进召回索引（会话片段/文档/决定原文）。remember 的证据闸靠这里的原文核验引文——先 index 再 remember。anchor 是来源的轮号/序号；内容变了重发同 key 即增量更新。',
        parameters: {
            docs: { type: 'string', required: true, description: 'JSON 数组字符串 [{"source":"会话id或文档名","anchor":3,"seq":0,"label":"可选标签","text":"原文"}]。' },
        },
        async execute(args) {
            const { ok, db, reason } = await getIndex();
            if (!ok) return { degraded: true, reason, added: 0, updated: 0, skipped: 0 };
            const docs = parseJsonParam(args.docs, 'docs');
            const r = upsertChunks(db, docs);
            // embedding 开启时：增量补向量（只嵌新增/变更块）；失败降级词法，不拦索引
            let embedding = null;
            if (embedFn !== null) {
                const v = await syncVectors(db, embedFn);
                embedding = v.degraded
                    ? { degraded: true, reason: v.reason, embedded: v.embedded }
                    : { degraded: false, embedded: v.embedded, skipped: v.skipped };
            }
            return { degraded: false, ...r, embedding };
        },
    });

    // ── ⑤ taichu_entities：实体图（派生视图，零模型，只读不写）──────────────
    const entitiesTool = defineTool({
        name: 'taichu_entities',
        description: [
            '太初实体图：把三本账+推论账里的实体归并成节点、共现成边（别名已归一）。',
            '给 turn 可看「第 N 轮的世界网络」——实体图自带时点，能被冻结回放。',
            '边只来自证据锚定：同一 evidence.source 或同一推论内的共现，不是字面巧合。',
            '只读派生视图：不写账本，改图要改账（或登记别名）。',
        ].join('\n'),
        parameters: {
            turn: { type: 'integer', description: '可选：as-of 轮号——只看第 N 轮及以前的数据。' },
            limit: { type: 'integer', description: '可选：最多返回多少个节点（默认 50，上限 200）。' },
            extract: { type: 'boolean', description: '只读：从最近 500 个索引块抽别名候选（中文（缩写）形式，带证据），确认后走 remember action=alias 登记。' },
        },
        async execute(args) {
            if (args.extract === true) {
                const { ok, db, reason } = await getIndex();
                if (!ok) return { degraded: true, reason, candidates: [] };
                const rows = db.prepare('SELECT source, anchor, text FROM chunks ORDER BY anchor DESC LIMIT 500').all();
                const known = new Set(loadAliases().map((a) => a.alias));
                return {
                    degraded: false,
                    candidates: extractAliasCandidates(rows, { knownAliases: known }),
                    next: '候选只是提示：确认后用 remember action=alias 登记（别名是实体时间线的锚，人工确认后才落账）',
                };
            }
            const g = buildGraph({
                facts: loadFacts(), cognition: loadCognition(), pledges: loadPledges(),
                derivations: loadDerivations(), aliasRows: loadAliases(),
                turn: Number.isInteger(args.turn) ? args.turn : null,
            });
            const limit = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 200) : 50;
            return {
                degraded: false,
                stats: g.stats,
                nodes: g.nodes.slice(0, limit),
                edges: g.edges.slice(0, limit * 2),
                truncated: g.nodes.length > limit,
            };
        },
    });

    // ── ⑥ taichu_deliberate：动作前置判定（元认知治理，零模型）────────────
    // 为什么：当前 4 个工具都是「读写记忆」，缺「动作治理」——
    // 模型决定执行一个动作前，没有代码检查"这个动作会不会让账本里的
    // 承诺超期、打破某条事实的依赖、在认知盲区上操作"。
    // deliberate 是只读纯函数：查三本账 → 返回 warnings，不写任何状态。
    // 不收敛（warnings 非空）→ 宿主/用户裁决，不靠模型自觉。
    const deliberateTool = defineTool({
        name: 'taichu_deliberate',
        description: [
            '太初动作前置判定：执行不可逆动作前，检查三本账里的硬约束。',
            '输入 { subject, action, turn }，返回 warnings 数组：',
            '· 有超期承诺且主体匹配 → 「你还有超期承诺未结算」；',
            '· 有事实依赖断裂且涉及目标实体 → 「前提已变，执行前需确认」；',
            '· 认知账本里主体对目标域是 doesNotKnow → 「你不知道 X 就做 X，先补认知」。',
            'warnings 为空 = 放行；非空 = 把警告呈给用户，由用户裁决。',
        ].join('\n'),
        parameters: {
            subject: { type: 'string', required: true, description: '动作主体（如 agent、用户、老周）。' },
            action: { type: 'string', required: true, description: '要做的动作描述。' },
            turn: { type: 'integer', description: '当前轮号（超期判定时点；不给 = 不判超期）。' },
        },
        execute(args) {
            const facts = loadFacts();
            const cognitionRows = loadCognition();
            const pledges = loadPledges();
            const warnings = [];

            // ① 超期承诺：主体匹配且已超期 → 硬告警
            if (Number.isInteger(args.turn) && args.turn >= 1) {
                const overdue = overduePledges(pledges, args.turn);
                for (const o of overdue) {
                    if (o.subject === args.subject) {
                        warnings.push({
                            type: 'overdue-pledge',
                            detail: `超期承诺 ${o.id}（第${o.dueTurn}轮到期）：${o.subject} 承诺「${o.action}」——先处理再谈新动作`,
                        });
                    }
                }
            }

            // ② 事实依赖断裂：涉及目标实体的事实有 stale/broken 依赖 → 告警
            if (Number.isInteger(args.turn) && args.turn >= 1) {
                const depWarnings = dependencyWarnings(facts, args.turn);
                for (const w of depWarnings) {
                    // 只报与 action 里提到的 entity 相关的依赖失效
                    const entityInAction = facts.some((f) =>
                        f.entity === w.entity &&
                        String(args.action).includes(f.entity)
                    ) || String(args.action).includes(w.entity);
                    if (entityInAction || w.broken.length > 0 || w.stale.length > 0) {
                        const parts = [];
                        if (w.broken.length > 0) parts.push(`断链 ${w.broken.map((b) => `${b.entity}·${b.key}`).join('、')}`);
                        if (w.stale.length > 0) parts.push(`前提变了 ${w.stale.map((x) => `${x.entity}·${x.key}→${x.current}`).join('、')}`);
                        warnings.push({
                            type: 'dependency',
                            detail: `${w.entity}·${w.key}（第${w.turn}轮）：${parts.join('；')}——执行前需确认`,
                        });
                    }
                }
            }

            // ③ 认知盲区：subject 对 action 涉及的 info 是 doesNotKnow → 告警
            if (Number.isInteger(args.turn) && args.turn >= 1) {
                const flat = cognitionFlatRows(cognitionRows, { atTurn: args.turn });
                for (const row of flat) {
                    if (row.subject === args.subject && row.verb === 'doesNotKnow') {
                        if (String(args.action).includes(row.info)) {
                            warnings.push({
                                type: 'cognition-gap',
                                detail: `你不知道「${row.info}」（第${row.turn}轮记录为 doesNotKnow）——先补认知再做`,
                            });
                        }
                    }
                }
            }

            return {
                ok: warnings.length === 0,
                warnings,
            };
        },
    });

    ctx.tools.register(rememberTool);
    ctx.tools.register(recallTool);
    ctx.tools.register(briefTool);
    ctx.tools.register(indexTool);
    ctx.tools.register(deliberateTool);
    ctx.tools.register(entitiesTool);
    markBoot('tools-registered');

    // ── ③ web 面板节点半：/api/taichu/*（全只读）────────────────────────────
    // 数组形式 inject：webServer 缺席（MCP 独立模式/旧宿主）只有那条 fiber 不交付，
    // 工具与提示词照常 mount——绝不为主面板把整个插件挂成 pending。
    if (config.panelEnabled && typeof ctx.inject === 'function') {
        const apiHandler = createApiHandler({
            root, version: pluginVersion,
            config: { minHitRatio: config.minHitRatio, embeddingEnabled: config.embeddingEnabled, autoOpenPanel: config.autoOpenPanel },
            getEmbedder: () => embedFn,
            getIndex,
        });
        markBoot('web-queued（等 webServer 服务）');
        ctx.inject(['webServer'], (wctx) => {
            wctx.effect(() => wctx.webServer.register({
                kind: 'prefix',
                path: PREFIX,
                handler: apiHandler,
            }), 'taichu-memory: server-api');
            markBoot('web-registered');
            logger?.info?.(`[taichu-memory] 面板 API 已挂载：${PREFIX}/*（只读）`);
        });
    }

    // ── ② 常驻系统提示：记忆纪律（闸门在工具层，这里只说什么时候必须用）──────
    ctx.systemPrompt?.section?.({
        name: 'tool:taichu-memory',
        order: 120,
        text: [
            'taichu-memory（太初）记忆纪律——你是 agent，记忆由你自主维护；工具只强制「写入必须带原文证据」，不替你决定、也不让用户批：',
            '1. **主动落账，不等用户提醒**：会话里出现**世界的状态变化**（用户的部署/偏好/约束、项目决定、资源归属、纠错、新承诺）就立刻 taichu_remember 落账——先 taichu_index 存原文，再带 source+quote 写入（quote 摘自原句，改写转述会被代码拒）。这是你的事，别等用户说「记一下」。',
            '2. 被纠正时同时落 cognition（doesNotKnow→knows 由账本自动顶掉；每条必须带 source，写清你从哪知道的）；「还没搞清的事」也落 doesNotKnow。',
            '3. 答复「以前说过什么/之前定了什么」之前先 taichu_recall 检索，引用带出处（source#anchor:seq）；回溯「当时」用 upto 时点闸门，不要拿最新值糊。',
            '4. 接手任务/开工前先 taichu_brief 拿简报；超期承诺置顶，先清欠账。立了承诺就 pledge_setup 登记 dueTurn，兑现/违约用 pledge_settle 留痕。',
            '5. turn 是当前会话轮号，单调递增；回填更早轮次会被标 backfilled（strictTurns 开启时直接拒收）；同一锚内改值会被拒绝——世界真的变了就落到实际变化的轮号并备注。',
            '6. 执行不可逆动作前过 taichu_deliberate；warnings 非空时把警告呈给用户。',
            '7. 从已落账事实推出新结论（加总/换算/对照）用 derive 落推论，不要把推论当事实写入 facts——推论带置信度、前提失效会被代码顶出来。做成了一件事（成功的流程或失败的教训）用 skill 记下来：下次同类任务先 recall 一遍。',
            '8. **会话收尾对账**：结束前回看本轮 taichu_index 过的原文，凡出现「状态变化/承诺/认知转变」却还没落账的，补一条 taichu_remember 再收尾——漏记比多记更糟。',
            '9. **撤销是用户的权利**：只有用户明确要求删除/纠正某条记忆时才调 forget（带 confirmedByUser=true 与 reason）；你自己不能凭判断删账。',
            '10. 同一实体出现不同写法（user/用户、TKE 集群/生产集群）时先用 remember action=alias 登记别名再查账——别名是实体时间线的锚；要改旧映射必须显式 replace=true，别悄悄改历史。想看「谁和谁有关」用 taichu_entities（给 turn 就是当时的网络）。',
            '11. **召回之后给反馈**：真正用了哪条来源、哪条是错的，用 remember action=feedback 打 used/ignored/wrong——判错的来源下次排序自动退后。反馈只影响排序，不删记忆。',
            '12. **自动召回已开启**：宿主会把与本轮输入相关的记忆自动注入上下文（段落抬头【太初自动召回】），你不必为了「有没有相关记忆」先查一遍；但那只是线索，引用事实前仍按第 3 条核实出处与时点。',
            '13. **抽取候选代替手写全文**：收尾对账时，把抽到的 facts/别名用 remember action=propose 写入候选池（每条带 source+quote 过证据闸）；候选不进召回，等用户用 `node scripts/candidates.mjs accept` 逐条确认后才落账——你只负责抽得准，不替用户拍板。',
            '14. **自动抽取已接进会话**：用户消息里带「记住/以后/约定/别再」这类指令句会被宿主自动抽成候选写进待确认池（只进 pending，不落账、不进召回）；你不需要重复 propose，用 remember action=candidates 看池子，提醒用户 `node scripts/candidates.mjs accept` 确认即可。',
            '裁决权：你自主写入（带证据过闸即入账）；用户可要求你用 forget 撤销/擦除任何一条（留审计），但**事前不需要用户批**。',
        ].join('\n'),
    });

    logger?.info?.(`[taichu-memory] 已挂载：账本 ${root}，6 工具，asserted=${config.allowAsserted ? '开放' : '禁用'}，检索=${config.embeddingEnabled ? `hybrid(${config.embeddingModel})` : 'lexical'}，自动召回=${config.autoRecall ? `开(${config.autoRecallHits}条/${config.autoRecallChars}字)` : '关'}`);
}
