// lib/client.js — 太初面板的浏览器半（右侧栏 tab）。
//
// ⚠️ 这是经典脚本，宿主 client-modules 按 CJS factory 执行（dsh-novel-forge 同款
// 产物形态）——手写、不走 esbuild：React 由宿主模块表提供（require('react')），
// 太初不打包任何依赖、没有任何构建步骤，改完这个文件重启 dsh 即生效。
//
// 契约（三步挂 tab）：
//   ① ctx.sidebarRightTabs.register(tabDefinition) —— tab 类型
//   ② ctx.slots.inject('sidebar.right.pane.tab', …) —— 内容 seat（Panel 组件）
//   ③ ctx.sidebarRight.openTab(kind) —— 打开（重试兜 seat 挂载延迟）
//
// 交互纪律（novel-forge 血泪教训）：宿主环境里 React 合成事件不可靠——点击一律
// data-action + 容器级原生 click 代理；输入一律非受控 + ref 读值，不写 onChange。
//
// 与节点半的契约：REST 前缀与 fence 头必须与 lib/web.js 一致（测试对账）。

window.__ModuleLoader__.load({
	id: 'taichu-memory',
	factory: (require) => {
		const React = require('react');
		const { createElement: h, useState, useEffect, useRef } = React;

		const module = { exports: {} };

		// 版本号：必须与 package.json 一致（测试对账，防发行漂移）。
		const PLUGIN_VERSION = '0.5.0';

		// 与 lib/web.js 对账的两个常量。
		const API_BASE = '/api/taichu';
		const FENCE = 'x-taichu-fence';
		const FETCH_TIMEOUT_MS = 12000;

		const inject = ['slots', 'sidebarRightTabs', 'sidebarRight', 'sessions'];

		// ── api ────────────────────────────────────────────────────────────────
		async function apiGet(action, params = {}) {
			const q = new URLSearchParams({ action, ...params });
			const ctl = new AbortController();
			const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
			try {
				const res = await fetch(`${API_BASE}?${q}`, { headers: { [FENCE]: '1' }, signal: ctl.signal });
				const body = await res.json();
				if (!body || body.ok !== true) {
					throw new Error(body?.error?.message ?? `HTTP ${res.status}`);
				}
				return body.value;
			} finally {
				clearTimeout(timer);
			}
		}

		// ── 样式：一次注入，scoped 到面板根 ────────────────────────────────────
		const STYLE_ID = 'taichu-panel-style';
		function ensureStyles() {
			if (document.getElementById(STYLE_ID)) return;
			const el = document.createElement('style');
			el.id = STYLE_ID;
			el.textContent = `
[data-taichu-panel]{--tc-red:#e0524e;--tc-line:rgba(128,128,128,.28);--tc-card:rgba(128,128,128,.09);font-size:13px;color:inherit;line-height:1.5}
[data-taichu-panel] *{box-sizing:border-box}
.tc-head{display:flex;align-items:baseline;gap:8px;padding:2px 2px 10px}
.tc-brand{font-weight:700;font-size:16px;color:var(--tc-red)}
.tc-ver{font-size:11px;opacity:.55}
.tc-nav{display:flex;gap:4px;flex-wrap:wrap;padding-bottom:10px}
.tc-nav button{background:var(--tc-card);border:1px solid var(--tc-line);color:inherit;border-radius:6px;padding:4px 10px;cursor:pointer;font-size:12px}
.tc-nav button[data-on="1"]{background:var(--tc-red);border-color:var(--tc-red);color:#fff}
.tc-card{background:var(--tc-card);border:1px solid var(--tc-line);border-radius:8px;padding:10px 12px;margin-bottom:10px}
.tc-card h3{margin:0 0 8px;font-size:12px;opacity:.7;font-weight:600}
.tc-row{display:flex;justify-content:space-between;gap:8px;padding:2px 0}
.tc-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.tc-num{font-size:20px;font-weight:700;color:var(--tc-red)}
.tc-num-muted{font-size:16px;font-weight:600;opacity:.8}
.tc-label{font-size:11px;opacity:.6}
.tc-bad{color:var(--tc-red)}
.tc-ok{opacity:.75}
.tc-path{font-size:11px;opacity:.55;word-break:break-all}
.tc-bar{display:flex;gap:6px;margin-bottom:8px}
.tc-bar input{flex:1;background:var(--tc-card);border:1px solid var(--tc-line);color:inherit;border-radius:6px;padding:5px 8px;font-size:12px;min-width:0}
.tc-bar button{background:var(--tc-red);border:0;color:#fff;border-radius:6px;padding:5px 12px;cursor:pointer;font-size:12px;white-space:nowrap}
.tc-err{border:1px solid var(--tc-red);border-radius:8px;padding:8px 10px;color:var(--tc-red);font-size:12px;margin-bottom:10px}
.tc-hint{font-size:11px;opacity:.5;padding:2px 0}
.tc-hit{border-top:1px solid var(--tc-line);padding:7px 0;font-size:12px}
.tc-hit:first-of-type{border-top:0}
.tc-src{color:var(--tc-red);font-size:11px}
.tc-quote{opacity:.85;margin-top:2px;word-break:break-all}
.tc-badge{display:inline-block;font-size:10px;border:1px solid var(--tc-line);border-radius:4px;padding:0 5px;margin-left:6px;opacity:.8}
.tc-badge.red{border-color:var(--tc-red);color:var(--tc-red)}
.tc-case{display:flex;gap:8px;padding:3px 0;font-size:12px;align-items:baseline}
.tc-mark{font-weight:700;flex:0 0 auto}
.tc-sect{margin:10px 0 4px;font-size:12px;font-weight:600;opacity:.75}
`;
			document.head.appendChild(el);
		}

		// ── 小工具 ─────────────────────────────────────────────────────────────
		const fmtBytes = (n) => (n == null ? '—' : n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
		const cap = (rows, n = 200) => (Array.isArray(rows) && rows.length > n ? { shown: rows.slice(0, n), more: rows.length - n } : { shown: rows ?? [], more: 0 });

		function evBadge(f) {
			const e = f?.evidence ?? {};
			if (e.kind === 'asserted') return h('span', { className: 'tc-badge' }, 'asserted');
			return h('span', { className: 'tc-badge', title: `quote：${e.quote ?? ''}` }, String(e.source ?? ''));
		}

		// ── 视图（纯渲染，只读 props.data）────────────────────────────────────
		function OverviewView({ data }) {
			if (!data) return null;
			const { ledgers, index, root, currentTurn } = data;
			return [
				h('div', { className: 'tc-grid', key: 'g1' }, [
					h('div', { className: 'tc-card', key: 'turn' }, [
						h('div', { className: 'tc-label' }, '当前轮号'),
						h('div', { className: 'tc-num' }, String(currentTurn ?? '—')),
					]),
					h('div', { className: 'tc-card', key: 'facts' }, [
						h('div', { className: 'tc-label' }, '事实账'),
						h('div', { className: 'tc-num' }, String(ledgers.facts.rows)),
						h('div', { className: 'tc-label' }, fmtBytes(ledgers.facts.file?.bytes)),
					]),
					h('div', { className: 'tc-card', key: 'cog' }, [
						h('div', { className: 'tc-label' }, '认知账'),
						h('div', { className: 'tc-num' }, String(ledgers.cognition.rows)),
						h('div', { className: 'tc-label' }, fmtBytes(ledgers.cognition.file?.bytes)),
					]),
					h('div', { className: 'tc-card', key: 'pl' }, [
						h('div', { className: 'tc-label' }, '承诺账'),
						h('div', { className: 'tc-num' },
							h('span', null, String(ledgers.pledges.rows)),
							ledgers.pledges.overdue > 0
								? h('span', { className: 'tc-badge red' }, `超期 ${ledgers.pledges.overdue}`)
								: h('span', { className: 'tc-badge' }, `未决 ${ledgers.pledges.open}`)),
						h('div', { className: 'tc-label' }, fmtBytes(ledgers.pledges.file?.bytes)),
					]),
				]),
				h('div', { className: 'tc-card', key: 'idx' }, [
					h('h3', null, '召回索引'),
					index.available
						? [
							h('div', { className: 'tc-row', key: 'm' }, h('span', { className: 'tc-label' }, '模式'), h('span', null, index.mode === 'hybrid' ? '混合（词法+向量）' : '词法')),
							h('div', { className: 'tc-row' }, h('span', { className: 'tc-label' }, '块数'), h('span', null, String(index.chunks))),
							h('div', { className: 'tc-row' }, h('span', { className: 'tc-label' }, '向量数'), h('span', null, String(index.vectors))),
						]
						: h('div', { className: 'tc-bad' }, `索引不可用：${index.reason ?? '未知'}`),
				]),
				h('div', { className: 'tc-card', key: 'st' }, [
					h('h3', null, '存储域'),
					h('div', { className: 'tc-path' }, root),
					h('div', { className: 'tc-hint' }, '账本与索引都在这个目录；索引是派生物，删了重跑 taichu_index 即得。'),
				]),
			];
		}

		function LedgerView({ data }) {
			if (!data) return null;
			const facts = cap(data.facts ?? []);
			const cog = cap(data.cognition ?? []);
			const pl = cap(data.pledges ?? []);
			return [
				h('div', { className: 'tc-sect', key: 'sf' }, `事实（${(data.facts ?? []).length}）`),
				h('div', { className: 'tc-card', key: 'facts' },
					facts.shown.length === 0
						? h('div', { className: 'tc-hint' }, '空——没有落过事实。')
						: facts.shown.map((f, i) => h('div', { className: 'tc-hit', key: i }, [
							h('div', null,
								h('span', { className: 'tc-src' }, `第${f.turn}轮 · ${f.entity}·${f.key}`),
								evBadge(f)),
							h('div', { className: 'tc-quote' }, `${f.value ?? ''}${f.note ? `（${f.note}）` : ''}`),
						])),
					facts.more > 0 ? h('div', { className: 'tc-hint' }, `…还有 ${facts.more} 条未显示`) : null),
				h('div', { className: 'tc-sect', key: 'sc' }, `认知（${(data.cognition ?? []).length}）`),
				h('div', { className: 'tc-card', key: 'cog' },
					cog.shown.length === 0
						? h('div', { className: 'tc-hint' }, '空。')
						: cog.shown.map((r, i) => h('div', { className: 'tc-hit', key: i }, [
							h('div', null, h('span', { className: 'tc-src' }, `第${r.turn}轮 · ${r.subject}`),
								h('span', { className: `tc-badge${r.verb === 'doesNotKnow' ? ' red' : ''}` }, r.verb === 'knows' ? '知道' : '不知道')),
							h('div', { className: 'tc-quote' }, r.info ?? ''),
						])),
					cog.more > 0 ? h('div', { className: 'tc-hint' }, `…还有 ${cog.more} 条未显示`) : null),
				h('div', { className: 'tc-sect', key: 'sp' }, `承诺（${(data.pledges ?? []).length}）`),
				h('div', { className: 'tc-card', key: 'pl' },
					pl.shown.length === 0
						? h('div', { className: 'tc-hint' }, '空。')
						: pl.shown.map((p, i) => h('div', { className: 'tc-hit', key: i }, [
							h('div', null, h('span', { className: 'tc-src' }, `第${p.createdTurn}轮 · ${p.id} · ${p.subject}`),
								h('span', { className: `tc-badge${p.status === 'broken' ? ' red' : ''}` }, p.status === 'open' ? '未决' : p.status === 'fulfilled' ? '已兑现' : '违约')),
							h('div', { className: 'tc-quote' }, `${p.action ?? ''}${p.dueTurn ? `（第${p.dueTurn}轮到期）` : ''}`),
						])),
					pl.more > 0 ? h('div', { className: 'tc-hint' }, `…还有 ${pl.more} 条未显示`) : null),
			];
		}

		function FactsAtView({ data }) {
			if (!data) return h('div', { className: 'tc-hint' }, '输入轮号重放「当时世界是什么样」。');
			return [
				h('div', { className: 'tc-card', key: 'r' }, [
					h('h3', null, `第 ${data.turn} 轮的世界`),
					h('div', { className: 'tc-row' }, h('span', { className: 'tc-label' }, '成立的事实'), h('span', null, String((data.facts ?? []).length))),
					h('div', { className: 'tc-row' }, h('span', { className: 'tc-label' }, '在场的认知'), h('span', null, String((data.cognition ?? []).length))),
					h('div', { className: 'tc-row' }, h('span', { className: 'tc-label' }, '未决承诺'), h('span', null, String((data.pledges ?? []).length))),
				]),
				(data.facts ?? []).slice(0, 50).map((f, i) => h('div', { className: 'tc-hit', key: i },
					h('span', { className: 'tc-src' }, `${f.entity}·${f.key}`), ' = ', String(f.value ?? ''))),
			];
		}

		function PledgesView({ data }) {
			if (!data) return null;
			const group = (title, rows, cls) => [
				h('div', { className: 'tc-sect', key: `t${title}` }, `${title}（${rows.length}）`),
				h('div', { className: 'tc-card', key: title },
					rows.length === 0
						? h('div', { className: 'tc-hint' }, '无。')
						: rows.map((p, i) => h('div', { className: 'tc-hit', key: i }, [
							h('div', null,
								h('span', { className: 'tc-src' }, `${p.id} · ${p.subject}`),
								p.overdue ? h('span', { className: 'tc-badge red' }, '超期') : null,
								p.dueTurn ? h('span', { className: 'tc-badge' }, `第${p.dueTurn}轮到期`) : null),
							h('div', { className: 'tc-quote' }, p.action ?? ''),
							p.note ? h('div', { className: 'tc-hint' }, p.note) : null,
						]))),
			];
			return [
				...group('未决', data.open ?? []),
				...group('已兑现', data.fulfilled ?? []),
				...group('违约', data.broken ?? []),
			];
		}

		function RecallView({ res }) {
			if (!res) return h('div', { className: 'tc-hint' }, '输入查询词检索已索引的来源块；引用记得带出处（source#anchor:seq）。');
			return [
				h('div', { className: 'tc-hint', key: 'meta' }, [
					h('span', null, `模式：${res.mode === 'hybrid' ? '混合' : '词法'}`),
					res.degraded ? h('span', { className: 'tc-badge red' }, '向量侧降级，已词法兜底') : null,
				].filter(Boolean)),
				res.degraded && res.reason ? h('div', { className: 'tc-hint' }, `原因：${res.reason}`) : null,
				h('div', { className: 'tc-card', key: 'hits' },
					(res.hits ?? []).length === 0
						? h('div', { className: 'tc-hint' }, '没命中——换更短的词，或先 taichu_index 存来源。')
						: res.hits.map((hh, i) => h('div', { className: 'tc-hit', key: i }, [
							h('div', null, h('span', { className: 'tc-src' }, `${hh.source}#${hh.anchor}:${hh.seq}`),
								h('span', { className: 'tc-badge' }, `命中 ${hh.hitRatio}`),
								hh.label ? h('span', { className: 'tc-badge' }, hh.label) : null,
								hh.sim != null ? h('span', { className: 'tc-badge' }, `sim ${hh.sim.toFixed(2)}`) : null),
							h('div', { className: 'tc-quote' }, hh.snippet ?? ''),
						]))),
			];
		}

		function EvalView({ res }) {
			if (!res) return h('div', { className: 'tc-hint' }, '随包题集（10/11 词法基线，q10 是刻意的词法盲区回归靶）——点「跑评测」用当前包重跑。');
			if (!res.available) return h('div', { className: 'tc-bad' }, `评测不可用：${res.reason}`);
			return [
				h('div', { className: 'tc-card', key: 'score' }, [
					h('div', { className: 'tc-label' }, `口径 ${res.mode} · 引文命中率 ${res.passRate == null ? '—' : `${Math.round(res.passRate * 100)}%`}`),
					h('div', { className: 'tc-num' }, `${res.passed} / ${res.total}`),
				]),
				h('div', { className: 'tc-card', key: 'cases' },
					(res.cases ?? []).map((c, i) => h('div', { className: 'tc-case', key: i }, [
						h('span', { className: `tc-mark${c.pass ? ' tc-ok' : ' tc-bad'}` }, c.pass ? '✓' : '✗'),
						h('span', null, `${c.id} · ${c.q}`),
					]))),
			];
		}

		// ── 面板组件 ───────────────────────────────────────────────────────────
		const TABS = [
			['overview', '总览'], ['ledger', '账本'], ['pledges', '承诺'], ['recall', '召回'], ['eval', '评测'],
		];

		function TaichuPanel() {
			const [tab, setTab] = useState('overview');
			const [overview, setOverview] = useState(null);
			const [ledger, setLedger] = useState(null);
			const [factsat, setFactsat] = useState(null);
			const [pledges, setPledges] = useState(null);
			const [recallRes, setRecallRes] = useState(null);
			const [evalRes, setEvalRes] = useState(null);
			const [err, setErr] = useState(null);
			const [busy, setBusy] = useState(false);
			const rootRef = useRef(null);

			const run = async (fn) => {
				setBusy(true); setErr(null);
				try { await fn(); } catch (e) { setErr(String(e?.message ?? e)); } finally { setBusy(false); }
			};

			// 每次切 tab 拉新数据（面板永远显示盘上真相）
			useEffect(() => {
				if (tab === 'overview') run(async () => setOverview(await apiGet('overview')));
				if (tab === 'ledger') run(async () => setLedger(await apiGet('ledger')));
				if (tab === 'pledges') run(async () => setPledges(await apiGet('pledges')));
				if (tab === 'eval' && evalRes === null) run(async () => setEvalRes(await apiGet('eval')));
			}, [tab]);

			// 容器级原生 click 代理：React 合成事件在宿主环境不可靠（novel-forge 教训）
			useEffect(() => {
				const el = rootRef.current;
				if (!el) return undefined;
				const onClick = (ev) => {
					const t = ev.target.closest('[data-action]');
					if (!t) return;
					const action = t.getAttribute('data-action');
					if (action === 'tab') setTab(t.getAttribute('data-tab') ?? 'overview');
					if (action === 'ledger-run') {
						const kw = el.querySelector('[data-in="ledger-kw"]');
						run(async () => setLedger(await apiGet('ledger', kw?.value ? { q: kw.value } : {})));
					}
					if (action === 'factsat-run') {
						const inp = el.querySelector('[data-in="factsat-turn"]');
						const turn = Number(inp?.value);
						if (!Number.isInteger(turn) || turn < 0) { setErr('轮号要是非负整数'); return; }
						run(async () => setFactsat(await apiGet('factsat', { turn: String(turn) })));
					}
					if (action === 'recall-run') {
						const inp = el.querySelector('[data-in="recall-q"]');
						const q = (inp?.value ?? '').trim();
						if (q === '') { setErr('查询词不能为空'); return; }
						run(async () => setRecallRes(await apiGet('recall', { q })));
					}
					if (action === 'eval-run') run(async () => setEvalRes(await apiGet('eval')));
				};
				el.addEventListener('click', onClick);
				return () => el.removeEventListener('click', onClick);
			}, []);

			const input = (inKey, placeholder) => h('input', {
				'data-in': inKey, placeholder,
			});

			return h('div', { 'data-taichu-panel': '1', ref: rootRef }, [
				h('div', { className: 'tc-head', key: 'head' }, [
					h('span', { className: 'tc-brand' }, '太初'),
					h('span', { className: 'tc-ver' }, `taichu-memory v${PLUGIN_VERSION} · 时点世界模型账本`),
				]),
				h('div', { className: 'tc-nav', key: 'nav' },
					TABS.map(([k, label]) => h('button', {
						key: k, 'data-action': 'tab', 'data-tab': k, 'data-on': tab === k ? '1' : '0',
					}, label))),
				err ? h('div', { className: 'tc-err', key: 'err' }, err) : null,
				busy ? h('div', { className: 'tc-hint', key: 'busy' }, '读取账本…') : null,
				tab === 'overview' ? h(OverviewView, { data: overview, key: 'v' }) : null,
				tab === 'ledger' ? [
					h('div', { className: 'tc-bar', key: 'bar1' }, [
						input('ledger-kw', '关键词过滤（实体/键/值…）'),
						h('button', { 'data-action': 'ledger-run' }, '过滤'),
					]),
					h('div', { className: 'tc-bar', key: 'bar2' }, [
						input('factsat-turn', `重放第 N 轮（当前 ${overview?.currentTurn ?? '—'}）`),
						h('button', { 'data-action': 'factsat-run' }, '重放'),
					]),
					factsat ? h(FactsAtView, { data: factsat, key: 'fa' }) : null,
					h(LedgerView, { data: ledger, key: 'v' }),
				] : null,
				tab === 'pledges' ? h(PledgesView, { data: pledges, key: 'v' }) : null,
				tab === 'recall' ? [
					h('div', { className: 'tc-bar', key: 'bar' }, [
						input('recall-q', '查询词（如：迁移方案 / 部署环境）'),
						h('button', { 'data-action': 'recall-run' }, '检索'),
					]),
					h(RecallView, { res: recallRes, key: 'v' }),
				] : null,
				tab === 'eval' ? [
					h('div', { className: 'tc-bar', key: 'bar' }, [
						h('button', { 'data-action': 'eval-run' }, '跑评测'),
					]),
					h(EvalView, { res: evalRes, key: 'v' }),
				] : null,
			]);
		}

		// ── 三步挂 tab ─────────────────────────────────────────────────────────
		const TAB_ID = 'taichu-memory';
		const TAB_KIND = 'taichu-memory';

		function tabDefinition() {
			return {
				id: TAB_ID,
				kind: TAB_KIND,
				priority: 'extension',
				title: () => '☰ 太初',
				guide: [{
					order: 91,
					title: () => '太初记忆账本',
					description: () => '时点世界模型账本：三本账 / 时点重放 / 召回 / 评测',
				}],
			};
		}

		function registerTaichuTab(ctx, Panel) {
			ctx.effect(
				() => ctx.sidebarRightTabs.register(tabDefinition()),
				'taichu-memory: 右侧栏 tab 类型',
			);
			ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
				name: 'sidebar.right.pane.tab',
				key: TAB_ID,
				inject: () => ({}),
			}, Panel)), 'taichu-memory: 右侧栏 tab 内容');
		}

		function openTaichuTab(ctx, opts = {}) {
			const timer = opts.timer ?? setTimeout;
			const log = opts.log ?? console;
			const maxTries = opts.maxTries ?? 120;
			let tries = 0;
			let opened = false;
			let disposed = false;
			const attempt = () => {
				if (disposed || opened) return true;
				try {
					ctx.sidebarRight.openTab(TAB_KIND);
					opened = true;
					log.info('[taichu-memory] 已打开右侧栏 tab（太初）');
					return true;
				} catch (error) {
					tries += 1;
					if (tries < maxTries) timer(attempt, 250);
					else log.warn('[taichu-memory] 自动打开右侧栏 tab 失败，可从右侧栏 guide 页手动进入（"太初记忆账本"）', error);
					return false;
				}
			};
			timer(attempt, 400);
			return () => { disposed = true; };
		}

		function apply(ctx) {
			console.info('[taichu-memory] client apply v' + PLUGIN_VERSION + ' — 注册右侧栏 tab');
			try {
				registerTaichuTab(ctx, (props) => TaichuPanel(props));
			} catch (error) {
				console.error('[taichu-memory] 右侧栏 tab 注册失败（可从右侧栏 guide 页手动进入）', error);
			}
			// 自动展开：/panel-config 拿 autoOpenPanel（缺省 true；fetch 失败也 true——
			// 自动打开是锦上添花，不该被服务可用性绑架）。关掉只是关掉这一次。
			try {
				let openedByAuto = null;
				let disposed = false;
				if (typeof ctx.effect === 'function') {
					ctx.effect(() => () => {
						disposed = true;
						if (typeof openedByAuto === 'function') openedByAuto();
					}, 'taichu-memory: 自动打开 tab');
				}
				const gate = (typeof fetch === 'function')
					? apiGet('panel-config').then(
						(cfg) => cfg?.autoOpenPanel !== false,
						() => true)
					: Promise.resolve(true);
				gate.then((shouldOpen) => {
					if (disposed || !shouldOpen || openedByAuto) return;
					try { openedByAuto = openTaichuTab(ctx); } catch (error) {
						console.warn('[taichu-memory] 自动打开右侧栏 tab 失败，可从右侧栏 guide 页手动进入', error);
					}
				}, () => {});
			} catch (error) {
				console.warn('[taichu-memory] 自动打开右侧栏 tab 失败', error);
			}
		}

		module.exports = {
			inject,
			apply,
			PLUGIN_VERSION,
			__internals: { API_BASE, FENCE, tabDefinition, admissionForTest: null },
		};
		return module.exports;
	},
});
