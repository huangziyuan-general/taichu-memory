# 面板骨架重排设计（对标 dsh-mnemon）

日期：2026-12-19 · 规模：小改动（视图层重排，数据层零改动）· 已获仙尊批准走方案 B

## 意图与为什么

仙尊对标 dsh-mnemon 的面板：他家好在家 = ①「系统状态」首页（状态卡横排 + 分区）② tab 按**域**分组而不是工具平铺。方案 B = 换骨架：新增系统状态首页 + 11 个平铺 tab 收敛为 5 个域 tab，旧视图原样进新分组，逐视图换皮不做（那是 C，本稿范围外）。

## 目标

- 首页「系统状态」：一眼看到账本健康 / 承诺欠账 / 候选待确认 / 索引存储 / 召回能力，分区 + 状态点 + chip，视觉语言对齐 dsh-mnemon（状态卡、"标题 + 一句话说明 + 右侧 chip"分区、路径行）。
- tab 收敛：浏览器·总览·星图·画布·体检·账本·承诺·候选·召回·撤销·评测（11）→ 状态 · 记忆 · 承诺 · 候选 · 召回（5）。
- 旧视图代码尽量原样迁移，只动外层结构。

## 非目标

- 不做 C 的逐视图像素级换皮（KPI 卡、浏览视图内部样式暂不动）。
- 不动 `lib/web.js` 端点契约（12 个端点原样）；`/overview` 已含全部状态页需要的数据（ledgers 各本行数 + 文件 bytes、pledges.open/overdue、candidates.pending、index、storage 建议、invalidRows、tokenUsage、root 路径），零后端改动。
- 不动 REST 封装（client.js 顶部 apiGet/apiPost/FENCE/PANEL_ID 段）。
- 不引构建工具 / 依赖（client.js 保持零依赖手写 `h()` + 字符串 CSS，仙尊全局纪律：不擅自加依赖）。

## 方案（Approaches）

1. **A 换皮**：tab 不动，只重画样式 —— 没解决信息架构问题，放弃。
2. **B 换骨架（选定）**：新增状态首页 + 域 tab，旧视图原样挂入。收益占对标差距的大头；工作量中等；风险低（视图组件不动，行为可回归）。
3. **C 全量**：B + 11 视图逐个重画 —— 收益递减、量大，留作后续。

## 设计

### tab 结构（5 域）

| 域 tab | 挂载视图 |
|---|---|
| 系统状态（默认首页） | 新 `StatusView` |
| 记忆 | 浏览器 / 总览 / 星图 / 画布 / 体检 / 账本（视图内二级切换，复用现有 `tab` 机制做次级 chips，如 dsh-mnemon 分区下的子卡） |
| 承诺 | 承诺 / 撤销 |
| 候选 | 候选池（原 candidates 视图） |
| 召回 | 召回 / 评测 |

说明：「记忆」域 6 个子视图放二级 chips（浏览器/总览/星图/画布/体检/账本），一级保持 5 个域。旧视图组件（BrowserView / CanvasView / DoctorView / CandidatesView 等）不动，只改挂载位置与外层 tab 行。

### StatusView（新首页，纯前端组装 /overview + /panel-config + /doctor 摘要）

视觉对齐 dsh-mnemon 截图的三段式：

```
系统状态
太初记忆面板 · 账本 / 索引 / 承诺的运行状态。            [系统正常|有欠账] [版本]
─────────────────────────────────────────────────────
[● 记忆引擎]      [● 运行时账本]     [● 承诺]        [● 候选池]      [● 索引]
 taichu v0.26.x    事实 12 行        未决 2 · 超期 0  待确认 1       128 块
 面板运行正常       认知 4 · 技能 2    超期即标红       有候选可跳     混合召回·就绪
─────────────────────────────────────────────────────
账本域（chip: 当前路径 root）
  各本行数 + 文件大小的分区列表，异常（invalidRows>0 / storage 建议切 SQLite）行标红
存储域（chip: 引擎 sqlite|jsonl）
  路径 + 容量建议
```

- 状态点：绿 = 健康；黄 = 有 pending 候选 / 超期承诺 / storage 建议；红 = 端点 4xx 或 invalidRows>0。
- 「系统正常 / 版本」chip 右上角，数据来自 /panel-config（version、autoOpenPanel）。
- 卡片可点：跳对应域 tab（候选卡 → 候选 tab 等），复用现有 `data-action` 事件机制。

### 顶栏

对齐 dsh-mnemon：`< 返回会话` 语义在 harness 宿主里已有（面板是宿主开的 tab），面板自身加一行页头：范围 pill（账本 root 的 `~` 缩写）+ 连接状态点（当前请求成功=绿 / 失败=红）+ 刷新按钮（重拉当前 tab 数据）。数据现成（root、fetch 成功态），零后端改动。

### 实施切分（给 plan 用）

1. client.js：tab 行改为 5 域 + 域内二级 chips；旧视图组件挂载迁移。
2. client.js：新增 StatusView（复用 overview/panel-config 已有数据；CSS 段追加状态卡/分区/chip 样式，沿用 `.tc-*` 命名）。
3. 顶栏：页头 pill + 连接点 + 刷新。
4. 测试：`test/web.test.mjs` 不动（后端零改动）；`test/dsh-shell.test.mjs` / `test/pages.test.mjs` 里涉及 tab 名断言的用例跟着改；新增 StatusView 的快照级断言（纯函数渲染，喂固定 overview 数据）。

## 约束

- 零依赖：手写 `h()`，CSS 追加在现有字符串模板里，`.tc-*` 前缀。
- 写面唯一入口不变（POST /candidates）；状态页纯只读。
- tab 名 / data-action 值改动会命中现有测试，随迁移一起改。

## 留给实现者

- 二级 chips 的组件边界（记忆域 6 子视图）：建议做成通用 `SubTabs`，域 tab 与子视图的选择态放同一个 useState。
- 状态点颜色阈值：pending 候选 / 超期承诺 >0 → 黄；连接失败或 invalidRows>0 → 红。可单测。
- 「系统正常」判定要写清楚规则（哪个条件绿/黄/红），进测试。
