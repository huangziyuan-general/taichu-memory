<p align="center"><img src="docs/logo-banner.png" alt="太初 Taichu — append-only world-model ledger" width="560"></p>

<h1 align="center">太初 Taichu — taichu-memory</h1>

<p align="center"><b>别人存的是说过的话，太初存的是世界的状态。</b></p>

<p align="center">零模型可判定 · 写入须证据 · 时点可重放</p>

<p align="center">
  <a href="https://www.npmjs.com/package/taichu-memory"><img src="https://img.shields.io/npm/v/taichu-memory?color=C3272B" alt="npm version"></a>
  <a href="https://github.com/huangziyuan-general/taichu-memory/actions"><img src="https://img.shields.io/badge/tests-583%2F583_passing-brightgreen" alt="tests"></a>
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
| `store` | JSON 持久化：原子写（tmp+rename）、损坏 fail-closed、行守卫读侧执行、`(mtimeMs,size)` 解析缓存 |
| `recall` | 召回检索：`node:sqlite` FTS5 + CJK bigram + bm25（实测 2 万块均 11ms）；`upTo` 时点闸门；`label` 标签增强；可选 embedding 向量召回（RRF 混合）；向量模长入库 + 解码缓存 |
| `briefing` | 上下文简报：三本账视图 + 召回结果 + 推理链残差按预算拼包；超期承诺/依赖失效/矛盾/抽象前提失效置顶；负向条款整行呈现绝不字符截断 |
| `decay` | 遗忘曲线（v0.13.0）：`2^(-Δt/半衰期)` × 重要度算注意力——只影响排序与计数，不删账 |
| `conflicts` | 矛盾检测（v0.13.0）：别名分裂 / 推论与事实冲突 / 疑似同实体 / 近似重复实体，只读显形不裁决 |
| `consolidate` | 巩固抽象（v0.13.0）：确定性候选 + 带 `covers`/`evidence` 的归纳入账，前提失效代码告警 |
| `eval` | 评测内核：出题-断言-零模型判分纯函数（`gradeCase` / `validateSuite` / `scoreSuite` / `verifyInferenceChain`）；跨 session 评测 |
| `evidence-sign` | Ed25519 证据签名（opt-in）：`signer` 自动签 evidence，`verifier` 验签失败拒收；默认关闭 |
| `llm` | LLM 语义层（opt-in，v0.14.0）：OpenAI 兼容 chat 客户端 + 回复 JSON 解析；不配就永不参与，语义增强全部走这条出网口 |
| `semantic-extract` | 语义抽取（v0.14.0）：LLM 把原文捞成 facts/别名候选，产物同 auto-propose 一样进 pending 池、仍过证据闸——「捞得准」不放宽治理 |
| `consolidate-llm` | 巩固拟稿（v0.14.0）：LLM 只写摘要/模式的 text，`covers`/`evidence` 由代码确定性绑定——前提失效照样被代码判 stale |
| `eval-e2e` | 端到端评测（v0.14.0）：「答案要素有没有送到材料里」的确定性判分 + opt-in LLM 裁判（参考列不改判分）；`scripts/e2e-eval.mjs` |
| `sync` | 共享空间传输层（v0.14.0）：交换包（内容指纹去重、重放幂等、被篡改整包拒收）+ 文件目录/HTTP 两种适配器；语义一行不动，时间线解冲突仍归读侧 |
| `sync` 基线+增量（v0.16.0） | `buildBaseline`/`buildDelta`/`absorbBaseline`/`absorbDelta`：基线全量行+全量指纹一次吸收，增量只带基线之后新行且必带 `baselineId`（没收过基线就拒收——delta 缺基线参照会漏行）；合并/幂等/拒收全复用 `applyExchange` |
| `learning` | 学习闭环（v0.15.0）：承诺违约/超期兑现自动沉淀教训、失败技能修正信号、同类任务开工前查教训——零模型判定，产物只进候选池（证据闸+人确认），不直接落账 |
| `agent-loop` | agent 循环薄壳（v0.15.0）：plan（目标→承诺 DAG）→ act → reflect（每步技能回写+结算+教训候选）→ 停步交裁决；规划靠账本不靠黑箱，越权动作显式拒绝 |
| `mcp` + `scripts/mcp-server.mjs` | MCP stdio 接入面（v0.16.0）：7 个 `taichu_*` 工具包成 MCP server，任何 MCP 客户端（Claude Code/Cursor/任意兼容 agent）可用；协议层纯函数零依赖（JSON-RPC 手写，不引 SDK），执行体仍是同一批工具——走 MCP 不放宽任何治理 |
| `pii-gate` | Memory Defense 写入前防线（v0.16.0）：密钥/私钥/口令/证件号/手机号/邮箱高危模式表，纯规则零模型；`piiPolicy` 三态 off（默认）/redact（命中换占位符入索引，原文一字不留）/block（命中拒收） |
| `pages` | 常设问题页（v0.16.0）：`remember action=page` 登记「问题+确定性配方」，`action=pages` 读时现算答案——页是派生视图不落答案，账本变答案就变；可选 LLM 拟稿只改呈现，确定性行永远在前 |
| `embedding-local` | 本地 ONNX 向量源（v0.16.0，opt-in）：`onnxruntime-node` + 本地权重，文本不出网；缺席自动降级词法。三档向量源共用 syncVectors + RRF 融合 |
| `canvas` | 符号化任务画布（v0.17.0）：账本 DAG → Mermaid 确定性渲染，`node_id` 即账本 rowId（P/K 编号）可回核原文；预算封顶砍最旧非告警节点，broken / at_risk 不可砍（宁可超预算不可藏违约），砍了几行显形 |
| `retention` | 冷热分层（v0.17.0）：陈旧块降冷不进默认召回，**冷 ≠ 删**（物理删除仍只有 forget 一条通道）；`includeCold` 全量找回、冷块垫底；`retentionTurns=0`（默认）全热，行为与 0.16.0 完全一致 |
| `import` | 外部记忆导入（v0.17.0）：Mem0 / JSON 行日志 → 候选池，不背书别人的黑箱蒸馏；缺实体不猜（进 unverifiable 人工补全）、无引文标 unverified、时钟缺省 = 补录新锚点不伪造历史；`scripts/import-memory.mjs`（`npm run import-memory`） |
| `pages` 金字塔配方（v0.17.0） | `scenario`（L2 场景层：同实体各键当前值归并，跨场景改值留历史）与 `persona`（L3 画像层：实体全当前事实 + 提到该实体的已落账抽象，只聚合不新造）；全程确定性、视图属性显形，与实体图同一口径 |
| `pledges` 认领原语（v0.18.0） | `claimPledge` / `releasePledge` / `readyPledges`（对标 beads 的 bd ready/claim）：认领是账本行字段（claimedBy / leaseUntil），**租约到期自动失效可接管**；ready 榜 = 无 open 阻塞器 + 无活跃租约 + 父链未 broken；settle 自动清租约。多 agent 协作面，单会话零行为变化 |
| origin 来源通道（v0.18.0） | facts / candidates / skills / 导入行可选 `origin`（user 缺省 / agent / import / tool）——打「这条是谁的嘴进来的」，与 evidence.source（内容出处）正交；自动抽取面显式打 agent，导入面打 import，脏通道直接抛 |
| `retention` 版本冷（v0.18.0） | `markSuperseded` / `currentOnly` / `supersededCount`：同键改值链里被顶掉的旧值退出默认召回（按版本判冷），全史留在账本——与时间冷并集，缺 rowId 的历史行不判（误标比漏标危险） |
| `longeval` 检索双指标（v0.18.0） | any-hit@K（至少 1 条必需源）与 strict recall-all@K（全部必需源）分列 + 命中比（去重后算，不超 1）；报告显式标注「检索层测量，非端到端答对率」——混报高估从此看得见 |
| sleeptime 自动整合（v0.18.0，opt-in） | `sleeptimeEnabled` + `sleeptimeEvery`：每 N 条技能结算后台自动跑一轮「确定性巩固候选 → 零模型证据绑定（`bindConsolidationEvidence`）→ applyAbstractions 完整闸」。触发器只是计时器，判定全在闸里，产物走与人工 consolidate 同一条路；计数落 meta.sleeptime，默认关 |
| `store` 快照指纹（v0.18.0） | `snapshotDigest(root)`：全账本 + meta 的 SHA-256 联合指纹（letta git 版本化的可守纪律子集）——回滚/迁移/大批量 forget 前拍一张对账凭证；纯读零写，损坏账本指纹 = null 显形不当空账本 |
| `doctor` 记忆树体检（v0.18.0） | `memoryDoctor`（对标 letta 的 /doctor）：站页吃简报预算 / 候选池堆积 / 实体碎片化（该上 scenario 站页）/ 抽象失效堆积，只出建议不裁决——与 storageAdvice 同口径 |
| `handoff`（v0.19.0） | 工作流交接协议（对标 ai-memory 的 claim-once handoff）：`makeHandoff` 从既有账本**确定性生成**交接快照（未决承诺/超期/at_risk/候选数，不新造记忆），`claimHandoff` 单向状态机 open→claimed（第二棒不能抢），`taichu_brief` 置顶未领取交接 |
| `compact`（v0.19.0） | 抽取式冷压缩（ai-memory extractive compaction 的确定性版）：改值 ≥3 版的键压成 durable 建议——旧版本退默认召回但**一条不删**（as-of 重放仍可见）；`toPool=true` 才转候选池，产物仍过证据闸；`action=compact` 默认只出建议 |
| 访问加权衰减（v0.19.0） | `accessFactor` / `usedAccess` / `attentionScoreWithAccess`（ai-memory access reinforcement）：真实被 `verdict=used` 的来源按 `1+log2(1+n)/4` 提权（只增不减、对数封顶）；`factsDigest`/`assembleBriefing` 接 feedback 账本；缺反馈零行为变化 |
| `capsule` + `scripts/capsule.mjs`（v0.19.0） | 单文件记忆胶囊（Memvid 式可拷贝迁移）：12 本账本 + meta 打成单文件（index.db 派生物不进包），SHA-256 逐账本指纹，篡改/截断整包拒收；unpack 人发起、不覆盖活账本；`npm run capsule` |
| 向量模型绑定（v0.19.0） | `syncVectors` 记模型指纹进 vecmeta（Memvid 的 ModelMismatch 纪律）：换模型（含「老库无指纹=来源不明」）整体作废全量重嵌，`vecSearch`/`hybridSearch` 读侧对账不符 → degraded 显形——同维不同模型的向量混排是静默脏结果，从此拦在检索面 |
| `eval-e2e` 注入成本双列（v0.19.0） | `contextFootprint`（Memori LoCoMo 报告法）：基准报告精度与「平均每题 N 字符 ≈ M token（估算口径）」同列报——只报命中率会掩盖每次注入了多少上下文；`e2e-eval` 已接 |
| `recall` 五维正交检索（v0.20.0） | `searchChunks` 加 `scope`（user/agent/app/project/session，EverOS 式正交维度）：写侧 `scopeTag` 把维度标进块 label，读侧命中后整 token 精确匹配（前缀不误配，`project:alpha` 不撞 `project:alpha2`）；缺维不限制、缺省不传 = 全量零变化，没打标的块在维度检索下不可见（宁少勿混） |
| `ledger-md` 人类可读导出（v0.20.0） | 账本 JSON 行日志 → 按实体/键分组的 Markdown（EverOS/memU 的「可读真相源」）：`factsToMarkdown`/`skillsToMarkdown`/`ledgerToMarkdown` 确定性渲染可 git 版本化/diff；纯读侧视图**改 .md 不回写账本**（要改走事实/forget 通道）；`scripts/export-md.mjs`（`npm run export-md`） |
| `skills` 技能固化阶梯（v0.20.0） | `crystallizableSkills`（MemOS L1 trace → L2 policy）：纯读侧扫描执行史，「用过 ≥minUses 且成功率 ≥minSuccessRate」出固化建议（advice），**只出建议不自动跳层**——跳 L2 是人的裁决；缺省 minUses=3 / minSuccessRate=0.5，按 uses 降序 |
| `sync` 读写权限分离（v0.20.0） | 交换包 `grants` 位（MemOS writable/readable cubes）：`buildExchange`/`buildBaseline`/`buildDelta` 带 `grants={readBy,writeBy}`，接收侧 `applyExchange`/`absorb*` 按本端身份做写侧校验——受管包 `writeBy` 不含本端整包拒收（可读不可写，写你自己的 cube）；`checkGrants` 纯函数，**缺省（老包）= 对等全开零变化** |
| `web` 能力健康报告（v0.20.0） | fail-loud（EverOS/MemOS）：`capabilityHealth` 纯函数逐项判 index/lexical/hybrid「配齐没有/为什么/怎么修」，`/capabilities` 端点恒 200 出报告；`/recall?expect=hybrid` 显式要混合但没配/模型不符 → **422 明示不静默退词法**，缺省不传 expect 保持旧静默降级零变化 |
| `nl-correct` 自然语言纠错（v0.20.0） | `nlCorrection`/`nlCorrections`（memU 的 NL feedback）：NL 是**意图**、逐字引文才是**证据**——`entity+key` 词法精确定位旧账（多条取最新）+ 缺引文 fail-loud（转述不算证据），产物是可交候选池的纠错候选（origin=user），人 accept 才改账，不绕过证据闸；`taichu_remember` 加 `correct` 动作 |
| ACT-R 统一激活值（v0.21.0） | `actrActivation`/`accessHistoryTurns`（MemoryBear 遗忘引擎）：`R = offset + (1-offset)·exp(-λt/Σ I·t_k^(-d))`——最近度+完整访问史+重要度熔进一个值，offset 保底（「老而不忘」有数学落点）；访问史取自 feedback 账本（真 used 命中，轮号制）；pinned 行恒 1；纯函数缺省关 |
| `forget-plan` 配额制遗忘计划（v0.21.0） | `forgetPlan`（MemoryBear ForgetService 的确定性版）：「若收敛到 memoryLimit 该撤哪些行」——弱 ACT-R 激活优先、pinned/枢纽实体（键数≥阈值）排除、batch 封顶、收不满报 overQuota；**只出计划不落账**，执行走既有 forget（revoke 审计）；`action=forget-plan` 缺省只体检 |
| compact 建议带 covers（v0.21.0） | `compactSuggestions` 增 `covers` = 被顶旧行 rowId 清单（MemoryBear 融合保留溯源）：压缩产物从此可接抽象前提追踪（covers 行被改/撤 → 代码显形「压缩依据动过了」）；缺 rowId 的旧行如实不挂（误挂比漏挂危险）；候选 note 固化 covers 计数 |
| 确定性反思通道（v0.21.0） | `reflectionCandidates`（MemoryBear 反思引擎 Layer2 巡检的可行动版）：`detectConflicts` 检出的 alias-split/近重复实体 → 确定性归一别名候选进池（人 confirm 才落账，产物仍过证据闸）；需语义裁决的（推论过期/疑似同实体合并）出 reviews 文本不越界；sleeptime 加 `sleeptimeReflect`（缺省关）挂同一条 opt-in 路 |
| hard/pinned 硬约束位（v0.21.0） | fact 可选 `hard`（Trail-code always-follow）：跨轮覆盖铁律**必须带 ≥4 字 overrideNote**，改动固化 `hardOverride` 审计（谁·第几轮·为什么）；`pinned`（MemoryBear 永久标记）：ACT-R 激活恒 1 + 永不进遗忘计划；只存显式 true，旧数据零漂移 |
| 写前冲突显形（v0.21.0） | `surfaceConflicts`（engram conflict surfacing + Trail-code trail check）：即将写入的提案对着账本扫，端出「会顶掉的现行事实」+「同实体相关事实」，带 origin/note/turn/hard/pinned（谁·何时·为何）；**纯读不写不拦**——facts 返回加 `surfaces` 字段（缺省零变化），`action=check` 写前核查（纯读，账本一字不动） |
| `trust` 来源信任封顶（v0.22.0） | `capTrust`/`rowTrust`（sleep safety 的 trust ceiling）：一条记录**不可能比它的来源更可信**——user 可 verified、agent/tool 封顶 observed、import 封顶 speculative（外部黑箱蒸馏不背书）；请求超上限降回并如实报 `capped`（审计点，不静默降）；未知出处 fail-closed 到 speculative；候选池 `trust` 字段透传（autoPropose 落 observed） |
| 双时钟 + 有效区间（v0.22.0） | fact 可选 `eventAt`（记录明说了「事情发生在第 N 轮」才写，补录旧状态不当新断言）+ `validUntil`（bi-temporal 失效不删，Zep 区间语义）；`eventClockOf`/`adjudicateByEvent` 矛盾裁决按**事件时**排（sleep 的 ts/event_at 指名旧的一方）；`isExpired` 纯判定不删行；只写显式字段，旧数据零漂移 |
| 候选池拒绝封锁（v0.22.0） | `addCandidates` 的 suppressed（sleep 的 refused_collision）：人拒过的候选内容自动抽取再捞**不再回流**（被拒是判断不是队列条目）；内容变化 = 新事实正常入池；解锁靠改内容或清审计行；`suppressRejected=false` 回老行为；拦下如实报 `suppressed`（谁挡的/匹配了哪条） |
| 无模型跨会话挖偏好（v0.22.0） | `mineRecurring`（sleep mine.py 的确定性版）：一条持续性指令（信号词闸：always/一律/never/prefer…）在 ≥2 个**不相关会话**出现 = 最便宜证据说是长期偏好；输出当事人**原话**（不转述）、trust=observed（重复≠确认）；零模型，网络不可达也照跑；`recurringToProposals` 转候选（人 confirm 才落账） |
| 自指令隔离（v0.22.0） | `isSelfInstruction`（sleep safety 第三条闸）：机器产出的指令形状/注入口令**永不成为候选**——「机器生成的提示不能冒充 user 出处」；锚定开头的强标记，正文只是引用了标记不算（宁可漏不误）；`selfIsolation` 三态 off（缺省零变化）/report（标不拦）/quarantine（拦 + warn） |
| kind 感知生命周期（v0.22.0） | `quietWindow`（sleep 的 KIND_LIFETIME 表）：fact 短窗、preference 长窗、warning 最长——每个数字**理由随表走**（防后人改回去）；纯读点名不删不降权；未知 kind = flat 缺省（旧数据零漂移）；人显式 keep 窗口内静默豁免 |
| 停摆队列三问（v0.22.0） | `stalledQueueFindings`（进 `memoryDoctor`）：久静候选的三种静默是**三个不同事实**——没人再学 / 从没被服务 / 塞过≥2次却没人理，各配一个动作（confirm·keep / 批量 reject / 裁决不等待）；全 report-only；缺 `currentTurn` 零变化 |
| 断言+指针注入（v0.22.0） | `indexedHit`/`headClaim`（sleep 的 indexed-by-default）：长观察注入「开头断言 + 取全文指针」（按句界回退不截半句），省注入块；缺全文退 snippet（零变化）；`showFull` 等价 --full |
| 选择性归档（v0.22.0） | `selectiveArchive`（sleep 的 selective-archive 纪律）：一轮压缩**只归档真出了建议的键**的旧行，未消费键原样留缓冲——半程不排空、不重读已归档；报告数（moved/remaining/unconsumed）可对账 |
| 诚实回放 + 体检卫生（v0.22.0） | `replayVerdict`（同 prompt 两臂 = 报 measured-nothing 不冒充无差异）+ `healthHygiene`（「最后变更」≠「最后体检」，跳过留痕+连续计数——静默没跑不装成健康库）；纯函数，基准/sleeptime 可消费 |
| 实体链接检索路（v0.23.0） | `entityLane`（mem0 的第三检索信号「entities linked across memories」）：查询词命中**已登记实体/别名** → 拉该实体现行事实，并入词法/向量 RRF——查「user」够得着 用户·部署环境（正文没这二字的词法盲区）；不依赖向量、纯词法零模型；`entityLane` 缺省关 = 老两路零变化 |
| 可解释检索（v0.23.0） | `explain`/`renderHitsExplain`（agentdb 的 explain_recall）：hit 带 `contrib`（哪几路把它顶上：lexical/vector/entity），渲染成「［lexical+entity］」路标签——「这分怎么来的」不必靠猜；纯标注不改账，缺省关 |
| 时点感知（v0.23.0） | `temporalIntent`/`temporalEntityLane`（mem0 的 temporal reasoning 词法近似）：「第 N 轮/之前/上周」→ as-of 选旧实例，「现在/当前」→ 现行值；**纯词法触发词**（意图识别偏模型味，越线就退回词法），认不出 = 全量零变化；`temporalLane` 缺省关 |
| 读侧 reconcile（v0.24.0） | `reconcileFacts`（dsh-prime-memory 核对器纪律的词法版）：落账后的事实对着来源原文回核——三态 supported/superseded/unverifiable，**证据缺失一律 unverifiable，永不判冲突**（假阳性比漏检更糟）；引文落地闸（≥4 字、空白归一、核不上降级）；纯读不写账，要撤走 forget 通道；remember `action=reconcile` 恒可用 |
| topN 使用口径 + 显式过时（v0.24.0） | `usageStats`/`obsoleteTargets`（prime-memory recall-usage / -1 分口径）：**进召回榜才算 attempts、判 used 才算使用**（「召回了没人用」≠「没召回」，两个事实分开数）；`verdict=obsolete` 带 `target:{entity,key}` 人声明过时 → `forgetPlan(obsoleteFirst)` 排撤除队首；观察值只写 feedback 账本（与记忆本体分离），撤除仍走 forget（revoke 审计）；remember 新增 `action=usage`/`obsolete` |
| 纯规则噪声闸（v0.24.0） | `isNoisyStream`（honcho organizer/bots.py 的纯规则形态）：机器流指纹判定（**多数公共前缀** 开头 ≥70% = templated 信号；等距间隔 = schedule 信号；双信号 high / 单信号 low），挂 autoPropose 前——告警/CI/webhook 转发不是当事人偏好，high 拦 low 只 warn；零模型零数据库，`noiseGate` 缺省关 = 老行为零变化 |
| 写侧近重复门控（v0.25.0） | `dupGate`（llm-wiki 相似度闸的词法版）：新事实 vs 同实体**现行异键**值——归一值相等 = 同件事异键（头号腐蚀）、Jaccard ≥ 阈值 = 近重，**报告不拦**（与 check 同纪律：显形是信号不是拒收）；check 动作出 duplicates 段 + `dupPreFilter` 预筛（autoPropose 进池前同值异键不重复进池，池不腐）；纯词法零向量（llm-wiki 用余弦 0.89/0.30 标定，太初缺省关 embedding 只能词法 Jaccard，阈值可回放误判数调） |
| heal 行动清单（v0.25.0） | `healReport`（llm-wiki heal 遍词法版）：reconcile 的未决行（unverifiable/superseded）× 静默窗 × 使用率合成**审阅队列**，每行给唯一动作——reaffirm（在用→pin 补证据）/ re-revise（静默或没人用→撤旧重写）/ forget（被顶旧值→可撤留痕）；「查出来 → 给动作」，只建议不裁决，执行走既有通道；remember `action=heal` 纯读 |
| supersedes 版本链（v0.25.0） | `versionChain`/`chainRowIds`（llm-wiki derived_events 纪律词法版）：跨轮改值的新行**显式指认被顶行 rowId**（只在被顶行真带 rowId 时写，旧数据零漂移）；as-of 谱系沿链行走不靠轮序猜，断链处如实报 gaps；forget `chain={entity,key}` 按整版本线撤除（逐行 revoke 各留审计） |
| PII 校验和精化（v0.26.0） | `refinePiiHits`（mnemon mask.go 的「patterns, checksums, no model」纪律）：bank_card/cn_id_card 命中先过**校验位确认**再打码——卡号走 Luhn（4242… 过、订单号 1234567890123456 不过）、大陆身份证走 GB 11643 mod-11；验不过的候选**降级放行**（订单号/时间戳不再被打码，真卡号照打）；密钥/口令类无校验位可验照旧全信（漏报一条密钥比误报一个订单号贵）。`piiRefine` 缺省关 = 老误报面一字不变 |
| 承诺程度轴（v0.26.0） | `COMMITMENTS`/`commitmentOf`/`filterRejectedClaims`（cairn claim-qualification 的 commitment 枚举词法版）：一条主张被以什么程度主张——`adopted`（已采纳，现行主张）/`considered`（仅考虑过，简报标「·仅考虑」）/`rejected`（已否决：留痕不删，但读侧摘出所有注入面——否决也是判断，绝不再当现行主张注入）。旧行无字段 = adopted（零漂移）；autoPropose 自动抽的候选在 `commitmentAxis` 开时打 considered（随口偏好 ≠ 拍板决定） |
| reconfirmation 分型（v0.26.0） | `dependencyWarnings` 把依赖失效分成两型（cairn CONTEXT.md 的 Reconfirmation Suggestion 概念）：前提**改值** = *challenge*（结论可能仍成立，动作是**重新确认**不是撤销，stale 行带 `challenge:true`）；前提**没了** = *broken*（结论失去支撑）。话术跟着分——不把「前提改了」一律当「已失效」（误杀仍成立的结论）。纯加字段（additive），旧断言面 `stale[0].current` 不动 |
| 轮迹账本（v0.27.0） | `activity`/`makeActivityRow`/`appendActivityRow`（dsh-mnemon turn activity 的宿主侧纪律）：**宿主自动记，不靠模型配合**——每轮自动注入（含零命中）+ 显式检索（taichu_recall/brief query）落 `activity.json`（观察流，FIFO 封顶 2000 行）；只记「读了什么」不判「真用了」（verdict 仍归 feedback）；`usageStats` 第二参接轮迹行，attempts 分母 = feedback ∪ activity——此前谁都不声明 feedback 分母就是残的。`activityLedger` 缺省开，关 = 零写回 v0.28 |
| `dsh-entry` | DSH 宿主插件壳：7 个 `taichu_*` 工具（remember 含 30 个动作）+ 常驻记忆纪律提示（可选装，库用户零感知） |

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

装进 DSH 宿主后自动挂 7 个工具 + 一段常驻记忆纪律提示：

| 工具 | 职责 |
|---|---|
| `taichu_index` | 来源文本块进召回索引（证据闸的原文库） |
| `taichu_remember` | 十三个动作：facts / cognition / pledge_setup / pledge_settle / **derive（推论）** / **skill（程序性记忆）** / **alias（实体别名）** / **feedback（检索反馈）** / **propose（抽取候选）** / **candidates（看待确认）** / **consolidate（巩固抽象）** / **abstractions（看抽象与候选）** / **forget（撤销/擦除）**——每条事实必须带 source+quote，quote 逐字回索引原文校验；每条认知必须带 source；`asserted` 类默认禁用 |
| `taichu_recall` | 检索 + `upto` 时点闸门，引用带出处 `source#anchor:seq` |
| `taichu_brief` | 上下文简报：世界状态 + 认知 + 欠账（超期置顶）+ 推理链残差 + 可选相关召回 |
| `taichu_entities` | 实体图（派生视图）：别名归一 + 证据共现成边，给 `turn` 看「第 N 轮的世界网络」 |
| `taichu_facts` | 结构化事实查询（只读）：按 entity/key/value 过滤 + `asOf` 时点，返回当前值或「第 N 轮时是什么样」——摘要只有 40 条上限，查具体事实用这个 |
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

节点半是 `/api/taichu/*` 的 REST，**账本写面只有一条**：`POST /candidates`（确认候选）；另有 `POST /panel-settings` 写 `<root>/settings.json` 的行为旋钮覆盖层（非账本，白名单 + 类型校验，重启 dsh 生效）；其余端点只读。安全：Host 白名单（回环）+ Origin 校验 + fence header，写端点另叠「方法白名单 405 + JSON 体 64KB 上限 413」。挂载进度会写进 `<root>/plugin-boot.json`（`apply-start` → `tools-registered` → `web-queued` → `web-registered`）：面板报 404 时先看它，一眼分清「插件没跑」「工具注册后挂了」还是「webServer 注入没回」。`webServer` 服务缺席（MCP 独立模式）时面板自动哑掉，工具照常——绝不为面板把插件挂成 pending。客户端是手写的经典脚本（React 走宿主模块表），**零构建步骤、零依赖**。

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

## 自动入账（autoAccept，v0.26.3 起默认开：下载即记忆）

候选池解决的是「自动化的收益要，治理的底线不能丢」。它有一个已知的代价：**用户不点确认，记忆就永远不会落账**——「自动记忆」在最常见的场景里（用户只想聊天，不想管流程）退化成「自动攒候选」。

所以 v0.26.3 起 **`autoAccept` 默认开**：装上插件、第一次对话开始，指令句抽出的确定性事实就会自动进同一个账本（默认 `~/.taichu`，**跨会话共享**——A 会话定的东西，B 会话自动召回得到）。不需要写任何配置。

要回到「先确认再落账」，在用户级开关里关掉即可（不用改宿主 profile）：

```json
// ~/.taichu/settings.json —— 关掉自动入账，候选进待确认池
{ "autoAccept": false }
```

无论开关状态，宿主侧确定性抽取出的 **fact 候选**都必须先过证据闸：

| 维度 | 行为 |
|---|---|
| 证据闸 | 不变。quote 必须逐字命中索引来源，验不了照样拒收 |
| 审计标记 | 每行 `origin: "auto"` + 备注「未经用户确认」——与模型主动写的 `agent` 分开可查 |
| 防刷 | 每条消息至多 `autoAcceptMaxPerMessage`（默认 2）条；同值已存在不重复写 |
| 别名 | **永不自动入账**。别名是时间线的锚，改错比不记更毒，仍走候选池 |
| 撤销 | 与普通事实同一条通道：`forget`（revoke/redact/purge），留审计 |
| PII / 自指令 | 与抽取同口径，命中即跳过或不入账 |

为什么仍然保留证据闸而不是「干脆全自动」：自动入账的成本不是写错一条，而是**时间线被污染后，时点重放和审计一起失真**——那正是这套系统唯一不可替换的东西。所以「不确认」只放行「可验证的确定性抽取」，不放弃「可验证」。

配置：`autoAccept`（v0.26.3 起默认 `true`）、`autoAcceptMaxPerMessage`（默认 2）。`<root>/settings.json` 会浅合并覆盖插件配置（坏文件忽略、不阻断挂载）。

隐私边界：账本、索引、候选池全部落在本机 `<root>`（默认 `~/.taichu`），不联网、不上传；embedding 与语义抽取都是显式 opt-in。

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

## 账本时间线口径与跨会话轮号（v0.12.0）

这一版修的是「单测全绿、跨会话翻车」的一类问题——全都属于**时点口径不一致**：

- **跨会话轮号翻译**：模型传的 `turn` 是「本会话第几轮」，每个新会话都从 1 重新数；账本却必须是一条全局单调的时间线。不做翻译时，第 2 个会话的第 1 轮永远小于第 1 个会话的第 300 轮，最新值取 turn 最大 → **用户今天改的口径在任何读数路径上都不生效**（而且不报错）。现在会话首次写入时把账本当前 `lastTurn` 记为该会话的 base，此后 `账本轮号 = base + 会话轮号`；`dueTurn` 同基准平移（相对期限不变），返回值里 `turn` 是账本轮号、`sessionTurn` 是模型传的值。**读路径同基准翻译**（`taichu_brief` / `taichu_entities` / `taichu_deliberate` / `taichu_facts` 的 `turn` `asOf`），否则会话轮号拿去比 `dueTurn` / 做 as-of 会整体错位。会话内补录仍标 `backfilled`，`strictTurns` 仍拒收。
- **判定按时间线，不按数组尾**：`applyFactUpdates` / `applyFactTransition` 的「同锚改值拒绝」和「同值幂等跳过」改用 `latestFactRows(upTo: turn)`。原来用数组尾，补录一行之后：① 同锚改值拦不住；② 合法状态变更会被误判成重复值静默丢弃。
- **父承诺的计算态接进读数**：`parentPledgeStatus` 算出 `fulfilled` 之后，`pledgesDigest` / `overduePledges` 不再把它当「未结算 / 超期」顶出来；`settlePledge` 的「结算不能早于承诺」不再只在有 `dueTurn` 时才校验。
- **`taichu_facts`**：结构化事实终于有检索入口（此前只有 brief 的 40 条摘要）。entity / key / value 过滤 + `asOf` 时点，只读。
- **自动抽取的 anchor 不再靠内存计数器**：进程重启后计数器归零会用 `anchor=1` 覆盖历史块，把旧证据指向的原文换掉；现在取索引里的实际最大 anchor 兜底。

## 性能、遗忘、矛盾与巩固（v0.13.0）

这一版补四件「记忆系统该有但现在没有」的事，全部有代码强制与可复现数字。

### 性能：把「读全量重写」的常数项拿掉

`npm run bench:perf` 是可复现的数字（1 万行账本 / 1 万块索引 / 1 万条 128 维向量，本机实测）：

| 路径 | 改前 | 改后 | 做法 |
| --- | --- | --- | --- |
| 读账本（1 万行，100 次平均） | 6.5ms | 0.06ms | 进程内解析缓存，键 `(mtimeMs, size)`——任何写者落盘后 stat 必变；写后回填，坏结果不进缓存 |
| 批量写 100 条事实 | 每条重扫全账 O(N·M) | 一次快照 + 增量更新 O(N)（1 万条 460ms） | `applyFactUpdates` 只建一次 `latestFactRows`，新行直接顶替该键快照 |
| 1 万块建索引 | 15.5s | 0.11s | 索引库 WAL+NORMAL、整批一个事务、新增块不再白跑一次 FTS5 全表 DELETE |
| 向量全表扫描（1 万×128） | 每次重算两边模长 | 冷 16ms / 热 13ms | 模长入库（`vectors.norm`）+ 有界解码缓存；重复查询不再读 BLOB。零依赖不做 ANN，测量口径写进脚本 |

满账本单条写入仍要 ~8ms（读 1 万行 + 写回 1 万行是 JSON 行日志的固有成本）；行数再上一个量级就切 SQLite 引擎（见下）。

**规模化体检（v0.14.0）**：`storageAdvice(root)` 把「该不该切」变成可复现的判断——行数最大账本 ≥ 1 万（bench-perf 实测分界线，阈值可配）且当前是 JSON 引擎时给出 `suggested: true` 与迁移命令提示；Web 面板总览的 `storage` 字段同口径展示。只给建议，不动文件：迁移仍由人显式跑 `npm run migrate:sqlite`（破坏性操作由人发起，与 forget 同一纪律）。

### 遗忘曲线：只影响注意力，不删账

`lib/decay.js`：新近度 `2^(-Δt/半衰期)`，注意力 = `0.5 × 重要度 + 0.5 × 新近度`。

- **重要的事老而不忘**：重要度 100 的旧事实可以排在默认重要度的新事实前面；
- **简报**：事实段按注意力排序，超预算先砍权重低的；休眠（久未变更且不重要）只计数显形——`（其中 M 条休眠：账不删，只是排在后面）`；
- **召回**：给 `turn` 时按块 anchor 距最新 anchor 的远近乘新近度（anchor 是索引侧序号，只做相对新近度；时点判定仍归 `upto`）；
- **可关**：`decayHalfLifeTurns`（默认 100，0 = 关闭）；不给 `turn` / 不传 `currentTurn` 时行为与旧版一致。

### 矛盾检测：同时相信两件互斥的事，比忘记更危险

`lib/conflicts.js` 用确定性规则检出四类矛盾，只进 `taichu_brief`（硬告警段）与 `taichu_deliberate`（与动作相关时告警），**只读不写账**：

| 类型 | 判据 | 怎么修 |
| --- | --- | --- |
| `alias-split` | 同一别名先后指向不同规范名 | 统一规范名（`replace=true` 会留痕）或撤销旧映射 |
| `derivation-vs-fact` | 推论结论与同键事实取值不一致（按 as-of） | 前提过期 → 重推；事实错 → 改账 |
| `duplicate-entity` | 两个实体在 ≥2 个键上取值完全一致 | 登记别名合并时间线 |
| `near-duplicate-entity` | 实体名只差空白/大小写 | 登记别名，别让时间线分叉 |

`taichu_brief` 的返回多一个 `conflicts` 计数；矛盾本身不进召回——它是「账本的账」，不是世界知识。

### 巩固/抽象：episodic → semantic，但必须挂前提

`lib/consolidate.js` + 新账本 `abstractions.json`（`taichu_remember action=consolidate` / `abstractions`）：

- **确定性候选**（零模型）：同键变更 ≥3 次 → `pattern`；实体有 ≥3 个键 → `summary`。候选只是「这里值得归纳」的信号；
- **提交强制**：`kind`（summary / pattern / preference）、`text`、`covers`（前提的账本 rowId，不能为空）、`evidence`（逐字引文，与 facts 同一证据闸）；**禁未来前提**（cover 行的 turn 必须 ≤ 提交轮号）；
- **前提失效代码判定**：cover 行被改值 → `stale`；被撤销/擦除后不可见 → `broken`；简报把失效抽象放硬告警位，不静默当真；
- **抽象不是事实**：简报单独一段「巩固（由多条事实归纳，非事实本身）」，标注归纳自几条前提；`forget target=abstractions` 可撤销。

## 语义层、端到端评测与共享同步（v0.14.0）

这三块补的是「语义智能层」——太初刻意不做的部分（抽取、归纳、质量、规模、跨机）。全部守同一条红线：**LLM 只负责「捞得准 / 概括得好 / 判得对」，治理闸门（证据、前提、时点、可撤销）一行不放宽**。默认全关，纯库用户零感知、零出网。

### 语义层：LLM 接回来，但不进账本（opt-in）

`lib/llm.js` + `lib/semantic-extract.js` + `lib/consolidate-llm.js`，配置 `llmEnabled`（默认 `false`）：

- **语义抽取**（`taichu_remember action=propose_llm`）：把原文交给 LLM 捞 facts / 别名候选，产物与确定性 `auto-propose` 同一通道——进 pending 池、逐字过证据闸、等人 `accept`。LLM 编的 quote 过不了闸就被丢，「捞得更多」不等于「绕过闸」。
- **巩固拟稿**（`taichu_remember action=draft_abstractions`）：把确定性候选交给 LLM 拟一句话结论 + 归纳类型。`covers` / `evidence` **由代码从候选与事实行确定性绑定**——模型只能决定「怎么概括」，不能决定「依据什么概括」；产物是 `action=consolidate` 的输入，仍走 `applyAbstractions` 完整闸（禁未来前提、前提失效判 stale）。
- **自动语义抽取**（`autoProposeSemantic`，默认关）：确定性抽取捞不满 `maxPerMessage` 时，LLM 把同一句原文再捞一遍补额，过同一证据闸。
- 出网纪律与 embedding 同一口径：不配 `llmBaseUrl` / `llmModel` 永不参与，静默外发 = 背叛；失败一律降级确定性路径并如实报 `reason`。

### 端到端评测：量「答案到没送到材料里」

`lib/eval-e2e.js` + `scripts/e2e-eval.mjs`（`npm run e2e-eval`）：

- 检索层（LongMemEval）只证明「找不找得回来」，证明不了「记忆最终有没有帮上忙」。e2e 口径：**给定记忆系统送进上下文的材料（简报 + 召回块全文），期望答案要素在不在材料里**——在，闭环把该知道的送到了；不在，是预算裁掉了 / 没召回 / 时点挡错。
- 判分恒为零模型（要素归一化包含检查，与 `eval.js` 同一 `normalizeForGrade`）；LLM 裁判 opt-in（`--judge-model`），结论只作**参考列**，不改确定性数字——裁判换模型或挂了，回归不漂。
- 缺省跑自带 `test/fixtures/eval/e2e-suite.json`（材料自带，零网络零模型）；`--corpus` + `--recall-suite` 把检索题集命中当材料喂进来，量整条链。

### 共享空间同步：契约层之上的传输层（兑现 README 边界）

`lib/sync.js` + `scripts/sync.mjs`（`node scripts/sync.mjs …`）：

- space.js 定死四条契约（行内溯源 / 时间线解冲突 / 撤销归原作者 / 空间隔离靠目录），「两个目录之间的行怎么搬」一直没做。本模块只做**搬运与去重**，语义一行不动：
- **交换包** = 一批已封存的行（必须带 `author`，无主行进不了包）；接收端按**内容指纹**（规范化 JSON + author 的 sha1）记收据，重放零副作用，被篡改的包（指纹对不上）整包拒收——半包合并比整包拒更毒；
- **冲突不裁决**：追加远程行即完成合并，同实体·键新旧值由读侧时间线（ledger-core）解，传输层不替人决定「哪边对」；
- 两种传输适配器，合并逻辑同一条：文件交换目录（dropbox 语义，零依赖）与 HTTP push/pull（opt-in 出网，零依赖——Node 22+ 内置 fetch）。

## 学习闭环与 agent 循环（v0.15.0）

记忆系统停在「记住」，agent 能力才停在那。这一版把**记住 → 归纳 → 下次做得更好**做成带审计的确定性闭环，且循环是薄壳、账本是大脑。

### 学习闭环（`lib/learning.js`）

```
pledge_settle(broken)  →  taskFeedback 代码判定值得沉淀（broken 永远值得；
                            超期 fulfilled 值得；准时 fulfilled 不沉淀）
                        →  教训候选进 pending 池（不进召回/简报）
                        →  人 accept（仍逐字过证据闸——结算文本入索引做原文）
                        →  教训落 facts（entity=教训，挂结算行做 covers 前提）

同类任务开工前          →  lessonForTask 按任务目标查未消化教训 → 先查教训再动手
技能连败               →  skillLesson 统计「最近 N 次失败 M 次」→ 修正信号候选
```

三条纪律：
- **判定零模型**：什么值得沉淀由状态机+统计算出（`lessonWorthy`），LLM 只在可选拟稿环节出场；
- **教训不直落账**：产物是一等候选，走与 auto-propose 同一条候选池+证据闸+人确认通道——学习不能拆证据闸；
- **失败优先**：`broken` / `failure` 的教训排在 success 前面——「知道这条路不通」比记住一次成功更有复利（与 skills.js 的 outcome 纪律同口径）。

插件侧已接线：`taichu_remember action=pledge_settle` 违约结算时自动把教训进候选池（返回 `lesson` 字段），结算文本入索引（`source=settlement:<id>`），accept 时逐字回核；准时兑现不产候选，不制造噪声。

### agent 循环薄壳（`lib/agent-loop.js`）

| 环 | 做什么 | 复用的账本纪律 |
| --- | --- | --- |
| plan | 目标 → 父承诺 + 子任务 DAG | `makeSubPledge`（任务图挂在 pledges 下，父状态由代码算） |
| act | 到期最早的 open 子任务；决策器（opt-in）选动作，**必须命中已登记表，越权即拒** | 执行体由调用方注入，循环不绑工具框架 |
| reflect | 每步 `recordSkill`（success/failure 照记）+ `settlePledge`（单向状态机）+ `taskFeedback`（教训候选） | 循环跑完的每一步都进账本，下次同类任务先查 `lessonForTask` |
| 停步 | 父承诺 at_risk（子任务违约/超期）→ 循环不硬闯，把阻塞摆出来交人裁决 | 与 `taichu_deliberate` 的 warnings 同口径 |

`runTaskLoop` 返回全程审计 `log`（step/status/note/turn）——循环可重放，与 300 轮回放基准同一哲学。

### 任务基准（`npm run bench:task`）

学习效果不靠「感觉变聪明了」，靠**实验组/对照组差值**（零模型、确定性、可复跑）：

| 检查 | 证明什么 |
| --- | --- |
| 任务 A 首次必然在「压测」步失败（缺影子库前提） | 失败是真实发生、不是构造的 |
| 违约自动产出教训候选，accept 后落账 | 沉淀通道与真机同一条（候选池+证据闸） |
| 实验组（开工前 `lessonForTask` 查到教训 → 补前提）3/3 全过 | 教训被消费，同类任务不再重犯 |
| 对照组（不查教训）同一步再失败 1 次 | 差值可测——「没学就重犯」是可见数字 |
| 技能执行史（同名多行）uses/success 统计 | 程序性记忆的复利可见 |

改 `learning.js` / `agent-loop.js` 口径前后各跑一遍 `bench:task`，差值说话——「学习有没有效」从此不是形容词。

## 接入面、写入前防线、常设问题页与可信基准（v0.16.0）

这一版补「生态位与可信度」：让证据闸账本被任意 MCP 客户端用上、让秘密进不了账本、让定论一次 DB 读拿到、让基准数字经得起第三方过问。

### MCP stdio 接入面（`lib/mcp.js` + `scripts/mcp-server.mjs`）

```bash
node scripts/mcp-server.mjs --root ~/.taichu
# MCP 客户端：{"mcpServers":{"taichu-memory":{"command":"node","args":["<repo>/scripts/mcp-server.mjs","--root","~/.taichu"]}}}
```

7 个 `taichu_*` 工具全开，证据闸/时钟/文件锁/候选池一条通道——走 MCP 不放宽任何治理。协议层纯函数（JSON-RPC 编解码 + 工具 schema 转换 + 路由，可单测零 io）；stdio 传输手写（一行一个 JSON-RPC 消息），**零依赖红线在接入面同样守住**（不引任何 MCP SDK）。治理拒绝（证据闸/状态机/超期）是正常工具结果（`isError` 回包）——agent 看到拒绝原因，server 不崩。宿主 hook（自动召回/抽取）在 MCP 壳里不存在：显式工具面全开，自动化面由宿主自行接。

### Memory Defense：写入前防线（`lib/pii-gate.js`）

`redact.js` 管出口（注入段展示脱敏），`pii-gate` 管入口（秘密进不了账本）。纯规则零模型：高危模式表（各平台 token、AWS key、私钥、SSH key、JWT、口令赋值、CN 身份证、手机号、银行卡、邮箱），判定确定可复现零 token。三态 `piiPolicy`（默认 `off` = 与 0.15.0 行为完全一致）：`redact` 命中整体换 `[REDACTED:<pattern>]`（原文一字不留——不截半不掩码，掩码可还原），脱敏后入索引；`block` 命中整批拒收。保守策展：只收「进了账本就真危险」的高危项，低熵普通词不报（误报面太大反而没人敢开）。挂载点在 `taichu_index` 原文入口——密钥一旦进索引块，所有引用它的证据都会跟着泄露，入口拦是最硬的点。

### 常设问题页：定义一次问题，答案随账本自动刷新（`lib/pages.js`）

Hindsight 的 mental model / pages 是「定义 standing question，后台重写答案，agent 开 session 读一次 DB 拿到已定论知识」。太初用确定性纪律做同一件事，且更硬一档：**页 = 常设问题 + 确定性配方**（`facts`/`skills`/`abstractions`/`mixed` 四类，entity/keys/limit 白名单），**答案不落盘、读时现算**——账本变了答案就变，没有「后台重写任务」可以挂掉、没有「答案与账本脱节」的可能（它的答案可能落后于 bank，你的答案永远与账本同刻）。LLM 拟稿（`refreshPage`，opt-in）只改呈现不改取材：模型看到的材料就是确定性行，拟稿标 `refreshedBy:'llm'`，读侧永远把确定性行放前面。页进简报标「视图，非事实本身」（与 abstractions 同一口径）；`forget target=pages` 可撤销。

### 本地 ONNX 向量源：三档检索，本地档不出网（`lib/embedding-local.js`）

词法 FTS5（默认，永远可用）/ 本地 ONNX（`onnxruntime-node` + 本地 `.onnx` 权重，**文本不出网**，opt-in、未装自动降级词法）/ 远程 API（`embedding.js`，显式配置才出网）——三档共用 `syncVectors`/`hybridSearch`（同一 RRF 融合），换档只换 embedFn。「local-first 却要出网」的矛盾就此消掉：不配任何 API 也能拿语义召回。

### 共享同步升级：baseline + delta（`lib/sync.js`）

交换包是整行搬运——N 个成员互相同步，同一行在 N 个包里重复出现。升一档：**基线包**（全量行 + 全量指纹）一次吸收（整包 digest 进收据，幂等）；**增量包**只带基线之后的新行、必带 `baselineId`——没吸收过该基线就拒收（delta 没有基线参照会漏行）。合并/幂等/篡改拒收全复用 `applyExchange`：基线+delta 是「怎么分批发包」，不是另一套合并。与文件目录/HTTP 双适配器自由组合（基线走 HTTP 推一次，delta 走文件目录增量）。

### 基准可信度工程：held-out + 逐题落盘 + 过拟合自曝（`npm run eval:trust`）

检索分数不靠「自评都长得很漂亮」，靠可复现 + 诚实：题按 id 的 FNV-1a 哈希确定性分 dev/holdout（同一题永远同一桶），**调参只看 dev，holdout 分数是没见过的题**；`limit × minHitRatio` 网格在 dev 上选优、同参数在 holdout 报分（`overfitGap` 显式输出）；每题召回块 + 引文命中明细落 `benchmarks/results/recall-trust-<ts>.json`——commit 进仓库当复现基线（同参数重跑应逐题一致）。诚实边界写进脚本输出：holdout 小样本方差大、判分量「找没找回来」不含量问答端到端（那是 `e2e-eval` 口径）、无第三方复现背书——有条件找一个人独立跑一遍再引用数字。判分与 `recall-eval` 完全同源（块全文红线）——可信度工程只改「参数怎么选、结果给谁看」，不改「怎么判」。

## 符号化任务画布、冷热分层、导入通道与记忆金字塔（v0.17.0）

对标三个竞品的四个可借鉴点，全部落到确定性纪律上：**画布不靠 LLM 画图、留存不删账、导入不背书蒸馏、金字塔两层只聚合已落账内容**。

### 符号化任务画布（`lib/canvas.js`）

长任务里最烧 token 的不是历史记忆，是中间工具输出。`renderTaskCanvas({ rootId, pledges, skills, currentTurn, budgetChars })` 把任务 DAG + 技能执行史纯代码渲染成 Mermaid：

- **node_id = 账本 rowId**：每个节点直接就是可寻址的账本行（P3 / K1），追溯路径 = 画布 → `taichu_recall` / 账本行，不新增任何存储；
- **预算封顶**：超 `budgetChars` 砍最旧非告警节点，`dropped` 计数显形；**broken / at_risk 不可砍**（治理告警必须显形，宁可超预算不可藏违约）；
- `agent-loop` 在 at_risk 停步时随裁决返回 `canvas` + `canvasLines`（纯文本行，宿主不支持 Mermaid 也能注入）；
- `taichu_brief` 有活跃任务图时自动附画布（`briefCanvas` 默认开，视图属性标注不冒充事实）。

### 冷热分层（`lib/retention.js`）

TencentDB 的 `l0l1RetentionDays` 管的是「原文保几天再清」；太初的红线是**遗忘不删账**，所以「留存」不是删、是**降冷**：

- `retentionTurns`（默认 0 = 全热，旧行为零变化）：距语料最新 anchor 超过窗口的块判冷；
- 自动召回默认只注入热块，冷块数显形（「另有 N 条冷记忆未注入」）；
- `taichu_recall` 加 `includeCold` 参数找回冷块（垫底不丢），`coldExcluded` 显形；
- 物理删除仍只有 forget 一条通道（人发起、留审计）。

### 外部记忆导入（`lib/import.js` + `scripts/import-memory.mjs`）

Cognee 的 COGX 导入把「从旧系统搬进来」当入口；太初的纪律是**导入不是免检通道**：

```bash
node scripts/import-memory.mjs --from mem0-export.json --provider mem0 [--root DIR]
```

- 导入行进 **pending 候选池**（不进事实账本、不进召回、不进简报），`candidates.mjs accept` 才落账（accept 仍逐字过证据闸）；
- 缺 entity/key 的行**不猜**（进 unverifiable，人工补全后重导）；引文不足 4 字（含 value 占位自引）不进池、显形提示补一条能定位原文的完整短句；
- 时钟：turn 缺省 = `meta.lastTurn + 1`（补录新锚点，不伪造「当时说过」）。

### 记忆金字塔两层（`lib/pages.js` 扩配方）

v0.16.0 的 standing pages 扩到 6 配方，对标 TencentDB 的 L2 场景层 / L3 画像层：

- `scenario`：同实体各键的**当前值** + 最近改值轮次（L2 情景归并，entity 必填）；
- `persona`：实体全当前事实 + 提到该实体的**已落账**抽象（L3 跨会话画像，只聚合不新造，抽象行标注「已落账，非新造」）。

两层全程确定性：取料范围由代码执行、as-of 闸门照旧（第 N 轮看不到第 N+1 轮的值），视图属性标注照旧。

## 来源通道、多 agent 认领、检索双指标、版本冷与 sleeptime 整合（v0.18.0）

对标 agentmemory / beads / letta-code 的四个路线差异点，全部落到确定性纪律：**认领是账本行字段不是新账、版本冷不删账、整合触发器只是计时器、体检只出建议**。

### 来源通道 origin（`lib/facts.js` + 候选池 / 技能 / 导入）

agentmemory 的 origin channel 把「这条记忆是谁写的嘴」变成不可变维度。太初此前只有 evidence.source（**内容出处**），缺「**谁写的**」维度——自动抽取与人工 confirm 在账本里同形。现在：

- `applyFactUpdates` / `addCandidates` / `recordSkill` / `importFacts` 四处写入面可选打 `origin`（user 缺省 / agent / import / tool，白名单，脏值直接抛）；
- 自动抽取面（确定性规则 + LLM 语义）显式打 `origin:'agent'`；导入面恒打 `origin:'import'`；人工通道缺省不打字段（旧数据零漂移，读侧按「缺 = user」口径）；
- 与证据闸正交：证据闸管「内容出处」，origin 管「谁写的」，两把尺子各量各的。

### 多 agent 认领原语（`lib/pledges.js`）

beads 的 `bd ready` / `bd claim` 把任务图从「单会话 DAG」升到「可并发协作」。太初的 pledges 有 DAG 无认领——两个会话同时开工同一任务，账本看不出冲突。现在：

- `claimPledge(rows, id, { by, leaseTurns })`：认领是**账本行字段**（竞争者必须看到对方，必须落盘），租约（leaseTurns）到期自动失效、下一个 agent 可接管；他人活跃租约未到期 = 拒收不改账本（reason 显形）；
- `readyPledges(rows, asOf)`：可认领工作榜 = 无 open 阻塞器 + 无活跃租约 + 父链未 broken，超期置顶（先还旧账）；
- `releasePledge` 只认本人；`settlePledge` 结算自动清租约；
- `taichu_remember` 新增三个动作：`pledge_claim` / `pledge_release` / `pledge_ready`（单会话场景零行为变化）。

### 检索双指标（`lib/longeval.js`）

agentmemory 的基准口径把「够用了」与「完整了」分两行报。太初 longeval 原来只有要素命中一种判分——多必需源题上会把「召回到 1/N」当满分。现在：

- `recall@k`（any-hit：K 内至少 1 条必需源）与 `allRecall@k`（strict：全部必需源在 K 内）分列，加 `hitRatio@k`（去重后命中比，不超 1）；
- 报告显式标注「以上是检索层测量，不含摘要/改写/推理——端到端答对率看 e2e-eval」（诚实边界进报告）。

### 版本冷（`lib/retention.js`）

agentmemory 的 superseded recall hygiene 按**版本**判冷；太初 0.17.0 的 retention 按**时间**判冷。同一个键改值 10 次后，旧值按时间未必冷、按版本必然不该进默认召回。现在两口径并存：

- `markSuperseded(facts, upTo)`：组内时间线非最新的行判被顶（纯读侧标记，缺 rowId 的历史行不判——误标比漏标危险）；
- `currentOnly` / `supersededCount`：被顶行退出默认注入面，全史留在账本（与 forget 通道同一红线）。

### sleeptime 自动整合（dsh-entry，opt-in 零模型）

letta 的 dreaming 按「N 步后 / 压缩时」后台跑整合。太初用确定性计时器做同一件事，且**不碰出网面**：

- `sleeptimeEnabled`（默认关）+ `sleeptimeEvery`（缺省 4）：每次 `action=skill` 结算后计数，每 N 条自动跑一轮「`consolidationCandidates` 确定性候选 → `bindConsolidationEvidence` 零模型证据绑定 → `applyAbstractions` 完整代码闸」；
- 产物走与人工 `action=consolidate` 完全相同的通道（covers 必须已落账、禁未来前提、引文逐字回核）——**触发器只是计时器，裁决权全在闸里**；
- 计数落 `meta.sleeptime`（跨会话连续），返回里 `sleeptime` 段显形（本次整合了几条 / 未达阈值还差几条）。

### 记忆树快照指纹 + 体检（`lib/store.js` + `lib/doctor.js`）

- `snapshotDigest(root)`：全账本 + meta 的 SHA-256 联合指纹（letta 把记忆树 git 化；太初取最小子集——回滚/迁移前拍一张指纹照，「回到没改之前」从口头保证变成可核对凭证）；纯读零写，损坏账本指纹 = null 显形；
- `memoryDoctor({ facts, standingPages, candidates, abstractions })`（对标 letta /doctor）：站页挤占简报预算 / 候选池堆积 / 实体碎片化（该上 scenario 站页）/ 抽象失效堆积，只出 `[{type, detail, advice}]` 建议——与 `storageAdvice` 同口径：建议归建议，动手仍由人发起。

## 向量模型绑定、工作流交接、访问加权衰减、冷压缩、单文件胶囊与双列基准（v0.19.0）

对标 Memori / Memvid / ai-memory 的机制差异点，全部落到确定性纪律：**几何空间不混排、交接是类型化协议不是聊天记录、访问只提权不降权、压缩不删账、指纹即对账凭证**。

### 向量模型绑定（`lib/recall.js`）

Memvid 把向量索引绑定到具体模型（`set_vec_model` + `ModelMismatch`）：不同模型的向量是不同几何空间，混在一个索引里余弦数字上能算、语义上全错，**且不报任何错**。太初此前 `vectors` 表只有 `dim`——两个同维模型（都 384 维）先后用，旧向量不被作废，RRF 把两个模型的向量混排。现在：

- `syncVectors(db, fn, { model })` 把模型指纹随 `vecmeta` 落库；换模型（含「老库无指纹 = 来源不明」）→ 向量表**整体作废全量重嵌**（`modelSwitched` 显形，派生物重嵌即得）；
- `vecSearch` / `hybridSearch` 带 `model` 对账：库内模型 ≠ 查询模型 → `degraded` 显形（不静默出脏结果，词法兜底照常）；缺省 `''` = 不对账（老调用方零变化）。

### 工作流交接协议（`lib/handoff.js`）

ai-memory 的 handoff 是协议不是文档：每条交接有 owner、可被下一棒**恰好领取一次**（claim-once），接棒方看到的是「上一棒停在哪、哪些路走不通」。太初的 `pledge_claim`（v0.18.0）是任务级认领，缺工作流级移交。现在：

- `makeHandoff` 从既有账本**确定性生成**交接快照（openPledges / 超期 / at_risk / 候选数——全是既有计算态，不新造任何「记忆」）；
- `claimHandoff` 单向状态机 open → claimed（与 pledge 同纪律），第二棒再 claim 直接抛——谁接了必须说得清；
- `taichu_remember` 加 `handoff` / `handoff_claim` 动作；`taichu_brief` 置顶未领取交接（视图非事实标注照旧）。

### 访问加权衰减（`lib/decay.js`）

ai-memory 的方向性讲究：访问**只能让记忆活得更长**（安全方向，误计的代价是少衰减一点，绝不是加速遗忘），所以可默认常开。太初同一安全侧：

- `accessFactor(n) = 1 + log2(1+n)/4`（n=1 倍 1.25、n=15 倍 2.0——对数封顶，不挤垮时间衰减主序）；
- 访问数取 feedback 账本里该来源的 `verdict='used'` 命中（**被注入 ≠ 被使用**，ignored/wrong 不算）；
- `factsDigest` / `assembleBriefing` 接 `feedbackRows`：真实用过的来源衰减更慢；缺省 = 旧行为逐位一致（零变化红线）。

### 抽取式冷压缩（`lib/compact.js`）

ai-memory 的 extractive compaction：冷的注记不删，压成 durable facts。太初口径是「遗忘不删账」，所以压缩同样**不删旧值**：

- `compactSuggestions`：改值 ≥ `minRuns`（缺省 3，与 consolidate 同阈值）的键出 durable 建议（当前值 + 值域 run + runs），纯读侧只摆到台面上；
- `compactFactsToCandidates`（`action=compact toPool=true`）：建议转候选池（origin=tool），人 accept 仍过证据闸（值占位 quote 会如实报「未回核」，不背书无引文压缩）；缺省 `action=compact` 只出建议零写。

### 单文件记忆胶囊（`lib/capsule.js` + `scripts/capsule.mjs`）

Memvid 把「数据 + 索引 + 元数据」打成单文件，「没有数据库、拷走就能用」。太初一个 root = 12 本账本 + meta + index.db，备份/迁移易拷残（WAL 没收尾、meta 与账本不同刻）。现在：

- `packLedger` 把**真相层**（12 账本 + meta）打成单文件胶囊——`index.db` 是派生物**不进包**（与「索引是派生物」红线同口径，重跑 taichu_index 即得）；
- 指纹即对账凭证：SHA-256 逐账本 + 联合指纹，unpack 逐账本验，不符**整包拒收**（拷残/被改都不静默解）；
- unpack 人发起、不覆盖活账本（要合并走 sync 交换包通道，两个语义不混）；
- `npm run capsule`：`node scripts/capsule.mjs pack --root DIR [--out F]` / `unpack --from F --root DIR`。

### 基准双列：精度 + 注入成本（`lib/eval-e2e.js`）

Memori 的 LoCoMo 报告同时给 accuracy 87% 与 721 tokens/query（全上下文的 2.8%）两列——单报精度会掩盖「每次注入 2 万 token 才换到 87%」的代价。现在：

- `contextFootprint`：材料的字符数 + 启发式 token 估算（CJK=1、ASCII=0.3，**估算口径写死不冒充计费数字**）+ 全上下文比（给了 `fullContextChars` 才算，否则 null 不猜）；
- `npm run e2e-eval` 报告尾行双列：总通过率/要素命中率 与「平均每题 N 字符 ≈ M token」同报。

## 五维正交检索、可读 Markdown、技能固化、读写权限、能力健康与自然语言纠错（v0.20.0）

memU / EverOS / MemOS 三个仓库可借鉴的六面，全落纯函数内核、缺省零行为变化。

### 五维正交检索（`lib/recall.js`）

EverOS 把记忆切成 user/agent/app/project/session 正交维度，太初此前只有目录级隔离（space.js：一个空间 = 一个 root），共享同一 root 的多用户/多 agent 没有库内切面。现在：

- 写侧 `scopeTag({user,agent,app,project,session})` 把维度按固定序标进块 `label`（值内空白归一为 `_`）；
- 读侧 `searchChunks(db, q, { scope })` 命中后**整 token 精确匹配**——`project:alpha` 不撞 `project:alpha2`，缺维不限制；
- 没打标的块在维度检索下不可见（宁少勿混）；**缺省不传 scope = 全量，零行为变化**。

### 人类可读 Markdown 导出（`lib/ledger-md.js` + `scripts/export-md.mjs`）

EverOS/memU 强调「可读真相源」。太初账本是 JSON 行日志（机器可重放），人不能直接 grep/diff/git 版本化。现在：

- `factsToMarkdown`/`skillsToMarkdown`/`pledgesToMarkdown`/`ledgerToMarkdown` 确定性渲染（同账本同参数逐字节稳定，可 git blame）；
- **纯读侧视图**：改 .md 不回写账本（要改走事实/forget 通道），与「站页是派生物不落答案」同红线；
- `npm run export-md`：`node scripts/export-md.mjs [--root DIR] [--out F] [--sections …] [--upto N]`。

### 技能固化阶梯（`lib/skills.js`）

MemOS 分 L1 trace → L2 policy → 结晶技能。太初的 skills 此前是扁平执行史（同名多行），缺「执行得够多且成够高 → 该固化」的分层。现在：

- `crystallizableSkills(skills, { minUses=3, minSuccessRate=0.5 })` 纯读侧出「可固化」建议（advice 文案），**只出建议不自动跳层**——给技能行标 durable / 抽象成世界知识是人的裁决；
- 判据是纯计数（uses/successCount 账本统计），零模型，不靠 LLM 判「值不值得留」。

### 读写权限分离（`lib/sync.js`）

MemOS 的 writable_cube_ids / readable_cube_ids：太初交换包此前是对等搬运，多 agent 共享缺「我对 A 只读、对 B 可写」的权限面。现在：

- `buildExchange`/`buildBaseline`/`buildDelta` 可选带 `grants={readBy,writeBy}`（`'*'` 通配）；
- 接收侧 `applyExchange`/`absorbBaseline`/`absorbDelta` 传 `as`（本端身份）做**写侧校验**——受管包 `writeBy` 不含本端整包拒收（可读不可写：要写你自己的 cube，别写进对方）；
- `checkGrants` 纯函数；**缺省 grants（老包）= 对等全开，零变化**——不破坏现有共享空间语义。

### 能力健康报告（`lib/web.js`）

EverOS/MemOS 的 fail-loud：embedding 没配好时混合检索悄悄退词法，调用方拿到「看着正常」的结果却不知向量侧缺席。现在：

- `capabilityHealth({ indexInfo, embeddingModel, embeddingEnabled })` 纯函数逐项判 index/lexical/hybrid「配齐没有/为什么/怎么修」（含模型对账：查询模型 ≠ 库内绑定 → 判不可用，换模型余弦无意义）；
- `GET /capabilities` 恒 200 出报告（健康报告本身不该 4xx，缺能力体现在 `caps` 里）；
- `GET /recall?expect=hybrid` 显式要混合但没配/模型不符 → **422 + CAPABILITY_UNAVAILABLE 明示不静默退词法**；缺省不传 `expect` 保持旧静默降级，零变化。

### 自然语言纠错（`lib/nl-correct.js`）

memU 让用户一句「你记错了，X 其实是 Y」定位并纠正记忆。太初借交互形态、守自家红线——**NL 是意图，逐字引文才是证据**：

- `nlCorrection({ facts, entity, key, value, evidence })` 按 `entity+key` 词法精确定位旧账（多条取最新），缺引文 fail-loud（「转述不算证据，补一句来源原话」）；
- 产物是可交候选池的纠错候选（`origin=user`，审计注记固化「原值→新值 + 定位行号」），人 `accept` 才改账（仍过证据闸）；新旧同值 = 幂等不入池（你记的就是对的）；
- `taichu_remember` 加 `correct` 动作（第 24 个动作），`corrections` 参数批量提。

## ACT-R 激活值、配额遗忘计划、硬约束、写前冲突显形、反思通道与 compact 溯源（v0.21.0）

memU / EverOS / MemoryBear 之外，本轮吃透了 **MemoryBear**（5000+ 文件的多租户记忆 SaaS）与 **Trail-code / engram**（coding-agent 记忆层）。可借鉴的六面全落纯函数内核，缺省零行为变化：

### ACT-R 统一记忆激活值（`lib/decay.js`）

MemoryBear 的遗忘引擎用 ACT-R 认知架构把**最近度 + 完整访问史 + 重要度**熔进一个激活值，且有 offset 保底项——「老而不忘」有数学落点，不是调参玄学。太初此前 decay 只有「最后一次变更」的新近度 + 访问次数对数提权（两件独立的事）。现在：

- `actrActivation(row, accessHistoryTurns, currentTurn, { offset=0.1, decayConstant=0.5, lambda=0.3, pinned })`：`R = offset + (1-offset)·exp(-λt / Σ I·t_k^(-d))`——越久没碰越靠近 offset 地板（不降到 0）；被反复真实访问的行激活更高（安全方向：常用记忆活得更长）；
- `accessHistoryTurns` 从 feedback 账本取真实 used 命中轮次（ignored/wrong 不算访问，同轮多 hit 记一次）——零模型、轮号制不读时钟；
- **opt-in 缺省关闭**：调用方不传 = 行为与 0.20.x 完全一致。

### 配额制遗忘计划（`lib/forget-plan.js`）

MemoryBear 的遗忘是配额制收敛（给核心池一个 memory_limit，挑超配额行软删 + 审计）。太初红线下的落法：

- `forgetPlan(facts, { currentTurn, memoryLimit, batchSize, entityProtection, feedbackRows })` 出**计划**不落账——「若要收敛到配额，该撤哪些行（弱 ACT-R 激活优先）+ 为什么」；执行走既有 `forget`（revoke 软删 = 撤销账本行，留审计），物理删除仍只有那条路；
- 三层保护：**pinned 行永不进计划**；枢纽实体（键数 ≥ 阈值）整实体不动；收不满时 `overQuota` 如实报「保护行占了名额」，不假装凑齐；
- `action=forget-plan`：缺省只出激活值排序（体检不动手），给了 `memoryLimit` 才出收敛计划。

### 硬约束 / 永久标记（`lib/facts.js`）

Trail-code 的 always-follow（「agent 被要求违反时必须停下来、指名这条和它的 author」）+ MemoryBear 的 permanent marking：

- fact 加 `hard` 位：跨轮覆盖 hard 事实**必须带 ≥4 字 `overrideNote`**（改铁律可以，悄悄绕不行）；改动固化 `hardOverride={of, note}` 审计；同锚改值拒绝纪律 hard 不豁免；
- fact 加 `pinned` 位：ACT-R 激活恒 1（不吃衰减）+ 永不进遗忘计划；
- 只存显式 `true`（缺省不写字段，旧数据零漂移）；同值幂等跳过的唯一例外 = 不改值只升级 hard/pinned 标记（铁律可后补）。

### 写前冲突显形（`lib/facts.js` + `action=check`）

engram 的 conflict surfacing（写入当时就把库里矛盾行端出来给 agent 判）+ Trail-code 的 trail check（冲突引用带「谁·何时·为什么」）：

- `surfaceConflicts(facts, { entity, key, value })` 纯读扫账本：`conflicts` = 会被本条顶掉的同键现行行（带 origin/note/turn/hard/pinned/importance）；`related` = 同实体其他键 + 同键其他实体（「这实体还知道这些」）；
- `action=facts` 返回加 `surfaces`（加法字段，缺省零变化）；`action=check` 写前批量核查（纯读，账本一字不动，不拦写）——agent 看完再决定该不该写、覆盖 hard 要不要带理由。

### 确定性反思通道（`lib/conflicts.js`）

MemoryBear 反思引擎 Layer2 的离线巡检：把矛盾检测从「只读告警」升级成**可行动的候选**：

- `reflectionCandidates(detectConflicts 的产物)`：alias-split（别名先后指向多规范名）/ 近重复实体（只差空白大小写，取干净形做 canonical）→ 确定性归一别名候选进候选池（人 confirm 才落账，产物仍过证据闸）；推论过期 / 疑似同实体合并出 `reviews` 文本**不入池**（语义裁决不归代码）；
- 挂进 sleeptime：`sleeptimeReflect`（缺省关，与 sleeptime 同一 opt-in 纪律）——技能结算触发巩固轮时顺带一轮矛盾巡检，候选进池不自动落账。

### compact 建议带 covers（`lib/compact.js`）

MemoryBear 的低价值节点融合保留溯源：`compactSuggestions` 每条建议增 `covers` = 被压掉的旧行 rowId 清单——压缩产物从此接进既有抽象前提追踪（covers 行被改值/撤销 → 代码显形「这条压缩结论的依据动过了」）；缺 rowId 的旧行如实不挂（误挂比漏挂危险）；候选 note 固化 `covers=N` 计数。

## 来源信任封顶、双时钟、拒绝封锁、跨会话挖偏好、自指令隔离与 kind 生命周期（v0.22.0）

本轮吃透了 **sleep**（零依赖的记忆生命周期工具：T0 捕获 → T1 暂存 → T2 永久，人批才永久）与 **Zep / supermemory**（托管引擎，只取概念不搬引擎）。十一面全落纯函数内核，缺省零行为变化：

### 来源信任封顶（`lib/trust.js`）

sleep safety 的第三条闸：**一条记录永远不可能比它的来源更可信**。太初此前有 origin（谁写的）但没有「信任被出处封顶」——一条 agent 抽取的行理论上能被打上高置信度，信任通胀。现在：

- `capTrust(origin, requested)`：user→verified、agent/tool→observed、import→speculative（外部黑箱蒸馏不背书），请求超上限**降回并如实报 `capped`**（审计点，不静默降）；未知出处 fail-closed 到地板；
- `rowTrust` 只读介入行上**已声明**的 trust（未声明 = 不排序，零变化）；候选池 `trust` 字段透传（autoPropose 的 agent 产出落 observed）。

### 双时钟 + 有效区间（`lib/facts.js`）

sleep 的 ts/event_at + Zep 的 bi-temporal valid 区间：

- fact 可选 `eventAt`——记录明说了「事情发生在第 N 轮」才写（补录「上周定的」= turn 当前、eventAt 更早）；`adjudicateByEvent` 矛盾裁决按**事件时**排（sleep：补录的旧状态不当成更新的断言喂回去），缺钟保守排前不猜；
- 可选 `validUntil`——显式失效轮号，**失效不删**（行仍在账本、as-of 重放可见，`isExpired` 纯判定供读侧标「已过期」）；
- 都只写显式字段（缺省零漂移）；`action=facts` 透传。

### 候选池拒绝封锁（`lib/candidates.js`）

sleep 的 refused_collision：被拒想法不能靠挪个文件就当新条目回来。`addCandidates` 的 `suppressed`——同内容人**拒过**（池里有 rejected 审计行）的提案不再入池；内容改一字符 = 新事实正常入池；`suppressRejected=false` 回老行为；拦下如实报「谁挡的/匹配了哪条」。

### 无模型跨会话挖偏好（`lib/mine.js`）

sleep mine.py 的确定性版：一条持续性指令（信号词：always/一律/never/prefer…）在 **≥2 个不相关会话**出现 = 最便宜证据说是长期偏好而非一次语境（单会话重复不算——跨会话才是）。输出当事人**原话**（不转述）、trust=observed（重复≠确认，确认是人的动作）；零模型，网络不可达的夜里也照跑。`recurringToProposals` 转候选，人 confirm 才落账。

### 自指令隔离（`lib/mine.js`）

sleep 的「机器生成的提示不能冒充 user 出处」：`isSelfInstruction` 认**开头锚定的强标记**（系统自身产出前缀 / 注入口令 / `<instructions>` 形状），正文里只是引用了标记的项目笔记不算（宁可漏不误伤真指令）。`selfIsolation` 三态挂在自动抽取候选闸上：**off（缺省零变化）/ report（标不拦）/ quarantine（拦 + warn）**。

### kind 感知生命周期 + 停摆队列三问（`lib/decay.js` + `lib/doctor.js`）

sleep 的 KIND_LIFETIME：一条事实「安静多久算异常」按 kind 分——fact 短窗（重学便宜）、preference 长窗（关于人的陈述、人慢）、warning 最长（没人碰很久后仍成立），**每个数字的理由随表走**（防后人改回去）。太初落法（与「遗忘不删账」同红线）：

- `quietWindow` 纯读点名（stale/unused 两种静默 + keep 窗口豁免），**不 drop 不 demote**；
- `stalledQueueFindings` 把久静候选拆成**三个不同事实**——没人再学 / 从没被服务 / 塞过≥2次却没人理（各配一个动作：confirm·keep / 批量 reject / 裁决不等待），全 report-only 进 `memoryDoctor`；人显式 keep 的候选三问静默（停摆期本身要可表达）。

### 小件（纯函数内核 + 专测）

- **断言+指针注入**（`indexedHit`/`headClaim`，sleep 的 indexed-by-default）：长观察注入「开头断言 + 取全文指针」（按句界回退不截半句），缺全文退 snippet，`showFull` 等价 --full；
- **选择性归档**（`selectiveArchive`，sleep 的 selective-archive）：一轮压缩只归档**真出了建议的键**的旧行，未消费键原样留缓冲——半程不排空、不重读已归档，报告数可对账；
- **诚实回放 + 体检卫生**（`replayVerdict`/`healthHygiene`）：A/B 两臂 prompt 相同 → 报「measured nothing」不冒充无差异；「最后变更」≠「最后体检」，跳过留痕 + 连续计数——静默没跑不能装成健康库。

## 实体链接检索路、可解释检索与时点感知（v0.23.0）

mem0（April 2026 新算法）的第三检索信号是**实体匹配**——「entities are extracted, embedded, and linked across memories for retrieval boosting」；MCP 官方 memory server 同款：「pull observations along entities」；agentdb 把检索结果做成**特征归因**（explain_recall）；mem0 的 temporal reasoning = 按时点选对那个 dated instance。太初现状是「词法 + 向量」两路 RRF，检索路对 entity/alias **零引用**：查「用户的部署环境」，若块正文没写「用户」二字，账本里躺着的 用户·env 事实（别名 user 归一）够不着。三路全缺省关，开一条不影响老行为：

### P0 实体链接检索路（`entity-lane.js`，纯函数零模型）

- **命中口径**（`queryEntities`）：查询词扫过别名账本**双向**——带规范名（canonical）或带别名（alias，经 `resolveEntity` 归一）都算命中，`via` 字段留审计边（从哪条边进来的）；纯词法，不做语义猜测；
- **候选**（`entityLane`）：命中实体 → `latestFactRows` 取**现行**事实 → 打成第三路候选（`source:'ledger'`、`anchor:-1`、snippet = 事实原文「实体·键 = 值（第N轮）」）。候选是**账本行 + 出处**，不新造内容——派生路不冒充事实（与站页同红线）；
- **融合**（`hybridSearch` 升级三路 RRF）：词法榜 + 向量榜 + 实体榜一起 `fuseRanks`。**不依赖向量**——embedding 关闭、查询向量降级、甚至无向量时，实体路照样进榜（「查 user 命中 用户·env」在纯词法模式下成立）；
- **零变化**：`entityLane=false`（缺省）= `entHits` 为空，`hybridSearch` 原样回落老两路；`upTo` as-of 闸门对实体路照常生效（账本行也认时点）。

### P1 可解释检索（`explain` / `renderHitsExplain`，agentdb explain_recall 同构）

- `hybridSearch({ explain: true })` 给每条 hit 打 `contrib: ['lexical'|'vector'|'entity']`——**哪几路把它顶上的**，多路共振的候选排前是 RRF 的必然，现在可指认；
- `renderHitsExplain` 把 hit 渲染成「…（命中 0.62）：摘录［lexical+entity］」——人/模型读榜时不必靠猜「这条怎么来的」；
- 纯标注：不改账、不删行、不影响排序（contrib 只标不改）；`explain` 缺省关 = 老 hit 无 `contrib` 字段（宿主 JSON 校验零变化）；
- dsh 壳：`explainRecall: true` 时 `taichu_recall` 的 rendered 走 `renderHitsExplain`（脱敏/注入帽照旧）。

### P2 时点感知（`temporalIntent` / `temporalEntityLane`，纯词法触发词）

- mem0 的 temporal reasoning（「给 current/past/upcoming 选对那个 dated instance」）在零模型纪律下的落点：**不做意图分类，只认词法触发词**——「之前/上周/上轮/前几轮/当时/以前/第 N 轮」→ `past`（带数字 = 那个轮号，不带 = 调用方给最近 as-of）；「现在/当前/此刻/目前」→ `now`（现行值）；
- 认不出 = `none` → 实体路走缺省（全量，零变化）；`temporalLane=false`（缺省）= 本模块一行不跑；
- 为什么不做意图分类：偏模型味，越线；词法触发词是可判定、可审计的——「我认了这个词」比「模型觉得你在问过去」干净。

### 接线（dsh-entry）

- `doSearch` 统一入口接实体路：`entityLane` 开时每次检索先解查询里的实体，账本行并进 RRF；`temporalLane` 开时走 `temporalEntityLane`（`upTo` 缺省回调用方的 as-of）；
- `anchor=-1` 豁免两处：冷热分层（`isCold` 对负锚恒热）与反馈衰减（`rerankWithFeedback` 不做新近度衰减）——账本行没有索引锚，衰减不适用；
- 检索反馈重排对实体路来源（`source='ledger'`）照常吃 used/ignored/wrong 分（同一 sourceScores 表），实体路候选被反复误用同样会被压——**不特判**。

### 验证

- `test/entity-lane.test.mjs`（6 例）：queryEntities 双向命中 + entityLane 现行/as-of + temporalIntent 触发词 + temporalEntityLane 三态 + hybridSearch 三路 RRF（老调用零变化 + explain 打标）+ renderHitsExplain 新老格式；
- `test/dsh-v23.test.mjs`（4 例）：dsh 壳三开关缺省零变化 + 开 = ledger 行进 taichu_recall + retention 冷判定豁免。

## 读侧 Reconcile、topN 使用口径、显式过时与纯规则噪声闸（v0.24.0）

dsh-prime-memory（同宿主竞品插件）的核对器把「落账后的记忆」拿到来源原文面前回核，三条纪律值得搬：**证据缺失一律 unverifiable、永不判冲突**（它实测 85/391 会话已归档、21 个日志真丢了，把「读不到」当「没谈过」会批量误判——假阳性会驱动人去修正一条本来正确的记忆）；**引文必须真的出现在证据里**（反幻觉闸门）；**核对器绝不写账**。它的召回统计口径同样干净：进 topN 才算 used（attempts ≠ used），人打 -1 分 = 显式声明过时。honcho 的 organizer 则是**纯规则零模型**的噪声判定（「no database and no model calls，server 和 benchmark 跑同一套规则」）。太初现状：写侧 verifyEvidence 只管「写的时候证据在不在」，落账后没有回核通道；使用率只有条目级访问加权（v0.18），没有「进榜才算尝试」的口径；autoPropose 对机器流（告警/CI/webhook 转发）不设防。三块全缺省关：

### P0 读侧 reconcile（`reconcile.js`，纯函数零模型）

- **三态判定**（`reconcileFacts`）：逐 entity·key 竞逐族回核——`supported`（现行行 + 引文回核通过；asserted 行有声明即 supported，不猜）、`superseded`（被同键更晚值顶掉的旧行：账本内部的冲突是词法可见的，顶掉即失效，**是历史不是错**，留痕不删）、`unverifiable`（引文核不上/语料不可得/证据太短——一律降级，**永不反向判冲突**）；
- **引文落地闸**（`quoteGrounded`）：quote 空白归一后必须真出现在来源语料里，<4 字无证明力（与写侧 `normEvidence` 同一归一，两侧可比）；
- **as-of 语义**：`upTo` 时点下未来的行不进竞逐族（第 N 轮的世界模型里没有 N+1 轮才写下的行——把「还没发生」判成「被顶掉」是伪冲突）；
- **只读边界**（与 prime 核对器同硬约束）：模块绝不写账、绝不撤销——判定只进报告，要撤走 forget（revoke 审计 + 人确认）通道；
- 接线：remember `action=reconcile`（恒可用，无需开关——纯读不写没有行为面），corpus 自动从索引按来源聚合（`sourceCorpus`），来源不在索引 = 该来源行判 unverifiable（不猜语料）。

### P1 topN 使用口径 + 显式过时声明（`usage.js`，零新文件零新管道）

- **使用率口径**（`usageStats`）：一轮 feedback 行 = 一次召回轮的评估——**进榜 = 一次 attempt，判 used 才是一次使用**，`rate = used/attempts`。「召回了但没人用」是遗忘前兆，与「没被召回到」是两个不同事实，混在一个计数里两边都看不见；
- **显式过时**（`obsolete` verdict + `target:{entity,key}`）：人声明「某条记忆过时了」只写 feedback 账本——prime 的 sidecar 纪律（观察值是**关于**记忆的记录，不写进记忆本体，防快照哈希漂移）；`makeFeedbackRow` 拒收缺 target 的泛泛声明（没有执行对象）；
- **撤除队首**：`forgetPlan({ obsoleteFirst })` 把被指认的键排在弱激活序之前（pinned/枢纽保护仍不豁免）——**无 obsolete 行时排序键空集，与 0.23.x 逐位一致**；老 verdict（used/ignored/wrong）在 `sourceScores` 里零感知；
- 接线：remember `action=usage`（纯读，空表如实报空）、`action=obsolete`（写 feedback 留痕，键不在现行事实里如实拒收不猜）。

### P2 纯规则噪声闸（`noise.js`，honcho organizer 形态）

- **templated 信号**（`templatedSignal`）：≥70% 消息的**多数公共前缀**同构 = 机器流指纹（告警「Alert:…」/CI「Comment on…」/webhook 固定开头；数字/URL/路径/代码被 `messageSkeleton` 抠空后再判——变量位不影响前缀同构）。前缀多长由数据定（2~16 字内枚举支持率最高的），不预设长度；
- **schedule 信号**（`scheduleSignal`）：≥5 条消息的间隔全部落在均值 ±10% 内 = 机器节奏（没有时间戳就如实不判，不猜）;
- **置信度分档**（`isNoisyStream`，honcho 的 high/low 口径）：双信号 high、单信号 low——**flag 成本高于漏判**，所以只有 high 拦（不进 autoPropose + warn 留痕），low 只 warn 不拦；
- 缺省 `noiseGate=false` = autoPropose 老行为零变化；消息流缓冲纯内存（每会话 20 条），会话弃置随 autoPropose 一起清（不留泄漏）。

### 验证

- `test/reconcile-usage-noise.test.mjs`（11 例）：三态判定 + 引文闸 + as-of + usageStats 口径 + obsolete 指认 + forgetPlan 队首 + sourceScores 零感知 + 噪声闸三信号分档；
- `test/dsh-v24.test.mjs`（3 例）：reconcile 纯读（账本逐字节未动）/ usage 空表与 50% 口径 / obsolete 真键落痕 + 幽灵键拒收 + facts 留痕不删。

## 写侧近重复门控、Heal 行动清单与 Supersedes 版本链（v0.25.0）

llm-wiki（Karpathy LLM Wiki 范式的工程实现）的主张是：**RAG 每次查询重读原始 chunk，知识不沉淀；Wiki 范式让 LLM 把 episodic 事件蒸馏成 durable facts，知识只增不重算**。它的「积累而不腐化」靠五根支柱：事件可弃而引文随行（quote 活过 event 的 prune）、**LLM-free 相似度门控挡重复**（新候选先对 top-k 邻居算余弦——≥0.89 且标题 Jaccard 达标 = NOOP 不写、<0.30 = ADD、中间带才付一次 LLM 裁决；阈值是对 36 个 supersession 场景标定出来的 0/36 误判）、**heal 修复遍**（查矛盾/降级 stale/标 obsolete——每条判定落到一个动作）、draft 生命周期（核不上不拒收、降级留痕可救）、合并溯源（`derived_events` 记下 UPDATE/SUPERSEDE 还用了哪些事件，`forget({eventId})` 能级联命中）。

太初现状：候选池人审批（≈ human-approved）、trust 封顶（≈ source_type 信任层）、v0.24 reconcile（≈ heal 的回核半边）、compact `covers`（≈ 合并溯源半边）都有同物。缺口是三处——写侧没有事实级近重复闸（`用户·env=EKS` vs `用户·部署环境=EKS` 是同件事两个键，账本只会越写越肿）、reconcile 报出 unverifiable 后没有下一步（人看完不知道该干嘛）、跨轮改值不记「顶掉了谁」（forget 一版不带走全版本线，as-of 谱系断链）。三块全词法零模型，缺省零变化：

### P0 写侧近重复门控（`dup-gate.js`，报告不拦）

- **比的是同实体不同键**：同键同值 = 幂等、同键异值 = 改值（归 `surfaceConflicts`），都不是「近重」；异键装同一件事才是腐蚀源（`detectConflicts` 管实体名近重/分裂，管不到值近重）；
- **词法 Jaccard**（llm-wiki 的余弦阈值词法版）：值的归一 char-bigram token 集算相似度——`≥0.85` 近重、`[0.5, 0.85)` 疑似相关；纯词法（缺省关 embedding 的纪律下向量相似度越线），阈值可拿自家账本回放误判数标定（llm-wiki 同法），不猜；
- **报告不拦**（与 check 同纪律）：门控只显形不拒收——拦写是 agent/人的裁决。挂点：`action=check` 出 `duplicates`/`nearDup`/`relatedValues` 段；`dupPreFilter` 开时 autoPropose 进池前预筛（同值异键不重复进池，池不腐，warn 指明已有键）。

### P1 heal 行动清单（`heal-report.js`，「查出来 → 给动作」）

- **合流三信号**：reconcile 的未决行（unverifiable/superseded）× 静默窗（quietWindow）× 使用率（usageStats）→ 一个**审阅队列**，每行唯一动作：
  - `reaffirm`：现行值核不上但仍在用 → 重新确认（pin + 补新证据），别撤一个还在用的值；
  - `re-revise`：静默超窗或来源使用率为 0 且核不上 → 撤旧值重写（forget + 重新落账）；
  - `forget`：被顶旧值 → 可撤（配额紧时），默认留痕不删（as-of 重放仍可见）；
- supported（全通过）不入队——heal 是「该干嘛」清单不是全量 dump；
- 只读不写：清单是建议，执行走既有通道（forget = revoke 审计、pin/补证据 = remember facts）；`action=heal` 纯读恒可用（与 reconcile 同纪律，无行为面不需开关）。

### P2 supersedes 版本链（`facts.js` 写侧 + 链行走器）

- **显式指认被顶行**：跨轮改值的新行带 `supersedes: 被顶现行行 rowId`（写侧 `latestRow` 本来就算得到，零额外成本；只在被顶行真带 rowId 时写——纯函数直用不打戳的调用方旧数据零漂移，不猜号）；
- **`versionChain`**：沿 `supersedes` 走一个 entity·key 的全部版本线（新→旧），**只认显式指认**——没写链的旧数据不靠轮序猜，断链处 `gaps` 如实报（as-of 谱系不造假）；
- **`chainRowIds` + forget `chain` 参数**：`{entity,key}` 一次指认整版本线撤除，逐行各留一条 revoke 审计（粒度 = 行，不打包成「撤了链」）；撤前 `next` 提示 as-of 不可逆（连旧值一起撤）。

### 验证

- `test/dup-gate-heal.test.mjs`（6 例）：dupGate 三档 + 同键跳过 + Jaccard 自洽 + 确定性；healReport 分档 + 计数对账；versionChain 显式链/旧数据单行/断链 gaps；
- `test/dsh-v25.test.mjs`（3 例）：check 端出近重复（纯读不写）/ 跨轮改值落 supersedes + chain 逐行 revoke / heal 只列 superseded（supported 不入队）。

## PII 校验和精化、承诺程度轴、Reconfirmation 分型与概念词典（v0.26.0）

三家的共同主题是「别拿猜测冒充判断」。mnemon 的 `safety/mask.go` 把 PII 遮蔽做成「patterns, checksums, no model」——正则只出**候选**，真阳性靠校验位确认（卡号 Luhn、IBAN mod-97），验不过的不打码；cairn-memory 的 CONTEXT.md 是一篇纯概念词典，把「真话 vs 证据」「当前 vs 历史」的边界全钉成词（Supersession ≠ Contradiction ≠ Reconfirmation Suggestion），其中两个概念太初缺：承诺程度轴（一条主张是被**采纳**了还是仅**考虑**过）、reconfirmation（前提**改了** ≠ 结论**失效**）。mem0-ts（社区模块化重写）增量有限——它的 ADD/UPDATE/DELETE/NONE 词表与 history 抽象，太初 v0.25 的 supersedes 链 + append-only 账本已覆盖。三块全词法零模型，缺省零变化：

### P0 PII 校验和精化（`pii-refine.js`，词法 + 校验位）

- **痛点有证据**：`bank_card` 模式（16–19 位数字）把订单号、长 id、时间戳全打码——pii-gate 头部自己写「宁可多报」，多报到没人敢开 redact/block 档就等于没开；
- **mnemon 的解法**：正则出候选，校验位定生死——`luhnValid`（4242 4242 4242 4242 过、1234 5678 9012 3456 不过）、大陆身份证走 GB 11643 加权 mod-11 校验位；**无校验位的模式（密钥/口令/token）照旧全信**——漏报一条密钥比误报一个订单号贵；
- **挂法**：`applyPiiGate(text, policy, {refine})` 第三参缺省 false = 每个既有调用点老命中面一字不变；dsh 加 `piiRefine` 开关（缺省关）。实测：订单号放行、真卡号照打。

### P1 承诺程度轴（`facts.js`，cairn commitment 枚举词法版）

- **三档一字段**：`adopted`（现行主张，旧数据缺省值——零漂移）/ `considered`（仅考虑过，简报标「·仅考虑」）/ `rejected`（否决也是判断：留痕不删，但读侧**摘出所有注入面**）；
- **读侧摘出**（`filterRejectedClaims`）：rejected 的现行值不进简报/召回——`queryFacts` 全量语义不动，摘出是 digest 的活；对旧账本恒等映射；
- **autoPropose 自动打 considered**（`commitmentAxis` 缺省关）：机器从对话里捞的随口偏好 ≠ 拍板决定，落账后是「仅考虑」；人 confirm 时可升 adopted。标注随候选链透传（normalizeProposal 白名单校验 → addCandidates 透传 → accept 落账，与 trust 同纪律：源头打标、下游只搬）；
- **facts 动作参数**：`commitment` 显式才写字段（缺省不打，旧数据零漂移）。

### P2 reconfirmation 分型（`facts.js`，cairn Reconfirmation Suggestion 概念）

- **两型两词**：依赖键**改值** = *challenge*（「支撑结论的前提动了，但不足以判结论已失效」→ 动作是**重新确认**，不是撤销）；依赖键**没了** = *broken*（前提撤销/断链，结论失去支撑）；
- **additive 锁死**：`stale` 行只加 `challenge: true`，旧字段（`current`）与旧话术词（「前提变了」）原样保留——scenarios 测试锁的 `stale[0].current` 断言一字不动；digest 追加「结论需重新确认，不一定是错」；
- **概念词典**（README 新增节）：抄 cairn CONTEXT.md 的形态（每个词带「Avoid」反例），把 Reconciliation / Superseded / Challenge / Broken / Commitment / Reaffirm / Chain / Near-duplicate / Obsolete / Derived view 十组概念钉死——散落的注释守不住概念漂移，一张词表能。

### 验证

- `test/pii-refine.test.mjs`（5 例）：Luhn/IBAN/GB11643 已知向量 + refine 开关命中面对比 + 密钥类不动；
- `test/commitment.test.mjs`（6 例）：词表白名单 + 显式落字段/缺省不打 + filterRejectedClaims 摘出 + digest「·仅考虑」标注 + 候选链透传；
- `test/reconfirm.test.mjs`（3 例）：challenge vs broken 分型 + additive 字段（旧断言面不动）+ digest 话术分化；
- `test/dsh-v26.test.mjs`（3 例）：facts commitment 参数（rejected 留痕但 brief 摘出）/ 缺省关零标注 / piiRefine 订单号放行·真卡号照打·老误报面不变。

## 评测

检索质量不靠手感，靠数字。两条命令：

```bash
npm run recall-eval            # 单 session（11 题，基线 10/11）
npm run cross-session-eval     # 跨 session（8 题，基线 6/8）
npm run eval:trust             # held-out 分割 + dev 选优 + 逐题落盘（可信度工程）
npm run mcp                    # MCP stdio server（任意 MCP 客户端）
npm run import-memory          # 外部记忆系统导入（Mem0 / JSON 行日志 → 候选池）
npm run export-md              # 账本 → 人类可读 Markdown（可读真相源，git 可版本化）
npm run capsule               # 单文件记忆胶囊（pack / unpack，迁移备份）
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

### 跨会话基准（多会话 / 30 天，每会话轮号从 1 起）

300 轮单会话证明「久」，证明不了「隔天还认得」——真实记忆的难点在多会话：今天说的、下周问的、月底才兑现的。跨会话基准用同一用户、五个会话（第 2/9/16/23/30 天）跑一遍：

```bash
npm run bench:horizon                 # 默认 30 天 / 5 会话，零模型，约 0.3s
npm run bench:horizon -- --budget 1200
```

**口径（v0.13.0 修正）**：旧版直接拿「第几天」当全局轮号，跨会话轮号重置这个真机条件根本没被覆盖。现在每个会话的轮号都从 1 重新数，基准用 `clock.planStamp` 复刻插件的翻译（`账本轮号 = base + 会话轮号`，base = 会话首次写入时的 `lastTurn`），于是断言验的是真机路径：S2 的第 1 轮落在账本第 4 轮；S3 第 1 轮写的新值必须压过 S1 第 2 轮的旧值（否则「今天改的口径」永远不生效——这正是旧口径掩盖掉的 bug）。

中间穿插：部署环境被新事实覆盖（TKE-旧 → EKS，发生在 S3 的第 1 轮）、两条承诺（一条 S1 立 S4 才发现超期、一条 S3 兑现）、S4 从「人数」推出的推论、一条记错的口令 `revoke` + 一个带口令的索引块 `removeChunks`。回放 14 项检查：

| 检查 | 证明什么 |
| --- | --- |
| `session-turn-translated` | 会话轮号被翻译成账本全局轮号（S2 第 1 轮 → 账本第 4 轮） |
| `session-numbering-reset` | 五个会话都从 1 重新数，首个账本轮号严格递进（1/4/6/8/10） |
| `asof-before-update` / `asof-after-update` | 时点读取：S2 结束时是旧值、S3 第 1 轮后是新值（新会话的小轮号能覆盖旧会话的大轮号） |
| `revoked-fact-invisible` | 撤销的事实 S5 在任何读数路径都不可见 |
| `cross-session-recall` | S5 问「发布流程」命中 S1（跨会话不是靠模型记忆） |
| `no-false-injection` | 无关问题（量子计算）没有可信命中——自动召回宁缺毋滥 |
| `revoked-chunk-invisible` | 物理删除的召回块连检索都搜不到 |
| `overdue-across-sessions` / `settled-not-overdue` / `overdue-count@S5` | 承诺跨会话状态：到期置顶、已兑现不报、计数正确 |
| `derivation-cross-session` | S4 的推论 S5 仍进简报（推论随账本走） |
| `cross-session-in-brief` | 跨会话命中真的被注入简报（不是只在检索里） |
| `brief-bounded` | 30 天视角下简报仍在预算内 |

`runHorizonBenchmark()` 可直接当库用（`import { runHorizonBenchmark, renderHorizonReport } from 'taichu-memory/horizon'`），返回值带 `sessionLedger`（每个会话的本地轮号 → 账本轮号）；失败断言带 `where/fix`——定位到函数和修法，不是一句「没通过」。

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
- **召回索引同口径**：`index.db` 也开 WAL + NORMAL、整批写入一个事务——1 万块建索引从 15.5s 降到 0.12s（索引是派生物，崩了重跑即得）；
- 迁移幂等：db 已有账本时二次迁移跳过，不覆盖。

## 多 agent 共享记忆空间（契约先行）

多 agent 共享记忆不是「加一个字段」，是先把契约定死——否则并行写入的结局一定是互相覆盖和无主谣言。太初的空间层（`lib/space.js`）只做**契约 + 目录**，不做同步：

- **一个空间 = 一个账本目录**（`<root>/spaces/<id>/`，与单机 root 同构）——现有 facts/briefing/撤销/检索 模块零改动，空间只是换了个 root；
- **四条契约**：① 行内溯源——共享空间写入必须带 `author`（谁写的）与 `space`，缺一个就拒绝落盘；② 追加写 + 时间线解冲突——同实体·键不原地覆盖，读侧按 turn/clock 取最新；③ 撤销是原作者的权力——撤销行必须带 `by`，谁也不能删别人的记忆；④ 空间隔离靠目录——跨空间读是显式动作，没有「一次搜所有空间」的隐式行为；
- **API**：`createSpace(root,id)` / `listSpaces(root)` / `appendToSpace(root,{spaceId,ledger,rows,author})` / `readSpaceLedger(root,spaceId,ledger)`；空间 id 与账本名都有白名单（`meta`/`index` 不开放）；
- **传输层（v0.14.0）**：`lib/sync.js` + `scripts/sync.mjs`——交换包（内容指纹去重、重放幂等、篡改整包拒收）+ 文件目录 / HTTP 两种适配器，只做搬运与去重，不裁决冲突（时间线仍归读侧解）。
- **未做**（明确边界）：权限服务、冲突裁决 UI——同步是追加+时间线，「哪边对」永远由读侧与裁决的人定，传输层不替人拍板。

## 设计红线

- **治理不超过数据量**：每条 facts 写入必须带 `evidence.source`；`quote` 类必须逐字命中来源文本——「模型编一条、后面全跟着错」的口子不存在。

  > 口径边界（v0.12.0 写明）：证据闸证明的是「这句原文确实在来源里逐字存在，且这条事实指得出处」，**不证明 value 由 quote 支撑**（value 可以是换算/推论的结果）；索引本身由 agent 写入，所以它也防不住「自己索引、自己引用」。`taichu_remember` 会在返回里把「值的字样不在引文里」的条目列进 `valueWarnings`，不拒收、只显形——要硬约束就在调用方加规则，别指望这条闸代替它。
- **代码强制 > 提示词自觉**：冲突拒绝、状态机单向、超期告警、推理链残差全部是代码判定，不依赖模型自觉。
- **与 TME-Agent 的边界（事实依赖 ≠ 任务图）**：太初的 `facts.dependsOn` 借了 TME 的依赖传播思想，但**只告警不改值**——世界知识是语义事件，「某条事实的前提变了」该由人裁决怎么修，代码只把「哪条依赖断了」摆到台面上。TME 的任务 DAG 替换传播不搬：那是多步任务规划的领域，不是时点世界模型的领域。
- **纯函数不取钟**：所有函数收 `{ turn, now }`，时序由调用方注入——可重放的前提是时间也是输入。
- **索引是派生物**：真相永远是账本 + 调用方的文档块，索引删了重跑即得，永不参与一致性判定。
- **可撤销是底线**：没有删除通道的「长期记忆」是负债——太初的删除必须留审计、必须由人发起、必须精确命中。
- **并发不丢账**：文件锁把读-改-写串起来，两个会话同时落账不会互相覆盖。
- **自动注入也是记忆**：hook 注入的每一段都标出处、受预算、可关闭——自动化的前提是可解释，不是不可见。
- **抽取不越过证据**：自动抽取只能进候选池，确认前不参与召回/简报；证据闸在 propose 与 accept 两侧各把一次。
- **遗忘不删账**：遗忘曲线只改排序与注意力（重要度 + 半衰期），休眠只计数显形；真正删除只有 forget 一条通道（留审计、由人发起）。
- **抽象必须带前提**：`consolidate` 的 `covers` 是硬前提（禁未来前提），前提被改值/撤销由代码标 `stale`/`broken`——归纳永远不冒充事实。
- **长程不靠承诺，靠回放**：`npm run bench` 每轮都真写、真读、真验——300 轮后记忆还在、as-of 还能回到当时、「撤销」真的是撤销而不是口头保证。

### 概念词典（v0.26.0，锁死概念边界——借鉴 cairn CONTEXT.md 的形态：每个词带「Avoid」反例）

散落的注释守不住概念漂移，一张词表把它们钉死（纯文档，零代码）：

- **Reconciliation（读侧回核，`reconcileFacts`）**：把落账后的事实拿到来源原文面前核——三态 `supported`/`superseded`/`unverifiable`。_Avoid_: 把它当成「删账」或「改值」（它只出判定，撤走 `forget`，改走 `remember`）。
- **Superseded（被顶旧值）**：同键更晚轮次的值顶掉了它——是**历史**，不是错误，留痕不删，as-of 重放仍可见。_Avoid_: 把它判成「错的、该删」，或把「读不到证据」当成「被顶掉」（读不到 = `unverifiable`，永不反向判）。
- **Challenge（前提改值，`stale` 行 `challenge:true`）**：依赖键的值变了——**挑战了结论的支撑，但不足以判结论已失效**（cairn 的 Reconfirmation suggestion）。动作是**重新确认**（reaffirm），不是撤销。_Avoid_: 把「前提改了」一律当「已失效」（误杀仍成立的结论）。
- **Broken（依赖断链）**：依赖键截至时点没有现行值（被撤了或从没落账）——结论**失去支撑**。_Avoid_: 与 challenge 混为一谈（一个是前提没了、一个是前提变了）。
- **Commitment（承诺程度轴，`commitment` 字段）**：一条主张被以什么程度主张——`adopted`（已采纳，现行主张）/`considered`（仅考虑过，不是决定）/`rejected`（已否决）。_Avoid_: 把「随口偏好」当「拍板决定」（`autoPropose` 抽的默认 `considered`）；把 `rejected` 当「删除」（否决也是判断，留痕不删，但读侧摘出注入面）。
- **Reaffirm（重新确认）**：对 unverifiable/challenge 行的正动作——人确认后 pin + 补新证据，把「悬而未决」转回「现行主张」。_Avoid_: 当成「自动升 trust」（它要人显式确认，代码只摆到台面上）。
- **Chain（版本链，`supersedes`）**：跨轮改值行显式指认被顶行——as-of 谱系沿链走，`forget chain` 按整线撤。_Avoid_: 用轮序猜「顶掉了谁」（链只认显式指认，旧数据无链 = 单行，断链处 `gaps` 如实报不补）。
- **Near-duplicate（近重复，`dupGate`）**：同实体不同键装同一件事——账本腐蚀源。_Avoid_: 把它当「冲突」拦写（门控只显形不拒收，拦不拦是 agent/人的裁决）；也避免与实体名近重（`detectConflicts`）混淆（一个管值、一个管实体名）。
- **Obsolete（显式过时声明，`verdict:obsolete`）**：人声明某键过时——只写 feedback 账本（观察值与记忆本体分离），撤除仍走 `forget`。_Avoid_: 把它当成删除（声明本身不删任何行）。
- **Derived view（派生视图）**：索引、向量、graph、brief、heal 队列——全是重跑即得的投影。_Avoid_: 让任何派生视图参与一致性判定（真相只在账本）。

## 出处

内核纪律移植自 [dsh-novel-forge](https://github.com/)（一万章数据验证过的账本家族），泛化为通用 agent 记忆：语义锚点 `chapter → turn`，facts 证据闸从「提供才校验」收紧为「强制写入」。

## License

[Apache-2.0](./LICENSE)
