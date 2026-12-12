// lib/dsh-entry.js — taichu-memory 的 DSH 宿主入口（cordis 插件）。
//
// 装载即做三件事：
//   ① 注册 5 个 taichu_* 工具（证据闸 / 时点闸门 / 状态机 / 动作治理全部在工具层强制）；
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

import { ledgerPaths, readLedger, writeLedger } from './store.js';
import { applyFactUpdates, verifyEvidence, dependencyWarnings } from './facts.js';
import { applyCognitionUpdates, cognitionFlatRows } from './cognition.js';
import { makePledge, settlePledge, overduePledges } from './pledges.js';
import { openIndex, upsertChunks, searchChunks, hybridSearch, syncVectors, renderHits } from './recall.js';
import { makeEmbedder } from './embedding.js';
import { assembleBriefing } from './briefing.js';
import { createApiHandler, PREFIX } from './web.js';
import { homedir } from 'node:os';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';

/** Cordis 插件名——必须与 cordis.patch.yml 的行 id 一致。 */
export const name = 'taichu-memory';

/** 依赖的宿主服务。故意**不声明 fs**（账本走 node:fs 落 ~/.taichu，跨会话全局，不在会话沙箱里）、
 *  **不声明 llm**（太初零模型——声明了可能让 mount 被无限推迟，novel-forge 同款教训）。 */
export const inject = ['tools', 'systemPrompt'];

export const Config = z.object({
    /** 账本与索引根目录。空 = ~/.taichu（跨会话全局记忆，不放会话沙箱里）。 */
    root: z.string().default(''),
    /** taichu_brief 的上下文预算（字符）。 */
    budgetChars: z.number().default(6000),
    /** taichu_recall 默认返回条数。 */
    limit: z.number().default(8),
    /** 召回精度闸门（0-1）：长查询靠它挡噪声，记不清时调低。 */
    minHitRatio: z.number().default(0.25),
    /** asserted 类事实（人工声明、免引文）是否允许经工具写入。默认 false：
     *  asserted 是**人**的裁决权——模型不许用「转为人工声明」绕过证据闸。 */
    allowAsserted: z.boolean().default(false),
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
    if (!Number.isFinite(Number(c.budgetChars)) || Number(c.budgetChars) <= 0) c.budgetChars = 6000;
    if (!Number.isFinite(Number(c.limit)) || Number(c.limit) <= 0) c.limit = 8;
    if (!Number.isFinite(Number(c.minHitRatio)) || Number(c.minHitRatio) < 0 || Number(c.minHitRatio) > 1) c.minHitRatio = 0.25;
    c.allowAsserted = c.allowAsserted === true;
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
    const paths = ledgerPaths(root);
    const logger = ctx.logger;

    // ── 账本 io（惰性：首次调用才读盘）─────────────────────────────────────
    const loadFacts = () => readLedger(paths.facts).rows;
    const loadCognition = () => readLedger(paths.cognition).rows;
    const loadPledges = () => readLedger(paths.pledges).rows;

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
    const doSearch = async (db, q, { limit, minHitRatio, upTo = null } = {}) => {
        if (embedFn === null) {
            return { degraded: false, reason: null, hits: searchChunks(db, q, { limit, minHitRatio, upTo }) };
        }
        const eq = await embedQuery(q);
        if (eq.degraded) {
            // 向量侧降级：词法兜底，降级原因如实上报——绝不静默吞
            return { degraded: true, reason: eq.reason, hits: searchChunks(db, q, { limit, minHitRatio, upTo }) };
        }
        return { degraded: false, reason: null, hits: hybridSearch(db, q, eq.vec, { limit, minHitRatio, upTo }) };
    };
    const quoteCorpusOf = async (source) => {
        const { ok, db } = await getIndex();
        if (!ok) return null; // 索引不可用：无法验引文，调用方 fail-closed
        const rows = db.prepare('SELECT text, seq FROM chunks WHERE source = ? ORDER BY seq').all(String(source ?? ''));
        return rows.map((r) => r.text).join('\n');
    };

    const needTurn = (t) => {
        if (!Number.isInteger(t) || t < 1) throw new Error('turn 必填且是正整数——当前会话轮号（时间锚），记忆没有锚点就不可能时点重放');
        return t;
    };
    const needNow = () => new Date().toISOString();

    // ── ① taichu_remember ──────────────────────────────────────────────────
    const rememberTool = defineTool({
        name: 'taichu_remember',
        description: [
            '太初记忆账本：把「世界的状态」落账（不是聊天记录）。四个动作：',
            'facts=事实（世界是什么样；每条必须带 source+quote 证据，quote 逐字回已索引的来源文本校验，改写转述会被拒）；',
            'cognition=认知（谁以为世界是什么样，verb 只有 knows/doesNotKnow；被纠正后 knows 自动顶掉 doesNotKnow）；',
            'pledge_setup=立承诺（subject+statement+dueTurn，到期未结算会被 brief 置顶点名）；',
            'pledge_settle=结算承诺（id+status: fulfilled/broken，单向状态机）。',
            '先 taichu_index 存来源块，再 remember 落账——证据闸靠索引里的原文闭环。',
        ].join(''),
        parameters: {
            action: { type: 'string', required: true, enum: ['facts', 'cognition', 'pledge_setup', 'pledge_settle'], description: '四选一。' },
            turn: { type: 'integer', required: true, description: '当前会话轮号（时间锚，单调递增）。' },
            facts: { type: 'string', description: 'action=facts 必填：JSON 数组字符串 [{"entity":"用户","key":"部署环境","value":"TKE","note":"","source":"会话id或文档名","quote":"来源原句","dependsOn":[{"entity":"迁移","key":"方案","expected":"影子库先行"}]}]。quote 必须摘自来源原句（忽略空白差异逐字命中）；asserted 类写入默认禁用（见插件配置 allowAsserted）；dependsOn 可选，声明「本事实成立依赖某实体·键」，断链/前提变了由代码算出硬告警。' },
            cognition: { type: 'string', description: 'action=cognition 必填：JSON 数组字符串 [{"subject":"agent","verb":"knows|doesNotKnow","info":"一句话"}]。' },
            subject: { type: 'string', description: 'pledge_setup 必填：承诺主体。' },
            statement: { type: 'string', description: 'pledge_setup 必填：一句话写清承诺了什么。' },
            dueTurn: { type: 'integer', description: 'pledge_setup：到期轮号（到期未结算 = 代码可判定的硬告警）。' },
            id: { type: 'string', description: 'pledge_settle 必填：承诺 id（P1、P2…，setup 返回）。' },
            status: { type: 'string', description: 'pledge_settle 必填：fulfilled（兑现）/ broken（违约）。' },
            note: { type: 'string', description: '可选备注。' },
        },
        async execute(args) {
            const turn = needTurn(args.turn);
            const now = needNow();
            if (args.action === 'facts') {
                const items = parseJsonParam(args.facts, 'facts');
                const prepared = items.map((u) => {
                    if (u === null || typeof u !== 'object') throw new Error('facts 数组元素必须是对象');
                    if (u.asserted === true && !config.allowAsserted) {
                        throw new Error(`「${u.entity}.${u.key}」要求 asserted 写入（免引文）——那是人工裁决权，模型不可用。带 source+quote 走 quote 证据；确属人工迁移让用户在配置里开 allowAsserted`);
                    }
                    return {
                        entity: u.entity, key: u.key, value: u.value,
                        note: typeof u.note === 'string' ? u.note : '',
                        evidence: u.asserted === true
                            ? { kind: 'asserted', source: u.source }
                            : { source: u.source, quote: u.quote },
                        ...(Array.isArray(u.dependsOn) ? { dependsOn: u.dependsOn } : {}),
                    };
                });
                const { facts, added, conflicts } = applyFactUpdates(loadFacts(), prepared, { turn, now });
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
                if (rejected.length > 0) {
                    // 有拒收行：只把通过的证据行落账（部分成功对账可见），账本仍原子写。
                    // 同 entity+key 同锚最多落一行（applyFactUpdates 冲突闸保证），按 key 剔除是安全的。
                    const rejectedKeys = new Set(rejected.map((r) => `${r.entity}\u0000${r.key}`));
                    const kept = facts.filter((f) => !(f.turn === turn && rejectedKeys.has(`${f.entity}\u0000${f.key}`)));
                    writeLedger(paths.facts, kept);
                    return { action: 'facts', turn, addedCount: verified.length, added: verified, conflicts, rejected, ledger: paths.facts };
                }
                writeLedger(paths.facts, facts);
                return { action: 'facts', turn, addedCount: verified.length, added: verified, conflicts, rejected: [], ledger: paths.facts };
            }
            if (args.action === 'cognition') {
                const items = parseJsonParam(args.cognition, 'cognition');
                const { rows } = applyCognitionUpdates(loadCognition(), items, { turn, now });
                writeLedger(paths.cognition, rows);
                return { action: 'cognition', turn, addedCount: items.length, ledger: paths.cognition };
            }
            if (args.action === 'pledge_setup') {
                if (typeof args.subject !== 'string' || args.subject.trim() === '') throw new Error('subject 必填（承诺主体）');
                if (typeof args.statement !== 'string' || args.statement.trim() === '') throw new Error('statement 必填（一句话写清承诺）');
                const pledges = makePledge(loadPledges(), {
                    subject: args.subject, action: args.statement,
                    createdTurn: turn, dueTurn: args.dueTurn ?? null,
                    note: typeof args.note === 'string' ? args.note : '',
                });
                writeLedger(paths.pledges, pledges);
                const created = pledges[pledges.length - 1];
                return { action: 'pledge_setup', turn, id: created.id, dueTurn: created.dueTurn, ledger: paths.pledges };
            }
            // pledge_settle
            if (typeof args.id !== 'string' || args.id.trim() === '') throw new Error('id 必填（要结算的承诺 id）');
            if (args.status !== 'fulfilled' && args.status !== 'broken') throw new Error('status 只能 fulfilled/broken（单向状态机，登记是留痕，兑现与否由你判断）');
            const pledges = settlePledge(loadPledges(), args.id, args.status, turn, { note: typeof args.note === 'string' ? args.note : '' });
            writeLedger(paths.pledges, pledges);
            return { action: 'pledge_settle', turn, id: args.id, status: args.status, overdue: overduePledges(pledges, turn).map((o) => o.id) };
        },
    });

    // ── ② taichu_recall ─────────────────────────────────────────────────────
    const recallTool = defineTool({
        name: 'taichu_recall',
        description: '太初召回：从已索引的来源块里检索「以前发生过什么/谁说过什么」。带 upto 只看截至第 N 轮的世界（时点闸门——回溯旧状态时用它，不要拿最新值糊）。引用结果时带出处（source#anchor:seq）。',
        parameters: {
            q: { type: 'string', required: true, description: '查询词。没命中就换更短的词或调低 minHitRatio。' },
            upto: { type: 'integer', description: '可选：只看 anchor ≤ upto 的块——「截至第 N 轮能知道什么」。' },
            limit: { type: 'integer', description: `可选：最多返回几条（默认 ${config.limit}）。` },
            minHitRatio: { type: 'number', description: `可选：精度闸门（默认 ${config.minHitRatio}）。` },
        },
        async execute(args) {
            const { ok, db, reason } = await getIndex();
            if (!ok) return { degraded: true, reason, hits: [], rendered: [] };
            const limit = Number.isInteger(args.limit) && args.limit > 0 ? args.limit : config.limit;
            const minHitRatio = Number.isFinite(args.minHitRatio) ? args.minHitRatio : config.minHitRatio;
            const upTo = Number.isInteger(args.upto) && args.upto >= 0 ? args.upto : null;
            const r = await doSearch(db, args.q, { limit, minHitRatio, upTo });
            return {
                degraded: r.degraded,
                reason: r.reason,
                hits: r.hits,
                rendered: renderHits(r.hits),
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
                    const r = await doSearch(db, args.query, { limit: config.limit, minHitRatio: config.minHitRatio });
                    hits = r.hits;
                }
            }
            const entities = typeof args.entities === 'string' && args.entities.trim() !== ''
                ? args.entities.split(/[、,]/).map((s) => s.trim()).filter(Boolean)
                : undefined;
            const b = assembleBriefing({
                facts, cognitionRows, pledges, hits,
                currentTurn: Number.isInteger(args.turn) ? args.turn : null,
                entities,
                budgetChars: Number.isInteger(args.budgetChars) && args.budgetChars > 0 ? args.budgetChars : config.budgetChars,
            });
            return { text: b.text, sections: b.sections, usedChars: b.usedChars, budgetChars: b.budgetChars };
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

    // ── ⑤ taichu_deliberate：动作前置判定（元认知治理，零模型）────────────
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

    // ── ③ web 面板节点半：/api/taichu/*（全只读）────────────────────────────
    // 数组形式 inject：webServer 缺席（MCP 独立模式/旧宿主）只有那条 fiber 不交付，
    // 工具与提示词照常 mount——绝不为主面板把整个插件挂成 pending。
    if (config.panelEnabled && typeof ctx.inject === 'function') {
        const require = createRequire(import.meta.url);
        const version = require('../package.json').version;
        const apiHandler = createApiHandler({
            root, version,
            config: { minHitRatio: config.minHitRatio, embeddingEnabled: config.embeddingEnabled, autoOpenPanel: config.autoOpenPanel },
            getEmbedder: () => embedFn,
            getIndex,
        });
        ctx.inject(['webServer'], (wctx) => {
            wctx.effect(() => wctx.webServer.register({
                kind: 'prefix',
                path: PREFIX,
                handler: apiHandler,
            }), 'taichu-memory: server-api');
            logger?.info?.(`[taichu-memory] 面板 API 已挂载：${PREFIX}/*（只读）`);
        });
    }

    // ── ② 常驻系统提示：记忆纪律（闸门在工具层，这里只说什么时候必须用）──────
    ctx.systemPrompt?.section?.({
        name: 'tool:taichu-memory',
        order: 120,
        text: [
            'taichu-memory（太初）记忆纪律——约束由工具强制，绕不过去：',
            '1. 会话里出现**世界的状态变化**（用户的部署/偏好/约束、项目决定、资源归属、纠错）就立刻 taichu_remember action=facts 落账——每条必须带 source+quote，quote 摘自原句（改写转述会被代码拒绝）；来源还没进索引就先 taichu_index 存原文。别拿「我记得」代替落账。',
            '2. 被纠正时同时落 cognition（doesNotKnow→knows 由账本自动顶掉）；「还没搞清的事」也落 doesNotKnow——认知账本是「谁以为世界是什么样」。',
            '3. 答复「以前说过什么/之前定了什么」之前先 taichu_recall 检索，引用带出处（source#anchor:seq）；回溯「当时」的状态用 upto 时点闸门，不要拿最新值糊——最新值会说谎。',
            '4. 接手任务/开工前先 taichu_brief 拿简报；超期承诺置顶，先清欠账再接新活。立了承诺（「周五前给你」）就 pledge_setup 登记 dueTurn，兑现/违约用 pledge_settle 留痕。',
            '5. turn 是当前会话轮号，单调递增；同一锚内改值会被拒绝——世界真的变了就落到实际变化的轮号并备注。',
            '6. 执行不可逆动作前过 taichu_deliberate；warnings 非空时把警告呈给用户，由用户裁决——不靠模型自觉。',
        ].join('\n'),
    });

    logger?.info?.(`[taichu-memory] 已挂载：账本 ${root}，5 工具，asserted=${config.allowAsserted ? '开放' : '禁用'}，检索=${config.embeddingEnabled ? `hybrid(${config.embeddingModel})` : 'lexical'}`);
}
