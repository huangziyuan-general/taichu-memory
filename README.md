# 太初 Taichu — taichu-memory

append-only 的**时点世界模型账本**：谁在第 N 轮以为世界是什么样、欠着什么账、状态如何演化。

> 别人存的是说过的话，太初存的是世界的状态。

零模型可判定、写入须证据、时点可重放。纯函数、零依赖、零 io——持久化由调用方决定（JSON / SQLite / 任意存储）。

## 三本账

| 账本 | 回答的问题 | 关键机制 |
|---|---|---|
| `facts` | 世界是什么样 | 同锚改值拒绝（终态账）；**每条写入必须带证据**：`quote` 类逐字回来源文本校验，`asserted` 类人工显形 |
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
- **纯函数不取钟**：所有函数收 `{ turn, now }`，时序由调用方注入——可重放的前提是时间也是输入。

## 出处

内核纪律移植自 [dsh-novel-forge](https://github.com/)（一万章数据验证过的账本家族），泛化为通用 agent 记忆：语义锚点 `chapter → turn`，facts 证据闸从「提供才校验」收紧为「强制写入」。

## License

MIT
