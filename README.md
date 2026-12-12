<p align="center"><img src="docs/logo-banner.png" alt="太初 Taichu — append-only world-model ledger" width="560"></p>

<h1 align="center">太初 Taichu — taichu-memory</h1>

<p align="center"><b>别人存的是说过的话，太初存的是世界的状态。</b></p>

<p align="center">零模型可判定 · 写入须证据 · 时点可重放</p>

<p align="center">
  <a href="https://www.npmjs.com/package/taichu-memory"><img src="https://img.shields.io/npm/v/taichu-memory?color=C3272B" alt="npm version"></a>
  <a href="https://github.com/huangziyuan-general/taichu-memory/actions"><img src="https://img.shields.io/badge/tests-98%2F98_passing-brightgreen" alt="tests"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/npm/l/taichu-memory" alt="license"></a>
  <img src="https://img.shields.io/node/v/taichu-memory" alt="node version">
</p>

<p align="center">
  简体中文 · <a href="./README.en.md">English</a> ·
  <a href="#三本账">三本账</a> ·
  <a href="#配套模块">配套模块</a> ·
  <a href="#用法">用法</a> ·
  <a href="#dsh-插件壳">DSH 插件壳</a> ·
  <a href="#评测">评测</a> ·
  <a href="#设计红线">设计红线</a>
</p>

<p align="center">如果它帮你挡住过一次「模型张嘴就编」，点个 ⭐ 让更多 agent 作者看见：<a href="https://github.com/huangziyuan-general/taichu-memory">github.com/huangziyuan-general/taichu-memory</a></p>

---

append-only 的**时点世界模型账本**：谁在第 N 轮以为世界是什么样、欠着什么账、状态如何演化。纯函数、零依赖、零 io——持久化由调用方决定（JSON / SQLite / 任意存储）。

## 三本账

| 账本 | 回答的问题 | 关键机制 |
|---|---|---|
| `facts` | 世界是什么样 | 同锚改值拒绝（终态账）；**每条写入必须带证据**：`quote` 类逐字回来源文本校验，`asserted` 类人工显形；可选 `dependsOn` 声明事实间依赖，断链/前提变了由代码算出硬告警；`applyFactTransition` 记录状态迁移（旧值→新值），时点快照参与竞逐 |
| `cognition` | 谁以为世界是什么样 | knows 自动顶掉 doesNotKnow（认知转变是合法事件）；认知倒退不拦但显形 |
| `pledges` | 欠着什么账 | open → fulfilled/broken 单向状态机；到期未结算 = 代码可判定的硬告警；`makeSubPledge` 挂子任务 DAG，父承诺聚合状态（at_risk）由子任务计算 |

三本账共享三条纪律（`lib/ledger-core.js`，单一实现）：

1. **行守卫**——畸形行不参与当前值竞逐；
2. **时间线排序**——按 `(turn, 原始下标)` 升序，数组序不是时间序（允许补录早期锚点）；
3. **时点快照**——按 groupKey 取时间线上最后一条，「第 N 轮时是什么样」可重放、可对账。

## 配套模块

| 模块 | 职责 |
|---|---|
| `store` | JSON 持久化：原子写（tmp+rename）、损坏 fail-closed、行守卫读侧执行 |
| `recall` | 召回检索：`node:sqlite` FTS5 + CJK bigram + bm25（实测 2 万块均 11ms）；`upTo` 时点闸门；`label` 标签增强；可选 embedding 向量召回（RRF 混合） |
| `briefing` | 上下文简报：三本账视图 + 召回结果 + 推理链残差按预算拼包；超期承诺置顶；负向条款整行呈现绝不字符截断 |
| `eval` | 评测内核：出题-断言-零模型判分纯函数（`gradeCase` / `validateSuite` / `scoreSuite` / `verifyInferenceChain`）；跨 session 评测 |
| `evidence-sign` | Ed25519 证据签名（opt-in）：`signer` 自动签 evidence，`verifier` 验签失败拒收；默认关闭 |
| `dsh-entry` | DSH 宿主插件壳：5 个 `taichu_*` 工具 + 常驻记忆纪律提示（可选装，库用户零感知） |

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

### 状态迁移（v0.5.0）

```js
import { applyFactTransition, renderTransition } from 'taichu-memory/facts';

// 显式记录「TKE → ACK（第 9 轮变更）」——时点快照参与竞逐，briefing 渲染独立分支
let facts = applyFactUpdates([], [...], { turn: 1, now: NOW }).facts;
const { facts: next, conflict } = applyFactTransition(facts, {
    entity: '用户', key: '部署环境',
    from: 'TKE', to: 'ACK',
    evidence: { source: 's2#t2', quote: '改成了 ACK' },
}, { turn: 9, now: NOW });
// conflict !== null → 你声明的旧值与账本最新值不匹配（迁移基准过期）
renderTransition(next[next.length - 1]); // → '用户·部署环境: TKE → ACK（第9轮变更）'
```

### 证据签名（opt-in，v0.5.0）

```js
import { applyFactUpdates, verifyEvidence } from 'taichu-memory/facts';
import { createSigner, createVerifier, generateEvidenceKeys } from 'taichu-memory/evidence-sign';

const { privatePem, publicPem } = generateEvidenceKeys();
const signer = createSigner(privatePem);
const verifier = createVerifier(publicPem);

// 写入时自动签名
let facts = applyFactUpdates([], [/* ... */], { turn: 9, now: NOW, signer }).facts;
// evidence.sig 已自动写入（hex）

// 读侧验签：原文被篡改 → 拒收（比 quote 缺失更硬）
verifyEvidence(facts[0].evidence, tamperedSource, verifier); // → '证据签名校验失败……'
```

不传 `signer` / `verifier` 时行为与 v0.4.x 完全一致。

### 推理链验证（v0.6.0）

```js
import { verifyInferenceChain } from 'taichu-memory/eval';

const { complete, gaps } = verifyInferenceChain({
    steps: [
        { conclusion: '吞吐上限提升', premise: '系统.分区数' },
        { conclusion: '不需要扩容', premise: '吞吐上限提升' },
        { conclusion: '成本可控', premise: '用户.数据源' },
    ],
    facts,       // 事实账本
    atTurn: 12,  // 时点上限（可选）
});
// complete=true → 每步前提可追溯
// gaps=[{stepIndex:1, premise:'系统.延迟', missingFrom:'facts'}] → 中间步骤无据
```

### 承诺任务图（v0.6.0）

```js
import { makePledge, makeSubPledge, parentPledgeStatus, overdueSubPledges } from 'taichu-memory/pledges';

let pledges = makePledge([], { subject: 'agent', action: '4/8 全量切换', createdTurn: 1, dueTurn: 20 });
pledges = makeSubPledge(pledges, 'P1', { subject: '老周', action: '迁移脚本', createdTurn: 1, dueTurn: 10 });
pledges = makeSubPledge(pledges, 'P1', { subject: '老周', action: '回滚预案', createdTurn: 1, dueTurn: 12 });

// 父承诺聚合状态（代码计算，不靠模型自觉）
const { status, subs } = parentPledgeStatus(pledges, 'P1');
// status: 'open' | 'at_risk'（任一 sub broken/超期）| 'fulfilled'（全部 sub fulfilled）

// 超期子任务
overdueSubPledges(pledges, 15); // → [{parentId:'P1', subId:'P3', subDueTurn:12, ...}]
```

### 检索（可选层）

```js
import { openIndex, upsertChunks, searchChunks, renderHits } from 'taichu-memory/recall';

const { ok, db } = await openIndex('./ledgers/index.db'); // ':memory:' 可用；ok=false 时降级
upsertChunks(db, [{ source: 'session-42', anchor: 9, seq: 0, text: '用户：生产环境是 TKE', label: '部署环境' }]);
const hits = searchChunks(db, '部署环境是什么', { upTo: 12 }); // upTo = 时点闸门
renderHits(hits); // 「session-42#9:0（命中 0.62·部署环境）：摘录」
```

#### 向量召回（opt-in）

词法检索救不了「查询词与答案词零共现」的盲区。想要语义召回，显式开启 embedding——不配置就永远是纯词法，文本绝不静默出网：

```js
import { openIndex, upsertChunks, syncVectors, hybridSearch } from 'taichu-memory/recall';
import { makeEmbedder } from 'taichu-memory/embedding';

const embed = makeEmbedder({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-...', model: 'text-embedding-3-small' });
const { ok, db } = await openIndex('./ledgers/index.db');
upsertChunks(db, docs);
await syncVectors(db, embed); // 只嵌新增/变更块（hash 对账），失败降级词法
const hits = hybridSearch(db, query, queryVec, { minSim: 0.3 }); // 词法榜 + 向量榜 RRF 融合
```

`turn` 是单调递增的时间锚——消息序号、会话轮次、任意调用方定义的 tick。「第 N 轮时世界是什么样」由 `factsAt` / `cognitionFlatRows(atTurn)` 推演，不依赖墙钟。

## DSH 插件壳（即装即用）

装进 DSH 宿主后自动挂 5 个工具 + 一段常驻记忆纪律提示：

| 工具 | 职责 |
|---|---|
| `taichu_index` | 来源文本块进召回索引（证据闸的原文库） |
| `taichu_remember` | facts / cognition / pledge_setup / pledge_settle——**每条事实必须带 source+quote**，quote 逐字回索引原文校验，改写转述拒收；`asserted` 类默认禁用 |
| `taichu_recall` | 检索 + `upto` 时点闸门，引用带出处 `source#anchor:seq` |
| `taichu_brief` | 上下文简报：世界状态 + 认知 + 欠账（超期置顶）+ 推理链残差 + 可选相关召回 |
| `taichu_deliberate` | 动作前置判定：超期承诺 / 依赖断裂 / 认知盲区三条硬检查，只读不写；warnings 非空时由用户裁决 |

账本落 `config.root`（缺省 `~/.taichu`，跨会话全局）。记忆回放凭证据不凭印象：模型说「我记得用户说过 X」，你可以在 `facts.json` 里看到 X 是第几轮、从哪句话来的。

### Web 面板（v0.5.0 起，默认开）

web profile 右侧栏多一个「☰ 太初」tab，五个视图全部只读：

| 视图 | 内容 |
|---|---|
| 总览 | 三本账行数与体积 / 当前轮号 / 索引状态（块数·向量数·词法或混合） / 存储域路径 |
| 账本 | 事实·认知·承诺原始行（关键词过滤）；**时点重放**：输入第 N 轮，看「当时世界是什么样」 |
| 承诺 | 未决 / 已兑现 / 违约分组，超期红标置顶 |
| 召回 | 查询试验场：命中出处 + 摘录 + 命中比（+向量 sim），模式与降级如实上报 |
| 评测 | 一键跑随包题集，逐题 ✓/✗ |

节点半是 `/api/taichu/*` 的**纯只读** REST（零端点写账本），安全三闸：Host 白名单（回环）+ Origin 校验 + fence header。`webServer` 服务缺席（MCP 独立模式）时面板自动哑掉，工具照常——绝不为面板把插件挂成 pending。客户端是手写的经典脚本（React 走宿主模块表），**零构建步骤、零依赖**。

## 评测

检索质量不靠手感，靠数字。两条命令：

```bash
npm run recall-eval            # 单 session（11 题，基线 10/11）
npm run cross-session-eval     # 跨 session（8 题，基线 6/8）
```

判分口径（零模型）：出题（问题 + 期望引文）→ 检索 → 归一化引文包含检查 → 出分。三条红线：

1. **判分用块全文，不用 snippet**（截断摘录会把「引文在块后半段」的题误判成失败）；
2. **题集自检先于判分**——引文归一化后不在语料全文里的假题直接拒收跑分；
3. **归一化两侧同口径**——去空白与标点，题集与召回正文过同一个函数。

当前基线：单 session **10/11**（唯一失分题是刻意的词法盲区，embedding 回归靶）；跨 session **6/8**（2 题词法盲区 + `upto` 跨 session 闸门验证）。改检索参数前后各跑一遍，分数说话。

## 设计红线

- **治理不超过数据量**：每条 facts 写入必须带 `evidence.source`；`quote` 类必须逐字命中来源文本——「模型编一条、后面全跟着错」的口子不存在。
- **代码强制 > 提示词自觉**：冲突拒绝、状态机单向、超期告警、推理链残差全部是代码判定，不依赖模型自觉。
- **与 TME-Agent 的边界（事实依赖 ≠ 任务图）**：太初的 `facts.dependsOn` 借了 TME 的依赖传播思想，但**只告警不改值**——世界知识是语义事件，「某条事实的前提变了」该由人裁决怎么修，代码只把「哪条依赖断了」摆到台面上。TME 的任务 DAG 替换传播不搬：那是多步任务规划的领域，不是时点世界模型的领域。
- **纯函数不取钟**：所有函数收 `{ turn, now }`，时序由调用方注入——可重放的前提是时间也是输入。
- **索引是派生物**：真相永远是账本 + 调用方的文档块，索引删了重跑即得，永不参与一致性判定。

## 出处

内核纪律移植自 [dsh-novel-forge](https://github.com/)（一万章数据验证过的账本家族），泛化为通用 agent 记忆：语义锚点 `chapter → turn`，facts 证据闸从「提供才校验」收紧为「强制写入」。

## License

[Apache-2.0](./LICENSE)
