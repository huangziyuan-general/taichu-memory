// lib/client.js — 太初面板的浏览器半（左侧导航项 + 主区域大面板）。
//
// ⚠️ 这是经典脚本，宿主 client-modules 按 CJS factory 执行（dsh-novel-forge 同款
// 产物形态）——手写、不走 esbuild：React 由宿主模块表提供（require('react')），
// 太初不打包任何依赖、没有任何构建步骤，改完这个文件重启 dsh 即生效。
//
// 面板契约（仿 dsh-mnemon / misakanet 的主视图形态，不进右侧栏）：
//   ① ctx.slots.inject('sidebar.panellist', …) + register({id: PANEL_ID}) —— 左栏图标
//   ② ctx.slots.inject('main', …) + register({key: PANEL_ID}) —— 主区页面
//   两者用同一个 PANEL_ID：宿主用 sidebar 项的 id dispatch 到 main 的 key。
//   main 乘员无会话绑定（浏览器级视图），每切 tab 从盘上重读真相。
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
		const PLUGIN_VERSION = '0.6.0';

		// 与 lib/web.js 对账的两个常量。
		const API_BASE = '/api/taichu';
		const FENCE = 'x-taichu-fence';
		const FETCH_TIMEOUT_MS = 12000;

		const inject = ['slots'];

		// ── api ────────────────────────────────────────────────────────────────
		// 仿 novel-forge：abort 分类给友好文案；同源 GET 在宿主里偶发被 AbortSignal
		// 取消（"signal is aborted without reason"），不该把底层串直接糊到用户脸上。
		const inflight = new Map();
		async function apiGet(action, params = {}, opts = {}) {
			const q = new URLSearchParams({ action, ...params });
			const key = `${action}?${q}`;
			if (!opts.fresh && inflight.has(key)) return inflight.get(key);
			const run = (async () => {
				const ctl = new AbortController();
				const timer = setTimeout(() => ctl.abort('timeout'), FETCH_TIMEOUT_MS);
				try {
					const res = await fetch(`${API_BASE}?${q}`, { headers: { [FENCE]: '1', 'content-type': 'application/json' }, signal: ctl.signal });
					let body;
					try { body = await res.json(); } catch {
						throw new Error(`响应不是 JSON（HTTP ${res.status}）——面板可能过期，硬刷新（Cmd+Shift+R）后再试`);
					}
					if (!body || body.ok !== true) throw new Error(body?.error?.message ?? `HTTP ${res.status}`);
					return body.value;
				} catch (error) {
					if (error?.name === 'AbortError') {
						const timedOut = ctl.signal.reason === 'timeout';
						throw new Error(timedOut
							? `请求超时：${action}（${FETCH_TIMEOUT_MS / 1000} 秒无响应，服务可能没起或被浏览器扩展拦截）`
							: `请求被宿主取消：${action}——重试一次，或硬刷新（Cmd+Shift+R）`);
					}
					throw error;
				} finally {
					clearTimeout(timer);
					inflight.delete(key);
				}
			})();
			inflight.set(key, run);
			return run;
		}

		// ── 样式：一次注入，scoped 到面板根 ────────────────────────────────────
		const STYLE_ID = 'taichu-panel-style';
		function ensureStyles() {
			if (document.getElementById(STYLE_ID)) return;
			const el = document.createElement('style');
			el.id = STYLE_ID;
			el.textContent = `
				[data-taichu-panel]{
				  --tc-bg:#080c14; --tc-cyan:#22d3ee; --tc-pink:#f472b6; --tc-amber:#fbbf24;
				  --tc-red:#e0524e; --tc-red-soft:rgba(224,82,78,.14);
				  --tc-line:rgba(130,160,200,.22); --tc-line-soft:rgba(130,160,200,.1);
				  --tc-surface:rgba(20,32,52,.55); --tc-surface-2:rgba(34,211,238,.09);
				  --tc-ink:#dbe7f5; --tc-dim:rgba(190,210,235,.45);
				  --tc-radius:14px;
				  font-size:14px; color:var(--tc-ink); line-height:1.6;
				  font-family:ui-monospace,SFMono-Regular,Menlo,monospace;
				  position:relative; isolation:isolate;
				}
				[data-taichu-panel] *{box-sizing:border-box}
				[data-taichu-panel] ::selection{background:rgba(34,211,238,.25)}
				[data-taichu-panel]::before{
				  content:"";position:absolute;inset:0;z-index:-1;pointer-events:none;
				  background:radial-gradient(ellipse 70% 45% at 50% -10%,rgba(34,211,238,.12),transparent 70%),
				             radial-gradient(ellipse 50% 40% at 90% 100%,rgba(244,114,182,.07),transparent 70%);
				}

				/* 品牌头 */
				.tc-head{display:flex;align-items:center;gap:13px;padding:4px 4px 18px;margin-bottom:18px;
				  border-bottom:1px solid transparent;border-image:linear-gradient(90deg,var(--tc-cyan),transparent) 1}
				.tc-mark{width:38px;height:38px;flex:0 0 38px;display:inline-flex;align-items:center;justify-content:center;
				  border-radius:10px;background:radial-gradient(circle,rgba(34,211,238,.2),transparent 70%);
				  border:1px solid rgba(34,211,238,.35);box-shadow:0 0 18px rgba(34,211,238,.25),inset 0 0 12px rgba(34,211,238,.12)}
				.tc-brand{font-weight:800;font-size:21px;letter-spacing:3px;color:var(--tc-cyan);
				  filter:drop-shadow(0 0 8px rgba(34,211,238,.4))}
				@supports (-webkit-background-clip:text) or (background-clip:text){
				  .tc-brand{background:linear-gradient(135deg,#fff,var(--tc-cyan));-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}
				}
				.tc-ver{font-size:10px;color:var(--tc-dim);margin-left:auto;white-space:nowrap;letter-spacing:.5px}

				/* 分段导航 */
				.tc-nav{display:flex;gap:3px;flex-wrap:wrap;padding:4px;margin-bottom:20px;
				  background:linear-gradient(180deg,rgba(34,211,238,.05),transparent);
				  border:1px solid var(--tc-line-soft);border-radius:12px;width:max-content;max-width:100%}
				.tc-nav button{appearance:none;background:transparent;border:1px solid transparent;color:var(--tc-ink);
				  border-radius:8px;padding:7px 15px;cursor:pointer;font-size:12px;font-weight:700;letter-spacing:1px;
				  opacity:.55;transition:all .2s;font-family:inherit}
				.tc-nav button:hover{opacity:.9;background:var(--tc-surface-2)}
				.tc-nav button[data-on="1"]{opacity:1;color:#061018;border-color:var(--tc-cyan);
				  background:linear-gradient(135deg,var(--tc-cyan),#5eead4);box-shadow:0 0 16px rgba(34,211,238,.45)}

				/* 状态条 / 错误 */
				.tc-err{border:1px solid var(--tc-red);background:var(--tc-red-soft);border-radius:10px;
				  padding:9px 12px;color:#ff8a85;font-size:12px;margin-bottom:12px}
				.tc-hint{font-size:11.5px;color:var(--tc-dim);padding:3px 0;line-height:1.7}

				/* 卡片 / 分区（HUD 角标） */
				.tc-card{position:relative;background:var(--tc-surface);border:1px solid var(--tc-line-soft);
				  border-radius:var(--tc-radius);padding:16px 18px;margin-bottom:12px;
				  backdrop-filter:blur(6px);transition:border-color .2s,box-shadow .2s}
				.tc-card:hover{border-color:rgba(34,211,238,.35);box-shadow:0 0 20px rgba(34,211,238,.07)}
				.tc-card::before,.tc-card::after{content:"";position:absolute;width:9px;height:9px;pointer-events:none;opacity:.5}
				.tc-card::before{top:-1px;left:-1px;border-top:1px solid var(--tc-cyan);border-left:1px solid var(--tc-cyan);border-radius:14px 0 0 0}
				.tc-card::after{bottom:-1px;right:-1px;border-bottom:1px solid var(--tc-pink);border-right:1px solid var(--tc-pink);border-radius:0 0 14px 0}
				.tc-card h3{margin:0 0 12px;font-size:10px;color:var(--tc-cyan);font-weight:700;
				  letter-spacing:2px;text-transform:uppercase;display:flex;align-items:center;gap:8px}
				.tc-card h3::before{content:"";width:3px;height:11px;background:var(--tc-cyan);box-shadow:0 0 8px var(--tc-cyan)}
				.tc-sect{margin:22px 0 10px;font-size:11px;font-weight:700;color:var(--tc-cyan);
				  letter-spacing:2px;display:flex;align-items:center;gap:9px;text-transform:uppercase}
				.tc-sect::before{content:"";width:3px;height:12px;background:var(--tc-cyan);box-shadow:0 0 8px var(--tc-cyan)}
				.tc-sect::after{content:"";flex:1;height:1px;background:linear-gradient(90deg,var(--tc-line),transparent)}

				/* KPI 网格 */
				.tc-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-bottom:12px}
				.tc-grid .tc-card{margin-bottom:0;display:flex;flex-direction:column;justify-content:center;min-height:98px}
				.tc-num{font-size:33px;font-weight:800;line-height:1.1;letter-spacing:-1px;color:var(--tc-cyan);
				  filter:drop-shadow(0 0 10px rgba(34,211,238,.5))}
				@supports (-webkit-background-clip:text) or (background-clip:text){
				  .tc-num{background:linear-gradient(180deg,#fff,var(--tc-cyan));-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}
				}
				.tc-num-muted{font-size:22px;font-weight:700;color:var(--tc-dim);font-variant-numeric:tabular-nums}
				.tc-label{font-size:10px;color:var(--tc-dim);letter-spacing:1.5px;text-transform:uppercase}
				.tc-row{display:flex;justify-content:space-between;gap:12px;padding:6px 0;font-size:12.5px}
				.tc-row+.tc-row{border-top:1px dashed var(--tc-line-soft)}
				.tc-path{font-size:11px;color:var(--tc-dim);word-break:break-all}

				/* 徽章 / 记号 */
				.tc-badge{display:inline-block;font-size:10px;font-weight:700;border:1px solid var(--tc-line);
				  border-radius:4px;padding:1px 6px;margin-left:6px;color:var(--tc-dim);vertical-align:middle}
				.tc-badge.red{border-color:var(--tc-red);color:#ff8a85;background:var(--tc-red-soft)}
				.tc-bad{color:#ff8a85}
				.tc-dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:#4ade80;
				  margin-right:7px;box-shadow:0 0 10px #4ade80}
				.tc-dot.off{background:var(--tc-red);box-shadow:0 0 10px var(--tc-red)}

				/* 工具条 / 输入 */
				.tc-bar{display:flex;gap:8px;margin:12px 0 14px;align-items:center}
				.tc-bar input{flex:1;background:rgba(8,14,24,.6);border:1px solid var(--tc-line);color:var(--tc-ink);
				  border-radius:9px;padding:8px 12px;font-size:12px;min-width:0;font-family:inherit}
				.tc-bar input:focus{outline:none;border-color:var(--tc-cyan);box-shadow:0 0 0 3px rgba(34,211,238,.12)}
				.tc-bar input::placeholder{color:var(--tc-dim)}
				.tc-bar button{background:linear-gradient(135deg,var(--tc-cyan),#5eead4);border:0;color:#061018;
				  border-radius:9px;padding:8px 16px;cursor:pointer;font-size:12px;font-weight:800;letter-spacing:.5px;
				  white-space:nowrap;box-shadow:0 0 14px rgba(34,211,238,.3);transition:transform .12s,box-shadow .15s;font-family:inherit}
				.tc-bar button:hover{box-shadow:0 0 22px rgba(34,211,238,.55)}
				.tc-bar button:active{transform:translateY(1px)}

				/* 列表项 */
				.tc-hit{border-top:1px dashed var(--tc-line-soft);padding:10px 0;font-size:12.5px}
				.tc-hit:first-of-type{border-top:0}
				.tc-src{color:var(--tc-cyan);font-size:11px;font-weight:700;text-shadow:0 0 8px rgba(34,211,238,.4)}
				.tc-quote{color:var(--tc-ink);opacity:.85;margin-top:3px;word-break:break-word;font-size:12px}
				.tc-case{display:flex;gap:10px;padding:7px 0;font-size:12px;align-items:baseline;border-top:1px dashed var(--tc-line-soft)}
				.tc-case:first-of-type{border-top:0}
				.tc-mark{font-weight:800;flex:0 0 14px}

				/* 空状态 */
				.tc-empty{text-align:center;padding:28px 16px}
				.tc-empty-mark{font-size:28px;color:var(--tc-cyan);line-height:1;margin-bottom:8px;text-shadow:0 0 14px var(--tc-cyan)}
				.tc-empty-title{font-size:13px;font-weight:700;color:var(--tc-ink);margin-bottom:5px}
				.tc-empty-sub{font-size:11px;color:var(--tc-dim);line-height:1.8}

				/* ── 记忆星图 ─────────────────────────────────────────────────────── */
				.tc-star{position:relative;border:1px solid var(--tc-line-soft);border-radius:var(--tc-radius);
				  background:radial-gradient(circle at 50% 45%,rgba(34,211,238,.07),transparent 60%),
				             repeating-linear-gradient(0deg,transparent,transparent 39px,rgba(130,160,200,.035) 40px),
				             repeating-linear-gradient(90deg,transparent,transparent 39px,rgba(130,160,200,.035) 40px),
				             rgba(6,10,18,.75);
				  overflow:hidden}
				.tc-star::after{content:"";position:absolute;inset:0;pointer-events:none;
				  background:linear-gradient(0deg,transparent 50%,rgba(34,211,238,.025) 50%);
				  background-size:100% 4px;animation:tc-scan 8s linear infinite}
				@keyframes tc-scan{from{background-position:0 0}to{background-position:0 400px}}
				.tc-star-svg{display:block;width:100%;height:auto;max-height:560px}
				.tc-core-ring{fill:none;stroke:var(--tc-cyan);stroke-width:1;opacity:.35;
				  stroke-dasharray:6 10;transform-origin:center;animation:tc-spin 18s linear infinite}
				.tc-core-ring2{fill:none;stroke:var(--tc-pink);stroke-width:1.5;opacity:.5;
				  stroke-dasharray:20 8;transform-origin:center;animation:tc-spin 12s linear infinite reverse}
				.tc-core-dot{fill:rgba(34,211,238,.18);stroke:var(--tc-cyan);stroke-width:2;
				  filter:drop-shadow(0 0 14px var(--tc-cyan));animation:tc-pulse 3s ease-in-out infinite}
				.tc-core-label{fill:#fff;font-size:11px;font-weight:800;letter-spacing:2px;filter:drop-shadow(0 0 6px var(--tc-cyan))}
				@keyframes tc-spin{to{transform:rotate(360deg)}}
				@keyframes tc-pulse{0%,100%{opacity:.85}50%{opacity:.4}}
				.tc-edge{stroke-width:1.2;opacity:.5;stroke-dasharray:5 7;animation:tc-flow 2s linear infinite}
				.tc-edge.dim{opacity:.08}
				.tc-edge.broken{stroke-dasharray:2 4;opacity:.85}
				@keyframes tc-flow{to{stroke-dashoffset:-24}}
				.tc-node{cursor:pointer;transition:opacity .2s}
				.tc-node.dim{opacity:.18}
				.tc-node-halo{opacity:.12;filter:blur(4px)}
				.tc-node-dot{filter:drop-shadow(0 0 6px currentColor)}
				.tc-node.active .tc-node-halo{opacity:.35;filter:blur(6px)}
				.tc-node-label{fill:var(--tc-ink);font-size:11px;opacity:.75;pointer-events:none}
				.tc-legend{position:absolute;left:14px;bottom:12px;display:flex;gap:14px;flex-wrap:wrap;font-size:10px;color:var(--tc-dim)}
				.tc-legend-item{display:inline-flex;align-items:center;gap:5px}
				.tc-lg{display:inline-block;width:7px;height:7px;border-radius:50%}
				.tc-lg.fact{background:var(--tc-cyan);box-shadow:0 0 7px var(--tc-cyan)}
				.tc-lg.cognition{background:var(--tc-pink);box-shadow:0 0 7px var(--tc-pink)}
				.tc-lg.pledge{background:var(--tc-amber);box-shadow:0 0 7px var(--tc-amber)}
				.tc-lg.entity{background:#e0524e;box-shadow:0 0 7px #e0524e}
				.tc-graph-note{position:absolute;right:14px;top:12px;font-size:10px;color:var(--tc-amber);
				  opacity:.85;letter-spacing:.3px}
				.tc-star-head{display:flex;align-items:baseline;gap:12px;margin:2px 2px 12px}
				.tc-star-title{font-size:13px;font-weight:800;letter-spacing:2px;color:var(--tc-cyan);
				  text-shadow:0 0 10px rgba(34,211,238,.5)}
				.tc-star-meta{font-size:10px;color:var(--tc-dim);margin-left:auto}
				.tc-star-detail{margin-top:12px;padding:11px 14px;border:1px solid rgba(34,211,238,.3);
				  border-radius:10px;background:var(--tc-surface-2);font-size:12px;display:flex;gap:10px;align-items:baseline}
				.tc-star-detail-label{font-size:10px;color:var(--tc-cyan);letter-spacing:1px}
				.tc-star-detail strong{color:var(--tc-ink)}
				.tc-star-detail .tc-hint{margin-left:auto}`;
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

		// ── 记忆星图：账本 → 图（节点=实体/主体，边=账本条目）──────────────────
		// 纯函数，零依赖。空账本时返回 demo 图（标注 demo=true），面板永远有可见星图。
		const STAR_KINDS = {
			fact: { color: '#22d3ee', label: '事实' },
			cognition: { color: '#f472b6', label: '认知' },
			pledge: { color: '#fbbf24', label: '承诺' },
		};

		function buildStarGraph(ledger) {
			const nodes = new Map();
			const edges = [];
			const node = (id, kind, label) => {
				let n = nodes.get(id);
				if (!n) { n = { id, kind, label, deg: 0 }; nodes.set(id, n); }
				n.deg += 1;
				return n;
			};
			const facts = ledger?.facts ?? [];
			const cognition = ledger?.cognition ?? [];
			const pledges = ledger?.pledges ?? [];
			for (const f of facts) {
				const a = node(`e:${f.entity}`, 'entity', f.entity);
				const b = node(`v:${f.entity}:${f.key}`, 'fact', `${f.key}=${f.value ?? ''}`);
				edges.push({ a: a.id, b: b.id, kind: 'fact', label: `${f.key} → ${String(f.value ?? '')}`, turn: f.turn });
			}
			for (const c of cognition) {
				const a = node(`s:${c.subject}`, 'entity', c.subject);
				const b = node(`i:${c.subject}:${c.info}`, 'cognition', c.info);
				edges.push({ a: a.id, b: b.id, kind: 'cognition', label: `${c.verb === 'knows' ? '知道' : '不知道'} · ${c.info}`, turn: c.turn });
			}
			for (const p of pledges) {
				const a = node(`s:${p.subject}`, 'entity', p.subject);
				const b = node(`p:${p.id}`, 'pledge', p.action ?? p.id);
				edges.push({ a: a.id, b: b.id, kind: p.status === 'broken' ? 'broken' : 'pledge', label: `${p.action ?? ''}（${p.status}）`, turn: p.createdTurn });
			}
			const demo = nodes.size === 0;
			if (demo) {
				const samples = [
					['agent', 'entity', 'agent'], ['user', 'entity', 'user'], ['部署', 'entity', '部署'],
					['架构决策', 'fact', '架构=分层'], ['偏好·简洁', 'cognition', '偏好·简洁'],
					['P1 交付', 'pledge', 'P1 交付'], ['来源 A', 'fact', 'source#anchor'],
				];
				for (const [id, kind, label] of samples) node(`demo:${id}`, kind, label);
				const ids = [...nodes.keys()];
				edges.push(
					{ a: ids[0], b: ids[3], kind: 'fact', label: '架构=分层', turn: 1 },
					{ a: ids[0], b: ids[4], kind: 'cognition', label: '知道 · 偏好简洁', turn: 2 },
					{ a: ids[1], b: ids[5], kind: 'pledge', label: '交付方案（未决）', turn: 3 },
					{ a: ids[2], b: ids[6], kind: 'fact', label: 'source 引文', turn: 4 },
					{ a: ids[0], b: ids[1], kind: 'fact', label: '事实关联', turn: 2 },
				);
			}
			return { nodes: [...nodes.values()], edges, demo };
		}

		function StarGraph({ graph, active, onPick }) {
			if (!graph || graph.nodes.length === 0) return null;
			const W = 900, H = 520, CX = W / 2, CY = H / 2;
			const ns = graph.nodes;
			const edges = graph.edges;
			// 分层环形布局：实体节点内环、属性节点外环，核心居中
			const entities = ns.filter((n) => n.kind === 'entity');
			const satellites = nodes => nodes.filter((n) => n.kind !== 'entity');
			const place = (list, radius, offset) => list.map((n, i) => {
				const ang = offset + (i / Math.max(1, list.length)) * Math.PI * 2 - Math.PI / 2;
				return { ...n, x: CX + Math.cos(ang) * radius, y: CY + Math.sin(ang) * radius * 0.72 };
			});
			const centers = entities.length <= 1
				? entities.map((n, i) => ({ ...n, x: CX, y: CY }))
				: place(entities, Math.min(150, 60 + entities.length * 10), 0);
			const outer = place(satellites(ns), Math.min(320, 200 + Math.min(edges.length, 12) * 9), 0.35);
			const pos = new Map([...centers, ...outer].map((n) => [n.id, n]));
			const center = { x: CX, y: CY };
			const R = (n) => (n.kind === 'entity' ? 7 : 4) + Math.min(6, n.deg * 2);
			const colorOf = (kind) => kind === 'entity' ? '#e2e8f0' : (STAR_KINDS[kind]?.color ?? '#94a3b8');
			const activeId = active?.id ?? null;
			const connected = active ? new Set([active.id, ...edges.filter((e) => e.a === active.id || e.b === active.id).flatMap((e) => [e.a, e.b])]) : null;
			return h('div', { className: 'tc-star', 'data-action': 'star-bg' }, [
				h('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'xMidYMid meet', className: 'tc-star-svg' }, [
					// 中心核心：双层旋转光环 + 脉冲
					h('g', { className: 'tc-core', key: 'core', transform: `translate(${CX} ${CY})` }, [
						h('circle', { cx: 0, cy: 0, r: 46, className: 'tc-core-ring' }),
						h('circle', { cx: 0, cy: 0, r: 30, className: 'tc-core-ring2' }),
						h('circle', { cx: 0, cy: 0, r: 14, className: 'tc-core-dot' }),
						h('text', { x: 0, y: 4, className: 'tc-core-label', textAnchor: 'middle' }, '太初'),
					]),
					// 边
					...edges.map((e, i) => {
						const A = pos.get(e.a); const B = pos.get(e.b);
						if (!A || !B) return null;
						const dim = active && e.a !== active.id && e.b !== active.id;
						return h('line', {
							key: `e${i}`, x1: A.x, y1: A.y, x2: B.x, y2: B.y,
							stroke: STAR_KINDS[e.kind === 'broken' ? 'pledge' : e.kind]?.color ?? '#666',
							className: `tc-edge${dim ? ' dim' : ''}${e.kind === 'broken' ? ' broken' : ''}`,
						});
					}),
					// 节点
					...ns.map((n, i) => {
						const p = pos.get(n.id);
						const r = 5 + Math.min(n.deg, 6) * 1.6;
						const c = n.kind === 'entity' ? '#e0524e' : (STAR_KINDS[n.kind]?.color ?? '#888');
						const dim = active && active.id !== n.id && !edges.some((e) => (e.a === active.id && e.b === n.id) || (e.b === active.id && e.a === n.id));
						return h('g', {
							key: `n${i}`, className: `tc-node${dim ? ' dim' : ''}${active?.id === n.id ? ' active' : ''}`,
							'data-action': 'star-node', 'data-id': n.id,
						}, [
							h('circle', { cx: p.x, cy: p.y, r: r + 7, fill: c, className: 'tc-node-halo' }),
							h('circle', { cx: p.x, cy: p.y, r, fill: c, className: 'tc-node-dot' }),
							h('text', { x: p.x, y: p.y - r - 8, className: 'tc-node-label', textAnchor: 'middle' }, n.label.length > 12 ? `${n.label.slice(0, 12)}…` : n.label),
						]);
					}),
				]),
				// 图例
				h('div', { className: 'tc-legend', key: 'lg' }, [
					h('span', { className: 'tc-legend-item', key: '1' }, h('i', { className: 'tc-lg fact' }), '事实'),
					h('span', { className: 'tc-legend-item', key: '2' }, h('i', { className: 'tc-lg cognition' }), '认知'),
					h('span', { className: 'tc-legend-item', key: '3' }, h('i', { className: 'tc-lg pledge' }), '承诺'),
					h('span', { className: 'tc-legend-item', key: '4' }, h('i', { className: 'tc-lg entity' }), '实体'),
				]),
				graph.demo ? h('div', { className: 'tc-graph-note', key: 'note' }, '○ 演示星图 · 等待账本数据（用 taichu_remember / taichu_index 写入后自动切换为真实图谱）') : null,
			]);
		}

		// ── 视图（纯渲染，只读 props.data）────────────────────────────────────
		function OverviewView({ data }) {
			if (!data) return null;
			const { ledgers, index, root, currentTurn } = data;
			const total = (ledgers.facts.rows ?? 0) + (ledgers.cognition.rows ?? 0) + (ledgers.pledges.rows ?? 0);
			return [
				h('div', { className: 'tc-grid', key: 'g1' }, [
					h('div', { className: 'tc-card', key: 'turn' }, [
						h('div', { className: 'tc-label' }, '当前轮号'),
						h('div', { className: currentTurn == null ? 'tc-num-muted' : 'tc-num' }, String(currentTurn ?? '—')),
					]),
					h('div', { className: 'tc-card', key: 'facts' }, [
						h('div', { className: 'tc-label' }, '事实账'),
						h('div', { className: ledgers.facts.rows > 0 ? 'tc-num' : 'tc-num-muted' }, String(ledgers.facts.rows)),
						h('div', { className: 'tc-hint' }, fmtBytes(ledgers.facts.file?.bytes)),
					]),
					h('div', { className: 'tc-card', key: 'cog' }, [
						h('div', { className: 'tc-label' }, '认知账'),
						h('div', { className: ledgers.cognition.rows > 0 ? 'tc-num' : 'tc-num-muted' }, String(ledgers.cognition.rows)),
						h('div', { className: 'tc-hint' }, fmtBytes(ledgers.cognition.file?.bytes)),
					]),
					h('div', { className: 'tc-card', key: 'pl' }, [
						h('div', { className: 'tc-label' }, '承诺账'),
						h('div', { className: ledgers.pledges.rows > 0 ? 'tc-num' : 'tc-num-muted' },
							h('span', null, String(ledgers.pledges.rows)),
							ledgers.pledges.overdue > 0
								? h('span', { className: 'tc-badge red' }, `超期 ${ledgers.pledges.overdue}`)
								: h('span', { className: 'tc-badge' }, `未决 ${ledgers.pledges.open}`)),
						h('div', { className: 'tc-hint' }, fmtBytes(ledgers.pledges.file?.bytes)),
					]),
				]),
				total === 0 ? h('div', { className: 'tc-card', key: 'empty' },
					h('div', { className: 'tc-empty' }, [
						h('div', { className: 'tc-empty-mark' }, '◌'),
						h('div', { className: 'tc-empty-title' }, '账本还是空的'),
						h('div', { className: 'tc-empty-sub' }, '让 agent 用 taichu_remember 记一件事，或 taichu_index 存一份来源；三本账就会长出来。'),
					])) : null,
				h('div', { className: 'tc-card', key: 'idx' }, [
					h('h3', null, '召回索引'),
					index.available
						? [
							h('div', { className: 'tc-row', key: 'm' }, h('span', { className: 'tc-label' }, '状态'),
								h('span', null, h('span', { className: 'tc-dot' }), '可用')),
							h('div', { className: 'tc-row' }, h('span', { className: 'tc-label' }, '模式'), h('span', null, index.mode === 'hybrid' ? '混合（词法+向量）' : '词法')),
							h('div', { className: 'tc-row' }, h('span', { className: 'tc-label' }, '块数'), h('span', null, String(index.chunks))),
							h('div', { className: 'tc-row' }, h('span', { className: 'tc-label' }, '向量数'), h('span', null, String(index.vectors))),
						]
						: [h('div', { className: 'tc-row', key: 's' }, h('span', { className: 'tc-label' }, '状态'),
							h('span', { className: 'tc-bad' }, h('span', { className: 'tc-dot off' }), '不可用')),
							h('div', { className: 'tc-hint', key: 'r' }, index.reason ?? '未知')],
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
			['overview', '总览'], ['star', '星图'], ['ledger', '账本'], ['pledges', '承诺'], ['recall', '召回'], ['eval', '评测'],
		];

		function TaichuPanel() {
			const [tab, setTab] = useState('overview');
			const [overview, setOverview] = useState(null);
			const [ledger, setLedger] = useState(null);
			const [factsat, setFactsat] = useState(null);
			const [pledges, setPledges] = useState(null);
			const [recallRes, setRecallRes] = useState(null);
			const [evalRes, setEvalRes] = useState(null);
			const [starNode, setStarNode] = useState(null);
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
				if (tab === 'star') run(async () => setLedger(await apiGet('ledger')));
				if (tab === 'ledger') run(async () => setLedger(await apiGet('ledger')));
				if (tab === 'pledges') run(async () => setPledges(await apiGet('pledges')));
				if (tab === 'eval' && evalRes === null) run(async () => {
					// 宿主偶发 abort（"signal is aborted"）：静默重试一次再报错
					try { setEvalRes(await apiGet('eval')); }
					catch (e1) {
						if (!String(e1?.message ?? e1).includes('请求被宿主取消')) throw e1;
						setErr('首次请求被宿主取消，重试中…');
						setEvalRes(await apiGet('eval', {}, { fresh: true }));
					}
				});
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
					if (action === 'star-node') {
						const id = t.getAttribute('data-id');
						const g = buildStarGraph(ledger);
						setStarNode((prev) => (prev?.id === id ? null : g.nodes.find((n) => n.id === id) ?? null));
					}
					if (action === 'star-bg') setStarNode(null);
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
					if (action === 'eval-run') run(async () => setEvalRes(await apiGet('eval', {}, { fresh: true })));
				};
				el.addEventListener('click', onClick);
				return () => el.removeEventListener('click', onClick);
			}, []);

			const input = (inKey, placeholder) => h('input', {
				'data-in': inKey, placeholder,
			});

			return h('div', { 'data-taichu-panel': '1', ref: rootRef }, [
				h('div', { className: 'tc-head', key: 'head' }, [
					h('span', { className: 'tc-mark' }, h(TaichuGlyph, { size: 20 })),
					h('span', { className: 'tc-brand' }, '太初'),
					h('span', { className: 'tc-ver' }, `v${PLUGIN_VERSION} · 时点世界模型账本`),
				]),
				h('div', { className: 'tc-nav', key: 'nav' },
					TABS.map(([k, label]) => h('button', {
						key: k, 'data-action': 'tab', 'data-tab': k, 'data-on': tab === k ? '1' : '0',
					}, label))),
				err ? h('div', { className: 'tc-err', key: 'err' }, err) : null,
				busy ? h('div', { className: 'tc-hint', key: 'busy' }, '读取账本…') : null,
				tab === 'overview' ? h(OverviewView, { data: overview, key: 'v' }) : null,
				tab === 'star' ? [
					(() => {
						const g = buildStarGraph(ledger);
						return [
							h('div', { className: 'tc-star-head', key: 'sh' }, [
								h('span', { className: 'tc-star-title' }, '记忆星图'),
								h('span', { className: 'tc-star-meta' }, `${g.nodes.length} 节点 · ${g.edges.length} 关联${g.demo ? ' · 演示' : ''}`),
							]),
							h(StarGraph, { graph: g, active: starNode, key: 'sg' }),
							starNode ? h('div', { className: 'tc-star-detail', key: 'sd' }, [
								h('span', { className: 'tc-star-detail-label' }, '选中节点'),
								h('strong', null, starNode.label),
								h('span', { className: 'tc-hint' }, `关联 ${starNode.deg} 条 · 点击空白处取消`),
							]) : null,
						];
					})(),
				] : null,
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

		// ── 左栏图标 + 主区面板（仿 dsh-mnemon / misakanet 的主视图形态）────
		const PANEL_ID = 'taichu-memory';

		// 太初字形：红色横杠 + 账本列表线 + 竖笔刷（呼应 logo），currentColor 随主题。
		function TaichuGlyph({ size, className } = {}) {
			const side = size || 22;
			return h('svg', {
				width: side, height: side, viewBox: '0 0 64 64', fill: 'none',
				className: className ? `taichu-glyph ${className}` : 'taichu-glyph',
				'aria-hidden': 'true', focusable: 'false',
				style: { display: 'block', flex: 'none' },
			}, [
				h('rect', { key: 'r', x: 12, y: 13, width: 40, height: 6, rx: 3, fill: '#e0524e' }),
				h('rect', { key: 'a', x: 12, y: 26, width: 28, height: 5, rx: 2, fill: 'currentColor' }),
				h('rect', { key: 'b', x: 12, y: 36, width: 22, height: 5, rx: 2, fill: 'currentColor' }),
				h('rect', { key: 'c', x: 12, y: 46, width: 16, height: 5, rx: 2, fill: 'currentColor' }),
				h('path', { key: 's', d: 'M39 25c.8 10 .2 22-1.5 34', stroke: 'currentColor', strokeWidth: 3, strokeLinecap: 'round', opacity: 0.85 }),
			]);
		}

		// 宿主以 IconProps `{size, active, className}` 调用；26px 图标座。
		function TaichuPanelIcon(props = {}) {
			return h('span', {
				style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', opacity: props.active ? 1 : 0.75 },
			}, h(TaichuGlyph, { size: props.size || 22, className: props.className }));
		}

		// main 乘员：无会话绑定，浏览器级视图；铺满主区，居中限宽，可滚动。
		function TaichuMainView() {
			return h('div', {
				style: { height: '100%', overflowY: 'auto', padding: '28px 32px 48px' },
			}, h('div', {
				style: { maxWidth: '960px', margin: '0 auto' },
			}, h(TaichuPanel)));
		}

		function apply(ctx) {
			// 样式注入：宿主在 apply 时 DOM 已就绪（上版漏调，面板是裸 HTML）
			if (typeof document !== 'undefined') ensureStyles();
			console.info('[taichu-memory] client apply v' + PLUGIN_VERSION + ' — 注册左栏图标 + 主区面板');
			// 每个注册单独兜住：丢一个 surface 不该让整个插件 fiber failed。
			const register = (slot, options, component, label) => {
				try {
					ctx.effect(() => ctx.slots.inject(slot, () => ctx.slots.register(options, component)), `taichu-memory: ${label}`);
				} catch (error) {
					console.warn(`[taichu-memory] ${label} 注册失败`, error);
				}
			};
			register('sidebar.panellist', { name: 'sidebar.panellist', id: PANEL_ID, order: 31, label: () => '太初' }, TaichuPanelIcon, '左栏图标');
			register('main', { name: 'main', key: PANEL_ID }, TaichuMainView, '主区面板');
		}

		module.exports = {
			inject,
			apply,
			PLUGIN_VERSION,
			__internals: { API_BASE, FENCE, PANEL_ID, TaichuGlyph, TaichuPanelIcon, TaichuMainView, apiGet, buildStarGraph, StarGraph, admissionForTest: null },
		};
		return module.exports;
	},
});
