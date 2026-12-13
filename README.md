<p align="center"><img src="docs/logo-banner.png" alt="太初 Taichu — append-only world-model ledger" width="560"></p>

<h1 align="center">太初 Taichu — taichu-memory</h1>

<p align="center"><b>别人存的是说过的话，太初存的是世界的状态。</b></p>

<p align="center">零模型可判定 · 写入须证据 · 时点可重放</p>

<p align="center">
  <a href="https://www.npmjs.com/package/taichu-memory"><img src="https://img.shields.io/npm/v/taichu-memory?color=C3272B" alt="npm version"></a>
  <a href="https://github.com/huangziyuan-general/taichu-memory/actions"><img src="https://img.shields.io/badge/tests-170%2F170_passing-brightgreen" alt="tests"></a>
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
| `derivations` | 从世界推出什么 | 结论 + 规则 + 前提（entity·key 或更早推论）；**推论单独成账、带置信度，不冒充事实**；前提失效由代码顶成告警 |
| `skills` | 这件事怎么做的 | 程序性记忆：目标 + 步骤 + 结果（success/failure 照记）；同名多行 = 同一技能的执行史，失败也是资产 |
| `revocations` | 谁删了什么、为什么 | 撤销日志：revoke/redact/purge 三模式全部留审计；删账只能由人发起 |

三本账共享三条纪律（`lib/ledger-core.js`，单一实现）：

1. **行守卫**——畸形行不参与当前值竞逐；
2. **时间线排序**——按 `(turn, 原始下标)` 升序，数组序不是时间序（允许补录早期锚点）；
3. **时点快照**——按 groupKey 取时间线上最后一条，「第 N 轮时是什么样」可重放、可对账。

写入还共享两条工程纪律（`lib/clock.js` + `lib/store.js`）：

- **时钟打标**——每行带 `rowId`（`F12-0` 这类全局可寻址 id）、`clock`、`recordedTurn`；把事实回填到更早轮次会被标 `backfilled`（`strictTurns` 开启时直接拒收），不再出现「时间线悄悄乱掉」；
- **单写者**——读-改-写跑在同一把文件锁里（`.lock` + O_EXCL + 陈旧回收），并发会话不会互相覆盖；原子写只保证文件不坏，锁才保证更新不丢。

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
| `taichu_remember` | 九个动作：facts / cognition / pledge_setup / pledge_settle / **derive（推论）** / **skill（程序性记忆）** / **alias（实体别名）** / **feedback（检索反馈）** / **forget（撤销/擦除）**——每条事实必须带 source+quote，quote 逐字回索引原文校验；每条认知必须带 source；`asserted` 类默认禁用 |
| `taichu_recall` | 检索 + `upto` 时点闸门，引用带出处 `source#anchor:seq` |
| `taichu_brief` | 上下文简报：世界状态 + 认知 + 欠账（超期置顶）+ 推理链残差 + 可选相关召回 |
| `taichu_entities` | 实体图（派生视图）：别名归一 + 证据共现成边，给 `turn` 看「第 N 轮的世界网络」 |
| `taichu_deliberate` | 动作前置判定：超期承诺 / 依赖断裂 / 认知盲区三条硬检查，只读不写；warnings 非空时由用户裁决 |

账本落 `config.root`（缺省 `~/.taichu`，跨会话全局）。记忆回放凭证据不凭印象：模型说「我记得用户说过 X」，你可以在 `facts.json` 里看到 X 是第几轮、从哪句话来的。

### Web 面板（v0.5.0 起，默认开）

web profile 右侧栏多一个「☰ 太初」tab，八个视图（七读一写：只有候选确认会落账）：

| 视图 | 内容 |
|---|---|
| 总览 | 三本账+派生账行数与体积 / 当前轮号·时钟 / 撤销计数 / 索引状态（块数·向量数·词法或混合） / 存储域路径 |
| 星图 | **实体关系图**（/entities 派生视图）：别名归一后的实体 + 证据锚定的关联；`as-of 轮号` 冻结回放，自然/网格布局，点节点看事实/认知/承诺/推论计数 |
| 账本 | 事实·认知·承诺原始行（关键词过滤）；**时点重放**：输入第 N 轮，看「当时世界是什么样」 |
| 承诺 | 未决 / 已兑现 / 违约分组，超期红标置顶 |
| 候选 | 抽取候选池：待确认逐条「采纳 / 拒绝」；采纳走与 CLI 同一条通道（文件锁 + 时钟打点 + 逐字证据闸），拒绝只改状态 |
| 召回 | 查询试验场：命中出处 + 摘录 + 命中比（+向量 sim），模式与降级如实上报 |
| 评测 | 一键跑随包题集，逐题 ✓/✗ |
| 撤销 | 撤销日志：谁在什么时候、以什么理由删了哪条（revoke/redact/purge 全留痕） |

节点半是 `/api/taichu/*` 的 REST，**写面只有一条**：`POST /candidates`（确认候选）；其余端点只读。安全：Host 白名单（回环）+ Origin 校验 + fence header，写端点另叠「方法白名单 405 + JSON 体 64KB 上限 413」。挂载进度会写进 `<root>/plugin-boot.json`（`apply-start` → `tools-registered` → `web-queued` → `web-registered`）：面板报 404 时先看它，一眼分清「插件没跑」「工具注册后挂了」还是「webServer 注入没回」。`webServer` 服务缺席（MCP 独立模式）时面板自动哑掉，工具照常——绝不为面板把插件挂成 pending。客户端是手写的经典脚本（React 走宿主模块表），**零构建步骤、零依赖**。

## 遗忘通道（撤销 / 擦除 / 物理删除）

记忆系统不能只加不删。太初把「删」做成三条有审计的通道，**且默认只有人能动**：

| 模式 | 效果 | 什么时候用 |
|---|---|---|
| `revoke` | 行留在盘上（审计可查），但工具/简报/面板视图一律不再可见 | 「这条记错了，别再拿来用」 |
| `redact` | 保留骨架（谁、第几轮、哪个键），可读内容清空 | 「这条存在过，但内容不许留」（口令、隐私） |
| `purge` | 整行物理删除，撤销日志仍留一条审计 | 「彻底忘掉」 |

两条入口：

1. **对话里**：你明确要求后，模型调 `taichu_remember action=forget`（必须带 `confirmedByUser=true` 与 `reason`，默认配置下缺了直接拒收）；
2. **命令行**（模型没有 shell，这条通道只属于你）：

```bash
node scripts/forget.mjs list                       # 列出可见行与 rowId
node scripts/forget.mjs purge  --target facts --row F12-0 --reason "用户要求彻底删除"
node scripts/forget.mjs redact --target cognition --match '{"subject":"agent","info":"手机号"}' --reason "隐私"
```

撤销/擦除必须精确命中（`--row` 或 `--match` 等值表），不接受「删掉全部」这种模糊意图；索引块用 `forget target=chunks` 按 `source[+anchor]` 删。所有动作追加进 `revocations.json`。

## 实体图（同一实体，一条时间线）

账本按 `entity` 字面存，同一个东西换个写法（「用户」/「user」）就会裂成两条时间线。太初用**显式别名表**把裂开的时间线焊回去：

```text
taichu_remember action=alias  {"aliases":"[{\"alias\":\"user\",\"canonical\":\"用户\"}]"}
taichu_entities {"turn":12}   → {"nodes":[…],"edges":[…]}   // 第 12 轮的世界网络
```

三条纪律：

- **登记有候选池**：`taichu_entities extract=true` 从最近 500 个索引块抽「中文（latin 缩写）」候选（如 `用户（user）`），每条带 `source/anchor/quote` 证据、只提示不落账——人确认后再走 `action=alias`。抽取是启发式（剥「要求/把/让」类前导词），宁可漏、不可猜。
- **只认显式登记，绝不模糊自动合并**——错的合并比不合并更毒（时间线焊上了就再也拆不开）；登记错了必须 `replace=true` 显式纠正，纠正本身也留一行历史。
- **边来自证据锚定**：同一 `evidence.source` 里出现的实体、或同一推论里的前提与结论，才算相连——不是「两个字在同一段里出现过」的字面巧合。
- **图是 as-of 的**：`turn` 一给，就是当时那张网络；实体图能被冻结回放，和事实账一个口径。派生视图只读，永远不回写账本。

## 检索反馈（从使用中学习）

召回之后，哪条真的被用了、哪条是错的，只有你知道。把这句判断落账，系统就有了最朴素的自我修正：

```text
taichu_remember action=feedback  {"feedback":"[{\"source\":\"旧文档\",\"anchor\":3,\"verdict\":\"wrong\"}]"}
```

- `used` 略升、`wrong` 略降，权重封顶 ±0.24——**一次误判不会把一条正确记忆永久埋掉**（埋掉记忆的代价远大于排错一次）；
- 反馈带**时间衰减**：`0.5^(轮差/半衰期)`，半衰期默认 100 轮（`feedbackHalfLifeTurns` 可配，0 = 不衰减）——300 轮前的一次误判只剩约 12% 权重，「一次判错永久埋掉一条正确来源」不存在；
- 反馈只重排「已召回候选集」，不新增、不删除候选；
- 每条召回结果带 `trust:{used,ignored,wrong}`，模型能看见「这条来源历史上被判错几次」；
- 先跑 recall 再打反馈——**反馈是对某次召回的判断，不是对世界的判断**，别拿它当事实写。

## 自动召回（hook 级注入，v0.9.0）

市场主流程已经变了：从「模型决定要不要查记忆」改成「宿主每轮自动注入相关记忆」。太初的自动召回走 DSH 官方的 `system-prompt/assemble` 钩子（与 working-directory 插件同一机制，注入 `contexts` 而不是改对话结构）：

- **只认真人输入**：`source.kind === 'user'` 的 `user/message` 才触发；工具回包、调度注入不触发——否则工具输出会被当成问题反复检索。
- **一条消息只检索一次**：同轮多次 prompt 组装复用结果，不产生重复查询与重复账单。
- **预算封顶**：注入段落有字符帽，截断时明说「只注入了前 N 条」；空命中不注入空标题。
- **失败降级**：索引不可用/检索异常一律跳过注入并 warn，绝不把用户的对话弄挂。
- **与显式检索同源**：自动召回用的就是 `taichu_recall` 的检索（词法/向量、反馈重排都在），段落末尾提示「引用前仍用 taichu_recall / taichu_brief 核对出处与时点」。

配置：`autoRecall`（默认开）、`autoRecallHits`（默认 3）、`autoRecallChars`（默认 800）、`autoRecallMinRatio`（默认 0.18）。

## 抽取候选池（v0.9.0 起）

「自动抽取进事实账本」是记忆产品的必选项，但直接落账等于把证据闸拆了。太初的做法是**候选池**：

```
模型抽取 → 每条候选逐字过证据闸（quote 必须在索引来源里命中）
        → 进 pending 池（不参与任何召回/简报）
        → 用户在面板「候选」视图或 CLI 逐条 accept/reject（accept 才真正写 facts/aliases，仍过证据闸）
```

- 插件侧：`taichu_remember action=propose`（带 `source` + 逐字 `quote`，不过闸的直接拒绝并说明原因）、`action=candidates` 看待确认清单；
- 人侧（面板）：**候选视图**点「采纳 / 拒绝」即走 `POST /api/taichu?action=candidates`，服务端在文件锁内重做证据闸与时钟打点——与 CLI 同一条通道，不因走面板而放宽；
- 人侧（CLI）：`npm run candidates -- list` / `accept --ids C1,C2` / `reject --ids C3`（`--root`、`--turn` 可指定；accept 前会重新核验引文，失败保持 pending 不静默写入）；
- 边界：候选**不参与召回与简报**，确认前对模型不可见——自动化的收益留下，治理底线不动。拒绝（reject）只改候选状态，不碰事实账。

### 会话里自动抽取（v0.10.0 起；当前默认口径已放宽到「随口偏好」）

「谁来抽」不再靠模型自觉：宿主侧 hook 在每条真人消息上确定性抽取（零模型、零 token），把消息原文写进索引（`source=会话:<sessionId>`），逐字过证据闸后进 pending 池。两种口径：

- `autoProposeScope: 'cue'`（旧口径）：只抽带「记住 / 以后 / 约定 / 别再 / 一律」这类**指令句**；
- `autoProposeScope: 'broad'`（默认）：额外抽「第一人称 + 情态词」的**随口偏好**——「我习惯用 pnpm 装依赖」「我们部署以后都走 EKS」这类不带「记住」二字的句子也能进来。先捞指令句、再用宽口径补足，指令句不会被偏好挤掉。

两种口径的共同红线不变：只认真人输入（`source.kind==='user'`）、只进**待确认池**（不落账、不进召回、不进简报，`npm run candidates -- accept` 才生效）、疑问句/任务指令句（带工具名、参数、编号步骤）一律不抽。

- 配置：`autoPropose`（默认开）、`autoProposeScope`（默认 `broad`）、`autoProposeMaxPerMessage`（默认 2）。

## 公开基准适配器（LongMemEval 风格，v0.9.0）

自评都长得很漂亮，外部基准一跑经常打脸（LongMemEval 上 Mem0 与 Zep 的分数在第三方复现里差出一大截）。`npm run longeval -- --data <数据集>` 让太初能被同一把尺子量：

- 输入 LongMemEval 官方字段（`question` / `haystack_sessions` / `haystack_session_ids` / `answer_session_ids`），也接受 `{instances:[...]}` 与 JSONL；
- 每个会话一个索引块，问句走太初自己的检索（与线上同一套 FTS5/混合检索）；
- 指标：**会话级 recall@k / MRR**；`--min-recall` 可当 CI 门槛（不达标 exit 1），`--json` 落明细。

诚实边界：这是**检索层**指标，只量「找不找得回来」，不含摘要/改写/推理——别拿它冒充端到端问答分数。仓库自带 `test/fixtures/longeval-mini.json` 做冒烟。

## 无损输出与真机装载（v0.11.0）

真机跑一遍比一百条单测都有用。这一版修的是两个「单测全绿、真机翻车」的问题：

- **工具输出必须是无损 JSON**：宿主对工具返回值做快照校验，`-0` / `NaN` / `undefined` 都会让整次调用报 `invalid output`。真实事故是 SQLite `bm25()` 在零分文档上返回 `-0`（`JSON.stringify(-0) === '0'`，符号丢失），把 `taichu_recall` 整条打挂。现在所有工具在返回边界统一过 `toLosslessJson`（`-0` 归一为 0，`NaN/Infinity/undefined` 与非纯对象降级为 null），模块单独导出（`./lossless`）并有口径测试。
- **宿主装载依赖要能解析**：`@deepseek-ai/schemastery` / `@deepseek-ai/dsh-tools` 是宿主运行时提供的 peer；工作区里解析不到时，插件会退回垫片 z，宿主评估 `Config` 时抛 `Cannot read properties of undefined (reading 'validate')`，**整个插件不加载**——表现为 `taichu_*` 工具消失、面板 `/api/taichu` 404。`npm i -D @deepseek-ai/schemastery @deepseek-ai/dsh-tools`（版本与本机 DSH 对齐）即可；两个包已写进 `peerDependencies`（optional）。
- 排障入口：`<root>/plugin-boot.json` 记录挂载到哪一步（`apply-start → tools-registered → web-queued → web-registered`），面板 404 时先看它，再判断是「没加载」「工具没注册」还是「webServer 注入没回」。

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

### 长程回放基准

检索题只证明「这一问找得回来」，证明不了「三百轮之后记忆还在、还能回到当时」。长程基准是把工作流跑一遍：

```bash
npm run bench              # 默认 300 轮，零模型、约 0.3s
npm run bench -- --turns 240 --budget 1200
```

一次运行模拟 300 轮真实会话：每轮一份文档入索引，期间穿插部署变更、常量约束、认知更新、承诺（兑现/违约/超期未决）、别名登记、技能记录、推论落账、**跨会话检索反馈（含新旧误判衰减）**、**注入确定性假 embedder 验证向量榜+RRF 接线**、一次性凭据（写入后撤销 + 删索引块）。然后回放检查 22 项，全部走插件自己的 `taichu_index / taichu_remember / taichu_recall / taichu_brief`——行为级，不重写语义：

| 检查 | 证明什么 |
| --- | --- |
| `constraint-survives` | 第 2 轮写入的时区约束 300 轮后还在、没被任何后续写入改掉 |
| `asof-deploy@60/180/270` | `status_at` 每个检查点回到当时的部署值（不是最新值） |
| `recall-newest-doc` / `recall-latest-hits` | 最新一轮文档仍能被召回，且 top-k 满额 |
| `upto-no-future-leak` | `upto` 闸门不泄未来块 |
| `revoke-row-gone` / `revoke-chunk-gone` | 撤销的行移出可见视图，purge 的索引块不再被召回 |
| `pledge-overdue-in-brief` / `pledge-settled-not-overdue` | 超期承诺进简报欠账；已违约的承诺不会被当成新欠账再顶一次 |
| `brief-bounded` / `brief-structured` | 简报受预算约束、结构完整（标题 + 常量约束段） |
| `alias-merged-into-entity` | 别名并回实体（`user` → 用户），实体图节点带 `aliases` |
| `skill-in-brief` | 第 4 轮记的技能在 300 轮后仍进简报「已积累技能」 |
| `derivation-in-brief` | 推论（前提是当前事实行）进简报，前提过期会被 `derivation-warning` 点名 |
| `feedback-learns` | 纠错前 `文档4` 居首 → 260 轮标 `文档4 wrong` / `文档2 used` 后 `文档2` 翻到榜首（排序翻转 = 可观测的学习） |
| `feedback-decay` | 同一个 wrong：第 5 轮的旧误判已衰减（`0.5^(295/100)≈0.13`），排在 260 轮新误判之前 |
| `vector-plumbing` | 注入确定性假 embedder：向量榜命中 `sim=1`、RRF 融合出结果（只证明接线，不证明语义质量） |
| `clock-matches` / `clock-no-backfill` | 时钟单调（只有账本写入推进 `lastTurn`），顺序写入 0 行被判补记 |

基准全程零模型调用、纯本地：它是回归防线，不是跑分。改时钟、撤销、简报预算、承诺状态机前后，先跑 `npm run bench` 再谈手感。

> **学习曲线怎么量**：检索反馈不是「记住一次就永久生效」——`feedback-learns` 证明纠错能翻转排序，`feedback-decay` 证明旧误判会随时间变轻（半衰期 100 轮，`feedbackHalfLifeTurns` 可配，0 = 不衰减）。`sourceScores(feedbackRows, { atTurn, halfLifeTurns })` 的 `trust.adjust` 是唯一排序权重来源，`taichu_recall` 传 `turn` 才启用衰减。

### 跨会话基准（多会话 / 30 天）

300 轮单会话证明「久」，证明不了「隔天还认得」——真实记忆的难点在多会话：今天说的、下周问的、月底才兑现的。跨会话基准用同一用户、五个会话（第 2/9/16/23/30 天）跑一遍：

```bash
npm run bench:horizon                 # 默认 30 天 / 5 会话，零模型，约 0.2s
npm run bench:horizon -- --budget 1200
```

中间穿插：部署环境被新事实覆盖（TKE-旧 → EKS）、两条承诺（一条第 20 天到期第 23 天才被发现、一条第 16 天兑现）、一条从「人数」推出的推论（第 23 天落账、第 30 天仍进简报）、一条记错的口令被 `revoke` + 一个带口令的索引块被 `removeChunks`。回放 12 项检查：

| 检查 | 证明什么 |
| --- | --- |
| `asof-deploy@5 / @30` | 时点读取：第 5 天是旧值、第 30 天是新值（`status_at` 不回改历史） |
| `revoked-fact-invisible` | 撤销的事实第 30 天在任何读数路径都不可见 |
| `cross-session-recall` | 第 30 天问「发布流程」命中第 2 天会话（跨会话不是靠模型记忆） |
| `no-false-injection` | 无关问题（量子计算）没有可信命中——自动召回宁缺毋滥 |
| `revoked-chunk-invisible` | 物理删除的召回块连检索都搜不到 |
| `overdue-across-sessions` / `settled-not-overdue` / `overdue-count@30` | 承诺跨会话状态：到期置顶、已兑现不报、计数正确 |
| `derivation-cross-session` | 第 23 天的推论第 30 天仍进简报（推论随账本走） |
| `cross-session-in-brief` | 跨会话命中真的被注入简报（不是只在检索里） |
| `brief-bounded` | 30 天视角下简报仍在预算内 |

`runHorizonBenchmark()` 可直接当库用（`import { runHorizonBenchmark, renderHorizonReport } from 'taichu-memory/horizon'`），失败断言带 `where/fix`——定位到函数和修法，不是一句「没通过」。

## 存储引擎（JSON 默认 / SQLite(WAL) 可选）

账本默认是 JSON 行日志：原子写（tmp + rename）、单写者文件锁、人可读可 diff。行数上万后，每次写入都要重写整个文件，吞吐与并发受限于外部锁——这时可切到 SQLite(WAL)：

```bash
npm run migrate:sqlite          # 一次性迁移：JSON → <root>/ledger.db，写 storage.json 标记
npm run migrate:sqlite -- --status   # 看当前引擎与 node:sqlite 可用性
```

- **语义不变**：账本仍是 append-only 行日志（`rows(ledger, seq, data)` 表），只是持久化方式换成事务 + WAL——单写多读不再靠外部锁，崩溃恢复由 SQLite 保证；
- **JSON 仍是镜像**：每次写入同时落 JSON（人可读、可备份、可 diff），但**读取以 db 为准**——镜像被手工改坏不会污染读数；
- **回滚一条命令**：删 `storage.json`（或 `TAICHU_STORE=json`）即回 JSON 引擎，不需要迁移脚本；
- **降级不假装**：`node:sqlite` 缺失（Node < 22.3）时自动退回 JSON，并在 `--status` 里如实报告；
- 迁移幂等：db 已有账本时二次迁移跳过，不覆盖。

## 多 agent 共享记忆空间（契约先行）

多 agent 共享记忆不是「加一个字段」，是先把契约定死——否则并行写入的结局一定是互相覆盖和无主谣言。太初的空间层（`lib/space.js`）只做**契约 + 目录**，不做同步：

- **一个空间 = 一个账本目录**（`<root>/spaces/<id>/`，与单机 root 同构）——现有 facts/briefing/撤销/检索 模块零改动，空间只是换了个 root；
- **四条契约**：① 行内溯源——共享空间写入必须带 `author`（谁写的）与 `space`，缺一个就拒绝落盘；② 追加写 + 时间线解冲突——同实体·键不原地覆盖，读侧按 turn/clock 取最新；③ 撤销是原作者的权力——撤销行必须带 `by`，谁也不能删别人的记忆；④ 空间隔离靠目录——跨空间读是显式动作，没有「一次搜所有空间」的隐式行为；
- **API**：`createSpace(root,id)` / `listSpaces(root)` / `appendToSpace(root,{spaceId,ledger,rows,author})` / `readSpaceLedger(root,spaceId,ledger)`；空间 id 与账本名都有白名单（`meta`/`index` 不开放）；
- **未做**（明确边界）：跨机器同步、权限服务、冲突裁决 UI。传输层另立，不混进契约层。

## 设计红线

- **治理不超过数据量**：每条 facts 写入必须带 `evidence.source`；`quote` 类必须逐字命中来源文本——「模型编一条、后面全跟着错」的口子不存在。
- **代码强制 > 提示词自觉**：冲突拒绝、状态机单向、超期告警、推理链残差全部是代码判定，不依赖模型自觉。
- **与 TME-Agent 的边界（事实依赖 ≠ 任务图）**：太初的 `facts.dependsOn` 借了 TME 的依赖传播思想，但**只告警不改值**——世界知识是语义事件，「某条事实的前提变了」该由人裁决怎么修，代码只把「哪条依赖断了」摆到台面上。TME 的任务 DAG 替换传播不搬：那是多步任务规划的领域，不是时点世界模型的领域。
- **纯函数不取钟**：所有函数收 `{ turn, now }`，时序由调用方注入——可重放的前提是时间也是输入。
- **索引是派生物**：真相永远是账本 + 调用方的文档块，索引删了重跑即得，永不参与一致性判定。
- **可撤销是底线**：没有删除通道的「长期记忆」是负债——太初的删除必须留审计、必须由人发起、必须精确命中。
- **并发不丢账**：文件锁把读-改-写串起来，两个会话同时落账不会互相覆盖。
- **自动注入也是记忆**：hook 注入的每一段都标出处、受预算、可关闭——自动化的前提是可解释，不是不可见。
- **抽取不越过证据**：自动抽取只能进候选池，确认前不参与召回/简报；证据闸在 propose 与 accept 两侧各把一次。
- **长程不靠承诺，靠回放**：`npm run bench` 每轮都真写、真读、真验——300 轮后记忆还在、as-of 还能回到当时、「撤销」真的是撤销而不是口头保证。

## 出处

内核纪律移植自 [dsh-novel-forge](https://github.com/)（一万章数据验证过的账本家族），泛化为通用 agent 记忆：语义锚点 `chapter → turn`，facts 证据闸从「提供才校验」收紧为「强制写入」。

## License

[Apache-2.0](./LICENSE)
