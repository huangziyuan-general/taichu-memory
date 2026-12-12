<p align="center"><img src="docs/logo-banner.png" alt="太初 Taichu — append-only world-model ledger" width="560"></p>

<h1 align="center">太初 Taichu — taichu-memory</h1>

<p align="center"><b>别人存的是说过的话，太初存的是世界的状态。</b></p>

<p align="center">零模型可判定 · 写入须证据 · 时点可重放</p>

<p align="center">
  <a href="https://www.npmjs.com/package/taichu-memory"><img src="https://img.shields.io/npm/v/taichu-memory?color=C3272B" alt="npm version"></a>
  <a href="https://github.com/huangziyuan-general/taichu-memory/actions"><img src="https://img.shields.io/badge/tests-47%2F47_passing-brightgreen" alt="tests"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/npm/l/taichu-memory" alt="license"></a>
  <img src="https://img.shields.io/node/v/taichu-memory" alt="node version">
</p>

<p align="center">
  <a href="#太初-taichu--taichu-memory">简体中文</a> · <a href="#english-taichu--taichu-memory">English</a> · <a href="#用法">用法</a> · <a href="#dsh-插件壳即装即用">DSH 插件</a> · <a href="#评测随包发布">评测</a>
</p>

<p align="center">如果它帮你挡住过一次「模型张嘴就编」，点个 ⭐ 让更多 agent 作者看见：<a href="https://github.com/huangziyuan-general/taichu-memory">github.com/huangziyuan-general/taichu-memory</a></p>

---

append-only 的**时点世界模型账本**：谁在第 N 轮以为世界是什么样、欠着什么账、状态如何演化。纯函数、零依赖、零 io——持久化由调用方决定（JSON / SQLite / 任意存储）。

## 三本账

| 账本 | 回答的问题 | 关键机制 |
|---|---|---|
| `facts` | 世界是什么样 | 同锚改值拒绝（终态账）；**每条写入必须带证据**：`quote` 类逐字回来源文本校验，`asserted` 类人工显形；可选 `dependsOn` 声明事实间依赖，断链/前提变了由代码算出硬告警（不自动改值——见下方「与 TME 的边界」） |
| `cognition` | 谁以为世界是什么样 | knows 自动顶掉 doesNotKnow（认知转变是合法事件）；认知倒退不拦但显形 |
| `pledges` | 欠着什么账 | open → fulfilled/broken 单向状态机；到期未结算 = 代码可判定的硬告警 |

三本账共享三条纪律（`lib/ledger-core.js`，单一实现）：

1. **行守卫**——畸形行不参与当前值竞逐；
2. **时间线排序**——按 `(turn, 原始下标)` 升序，数组序不是时间序（允许补录早期锚点）；
3. **时点快照**——按 groupKey 取时间线上最后一条，「第 N 轮时是什么样」可重放、可对账。

## 三层配套

| 模块 | 职责 |
|---|---|
| `store` | JSON 持久化：原子写（tmp+rename）、损坏 fail-closed、行守卫读侧执行 |
| `recall` | 召回检索：`node:sqlite` FTS5 + CJK bigram + bm25（实测 2 万块均 11ms）；`upTo` 时点闸门——「截至第 N 轮能查到什么」；`label` 标签增强治词法盲区 |
| `briefing` | 上下文简报：三本账视图 + 召回结果按预算拼包；超期承诺置顶；负向条款（不知道）整行呈现绝不字符截断 |
| `eval` | 评测内核：出题-断言-零模型判分纯函数（`gradeCase` / `validateSuite` / `scoreSuite`），随包发布 |
| `dsh-entry` | DSH 宿主插件壳：4 个 `taichu_*` 工具 + 常驻记忆纪律提示（可选装，库用户零感知） |

索引是派生物——真相永远是账本 + 调用方的文档块，索引删了重跑即得，永不参与一致性判定。

## 用法

```js
import { applyFactUpdates, verifyEvidence, factsAt } from 'taichu-memory/facts';
import { applyCognitionUpdates, cognitionFlatRows } from 'taichu-memory/cognition';
import { makePledge, overduePledges } from 'taichu-memory/pledges';

const NOW = new Date().toISOString();

// 认知转变：agent 被纠正后 knows 自动顶掉 doesNotKnow
let cog = applyCognitionUpdates([], [{ subject: 'agent', verb: 'doesNotKnow', info: '用户的部署环境' }], { turn: 3, now: NOW }).rows;
cog = applyCognitionUpdates(cog, [{ subject: 'agent', verb: 'knows', info: '用户的部署环境' }], { turn: 9, now: NOW }).rows;
cognitionFlatRows(cog);            // → [{ verb: 'knows', turn: 9 }]
cognitionFlatRows(cog, { atTurn: 5 }); // → [{ verb: 'doesNotKnow', turn: 3 }] 时点重放

// 证据写入闸：引文在来源文本里逐字找不到就拒收
const source = 'user: 我们生产环境是 TKE 集群。';
let facts = applyFactUpdates([], [{ entity: '用户', key: '部署环境', value: 'TKE', evidence: { source: 'session-42#msg-7', quote: '生产环境是 TKE' } }], { turn: 9, now: NOW }).facts;
verifyEvidence(facts[0].evidence, source); // → null（通过）
factsAt(facts, 5);                         // → []（第 5 轮这条事实还不存在）

// 承诺 deadline：到期未结算 = 硬告警
let pledges = makePledge([], { subject: 'agent', action: '给出迁移方案', createdTurn: 5, dueTurn: 10 });
overduePledges(pledges, 12); // → [P1] 已超期
```

## 检索（可选层）

```js
import { openIndex, upsertChunks, searchChunks, renderHits } from 'taichu-memory/recall';

const { ok, db } = await openIndex('./ledgers/index.db'); // ':memory:' 可用；ok=false 时降级
upsertChunks(db, [{ source: 'session-42', anchor: 9, seq: 0, text: '用户：生产环境是 TKE', label: '部署环境' }]);
const hits = searchChunks(db, '部署环境是什么', { upTo: 12 }); // upTo = 时点闸门
renderHits(hits); // 「session-42#9:0（命中 0.62·部署环境）：摘录」
```

索引是派生物——真相永远是账本 + 调用方的文档块，索引删了重跑即得，永不参与一致性判定。

### 向量召回（opt-in，v0.4.0）

词法检索救不了「查询词与答案词零共现」的盲区（评测题 q10 就是刻意的靶子）。想要语义召回，显式开启 embedding——不配置就永远是纯词法，文本绝不静默出网：

```js
import { openIndex, upsertChunks, syncVectors, hybridSearch } from 'taichu-memory/recall';
import { makeEmbedder } from 'taichu-memory/embedding';

const embed = makeEmbedder({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-...', model: 'text-embedding-3-small' });
const { ok, db } = await openIndex('./ledgers/index.db');
upsertChunks(db, docs);
await syncVectors(db, embed); // 只嵌新增/变更块（hash 对账），失败降级词法
const hits = hybridSearch(db, query, queryVec, { minSim: 0.3 }); // 词法榜 + 向量榜 RRF 融合
```

- 接口口径：OpenAI 兼容 `POST {baseUrl}/embeddings`，Bearer 鉴权（本地端点 apiKey 可空）；零 SDK 依赖，Node 22 内置 fetch。
- 融合用 RRF（k=60）：bm25 与余弦量纲不可通约，不玩加权；`minSim`（默认 0.3）挡向量噪声，与 `minHitRatio` 同一调法。
- 向量同样是派生物：vectors 表存生成时的 chunk hash，内容变过自动重嵌；换 embedding 模型（维度变了）整表失效重嵌。embedding 端点挂了 → 词法兜底 + degraded 如实上报，绝不半开半坏。
- 评测脚本同款开关：`npm run recall-eval -- --embedding-base-url U --embedding-model M`——q10 应从 ✗ 翻 ✓，翻不动就是融合层的问题。

`turn` 是单调递增的时间锚——消息序号、会话轮次、任意调用方定义的 tick。「第 N 轮时世界是什么样」由 `factsAt` / `cognitionFlatRows(atTurn)` 推演，不依赖墙钟。

## DSH 插件壳（即装即用）

装进 DSH 宿主后自动挂 4 个工具 + 一段常驻记忆纪律提示：

| 工具 | 职责 |
|---|---|
| `taichu_index` | 来源文本块进召回索引（证据闸的原文库） |
| `taichu_remember` | facts / cognition / pledge_setup / pledge_settle——**每条事实必须带 source+quote**，quote 逐字回索引原文校验，改写转述拒收；`asserted` 类默认禁用（那是人的裁决权，模型不许绕闸） |
| `taichu_recall` | 检索 + `upto` 时点闸门，引用带出处 `source#anchor:seq` |
| `taichu_brief` | 上下文简报：世界状态 + 认知 + 欠账（超期置顶）+ 可选相关召回 |

账本落 `config.root`（缺省 `~/.taichu`，跨会话全局）。记忆回放凭证据不凭印象：模型说「我记得用户说过 X」，你可以在 `facts.json` 里看到 X 是第几轮、从哪句话来的。

embedding opt-in 同样在插件配置里：`embeddingEnabled: true` + `embeddingBaseUrl` / `embeddingApiKey` / `embeddingModel` 三件套——`enabled` 开了但 baseUrl/model 缺失，挂载直接 fail-fast，不给你半配的静默状态。开起来之后 `taichu_index` 自动补向量、`taichu_recall` / `taichu_brief` 自动走混合检索，端点挂了降级词法并在返回里带 `degraded` 标记。

兼容性：宿主服务依赖 `tools` + `systemPrompt`（不声明 `fs`/`llm`——账本走 node:fs 落全局目录，太初零模型）。壳路径有 mock ctx 全链路测试护住；真机宿主实测记录随版本更新。

## 评测随包发布

检索质量不靠手感，靠数字。`npm run recall-eval` 一条命令：

```
太初召回评测  语料 8 块  题集 11 题  limit=8 minHitRatio=0.25
总分：10/11（90.9%）  引文命中：20/22（90.9%）
```

判分口径（Ornn8 同源，零模型）：出题（问题 + 期望引文）→ 检索 → 归一化引文包含检查 → 出分。三条红线：

1. **判分用块全文，不用 snippet**（截断摘录会把「引文在块后半段」的题误判成失败）；
2. **题集自检先于判分**——引文归一化后不在语料全文里的假题直接拒收跑分；
3. **归一化两侧同口径**——去空白与标点，题集与召回正文过同一个函数。

自带语料/题集在 `test/fixtures/eval/`（自包含合成项目场景，11 题，六桶分册：entity / event / timeline / relation / pledge / cognition，含 `upto` 时点闸门题）。当前基线 **10/11（90.9%）**：唯一失分题 q10 是刻意设计的词法盲区（查询词与答案词、连标签都不共现）——它是 embedding 层的回归靶，不是 bug。改检索参数前后各跑一遍，分数说话。

## 设计红线

- **治理不超过数据量**：每条 facts 写入必须带 `evidence.source`；`quote` 类必须逐字命中来源文本——「模型编一条、后面全跟着错」的口子不存在。
- **代码强制 > 提示词自觉**：冲突拒绝、状态机单向、超期告警全部是代码判定，不依赖模型自觉。
- **与 TME-Agent 的边界（事实依赖 ≠ 任务图）**：太初的 `facts.dependsOn` 借了 TME 的依赖传播思想，但**只告警不改值**——世界知识是语义事件，「某条事实的前提变了」该由人裁决怎么修（改值 / 废弃 / 补证据），代码只把「哪条依赖断了」算出来摆到台面上（`dependencyWarnings` / `dependencyDigest`，已接入 briefing 硬告警段）。TME 的任务 DAG 替换传播不搬：那是多步任务规划的领域，不是时点世界模型的领域，搬进来只会让账本背上任务图的复杂度。
- **纯函数不取钟**：所有函数收 `{ turn, now }`，时序由调用方注入——可重放的前提是时间也是输入。

## 出处

内核纪律移植自 [dsh-novel-forge](https://github.com/)（一万章数据验证过的账本家族），泛化为通用 agent 记忆：语义锚点 `chapter → turn`，facts 证据闸从「提供才校验」收紧为「强制写入」。

## License

[Apache-2.0](./LICENSE)

---

# English Taichu — taichu-memory

**[简体中文](#太初-taichu--taichu-memory)** | English

> Others store what was said. Taichu stores the state of the world.

An append-only **point-in-time world-model ledger**: who believed the world looked like what at turn N, what debts are owed, and how state has evolved.

Zero-model judgeable, evidence-gated writes, point-in-time replayable. Pure functions, zero dependencies, zero io — persistence is the caller's call (JSON / SQLite / any store).

## The Three Ledgers

| Ledger | Question it answers | Key mechanics |
|---|---|---|
| `facts` | What the world looks like | Same-anchor value change rejected (terminal-state book); **every write must carry evidence**: `quote` kind is verified verbatim against the source text, `asserted` kind requires explicit human action; optional `dependsOn` declares fact-to-fact dependencies — broken chains or changed premises produce hard, code-computed warnings (values are never auto-edited — see "Boundary with TME" below) |
| `cognition` | Who believes the world looks like what | knows automatically supersedes doesNotKnow (belief change is a legal event); belief regression isn't blocked but is made visible |
| `pledges` | What debts are owed | open → fulfilled/broken one-way state machine; due-but-unsettled = hard, code-judgeable alarm |

The three ledgers share three disciplines (`lib/ledger-core.js`, single implementation):

1. **Row guard** — malformed rows never compete for current value;
2. **Timeline ordering** — ascending by `(turn, original index)`; array order is not time order (late-recording of earlier anchors is allowed);
3. **Point-in-time snapshot** — per groupKey, take the last row on the timeline; "what it looked like at turn N" is replayable and auditable.

## The Three Companion Layers

| Module | Responsibility |
|---|---|
| `store` | JSON persistence: atomic write (tmp+rename), fail-closed on corruption, row-guard enforced on read |
| `recall` | Retrieval: `node:sqlite` FTS5 + CJK bigram + bm25 (measured ~11ms average on 20k chunks); `upTo` time-gate — "what could be found as of turn N"; `label` enrichment against lexical blind spots |
| `briefing` | Context briefing: three-ledger view + recall results packed within budget; overdue pledges pinned to top; negative clauses (doesn't-know) always rendered as whole lines, never character-truncated |
| `eval` | Eval kernel: pure functions for case-authoring / assertion / zero-model grading (`gradeCase` / `validateSuite` / `scoreSuite`), shipped with the package |
| `dsh-entry` | DSH host plugin shell: 4 `taichu_*` tools + a resident memory-discipline prompt (optional; library users never see it) |

The index is a derived artifact — the source of truth is always the ledger + the caller's document chunks. Delete the index and rerun to rebuild it; it never participates in consistency decisions.

## Usage

```js
import { applyFactUpdates, verifyEvidence, factsAt } from 'taichu-memory/facts';
import { applyCognitionUpdates, cognitionFlatRows } from 'taichu-memory/cognition';
import { makePledge, overduePledges } from 'taichu-memory/pledges';

const NOW = new Date().toISOString();

// Belief change: after correction, knows automatically supersedes doesNotKnow
let cog = applyCognitionUpdates([], [{ subject: 'agent', verb: 'doesNotKnow', info: 'user deployment environment' }], { turn: 3, now: NOW }).rows;
cog = applyCognitionUpdates(cog, [{ subject: 'agent', verb: 'knows', info: 'user deployment environment' }], { turn: 9, now: NOW }).rows;
cognitionFlatRows(cog);            // → [{ verb: 'knows', turn: 9 }]
cognitionFlatRows(cog, { atTurn: 5 }); // → [{ verb: 'doesNotKnow', turn: 3 }] point-in-time replay

// Evidence write gate: a quote not found verbatim in the source text is rejected
const source = 'user: our production runs on a TKE cluster.';
let facts = applyFactUpdates([], [{ entity: 'user', key: 'deployment', value: 'TKE', evidence: { source: 'session-42#msg-7', quote: 'production runs on a TKE cluster' } }], { turn: 9, now: NOW }).facts;
verifyEvidence(facts[0].evidence, source); // → null (passed)
factsAt(facts, 5);                         // → [] (this fact doesn't exist yet at turn 5)

// Pledge deadline: due-but-unsettled = hard alarm
let pledges = makePledge([], { subject: 'agent', action: 'deliver the migration plan', createdTurn: 5, dueTurn: 10 });
overduePledges(pledges, 12); // → [P1] overdue
```

## Retrieval (optional layer)

```js
import { openIndex, upsertChunks, searchChunks, renderHits } from 'taichu-memory/recall';

const { ok, db } = await openIndex('./ledgers/index.db'); // ':memory:' works; ok=false means degrade
upsertChunks(db, [{ source: 'session-42', anchor: 9, seq: 0, text: 'user: production is TKE', label: 'deployment' }]);
const hits = searchChunks(db, 'what is the deployment environment', { upTo: 12 }); // upTo = time gate
renderHits(hits); // "session-42#9:0 (hit 0.62·deployment): snippet"
```

The index is a derived artifact — the truth is always the ledger + the caller's document chunks; delete it and rerun to rebuild; it never participates in consistency decisions.

### Vector recall (opt-in, v0.4.0)

Lexical retrieval cannot save queries where the question words and answer words share zero co-occurrence (eval case q10 is a deliberate target of exactly this kind). For semantic recall, enable embedding explicitly — without configuration you stay pure lexical, and text never silently leaves the machine:

```js
import { openIndex, upsertChunks, syncVectors, hybridSearch } from 'taichu-memory/recall';
import { makeEmbedder } from 'taichu-memory/embedding';

const embed = makeEmbedder({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-...', model: 'text-embedding-3-small' });
const { ok, db } = await openIndex('./ledgers/index.db');
upsertChunks(db, docs);
await syncVectors(db, embed); // embeds only new/changed chunks (hash reconciliation); falls back to lexical on failure
const hits = hybridSearch(db, query, queryVec, { minSim: 0.3 }); // lexical list + vector list fused by RRF
```

- Interface contract: OpenAI-compatible `POST {baseUrl}/embeddings`, Bearer auth (apiKey optional for local endpoints); zero SDK dependencies, Node 22 built-in fetch.
- Fusion is RRF (k=60): bm25 scores and cosine similarity are incommensurable — no weighted blending; `minSim` (default 0.3) blocks vector noise, tuned the same way as `minHitRatio`.
- Vectors are derived artifacts too: the vectors table stores the chunk hash at embed time; changed content is re-embedded automatically; switching embedding models (dimension change) invalidates and re-embeds the whole table. If the embedding endpoint dies → lexical fallback + honest degraded reporting, never half-open-half-broken.
- Same switch in the eval script: `npm run recall-eval -- --embedding-base-url U --embedding-model M` — q10 should flip ✗ → ✓; if it doesn't, the fusion layer is the problem.

`turn` is a monotonically increasing time anchor — message index, conversation round, any caller-defined tick. "What the world looked like at turn N" is derived via `factsAt` / `cognitionFlatRows(atTurn)`, never the wall clock.

## DSH plugin shell (install and go)

Inside a DSH host it mounts 4 tools + a resident memory-discipline prompt automatically:

| Tool | Responsibility |
|---|---|
| `taichu_index` | Put source text chunks into the recall index (the source corpus for the evidence gate) |
| `taichu_remember` | facts / cognition / pledge_setup / pledge_settle — **every fact must carry source+quote**; the quote is verified verbatim against indexed source text, paraphrases are rejected; `asserted` writes are disabled by default (that's a human's adjudication right; the model may not bypass the gate) |
| `taichu_recall` | Retrieval + `upto` time gate; citations carry provenance `source#anchor:seq` |
| `taichu_brief` | Context briefing: world state + beliefs + debts (overdue pinned) + optional relevant recall |

Ledgers live in `config.root` (default `~/.taichu`, global across sessions). Memory replay is by evidence, not impression: when the model says "I remember the user said X", you can see in `facts.json` which turn X came from and which sentence it came from.

Embedding opt-in lives in the plugin config too: `embeddingEnabled: true` plus the `embeddingBaseUrl` / `embeddingApiKey` / `embeddingModel` trio — if `enabled` is on but baseUrl/model are missing, mount fails fast; no half-configured silent state. Once on, `taichu_index` auto-syncs vectors, `taichu_recall` / `taichu_brief` automatically go hybrid, and a dead endpoint degrades to lexical with a `degraded` flag in the response.

Compatibility: the shell depends on host services `tools` + `systemPrompt` (it does not declare `fs`/`llm` — ledgers go through node:fs into a global directory; Taichu is zero-model). The shell path is guarded by mock-ctx full-chain tests; real-host verification records ship with version notes.

## Eval ships with the package

Retrieval quality by numbers, not vibes. One command: `npm run recall-eval`:

```
Taichu recall eval  corpus 8 chunks  suite 11 cases  limit=8 minHitRatio=0.25
Total: 10/11 (90.9%)  quote hits: 20/22 (90.9%)
```

Grading contract (Ornn8-derived, zero-model): author cases (question + expected quotes) → retrieve → normalized quote-containment check → score. Three red lines:

1. **Grade against chunk full text, never snippets** (truncated excerpts misjudge quotes falling in the second half of a chunk);
2. **Suite self-check precedes grading** — fake quotes (not found in the corpus after normalization) are rejected before scoring;
3. **Same normalization on both sides** — strip whitespace and punctuation; suite quotes and recalled text pass through the same function.

The bundled corpus/suite live in `test/fixtures/eval/` (a self-contained synthetic project scenario, 11 cases across six buckets: entity / event / timeline / relation / pledge / cognition, including `upto` time-gate cases). Current baseline **10/11 (90.9%)**: the single failing case q10 is a deliberately designed lexical blind spot (zero co-occurrence between query words, answer words, and even the label) — it's the regression target for the embedding layer, not a bug. Run before and after any retrieval-param change; let the score talk.

## Design red lines

- **Governance never exceeds data volume**: every facts write must carry `evidence.source`; `quote` kind must hit the source text verbatim — the hole where "the model invents one fact and everything downstream inherits the error" does not exist.
- **Code enforcement > prompt self-discipline**: conflict rejection, one-way state machines, overdue alarms — all code-judged, never dependent on model virtue.
- **Boundary with TME-Agent (fact dependencies ≠ task graphs)**: Taichu's `facts.dependsOn` borrows TME's dependency-propagation idea but **warns only, never edits** — world knowledge is a semantic event; when a fact's premise changes, a human decides how to fix it (change value / deprecate / add evidence). The code only computes "which dependency broke" and puts it on the table (`dependencyWarnings` / `dependencyDigest`, wired into briefing's hard-alarm section). TME's task-DAG substitution propagation stays out: that's multi-step task planning territory, not point-in-time world-model territory; importing it would saddle the ledger with task-graph complexity.
- **Pure functions never read the clock**: every function takes `{ turn, now }`; timing is injected by the caller — replayability requires that time itself is an input.

## Provenance

The kernel disciplines were ported from [dsh-novel-forge](https://github.com/) (a ledger family validated on ten-thousand-chapter data), generalized into memory for arbitrary agents: semantic anchor `chapter → turn`; the facts evidence gate tightened from "validate when provided" to "mandatory on write".

## License

[Apache-2.0](./LICENSE)
