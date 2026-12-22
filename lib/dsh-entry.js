// lib/dsh-entry.js — taichu-memory 的 DSH 宿主入口（cordis 插件）。
//
// 装载即做三件事：
//   ① 注册 7 个 taichu_* 工具（证据闸 / 时点闸门 / 状态机 / 动作治理全部在工具层强制）；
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
import { applyFactUpdates, verifyEvidence, dependencyWarnings, queryFacts, factsAt, normEvidence, latestFactRows, chainRowIds } from './facts.js';
import { dupGate } from './dup-gate.js';
import { healReport } from './heal-report.js';
import { applyCognitionUpdates, cognitionFlatRows } from './cognition.js';
import { makePledge, settlePledge, overduePledges, claimPledge, releasePledge, readyPledges, openPledges, parentPledgeStatus } from './pledges.js';
import { makeHandoff, claimHandoff, pendingHandoffs, handoffDigest } from './handoff.js';
import { compactSuggestions, compactFactsToCandidates } from './compact.js';
import { planStamp, stampRows, readClock } from './clock.js';
import {
    REVOCATION_TARGETS, matchesRevocation, makeRevocation,
    filterRevoked, purgeRows, applyRedactions,
} from './revoke.js';
import { applyDerivations } from './derivations.js';
import { recordSkill } from './skills.js';
import { resolveEntity, aliasTarget, buildGraph } from './entities.js';
import { makeFeedbackRow, sourceScores } from './feedback.js';
import { recencyWeight, quietWindow } from './decay.js';
import { detectConflicts } from './conflicts.js';
import { applyAbstractions, consolidationCandidates, abstractionDigest, abstractionWarnings, bindConsolidationEvidence } from './consolidate.js';
import { extractAliasCandidates } from './extract.js';
import { AutoRecallState, AUTO_RECALL_CONTEXT_NAME, upsertAssembledContext, userTextOf } from './auto-recall.js';
import { makeActivityRow, appendActivityRow, readActivityRows } from './activity.js';
import { AutoProposeState, AUTO_PROPOSE_SOURCE } from './auto-propose.js';
import { addCandidates, pendingCandidates, countPending, normalizeProposal } from './candidates.js';
import { nlCorrections } from './nl-correct.js';
import { surfaceConflicts } from './facts.js';
import { forgetPlan } from './forget-plan.js';
import { reflectionCandidates } from './conflicts.js';
import { isSelfInstruction } from './mine.js';
import { capTrust, trustCeiling } from './trust.js';
import { taskFeedback, skillLesson, lessonForTask } from './learning.js';
import { applyPiiGate } from './pii-gate.js';
import { markCold, hotOnly, coldCount } from './retention.js';
import { renderTaskCanvas, canvasLines } from './canvas.js';
import { importFacts, importTurn } from './import.js';
import { makePage, refreshPage, pageDigest } from './pages.js';
import { openIndex, upsertChunks, searchChunks, hybridSearch, syncVectors, renderHits, renderHitsExplain, removeChunks, sourceCorpus, scopeTag, matchScope } from './recall.js';
import { entityLane, temporalEntityLane } from './entity-lane.js';
import { reconcileFacts } from './reconcile.js';
import { usageStats, obsoleteTargets } from './usage.js';
import { isNoisyStream } from './noise.js';
import { makeEmbedder } from './embedding.js';
import { makeChatClient, parseLlmJsonArray } from './llm.js';
import { extractSemantic } from './semantic-extract.js';
import { draftAbstractions } from './consolidate-llm.js';
import { assembleBriefing } from './briefing.js';
import { applyInjectionBudget, makeInjectionDeduper } from './inject-budget.js';
import { redactSecrets } from './redact.js';
import { createApiHandler, PREFIX } from './web.js';
import { homedir } from 'node:os';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
    // ── 轮迹账本（v0.27.0，借鉴 dsh-mnemon turn activity）：宿主按轮记录「记忆有没有被用过」──
    /** 每轮自动注入 + 显式检索落 activity.json（观察流，FIFO 封顶 2000 行）。
     *  usageStats 的 attempts 分母由此完整——此前只有模型显式 feedback 才有账，
     *  谁都不声明分母就是残的。关 = 零写、行为回 v0.28。 */
    activityLedger: z.boolean().default(true),
    // ── 实体链接检索路（v0.23.0，借鉴 mem0 的 entity-linking retrieval + MCP memory server）──
    // 第三信号：查询词命中已登记实体/别名 → 拉该实体现行事实，并入 RRF。纯词法零模型，
    // 查「user」能命中 用户·部署环境（别名归一），不依赖向量。缺省关 = 老两路检索零变化。
    entityLane: z.boolean().default(false),
    // 时点感知（P2，mem0 的 temporal reasoning 词法近似）：开启后 entityLane 按查询触发词
    // 选「现行值 / 第 N 轮 as-of」。纯词法，认不出 = 现行（零变化）。
    temporalLane: z.boolean().default(false),
    // 可解释检索（v0.23.0，agentdb explain_recall）：hit 带 contrib（哪几路把它顶上）。
    // 纯标注不改账，缺省关（老 hit 无 contrib 字段，零变化）。
    explainRecall: z.boolean().default(false),
    // ── 读侧 reconcile / 使用口径 / 噪声闸（v0.24.0，借鉴 dsh-prime-memory 核对器纪律 + honcho 纯规则形态）──
    // 读侧回核（P0）：taichu_remember action=reconcile 把现行/历史事实对着来源原文回核，
    // 三态 supported/superseded/unverifiable——**证据缺失一律 unverifiable，永不判冲突**
    // （假阳性比漏检更糟：误判会驱动人去「修正」一条本来正确的记忆）。纯读不写账，缺省动作恒可用。
    // topN 使用口径 + 显式过时声明（P1）：usageStats 按「进召回榜才算尝试、判 used 才算使用」
    // 出使用率；verdict=obsolete 带 target:{entity,key} 人声明过时 → forgetPlan 排撤除队首。
    // 数据面全走既有 feedback 账本，零新文件；obsolete verdict 老消费者（sourceScores）零感知。
    // 纯规则噪声闸（P2，honcho organizer 形态）：机器流指纹（≥70% 消息同一开头骨架）的会话
    // 不喂 autoPropose——告警/CI/webhook 转发不是当事人偏好。缺省关 = 老行为零变化。
    noiseGate: z.boolean().default(false),
    // 承诺程度轴（v0.26.0，cairn claim-qualification 词法版）：开 = autoPropose 自动抽出的
    // 候选打 commitment=considered（随口偏好 ≠ 拍板决定，落账后简报标「·仅考虑」）；
    // 人显式 commitment=rejected 的现行值读侧摘出（不进简报/召回，留痕不删）。
    // 缺省关 = 自动抽取零标注（老行为）；显式字段（facts 动作 commitment 参数）不受开关管。
    commitmentAxis: z.boolean().default(false),
    // 近重复预筛（v0.25.0 P0，llm-wiki gate 词法版）：autoPropose 进池前对同实体现行键做
    // 值归一比对——同件事换个键在捞的不重复进池（池不腐），warn 指明已有键。缺省关。
    dupPreFilter: z.boolean().default(false),
    // ── 自动抽取候选（v0.10.0）：会话里「记住/以后/约定」类指令句自动进候选池 ──
    /** 是否自动把记忆指令句写进候选池（只进 pending：不落账、不进召回、不进简报，用户 accept 才生效）。 */
    autoPropose: z.boolean().default(true),
    /** 每条用户消息最多自动抽几条候选（小步确认，不刷屏）。 */
    autoProposeMaxPerMessage: z.number().default(2),
    autoProposeScope: z.union([z.const('cue'), z.const('broad')]).default('broad'),
    // ── 自动入账（v0.26.2）：候选不经用户确认直接写账（仍过证据闸）。 ──
    // 只对确定性抽取出的 fact 候选生效；alias 永远走候选池（别名是时间线的锚，改错比不记更毒）。
    // 每行带 origin=auto + 备注「未经用户确认」，可随时 forget 撤销（留审计）。
    // v0.26.3 起缺省开：下载即自动记忆（跨会话共享同一个 ~/.taichu 账本）。
    // 要回到「先确认再落账」：<root>/settings.json 写 {"autoAccept": false}。
    autoAccept: z.boolean().default(true),
    /** 每条用户消息最多自动入账几条（默认 2，防一句话刷出一串事实）。 */
    autoAcceptMaxPerMessage: z.number().default(2),
    // ── 遗忘曲线（v0.13.0）：只影响排序/注意力，不删账、不改账 ─────────────
    /** 注意力衰减半衰期（账本轮）：2^(-Δt/半衰期)。0 = 关闭（回到纯重要度排序）。 */
    decayHalfLifeTurns: z.number().default(100),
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
    // ── LLM 语义层 opt-in（v0.14.0）：默认全关——语义抽取/拟稿出网，静默外发 = 背叛 ──
    /** 是否开启 LLM 语义层（propose_llm 语义候选 / draft_abstractions 巩固拟稿 / 自动语义抽取）。默认 false。 */
    llmEnabled: z.boolean().default(false),
    /** OpenAI 兼容根路径（同 embedding 口径，/chat/completions）。 */
    llmBaseUrl: z.string().default(''),
    /** Bearer token（可空：本地端点不需要鉴权）。 */
    llmApiKey: z.string().default(''),
    /** LLM 模型名。 */
    llmModel: z.string().default(''),
    /** 自动语义抽取：每条真人消息在确定性抽取之外，用 LLM 捞候选进 pending 池（默认关）。 */
    autoProposeSemantic: z.boolean().default(false),
    // 自指令隔离（v0.22.0，借鉴 sleep safety 第三条闸：机器产出不能冒充 user 指令）：
    // off = 老行为（缺省零变化）；quarantine = 自动抽取里长得像系统自身指令/注入口令的
    // 文本拦下不入候选池（带原因 warn）；report = 不拦、只在 note 上标记「疑似自指令」。
    selfIsolation: z.union([z.const('off'), z.const('report'), z.const('quarantine')]).default('off'),
    // ── 冷热分层（v0.17.0）：陈旧块默认降冷（不进自动召回榜），**不物理删** ──────
    /** 块距最新 anchor 超过 N 轮判冷（0 = 全热，行为与 0.16.0 一致）。冷 ≠ 删：库里还在，includeCold 全量检索可找回。 */
    retentionTurns: z.number().default(0),
    /** 有 open 任务图时 brief 是否附任务画布（确定性渲染，node_id=账本行号）。默认开。 */
    briefCanvas: z.boolean().default(true),
    // ── Memory Defense（v0.16.0）：写入前 PII/secrets 防线（纯规则零模型）──────
    /** 写入前防线策略：off（默认，与 0.15.0 行为一致）/ redact（命中脱敏入索引）/ block（命中拒收）。 */
    piiPolicy: z.union([z.const('off'), z.const('redact'), z.const('block')]).default('off'),
    // 校验和精化（v0.26.0，mnemon mask.go 纪律）：piiPolicy=redact/block 时开——
    // bank_card/cn_id_card 命中先过 Luhn/身份证校验位，验不过的候选不再打码
    // （订单号/时间戳放行，真卡号/真证件号照打）。缺省关 = 老误报面一字不变。
    piiRefine: z.boolean().default(false),
    // ── 常设问题页（v0.16.0）：派生视图，注册后读时现算 ──────────────────────
    /** 是否启用常设问题页（remember action=page / pages）。默认 false。 */
    pagesEnabled: z.boolean().default(false),
    // ── sleeptime 自动整合（v0.18.0，opt-in）：每 N 条技能结算后台自动巩固一轮 ──
    /**
     * 自动整合触发器（对标 letta 的 sleeptime/dreaming，太初用确定性计时器做）：
     * 开 = 每次 action=skill 结算后累计 +1，达到每 N 条自动跑一轮
     * 「确定性巩固候选 → applyAbstractions 代码闸」，产物直接落账（covers/evidence
     * 由代码绑定，不经 LLM 拟稿——触发器不碰出网面，零模型）。
     * 计数落在 meta.sleeptime（随账本写回，跨会话连续）。默认关（零行为变化）。
     */
    sleeptimeEnabled: z.boolean().default(false),
    /** 每多少条技能结算触发一次自动整合（默认 4；1 = 每次结算都跑）。 */
    sleeptimeEvery: z.number().default(4),
    // 反思通道（v0.21.0，借鉴 MemoryBear 反思引擎 Layer2）：sleeptime 触发时顺带跑一轮
    // 「矛盾巡检 → 确定性反思候选」（alias-split/near-dup 转别名候选进池）。缺省关。
    sleeptimeReflect: z.boolean().default(false),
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
    // 轮迹账本（v0.27.0）：缺省开——观察流零风险；显式 false 才关（关 = 零写，行为回 v0.28）
    c.activityLedger = c.activityLedger !== false;
    if (!Number.isFinite(Number(c.autoRecallHits)) || Number(c.autoRecallHits) <= 0) c.autoRecallHits = 3;
    if (!Number.isFinite(Number(c.autoRecallChars)) || Number(c.autoRecallChars) <= 0) c.autoRecallChars = 800;
    if (!Number.isFinite(Number(c.autoRecallMinRatio)) || Number(c.autoRecallMinRatio) < 0 || Number(c.autoRecallMinRatio) > 1) c.autoRecallMinRatio = 0.18;
    // 实体路三开关（v0.23.0）：布尔收口，缺省全关 = 老两路检索零变化
    c.entityLane = c.entityLane === true;
    c.temporalLane = c.temporalLane === true;
    c.explainRecall = c.explainRecall === true;
    // 噪声闸（v0.24.0）：布尔收口，缺省关 = autoPropose 老行为零变化
    c.noiseGate = c.noiseGate === true;
    // 近重复预筛（v0.25.0）：布尔收口，缺省关
    c.dupPreFilter = c.dupPreFilter === true;
    c.autoPropose = c.autoPropose !== false;
    if (!Number.isFinite(Number(c.autoProposeMaxPerMessage)) || Number(c.autoProposeMaxPerMessage) <= 0) c.autoProposeMaxPerMessage = 2;
    c.autoProposeScope = c.autoProposeScope === 'cue' ? 'cue' : 'broad';
    c.autoAccept = c.autoAccept !== false;
    if (!Number.isFinite(Number(c.autoAcceptMaxPerMessage)) || Number(c.autoAcceptMaxPerMessage) <= 0) c.autoAcceptMaxPerMessage = 2;
    // 自动入账依赖自动抽取：关掉抽取就没有候选可入账
    if (c.autoAccept) c.autoPropose = true;
    c.feedbackHalfLifeTurns = Number.isFinite(c.feedbackHalfLifeTurns) && c.feedbackHalfLifeTurns >= 0 ? c.feedbackHalfLifeTurns : 100;
    // 遗忘曲线半衰期（账本轮）：只影响注意力排序；0 = 关闭衰减（回到纯重要度排序）
    c.decayHalfLifeTurns = Number.isFinite(Number(c.decayHalfLifeTurns)) && Number(c.decayHalfLifeTurns) >= 0
        ? Number(c.decayHalfLifeTurns) : 100;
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
    // LLM 语义层 opt-in：开则 baseUrl+model 必齐（fail-fast），关则清空——出网必须显式
    c.llmEnabled = c.llmEnabled === true;
    if (c.llmEnabled) {
        c.llmBaseUrl = String(c.llmBaseUrl ?? '').trim();
        c.llmApiKey = String(c.llmApiKey ?? '').trim();
        c.llmModel = String(c.llmModel ?? '').trim();
        if (c.llmBaseUrl === '' || c.llmModel === '') {
            throw new Error('llmEnabled 已开启但 llmBaseUrl / llmModel 缺失——LLM 出网必须配齐才允许');
        }
    } else {
        c.llmBaseUrl = '';
        c.llmApiKey = '';
        c.llmModel = '';
    }
    c.autoProposeSemantic = c.autoProposeSemantic === true;
    // 自指令隔离（v0.22.0）：off = 缺省零变化；report/quarantine 显式开启
    c.selfIsolation = ['report', 'quarantine'].includes(c.selfIsolation) ? c.selfIsolation : 'off';
    // Memory Defense 三态（v0.16.0）：off 是默认（与旧行为完全一致）；redact/block 是显式选择
    c.piiPolicy = ['redact', 'block'].includes(c.piiPolicy) ? c.piiPolicy : 'off';
    c.piiRefine = c.piiRefine === true; // 校验和精化缺省关（老误报面不变）
    // 承诺轴（v0.26.0）：布尔收口，缺省关 = 自动抽取零标注（老行为）
    c.commitmentAxis = c.commitmentAxis === true;
    // 常设问题页（v0.16.0）：派生视图，关 = remember 无 page/pages 动作
    c.pagesEnabled = c.pagesEnabled === true;
    c.retentionTurns = Number.isFinite(c.retentionTurns) && c.retentionTurns >= 0 ? Number(c.retentionTurns) : 0;
    c.briefCanvas = c.briefCanvas !== false;
    // sleeptime 自动整合（v0.18.0）：resolveConfig 此前漏了这三个键——shim/库路径下
    // sleeptimeEnabled 永远 undefined，自动整合在宿主外开不起来（宿主内 Config 有真默认值才正常）。
    c.sleeptimeEnabled = c.sleeptimeEnabled === true;
    c.sleeptimeEvery = Number.isFinite(Number(c.sleeptimeEvery)) && Number(c.sleeptimeEvery) >= 1 ? Number(c.sleeptimeEvery) : 4;
    c.sleeptimeReflect = c.sleeptimeReflect === true;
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
    // 用户级配置覆盖（v0.26.2）：<root>/settings.json 存在时浅合并进插件配置再归一。
    // 存在理由：profile 里的 cordis patch 是部署结构，用户改它风险高；行为开关
    // （autoAccept / autoRecall / 预算…）应该有一个不动宿主配置的落点。
    // 坏文件只降级为「忽略覆盖」，不阻断挂载；未知键由 resolveConfig 静默忽略（schema 已校验过）。
    const resolveWithOverlay = (raw) => {
        const base = resolveConfig(raw);
        const r = base.root.trim() !== '' ? base.root.trim() : `${homedir()}/.taichu`;
        try {
            const file = `${r}/settings.json`;
            if (existsSync(file)) {
                const over = JSON.parse(readFileSync(file, 'utf8'));
                if (over && typeof over === 'object' && !Array.isArray(over)) {
                    return resolveConfig({ ...(raw && typeof raw === 'object' ? raw : {}), ...over });
                }
            }
        } catch { /* 坏 settings.json：忽略覆盖，按插件配置跑 */ }
        return base;
    };
    const config = resolveWithOverlay(rawConfig);
    const root = config.root.trim() !== '' ? config.root.trim() : `${homedir()}/.taichu`;
    // root 目录必须存在，否则 better-sqlite3 打不开索引库（ENOENT）——挂载时兜底创建
    // 目录权限收紧（v0.26.4，R6 收口）：~/.taichu 里有用户偏好、部署信息——同机其他
    // 本地账号不该读。**只对新建目录设 0o700**（mkdirSync mode）；已存在的目录一个位
    // 都不动——用户可能有意设 0o755 给备份进程/其他账号读，每次启动静默 chmod 回
    // 0o700 是破坏性行为（还可能跟随符号链接改到目标目录）。失败不阻断挂载（只读环境）。
    const rootExisted = existsSync(root);
    try { mkdirSync(root, { recursive: true, mode: 0o700 }); } catch { /* 只读环境由调用方自担 */ }
    if (!rootExisted) { try { chmodSync(root, 0o700); } catch { /* umask 可能放宽了 mode，收紧失败不影响挂载 */ } }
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

    // ── Token 用量累积（P2 可观测）：llm/embedding 的 usage 累进内存，防抖锁外 flush ──
    // writeOp 持 withLedgerLock（不可重入）——flush 绝不在锁内跑；meta.tokenUsage 是
    // 派生统计（丢了重跑调用即得），但没有它 Token 消耗零可观测。flush 回调整体同步
    // （readMeta→writeMeta 无 await），与 writeOp 的锁内 writeMeta 不会交错。
    const tokenUsageAcc = {
        llm: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        embedding: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    };
    let tokenFlushScheduled = false;
    const accumulateUsage = (kind, usage) => {
        if (usage === null || typeof usage !== 'object') return;
        const b = tokenUsageAcc[kind];
        if (b === undefined) return;
        if (Number.isFinite(usage.promptTokens)) b.promptTokens += usage.promptTokens;
        if (Number.isFinite(usage.completionTokens)) b.completionTokens += usage.completionTokens;
        if (Number.isFinite(usage.totalTokens)) b.totalTokens += usage.totalTokens;
        if (tokenFlushScheduled) return;
        tokenFlushScheduled = true;
        setTimeout(() => {
            tokenFlushScheduled = false;
            try {
                const meta = readMeta(paths.meta);
                const prev = meta.tokenUsage ?? null;
                const merged = {};
                for (const kind of ['llm', 'embedding']) {
                    const acc = tokenUsageAcc[kind];
                    if (acc.promptTokens === 0 && acc.completionTokens === 0 && acc.totalTokens === 0) {
                        if (prev?.[kind] !== undefined) merged[kind] = prev[kind];
                        continue;
                    }
                    const p = prev?.[kind] ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
                    merged[kind] = {
                        promptTokens: (Number.isFinite(p.promptTokens) ? p.promptTokens : 0) + acc.promptTokens,
                        completionTokens: (Number.isFinite(p.completionTokens) ? p.completionTokens : 0) + acc.completionTokens,
                        totalTokens: (Number.isFinite(p.totalTokens) ? p.totalTokens : 0) + acc.totalTokens,
                    };
                    acc.promptTokens = 0; acc.completionTokens = 0; acc.totalTokens = 0;
                }
                if (Object.keys(merged).length === 0) return;
                writeMeta(paths.meta, { ...meta, tokenUsage: { ...merged, updatedAt: nowIso() } });
            } catch (error) {
                logger?.warn?.(`[taichu-memory] tokenUsage flush 失败（统计丢失，不影响账本）：${error.message}`);
            }
        }, 0);
    };
    const rawOf = (file) => readLedger(file).rows;
    const revocations = () => rawOf(paths.revocations);
    const loadFacts = () => filterRevoked(rawOf(paths.facts), revocations(), 'facts');
    const loadCognition = () => filterRevoked(rawOf(paths.cognition), revocations(), 'cognition');
    const loadPledges = () => filterRevoked(rawOf(paths.pledges), revocations(), 'pledges');
    const loadDerivations = () => filterRevoked(rawOf(paths.derivations), revocations(), 'derivations');
    const loadSkills = () => filterRevoked(rawOf(paths.skills), revocations(), 'skills');
    const loadAliases = () => rawOf(paths.aliases);
    const loadFeedback = () => rawOf(paths.feedback);
    // 轮迹账本（v0.27.0）：观察流，读失败按空账处理——它只喂 usageStats 分母与面板，
    // 坏了不该把 recall/brief 一起拖挂（与事实账本的 fail-closed 口径刻意不同）。
    const loadActivity = () => {
        try { return readActivityRows(root); } catch { return []; }
    };
    // 轮迹落账（fire-and-forget）：写失败记 warn 丢弃，绝不影响对话路径。
    // 会话标题顺手入注册表（与 writeOp 同一消费者：面板「来源会话」展示）。
    const recordActivity = (row) => {
        if (!config.activityLedger || row === null) return;
        void appendActivityRow(root, row).catch((err) => {
            logger?.warn?.(`[taichu-memory] 轮迹落账失败（跳过，不影响对话）：${err?.message ?? err}`);
        });
    };
    const loadCandidates = () => rawOf(paths.candidates);
    const loadAbstractions = () => filterRevoked(rawOf(paths.abstractions), revocations(), 'abstractions');
    const loadStandingPages = () => filterRevoked(rawOf(paths.standingPages ?? `${root}/standing-pages.json`), revocations(), 'pages');
    const loadHandoffs = () => filterRevoked(rawOf(paths.handoffs ?? `${root}/handoffs.json`), revocations(), 'handoffs');

    // ── 写事务：锁 → 读时钟 → 打标 → 落账 → 写回 meta ──────────────────────
    // 读-改-写必须在同一把锁内：原子写只保证文件不坏，不保证并发更新不丢。
    //
    // **跨会话轮号翻译**（v0.12.0）：模型传的 turn 是「本会话第几轮」，每个新会话
    // 都从 1 重新数；账本却必须是一条全局单调的时间线。不做翻译的后果不是「排序
    // 不好看」，而是**新会话的写入被旧会话的大 turn 旧值永久压住**——最新值取 turn
    // 最大，第 2 个会话的第 1 轮永远小于第 1 个会话的第 300 轮，用户今天改的口径在
    // 任何读数路径上都不生效。
    // 做法：会话首次写入时把账本当前 lastTurn 记为该会话的 base，之后
    // effectiveTurn = base + turn。会话内仍然可比（会话内补录照样标 backfilled），
    // 会话之间全局单调；dueTurn 同基准平移，相对期限不变。
    const sessionIdOf = (exec) => {
        const id = exec?.agent?.session?.id;
        return typeof id === 'string' && id !== '' ? id : null;
    };
    // ── 会话注册表（标题）：会话 id → 标题，唯一消费者是面板「来源会话」展示 ──
    // 标题两条正路：① 会话事件流的 session/title 事件（dsh 官方事件，标题变更也推）；
    // ② 落账时从 agent 上下文的 sessionTitle 服务现取。注册表不参与任何判定/闸门，
    // 读不到标题就回退生肉 source——展示缺失是瑕疵，不是错误，不阻塞写入路径。
    const sessionTitleOf = (exec) => {
        const agent = exec?.agent;
        try {
            const t = agent?.ctx?.get?.('sessionTitle')?.get?.(agent.session)?.title;
            return typeof t === 'string' && t.trim() !== '' ? t.trim() : null;
        } catch { return null; }
    };
    const sessionsCache = { data: null };
    const loadSessionsRegistry = () => {
        if (sessionsCache.data !== null) return sessionsCache.data;
        try {
            const parsed = JSON.parse(readFileSync(paths.sessions, 'utf8'));
            sessionsCache.data = parsed !== null && typeof parsed === 'object' && parsed.sessions !== null && typeof parsed.sessions === 'object'
                ? parsed
                : { version: 1, sessions: {} };
        } catch { sessionsCache.data = { version: 1, sessions: {} }; }
        return sessionsCache.data;
    };
    const saveSessionTitle = (sessionId, title) => {
        if (typeof sessionId !== 'string' || sessionId === '' || sessionId === 'undefined') return;
        if (typeof title !== 'string' || title.trim() === '') return;
        const reg = loadSessionsRegistry();
        const prev = reg.sessions[sessionId];
        const next = title.trim().slice(0, 200);
        if (prev?.title === next) return; // 没变化不落盘
        reg.sessions[sessionId] = { ...prev, title: next, lastSeen: nowIso() };
        try {
            writeFileSync(paths.sessions, JSON.stringify(reg, null, 2));
        } catch (err) {
            logger?.warn?.(`[taichu-memory] 会话注册表写失败（跳过，不影响对话）：${err?.message ?? err}`);
        }
    };
    const MAX_SESSIONS_IN_META = 200;
    // exec（可选第 4 参）：仅用于落账时顺手取会话标题；auto-propose 等无 exec 的调用方不传，标题由 session/title 事件路径补。
    const writeOp = (turn, fn, sessionId = null, exec = null) => withLedgerLock(root, async () => {
        const meta = readMeta(paths.meta);
        let base = 0;
        if (sessionId !== null) {
            const sessions = meta.sessions !== null && typeof meta.sessions === 'object' ? meta.sessions : {};
            base = Number.isInteger(sessions[sessionId]) ? sessions[sessionId] : readClock(meta).lastTurn;
            const nextSessions = { ...sessions, [sessionId]: base };
            // 落账即取标题（best-effort）：新会话首次写入时多半还没起标题，取不到也
            // 不影响——session/title 事件路径会在标题生成后补上。
            const t = sessionTitleOf(exec);
            if (t !== null) saveSessionTitle(sessionId, t);
            // 会话表封顶：只留最近 MAX_SESSIONS_IN_META 个，meta 不随会话数无限膨胀。
            // 淘汰序防数字键陷阱（v0.27.0）：纯数字字符串键（'123'）在 JS 对象里按数值
            // 升序排最前，直接按键序 FIFO 会误删最新登记的数字会话——淘汰时把数字键
            // 挪到最后（最不可能先删），字符串键保持登记序。
            const keys = Object.keys(nextSessions)
                .sort((a, b) => (/^\d+$/.test(a) ? 1 : 0) - (/^\d+$/.test(b) ? 1 : 0));
            for (const k of keys.slice(0, Math.max(keys.length - MAX_SESSIONS_IN_META, 0))) delete nextSessions[k];
            meta.sessions = nextSessions;
        }
        const effectiveTurn = base + turn;
        const plan = planStamp(meta, { turn: effectiveTurn, strict: config.strictTurns });
        const result = await fn(plan.stamp, effectiveTurn, base);
        // meta 增量钩子（v0.18.0 sleeptime 计数用）：fn 在返回值里带 metaUpdates =
        // 要并进 nextMeta 的字段。不并 = fn 内直接 writeMeta 会被这里的旧拷贝覆盖丢写。
        const metaUpdates = result !== null && typeof result === 'object' ? result.metaUpdates : null;
        if (metaUpdates !== null && typeof metaUpdates === 'object' && !Array.isArray(metaUpdates)) {
            writeMeta(paths.meta, { ...plan.nextMeta, ...metaUpdates, updatedAt: nowIso() });
            delete result.metaUpdates; // 内部字段不进工具返回
        } else {
            writeMeta(paths.meta, { ...plan.nextMeta, updatedAt: nowIso() });
        }
        return result;
    });
    /**
     * 读路径的轮号翻译（与写事务同基准）：模型给的是会话轮号，账本里存的都是账本轮号，
     * 直接拿会话轮号去比 dueTurn / as-of 会全部错位。没给轮号返回 null（调用方按「不判定」处理）。
     */
    const ledgerTurnOf = (rawTurn, exec) => {
        if (!Number.isInteger(rawTurn) || rawTurn < 1) return null;
        const sessionId = sessionIdOf(exec);
        if (sessionId === null) return rawTurn;
        const meta = readMeta(paths.meta);
        const sessions = meta.sessions !== null && typeof meta.sessions === 'object' ? meta.sessions : {};
        const base = Number.isInteger(sessions[sessionId]) ? sessions[sessionId] : readClock(meta).lastTurn;
        return base + rawTurn;
    };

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
    // ── LLM 语义层 opt-in（v0.14.0）：关 = 全部工具行为与零模型版完全一致 ──────────
    // 开则语义抽取/巩固拟稿出网；产物一律进候选池/草稿，仍过证据闸与 applyAbstractions。
    const chatClient = config.llmEnabled
        ? makeChatClient({ baseUrl: config.llmBaseUrl, apiKey: config.llmApiKey, model: config.llmModel })
        : null;
    const requireChat = (what) => {
        if (chatClient === null) {
            throw new Error(`${what} 是 LLM 语义层动作：请在插件配置开 llmEnabled 并配齐 llmBaseUrl/llmModel（出网必须显式）`);
        }
        return chatClient;
    };
    const embedQuery = async (q) => {
        if (embedFn === null) return { vec: null, degraded: false, reason: null };
        const r = await embedFn([q]);
        accumulateUsage('embedding', r.usage); // Token 可观测：查询向量的用量入账（锁外 flush）
        if (!r.ok) return { vec: null, degraded: true, reason: r.reason };
        return { vec: r.vectors[0], degraded: false, reason: null };
    };
    /** 统一检索入口：词法 / 混合（embedding 开启时）。所有工具的检索都走这里。 */
    /** 检索反馈重排：用过的来源略升、判错的略降；只重排已召回集，不新增/删除候选。
     *  遗忘曲线（v0.13.0）：给了当前轮号时，按块的 anchor 距「最新 anchor」的远近乘
     *  新近度（0.5 + 0.5×2^(-Δ/半衰期)）——越旧的块排得越后。anchor 是索引侧序号
     *  （不是账本轮号），这里只做相对新近度，不做时点判定（时点归 upto）。 */
    const rerankWithFeedback = (hits, feedbackRows, atTurn = null, latestAnchor = null) => {
        const stats = sourceScores(feedbackRows, { atTurn, halfLifeTurns: config.feedbackHalfLifeTurns });
        const decayOn = Number.isInteger(atTurn) && Number.isInteger(latestAnchor) && config.decayHalfLifeTurns > 0;
        if (stats.size === 0 && !decayOn) return hits;
        const weightOf = (h) => (decayOn && Number.isInteger(h.anchor) && h.anchor >= 0
            ? recencyWeight(h.anchor, latestAnchor, { halfLifeTurns: config.decayHalfLifeTurns })
            : 1); // anchor=-1 = 账本实体路命中（v0.23.0）：无索引锚，不做新近度衰减
        const scored = hits.map((h) => {
            const st = stats.get(String(h.source));
            const base = Number.isFinite(h.hitRatio) ? h.hitRatio : 0;
            const recency = weightOf(h);
            return {
                hit: {
                    ...h,
                    ...(decayOn ? { recency: Number(recency.toFixed(3)) } : {}),
                    ...(st ? { trust: { used: st.used, ignored: st.ignored, wrong: st.wrong } } : {}),
                },
                score: base * (0.5 + 0.5 * recency) + (st?.adjust ?? 0),
            };
        });
        scored.sort((a, b) => b.score - a.score);
        return scored.map((x) => x.hit);
    };
    /** 语料最新 anchor（冷/热判定的相对基准；anchor 是索引侧序号，只做相对远近，时点判定仍归 upTo）。 */
    const latestAnchorOf = (db) => {
        try {
            const row = db.prepare('SELECT MAX(anchor) AS m FROM chunks').get();
            return Number.isInteger(row?.m) ? row.m : null;
        } catch {
            return null;
        }
    };
    const doSearch = async (db, q, { limit, minHitRatio, upTo = null, turn = null } = {}) => {
        const fb = loadFeedback();
        // 有反馈时多取几条，让「被判错的来源」有机会被挤出榜单，而不是只改标签。
        const fetchLimit = fb.length > 0 ? limit + 4 : limit;
        // 实体链接检索路（v0.23.0，opt-in；关 = 老两路零变化）。账本直读，不依赖向量：
        // 时点闸（upTo）照常；temporalLane 开时按查询触发词选「现行 / 第 N 轮 as-of」。
        let entHits = null;
        if (config.entityLane) {
            entHits = config.temporalLane
                ? temporalEntityLane({ query: q, aliasRows: loadAliases(), facts: loadFacts(), fallbackUpTo: upTo, limit: fetchLimit, enabled: true }).hits
                : entityLane({ query: q, aliasRows: loadAliases(), facts: loadFacts(), upTo, limit: fetchLimit }).hits;
        }
        let out;
        if (embedFn === null) {
            // 无 embedding 也走 hybridSearch：有实体候选时三路 RRF 照样成（词法 + 实体）；
            // 无实体候选时 hybridSearch 原样回落纯词法（零变化）
            out = { degraded: false, reason: null, hits: hybridSearch(db, q, null, { limit: fetchLimit, minHitRatio, upTo, entityHits: entHits, explain: config.explainRecall }) };
        } else {
            const eq = await embedQuery(q);
            if (eq.degraded) {
                // 向量侧降级：词法兜底，降级原因如实上报——绝不静默吞
                out = { degraded: true, reason: eq.reason, hits: hybridSearch(db, q, null, { limit: fetchLimit, minHitRatio, upTo, entityHits: entHits, explain: config.explainRecall }) };
            } else {
                out = { degraded: false, reason: null, hits: hybridSearch(db, q, eq.vec, { limit: fetchLimit, minHitRatio, upTo, model: config.embeddingModel, entityHits: entHits, explain: config.explainRecall }) };
            }
        }
        const latestAnchor = latestAnchorOf(db); // 与上面 latestAnchorOf 同一实现（此前内联重复）
        return { ...out, hits: rerankWithFeedback(out.hits, fb, turn, latestAnchor).slice(0, limit) };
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
            // 轮迹落账（v0.27.0）：注入足迹（含零命中）落 activity.json——
            // 「hook 没工作」与「跑过没命中」在账上从此分得清。
            record: (fp) => recordActivity(makeActivityRow({
                kind: 'inject',
                sessionId: typeof fp.session === 'string' ? fp.session : null,
                sessionTitle: typeof fp.session === 'string'
                    ? (loadSessionsRegistry().sessions[fp.session]?.title ?? null)
                    : null,
                query: fp.query,
                sources: fp.sources,
                injected: fp.injected === true,
                at: new Date(fp.at).toISOString(),
            })),
            recallFor: async (text) => {
                try {
                    const { ok, db, reason: why } = await getIndex();
                    if (!ok) {
                        logger?.warn?.(`[taichu-memory] 自动召回降级：索引不可用（${why}）`);
                        return [];
                    }
                    const res = await doSearch(db, text, { limit: config.autoRecallHits, minHitRatio: config.autoRecallMinRatio, turn: null });
                    // 冷热分层（v0.17.0，retentionTurns=0 默认全热=旧行为）：默认注入面只给热块；
                    // 冷块不进自动注入（冷≠丢：库里还在，显式 taichu_recall includeCold 可找回）
                    if (config.retentionTurns > 0) {
                        const la = latestAnchorOf(db);
                        const marked = markCold(res.hits, la, { retentionTurns: config.retentionTurns });
                        const hot = hotOnly(marked);
                        const coldN = coldCount(marked);
                        if (coldN > 0 && hot.length > 0) {
                            hot[0] = { ...hot[0], coldNote: `另有 ${coldN} 条冷记忆未自动注入（taichu_recall includeCold 可查）` };
                        }
                        return hot;
                    }
                    return res.hits;
                } catch (err) {
                    logger?.warn?.(`[taichu-memory] 自动召回检索失败，跳过注入：${err?.message ?? err}`);
                    return [];
                }
            },
        })
        : null;
    // 钩子自检 + 对话即证据（v0.26.1）：
    //   · TAICHU_HOOK_TRACE=<file> 时逐条落一行 JSON——排障用，默认关闭，不写账本、不进召回；
    //   · 每条真人输入的原文自动进索引（source=会话:<sessionId>, anchor=seq），
    //     这样 taichu_remember 可以逐字引用**用户的原话**做依据，而不必等模型先 index。
    const hookTrace = (() => {
        const file = process.env.TAICHU_HOOK_TRACE;
        if (!file) return () => {};
        return (kind, payload) => {
            try {
                appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), kind, ...payload })}\n`, 'utf8');
            } catch { /* 排障失败不影响对话 */ }
        };
    })();
    const indexTurnMessage = (sessionId, event) => {
        const message = event?.data;
        if (!message || message.source?.kind !== 'user') return;
        const text = userTextOf(message);
        if (text.length < 2) return;
        void (async () => {
            try {
                const { ok, db } = await getIndex();
                if (!ok) return;
                upsertChunks(db, [{ source: `会话:${sessionId}`, anchor: event.seq, seq: 0, text }]);
            } catch (err) {
                logger?.warn?.(`[taichu-memory] 对话入索引失败（跳过，不影响对话）：${err?.message ?? err}`);
            }
        })();
    };
    if (autoRecall !== null && typeof ctx.on === 'function') {
        ctx.on('session/event', (session, event) => {
            hookTrace('session-event', { type: event.type, session: String(session?.id ?? ''), authored: event.data?.source?.kind ?? null });
            // 会话标题入注册表（展示用）：dsh 官方 session/title 事件，标题生成/变更都会推。
            if (event.type === 'session/title' && typeof event.data?.title === 'string') {
                saveSessionTitle(String(session?.id ?? ''), event.data.title);
            }
            if (event.type !== 'user/message') return;
            autoRecall.observe(session.id, event.data);
            indexTurnMessage(session.id, event);
        });
        ctx.on('agent/disposed', ({ agent } = {}) => {
            if (agent?.session) autoRecall.forget(agent.session.id);
        });
        ctx.on('system-prompt/assemble', async (assembly, context, next) => {
            hookTrace('assemble', { hasAgent: Boolean(context.agent), session: String(context.agent?.session?.id ?? '') });
            if (!context.agent) return next();
            const out = await next();
            try {
                const section = await autoRecall.sectionFor(context.agent.session.id);
                // 读侧兜底脱敏（v0.26.0 P1）：库内原文可能带密钥（写侧没脱的旧账），
                // 注入模型上下文前过 redactSecrets——与 taichu_recall/brief 同口径。
                if (section !== '') upsertAssembledContext(out, AUTO_RECALL_CONTEXT_NAME, redactSecrets(section));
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
    // 在途自动抽取（v0.26.0 P1）：IIFE 是 fire-and-forget，disposed 时若不等在途写，
    // 会话关闭瞬间的候选/索引写会丢。inflightPropose 追踪每会话在途 Promise。
    const inflightPropose = new Map(); // sessionKey -> Set<Promise>
    // 噪声闸消息流（v0.24.0，P2）：每会话最近 20 条真人输入（模板化开头判定只看开头骨架，
    // 20 条够判 70% 占比）。纯内存，会话弃置即清——不落账、不跨会话。
    const noiseBuffer = new Map();
    if (autoPropose !== null) {
        ctx.on('session/event', (session, event) => {
            if (event.type !== 'user/message') return;
            // 纯规则噪声闸（v0.24.0，honcho organizer 形态；缺省关 = 老行为零变化）：
            // 机器流指纹（≥70% 消息同一开头骨架）不进 autoPropose——告警/CI/webhook
            // 转发的「消息」不是当事人偏好，喂进候选池就是污染。high（双信号）拦；
            // low（单信号）只 warn 不拦（honcho 口径：flag 成本高，单信号证据不够）。
            if (config.noiseGate) {
                const nkey = String(session.id ?? '会话');
                const buf = noiseBuffer.get(nkey) ?? [];
                const ntxt = userTextOf(event.data);
                if (ntxt !== '') {
                    buf.push(ntxt);
                    if (buf.length > 20) buf.shift();
                    noiseBuffer.set(nkey, buf);
                    const noise = isNoisyStream(buf);
                    if (noise.noisy === 'high') {
                        logger?.warn?.(`[taichu-memory] 噪声闸：会话「${nkey}」像机器流（${noise.reasons.join('；')}）——本轮不进自动抽取`);
                        return;
                    }
                    if (noise.noisy === 'low') logger?.warn?.(`[taichu-memory] 噪声闸（弱信号）：${noise.reasons.join('；')}——照抽，留意污染`);
                }
            }
            let proposals;
            try {
                proposals = autoPropose.forMessage(session.id, event.data);
            } catch { return; }
            if (proposals.length === 0) return;
            const sessionKey = String(session.id ?? '会话');
            const p = (async () => {
                try {
                    const { ok, db, reason: why } = await getIndex();
                    if (!ok) {
                        logger?.warn?.(`[taichu-memory] 自动抽取降级：索引不可用（${why}）`);
                        return;
                    }
                    let text = userTextOf(event.data);
                    // PII 写入侧闸（v0.26.0 P1）：会话原文直插索引此前绕过 applyPiiGate
                    // ——密钥/口令进索引就洗不干净。与 taichu_index 同口径：
                    // block 命中整条跳过（不入索引不抽候选）；redact 换占位符入索引，
                    // 原文 quote 过不了脱敏文本的证据闸 → 候选 fail-closed 丢弃。
                    if (config.piiPolicy !== 'off') {
                        const gate = applyPiiGate(text, config.piiPolicy, { refine: config.piiRefine });
                        if (gate.action === 'blocked') {
                            logger?.warn?.(`[taichu-memory] 自动抽取跳过：命中 PII 门（block 策略）——${gate.hits.map((h) => h.pattern).join('、')}，原文不入索引`);
                            return;
                        }
                        text = gate.text;
                    }
                    // 会话原文入索引：source=会话:<sessionId>，anchor=本会话第几则（单调递增，不覆盖历史）。
                    // 证据闸按 source 回查原文时，same source 的 chunk 里能逐字找到 quote。
                    const sourceName = `${AUTO_PROPOSE_SOURCE}:${sessionKey}`;
                    // anchor 不能只靠内存计数器：进程重启后计数器归零，会用 anchor=1 覆盖
                    // 历史块，把旧候选/事实的 evidence 指向的原文换掉。取索引里的实际最大值兜底。
                    const maxRow = db.prepare('SELECT MAX(anchor) AS max FROM chunks WHERE source = ?').get(sourceName);
                    const anchorSeq = Math.max(proposeAnchors.get(sessionKey) ?? 0, Number(maxRow?.max ?? 0)) + 1;
                    proposeAnchors.set(sessionKey, anchorSeq);
                    upsertChunks(db, [{ source: sourceName, anchor: anchorSeq, seq: 0, text }]);
                    const verified = [];
                    for (const p of proposals) {
                        const bad = verifyEvidence({ kind: 'quote', source: sourceName, quote: p.quote }, text);
                        if (bad !== null) {
                            logger?.warn?.(`[taichu-memory] 自动候选未过证据闸，丢弃：${bad}`);
                            continue;
                        }
                        // 自指令隔离（v0.22.0）：机器产出形状/注入口令不能回流成候选
                        const self = config.selfIsolation !== 'off' ? isSelfInstruction(p.quote ?? p.value ?? '') : null;
                        if (self?.isSelfInstruction && config.selfIsolation === 'quarantine') {
                            logger?.warn?.(`[taichu-memory] 自指令隔离：${self.reason}`);
                            continue;
                        }
                        const selfNote = self?.isSelfInstruction ? `（疑似自指令，人工确认后放行）` : '';
                        // 承诺轴（v0.26.0，缺省关）：自动抽取 = 机器观察，随口偏好不是拍板——
                        // 打 considered（落账后简报标「·仅考虑」）；人 confirm 时可升级 adopted
                        verified.push({ ...p, source: sourceName, origin: 'agent', note: p.note ? `${p.note}（自动抽取）` : '自动抽取（确定性规则，待用户确认后才进账）', trust: capTrust('agent', 'observed').trust, ...(config.commitmentAxis ? { commitment: 'considered' } : {}), ...(self?.isSelfInstruction && config.selfIsolation === 'report' ? { note: `${p.note ?? '自动抽取'}${selfNote}` } : {}) });
                    }
                    // 自动语义抽取（opt-in）：确定性捞不满额度时，LLM 把同一句原文再捞一遍，
                    // 产物同口径过证据闸（LLM 编的 quote 过不了闸就被丢）——语义层只「捞得更多」。
                    if (config.autoProposeSemantic && chatClient !== null && verified.length < autoPropose.maxPerMessage) {
                        const sem = await extractSemantic(chatClient, text, { source: sourceName, max: autoPropose.maxPerMessage - verified.length });
                        accumulateUsage('llm', sem.usage); // Token 可观测：自动语义抽取用量入账
                        if (sem.ok) {
                            for (const p of sem.proposals) {
                                const bad = verifyEvidence({ kind: 'quote', source: sourceName, quote: p.quote }, text);
                                if (bad !== null) {
                                    logger?.warn?.(`[taichu-memory] 自动语义候选未过证据闸，丢弃：${bad}`);
                                    continue;
                                }
                                if (verified.some((v) => v.quote === p.quote)) continue;
                                // 自指令隔离（v0.22.0，与确定性循环同闸）：LLM 捞出来的机器指令形状同样不放
                                const self = config.selfIsolation !== 'off' ? isSelfInstruction(p.quote ?? p.value ?? '') : null;
                                if (self?.isSelfInstruction && config.selfIsolation === 'quarantine') {
                                    logger?.warn?.(`[taichu-memory] 自指令隔离：${self.reason}`);
                                    continue;
                                }
                                verified.push({ ...p, source: sourceName, origin: 'agent', note: '自动语义抽取（LLM，待用户确认后才进账）', trust: capTrust('agent', 'observed').trust });
                            }
                        } else {
                            logger?.warn?.(`[taichu-memory] 自动语义抽取降级（确定性抽取保留）：${sem.reason}`);
                        }
                    }
                    if (verified.length === 0) return;
                    // 近重复预筛（v0.25.0 P0，缺省关）：同实体现行键已有同值/近重值 → 不重复进池
                    // （池不腐），warn 指明已有键。纯词法（值归一相等 / Jaccard ≥ 0.85）。
                    if (config.dupPreFilter) {
                        const curFacts = loadFacts();
                        const kept = [];
                        for (const p of verified) {
                            if (p.kind !== 'fact' || p.entity === undefined || p.value === undefined) { kept.push(p); continue; }
                            const dups = dupGate(curFacts, { entity: p.entity, key: p.key, value: p.value });
                            if (dups.duplicates.length > 0 || dups.similar.length > 0) {
                                const hit = dups.duplicates[0] ?? dups.similar[0];
                                logger?.warn?.(`[taichu-memory] 近重复预筛：${p.entity}·${p.key} = ${p.value} 与现行 ${hit.key} = ${hit.value}（第${hit.turn}轮）同/近——不进池，改写已有键即可`);
                                continue;
                            }
                            kept.push(p);
                        }
                        verified.length = 0;
                        verified.push(...kept);
                    }
                    if (verified.length === 0) return;
                    // 池上限闸（v0.26.0 修复）：pendingCandidates 截断 20 是展示语义，
                    // 用它做闸门会让 >= 40 永假——换 countPending 全量计数。
                    if (countPending(loadCandidates()) >= 40) return;
                    const turn = (proposeTurns.get(sessionKey) ?? 0) + 1;
                    proposeTurns.set(sessionKey, turn);
                    await writeOp(turn, async (stamp, effTurn) => {
                        // ── 自动入账（v0.26.2，autoAccept，v0.26.3 缺省开）────────────
                        // 只对确定性 fact 候选生效；证据闸已在上面逐条过完（quote 逐字命中）。
                        // 防刷：每条消息至多 autoAcceptMaxPerMessage 条；同值已存在不重复写；
                        // 每行 origin=auto + 备注「未经用户确认」，用户可随时 forget 撤销。
                        const pool = [];
                        let autoApplied = 0;
                        // 同值已入账的候选（不同消息抽到同值、或重复消息漏网）：
                        // 不重复写、也不进池——同值已有账本行，重复入池只会刷屏待确认列表。
                        // 重复消息本身在抽取层就被 AutoProposeState 指纹去重拦住（同文本只抽一次）。
                        if (config.autoAccept) {
                            const current = loadFacts();
                            const autoRows = [];
                            for (const item of verified) {
                                if (item.kind !== 'fact' || !item.entity || item.value === undefined) { pool.push(item); continue; }
                                if (autoRows.length >= config.autoAcceptMaxPerMessage) { pool.push(item); continue; }
                                const dups = dupGate(current, { entity: item.entity, key: item.key, value: item.value });
                                if (dups.duplicates.length > 0) continue; // 已有同值：不重复写、也不进池（同值已有账本行；重复消息在抽取层已被指纹去重拦住）
                                autoRows.push(item);
                            }
                            if (autoRows.length > 0) {
                                const prepared = autoRows.map((u) => ({
                                    entity: u.entity,
                                    key: u.key,
                                    value: u.value,
                                    note: `自动入账（未经用户确认${u.note ? `；${u.note}` : ''}）`,
                                    evidence: { kind: 'quote', source: u.source, quote: u.quote },
                                    origin: 'auto',
                                    ...(u.importance !== undefined ? { importance: u.importance } : {}),
                                    ...(config.commitmentAxis ? { commitment: u.commitment ?? 'considered' } : {}),
                                }));
                                const applied = applyFactUpdates(current, prepared, { turn: effTurn, now: nowIso() });
                                if (applied.added.length > 0) {
                                    const stamped = stampRows(applied.added, stamp, 'F');
                                    writeLedger(paths.facts, [...rawOf(paths.facts), ...stamped]);
                                    autoApplied = stamped.length;
                                }
                            }
                        } else {
                            pool.push(...verified);
                        }
                        if (pool.length > 0) {
                            const res = addCandidates(loadCandidates(), pool, { turn: effTurn, now: nowIso() });
                            if (res.added.length > 0) {
                                writeLedger(paths.candidates, res.rows);
                                logger?.info?.(`[taichu-memory] 自动抽取 ${res.added.length} 条候选进待确认池（pending）`);
                            }
                        }
                        if (autoApplied > 0) {
                            logger?.info?.(`[taichu-memory] 自动入账 ${autoApplied} 条事实（未经用户确认，origin=auto；forget 可撤销）`);
                        }
                    }, sessionKey);
                } catch (err) {
                    logger?.warn?.(`[taichu-memory] 自动抽取失败，跳过：${err?.message ?? err}`);
                }
            })().finally(() => {
                const s = inflightPropose.get(sessionKey);
                if (s) { s.delete(p); if (s.size === 0) inflightPropose.delete(sessionKey); }
            });
            if (!inflightPropose.has(sessionKey)) inflightPropose.set(sessionKey, new Set());
            inflightPropose.get(sessionKey).add(p);
        });
        ctx.on('agent/disposed', async ({ agent } = {}) => {
            if (agent?.session) {
                const key = String(agent.session.id ?? '会话');
                autoPropose.forget(agent.session.id);
                // v0.26.0 P1：先等在途写落地再清（fire-and-forget 不丢账），
                // 再清会话级内存态（proposeTurns/proposeAnchors/noiseBuffer 防泄漏）。
                const pending = inflightPropose.get(key);
                if (pending) await Promise.allSettled([...pending]);
                inflightPropose.delete(key); // 等完必须删，否则长驻进程每会话泄漏一条 Set
                noiseBuffer.delete(key);
                proposeTurns.delete(key);
                proposeAnchors.delete(key);
            }
        });
    }

    const needTurn = (t) => {
        if (!Number.isInteger(t) || t < 1) throw new Error('turn 必填且是正整数——当前会话轮号（时间锚），记忆没有锚点就不可能时点重放');
        return t;
    };
    const needNow = () => new Date().toISOString();

    // ── PII 写入侧闸（v0.16.0 补全）：原文块（taichu_index）之外，remember 的值/注记
    // 也是密钥能进账本的入口。piiPolicy 默认 off = 直通（与 index 侧同口径）；
    // redact = 命中换占位符入库（原文一字不留）；block = 命中即拒收该条。
    // 只作用于「自由文本」字段（value/note/info/statement/…），不动 entity/key/source
    // 这类结构化标识——它们是时间线锚点，脱掉就断了。
    const piiField = (field, raw) => {
        if (config.piiPolicy === 'off' || raw === null || raw === undefined) return String(raw ?? '');
        const gate = applyPiiGate(String(raw), config.piiPolicy, { refine: config.piiRefine });
        if (gate.action === 'blocked') {
            throw new Error(`「${field}」命中 PII 门（block 策略）：${gate.hits.map((h) => h.pattern).join('、')}——密钥/证件类内容拒收，人工脱敏后再落账`);
        }
        return gate.text; // off / pass / redacted 都返回（redacted 已换占位符）
    };

// ── ① taichu_remember ──────────────────────────────────────────────────
    // 九个动作共用一条写事务：文件锁 → 时钟打标 → 落账 → meta 回写。
    // 读-改-写在同一把锁内，并发会话不会互相覆盖（原子写只保证不坏，不保证不丢）。
    const rememberTool = defineTool({
        name: 'taichu_remember',
        description: [
            '太初记忆账本：把「世界的状态」落账（不是聊天记录）。**由你（agent）自主写入，无需用户批——带原文证据过闸即自动入账**。三十个动作：',
            'facts=事实（世界是什么样；每条必须带 source+quote 证据，quote 逐字回已索引的来源文本校验，改写转述会被拒；可选 importance 0-100 决定简报里的排序权重；**hard=true 标铁律（跨轮覆盖须带 ≥4 字 overrideNote，不悄悄绕）、pinned=true 标永久（不吃遗忘衰减）**；返回里带 surfaces=写前冲突显形，看再写）；',
            'cognition=认知（谁以为世界是什么样，verb 只有 knows/doesNotKnow；必须带 source 说明你从哪知道的；被纠正后 knows 自动顶掉 doesNotKnow）；',
            'pledge_setup=立承诺（subject+statement+dueTurn，到期未结算会被 brief 置顶点名）；',
            'pledge_settle=结算承诺（id+status: fulfilled/broken，单向状态机；结算自动清租约）；',
            'pledge_claim=认领承诺（多 agent 协作面：by=认领者标识，可选 leaseTurns 租约——租约到期自动失效、他人可接管；他人活跃租约未到期拒收，父链 broken 不可领）；',
            'pledge_release=释放认领（领了不干主动放手；只有认领者本人可释放）；',
            'pledge_ready=可认领工作榜（对标 bd ready：无 open 阻塞器 + 无活跃租约 + 父链未 broken 的承诺，超期先还旧账——纯读零写入）；',
            'handoff=工作流交接（session 结束前把「走到哪了/什么失败了/还开着什么」类型化移交下一棒；openPledges/overdue/at_risk/候选数由代码从账本算出，模型只补一句 handoffSummary；claim-once 协议）；',
            'handoff_claim=领取交接（by=领取方；claim-once 单向——已领取的交接第二棒不能再抢，谁接了必须说得清）；',
            'compact=冷压缩（只读建议：把「被顶且改值 ≥3 版」的键压成一条 durable fact 建议——旧版本退默认召回但**一条不删**（as-of 重放仍可见）；toPool=true 才转候选池，产物仍过证据闸；默认关，不碰账本）；',
            'derive=推论（从已落账的事实推出新结论：conclusion+rule+premises，前提按 entity+key 解析、任一解析不了整条拒收；推论单独成账、带置信度，不冒充事实）；',
            'skill=程序性记忆（name+goal+steps+outcome，记「这件事怎么做的、成没成」；同名即同一技能的新版本，失败也照记）；',
            'forget=撤销/擦除（按 rowId 或 match 精确命中；mode revoke 逻辑撤销 / redact 内容擦除 / purge 物理删除；target=chunks 时按 source+anchor 删索引块）。**只能在用户明确要求时调用**，必须带 reason。',
            'alias=登记实体别名（alias+canonical，把「user/TKE 集群」这类同一实体的不同写法归并成一条时间线；已指向别的规范名时必须显式 replace=true，别名是时间线的锚，不许悄悄改）；',
            'feedback=检索反馈（对召回结果逐条打 used/ignored/wrong——用过的来源下次略升、判错的略降；反馈只重排已召回集，不删记忆）；',
            'propose=抽取候选（会话收尾对账时把抽到的 facts/别名候选写进候选池：每条必须带 source+quote 且逐字过证据闸，才进 pending；**候选不进任何召回与简报**，等用户用 CLI 逐条确认后才真正落账）；',
            'correct=自然语言纠错（用户说「你记错了，X 其实是 Y」时用：按 entity+key 词法精确定位旧账，新值必须配逐字引文 evidence.quote 才进候选池——转述不算证据，不绕过写入门禁；人 accept 后才真正改账，旧值留痕）；',
            'check=写前决策冲突核查（拟写 facts 前先扫一遍：本提案会顶掉哪条现行事实、同实体还知道什么，每条带 origin/note/turn/hard/pinned——谁·何时·为何；纯读不写不拦，agent 看完再决定该不该写、覆盖 hard 要不要带 overrideNote）；',
            'forget-plan=配额制遗忘体检（给出「若把现行事实收敛到 memoryLimit 条该撤哪些」的建议：弱 ACT-R 激活优先，pinned/枢纽实体排除；**只出计划不落账**——要真删走 action=forget revoke 留审计）；',
            'candidates=看待确认候选（只读，返回 pending 行与下一步命令）；',
            'consolidate=巩固抽象（把多条已落账事实归纳成一条 summary/pattern/preference：必带 covers 前提 rowId 与 evidence 引文；禁未来前提；前提被改值/撤销后代码标失效——抽象不是事实，简报单独一段）；',
            'propose_llm=语义抽取候选（opt-in LLM：把一段原文交给模型捞 facts/别名候选，产物同 propose 一样进 pending 池、仍过证据闸；**需开 llmEnabled**，quote 逐字回核，编造的引文照样被丢）；',
            'draft_abstractions=巩固拟稿（opt-in LLM：把确定性候选交给模型拟一句话结论 + 归纳类型，covers/evidence 由代码确定性绑定，模型只写 text/kind——产物是 consolidate 的输入，仍走 applyAbstractions 的完整闸；**需开 llmEnabled**）；',
            'page=登记常设问题页（需开 pagesEnabled：问题 + 确定性配方（从哪本账取料），读时现算答案——页是派生视图不落答案，账本变答案就变，无后台重写任务）；',
            'pages=看常设问题页（需开 pagesEnabled：按配方读时渲染「截至第 N 轮」的答案行 + 可选 LLM 拟稿呈现（只改呈现不改取材，确定性行永远在前））；',
            'abstractions=看抽象与候选（只读：返回已落账抽象、前提失效告警、确定性候选信号——候选只是「这里值得归纳」，采不采由你判断）；',
            '先 taichu_index 存来源块，再 remember 落账——证据闸靠索引里的原文闭环。',
        ].join(''),
        parameters: {
            action: { type: 'string', required: true, enum: ['facts', 'cognition', 'pledge_setup', 'pledge_settle', 'pledge_claim', 'pledge_release', 'pledge_ready', 'handoff', 'handoff_claim', 'compact', 'derive', 'skill', 'alias', 'feedback', 'propose', 'correct', 'candidates', 'consolidate', 'abstractions', 'forget', 'propose_llm', 'draft_abstractions', 'page', 'pages', 'check', 'forget-plan', 'reconcile', 'usage', 'obsolete', 'heal'], description: '三十选一（check = 写前决策冲突核查：扫账本端出本提案撞上的现行事实（谁·何时·为何）+ 同实体异键近重复（duplicates/nearDup），纯读不写；forget-plan = 配额制遗忘体检：出「若要收敛到配额该撤哪些行」的建议，不落账，执行仍走 forget（revoke 审计）；correct = 自然语言纠错，新值须配逐字引文才进候选池；propose_llm / draft_abstractions 需开 llmEnabled；page / pages 需开 pagesEnabled；pledge_claim/release/ready = 多 agent 协作认领面；handoff / handoff_claim = 工作流交接协议；compact = 冷压缩，toPool=true 才转候选池；reconcile = 读侧回核：三态 supported/superseded/unverifiable（证据缺失永不判冲突），纯读不写；usage = 各来源使用率（进榜=attempts、判 used=used，纯读）；obsolete = 人显式声明键过时：写 feedback（verdict=obsolete+target），不删行；heal = 行动清单：把 reconcile 未决行合流静默窗+使用率，每行给一个动作（reaffirm/re-revise/forget），只建议不裁决——执行走 forget/pin 既有通道）。' },
            turn: { type: 'integer', required: true, description: '当前会话轮号（时间锚）。账本记下 recordedTurn/clock；把事实回填到更早轮次会被标 backfilled。strictTurns 开启时回填直接拒收。' },
            facts: { type: 'string', description: 'action=facts 必填：JSON 数组字符串 [{"entity":"用户","key":"部署环境","value":"TKE","note":"","importance":80,"source":"会话id或文档名","quote":"来源原句","dependsOn":[{"entity":"迁移","key":"方案","expected":"影子库先行"}],"commitment":"adopted|considered|rejected"}]。quote 必须摘自来源原句（忽略空白差异逐字命中）；asserted 类写入默认禁用（见插件配置 allowAsserted）；dependsOn 可选，声明「本事实成立依赖某实体·键」，断链/前提变了由代码算出硬告警；commitment 可选（v0.26.0 承诺轴）：adopted=已采纳（缺省）/considered=仅考虑过非决定（简报标「·仅考虑」）/rejected=已否决（留痕但读侧不再当现行主张注入）。双时钟可选（v0.22.0）：eventAt=这条事实描述第几轮时点的状态（补录旧事时给更早轮号）、validUntil=第几轮起失效——都传**会话轮号**（与 turn 同口径），落账自动平移。' },
            cognition: { type: 'string', description: 'action=cognition 必填：JSON 数组字符串 [{"subject":"agent","verb":"knows|doesNotKnow","info":"一句话","source":"从哪知道的（消息/文档/指令）"}]。source 必填——认知也是可审计的声明。' },
            subject: { type: 'string', description: 'pledge_setup 必填：承诺主体。' },
            statement: { type: 'string', description: 'pledge_setup 必填：一句话写清承诺了什么。' },
            dueTurn: { type: 'integer', description: 'pledge_setup：到期轮号（正整数）。到期未结算 = 代码可判定的硬告警。' },
            id: { type: 'string', description: 'pledge_settle / pledge_claim / pledge_release 必填：承诺 id（P1、P2…，setup 返回）。' },
            status: { type: 'string', description: 'pledge_settle 必填：fulfilled（兑现）/ broken（违约）。' },
            by: { type: 'string', description: 'pledge_claim / pledge_release / handoff_claim 必填：认领/领取者标识（agent 名 / 会话 id，匿名认领无审计可言）。' },
            session: { type: 'string', description: 'pledge_claim 可选：认领会话 id（与 by 同视为本人租约，续领免拒收）。' },
            leaseTurns: { type: 'integer', description: 'pledge_claim 可选：租约长度（账本轮数，缺省 = 无租约，领了就一直占着；到期自动失效，下一个 agent 可接管）。' },
            from: { type: 'string', description: 'action=handoff 必填：交接发起方（agent 名 / 会话 id——无主交接无审计可言）。' },
            handoffSummary: { type: 'string', description: 'action=handoff 可选：一句话补充（走到哪了、下一步建议）；openPledges/overdue/atRisk 由代码从账本算出，不用手填。' },
            handoffId: { type: 'string', description: 'action=handoff_claim 必填：要领取的交接 id（H1、H2…，handoff 返回）。' },
            toPool: { type: 'boolean', description: 'action=compact 可选：true = 把冷压缩建议转候选池（pending，accept 仍过证据闸）；缺省 = 只出建议不落账。' },
            derivations: { type: 'string', description: 'action=derive 必填：JSON 数组字符串 [{"conclusion":{"entity":"团队","key":"规模","value":"8人"},"rule":"在册名单加总","premises":[{"entity":"团队","key":"在册名单"}],"confidence":75,"source":"可选"}]。前提指向已落账的事实（entity+key，可带 expected）或更早的推论（{"derivation":"D1"}）；任一前提解析不了整条拒收。' },
            skill: { type: 'string', description: 'action=skill 必填：JSON 对象字符串 {"name":"迁移压测","goal":"验证切换后延迟","steps":["跑基线","灌 2 倍流量","比对 p99"],"preconditions":["影子库可用"],"outcome":"success|failure","note":"","source":""}。outcome 必须如实——失败也是资产。' },
            aliases: { type: 'string', description: 'action=alias 必填：JSON 数组字符串 [{"alias":"user","canonical":"用户","note":"可选"}]。alias≠canonical；已指向别的规范名时须 replace=true。' },
            replace: { type: 'boolean', description: 'action=alias：true 时允许改写「同一别名已指向别的规范名」的旧映射（留痕，不删历史）。' },
            feedback: { type: 'string', description: 'action=feedback 必填：JSON 数组字符串 [{"source":"来源键","anchor":3,"verdict":"used|ignored|wrong","note":"可选"}]——评价刚才召回命中的来源。' },
            candidates: { type: 'string', description: 'action=propose 必填：JSON 数组字符串 [{"kind":"fact","entity":"用户","key":"部署环境","value":"EKS","source":"文档名","quote":"逐字原句"} | {"kind":"alias","alias":"k8s","canonical":"K8s 集群","source":"…","quote":"…"}]。每条候选都过证据闸（quote 必须在索引来源里逐字命中），不过就不进池。' },
            corrections: { type: 'string', description: 'action=correct 必填：JSON 数组字符串 [{"entity":"用户","key":"部署环境","value":"EKS","source":"会话id","quote":"逐字原句","note":"可选"}]——把用户自然语言的「你记错了」解析成 entity+key 定位 + 新值 + 逐字引文。引文过证据闸后才进候选池（人 accept 才改账）。新旧同值 / 缺引文的条会被如实跳过并说明原因，不静默吞。' },
            proposals: { type: 'string', description: 'action=check 必填：JSON 数组字符串 [{"entity":"用户","key":"部署环境","value":"新值"}]——即将写入的提案。对每条扫账本端出会顶掉的现行事实与同实体相关事实（带 who/when/why：origin/note/turn/hard/pinned），纯读不写。' },
            memoryLimit: { type: 'integer', description: 'action=forget-plan 可选：核心池配额（想保留多少条现行事实）。缺省 = 只出激活值排序不落计划（体检不动手）。' },
            upto: { type: 'integer', description: 'action=reconcile 可选：只核截至第 N 轮的现行值（缺省 = 全量竞逐）。' },
            obsolete: { type: 'string', description: 'action=obsolete 必填：JSON 数组字符串 [{"entity":"用户","key":"部署环境","note":"可选"}]——人显式声明这些键过时的指认。只写 feedback 账本（verdict=obsolete + target 指认到键），不删行；撤除走 forget-plan（obsolete 键排队首）+ forget（revoke 审计）。键不在现行事实里的条会被如实拒收。' },
            batchSize: { type: 'integer', description: 'action=forget-plan 可选：一轮最多计划几条（缺省 50）。' },
            abstractions: { type: 'string', description: 'action=consolidate 必填：JSON 数组字符串 [{"kind":"summary|pattern|preference","text":"一句话结论","entity":"可选","covers":["F12-0","F15-1"],"evidence":[{"source":"会话id","quote":"逐字原句"}],"confidence":70}]。covers 是前提的账本 rowId（必须已落账、不得是未来轮次）；evidence 过与 facts 相同的引文闸。' },
            llmText: { type: 'string', description: 'action=propose_llm 必填：要语义抽取的原文（真人消息 / 文档段落）。LLM 捞候选，产物进 pending 池仍过证据闸（quote 逐字回核，编造引文被丢）。' },
            llmMax: { type: 'integer', description: 'action=propose_llm / draft_abstractions 可选：一次最多几条（默认 4 / 6）。' },
            page: { type: 'string', description: 'action=page 必填：JSON 对象 {"question":"常设问题","recipe":{"kind":"facts|skills|abstractions|mixed|scenario|persona","entity":"场景/画像配方必填","keys":[],"name":"技能名(可选)","limit":8}}。' },
            pageId: { type: 'string', description: 'action=pages：指定页 id（PG1…）渲染；不给 = 渲染全部。' },
            query: { type: 'string', description: 'action=feedback：可选，这次召回用的查询词（进审计，便于回看「为什么给这条打分」）。' },
            target: { type: 'string', description: 'action=forget 必填：facts | cognition | pledges | derivations | skills | abstractions | pages（常设页，账本 standing-pages）| handoffs（交接）| chunks。' },
            rowId: { type: 'string', description: 'action=forget：要撤销的行 id（账本行的 rowId 字段，或先 recall/brief 拿到）。' },
            match: { type: 'string', description: 'action=forget：JSON 对象字符串，字段等值定位，如 {"entity":"用户","key":"手机号"}；不做模糊匹配。' },
            chain: { type: 'string', description: 'action=forget（target=facts）：JSON 对象 {"entity":"用户","key":"env"}——按 supersedes 版本链撤整个演化史（新→旧全链逐行 revoke，各留一条审计）；断链处如实报 gaps 不猜。v0.25.0。' },
            forgetMode: { type: 'string', description: 'action=forget：revoke（逻辑撤销，默认）| redact（内容擦除，保留骨架）| purge（物理删除）。' },
            source: { type: 'string', description: 'action=forget target=chunks 必填：要删的来源键。' },
            anchor: { type: 'integer', description: 'action=forget target=chunks：只删这个锚号的块；不给 = 删整个 source。' },
            reason: { type: 'string', description: 'action=forget 必填：用户为什么要求撤销（至少 4 字，进审计）。' },
            confirmedByUser: { type: 'boolean', description: 'action=forget：用户已明确要求撤销（默认配置下必须为 true，否则拒绝）。' },
            note: { type: 'string', description: '可选备注。' },
        },
        async execute(args, exec) {
            const turn = needTurn(args.turn);
            const now = needNow();
            const sid = sessionIdOf(exec);

            if (args.action === 'facts') {
                return writeOp(turn, async (stamp, effTurn, base) => {
                    const items = parseJsonParam(args.facts, 'facts');
                    // eventAt/validUntil 与 turn 同属「会话第几轮」口径（系统提示的轮号纪律
                    // 只教过一种轮号），落账前必须与 turn 同基准平移成账本轮号——否则第 2 个
                    // 会话写 validUntil=110（本意会话第 110 轮），读侧 isExpired 在账本第
                    // 110 轮（≈远古）就判过期，bi-temporal 双钟全错位。base=0（无会话 id
                    // 的库调用）时平移为零变化。
                    const anchorOf = (n) => base + n;
                    const prepared = items.map((u) => {
                        if (u === null || typeof u !== 'object') throw new Error('facts 数组元素必须是对象');
                        if (u.asserted === true && !config.allowAsserted) {
                            throw new Error(`「${u.entity}.${u.key}」要求 asserted 写入（免引文）——那是人工裁决权，模型不可用。带 source+quote 走 quote 证据；确属人工迁移让用户在配置里开 allowAsserted`);
                        }
                        // PII 只扫 value/note（自由文本）；quote 是证据锚点必须逐字保留
                        const value = piiField('value', u.value);
                        const note = piiField('note', typeof u.note === 'string' ? u.note : '');
                        return {
                            entity: u.entity, key: u.key, value,
                            note,
                            ...(u.importance !== undefined ? { importance: u.importance } : {}),
                            evidence: u.asserted === true
                                ? { kind: 'asserted', source: u.source }
                                : { source: u.source, quote: u.quote },
                            ...(Array.isArray(u.dependsOn) ? { dependsOn: u.dependsOn } : {}),
                            // 硬约束/永久标记（v0.21.0）：只存显式 true；覆盖 hard 事实须带 ≥4 字 overrideNote
                            ...(u.hard === true ? { hard: true } : {}),
                            ...(u.pinned === true ? { pinned: true } : {}),
                            // 承诺程度轴（v0.26.0）：adopted/considered/rejected，显式才传（缺省不打字段零漂移）
                            ...(u.commitment !== undefined ? { commitment: u.commitment } : {}),
                            ...(u.overrideNote !== undefined ? { overrideNote: String(u.overrideNote ?? '') } : {}),
                            // 双时钟 + 有效区间（v0.22.0，借鉴 sleep 的 ts/event_at + Zep 的 valid 区间）：
                            // 只在显式给正整数时写字段（缺省不写，旧数据零漂移）——
                            //   eventAt：这条事实描述的是**第几轮时点的状态**（补录「上周定的」= turn 当前、eventAt 更早）；
                            //   validUntil：显式失效轮号（bi-temporal「失效不删」：行仍在账本，读侧可标「已过期」）。
                            //   两者都按会话轮号传入，这里统一平移成账本轮号（与 turn 同基准）。
                            ...(Number.isInteger(u.eventAt) && u.eventAt > 0 ? { eventAt: anchorOf(u.eventAt) } : {}),
                            ...(Number.isInteger(u.validUntil) && u.validUntil > 0 ? { validUntil: anchorOf(u.validUntil) } : {}),
                        };
                    });
                    const factsBefore = loadFacts();
                    const { added, conflicts } = applyFactUpdates(factsBefore, prepared, { turn: effTurn, now });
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
                    // 边界如实上报（不拒收）：证据闸证明的是「这句引文在来源里逐字存在」，
                    // 不证明「value 由这句引文支撑」——value 可以是从引文换算/推论出来的。
                    // 把「值的字样不在引文里」显形，让调用方自己判断要不要补一条更贴的引文。
                    const valueWarnings = verified
                        .filter((f) => f.evidence.kind !== 'asserted' && !normEvidence(f.evidence.quote).includes(normEvidence(f.value)))
                        .map((f) => ({
                            entity: f.entity, key: f.key, value: f.value,
                            reason: '值的字样不在引文里——引文只证明了来源存在，没证明这个值；若是换算/推论，用 derive 落推论更诚实',
                        }));
                    return {
                        action: 'facts', turn: effTurn, sessionTurn: turn,
                        addedCount: verified.length, added: verified, conflicts, rejected, valueWarnings,
                        // 写前冲突显形（v0.21.0）：本次每条提案撞上的现行事实（含谁·何时·为何），
                        // 纯读信号不拦写——agent/人看到 surfaces 再决定该不该写、要不要带 overrideNote。
                        surfaces: prepared.map((u) => surfaceConflicts(factsBefore, { entity: u.entity, key: u.key, value: u.value })),
                        ledger: paths.facts,
                    };
                }, sid, exec);
            }

            if (args.action === 'cognition') {
                const items = parseJsonParam(args.cognition, 'cognition');
                for (const [i, u] of items.entries()) {
                    if (u === null || typeof u !== 'object') throw new Error('cognition 数组元素必须是对象');
                    if (typeof u.source !== 'string' || u.source.trim() === '') {
                        throw new Error(`cognition[${i}] 缺 source——认知是可审计的声明，必须写清从哪知道的（消息/文档/指令）`);
                    }
                    // PII 只扫 info（自由文本）；subject/source 是标识/出处，不动
                    if (typeof u.info === 'string') u.info = piiField(`cognition[${i}].info`, u.info);
                }
                return writeOp(turn, async (stamp, effTurn) => {
                    const { added, regressions } = applyCognitionUpdates(loadCognition(), items, { turn: effTurn, now });
                    stampRows(added, stamp, 'C');
                    writeLedger(paths.cognition, [...rawOf(paths.cognition), ...added]);
                    return {
                        action: 'cognition', turn: effTurn, sessionTurn: turn,
                        addedCount: added.length, added, regressions, ledger: paths.cognition,
                    };
                }, sid, exec);
            }

            if (args.action === 'pledge_setup') {
                if (typeof args.subject !== 'string' || args.subject.trim() === '') throw new Error('subject 必填（承诺主体）');
                if (typeof args.statement !== 'string' || args.statement.trim() === '') throw new Error('statement 必填（一句话写清承诺）');
                if (!Number.isInteger(args.dueTurn) || args.dueTurn < 1) {
                    throw new Error('dueTurn 必填（正整数）——没有到期轮号，承诺就永远不会显形，欠账治理就失效了');
                }
                // PII 只扫 statement/note（自由文本）；subject 是主体标识不动
                const statement = piiField('statement', args.statement);
                const pledgeNote = piiField('note', typeof args.note === 'string' ? args.note : '');
                return writeOp(turn, async (stamp, effTurn, base) => {
                    const live = loadPledges();
                    const created = makePledge(live, {
                        subject: args.subject, action: statement,
                        // dueTurn 也按同一基准平移：模型说的「第 N 轮到期」是**本会话**的第 N 轮，
                        // 不平移的话跨会话立约的截止时间会落在遥远的过去，一立就判超期。
                        createdTurn: effTurn, dueTurn: args.dueTurn + base,
                        note: pledgeNote,
                    });
                    const pledge = created[created.length - 1];
                    stampRows([pledge], stamp, 'P');
                    writeLedger(paths.pledges, [...rawOf(paths.pledges), pledge]);
                    return {
                        action: 'pledge_setup', turn: effTurn, sessionTurn: turn, id: pledge.id, rowId: pledge.rowId,
                        dueTurn: pledge.dueTurn, sessionDueTurn: args.dueTurn,
                        overdueNow: overduePledges(created, effTurn).map((o) => o.id), ledger: paths.pledges,
                    };
                }, sid, exec);
            }

            if (args.action === 'pledge_settle') {
                if (typeof args.id !== 'string' || args.id.trim() === '') throw new Error('id 必填（要结算的承诺 id）');
                if (args.status !== 'fulfilled' && args.status !== 'broken') throw new Error('status 只能 fulfilled/broken（单向状态机，登记是留痕，兑现与否由你判断）');
                return writeOp(turn, async (stamp, effTurn) => {
                    const live = loadPledges();
                    const next = settlePledge(live, args.id, args.status, effTurn, { note: typeof args.note === 'string' ? args.note : '' });
                    const updated = next.find((p) => p.id === args.id);
                    writeLedger(paths.pledges, rawOf(paths.pledges).map((p) => (p.id === args.id ? updated : p)));
                    // 学习闭环（v0.15.0）：违约/超期兑现自动产教训候选（零模型判定：broken 永远值得、
                    // 超期 fulfilled 值得、准时 fulfilled 不沉淀）。教训进 pending 候选池——不参与召回
                    // 与简报，人 accept 才落账；与自动抽取同一通道，学习不拆证据闸。
                    const lessonSource = `settlement:${args.id}`;
                    const fb = taskFeedback(next, args.id, { turn: effTurn, now: nowIso(), by: lessonSource });
                    let lesson = null;
                    if (fb.lesson !== null) {
                        // 结算文本入索引（与自动抽取写会话原文同通道）：证据闸在 accept 时
                        // 逐字回核「来源原文」，教训的 quote（结算注记/状态描述）必须真在库里
                        const idx = await getIndex();
                        if (idx.ok) upsertChunks(idx.db, [{ source: lessonSource, anchor: effTurn, seq: 0, text: fb.lesson.quote, label: '结算教训' }]);
                        const pool = addCandidates(loadCandidates(), [fb.lesson], { turn: effTurn, now: nowIso() });
                        if (pool.added.length > 0) {
                            writeLedger(paths.candidates, pool.rows);
                            lesson = { rowId: pool.added[0].rowId, key: fb.lesson.key, next: '教训已进候选池（不参与召回/简报）：node scripts/candidates.mjs accept 确认后落账（accept 仍逐字过证据闸）' };
                        }
                    }
                    return {
                        action: 'pledge_settle', turn: effTurn, sessionTurn: turn, id: args.id, status: args.status,
                        overdue: overduePledges(next, effTurn).map((o) => o.id),
                        lesson,
                    };
                }, sid, exec);
            }

            if (args.action === 'pledge_claim') {
                if (typeof args.id !== 'string' || args.id.trim() === '') throw new Error('id 必填（要认领的承诺 id）');
                if (typeof args.by !== 'string' || args.by.trim() === '') throw new Error('by 必填（认领者标识——匿名认领没有审计可言）');
                return writeOp(turn, async (stamp, effTurn) => {
                    const live = loadPledges();
                    const res = claimPledge(live, args.id.trim(), {
                        by: args.by, session: typeof args.session === 'string' ? args.session : '',
                        leaseTurns: Number.isInteger(args.leaseTurns) ? args.leaseTurns : null,
                        turn: effTurn, now: nowIso(),
                    });
                    if (res.reason !== undefined) {
                        // 拒收不改账本（他人租约未到期 / 父链 broken / 已结算）——如实返回，不静默
                        return { action: 'pledge_claim', turn: effTurn, sessionTurn: turn, id: args.id, claimed: false, reason: res.reason };
                    }
                    // 认领是既有行的工作分配态更新，不是新账本事件：rowId 保持不变——
                    // 重打标（stampRows 无条件覆盖）会让引用旧行 id 的审计/画布节点/撤销记录悬空。
                    // 只有旧行缺 rowId（历史脏数据）才补标。
                    if (typeof res.row.rowId !== 'string' || res.row.rowId === '') stampRows([res.row], stamp, 'P');
                    writeLedger(paths.pledges, rawOf(paths.pledges).map((p) => (p.id === args.id ? res.row : p)));
                    return {
                        action: 'pledge_claim', turn: effTurn, sessionTurn: turn, id: args.id, claimed: true,
                        claimedBy: res.row.claimedBy, leaseUntil: res.row.leaseUntil,
                        next: res.row.leaseUntil !== null
                            ? `租约至第 ${res.row.leaseUntil} 轮，到期自动失效（他人可接管）；结算 action=pledge_settle 自动清租约`
                            : '无租约认领：不释放就一直占着，action=pledge_release 主动放手',
                    };
                }, sid, exec);
            }

            if (args.action === 'pledge_release') {
                if (typeof args.id !== 'string' || args.id.trim() === '') throw new Error('id 必填（要释放的承诺 id）');
                if (typeof args.by !== 'string' || args.by.trim() === '') throw new Error('by 必填（释放者必须是认领者本人）');
                return writeOp(turn, async (stamp, effTurn) => {
                    const live = loadPledges();
                    const res = releasePledge(live, args.id.trim(), { by: args.by, turn: effTurn, now: nowIso() });
                    if (res.reason !== undefined) {
                        return { action: 'pledge_release', turn: effTurn, sessionTurn: turn, id: args.id, released: false, reason: res.reason };
                    }
                    writeLedger(paths.pledges, rawOf(paths.pledges).map((p) => (p.id === args.id ? res.row : p)));
                    return { action: 'pledge_release', turn: effTurn, sessionTurn: turn, id: args.id, released: true, next: '认领已释放，ready 榜立刻可见' };
                }, sid, exec);
            }

            if (args.action === 'pledge_ready') {
                // 可认领工作查询面（对标 beads 的 bd ready）：无 open 阻塞器 + 无活跃租约 + 父链未 broken。
                // 纯读：租约/阻塞都是行上既有字段的代码判定，零写入。
                const atTurn = ledgerTurnOf(args.turn, exec);
                const rows = loadPledges();
                const ready = readyPledges(rows, atTurn);
                return {
                    action: 'pledge_ready', turn: atTurn ?? 0, readyCount: ready.length,
                    ready: ready.map((r) => ({
                        id: r.id, subject: r.subject, action: r.action, dueTurn: r.dueTurn,
                        ...(r.overdue ? { overdue: true } : {}),
                    })),
                    next: ready.length === 0 ? '没有可认领的工作（全被租约占着 / 父链 blocked / 已结算）' : '认领 action=pledge_claim（by=你的 agent 标识，可选 leaseTurns）',
                };
            }

            if (args.action === 'handoff') {
                // 工作流交接（v0.19.0，claim-once 协议）：session 结束前把「走到哪了、
                // 什么失败了、还开着什么」类型化移交下一棒。快照段全由代码从账本算出
                //（openPledges / overdue / at_risk / pending 候选数），模型只补一句
                // handoffSummary（人话），不新造任何「记忆」——交接是计算态快照。
                if (typeof args.from !== 'string' || args.from.trim() === '') throw new Error('from 必填（交接发起方——无主交接没有审计可言）');
                const subj = typeof args.subject === 'string' ? args.subject.trim() : '';
                if (subj === '') throw new Error('subject 必填（一句话说清交接的是什么工作）');
                return writeOp(turn, async (stamp, effTurn) => {
                    const pledges = loadPledges();
                    const snapshot = {
                        openPledges: openPledges(pledges).slice(0, 12).map((p) => ({ id: p.id, subject: p.subject, action: p.action, dueTurn: p.dueTurn })),
                        overdue: overduePledges(pledges, effTurn).map((p) => ({ id: p.id, dueTurn: p.dueTurn })),
                        atRisk: pledges
                            .filter((p) => p.parentId === undefined)
                            .map((p) => ({ id: p.id, status: parentPledgeStatus(pledges, p.id).status }))
                            .filter((p) => p.status === 'at_risk')
                            .map((p) => ({ id: p.id })),
                        pendingCandidates: countPending(loadCandidates()),
                    };
                    const live = loadHandoffs();
                    const { handoffs, added } = makeHandoff(live, {
                        from: args.from, subject: args.subject,
                        summary: typeof args.handoffSummary === 'string' ? args.handoffSummary : '',
                        ...snapshot,
                    }, { turn: effTurn, now: nowIso() });
                    stampRows(added, stamp, 'H');
                    writeLedger(paths.handoffs ?? `${root}/handoffs.json`, handoffs);
                    return {
                        action: 'handoff', turn: effTurn, sessionTurn: turn,
                        id: added[0].id,
                        snapshot: { open: snapshot.openPledges.length, overdue: snapshot.overdue.length, atRisk: snapshot.atRisk.length, pendingCandidates: snapshot.pendingCandidates },
                        next: '下一棒（任何 agent）开工先 taichu_brief——未领取的交接会置顶；领取 action=handoff_claim（by=领取方，claim-once）',
                    };
                }, sid, exec);
            }

            if (args.action === 'handoff_claim') {
                if (typeof args.handoffId !== 'string' || args.handoffId.trim() === '') throw new Error('handoffId 必填（要领取的交接 id，H1、H2…）');
                if (typeof args.by !== 'string' || args.by.trim() === '') throw new Error('by 必填（领取方标识）');
                return writeOp(turn, async (stamp, effTurn) => {
                    const live = loadHandoffs();
                    const res = claimHandoff(live, args.handoffId.trim(), { by: args.by, turn: effTurn, now: nowIso() });
                    // 领取 = 单向状态机（open → claimed）：已领取的交接第二棒再 claim 直接抛，
                    // 谁接了必须说得清（claim-once）。
                    writeLedger(paths.handoffs ?? `${root}/handoffs.json`, res.handoffs);
                    const digest = handoffDigest(res.row);
                    return {
                        action: 'handoff_claim', turn: effTurn, sessionTurn: turn,
                        id: res.row.id, claimedBy: res.row.claimedBy,
                        snapshot: { open: res.row.openPledges?.length ?? 0, overdue: res.row.overdue?.length ?? 0, atRisk: res.row.atRisk?.length ?? 0, pendingCandidates: res.row.pendingCandidates ?? 0 },
                        briefing: digest,
                        next: '接手：快照段是「第 N 轮」的视图，开工先 taichu_brief 拿最新账本（交接后账本可能又推进了）',
                    };
                }, sid, exec);
            }

            if (args.action === 'derive') {
                const inputs = parseJsonParam(args.derivations, 'derivations');
                return writeOp(turn, async (stamp, effTurn) => {
                    const live = loadDerivations();
                    const { added, rejected } = applyDerivations(live, inputs, { turn: effTurn, now, facts: loadFacts() });
                    stampRows(added, stamp, 'D');
                    writeLedger(paths.derivations, [...rawOf(paths.derivations), ...added]);
                    return {
                        action: 'derive', turn: effTurn, sessionTurn: turn,
                        addedCount: added.length, added, rejected, ledger: paths.derivations,
                    };
                }, sid, exec);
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
                // PII 扫 skill 的自由文本字段（goal/note/steps）；name/preconditions 是结构化标识，
                // 且 steps 是动作名数组（与 action 登记表同口径）——只扫 goal/note 两处。
                if (typeof input.goal === 'string') input.goal = piiField('skill.goal', input.goal);
                if (typeof input.note === 'string') input.note = piiField('skill.note', input.note);
                return writeOp(turn, async (stamp, effTurn) => {
                    const live = loadSkills();
                    const { added, skill } = recordSkill(live, input, { turn: effTurn, now });
                    stampRows(added, stamp, 'K');
                    writeLedger(paths.skills, [...rawOf(paths.skills), ...added]);
                    // 学习闭环（v0.26.0 P1 修复）：skill failure → skillLesson 跨次统计，
                    // 该技能最近失败即自动沉淀教训候选（与 taskFeedback 同通道：quote 入索引
                    // 过证据闸，人 accept 才落账）。此前 skillLesson 无生产调用，学了不总结。
                    let skillLessonCand = null;
                    if (input.outcome === 'failure') {
                        const sl = skillLesson(loadSkills(), input.name, { turn: effTurn, now: nowIso() });
                        if (sl.lesson !== null) {
                            const lessonSource = `skill-lesson:${input.name}`;
                            const idx = await getIndex();
                            if (idx.ok) upsertChunks(idx.db, [{ source: lessonSource, anchor: effTurn, seq: 0, text: sl.lesson.quote, label: '技能教训' }]);
                            const pool = addCandidates(loadCandidates(), [{ ...sl.lesson, source: lessonSource }], { turn: effTurn, now: nowIso() });
                            if (pool.added.length > 0) {
                                writeLedger(paths.candidates, pool.rows);
                                skillLessonCand = { rowId: pool.added[0].rowId, key: sl.lesson.key, failures: sl.failures.length };
                            }
                        }
                    }
                    // sleeptime 自动整合（v0.18.0，opt-in，零模型）：技能结算计数 +1，
                    // 每 sleeptimeEvery 条跑一轮「确定性巩固候选 → 证据绑定 → applyAbstractions」。
                    // 计数落 meta.sleeptime（跨会话连续）；产物走与 action=consolidate
                    // 相同的代码闸（covers 必须已落账、禁未来前提、引文逐字回核）——
                    // 触发器只是计时器，判定全在闸里；失败不影响本次 skill 落账。
                    let sleeptime = null;
                    let metaUpdates = null;
                    if (config.sleeptimeEnabled) {
                        const meta = readMeta(paths.meta);
                        const count = (Number.isInteger(meta.sleeptime) ? meta.sleeptime : 0) + 1;
                        const every = Math.max(1, Number.isInteger(config.sleeptimeEvery) ? config.sleeptimeEvery : 4);
                        if (count >= every) {
                            const cands = consolidationCandidates({ facts: loadFacts(), atTurn: effTurn, limit: 20 });
                            const drafts = bindConsolidationEvidence(cands, loadFacts());
                            const res = applyAbstractions(loadAbstractions(), drafts, { turn: effTurn, now: nowIso(), facts: loadFacts(), cognitionRows: loadCognition() });
                            if (res.added.length > 0) {
                                // 先打标后落盘（与 action=consolidate 同序）：rowId/clock/recordedTurn
                                // 是落盘内容的一部分——写反了盘上就是无 rowId 的裸行，
                                // forget target=abstractions 对这批行永远撤不掉。
                                // 回写走 rawOf + added（不写 res.abstractions 过滤视图）：
                                // 已撤销/擦除的行只被读侧隔离，不被写侧抹掉（append-only 不丢账）。
                                stampRows(res.added, stamp, 'A');
                                writeLedger(paths.abstractions, [...rawOf(paths.abstractions), ...res.added]);
                            }
                            // 反思通道（v0.21.0，opt-in sleeptimeReflect）：巩固后顺带一轮
                            // 「矛盾巡检 → 确定性反思候选」（alias-split/near-dup 转别名候选）。
                            // 产物走候选池（addCandidates，人 confirm 才落账，与正确错/压缩同通道），
                            // 不在 sleeptime 里自动改账——触发器只是计时器，裁决全在人。
                            let reflected = null;
                            if (config.sleeptimeReflect) {
                                const found = detectConflicts({ facts: loadFacts(), derivations: loadDerivations(), aliases: loadAliases(), atTurn: effTurn });
                                const { candidates: reflCands } = reflectionCandidates(found, { origin: 'tool', limit: 10 });
                                if (reflCands.length > 0) {
                                    const pool = addCandidates(loadCandidates(), reflCands, { turn: effTurn, now: nowIso(), maxPerCall: Math.max(20, reflCands.length) });
                                    writeLedger(paths.candidates, pool.rows);
                                    reflected = { contradictions: found.length, candidates: reflCands.length, added: pool.added.length, skipped: pool.skipped };
                                } else {
                                    reflected = { contradictions: found.length, candidates: 0, note: '无可修复矛盾（或全需人裁决，见 reviews）' };
                                }
                            }
                            sleeptime = { count: count % every, consolidated: res.added.length, skipped: res.skipped.length, rejected: res.rejected.length, candidates: cands.length, ...(reflected !== null ? { reflected } : {}) };
                        } else {
                            sleeptime = { count: count % every, note: `未达阈值（每 ${every} 条技能结算触发一次）` };
                        }
                        metaUpdates = { sleeptime: count % every === 0 ? 0 : count };
                    }
                    return { action: 'skill', turn: effTurn, sessionTurn: turn, skill, ledger: paths.skills, ...(skillLessonCand !== null ? { skillLesson: skillLessonCand } : {}), ...(sleeptime !== null ? { sleeptime } : {}), ...(metaUpdates !== null ? { metaUpdates } : {}) };
                }, sid, exec);
            }

            if (args.action === 'alias') {
                const inputs = parseJsonParam(args.aliases, 'aliases');
                return writeOp(turn, async (stamp, effTurn) => {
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
                        added.push({ alias, canonical, turn: effTurn, now: nowIso(), note: typeof a.note === 'string' ? a.note : '' });
                    }
                    writeLedger(paths.aliases, [...current, ...added]);
                    return {
                        action: 'alias', turn: effTurn, sessionTurn: turn,
                        addedCount: added.length, added, ledger: paths.aliases,
                    };
                }, sid, exec);
            }

            if (args.action === 'feedback') {
                const inputs = parseJsonParam(args.feedback, 'feedback');
                return writeOp(turn, async (stamp, effTurn) => {
                    const row = makeFeedbackRow({ turn: effTurn, now: nowIso(), query: typeof args.query === 'string' ? args.query : '', hits: inputs });
                    writeLedger(paths.feedback, [...rawOf(paths.feedback), row]);
                    return {
                        action: 'feedback', turn: effTurn, sessionTurn: turn,
                        recorded: row.hits.length, row, ledger: paths.feedback,
                    };
                }, sid, exec);
            }

            if (args.action === 'propose') {
                const inputs = parseJsonParam(args.candidates, 'candidates');
                return writeOp(turn, async (stamp, effTurn) => {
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
                    const res = addCandidates(loadCandidates(), acceptedProposals, { turn: effTurn, now });
                    writeLedger(paths.candidates, res.rows);
                    return {
                        action: 'propose', turn: effTurn, sessionTurn: turn,
                        added: res.added.map((c) => ({ rowId: c.rowId, kind: c.kind })),
                        skipped: res.skipped,
                        rejected,
                        pending: countPending(res.rows),
                        next: '候选已进池（不参与召回/简报）。用户确认：node scripts/candidates.mjs list / accept --ids C1',
                    };
                }, sid, exec);
            }

            if (args.action === 'correct') {
                // 自然语言纠错（v0.20.0，借鉴 memU）：NL 是**意图**，引文才是**证据**。
                // nlCorrections 词法精确定位旧账 + 证据门禁（缺 quote 拒），产物是候选，
                // 仍走 propose 同一条证据闸 + 候选池确认，不绕过「写入须证据」红线。
                const inputs = parseJsonParam(args.corrections, 'corrections');
                return writeOp(turn, async (stamp, effTurn) => {
                    const facts = loadFacts();
                    const { proposals, audits, skipped } = nlCorrections(inputs, facts);
                    // 候选照走 propose 的证据闸（逐字回核已索引来源）
                    const rejected = [];
                    const acceptedProposals = [];
                    for (let i = 0; i < proposals.length; i += 1) {
                        const p = proposals[i];
                        const corpus = await quoteCorpusOf(p.evidence.source);
                        const why = corpus === null
                            ? `来源「${p.evidence.source}」不在索引里，无法核验引文——先 taichu_index 存原文`
                            : verifyEvidence({ kind: 'quote', source: p.evidence.source, quote: p.evidence.quote }, corpus);
                        if (why !== null) { rejected.push({ index: i, entity: p.entity, key: p.key, reason: why }); continue; }
                        acceptedProposals.push(p);
                    }
                    const res = addCandidates(loadCandidates(), acceptedProposals, { turn: effTurn, now });
                    if (acceptedProposals.length > 0) writeLedger(paths.candidates, res.rows);
                    return {
                        action: 'correct', turn: effTurn, sessionTurn: turn,
                        added: res.added.map((c) => ({ rowId: c.rowId, entity: c.entity, key: c.key, value: c.value })),
                        skipped,
                        rejected,
                        audits,
                        pending: countPending(res.rows),
                        next: res.added.length > 0
                            ? '纠错候选已进池（旧值留痕，新值待人确认）。node scripts/candidates.mjs accept --ids <rowId> 确认后才真正改账（仍过证据闸）'
                            : '没有纠错候选进池——见 audits/rejected 看每条被拒的原因（缺引文 / 新旧同值 / 来源不在索引）',
                    };
                }, sid, exec);
            }

            if (args.action === 'check') {
                // 写前决策冲突核查（v0.21.0，借鉴 Trail-code 的 trail check）：
                // 把「即将写的提案」对着账本扫一遍，端出会顶掉的现行事实 + 同实体相关
                // 事实（带 origin/note/turn/hard/pinned——谁·何时·为何）。**纯读不写、不拦**，
                // agent 看完 surfaces 再决定该不该写、覆盖 hard 要不要带 overrideNote。
                const inputs = parseJsonParam(args.proposals, 'proposals');
                const facts = loadFacts();
                const surfaces = inputs.map((u) => {
                    if (u === null || typeof u !== 'object') return { error: 'proposals 元素必须是对象' };
                    try {
                        // 近重复门控（v0.25.0，llm-wiki gate 词法版）：同实体**不同键**里
                        // 已有等价/近重值 = 「同件事换个键在写」——头号腐蚀源，报告不拦
                        const dups = dupGate(facts, { entity: u.entity, key: u.key, value: u.value });
                        return {
                            entity: String(u.entity ?? ''), key: String(u.key ?? ''),
                            ...surfaceConflicts(facts, { entity: u.entity, key: u.key, value: u.value }),
                            duplicates: dups.duplicates, nearDup: dups.similar, relatedValues: dups.related,
                        };
                    } catch (err) {
                        return { error: err.message };
                    }
                });
                const dupN = surfaces.reduce((n, s) => n + (s.duplicates?.length ?? 0), 0);
                return {
                    action: 'check', turn,
                    surfaces,
                    conflicts: surfaces.reduce((n, s) => n + (s.conflicts?.length ?? 0), 0),
                    next: dupN > 0
                        ? `有 ${dupN} 处同实体异键近重复——先合并（改写已有键）别另开新键；冲突与近重复都不拦写，看完再决定`
                        : (surfaces.some((s) => s.conflicts?.length > 0)
                            ? '有冲突——覆盖前先看 who/when/why（origin/note/turn）；是 hard 铁律就带 ≥4 字 overrideNote 再写，否则别悄悄改'
                            : '无冲突，可直接写'),
                };
            }

            if (args.action === 'forget-plan') {
                // 配额制遗忘体检（v0.21.0，借鉴 MemoryBear 的配额制收敛）：
                // 出「若要收敛到 memoryLimit 该撤哪些行（弱 ACT-R 激活优先）」的**建议**，
                // 纯读不落账——执行走既有 forget（revoke，留审计）。pinned/枢纽实体不进计划。
                const memoryLimit = Number.isInteger(args.memoryLimit) ? args.memoryLimit : null;
                const batchSize = Number.isInteger(args.batchSize) ? args.batchSize : 50;
                const facts = loadFacts();
                const plan = forgetPlan(facts, {
                    // 时间锚（v0.26.0 P1）：会话轮号 → 账本轮号（激活衰减基于账本轮差，
                    // 直接拿会话轮号会错位）。obsoleteFirst（v0.24.0 接线）：人声明过时的键排撤除队首。
                    currentTurn: ledgerTurnOf(turn, exec) ?? turn,
                    memoryLimit,
                    batchSize,
                    feedbackRows: loadFeedback(),
                    obsoleteFirst: obsoleteTargets(loadFeedback()),
                });
                return {
                    action: 'forget-plan', turn,
                    total: plan.total, remaining: plan.remaining, protected: plan.protected, overQuota: plan.overQuota,
                    plan: plan.plan,
                    next: plan.plan.length > 0
                        ? `计划撤 ${plan.plan.length} 条（弱激活优先，pinned/枢纽实体已排除）。要执行：逐条 action=forget target=facts rowId=<rowId>（revoke 留审计）——本动作只体检不落账`
                        : (memoryLimit === null ? '未给配额——只出激活值排序不动手；给 memoryLimit 才出收敛计划' : `已在配额内或无可撤行（剩 ${plan.remaining} 条），不动手`),
                };
            }

            if (args.action === 'reconcile') {
                // 读侧 reconcile（v0.24.0，dsh-prime-memory 核对器纪律的词法版）：
                // 把**落账后**的事实拿到来源原文面前回核。三态 supported/superseded/unverifiable，
                // 铁律 = 证据缺失一律 unverifiable、永不判冲突（假阳性比漏检更糟——误判会驱动人
                // 去「修正」一条本来正确的记忆）。纯读不写账：判定只进报告，要撤走 forget（revoke 审计）。
                const facts = loadFacts();
                const { ok, db } = await getIndex();
                // corpus = 各来源的原文（索引里按 source 聚合；来源不在索引 = 语料不可得 → 该来源行判 unverifiable）
                const corpusBySource = {};
                if (ok) {
                    for (const src of new Set(facts.map((f) => f?.evidence?.source).filter((s) => typeof s === 'string' && s !== ''))) {
                        corpusBySource[src] = sourceCorpus(db, src);
                    }
                }
                // upto 是会话轮号 → 过 ledgerTurnOf 翻译成账本轮号（模型传会话第 N 轮，
                // 直接比账本会把窗口截到远古——与 forget-plan/compact/asOf 同一纪律）
                const uptoLedger = ledgerTurnOf(args.upto, exec);
                const report = reconcileFacts(facts, { corpusBySource, upTo: uptoLedger });
                return {
                    action: 'reconcile', turn,
                    ...report,
                    degraded: !ok,
                    next: report.counts.unverifiable > 0
                        ? `${report.counts.unverifiable} 条 unverifiable（引文回核不上/语料不可得）——人工裁决：源文变了就补新证据，确属错就 action=forget rowId=<rowId>（revoke 留审计）；本动作只核不改`
                        : `全部回核通过（superseded ${report.counts.superseded} 条是历史留痕不是错）。本动作只核不改`,
                };
            }

            if (args.action === 'usage') {
                // topN 使用口径（v0.24.0，prime-memory recall-usage 纪律）：
                // 进召回榜才算 attempts、判 used 才算使用——「召回了但没人用」是遗忘前兆，
                // 与「没被召回到」是两个不同事实。纯读 feedback + activity 账本，零写。
                // v0.27.0：attempts 分母并上轮迹账本（宿主自动记的 inject/recall 轮），
                // verdict 仍只认 feedback——分母完整了，rate 低才真说明「召回了没人用」。
                const rows = usageStats(loadFeedback(), loadActivity());
                return {
                    action: 'usage', turn,
                    rows,
                    next: rows.length > 0
                        ? `使用率口径：attempts=进榜轮数（含自动注入轮迹），used=人判 used 轮数，rate=used/attempts。rate 低 = 召回噪声（考虑调 minHitRatio / 衰减半衰期）`
                        : '无反馈记录且无轮迹（feedback/activity 账本为空）——先 taichu_recall 再 action=feedback 留痕，使用率才可算',
                };
            }

            if (args.action === 'obsolete') {
                // 显式过时声明（v0.24.0，prime-memory 的 -1 分口径 + 账本化）：
                // 人声明「某条记忆过时了」= feedback 行 verdict=obsolete + target:{entity,key} 指认到键。
                // 只写 feedback 账本（关于记忆的观察，与记忆本体分离——观察值不进记忆快照），
                // 不删行：forgetPlan(obsoleteFirst) 会让被指认键排撤除队首，执行仍走 forget（revoke 审计）。
                const inputs = parseJsonParam(args.obsolete, 'obsolete');
                return writeOp(turn, async (stamp, effTurn) => {
                    const hits = [];
                    const rejected = [];
                    for (let i = 0; i < inputs.length; i += 1) {
                        const o = inputs[i];
                        if (o === null || typeof o !== 'object') { rejected.push({ index: i, reason: 'obsolete 元素必须是对象' }); continue; }
                        const entity = String(o.entity ?? '').trim();
                        const key = String(o.key ?? '').trim();
                        if (entity === '' || key === '') { rejected.push({ index: i, reason: '缺 entity/key——「过时」要指认到具体键' }); continue; }
                        // 对着账本核：键不在现行事实里 = 指认落空，如实报不硬写
                        const current = [...latestFactRows(loadFacts()).values()].map(({ f }) => f);
                        if (!current.some((f) => f.entity === entity && f.key === key)) {
                            rejected.push({ index: i, reason: `「${entity}·${key}」不在现行事实里（没落过账或已撤）——无过时对象` });
                            continue;
                        }
                        hits.push({ source: '用户声明', anchor: null, verdict: 'obsolete', target: { entity, key }, note: typeof o.note === 'string' ? o.note : '' });
                    }
                    if (hits.length === 0) {
                        return { action: 'obsolete', turn: effTurn, recorded: 0, rejected, next: '没有可记录的过时声明（全被拒）' };
                    }
                    const row = makeFeedbackRow({ turn: effTurn, now: nowIso(), query: typeof args.query === 'string' ? args.query : '', hits });
                    writeLedger(paths.feedback, [...rawOf(paths.feedback), row]);
                    return {
                        action: 'obsolete', turn: effTurn, sessionTurn: turn, recorded: row.hits.length, rejected,
                        rowId: row.hits.map((h) => `${h.target.entity}·${h.target.key}`),
                        next: `已记 ${row.hits.length} 条过时声明（feedback 账本留痕）。撤除：action=forget-plan（obsolete 键排队首）再逐条 action=forget——声明本身不删任何行`,
                    };
                }, sid, exec);
            }

            if (args.action === 'heal') {
                // heal 行动清单（v0.25.0，llm-wiki heal 遍词法版）：把 reconcile 的
                // unverifiable/superseded 判定合流静默窗 + 使用率，每行给一个动作
                // （reaffirm / re-revise / forget）——「查出来就给你该干嘛」。
                // 纯读不写：清单是建议，执行走既有通道（forget=revoke 审计、
                // pin/补证据=remember facts），与 check / forget-plan 同纪律。
                const facts = loadFacts();
                const { ok, db } = await getIndex();
                const corpusBySource = {};
                if (ok) {
                    for (const src of new Set(facts.map((f) => f?.evidence?.source).filter((s) => typeof s === 'string' && s !== ''))) {
                        corpusBySource[src] = sourceCorpus(db, src);
                    }
                }
                const upto = ledgerTurnOf(args.upto, exec);
                const rec = reconcileFacts(facts, { corpusBySource, upTo: upto });
                // 使用率（v0.24.0 P1）：低使用 = 撤了没人疼，re-revise 优先
                // v0.27.0：分母并上轮迹账本（与 action=usage 同口径）
                const usage = usageStats(loadFeedback(), loadActivity());
                // quietRows 接线（v0.25.0 P1 修复）：对每条 fact 跑静默窗，
                // unverifiable + 静默超窗 → re-revise（此前没传 quietRows，静默信号丢了）。
                // 时间锚走账本轮号（会话轮号直接比会错位）。
                const curTurn = ledgerTurnOf(turn, exec) ?? turn;
                const quietRows = facts
                    .map((f) => {
                        const w = quietWindow(f, { currentTurn: curTurn, keptUntil: f?.keptUntil ?? 0 });
                        return { rowId: f?.rowId ?? null, stale: w.stale, unused: w.unused };
                    })
                    .filter((q) => q.rowId !== null);
                const report = healReport({ verdicts: rec.verdicts, quietRows, usage, currentTurn: curTurn });
                return {
                    action: 'heal', turn,
                    counts: report.counts,
                    queue: report.queue,
                    degraded: !ok,
                    next: report.queue.length > 0
                        ? `有 ${report.queue.length} 行待裁决（re-revise ${report.counts.revise} / reaffirm ${report.counts.reaffirm} / forget ${report.counts.forget}）——逐行执行：forget target=facts rowId=<rowId>（revoke 留审计）；reaffirm = 补新证据重落（remember facts + pinned）；本清单只建议不裁决`
                        : '无可裁决行（reconcile 全 supported）——健康',
                };
            }

            if (args.action === 'consolidate') {
                const inputs = parseJsonParam(args.abstractions, 'abstractions');
                return writeOp(turn, async (stamp, effTurn) => {
                    // 证据闸与 facts 同口径：每条 evidence.quote 必须逐字命中已索引来源
                    const rejected = [];
                    const accepted = [];
                    for (let i = 0; i < inputs.length; i += 1) {
                        const item = inputs[i];
                        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
                            rejected.push({ index: i, reason: 'abstractions 元素必须是对象' });
                            continue;
                        }
                        const evs = Array.isArray(item.evidence) ? item.evidence : [];
                        if (evs.length === 0) {
                            rejected.push({ index: i, reason: '缺 evidence（至少一条原文引文）——归纳也要有出处' });
                            continue;
                        }
                        let bad = null;
                        for (const e of evs) {
                            const src = String(e?.source ?? '');
                            const corpus = await quoteCorpusOf(src);
                            if (corpus === null) { bad = `来源「${src}」不在索引里，无法核验引文——先 taichu_index 存原文`; break; }
                            const why = verifyEvidence({ kind: 'quote', source: src, quote: e?.quote }, corpus);
                            if (why !== null) { bad = why; break; }
                        }
                        if (bad !== null) { rejected.push({ index: i, reason: bad }); continue; }
                        accepted.push(item);
                    }
                    const res = applyAbstractions(loadAbstractions(), accepted, {
                        turn: effTurn, now,
                        facts: loadFacts(), cognitionRows: loadCognition(),
                    });
                    stampRows(res.added, stamp, 'A');
                    if (res.added.length > 0) {
                        writeLedger(paths.abstractions, [...rawOf(paths.abstractions), ...res.added]);
                    }
                    return {
                        action: 'consolidate', turn: effTurn, sessionTurn: turn,
                        addedCount: res.added.length,
                        added: res.added.map((a) => ({ rowId: a.rowId, kind: a.kind, covers: a.covers.length })),
                        rejected: [...rejected, ...res.rejected],
                        skipped: res.skipped,
                        next: '抽象已落账（brief 单独一段，不冒充事实）；前提被改值/撤销后会自动标失效',
                    };
                }, sid, exec);
            }

            if (args.action === 'abstractions') {
                const facts = loadFacts();
                const cognitionRows = loadCognition();
                const rows = loadAbstractions();
                const atTurn = ledgerTurnOf(args.turn, exec);
                return {
                    action: 'abstractions',
                    turn: atTurn,
                    count: rows.length,
                    rows: rows.slice(-20),
                    warnings: abstractionWarnings(rows, { facts, cognitionRows, atTurn }),
                    candidates: consolidationCandidates({ facts, atTurn }),
                    next: rows.length === 0
                        ? '还没有抽象：先看 candidates（同键变更 ≥3 次 / 实体 ≥3 键），确认后用 action=consolidate 提交'
                        : '前提失效的抽象需要复核：改 covers 重新提交，或 forget target=abstractions 撤销',
                };
            }

            if (args.action === 'candidates') {
                const pending = pendingCandidates(loadCandidates(), { limit: 50 });
                return {
                    action: 'candidates', turn, pending: pending.length,
                    rows: pending,
                    next: pending.length === 0 ? '没有待确认候选' : 'node scripts/candidates.mjs accept --ids <rowId,...> 逐条确认（accept 仍过证据闸）',
                };
            }

            if (args.action === 'compact') {
                // 冷压缩（v0.19.0，只读建议 + opt-in 转候选，不删任何旧值）：
                // 把「被顶且反复改值」的键压成一条 durable 建议——旧版本退默认召回
                // （retention 同口径），行本身一条不删（as-of 重放仍可见）。
                const facts = loadFacts();
                const atTurn = ledgerTurnOf(args.turn, exec);
                const sugg = compactSuggestions(facts, { upTo: atTurn });
                if (args.toPool !== true) {
                    // 缺省 = 只出建议（人看了再决定）；显式 toPool=true 才把建议转候选
                    return {
                        action: 'compact', turn: atTurn, suggestions: sugg.length,
                        rows: sugg,
                        next: sugg.length === 0
                            ? '没有可压缩的改值链（同键 <3 版或未到阈值）'
                            : '确认后转候选池：action=compact toPool=true（产物进 pending，accept 仍过证据闸——不直接落账）',
                    };
                }
                const cands = compactFactsToCandidates(sugg, { source: 'compact' });
                return writeOp(turn, async (stamp, effTurn) => {
                    const pool = addCandidates(loadCandidates(), cands, { turn: effTurn, now: nowIso(), maxPerCall: Math.max(20, cands.length) });
                    if (pool.added.length > 0) writeLedger(paths.candidates, pool.rows);
                    // 候选 rowId 由 addCandidates 落盘时打（C{turn}-n），这里不再补 stamp——
                    // 写盘后改内存对象无持久效果，纯死代码（v0.27.0 移除）。
                    return {
                        action: 'compact', turn: effTurn, pooled: pool.added.length, skipped: pool.skipped,
                        next: pool.added.length === 0
                            ? '没有新候选（已压过或无改值链）'
                            : `${pool.added.length} 条压缩候选进 pending 池（压缩值占位 quote——accept 前补真引文或走 asserted 裁决）：node scripts/candidates.mjs list / accept`,
                    };
                }, sid, exec);
            }

            if (args.action === 'propose_llm') {
                // 语义抽取（opt-in LLM）：LLM 只负责「捞得准」，候选仍走与 propose 同一条
                // 证据闸 + 时钟通道进 pending 池——治理红线不因语义层放宽。
                const text = String(args.llmText ?? '').trim();
                if (text === '') throw new Error('propose_llm 需要 llmText（要抽取的原文）');
                const chat = requireChat('propose_llm');
                const sourceName = typeof args.source === 'string' && args.source.trim() !== '' ? args.source.trim() : 'llm-extract';
                const max = Number.isInteger(args.llmMax) ? args.llmMax : 4;
                const res = await extractSemantic(chat, text, { source: sourceName, max });
                accumulateUsage('llm', res.usage); // Token 可观测：propose_llm 用量入账
                if (!res.ok) throw new Error(`语义抽取失败（降级：改用确定性抽取 propose）：${res.reason}`);
                return writeOp(turn, async (stamp, effTurn) => {
                    // 与 propose 同口径：逐条过证据闸，不过闸的丢掉，不静默进池
                    const rejected = [];
                    const acceptedProposals = [];
                    for (const p of res.proposals) {
                        let norm;
                        try {
                            norm = normalizeProposal({ ...p, source: p.source ?? sourceName });
                        } catch (err) {
                            rejected.push({ reason: err.message });
                            continue;
                        }
                        const corpus = await quoteCorpusOf(norm.evidence.source);
                        const why = corpus === null
                            ? `来源「${norm.evidence.source}」不在索引里，无法核验引文——先 taichu_index 存原文`
                            : verifyEvidence({ kind: 'quote', source: norm.evidence.source, quote: norm.evidence.quote }, corpus);
                        if (why !== null) {
                            rejected.push({ reason: why });
                            continue;
                        }
                        acceptedProposals.push(norm);
                    }
                    const add = addCandidates(loadCandidates(), acceptedProposals, { turn: effTurn, now });
                    writeLedger(paths.candidates, add.rows);
                    return {
                        action: 'propose_llm', turn: effTurn, sessionTurn: turn,
                        proposed: res.proposals.length,
                        added: add.added.map((c) => ({ rowId: c.rowId, kind: c.kind })),
                        skipped: add.skipped,
                        rejected,
                        pending: countPending(add.rows),
                        next: '候选已进池（不参与召回/简报）。用户确认：node scripts/candidates.mjs list / accept --ids <rowId>',
                    };
                }, sid, exec);
            }

            if (args.action === 'draft_abstractions') {
                // 巩固拟稿（opt-in LLM）：确定性候选（零模型）→ LLM 拟 text/kind →
                // covers/evidence 由代码确定性绑定 → 返回的是 consolidate 的输入（草稿），
                // 落账仍走 action=consolidate 的完整闸（applyAbstractions + 证据闸）。
                const chat = requireChat('draft_abstractions');
                const atTurn = ledgerTurnOf(args.turn, exec);
                const cand = consolidationCandidates({ facts: loadFacts(), atTurn, limit: Number.isInteger(args.llmMax) ? args.llmMax : 6 });
                if (cand.length === 0) {
                    return {
                        action: 'draft_abstractions', turn, drafts: 0,
                        next: '没有确定性巩固候选（同键变更 <3 次 / 实体键 <3）——先攒事实，或人工用 action=consolidate',
                    };
                }
                const idOf = (c, i) => `cand-${i}`;
                const res = await draftAbstractions(chat, cand.map((c, i) => ({ ...c, id: idOf(c, i) })), loadFacts(), { max: cand.length });
                if (!res.ok) throw new Error(`巩固拟稿失败（降级：人工用 action=consolidate）：${res.reason}`);
                return {
                    action: 'draft_abstractions', turn,
                    drafts: res.drafts,
                    next: res.drafts.length === 0
                        ? '候选没被拟到（模型漏项）——可人工 action=consolidate，或下轮重试'
                        : '把 drafts 交给 action=consolidate（参数 abstractions）落账——covers/evidence 已由代码绑定，落账仍过完整闸',
                };
            }

            if (args.action === 'page') {
                if (!config.pagesEnabled) throw new Error('常设问题页未启用：请在插件配置开 pagesEnabled=true（派生视图，默认关）');
                let spec;
                try { spec = JSON.parse(args.page); } catch { throw new Error('page 必须是 JSON 对象字符串'); }
                if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('page 必须是 JSON 对象');
                return writeOp(turn, async (stamp, effTurn) => {
                    const current = loadStandingPages();
                    const { pages, added } = makePage(current, spec, { turn: effTurn, now: nowIso() });
                    stampRows(added, stamp, 'G');
                    // append-only 账本全量写回（同 abstractions 口径）：只写 added 会把历史页抹掉
                    writeLedger(paths.standingPages ?? `${root}/standing-pages.json`, [...rawOf(paths.standingPages ?? `${root}/standing-pages.json`), ...added]);
                    return {
                        action: 'page', turn: effTurn, sessionTurn: turn, id: added[0].id,
                        question: added[0].question, next: '页已登记（派生视图）：remember action=pages 读时渲染，账本变答案就变',
                    };
                }, sid, exec);
            }

            if (args.action === 'pages') {
                if (!config.pagesEnabled) throw new Error('常设问题页未启用：请在插件配置开 pagesEnabled=true');
                const atTurn = ledgerTurnOf(args.turn, exec);
                const rows = loadStandingPages();
                const targets = typeof args.pageId === 'string' && args.pageId.trim() !== ''
                    ? rows.filter((r) => r.id === args.pageId.trim())
                    : rows;
                if (targets.length === 0) {
                    return { action: 'pages', turn, pages: 0, next: '还没有常设问题页：用 action=page 登记（问题 + 配方）' };
                }
                // LLM 拟稿 opt-in（chatClient 缺席 = 纯确定性行）：拟稿只改呈现，确定性行永远在前。
                // 账本快照在循环外取一次（有 parse 缓存，但每页重复读仍是白花）；
                // aliasRows 传给 renderPage——页配方 entity 过别名归一（与 brief/facts 同口径）。
                const pageCtx = {
                    facts: loadFacts(), skills: loadSkills(), abstractions: loadAbstractions(),
                    aliasRows: loadAliases(),
                };
                const rendered = [];
                for (const pg of targets) {
                    const r = await refreshPage(chatClient, pg, { ...pageCtx, currentTurn: atTurn });
                    accumulateUsage('llm', r.usage); // Token 可观测：页拟稿用量入账
                    rendered.push(r);
                }
                return {
                    action: 'pages', turn, pages: rendered.length,
                    rendered,
                    next: '页是「截至第 N 轮的视图」，非事实本身；拟稿（prose）出 LLM，不信看确定性行（lines）',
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
                return writeOp(turn, async (stamp, effTurn) => {
                    const revs = revocations();
                    const revocation = makeRevocation(revs, {
                        target, match: { source, ...(anchor !== null ? { anchor } : {}) },
                        mode, turn: effTurn, reason, by: 'agent',
                    }, { now });
                    writeLedger(paths.revocations, [...revs, revocation]);
                    const { ok, db, reason: why } = await getIndex();
                    if (!ok) return { action: 'forget', turn: effTurn, target, source, anchor, revocation, removed: 0, degraded: true, reason: why };
                    const removed = removeChunks(db, { source, anchor });
                    return { action: 'forget', turn: effTurn, target, source, anchor, revocation, removed };
                }, sid, exec);
            }

            const rowId = typeof args.rowId === 'string' && args.rowId.trim() !== '' ? args.rowId.trim() : null;
            // 版本链撤除（v0.25.0）：chain = {entity,key}，按 supersedes 链撤整个演化史。
            // 只对 target=facts 生效（链是事实键的谱系；其他账本无 supersedes 语义）。
            let chainSpec = null;
            if (typeof args.chain === 'string' && args.chain.trim() !== '') {
                if (target !== 'facts') throw new Error('chain 撤除只对 target=facts 生效（版本链是事实键的谱系）');
                try {
                    const c = JSON.parse(args.chain);
                    if (c === null || typeof c !== 'object' || typeof c.entity !== 'string' || c.entity.trim() === '' || typeof c.key !== 'string' || c.key.trim() === '') {
                        throw new Error('chain 缺 entity/key');
                    }
                    chainSpec = { entity: c.entity.trim(), key: c.key.trim() };
                } catch (err) {
                    throw new Error(`chain 必须是 {"entity":"…","key":"…"} JSON（收到：${err.message}）`);
                }
            }
            if (rowId === null && match === null && chainSpec === null) throw new Error('forget 需要 rowId、match 或 chain 精确定位（不做模糊删除）');
            // 链撤除：整版本线各留一条 revoke（审计粒度 = 行，不打包成一条「撤了链」）
            if (chainSpec !== null) {
                return writeOp(turn, async (stamp, effTurn) => {
                    const ids = chainRowIds(loadFacts(), { entity: chainSpec.entity, key: chainSpec.key });
                    if (ids.length === 0) throw new Error(`「${chainSpec.entity}·${chainSpec.key}」没有带 supersedes 链的行（跨轮改值才落链；同轮改值/旧数据不记）——先用 recall 核对`);
                    const revs = revocations();
                    const made = [];
                    for (const id of ids) {
                        // 每次把已造的行并入基数再算下一个 id——否则同批全算出同一个号（撞主键）
                        const rev = makeRevocation([...revs, ...made], { target, mode, turn: effTurn, reason: `${reason}（版本链 ${chainSpec.entity}·${chainSpec.key} 逐行撤）`, by: 'agent', rowId: id }, { now: nowIso() });
                        made.push(rev);
                    }
                    const raw = rawOf(target === 'pages' ? paths.standingPages : paths[target]);
                    let next = raw;
                    for (const rev of made) {
                        // 每次只对本条链行的撤销应用变换（purge/redact）；revoke 模式不改 next
                        // （逻辑撤销靠 revocations 账本，读时过滤），下面统一追加。
                        if (mode === 'purge') next = purgeRows(next, [rev], target);
                        else if (mode === 'redact') next = applyRedactions(next, [rev], target);
                    }
                    const affected = raw.filter((row) => ids.includes(row.rowId));
                    writeLedger(target === 'pages' ? paths.standingPages : paths[target], next);
                    writeLedger(paths.revocations, [...revs, ...made]);
                    return {
                        action: 'forget', turn: effTurn, sessionTurn: turn, target, mode,
                        chain: { entity: chainSpec.entity, key: chainSpec.key, rows: ids.length },
                        affected: affected.length, rowIds: ids, revocations: made.length,
                        next: `已按版本链撤 ${ids.length} 行（逐行 revoke，各留审计）。要保留某版：as-of 重放不可逆——撤销前确认要连旧值一起撤`,
                    };
                }, sid, exec);
            }
            return writeOp(turn, async (stamp, effTurn) => {
                const revs = revocations();
                const revocation = makeRevocation(revs, {
                    target, mode, turn: effTurn, reason, by: 'agent',
                    ...(rowId !== null ? { rowId } : { match }),
                }, { now });
                const raw = rawOf(target === 'pages' ? paths.standingPages : paths[target]);
                const affected = raw.filter((row) => matchesRevocation(row, revocation));
                if (affected.length === 0) {
                    throw new Error(`没有命中任何行（target=${target}）——撤销必须精确命中，先用 recall/brief 核对 rowId`);
                }
                let next = raw;
                if (mode === 'purge') next = purgeRows(raw, [revocation], target);
                else if (mode === 'redact') next = applyRedactions(raw, [revocation], target);
                writeLedger(target === 'pages' ? paths.standingPages : paths[target], next);
                writeLedger(paths.revocations, [...revs, revocation]);
                return {
                    action: 'forget', turn: effTurn, sessionTurn: turn, target, mode, affected: affected.length,
                    rowIds: affected.map((r) => r.rowId ?? null), revocation,
                };
            }, sid, exec);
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
            upto: { type: 'integer', description: '可选：只看 anchor ≤ upto 的块——「截至第 N 轮能知道什么」。注意 anchor 是 taichu_index 里的来源序号，不是账本轮号。' },
            limit: { type: 'integer', description: `可选：最多返回几条（默认 ${config.limit}）。` },
            minHitRatio: { type: 'number', description: `可选：精度闸门（默认 ${config.minHitRatio}）。` },
            turn: { type: 'integer', description: `可选：当前轮号——用于反馈重排与遗忘曲线（越旧的块/反馈权重越低，半衰期 ${config.decayHalfLifeTurns} 轮）；不给 = 不衰减。` },
            includeCold: { type: 'boolean', description: '可选：全量榜含冷块（冷块排热块之后）。默认（retentionTurns>0 时）只返热块并显形冷块计数——冷≠删，这是显式找回通道。' },
            scope: { type: 'string', description: '可选：五维正交过滤（JSON 对象字符串 {"project":"alpha","user":"zues"}）——只命中 label 里带对应 scope 标签的块（打标在 taichu_index 的 docs 条目 scope 字段）。缺省维度不限制；没打标的块（含实体路账本行）在 scope 检索下不可见，如实少不凑满。' },
        },
        async execute(args, exec) {
            const { ok, db, reason } = await getIndex();
            if (!ok) return { degraded: true, reason, hits: [], rendered: [] };
            const limit = Number.isInteger(args.limit) && args.limit > 0 ? args.limit : config.limit;
            const minHitRatio = Number.isFinite(args.minHitRatio) ? args.minHitRatio : config.minHitRatio;
            const upTo = Number.isInteger(args.upto) && args.upto >= 0 ? args.upto : null;
            // turn 只用于反馈衰减，按账本轮号比；upto 是索引 anchor，不翻译（anchor 由 index 侧定义）
            const r = await doSearch(db, args.q, { limit, minHitRatio, upTo, turn: ledgerTurnOf(args.turn, exec) });
            // scope 过滤（v0.27.0 接线）：与 searchChunks 同口径——label 整 token 匹配；
            // 实体路的账本行没有 label，在 scope 检索下不可见（如实少，不混入）。
            if (typeof args.scope === 'string' && args.scope.trim() !== '') {
                const scope = parseJsonParam(args.scope, 'scope');
                if (scope === null || typeof scope !== 'object' || Array.isArray(scope)) {
                    throw new Error('scope 必须是 JSON 对象字符串（如 {"project":"alpha"}）');
                }
                const chunkHits = r.hits.filter((h) => h.label !== null && h.label !== undefined && matchScope(h.label, scope));
                r.hits = chunkHits.slice(0, limit); // 命中后内存筛：收窄后可能 < limit，不假装凑满
            }
            // 冷热分层（v0.17.0）：retentionTurns>0 时打冷标记；默认只返热块（冷计数显形），
            // includeCold=true 走全量榜（冷排热后，includeCold 语义）——冷 ≠ 删，这是找回通道
            if (config.retentionTurns > 0) {
                const la = latestAnchorOf(db);
                const marked = markCold(r.hits, la, { retentionTurns: config.retentionTurns });
                const allIncl = args.includeCold === true;
                const out = allIncl
                    ? [...marked.filter((h) => !h.cold), ...marked.filter((h) => h.cold)]
                    : hotOnly(marked);
                const coldN = coldCount(marked);
                r.hits = out;
                if (!allIncl && coldN > 0) r.coldExcluded = coldN; // 显形：还有 N 条冷块没给，includeCold=true 找回
            }
            // 渲染前逐条脱敏（写侧没脱的库内原文读侧兜底），再过去重 + 整轮注入帽。
            const lines = r.hits
                .map((h) => ({ key: `${h.source}#${h.anchor}:${h.seq}`, text: redactSecrets((config.explainRecall ? renderHitsExplain : renderHits)([h])[0] ?? '') }))
                .filter((l) => l.text !== '')
                .filter((l) => injectDeduper.shouldInject(l.key));
            const capped = applyInjectionBudget(lines.map((l) => l.text), config.maxTotalRecallChars);
            // 显式检索落账（v0.27.0）：进榜来源（去 snippet 的 hits 元数据）入 activity——
            // usageStats 分母「该来源进过榜几轮」由此完整，不再只等模型显式 feedback。
            recordActivity(makeActivityRow({
                kind: 'recall',
                sessionId: sessionIdOf(exec),
                sessionTitle: sessionTitleOf(exec),
                turn: Number.isInteger(args.turn) ? args.turn : null,
                query: args.q,
                sources: r.hits.map((h) => `${h.source}${h.anchor != null && h.anchor !== '' ? `#${h.anchor}` : ''}`),
                injected: capped.items.length > 0,
                tool: 'taichu_recall',
            }));
            return {
                degraded: r.degraded,
                reason: r.reason,
                // v0.26.0 P2 修复：hits 不再带 snippet（大字段且是未脱敏原文——rendered 已含
                // 脱敏+预算帽版，双份注入既费 token 又泄露）。hits 只留元数据（锚点/相关度/路），
                // 命中内容看 rendered。渲染在去 snippet 之前（renderHits 需要 snippet）。
                hits: r.hits.map(({ snippet, ...rest }) => rest),
                ...(r.coldExcluded !== undefined ? { coldExcluded: r.coldExcluded, note: `另有 ${r.coldExcluded} 条冷块未含（includeCold=true 全量找回）` } : {}),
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
        async execute(args, exec) {
            const facts = loadFacts();
            const cognitionRows = loadCognition();
            const pledges = loadPledges();
            const curTurn = ledgerTurnOf(args.turn, exec);
            let hits = null;
            if (typeof args.query === 'string' && args.query.trim() !== '') {
                const { ok, db } = await getIndex();
                if (ok) {
                    const r = await doSearch(db, args.query, { limit: config.limit, minHitRatio: config.minHitRatio, turn: curTurn });
                    hits = r.hits;
                    // brief 带查询也是一次显式检索：与 taichu_recall 同口径落账（v0.27.0）
                    recordActivity(makeActivityRow({
                        kind: 'recall',
                        sessionId: sessionIdOf(exec),
                        sessionTitle: sessionTitleOf(exec),
                        turn: Number.isInteger(args.turn) ? args.turn : null,
                        query: args.query,
                        sources: hits.map((h) => `${h.source}${h.anchor != null && h.anchor !== '' ? `#${h.anchor}` : ''}`),
                        injected: hits.length > 0,
                        tool: 'taichu_brief',
                    }));
                }
            }
            const entities = typeof args.entities === 'string' && args.entities.trim() !== ''
                ? args.entities.split(/[、,]/).map((s) => s.trim()).filter(Boolean)
                : undefined;
            const aliasRows = loadAliases();
            const derivations = loadDerivations();
            // 矛盾检测（只读）：别名分裂 / 推论与事实冲突 / 疑似同实体——进简报显形，不裁决
            const conflicts = detectConflicts({ facts, derivations, aliases: aliasRows, atTurn: curTurn });
            const b = assembleBriefing({
                facts, cognitionRows, pledges, hits,
                canon: (e) => resolveEntity(e, aliasRows),
                derivations,
                skills: loadSkills(),
                conflicts,
                abstractions: loadAbstractions(),
                currentTurn: curTurn,
                entities,
                budgetChars: Number.isInteger(args.budgetChars) && args.budgetChars > 0 ? args.budgetChars : config.budgetChars,
                halfLifeTurns: config.decayHalfLifeTurns,
                feedbackRows: loadFeedback(), // 访问加权（v0.19.0）：真实被用过的来源提权，衰减更慢
            });
            // 任务画布（v0.17.0，briefCanvas 默认开）：有 open 任务图（父承诺带子任务）时
            // 附一张确定性画布——node_id 即账本行号，阻塞/超期在图上显形，不靠模型总结
            let canvas = null;
            if (config.briefCanvas) {
                const roots = pledges.filter((p) => p?.status === 'open' && p.parentId === undefined);
                const active = roots.filter((p) => pledges.some((q) => q?.parentId === p.id));
                if (active.length > 0) {
                    canvas = renderTaskCanvas({ rootId: active[0].id, pledges, skills: loadSkills(), currentTurn: curTurn });
                    canvas.lines = canvasLines(canvas);
                }
            }
            // 工作流交接（v0.19.0）：未领取的 handoff 置顶——接手方先看到「上一棒停在哪」，
            // 快照段是上一棒 T 轮的视图（非最新账本），开工先核最新账本再领。
            const pendingHos = pendingHandoffs(loadHandoffs());
            // 学习闭环消费端（v0.26.0 P1 修复）：开工简报带相关教训（lessonForTask），
            // 模型开工前先看到「上次同类任务栽在哪」。entity=教训 的行按 query 关键词匹配。
            const lessons = typeof args.query === 'string' && args.query.trim() !== ''
                ? lessonForTask(loadFacts(), args.query, { limit: 3 })
                : [];
            // 注入副本脱敏：brief 的召回段可能带库内原文，凭据不得原样回显进模型上下文。
            return {
                text: redactSecrets(b.text), sections: b.sections, usedChars: b.usedChars, budgetChars: b.budgetChars,
                currentTurn: curTurn, sessionTurn: Number.isInteger(args.turn) ? args.turn : null,
                // 会话 id 随简报下发：模型落账 source 用 `会话:<这个 id>`（与宿主自动
                // 索引同源，证据闸才能对上原文）。别自己编「会话:日期」——面板没法归因。
                sessionId: sessionIdOf(exec) ?? undefined,
                conflicts: conflicts.length,
                ...(lessons.length > 0 ? {
                    lessons,
                    lessonNote: `${lessons.length} 条相关教训（开工前先看——上次同类任务的坑，与当前任务同源才注入）`,
                } : {}),
                ...(pendingHos.length > 0 ? {
                    handoffs: pendingHos.slice(0, 3).map((h) => handoffDigest(h)),
                    handoffNote: `${pendingHos.length} 条未领取的工作流交接置顶（视图非事实；接手先 taichu_remember action=handoff_claim by=你 领取——claim-once，第二棒不能再抢）`,
                } : {}),
                ...(canvas ? { canvas, canvasLines: canvas.lines, canvasNote: '任务画布=视图非事实；节点即账本行号，核对原文走 taichu_recall' } : {}),
            };
        },
    });

    // ── ④ taichu_index ──────────────────────────────────────────────────────
    const indexTool = defineTool({
        name: 'taichu_index',
        description: '太初索引：把来源文本块存进召回索引（会话片段/文档/决定原文）。remember 的证据闸靠这里的原文核验引文——先 index 再 remember。anchor 是来源的轮号/序号；内容变了重发同 key 即增量更新。',
        parameters: {
            docs: { type: 'string', required: true, description: 'JSON 数组字符串 [{"source":"会话id或文档名","anchor":3,"seq":0,"label":"可选标签","text":"原文","scope":{"project":"alpha","user":"zues"}}]。scope 可选（五维正交检索打标：user/agent/app/project/session，给了的维度会作为 project:alpha 式标签进 label，taichu_recall 可按 scope 过滤）。' },
        },
        async execute(args) {
            const { ok, db, reason } = await getIndex();
            if (!ok) return { degraded: true, reason, added: 0, updated: 0, skipped: 0 };
            let docs = parseJsonParam(args.docs, 'docs');
            // Memory Defense（v0.16.0，piiPolicy 默认 off = 直通）：原文进索引前先过 PII 门——
            // 密钥/口令/证件号进账本就洗不干净，进库前拦。redact 模式把命中换占位符，
            // 被脱敏的块照常入索引（证据闸仍逐字核脱敏后的原文）；block 模式整批拒收。
            let piiNote = null;
            if (config.piiPolicy !== 'off') {
                const kept = [];
                const redactedChunks = [];
                let blockedDocs = 0;
                for (const d of docs) {
                    const gate = applyPiiGate(String(d?.text ?? ''), config.piiPolicy, { refine: config.piiRefine });
                    if (gate.action === 'blocked') { blockedDocs += 1; continue; }
                    const dd = { ...d, text: gate.text };
                    kept.push(dd);
                    if (gate.action === 'redacted') redactedChunks.push({ source: d?.source, anchor: d?.anchor, seq: d?.seq, patterns: gate.hits.map((h) => h.pattern) });
                }
                if (blockedDocs > 0 && kept.length === 0) {
                    return { degraded: false, added: 0, updated: 0, skipped: docs.length, blocked: blockedDocs, pii: '全部来源块命中 PII 门（block 策略）——密钥/口令类内容拒收，先人工脱敏再入库' };
                }
                piiNote = { policy: config.piiPolicy, redacted: redactedChunks.length, blocked: blockedDocs };
                if (redactedChunks.length > 0) piiNote.redactedSamples = redactedChunks.slice(0, 3);
                docs = kept;
            }
            const r = upsertChunks(db, docs.map((d) => {
                // 五维 scope 打标（v0.27.0 接线）：docs 条目可带 scope 对象
                // { user?, agent?, app?, project?, session? } → scopeTag 生成
                // 「project:alpha」式标签并进 label（空格分隔多维）。此前 scope
                // 只有读侧（searchChunks 过滤）没有写侧打标——系统自建索引全部无标记，
                // scope 检索下全部不可见（有读无写的半成品）。缺省 scope 不改 label（零变化）。
                const tag = scopeTag(d?.scope);
                if (tag === '') return d;
                const label = typeof d?.label === 'string' ? d.label.trim() : '';
                return { ...d, label: [label, tag].filter(Boolean).join(' ') };
            }));
            // embedding 开启时：增量补向量（只嵌新增/变更块）；失败降级词法，不拦索引
            let embedding = null;
            if (embedFn !== null) {
                const v = await syncVectors(db, embedFn, { model: config.embeddingModel });
                accumulateUsage('embedding', v.usage); // Token 可观测：批量重嵌用量入账（锁外 flush）
                embedding = v.degraded
                    ? { degraded: true, reason: v.reason, embedded: v.embedded }
                    : { degraded: false, embedded: v.embedded, skipped: v.skipped };
            }
            return { degraded: false, ...r, ...(piiNote ? { pii: piiNote } : {}), embedding };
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
        async execute(args, exec) {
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
                turn: ledgerTurnOf(args.turn, exec),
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
        execute(args, exec) {
            const facts = loadFacts();
            const cognitionRows = loadCognition();
            const pledges = loadPledges();
            const warnings = [];
            const curTurn = ledgerTurnOf(args.turn, exec);

            // ① 超期承诺：主体匹配且已超期 → 硬告警
            if (curTurn !== null) {
                const overdue = overduePledges(pledges, curTurn);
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
            if (curTurn !== null) {
                const depWarnings = dependencyWarnings(facts, curTurn);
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
            if (curTurn !== null) {
                const flat = cognitionFlatRows(cognitionRows, { atTurn: curTurn });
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

            // ④ 账本矛盾：与本次动作相关（提到实体/主体）的矛盾 → 告警
            const conflicts = detectConflicts({
                facts, derivations: loadDerivations(), aliases: loadAliases(), atTurn: curTurn,
            });
            for (const c of conflicts) {
                const names = Array.isArray(c.entities) ? c.entities : (c.entity ? [c.entity] : []);
                const relevant = names.some((n) => n === args.subject || String(args.action).includes(n));
                if (!relevant) continue;
                warnings.push({ type: 'conflict', detail: c.detail });
            }

            return {
                ok: warnings.length === 0,
                warnings,
            };
        },
    });

    // ── ⑦ taichu_facts：结构化事实查询（只读）────────────────────────────────
    // 为什么：账本是结构化的，但此前唯一读法是 brief 的摘要（默认 40 条封顶 + 预算裁剪）。
    // 事实一多，「用户·部署环境现在是什么」就只能靠模型在摘要里翻、或传 entities 碰运气。
    // 这里补的是「按 entity/key/value 精确查 + asOf 时点」这条读路——只读，不写账。
    const factsTool = defineTool({
        name: 'taichu_facts',
        description: [
            '太初事实查询：按实体/键/值关键词查结构化事实账（只读）。',
            '与 taichu_recall 分工：recall 查原文块（谁说过什么），facts 查世界状态（某实体某键现在是什么）。',
            '给 asOf 就是「第 N 轮时是什么样」；不给 = 当前最新值。',
        ].join('\n'),
        parameters: {
            entity: { type: 'string', description: '可选：实体名（按别名表归一后匹配）。' },
            key: { type: 'string', description: '可选：键名（精确匹配）。' },
            value: { type: 'string', description: '可选：值的子串（不区分大小写）。' },
            asOf: { type: 'integer', description: '可选：时点轮号——只看第 N 轮及以前的状态（时点重放）。' },
            limit: { type: 'integer', description: '可选：最多返回几条（默认 20，上限 200）。' },
        },
        execute(args, exec) {
            const aliasRows = loadAliases();
            const canon = (e) => resolveEntity(e, aliasRows);
            const wantEntity = typeof args.entity === 'string' && args.entity.trim() !== ''
                ? canon(args.entity.trim()) : null;
            const wantKey = typeof args.key === 'string' && args.key.trim() !== '' ? args.key.trim() : null;
            const wantValue = typeof args.value === 'string' && args.value.trim() !== ''
                ? args.value.trim().toLowerCase() : null;
            const asOf = ledgerTurnOf(args.asOf, exec);
            const limit = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 200) : 20;
            const facts = loadFacts();
            const rows = (asOf === null ? queryFacts(facts) : factsAt(facts, asOf))
                .filter((f) => (wantEntity === null || canon(f.entity) === wantEntity)
                    && (wantKey === null || f.key === wantKey)
                    && (wantValue === null || String(f.value).toLowerCase().includes(wantValue)))
                .sort((a, b) => (b.turn - a.turn)
                    || String(a.entity).localeCompare(String(b.entity))
                    || String(a.key).localeCompare(String(b.key)));
            return {
                asOf,
                sessionAsOf: Number.isInteger(args.asOf) ? args.asOf : null,
                count: rows.length,
                truncated: rows.length > limit,
                rows: rows.slice(0, limit),
                hint: rows.length === 0
                    ? '没有命中：换 entity/key，或去掉 value 过滤；不确定实体写法就先 taichu_entities 看别名归一结果。'
                    : '',
            };
        },
    });

    ctx.tools.register(rememberTool);
    ctx.tools.register(recallTool);
    ctx.tools.register(briefTool);
    ctx.tools.register(indexTool);
    ctx.tools.register(deliberateTool);
    ctx.tools.register(entitiesTool);
    ctx.tools.register(factsTool);
    markBoot('tools-registered');

    // 启动种子（best-effort）：meta 里登记过的会话若错过了 session/title 事件
    // （插件后装/宿主重启），从 dsh 自身的 titleSnapshot 存储补一次标题。只读这一个
    // 字段、只在注册表缺标题时补，任何失败静默跳过——种子失败只影响展示，不影响功能。
    void (async () => {
        try {
            const meta = readMeta(paths.meta);
            const ids = meta.sessions !== null && typeof meta.sessions === 'object' ? Object.keys(meta.sessions) : [];
            const reg = loadSessionsRegistry();
            const missing = ids.filter((id) => typeof reg.sessions[id]?.title !== 'string');
            if (missing.length === 0) return;
            const base = process.env.DSH_HOME && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : `${homedir()}/.dsh`;
            for (const id of missing) {
                try {
                    const snap = JSON.parse(readFileSync(`${base}/storages/session_projcache/sessions/${id}.json`, 'utf8'));
                    const t = snap?.record?.rows?.titleSnapshot?.val?.title;
                    if (typeof t === 'string' && t.trim() !== '') saveSessionTitle(id, t);
                } catch { /* 该会话没有快照/已清理——跳过 */ }
            }
        } catch (err) {
            logger?.warn?.(`[taichu-memory] 会话标题种子失败（跳过）：${err?.message ?? err}`);
        }
    })();

    // ── ③ web 面板节点半：/api/taichu/*（全只读）────────────────────────────
    // 数组形式 inject：webServer 缺席（MCP 独立模式/旧宿主）只有那条 fiber 不交付，
    // 工具与提示词照常 mount——绝不为主面板把整个插件挂成 pending。
    if (config.panelEnabled && typeof ctx.inject === 'function') {
        const apiHandler = createApiHandler({
            root, version: pluginVersion,
            // 配置页只呈现白名单旋钮，绝不把整份 config（含 embedding apiKey 等）递给 HTTP 面。
            config: {
                minHitRatio: config.minHitRatio, embeddingEnabled: config.embeddingEnabled,
                autoOpenPanel: config.autoOpenPanel, embeddingModel: config.embeddingModel,
                autoRecall: config.autoRecall, autoRecallHits: config.autoRecallHits,
                autoRecallChars: config.autoRecallChars, autoRecallMinRatio: config.autoRecallMinRatio,
                autoPropose: config.autoPropose, autoProposeMaxPerMessage: config.autoProposeMaxPerMessage,
                autoProposeSemantic: config.autoProposeSemantic,
                autoProposeScope: config.autoProposeScope,
                autoAccept: config.autoAccept, autoAcceptMaxPerMessage: config.autoAcceptMaxPerMessage,
                retentionTurns: config.retentionTurns,
            },
            getEmbedder: () => embedFn,
            getIndex,
            // 注入足迹：把自动召回「本轮往模型里塞了什么」暴露给面板（纯内存，零写账本）。
            getRecallTrace: autoRecall ? () => autoRecall.trace() : () => [],
        });
        markBoot('web-queued（等 webServer 服务）');
        ctx.inject(['webServer'], (wctx) => {
            wctx.effect(() => wctx.webServer.register({
                kind: 'prefix',
                path: PREFIX,
                // 显式要求宿主路由准入（v0.26.5，市场披露整改）：DSH 0.2.3+ 的
                // webServer.register 默认 auth='required'，但插件不声明 engines.dsh
                // 时，旧宿主上同一条路由可能是匿名可访问的——账本数据不该裸奔。
                // 与 package.json 的 engines.dsh >=0.2.3 配套（两者缺一，目录方会披露）。
                auth: 'required',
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
            '1. **主动落账，不等用户提醒**：会话里出现**世界的状态变化**就立刻 taichu_remember 落账——具体触发面：用户偏好/约束/纠错、项目版本与发布（commit/tag/npm/PR/部署）、配置与资源归属变更、决定与否决、新承诺。先 taichu_index 存原文，再带 source+quote 写入（quote 摘自原句，改写转述会被代码拒）。**用户的每条输入已由宿主自动进索引**（source=`会话:<会话id>`，anchor=消息序号），所以引用用户原话不必自己先 index；你只需保证 quote 逐字。**会话 id 用 taichu_brief 返回值里的 sessionId，不要自己编**（编成「会话:日期」这类面板就没法归因到会话名）。这是你的事，别等用户说「记一下」。',
            '2. 被纠正时同时落 cognition（doesNotKnow→knows 由账本自动顶掉；每条必须带 source，写清你从哪知道的）；「还没搞清的事」也落 doesNotKnow。',
            '3. 答复「以前说过什么/之前定了什么」之前先 taichu_recall 检索，引用带出处（source#anchor:seq）；回溯「当时」用 upto 时点闸门，不要拿最新值糊。',
            '4. 接手任务/开工前先 taichu_brief 拿简报；超期承诺置顶，先清欠账。立了承诺就 pledge_setup 登记 dueTurn，兑现/违约用 pledge_settle 留痕。',
            '5. turn 一律传**当前会话的第几轮**（每会话从 1 重新数即可，宿主的跨会话重置不用你操心）——账本会把它翻译成全局单调的账本轮号：返回值里 turn 是账本轮号、sessionTurn 是你传的值（仅供核对，不必拿账本轮号回填参数）。会话内回填更早轮次会被标 backfilled（strictTurns 开启时直接拒收）；同一锚内改值会被拒绝——世界真的变了就落到实际变化的轮号并备注。',
            '6. 执行不可逆动作前过 taichu_deliberate；warnings 非空时把警告呈给用户。',
            '7. 从已落账事实推出新结论（加总/换算/对照）用 derive 落推论，不要把推论当事实写入 facts——推论带置信度、前提失效会被代码顶出来。做成了一件事（成功的流程或失败的教训）用 skill 记下来：下次同类任务先 recall 一遍。',
            '8. **会话收尾对账**：结束前回看本轮 taichu_index 过的原文，凡出现「状态变化/承诺/认知转变」却还没落账的，补一条 taichu_remember 再收尾——漏记比多记更糟。',
            '9. **撤销是用户的权利**：只有用户明确要求删除/纠正某条记忆时才调 forget（带 confirmedByUser=true 与 reason）；你自己不能凭判断删账。',
            '10. 同一实体出现不同写法（user/用户、TKE 集群/生产集群）时先用 remember action=alias 登记别名再查账——别名是实体时间线的锚；要改旧映射必须显式 replace=true，别悄悄改历史。想看「谁和谁有关」用 taichu_entities（给 turn 就是当时的网络）。',
            '11. **召回之后给反馈**：真正用了哪条来源、哪条是错的，用 remember action=feedback 打 used/ignored/wrong——判错的来源下次排序自动退后。反馈只影响排序，不删记忆。',
            '12. **自动召回已开启**：宿主会把与本轮输入相关的记忆自动注入上下文（段落抬头【太初自动召回】），你不必为了「有没有相关记忆」先查一遍；但那只是线索，引用事实前仍按第 3 条核实出处与时点。',
            '13. **抽取候选代替手写全文**：收尾对账时，把抽到的 facts/别名用 remember action=propose 写入候选池（每条带 source+quote 过证据闸）；候选不进召回，等用户用 `node scripts/candidates.mjs accept` 逐条确认后才落账——你只负责抽得准，不替用户拍板。',
            '14. **自动抽取已接进会话**：用户消息里带「记住/以后/约定/别再」这类指令句会被宿主自动抽成候选写进待确认池（只进 pending，不落账、不进召回）；你不需要重复 propose，用 remember action=candidates 看池子，提醒用户 `node scripts/candidates.mjs accept` 确认即可。',
            '15. **查具体事实用 taichu_facts**（entity/key/value + asOf），不要拿 brief 摘要猜：摘要有条数上限，事实账没有。要「谁说过什么」才用 taichu_recall。',
            '16. **跨多条事实的规律要巩固，不要只攒事实**：某个键反复变、某个实体属性越积越多时，用 remember action=consolidate 归纳成 summary/pattern/preference——必带 covers（前提 rowId）与 evidence（逐字引文），禁未来前提；抽象不是事实（brief 单独一段），前提失效会单独告警。当值反复变时，先看 action=abstractions 的确定性候选。',
            '17. **注意力会随「多久没变」衰减**：brief 里靠后的事实不是不存在，是权重低（休眠只计数，不删账）；做判断前拿 taichu_facts 查准确值，别把「排得靠后」当成「不重要」或「已过期」。',
            '19. **自动入账模式（autoAccept）**：用户开启后，指令句抽出的候选会**不经确认直接入账**（行上 origin=auto，备注「未经用户确认」）。你的职责不变：主动落账仍然优先；看到 origin=auto 的行要按普通事实引用（它们同样过了证据闸），但涉及冲突时以用户确认过的值为准。',
            '18. **一次工作的结束点就是落账点**：每完成一件有状态变化的事（提交/合并/发布/部署/改配置/定方案），当轮就落账；不要攒到「会话收尾」——收尾往往不会发生。落账前先 taichu_index 一段含可引用原句的摘要，再 facts 引用它。',
            '裁决权：你自主写入（带证据过闸即入账）；用户可要求你用 forget 撤销/擦除任何一条（留审计），但**事前不需要用户批**。',
        ].join('\n'),
    });

    logger?.info?.(`[taichu-memory] 已挂载：账本 ${root}，7 工具，asserted=${config.allowAsserted ? '开放' : '禁用'}，检索=${config.embeddingEnabled ? `hybrid(${config.embeddingModel})` : 'lexical'}，自动召回=${config.autoRecall ? `开(${config.autoRecallHits}条/${config.autoRecallChars}字)` : '关'}`);
}
