# 面板骨架重排（对标 dsh-mnemon）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把太初面板从 11 个平铺 tab 收敛为 5 个域 tab，新增「系统状态」首页与顶栏（路径 pill + 连接点 + 刷新），视觉语言对标 dsh-mnemon；数据层（lib/web.js 端点）与 11 个旧视图内部逻辑零改动。

**Architecture:** 全部改动集中在 `lib/client.js`（零依赖手写 `h()` + 字符串 CSS）：一级导航改为 5 域，域内二级 chips（复用 `.tc-chip` + `data-action` 事件代理机制）；新增纯函数 `statusLevel` + `StatusView`（喂 `/overview` 数据，无新端点）；页头加路径 pill、连接点、刷新按钮。测试走 `test/web.test.mjs` 既有的 react stub + `__internals` 渲染断言模式。

**Tech Stack:** Node 内置 test（node:test）、无构建、无新依赖；React 由宿主提供（测试里是 stub）。

**Spec:** `docs/superpowers/specs/2026-12-19-panel-reorg-design.md`

## Global Constraints

- 零依赖：不引构建工具/库；CSS 追加在 client.js 现有字符串模板内，类名沿用 `.tc-*` 前缀。
- `lib/web.js` 端点契约不动（overview/ledger/…/panel-config 原样）；写面唯一入口 `POST /candidates` 不动。
- **useState 顺序是测试契约**（web.test.mjs 按索引喂初值，stub 无视真实初始值、只按索引取）：现有 0–17 位一字不动（0 tab/1 overview/2 ledger/3 factsat/4 pledges/5 revocations/6 candidates/7 recallRes/8 evalRes/9 starNode/10 entitiesGraph/11 starLayout/12 err/13 busy/14 canvasData/15 doctorData/16 browserUI/17 recallTrace）；新增只追加：**18 = `sub`（域内二级视图 key，初始 `'browse'`），19 = `conn`（连接点数据，初始 `true`）**，Task 3 再追加 **20 = `tick`（刷新计数，初始 0）**。
- 面板逐请求重读盘上真相：切 tab 拉新数据的既有纪律不变；状态页纯只读。
- 测试徽章数字以跑完的实测为准（当前 README 写 535/535，最近提交写 534/534——以 `npm test` 实测同步 README）。

## Review Focus

- **useState 移位**：新增 state 若插中间而非追加末尾，web.test.mjs 全部渲染测试错乱 → Task 1 的测试更新步骤先锁。
- **旧宿主端点缺席**（MCP 独立模式无 `/recall-trace`、`/panel-config`）：overview.version 为 null 时版本 chip 显示 `v—` 不崩 → Task 2 StatusView 渲染断言喂 version:null。
- **overview 为 null（首次加载中）**：StatusView 不炸，显示「读取账本…」占位 → Task 2 断言。
- **红/黄/绿阈值**：`invalidRows>0` 或请求失败→红；pending 候选/超期承诺/存储建议→黄；判定优先级（红先于黄）进 statusLevel 表驱动测试 → Task 2。
- **写面回归**：candidates 采纳/拒绝的 `data-action` 接线不变，既有候选测试（'client.js 候选 tab'）必须原样通过 → Task 1 步骤 4。

---

### Task 1: 导航骨架（5 域 tab + 二级 chips + 事件/取数迁移）

**Files:**
- Modify: `lib/client.js`
- Test: `test/web.test.mjs`

**Interfaces:**
- Produces（Task 2/3 依赖，写入 `__internals`）：
  - `DOMAINS`（模块级常量，`__internals.DOMAINS`）：
    ```js
    const DOMAINS = [
        { key: 'status', label: '系统状态' },
        { key: 'memory', label: '记忆', sub: ['browse', 'overview', 'star', 'canvas', 'doctor', 'ledger'], labels: { browse: '浏览器', overview: '总览', star: '星图', canvas: '画布', doctor: '体检', ledger: '账本' } },
        { key: 'pledges', label: '承诺', sub: ['pledges', 'revocations'], labels: { pledges: '承诺', revocations: '撤销' } },
        { key: 'candidates', label: '候选' },
        { key: 'recall', label: '召回', sub: ['recall', 'eval'], labels: { recall: '召回', eval: '评测' } },
    ];
    ```
  - useState 尾部追加两位：**index 18 = `sub`（初始 `'browse'`，域内二级视图 key），index 19 = `conn`（初始 `true`，连接状态点数据）**。现有 0–17 位一字不动。
  - 有效视图：`const view = DOMAINS.find(d => d.key === tab)?.sub ? sub : tab;`（status/candidates 无 sub，`view === tab`）。
- Consumes：现有 `TaichuPanel` 内部各 View 组件（BrowserView/OverviewView/…）、`apiGet/apiPost`、事件代理（`data-action` 机制）。

- [ ] **Step 1: 更新测试（先失败）**

`test/web.test.mjs`：
1. `TAB_STATES(tabIdx, slot, payload)` 改为 19 长数组，并新增映射：
   ```js
   const VIEW_DOMAIN = { browse: 'memory', overview: 'memory', star: 'memory', canvas: 'memory', doctor: 'memory', ledger: 'memory', pledges: 'pledges', revocations: 'pledges', candidates: 'candidates', recall: 'recall', eval: 'recall', status: 'status' };
   const makeStates = (view, slot, payload) => {
       const s = Array(20).fill(null);
       s[0] = VIEW_DOMAIN[view]; s[18] = VIEW_DOMAIN[view] !== view ? view : null; s[19] = true;
       if (payload !== undefined) s[slot] = payload;
       return s;
   };
   ```
   （数组 21 长：Task 1/2 阶段 `s[20]` 恒 null，Task 3 起 `s[20]=0`，长度一次到位不再改。既有 `TAB_STATES` 调用处替换为 `makeStates(view, slot, payload)`。）
2. 行 484 星图内联数组（`states = ['star', null, …, 'force', …]`）改为 `makeStates('star', 11, 'force')` 的展开形态（`s[0]='memory'`、`s[18]='star'`、`s[11]='force'`，数组 21 长，其余 null）。
3. 行 526 候选内联数组改为 `s[0]='candidates'`、`s[7]=candidatesData`（以现有测试代码实际使用的 index 7 为准，旧注释「6 candidates」是错的）、`s[19]=true`（21 长）。
4. 新增渲染断言测试（沿用 `loadClientWithStates` + `flattenEls`）：
   - `makeStates('status')` → 渲染出 5 个一级按钮（断言 5 个 `data-action=tab` 节点，`data-tab` 依次 status/memory/pledges/candidates/recall）。
   - `makeStates('memory')` → 默认 sub='browse'，渲染出 `BrowserView` 元素（按函数名找，同候选测试写法）+ 记忆域 6 个 `data-action="sub-tab"` chips。
   - `makeStates('star')` → 渲染 `StarGraph`（迁移自既有星图测试的断言体）。

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test test/web.test.mjs`
Expected: 新增导航断言 FAIL（`DOMAINS`/sub-tab 尚不存在），既有用例全 PASS。

- [ ] **Step 3: 改 `lib/client.js` 导航层**

1. 删 `TABS`（11 项）与 `PRIMARY_TABS`；加 `DOMAINS`（上文定稿）。
2. `useState('browse')` → `useState('status')`；尾部追加 `useState('browse')`（sub）+ `useState(true)`（conn，本任务只声明不消费，Task 3 用）；同步文件内「useState 顺序」注释（行 1481/1483 附近与行 481–483 的测试侧注释一起改）。
3. 取数 useEffect 由 `[tab]` 改为 `[tab, sub]`，if 链判断值从 `tab === 'xxx'` 换成 `view === 'xxx'`（既有分支体一字不动；`view` 按上文公式算）。
4. 一级导航渲染 5 个域按钮（`data-action=tab`）；域有 `sub` 时在其下渲染 `.tc-chip` 行（`data-action="sub-tab"`, `data-sub=key`, `data-on` 由 `sub === key` 决定），复用现有 `.tc-chip[data-on="1"]` 样式，新增 CSS 类 `.tc-subtabs{display:flex;gap:6px;flex-wrap:wrap;margin:-6px 0 14px}`。
5. 事件代理加 `if (action === 'sub-tab') setSub(t.getAttribute('data-sub'))`；域切换时把 `sub` 重置为该域默认子视图（`DOMAINS.find(d=>d.key===k).sub?.[0]`）。
6. 视图挂载行：`tab === 'browse' ? h(BrowserView…)` 等 11 处判断改为 `view === 'xxx'`；新增 `view === 'status' ? h(StatusView, { overview, key: 'v' })`——**本任务先加占位实现**：`function StatusView({ overview }) { return h('div', { className: 'tc-hint' }, '读取系统状态…（Task 2 实装）'); }`。

- [ ] **Step 4: 跑测试确认全绿（含写面回归）**

Run: `node --test test/web.test.mjs`
Expected: 全 PASS。特别确认 `'client.js 候选 tab：pending 渲染采纳/拒绝按钮'` 原样通过（写面回归闸）。

- [ ] **Step 5: Commit**

```bash
git add lib/client.js test/web.test.mjs
git commit -m "feat(panel): 导航骨架换 5 域 tab + 域内二级 chips（对标 dsh-mnemon，旧视图原样迁组）"
```

---

### Task 2: 系统状态首页（statusLevel 纯函数 + StatusView）

**Files:**
- Modify: `lib/client.js`
- Test: `test/web.test.mjs`

**Interfaces:**
- Produces（写 `__internals`）：
  - `statusLevel(overview, conn = true) → 'green' | 'yellow' | 'red'`：
    - `conn === false || (overview?.invalidRows?.total ?? 0) > 0` → `'red'`
    - `(ledgers.candidates.pending ?? 0) > 0 || (ledgers.pledges.overdue ?? 0) > 0 || overview?.storage?.suggested === true` → `'yellow'`
    - 否则（含 `overview === null`）→ `'green'`（缺数据不误报，加载中占位由视图层管）
  - `StatusView({ overview })`（替换 Task 1 占位）：
    - `overview == null` → `.tc-hint`「读取系统状态…」
    - 卡片行（5 张，复用 `.tc-kpis` 网格 + 状态点）：记忆引擎（`v${overview.version ?? '—'}`）/ 运行时账本（`事实 N · 认知 N · 技能 N`）/ 承诺（`未决 N · 超期 N`，超期>0 数字染 `.tc-bad`）/ 候选池（`待确认 N`）/ 索引（`N 块 · ${index.mode}`，`index.available === false` 时显示原因）
    - 分区 1「账本域」：`.tc-sect` 标题 + 右侧 chip（`root` 路径 `~` 缩写）；行列表 = 各账本 `rows` + 文件大小（`fileStat.bytes → KB`，缺失显示「未落盘」）
    - 分区 2「存储域」：引擎 chip（`storage.engine`）+ `storage.suggested === true` 时红字显示 `storage.reason`
    - 右上角状态 chip：`statusLevel === 'green'` 显示「系统正常」，否则「有异常」
    - 数据全来自 `/overview`（Task 1 已取数），**不加新请求、不写账本**
- Consumes：Task 1 的 `view === 'status'` 挂载点、`statusLevel`。

- [ ] **Step 1: 写失败测试（表驱动）**

`test/web.test.mjs`（新段，走 `loadClientWithStates` 取 `__internals.statusLevel` / `StatusView`）：
1. statusLevel 表驱动（纯函数直调，不需 react stub）：
   ```js
   const cases = [
       [{}, 'green'],
       [null, 'green'],
       [{ ledgers: { candidates: { pending: 1 } } }, 'yellow'],
       [{ ledgers: { pledges: { overdue: 2 } } }, 'yellow'],
       [{ storage: { suggested: true } }, 'yellow'],
       [{ invalidRows: { total: 1 } }, 'red'],
       [{}, 'red', /* conn */ false],
       [{ invalidRows: { total: 1 }, ledgers: { candidates: { pending: 3 } } }, 'red'], // 红先于黄
   ];
   ```
2. `StatusView` 渲染（react stub，`makeStates('status', 1, overview)` —— overview 在 index 1）：
   - 完整 overview（含 version、各账本、index{available:true,mode:'hybrid',chunks:128}、storage{engine:'sqlite',suggested:false}）→ 平铺断言：5 个 `.tc-sc`（状态卡类名）节点；「系统正常」chip 文本；两分区标题「账本域」「存储域」；`~` 缩写路径断言（root 含 homedir 前缀时替换为 `~`，用固定 `/Users/x/.workbuddy/memory` 造 fixture 断言 `~/…`）。
   - `overview: null` → 只渲染「读取系统状态…」，无 `.tc-sc` 节点。
   - `version: null` → 不崩，显示 `v—`。

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test test/web.test.mjs -g "statusLevel|StatusView"`
Expected: FAIL（导出尚不存在 / 占位实现）。

- [ ] **Step 3: 实装 `lib/client.js`**

按 Interfaces 实现 `statusLevel` + `StatusView`（替换占位）；CSS 追加 `.tc-sc`（状态卡：相对 `.tc-kpi` 加状态点列）与 `.tc-statchip`（右上状态 chip）；`__internals` 追加 `statusLevel, StatusView, DOMAINS`。

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test test/web.test.mjs`
Expected: 全 PASS。

- [ ] **Step 5: Commit**

```bash
git add lib/client.js test/web.test.mjs
git commit -m "feat(panel): 系统状态首页——状态卡横排 + 账本/存储双分区（纯前端组装 /overview，零新端点）"
```

---

### Task 3: 顶栏（路径 pill + 连接点 + 刷新）

**Files:**
- Modify: `lib/client.js`
- Test: `test/web.test.mjs`

**Interfaces:**
- Produces：
  - 页头行（插在 `.tc-head` 品牌头之后、导航之前）：`<root 路径 pill(~缩写)> <连接点 .tc-dot/.off> <刷新按钮 data-action="panel-refresh">`
  - 连接点规则：`err === null ? 绿 : 红`（面板错误态 = 连接异常态，不另设判定）
  - 刷新：useState 尾部追加 **index 20 = `tick`（初始 0）**；取数 useEffect deps 变 `[tab, sub, tick]`；`panel-refresh` 事件 `setTick(v => v + 1)`
- Consumes：Task 1 的 sub/conn（18/19）之后追加 tick（20）、`err` state（index 12）、`overview.root`。

- [ ] **Step 1: 写失败测试**

`test/web.test.mjs` 新增：`makeStates` 已按 21 长定稿（Task 1 一次到位），本任务只需 `s[20]=0` 生效；断言页头渲染出 `data-action="panel-refresh"` 按钮、路径 pill（overview 带 root 时文本含 `~`）、连接点节点存在且 `err=null` 时无 `.off` 类。

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test test/web.test.mjs -g "panel-refresh"`
Expected: FAIL。

- [ ] **Step 3: 实装 `lib/client.js`**

页头行 + 事件 + tick deps + CSS（`.tc-phead` 一行 flex）+ `makeStates` 同步 20 长；注释更新 useState 顺序。

- [ ] **Step 4: 全量回归 + 徽章同步**

Run: `npm test`（全量）
Expected: 全 PASS；数出实际用例数，同步 README 徽章（当前 535/535）与本次新增用例差值。

- [ ] **Step 5: Commit**

```bash
git add lib/client.js test/web.test.mjs README.md
git commit -m "feat(panel): 顶栏——路径 pill + 连接状态点 + 刷新（重拉当前域数据）"
```

---

## 执行后验收（人工）

`npm test` 全绿；宿主里开面板：默认落在「系统状态」首页，5 域 tab + 记忆域 6 chips 可切换，顶栏路径/连接点/刷新可用；候选 tab 采纳/拒绝写路径照常。版本号是否 bump（`PLUGIN_VERSION`/package.json 0.26.3 → 下一版）由仙尊发版时定，本计划不动版本。
