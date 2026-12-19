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
		const PLUGIN_VERSION = '0.26.3';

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

		// 写面唯一入口：POST /candidates（采纳/拒绝候选）。永不静默重试——写操作重试可能重复落账。
		async function apiPost(action, payload = {}) {
			const ctl = new AbortController();
			const timer = setTimeout(() => ctl.abort('timeout'), FETCH_TIMEOUT_MS);
			try {
				const res = await fetch(`${API_BASE}?action=${encodeURIComponent(action)}`, {
					method: 'POST',
					headers: { [FENCE]: '1', 'content-type': 'application/json' },
					body: JSON.stringify(payload),
					signal: ctl.signal,
				});
				let body;
				try { body = await res.json(); } catch {
					throw new Error(`响应不是 JSON（HTTP ${res.status}）——面板可能过期，硬刷新（Cmd+Shift+R）后再试`);
				}
				if (!body || body.ok !== true) throw new Error(body?.error?.message ?? `HTTP ${res.status}`);
				return body.value;
			} catch (error) {
				if (error?.name === 'AbortError') {
					throw new Error(`请求超时：${action}——写操作超时不自动重试，先刷新账本确认是否已生效`);
				}
				throw error;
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
				/* 品牌头图标座：仅布局，无框无发光（评测 tab 的 .tc-mark 徽章样式在另一处，不受影响） */
				.tc-head-mark{width:38px;height:38px;flex:0 0 38px;display:inline-flex;align-items:center;justify-content:center}
				.tc-brand{font-weight:800;font-size:21px;letter-spacing:3px;color:var(--tc-cyan);
				  filter:drop-shadow(0 0 8px rgba(34,211,238,.4))}
				@supports (-webkit-background-clip:text) or (background-clip:text){
				  .tc-brand{background:linear-gradient(135deg,#fff,var(--tc-cyan));-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}
				}
				.tc-ver{font-size:10px;color:var(--tc-dim);margin-left:auto;white-space:nowrap;letter-spacing:.5px}

				/* 顶栏（panel-reorg）：路径 pill + 连接点 + 刷新 */
				.tc-phead{display:flex;align-items:center;gap:10px;margin:0 2px 16px;padding:6px 10px;
				  border:1px solid var(--tc-line-soft);border-radius:10px;background:var(--tc-surface)}
				.tc-phead-path{font-size:11px;color:var(--tc-dim);font-family:ui-monospace,monospace;letter-spacing:.2px;
				  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:46%}
				.tc-phead .tc-dot{margin-left:auto}
				.tc-phead-btn{appearance:none;background:transparent;border:1px solid var(--tc-line);color:var(--tc-ink);
				  font-size:11px;font-weight:700;border-radius:7px;padding:3px 12px;cursor:pointer;transition:all .15s;font-family:inherit}
				.tc-phead-btn:hover{border-color:var(--tc-cyan);color:var(--tc-cyan);background:var(--tc-surface-2)}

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
				.tc-subtabs{display:flex;gap:6px;flex-wrap:wrap;margin:-8px 0 14px}
			/* 系统状态首页（panel-reorg）：分区标题行 + 状态卡 + 状态点 */
			.tc-sec-head{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap;margin:2px 2px 14px}
			.tc-sec-title{margin:0;font-size:15px;font-weight:800;letter-spacing:1px;color:var(--tc-ink)}
			.tc-statchip{margin-left:auto;font-size:10px;font-weight:700;border:1px solid var(--tc-line);
			  border-radius:7px;padding:3px 10px;color:var(--tc-dim);letter-spacing:.5px}
			.tc-statchip.warn{border-color:var(--tc-amber);color:var(--tc-amber);background:rgba(245,158,11,.08)}
			.tc-sc{display:flex;gap:10px;align-items:flex-start;background:var(--tc-surface);
			  border:1px solid var(--tc-line-soft);border-radius:11px;padding:11px 13px}
			.tc-sc .tc-dot{margin:9px 0 0}
			.tc-dot.amber{background:#f59e0b;box-shadow:0 0 10px #f59e0b}
.tc-more{position:relative}
				.tc-more>summary{list-style:none;cursor:pointer;appearance:none;border:1px solid var(--tc-line-soft);
				  color:var(--tc-dim);border-radius:8px;padding:7px 13px;font-size:12px;font-weight:700;
				  letter-spacing:1px;opacity:.7;transition:all .2s;user-select:none}
				.tc-more>summary::-webkit-details-marker{display:none}
				.tc-more>summary:hover{opacity:1;color:var(--tc-ink);border-color:var(--tc-cyan)}
				.tc-more-grid{position:absolute;left:0;top:calc(100% + 6px);z-index:20;display:grid;
				  grid-template-columns:repeat(2,minmax(84px,1fr));gap:3px;padding:6px;min-width:210px;
				  background:var(--tc-surface);border:1px solid var(--tc-line);border-radius:11px;
				  box-shadow:0 12px 32px rgba(0,0,0,.5)}
				.tc-more-grid button{text-align:left}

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
				.tc-actions{display:flex;gap:8px;margin-top:9px}
				.tc-actions button{appearance:none;background:transparent;border:1px solid var(--tc-line);color:var(--tc-ink);
				  font-size:11px;font-weight:700;border-radius:7px;padding:3px 12px;cursor:pointer;transition:all .15s}
				.tc-actions button:hover{border-color:var(--tc-cyan);color:var(--tc-cyan);background:var(--tc-surface-2)}
				.tc-actions button[data-action="cand-reject"]:hover{border-color:var(--tc-red);color:#ff8a85;background:var(--tc-red-soft)}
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
				.tc-edge{stroke-width:1.4;opacity:.55;transition:opacity .2s}
				.tc-edge.dim{opacity:.1}
				.tc-edge.broken{stroke-dasharray:4 5;opacity:.9}
				.tc-node{cursor:pointer;transition:opacity .2s}
				.tc-node.dim{opacity:.15}
				.tc-node-halo{opacity:.14;filter:blur(5px)}
				.tc-node-dot{stroke:rgba(255,255,255,.55);stroke-width:.8;filter:drop-shadow(0 0 7px currentColor)}
				.tc-node.active .tc-node-halo{opacity:.4;filter:blur(8px)}
				.tc-node.active .tc-node-dot{stroke:#fff;stroke-width:1.6}
				.tc-node-label{fill:var(--tc-ink);font-size:11px;opacity:.9;pointer-events:none;
				  paint-order:stroke;stroke:rgba(6,10,18,.9);stroke-width:3px;stroke-linejoin:round}
				.tc-legend{position:absolute;left:14px;bottom:12px;display:flex;gap:14px;flex-wrap:wrap;font-size:10px;color:var(--tc-dim)}
				.tc-legend-item{display:inline-flex;align-items:center;gap:5px}
				.tc-lg{display:inline-block;width:7px;height:7px;border-radius:50%}
				.tc-lg.fact{background:var(--tc-cyan);box-shadow:0 0 7px var(--tc-cyan)}
				.tc-lg.cognition{background:var(--tc-pink);box-shadow:0 0 7px var(--tc-pink)}
				.tc-lg.pledge{background:var(--tc-amber);box-shadow:0 0 7px var(--tc-amber)}
				.tc-lg.entity{background:#e2e8f0;box-shadow:0 0 7px #e2e8f0}
				.tc-lg.broken{background:#ef4444;box-shadow:0 0 7px #ef4444}
				.tc-lg.derivation{background:#a78bfa;box-shadow:0 0 7px #a78bfa}
				.tc-graph-note{position:absolute;right:14px;top:12px;font-size:10px;color:var(--tc-amber);
				  opacity:.85;letter-spacing:.3px}
				.tc-star-head{display:flex;align-items:baseline;gap:12px;margin:2px 2px 12px}
				.tc-star-layout-toggle{display:inline-flex;gap:4px;background:var(--tc-surface-2);
				  border:1px solid var(--tc-line-soft);border-radius:9px;padding:3px;margin-left:auto}
				.tc-star-layout-toggle button{appearance:none;background:transparent;border:0;color:var(--tc-dim);
				  border-radius:6px;padding:4px 11px;font-size:11px;font-weight:700;letter-spacing:1px;
				  cursor:pointer;transition:all .18s;font-family:inherit;opacity:.6}
				.tc-star-layout-toggle button:hover{opacity:1;color:var(--tc-ink)}
				.tc-star-layout-toggle button[data-on="1"]{color:#061018;background:linear-gradient(135deg,var(--tc-cyan),#5eead4);
				  box-shadow:0 0 10px rgba(34,211,238,.4)}
				.tc-node.dragged .tc-node-dot{stroke:#fff;stroke-width:1.4}
				.tc-node.dragged .tc-node-halo{opacity:.32;filter:blur(8px)}
				.tc-star-title{font-size:13px;font-weight:800;letter-spacing:2px;color:var(--tc-cyan);
				  text-shadow:0 0 10px rgba(34,211,238,.5)}
				.tc-star-meta{font-size:10px;color:var(--tc-dim);margin-left:auto}
				.tc-star-detail{margin-top:12px;padding:11px 14px;border:1px solid rgba(34,211,238,.3);
				  border-radius:10px;background:var(--tc-surface-2);font-size:12px;display:flex;gap:10px;align-items:baseline}
				.tc-star-detail-label{font-size:10px;color:var(--tc-cyan);letter-spacing:1px}
				.tc-star-detail strong{color:var(--tc-ink)}
				.tc-star-detail .tc-hint{margin-left:auto}

				/* ── 统一浏览器：统计条 + 左列表右详情 ─────────────────────────────── */
				.tc-trace{display:flex;gap:10px;align-items:baseline;flex-wrap:wrap;margin-bottom:12px;
				  padding:9px 13px;border:1px solid rgba(167,139,250,.28);border-radius:10px;
				  background:linear-gradient(90deg,rgba(167,139,250,.09),transparent)}
				.tc-trace-badge{font-size:9.5px;font-weight:800;letter-spacing:1px;color:#c4b5fd;
				  border:1px solid rgba(167,139,250,.45);border-radius:5px;padding:1px 7px;flex:none}
				.tc-trace-body{font-size:11.5px;color:var(--tc-ink);opacity:.9;line-height:1.6}
				.tc-trace-meta{font-size:9.5px;color:var(--tc-dim);margin-left:auto;white-space:nowrap}
				.tc-cap{margin-bottom:14px;padding:11px 14px;border:1px solid var(--tc-line-soft);
				  border-radius:12px;background:linear-gradient(180deg,rgba(34,211,238,.045),transparent)}
				.tc-cap-line{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap}
				.tc-cap-title{font-size:11px;font-weight:800;letter-spacing:2px;color:var(--tc-cyan);text-transform:uppercase}
				.tc-cap-meta{font-size:10.5px;color:var(--tc-dim);margin-left:auto;white-space:nowrap}
				.tc-cap-bar{height:6px;border-radius:6px;background:var(--tc-surface-2);
				  border:1px solid var(--tc-line-soft);margin-top:9px;overflow:hidden}
				.tc-cap-fill{height:100%;border-radius:6px;
				  background:linear-gradient(90deg,var(--tc-cyan),#5eead4);box-shadow:0 0 8px rgba(34,211,238,.4)}
				.tc-cap-fill.hot{background:linear-gradient(90deg,var(--tc-amber),var(--tc-red))}
				.tc-kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:9px;margin-bottom:13px}
				@media (max-width:560px){.tc-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}
				.tc-kpi{background:var(--tc-surface);border:1px solid var(--tc-line-soft);border-radius:11px;
				  padding:10px 12px;position:relative;overflow:hidden}
				.tc-kpi::before{content:"";position:absolute;left:0;top:0;bottom:0;width:2px;background:var(--kc,var(--tc-cyan))}
				.tc-kpi-n{font-size:23px;font-weight:800;line-height:1.15;color:var(--kc,var(--tc-cyan));
				  font-variant-numeric:tabular-nums;letter-spacing:-.5px}
				.tc-kpi-l{font-size:9.5px;color:var(--tc-dim);letter-spacing:1px;margin-top:3px;text-transform:uppercase}
				.tc-kpi-s{font-size:9.5px;color:var(--tc-dim);margin-top:3px;opacity:.8}
				.tc-tools{display:flex;gap:7px;align-items:center;flex-wrap:wrap;margin-bottom:12px}
				.tc-tools input{flex:1;min-width:140px;background:rgba(8,14,24,.6);border:1px solid var(--tc-line);
				  color:var(--tc-ink);border-radius:9px;padding:8px 12px;font-size:12px;font-family:inherit}
				.tc-tools input:focus{outline:none;border-color:var(--tc-cyan);box-shadow:0 0 0 3px rgba(34,211,238,.12)}
				.tc-tools input::placeholder{color:var(--tc-dim)}
				.tc-chip{appearance:none;background:transparent;border:1px solid var(--tc-line);color:var(--tc-dim);
				  border-radius:7px;padding:6px 11px;font-size:11px;font-weight:700;cursor:pointer;font-family:inherit;
				  transition:all .16s;white-space:nowrap}
				.tc-chip:hover{border-color:var(--tc-cyan);color:var(--tc-ink)}
				.tc-chip[data-on="1"]{color:#061018;border-color:var(--tc-cyan);
				  background:linear-gradient(135deg,var(--tc-cyan),#5eead4)}
				.tc-browse{display:grid;grid-template-columns:minmax(190px,.85fr) minmax(0,1.4fr);gap:12px;min-height:360px}
				@media (max-width:760px){.tc-browse{grid-template-columns:1fr}}
				.tc-bl{border:1px solid var(--tc-line-soft);border-radius:12px;background:var(--tc-surface);
				  overflow:auto;max-height:520px;padding:5px}
				.tc-br{border:1px solid var(--tc-line-soft);border-radius:12px;background:var(--tc-surface);
				  padding:15px 17px;overflow:auto;max-height:520px}
				.tc-brow{display:flex;gap:9px;align-items:baseline;padding:9px 10px;border-radius:8px;cursor:pointer;
				  font-size:12px;transition:background .14s,border-color .14s;border:1px solid transparent}
				.tc-brow:hover{background:var(--tc-surface-2)}
				.tc-brow[data-on="1"]{background:rgba(34,211,238,.09);border-color:rgba(34,211,238,.32)}
				.tc-brow-k{font-size:9px;font-weight:800;letter-spacing:.5px;padding:1px 5px;border-radius:4px;flex:none;
				  border:1px solid var(--kc,var(--tc-line));color:var(--kc,var(--tc-dim))}
				.tc-brow-t{color:var(--tc-ink);font-weight:700;word-break:break-word}
				.tc-brow-turn{font-size:9.5px;color:var(--tc-dim);margin-left:auto;white-space:nowrap;flex:none}
				.tc-brow-s{font-size:10.5px;color:var(--tc-dim);margin-top:3px;line-height:1.5;word-break:break-word;
				  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
				.tc-detail-kicker{font-size:9.5px;font-weight:800;letter-spacing:1.5px;color:var(--kc,var(--tc-cyan));
				  text-transform:uppercase;margin-bottom:5px}
				.tc-detail-title{font-size:15px;font-weight:800;color:var(--tc-ink);margin-bottom:12px;word-break:break-word}
				.tc-detail-row{display:grid;grid-template-columns:88px minmax(0,1fr);gap:10px;padding:7px 0;
				  font-size:12px;border-top:1px dashed var(--tc-line-soft)}
				.tc-detail-row:first-of-type{border-top:0}
				.tc-detail-k{color:var(--tc-dim);font-size:10.5px;letter-spacing:.5px}
				.tc-detail-v{color:var(--tc-ink);word-break:break-word;line-height:1.6}
				.tc-detail-quote{margin-top:10px;padding:9px 12px;border-left:2px solid var(--tc-cyan);
				  background:rgba(34,211,238,.06);border-radius:0 8px 8px 0;font-size:11.5px;
				  color:var(--tc-ink);line-height:1.7;word-break:break-word}
				.tc-detail-empty{text-align:center;color:var(--tc-dim);font-size:12px;padding:44px 12px;line-height:1.8}

				/* ── 任务画布 / 记忆体检 ─────────────────────────────────────────── */
				.tc-canvas-head{display:flex;align-items:baseline;gap:12px;margin:2px 2px 12px;flex-wrap:wrap}
				.tc-canvas-title{font-size:13px;font-weight:800;letter-spacing:2px;color:var(--tc-cyan)}
				.tc-canvas-meta{font-size:10px;color:var(--tc-dim);margin-left:auto}
				.tc-canvas-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(220px,.8fr);gap:14px}
				@media (max-width:720px){.tc-canvas-grid{grid-template-columns:1fr}}
				.tc-mermaid{white-space:pre;overflow:auto;margin:0;padding:14px 16px;font-size:11.5px;line-height:1.75;
				  background:rgba(6,10,18,.72);border:1px solid var(--tc-line);border-radius:12px;
				  color:var(--tc-ink);max-height:420px;font-family:inherit}
				.tc-canvas-nodes{display:flex;flex-direction:column;gap:0}
				.tc-cnode{border-top:1px dashed var(--tc-line-soft);padding:9px 2px;display:flex;gap:9px;align-items:baseline;font-size:12px}
				.tc-cnode:first-of-type{border-top:0}
				.tc-cnode-id{font-weight:800;font-size:11px;color:var(--tc-cyan);flex:0 0 auto}
				.tc-cnode-status{flex:0 0 auto;font-size:11px}
				.tc-cnode-status.open{color:var(--tc-dim)}
				.tc-cnode-status.fulfilled{color:var(--tc-cyan)}
				.tc-cnode-status.broken{color:#ef4444}
				.tc-cnode-status.at_risk{color:var(--tc-amber)}
				.tc-cnode-trace{color:var(--tc-dim);font-size:10.5px;word-break:break-word;margin-top:3px}
				.tc-doctor-score{display:flex;align-items:center;gap:14px;padding:12px 16px;border-radius:12px;
				  border:1px solid var(--tc-line);background:var(--tc-surface-2);margin-bottom:14px}
				.tc-doctor-num{font-size:28px;font-weight:800;line-height:1;color:var(--tc-cyan)}
				.tc-doctor-num.warn{color:var(--tc-amber)}
				.tc-doctor-num.bad{color:#ef4444}
				.tc-finding{border-left:3px solid var(--tc-amber);padding:10px 14px;margin-bottom:10px;
				  background:rgba(251,191,36,.06);border-radius:0 10px 10px 0}
				.tc-finding[data-sev="1"]{border-left-color:#ef4444;background:rgba(239,68,68,.07)}
				.tc-finding[data-sev="3"]{border-left-color:var(--tc-cyan);background:rgba(34,211,238,.06)}
				.tc-finding-type{font-size:10px;font-weight:800;letter-spacing:1px;color:var(--tc-amber);margin-bottom:4px}
				.tc-finding-detail{font-size:12px;line-height:1.7}
				.tc-finding-advice{font-size:11px;color:var(--tc-dim);line-height:1.7;margin-top:6px}`;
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

		// ── 记忆星图：账本 → 力导向关系网络（仿 ECharts graph，零依赖手写）────
		// 节点=实体/主体/条目，边=账本关联。Fruchterman-Reingold 力导向布局，
		// 固定种子保证纯函数确定性（每次渲染坐标一致，不会抖动）。
		// 空账本时返回 demo 图（demo=true），面板永远有可见星图。
		const STAR_CATS = {
			entity: { color: '#e2e8f0', label: '实体' },
			fact: { color: '#22d3ee', label: '事实' },
			cognition: { color: '#f472b6', label: '认知' },
			pledge: { color: '#fbbf24', label: '承诺' },
			broken: { color: '#ef4444', label: '违背' },
			derivation: { color: '#a78bfa', label: '推论' },
		};
		const catOf = (n) => (n.kind === 'pledge' && n.broken ? 'broken' : n.kind);
		const colorOfCat = (cat) => (STAR_CATS[cat] ?? STAR_CATS.entity).color;

		// 固定种子 PRNG（mulberry32）——布局可复现，React 重渲染不跳位
		function seededRandom(seed) {
			let a = seed >>> 0;
			return () => {
				a = (a + 0x6D2B79F5) >>> 0;
				let t = a;
				t = Math.imul(t ^ (t >>> 15), t | 1);
				t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
				return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
			};
		}

		// 力导向布局（改进自 Fruchterman-Reingold，对齐 ECharts graph 观感）：
		// ① 斥力按「节点半径 + 间距」做碰撞约束，节点不再互相压叠；
		// ② 引力只拉近相邻节点，向心力减弱——避免整团塌成对角细长链；
		// ③ 分量椭圆分布 + 末端碰撞再推开一轮，留出呼吸空间（ECharts labelLayout 的同款思路）。
		// 输入 nodes[{id}] / edges[{a,b}] / 画布尺寸 / 每个节点的半径 rOf，写回 x,y（确定性，固定种子）。
		function forceLayout(nodes, edges, W, H, seed = 0x7A1C, rOf = null) {
			const rnd = seededRandom(seed);
			const radius = rOf || (() => 14);

			// ① 连通分量（无向 BFS）：不连通的簇分开布局
			const adj = new Map(nodes.map((n) => [n.id, []]));
			for (const e of edges) {
				if (adj.has(e.a) && adj.has(e.b)) { adj.get(e.a).push(e.b); adj.get(e.b).push(e.a); }
			}
			const seen = new Set();
			const comps = [];
			for (const n of nodes) {
				if (seen.has(n.id)) continue;
				const comp = [], stack = [n.id];
				seen.add(n.id);
				while (stack.length) {
					const id = stack.pop();
					comp.push(id);
					for (const nb of adj.get(id)) if (!seen.has(nb)) { seen.add(nb); stack.push(nb); }
				}
				comps.push(comp);
			}

			// ② 每个分量独立跑 FR，带碰撞约束的退火
			const K = 62;                 // 理想边长：偏大，让团更舒展（旧值 42 太挤）
			const PAD = 28;               // 碰撞缓冲：两个节点圆心至少 r_a + r_b + PAD
			const ITER = 600;             // 更多迭代：退火充分，树/链收敛成紧凑团而非细长蛇
			const ROUND = 52;             // 「抱团」半径：超过它的非相邻节点互相微斥，把链绕成环
			const laid = new Map();
			nodes.forEach((n) => { n._r = radius(n); });
			comps.forEach((comp, ci) => {
				const m = comp.length;
				const pos = comp.map((id, i) => {
					const ang = i * 2.399963 + rnd() * 0.5 + ci * 1.3;
					const rad = Math.sqrt((i + 0.5) / m) * 40;
					return { id, x: Math.cos(ang) * rad, y: Math.sin(ang) * rad, dx: 0, dy: 0 };
				});
				const idx = new Map(pos.map((p, i) => [p.id, i]));
				const links = edges
					.filter((e) => idx.has(e.a) && idx.has(e.b) && e.a !== e.b)
					.map((e) => [idx.get(e.a), idx.get(e.b)]);
				// 相邻对集合：斥力时区分「相邻」（FR 引力负责拉近）与「非相邻」（加抱团斥力把链绕成环）
				const adjacent = new Set(links.map(([a, b]) => (a < b ? `${a}-${b}` : `${b}-${a}`)));
				const pairKey = (a, b) => (a < b ? `${a}-${b}` : `${b}-${a}`);
				for (let step = 0; step < ITER; step += 1) {
					const t01 = step / ITER;
					const temp = (26 * (1 - t01) + 1) ; // 退火步长
					for (const p of pos) { p.dx = 0; p.dy = 0; }
					// 斥力（全对，带碰撞下限：过近时按最小距离硬推）
					for (let i = 0; i < m; i += 1) {
						for (let j = i + 1; j < m; j += 1) {
							let dx = pos[i].x - pos[j].x, dy = pos[i].y - pos[j].y;
							let d2 = dx * dx + dy * dy;
							if (d2 < 1) { dx = (rnd() - 0.5) * 2; dy = (rnd() - 0.5) * 2; d2 = dx * dx + dy * dy || 1; }
							const d = Math.sqrt(d2);
							const minD = pos[i]._r + pos[j]._r + PAD;
							// 斥力：K²/d（FR 标准）
							let rep = (K * K) / d;
							// 碰撞：若距离小于 minD，额外按 (minD - d) 强推（线性硬势）
							if (d < minD) rep += (minD - d) * 6;
							// 抱团：非相邻且距离超过 ROUND 的对，加非常温和的斥力，
							// 让树/链轻微卷曲成团而不被甩到画布边缘（ECharts repulsion 的等效物）
							if (!adjacent.has(pairKey(i, j)) && d > ROUND) {
								rep += Math.min((d - ROUND) * 0.08, 14);
							}
							const fx = (dx / d) * rep, fy = (dy / d) * rep;
							pos[i].dx += fx; pos[i].dy += fy;
							pos[j].dx -= fx; pos[j].dy -= fy;
						}
					}
					// 引力（相邻节点）
					for (const [a, b] of links) {
						const dx = pos[a].x - pos[b].x, dy = pos[a].y - pos[b].y;
						const d = Math.sqrt(dx * dx + dy * dy) || 1, att = (d * d) / K;
						const fx = (dx / d) * att, fy = (dy / d) * att;
						pos[a].dx -= fx; pos[a].dy -= fy;
						pos[b].dx += fx; pos[b].dy += fy;
					}
					// 弱向心（防漂移，旧值 0.09 过强把团压成链）+ 限速
					for (const p of pos) {
						p.dx -= p.x * 0.03;
						p.dy -= p.y * 0.03;
						const mag = Math.sqrt(p.dx * p.dx + p.dy * p.dy) || 1;
						const lim = Math.min(mag, temp);
						p.x += (p.dx / mag) * lim;
						p.y += (p.dy / mag) * lim;
					}
				}
				// 末端碰撞消解：再推开一轮，保证任何两节点不重叠
				for (let pass = 0; pass < 60; pass += 1) {
					let moved = false;
					for (let i = 0; i < m; i += 1) {
						for (let j = i + 1; j < m; j += 1) {
							const dx = pos[i].x - pos[j].x, dy = pos[i].y - pos[j].y;
							const d = Math.sqrt(dx * dx + dy * dy) || 0.01;
							const minD = pos[i]._r + pos[j]._r + PAD;
							if (d < minD) {
								const push = (minD - d) / 2 + 0.5;
								const ux = dx / d, uy = dy / d;
								pos[i].x += ux * push; pos[i].y += uy * push;
								pos[j].x -= ux * push; pos[j].y -= uy * push;
								moved = true;
							}
						}
					}
					if (!moved) break;
				}
				// 质心归零
				const mx = pos.reduce((s, p) => s + p.x, 0) / m;
				const my = pos.reduce((s, p) => s + p.y, 0) / m;
				for (const p of pos) laid.set(p.id, { x: p.x - mx, y: p.y - my });
			});

			// ③ 分量中心摆位：单分量居中；多分量按簇径（而非固定椭圆）排布，簇间留出间隙
			const clusterExtents = comps.map((comp, i) => {
				let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
				for (const id of comp) {
					const p = laid.get(id);
					minx = Math.min(minx, p.x); maxx = Math.max(maxx, p.x);
					miny = Math.min(miny, p.y); maxy = Math.max(maxy, p.y);
				}
				return { w: maxx - minx, h: maxy - miny };
			});
			const gap = 70; // 簇与簇之间的间隙
			const centers = [];
			if (comps.length === 1) {
				centers.push([W / 2, H / 2]);
			} else {
				// 按簇排成 2×N 网格（尽量接近正方形），每格放一个簇
				const cols = Math.ceil(Math.sqrt(comps.length));
				const cellW = (W - 60) / cols;
				const rows = Math.ceil(comps.length / cols);
				const cellH = (H - 40) / rows;
				comps.forEach((_, i) => {
					const cx = 30 + (i % cols) * cellW + cellW / 2;
					const cy = 20 + Math.floor(i / cols) * cellH + cellH / 2;
					centers.push([cx, cy]);
				});
				void gap;
			}
			const compOf = new Map();
			comps.forEach((comp, i) => comp.forEach((id) => compOf.set(id, i)));
			// 每个分量归一化到目标包围盒：单一大树不被甩满整块画布，而是缩成居中紧凑团；
			// 小分量保持原尺寸（不放大到超过目标）。
			const TARGET = 300; // 单分量期望占的最大边长
			const compScales = clusterExtents.map((ext) => {
				const w = ext.w + 60, h = ext.h + 60; // +半径余量
				if (Math.max(w, h) <= TARGET) return 1;
				return TARGET / Math.max(w, h);
			});
			return nodes.map((node) => {
				const p = laid.get(node.id) ?? { x: 0, y: 0 };
				const [ox, oy] = centers[compOf.get(node.id) ?? 0] ?? [W / 2, H / 2];
				const s = compScales[compOf.get(node.id) ?? 0] ?? 1;
				const r = node._r;
				return {
					...node,
					x: Math.max(r + 8, Math.min(W - r - 8, ox + p.x * s)),
					y: Math.max(r + 8, Math.min(H - r - 8, oy + p.y * s)),
				};
			});
		}

		// 网格布局：同一连通分量内按「行列蛇形」排布（dsh-mnemon 的「均匀重置」等价物）。
		// 为什么单独写而不复用 forceLayout：网格档要的是「可预期、无重叠、一眼看清结构」，
		// 力导向的退火结果对每个分量内部没有行列对齐。碰撞按「最大半径 + 行距」留白，
		// 保证任何两节点不压叠；分量多时分量间也留出竖直间隙（与 forceLayout 的簇排同思路）。
		function gridLayout(nodes, edges, W, H, rOf = null) {
			const radius = rOf || (() => 14);
			nodes.forEach((n) => { n._r = radius(n); });
			// 连通分量（无向 BFS，与 forceLayout 同源）
			const adj = new Map(nodes.map((n) => [n.id, []]));
			for (const e of edges) {
				if (adj.has(e.a) && adj.has(e.b)) { adj.get(e.a).push(e.b); adj.get(e.b).push(e.a); }
			}
			const seen = new Set();
			const comps = [];
			for (const n of nodes) {
				if (seen.has(n.id)) continue;
				const comp = [], stack = [n.id];
				seen.add(n.id);
				while (stack.length) {
					const id = stack.pop();
					comp.push(id);
					for (const nb of adj.get(id)) if (!seen.has(nb)) { seen.add(nb); stack.push(nb); }
				}
				comps.push(comp);
			}
			// 每个分量：列数取「接近正方形的整数」，蛇形（奇偶行反向）填入
			const compNodes = new Map();
			comps.forEach((comp, ci) => {
				const ids = comp.map((id) => nodes.find((n) => n.id === id));
				const cols = Math.max(1, Math.round(Math.sqrt(ids.length)));
				const maxR = Math.max(...ids.map((n) => n._r));
				const cellW = maxR * 2 + 26;   // 水平留白
				const cellH = maxR * 2 + 22;   // 垂直留白（含标签）
				const rows = Math.ceil(ids.length / cols);
				const startX = W / 2 - ((cols - 1) / 2) * cellW;
				const baseY = ci === 0 ? H / 2 - ((rows - 1) / 2) * cellH : 0;
				// 多分量时：按分量索引把 baseY 往下推，留 1.4*cellH 间隙，再整体居中裁切
				const placed = ids.map((n, i) => {
					const row = Math.floor(i / cols);
					const col = i % cols;
					const serp = row % 2 === 1 ? cols - 1 - col : col; // 蛇形
					return { n, x: startX + serp * cellW, y: baseY + row * cellH, row };
				});
				compNodes.set(ci, placed);
			});
			// 分量纵向堆叠：第 ci 个分量顶部 = 前面所有分量的总高 + 间隙
			const gapV = 40;
			let cursorY = 20;
			const compTops = [];
			compNodes.forEach((placed, ci) => {
				const rows = Math.ceil(placed.length / Math.max(1, Math.round(Math.sqrt(placed.length))));
				const maxR = Math.max(...placed.map((p) => p.n._r));
				const blockH = rows * (maxR * 2 + 22) - 22;
				compTops.push({ ci, top: cursorY, blockH });
				cursorY += blockH + (ci < compNodes.size - 1 ? gapV : 0);
			});
			const totalH = cursorY - gapV;
			const shiftY = Math.max(0, (H - totalH) / 2); // 整体居中
			const posOf = new Map();
			for (const { ci, top } of compTops) {
				const placed = compNodes.get(ci);
				const rows = Math.ceil(placed.length / Math.max(1, Math.round(Math.sqrt(placed.length))));
				const maxR = Math.max(...placed.map((p) => p.n._r));
				const cellH = maxR * 2 + 22;
				placed.forEach((p, i) => {
					const row = Math.floor(i / Math.max(1, Math.round(Math.sqrt(placed.length))));
					const y = top + shiftY + row * cellH;
					posOf.set(p.n.id, { x: p.x, y: Math.max(p.n._r + 8, Math.min(H - p.n._r - 8, y)) });
				});
			}
			return nodes.map((n) => {
				const p = posOf.get(n.id) ?? { x: W / 2, y: H / 2 };
				const r = n._r;
				return { ...n, x: Math.max(r + 8, Math.min(W - r - 8, p.x)), y: p.y };
			});
		}

		// 布局函数：'force'=力导向（默认）/ 'grid'=网格蛇形。
		// 为什么把 rOf 提出来共享：两种布局都用同一套度数半径，保证碰撞口径一致、halo 不压叠。
		// 布局模块级缓存（P2）：同图同模式不重算力导向（O(n²)×260 迭代）。签名覆盖
		// mode + 节点（id/度/标签）+ 边（端点/类型/标签/轮）——rOf 由度数决定，含在内。
		const layoutCache = new Map();
		const LAYOUT_CACHE_MAX = 32;
		const NODE_CAP = 80; // 节点总帽：力导向卡主线程的根因是节点数，不是行数

		function cachedLayout(nodesArr, edges, mode, rOf) {
			const sig = JSON.stringify([mode,
				nodesArr.map((n) => [n.id, n.kind, n.label, n.deg, n.broken, Math.round(rOf(n) * 10) / 10]),
				edges.map((e) => [e.a, e.b, e.kind, e.label, e.turn])]);
			const hit = layoutCache.get(sig);
			if (hit !== undefined) {
				for (let i = 0; i < edges.length; i++) edges[i].curve = hit.curves[i];
				return hit.nodes.map((n) => ({ ...n }));
			}
			const laid = layoutNodes(nodesArr, edges, mode, rOf);
			const curves = edges.map((e) => e.curve ?? 0);
			if (layoutCache.size >= LAYOUT_CACHE_MAX) layoutCache.delete(layoutCache.keys().next().value);
			layoutCache.set(sig, { nodes: laid, curves });
			return laid;
		}

		function layoutNodes(rawNodes, edges, mode, rOf) {
			const W = 900, H = 520;
			const copy = rawNodes.map((n) => ({ ...n }));
			const laid = mode === 'grid'
				? gridLayout(copy, edges, W, H, rOf)
				: forceLayout(copy, edges, W, H, 0x7A1C, rOf);
			const pos = new Map(laid.map((n) => [n.id, n]));
			for (const e of edges) {
				const A = pos.get(e.a), B = pos.get(e.b);
				if (!A || !B) { e.curve = 0; continue; }
				const dx = B.x - A.x, dy = B.y - A.y;
				const len = Math.sqrt(dx * dx + dy * dy) || 1;
				e.curve = Math.max(-26, Math.min(26, len * 0.12));
			}
			return laid;
		}
		function buildStarGraph(ledger, mode = 'force') {
			const nodes = new Map();
			const edges = [];
			const node = (id, kind, label, broken = false) => {
				let n = nodes.get(id);
				if (!n) {
					// 节点总帽（P2）：力导向 O(n²)×260 迭代按节点数算，80 行×2 节点会到 240+。
					// 达帽后新节点不建（返回 null），已有节点照常连边。
					if (nodes.size >= NODE_CAP) return null;
					n = { id, kind, label, deg: 0, broken }; nodes.set(id, n);
				}
				n.deg += 1;
				if (broken) n.broken = true;
				return n;
			};
			// 采集上限：力导向 O(n²)×260 迭代，节点过多会卡主线程；每账取前 80 条
			const capRows = (r) => (Array.isArray(r) ? r.slice(0, 80) : []);
			const facts = capRows(ledger?.facts);
			const cognition = capRows(ledger?.cognition);
			const pledges = capRows(ledger?.pledges);
			for (const f of facts) {
				const a = node(`e:${f.entity}`, 'entity', f.entity);
				const b = node(`v:${f.entity}:${f.key}`, 'fact', `${f.key}=${f.value ?? ''}`);
				if (a === null || b === null) continue;
				edges.push({ a: a.id, b: b.id, kind: 'fact', label: `${f.key} → ${String(f.value ?? '')}`, turn: f.turn });
			}
			for (const c of cognition) {
				const a = node(`s:${c.subject}`, 'entity', c.subject);
				const b = node(`i:${c.subject}:${c.info}`, 'cognition', c.info);
				if (a === null || b === null) continue;
				edges.push({ a: a.id, b: b.id, kind: 'cognition', label: `${c.verb === 'knows' ? '知道' : '不知道'} · ${c.info}`, turn: c.turn });
			}
			for (const p of pledges) {
				const a = node(`s:${p.subject}`, 'entity', p.subject);
				const broken = p.status === 'broken';
				const b = node(`p:${p.id}`, 'pledge', p.action ?? p.id, broken);
				if (a === null || b === null) continue;
				edges.push({ a: a.id, b: b.id, kind: broken ? 'broken' : 'pledge', label: `${p.action ?? ''}（${p.status}）`, turn: p.createdTurn });
			}
			const demo = nodes.size === 0;
			if (demo) {
				// 演示图谱：三段相互关联的簇，足够密以显示力导向簇感
				const samples = [
					['agent', 'entity', 'agent'], ['user', 'entity', 'user'], ['Redis', 'entity', 'Redis'],
					['架构决策', 'fact', '架构=分层'], ['缓存键', 'fact', '键名=ttl'],
					['偏好·简洁', 'cognition', '偏好·简洁'], ['坑在 Lettuce', 'cognition', '知道·Lettuce'],
					['P1 交付', 'pledge', 'P1 交付'], ['P2 复盘', 'pledge', 'P2 复盘', true],
					['来源 A', 'fact', 'source#anchor'], ['来源 B', 'fact', 'source#v2'],
					['部署', 'entity', '部署'],
				];
				for (const [id, kind, label, broken] of samples) node(`demo:${id}`, kind, label, !!broken);
				const ids = Object.fromEntries(samples.map((s) => [s[0], `demo:${s[0]}`]));
				edges.push(
					{ a: ids.agent, b: ids['架构决策'], kind: 'fact', label: '架构=分层', turn: 1 },
					{ a: ids.agent, b: ids['偏好·简洁'], kind: 'cognition', label: '知道 · 偏好简洁', turn: 2 },
					{ a: ids.agent, b: ids['P1 交付'], kind: 'pledge', label: '交付方案（未决）', turn: 3 },
					{ a: ids.agent, b: ids.user, kind: 'fact', label: '事实关联', turn: 2 },
					{ a: ids.Redis, b: ids['缓存键'], kind: 'fact', label: '键名=ttl', turn: 4 },
					{ a: ids.Redis, b: ids['坑在 Lettuce'], kind: 'cognition', label: '知道 · Lettuce 坑', turn: 5 },
					{ a: ids.user, b: ids['来源 A'], kind: 'fact', label: 'source 引文', turn: 4 },
					{ a: ids.user, b: ids['来源 B'], kind: 'fact', label: 'source v2', turn: 6 },
					{ a: ids.部署, b: ids['P2 复盘'], kind: 'broken', label: '复盘（违背）', turn: 7 },
					{ a: ids.部署, b: ids.Redis, kind: 'fact', label: '部署依赖', turn: 5 },
					{ a: ids['缓存键'], b: ids['架构决策'], kind: 'fact', label: '缓存归属', turn: 6 },
				);
			}
			// 力导向布局：所有节点写回 x,y（确定性，固定种子）
			// 半径按度数缩放，范围收窄（旧 6..22 让 halo 互相压叠）——节点越大需要越多碰撞空间
			const allDegs = [...nodes.values()].map((n) => n.deg);
			const dMin = Math.min(...allDegs, 0), dMax = Math.max(...allDegs, 1);
			const rOfNode = (n) => 8 + (dMax > dMin ? (n.deg - dMin) / (dMax - dMin) : 0.5) * 10;
			const laidOut = cachedLayout([...nodes.values()], edges, mode, rOfNode);
			return { nodes: laidOut, edges, demo };
		}

		// 实体图（/entities 派生视图）→ 星图数据：节点=实体（别名归一后），边=证据锚定的共现/推论。
		// 和 buildStarGraph 的分工：那是「账本自建图」（按行铺开），这是「实体关系图」（按人/物聚合）。
		function buildEntityGraph(payload, mode = 'force') {
			if (!payload || !Array.isArray(payload.nodes) || payload.nodes.length === 0) {
				const demo = buildStarGraph(null, mode);
				return { ...demo, turn: payload?.stats?.turn ?? null, legend: [{ cls: 'entity', label: '实体' }] };
			}
			const idOf = (name) => `e:${name}`;
			const nodes = payload.nodes.map((n) => ({
				id: idOf(n.id),
				kind: 'entity',
				label: n.aliases && n.aliases.length ? `${n.id}（${n.aliases.join('、')}）` : n.id,
				deg: 0,
				counts: n,
			}));
			const edges = [];
			const deg = new Map();
			const kinds = new Set();
			for (const e of payload.edges ?? []) {
				const a = idOf(e.a), b = idOf(e.b);
				const isDerivation = (e.kinds ?? []).includes('derivation');
				const kind = isDerivation ? 'derivation' : 'fact';
				kinds.add(kind);
				edges.push({ a, b, kind, label: (e.kinds ?? []).join('+'), turn: e.lastTurn, weight: e.weight });
				deg.set(a, (deg.get(a) ?? 0) + 1);
				deg.set(b, (deg.get(b) ?? 0) + 1);
			}
			for (const n of nodes) n.deg = deg.get(n.id) ?? 0;
			const dMax = Math.max(...nodes.map((n) => n.deg), 1);
			const rOfNode = (n) => 8 + (dMax > 0 ? n.deg / dMax : 0.5) * 10;
			const laidOut = cachedLayout(nodes, edges, mode, rOfNode);
			const legend = [{ cls: 'entity', label: '实体' }];
			if (kinds.has('fact')) legend.push({ cls: 'fact', label: '事实关联' });
			if (kinds.has('derivation')) legend.push({ cls: 'derivation', label: '推论关联' });
			return { nodes: laidOut, edges, demo: false, turn: payload?.stats?.turn ?? null, stats: payload.stats, legend };
		}

		function StarGraph({ graph, active, onPick }) {
			// 拖拽：节点被手动挪走后坐标记住（dragged map），不跳回布局位。
			// 宿主 React 合成事件不可靠（novel-forge 教训）→ 原生 pointer 事件 + setPointerCapture，
			// 直接挂在节点 <g> 上；client→viewBox 坐标换算用 svg.getScreenCTM() 逆矩阵。
			const [dragged, setDragged] = useState({});
			const svgRef = useRef(null);
			const dragRef = useRef(null); // { id, dx, dy }：拖拽起点偏移
			const toViewBox = (clientX, clientY) => {
				const svg = svgRef.current;
				if (!svg) return null;
				const ctm = svg.getScreenCTM();
				if (!ctm) return null;
				const inv = ctm.inverse();
				const pt = svg.createSVGPoint ? svg.createSVGPoint() : null;
				if (pt) { pt.x = clientX; pt.y = clientY; const p = pt.matrixTransform(inv); return { x: p.x, y: p.y }; }
				// Safari 无 createSVGPoint 时手工算
				return { x: inv.a * clientX + inv.c * clientY + inv.e, y: inv.b * clientX + inv.d * clientY + inv.f };
			};
			const onNodePointerDown = (ev, n) => {
				const p = toViewBox(ev.clientX, ev.clientY);
				if (!p) return;
				dragRef.current = { id: n.id, dx: n.x - p.x, dy: n.y - p.y };
				const g = ev.currentTarget;
				if (g.setPointerCapture) g.setPointerCapture(ev.pointerId);
				ev.stopPropagation();
			};
			const onNodePointerMove = (ev, n) => {
				if (!dragRef.current || dragRef.current.id !== n.id) return;
				const p = toViewBox(ev.clientX, ev.clientY);
				if (!p) return;
				const r = 18 + 7; // 半径上限（碰撞用最大半径）+ halo
				const x = Math.max(r, Math.min(W - r, p.x + dragRef.current.dx));
				const y = Math.max(r, Math.min(H - r, p.y + dragRef.current.dy));
				setDragged((prev) => ({ ...prev, [n.id]: { x, y } }));
			};
			const onNodePointerUp = (ev, n) => {
				if (dragRef.current && dragRef.current.id === n.id) {
					const g = ev.currentTarget;
					if (g.releasePointerCapture) g.releasePointerCapture(ev.pointerId);
					dragRef.current = null;
				}
			};
			// 防御：dragged 在测试 stub（useState→null）或首帧未初始化时可能是 null
			const posOfNode = (n) => (dragged && dragged[n.id]) || { x: n.x, y: n.y };
			const W = 900, H = 520;
			if (!graph || graph.nodes.length === 0) return null;
			const ns = graph.nodes;
			const edges = graph.edges;
			const pos = new Map(ns.map((n) => [n.id, n]));
			const activeId = active?.id ?? null;
			// 邻接集：选中节点时高亮它和直接相邻的元素
			const near = activeId ? new Set([activeId]) : null;
			if (near) for (const e of edges) {
				if (e.a === activeId) near.add(e.b);
				if (e.b === activeId) near.add(e.a);
			}
			const edgeDim = (e) => activeId && e.a !== activeId && e.b !== activeId;
			const nodeDim = (n) => activeId && !near.has(n.id);
			// 节点半径：按度数缩放，范围 8..18（与 forceLayout 的 rOfNode 保持一致，
			// 碰撞约束用的就是这个半径，否则布局与渲染对不上号、halo 会压叠）
			const degs = ns.map((n) => n.deg);
			const minD = Math.min(...degs, 0), maxD = Math.max(...degs, 1);
			const rOf = (n) => 8 + (maxD > minD ? (n.deg - minD) / (maxD - minD) : 0.5) * 10;
			// 标签避让：四向候选（上/下/左/右）各试，挑「局部邻居最少」的一侧放下，
			// 再对已放置标签做碰撞消解（与 ECharts labelLayout 避让同思路）——
			// 不再统一往右排，避免整列标签互相压叠、右侧被裁切。
			const placed = [];
			const LABEL_H = 14, LABEL_PAD = 5;
			const dirCandidates = (n, r) => ([
				// [dx, dy, anchor, align]：相对节点中心的标签基线偏移
				{ dx: 0, dy: -(r + 9), anchor: 'middle', align: 'top' },      // 上
				{ dx: 0, dy: r + 14, anchor: 'middle', align: 'bottom' },     // 下
				{ dx: r + 8, dy: 4, anchor: 'start', align: 'left' },        // 右
				{ dx: -(r + 8), dy: 4, anchor: 'end', align: 'right' },      // 左
			]);
			const textOf = (n) => (n.label.length > 12 ? `${n.label.slice(0, 12)}…` : n.label);
			const labelW = (n) => textOf(n).length * 7 + 4;
			const overlap = (a, b) =>
				Math.abs(a.x - b.x) < (a.w + b.w) / 2 + 2 &&
				Math.abs(a.y - b.y) < LABEL_H + 2;
			for (const n of [...ns].sort((a, b) => (b.deg - a.deg) || a.y - b.y)) {
				const r = rOf(n);
				// 度数高的节点（视觉中心）优先占位，标签放得稳
				const cands = dirCandidates(n, r).map((c) => {
					const lx = n.x + c.dx;
					const ly = c.align === 'top' ? n.y + c.dy : c.align === 'bottom' ? n.y + c.dy : n.y + c.dy;
					return { ...c, lx, ly, w: labelW(n) };
				});
				// 选「与已放置标签碰撞最少 + 离画布边缘最近」的候选
				let best = null, bestScore = Infinity;
				for (const c of cands) {
					const box = { x: c.anchor === 'middle' ? c.lx : c.anchor === 'start' ? c.lx + c.w / 2 : c.lx - c.w / 2, y: c.ly, w: c.w };
					const clash = placed.filter((p) => overlap(box, p)).length;
					const edgeDist = Math.min(c.lx, W - c.lx, c.ly, H - c.ly);
					const score = clash * 1000 - edgeDist; // 碰撞重罚，其次贴边
					if (score < bestScore) { bestScore = score; best = { ...c, box }; }
				}
				// 放不下的标签宁可错位也不遮挡节点
				placed.push(best.box);
				n._labelX = best.lx; n._labelY = best.ly; n._labelAnchor = best.anchor; n._labelText = textOf(n);
			}
			return h('div', { className: 'tc-star', 'data-action': 'star-bg' }, [
				h('svg', { ref: svgRef, viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'xMidYMid meet', className: 'tc-star-svg' }, [
					// 二次贝塞尔曲线边（curveness），箭头方向由 A→B
					...edges.map((e, i) => {
						const A = pos.get(e.a), B = pos.get(e.b);
						if (!A || !B) return null;
						// 边端点跟着拖拽位置走
						const A2 = posOfNode(A), B2 = posOfNode(B);
						const mx = (A2.x + B2.x) / 2, my = (A2.y + B2.y) / 2;
						const dx = B2.x - A2.x, dy = B2.y - A2.y;
						const len = Math.sqrt(dx * dx + dy * dy) || 1;
						const bend = e.curve ?? len * 0.12;
						const cx = mx - (dy / len) * bend, cy = my + (dx / len) * bend;
						const c = colorOfCat(e.kind === 'broken' ? 'broken' : catOf({ kind: e.kind }));
						return h('path', {
							key: `e${i}`,
							d: `M${A2.x.toFixed(1)},${A2.y.toFixed(1)} Q${cx.toFixed(1)},${cy.toFixed(1)} ${B2.x.toFixed(1)},${B2.y.toFixed(1)}`,
							fill: 'none', stroke: c,
							strokeWidth: edgeDim(e) ? 0.8 : 1.4,
							className: `tc-edge${edgeDim(e) ? ' dim' : ''}${e.kind === 'broken' ? ' broken' : ''}`,
						});
					}),
					// 节点：发光圆 + 标签（度数定大小，类别定颜色，标签四向避让）。
					// 拖拽：原生 pointer 事件挂在 <g>（宿主合成事件不可靠）；
					// 节点与标签都用 posOfNode（拖过的位置优先），边跟着节点走。
					...ns.map((n, i) => {
						const r = rOf(n);
						const cat = catOf(n);
						const c = colorOfCat(cat);
						const dim = nodeDim(n);
						const p = posOfNode(n);
						const labelOffsetX = (n._labelX != null ? n._labelX - n.x : 0);
						const labelOffsetY = (n._labelY != null ? n._labelY - n.y : 0);
						// 拖拽后标签跟随节点平移（保留原标签相对偏移，避免标签跳位）
						const dxLabel = (dragged && dragged[n.id]) ? labelOffsetX : 0;
						const dyLabel = (dragged && dragged[n.id]) ? labelOffsetY : 0;
						return h('g', {
							key: `n${i}`, className: `tc-node${dim ? ' dim' : ''}${activeId === n.id ? ' active' : ''}${(dragged && dragged[n.id]) ? ' dragged' : ''}`,
							'data-action': 'star-node', 'data-id': n.id,
							onPointerDown: (ev) => onNodePointerDown(ev, n),
							onPointerMove: (ev) => onNodePointerMove(ev, n),
							onPointerUp: (ev) => onNodePointerUp(ev, n),
							onPointerCancel: (ev) => onNodePointerUp(ev, n),
							style: { touchAction: 'none' },
						}, [
							h('circle', { cx: p.x, cy: p.y, r: r + 7, fill: c, className: 'tc-node-halo' }),
							h('circle', { cx: p.x, cy: p.y, r, fill: c, className: 'tc-node-dot' }),
							h('text', { x: (n._labelX ?? n.x) + dxLabel, y: (n._labelY ?? n.y) + dyLabel, className: 'tc-node-label', textAnchor: n._labelAnchor ?? 'start' },
								n._labelText ?? n.label),
						]);
					}),
				]),
				// 图例：实体图走 graph.legend（实体/事实/推论），账本图默认五类
				h('div', { className: 'tc-legend', key: 'lg' }, (Array.isArray(graph.legend) && graph.legend.length
					? graph.legend
					: [{ cls: 'entity', label: '实体' }, { cls: 'fact', label: '事实' }, { cls: 'cognition', label: '认知' }, { cls: 'pledge', label: '承诺' }, { cls: 'broken', label: '违背' }]
				).map((it, i) => h('span', { className: 'tc-legend-item', key: String(i) }, h('i', { className: `tc-lg ${it.cls}` }), it.label))),
				graph.demo ? h('div', { className: 'tc-graph-note', key: 'note' }, '○ 演示星图 · 等待账本数据（用 taichu_remember / taichu_index 写入后自动切换为真实图谱）') : null,
			]);
		}

		// ── 视图（纯渲染，只读 props.data）────────────────────────────────────

		// 任务画布：派生物视图——Mermaid 源码 + 节点追溯表，明标「第 N 轮视图非事实」。
		function CanvasView({ data }) {
			if (!data) return null;
			const nodes = Array.isArray(data.nodes) ? data.nodes : [];
			return [
				h('div', { className: 'tc-canvas-head', key: 'h' }, [
					h('span', { className: 'tc-canvas-title' }, '任务画布'),
					h('span', { className: 'tc-hint' }, '账本 DAG → 确定性渲染 · node_id 即账本行号'),
					h('span', { className: 'tc-canvas-meta' }, `第 ${data.asOf ?? '?'} 轮视图 · ${nodes.length} 节点${data.dropped > 0 ? ` · 砍 ${data.dropped}` : ''}`),
				]),
				h('div', { className: 'tc-canvas-grid', key: 'g' }, [
					h('pre', { className: 'tc-mermaid', key: 'm' }, data.mermaid ?? ''),
					h('div', { className: 'tc-canvas-nodes', key: 'n' },
						nodes.length === 0
							? h('div', { className: 'tc-hint' }, '还没有任务图——让 agent 用 taichu_remember action=pledge_setup 立一个承诺。')
							: nodes.map((n) => h('div', { className: 'tc-cnode', key: n.id }, [
								h('span', { className: 'tc-cnode-id' }, n.id),
								h('span', { className: `tc-cnode-status ${n.status ?? ''}` }, n.status === 'broken' ? '✗' : n.status === 'fulfilled' ? '✓' : n.status === 'at_risk' ? '⚠' : '·'),
								h('span', null, [
									h('div', null, n.label),
									h('div', { className: 'tc-cnode-trace' }, n.trace),
								]),
							]))),
				]),
				h('div', { className: 'tc-hint', key: 'note', style: { marginTop: '10px' } }, data.note),
			];
		}

		// 记忆体检：只读建议，代码不自动修——与 /doctor 的红线同一口径。
		// ── 系统状态首页（panel-reorg，对标 dsh-mnemon 的状态卡 + 分区视觉）──────
		// statusLevel 判定规则（测试表驱动锁定）：红先于黄；缺数据（overview=null）不误报。
		//   红：连接失败（conn=false）或 invalidRows.total>0（账本有畸形行）
		//   黄：pending 候选 / 超期承诺 / 存储引擎建议切 SQLite
		//   绿：其余（含加载中占位——占位由 StatusView 渲染层管，不在判定层误报）
		function statusLevel(overview, conn = true) {
			if (conn === false) return 'red';
			if ((overview?.invalidRows?.total ?? 0) > 0) return 'red';
			if ((overview?.ledgers?.candidates?.pending ?? 0) > 0) return 'yellow';
			if ((overview?.ledgers?.pledges?.overdue ?? 0) > 0) return 'yellow';
			if (overview?.storage?.suggested === true) return 'yellow';
			return 'green';
		}
		// 路径 ~ 缩写（纯字符串规则，不依赖宿主环境）：/Users/<name> 或 /home/<name> 前缀 → ~
		function shortPath(p) {
			if (typeof p !== 'string' || p === '') return '—';
			const m = /^\/(?:Users|home)\/[^/]+/.exec(p);
			return m ? p.replace(m[0], '~') : p;
		}
		const fmtKB = (b) => (b == null ? '未落盘' : `${(b / 1024).toFixed(1)} KB`);

		function StatusView({ overview }) {
			if (overview == null) return h('div', { className: 'tc-hint' }, '读取系统状态…');
			const L = overview.ledgers ?? {};
			const level = statusLevel(overview);
			const cards = [
				{ key: 'engine', title: '记忆引擎', n: `v${overview.version ?? '—'}`, s: '面板运行正常' },
				{ key: 'runtime', title: '运行时账本', n: `事实 ${L.facts?.rows ?? 0}`, s: `认知 ${L.cognition?.rows ?? 0} · 技能 ${L.skills?.rows ?? 0}` },
				{ key: 'pledge', title: '承诺', n: `未决 ${L.pledges?.open ?? 0}`, s: `超期 ${L.pledges?.overdue ?? 0}`, bad: (L.pledges?.overdue ?? 0) > 0 },
				{ key: 'cand', title: '候选池', n: `待确认 ${L.candidates?.pending ?? 0}`, s: (L.candidates?.pending ?? 0) > 0 ? '有候选待裁决' : '已清空' },
				{ key: 'index', title: '索引', n: `${overview.index?.chunks ?? 0} 块`, s: overview.index?.available ? `混合召回 · ${overview.index.mode ?? 'lexical'}` : ('索引不可用' + (overview.index?.reason ? `：${overview.index.reason}` : '')) },
			];
			const dotCls = (c) => {
				if (level === 'red' || c.bad) return 'tc-dot off';
				if (c.key === 'cand' && (L.candidates?.pending ?? 0) > 0) return 'tc-dot amber';
				if (c.key === 'index' && !overview.index?.available) return 'tc-dot off';
				return 'tc-dot';
			};
			return [
				h('div', { className: 'tc-sec-head', key: 'sh' }, [
					h('h3', { className: 'tc-sec-title' }, '系统状态'),
					h('span', { className: 'tc-hint' }, '太初记忆面板 · 账本 / 索引 / 承诺的运行状态。'),
					h('span', { className: `tc-statchip${level === 'green' ? '' : ' warn'}` }, level === 'green' ? '系统正常' : '有异常'),
				]),
				h('div', { className: 'tc-kpis', key: 'cards' }, cards.map((c) => h('div', {
					key: c.key, className: 'tc-sc',
				}, [
					h('span', { className: dotCls(c) }, null),
					h('div', null, [
						h('div', { className: 'tc-label' }, c.title),
						h('div', { className: c.bad ? 'tc-num tc-bad' : 'tc-num' }, c.n),
						h('div', { className: 'tc-hint' }, c.s),
					]),
				]))),
				h('div', { className: 'tc-sect', key: 's1' }, ['账本域', h('span', { className: 'tc-badge', key: 'p' }, shortPath(overview.root))]),
				h('div', { className: 'tc-card', key: 'ledgers' }, (['facts', 'cognition', 'pledges', 'derivations', 'skills', 'revocations', 'aliases', 'feedback', 'candidates', 'abstractions']).map((k) => {
					const e = L[k] ?? {};
					return h('div', { className: 'tc-row', key: k }, [
						h('span', { className: 'tc-label' }, k),
						h('span', null, `${e.rows ?? e.revoked ?? 0} 行 · ${fmtKB(e.file?.bytes)}`),
					]);
				})),
				h('div', { className: 'tc-sect', key: 's2' }, ['存储域', h('span', { className: 'tc-badge', key: 'e' }, `引擎 ${overview.storage?.engine ?? '?'}`)]),
				overview.storage?.suggested ? h('div', { className: 'tc-err', key: 'advise' }, overview.storage.reason) : h('div', { className: 'tc-hint', key: 'advise' }, '存储容量正常，暂无迁移建议'),
			];
		}

		function DoctorView({ data }) {
			if (!data) return null;
			const findings = Array.isArray(data.findings) ? data.findings : [];
			const score = data.healthScore;
			const cls = score >= 80 ? '' : score >= 50 ? 'warn' : 'bad';
			return [
				h('div', { className: 'tc-doctor-score', key: 's' }, [
					h('span', { className: `tc-doctor-num ${cls}` }, String(score)),
					h('span', null, [
						h('div', { className: 'tc-label' }, '记忆树健康度'),
						h('div', { className: 'tc-hint' }, `第 ${data.currentTurn ?? '?'} 轮 · ${findings.length} 项待处理（每条扣 25 分，仅作可读信号，不假装精确）`),
					]),
				]),
				findings.length === 0
					? h('div', { className: 'tc-card', key: 'ok' },
						h('div', { className: 'tc-empty-title' }, '没发现病灶'),
						h('div', { className: 'tc-empty-sub' }, '站页预算、候选池堆积、实体碎片、抽象失效——四项都没过阈值。体检只读，不会替你改任何账本。'))
					: findings.map((f, i) => h('div', { className: 'tc-finding', 'data-sev': f.severity, key: `f${i}` }, [
						h('div', { className: 'tc-finding-type' }, `#${i + 1} ${f.type}`),
						h('div', { className: 'tc-finding-detail' }, f.detail),
						h('div', { className: 'tc-finding-advice' }, `建议：${f.advice}`),
					])),
				// 能力健康（P2 /capabilities 接线）：index/lexical/hybrid 逐项 ok+reason+fix，
				// 降级显形。无 caps（旧后端）不渲染，不崩。只读。
				Array.isArray(data.caps) && data.caps.length > 0
					? h('div', { className: 'tc-card', key: 'caps' }, [
						h('div', { className: 'tc-sect' }, '检索能力健康'),
						...data.caps.map((c) => h('div', { className: 'tc-cap-row', 'data-ok': c.ok ? '1' : '0', key: c.name }, [
							h('span', { className: 'tc-cap-name' }, c.name),
							h('span', { className: c.ok ? 'tc-badge' : 'tc-badge tc-badge-bad' }, c.ok ? 'ok' : '降级'),
							h('span', { className: 'tc-hint' },
								c.ok
									? (c.reason ?? '可用')
									: `${c.reason ?? ''}${c.fix ? ` · 修：${c.fix}` : ''}`),
						])),
					])
					: null,
			];
		}

		// 统一浏览器：把三本账拍平成可检索条目，左侧列表 + 右侧详情。
		// 只读——选中态在父组件内存里，不写账本。数据来自 /overview + /ledger。
		const BROWSER_KINDS = [
			['all', '全部'], ['facts', '事实'], ['cognition', '认知'], ['pledges', '承诺'],
		];
		function browserRows(ledger) {
			// P0 修复（v0.26.0）：_revoked 行是「已撤销」的审计痕迹，不该在现行浏览器视图复活。
			// /ledger 审计视图保留并标注 _revoked；浏览器看的是现行记忆，撤销行一律过滤。
			const live = (arr) => (arr ?? []).filter((r) => r && r._revoked !== true);
			const rows = [];
			live(ledger?.facts).forEach((f) => rows.push({
				key: `f:${f.rowId ?? rows.length}`, kind: 'facts', label: '事实', color: '#22d3ee',
				title: `${f.entity ?? '?'} · ${f.key ?? '?'}`, turn: f.turn,
				summary: String(f.value ?? ''),
				fields: [
					['实体', f.entity], ['键', f.key], ['值', f.value], ['轮号', f.turn],
					['重要度', f.importance], ['时钟', f.clock], ['来源', f.evidence?.source],
					['写入通道', f.origin === 'auto' ? 'auto（未经确认，forget 可撤）' : (f.origin ?? 'user')],
					['rowId', f.rowId],
				],
				quote: f.evidence?.quote, note: f.note,
			}));
			live(ledger?.cognition).forEach((r) => rows.push({
				key: `c:${r.rowId ?? rows.length}`, kind: 'cognition', label: '认知', color: '#f472b6',
				title: String(r.subject ?? '?'), turn: r.turn,
				summary: String(r.info ?? ''),
				fields: [
					['主体', r.subject], ['动作', r.verb], ['内容', r.info], ['轮号', r.turn],
					['来源', r.source], ['rowId', r.rowId],
				],
			}));
			live(ledger?.pledges).forEach((p) => rows.push({
				key: `p:${p.rowId ?? rows.length}`, kind: 'pledges', label: '承诺', color: '#fbbf24',
				title: String(p.subject ?? p.id ?? '?'), turn: p.createdTurn,
				summary: String(p.action ?? ''),
				fields: [
					['编号', p.id], ['主题', p.subject], ['动作', p.action], ['建轮', p.createdTurn],
					['到期', p.dueTurn], ['状态', p.status], ['结算轮', p.settledTurn], ['rowId', p.rowId],
				],
			}));
			return rows.sort((a, b) => (b.turn ?? -1) - (a.turn ?? -1));
		}
		function BrowserView({ overview, ledger, browserUI, trace, key }) {
			if (!overview) return null;
			const led = overview.ledgers ?? {};
			const rows = browserRows(ledger);
			const ui = browserUI ?? { kind: 'all', q: '', sel: null };
			const q = (ui.q ?? '').trim().toLowerCase();
			const shown = rows.filter((r) => (ui.kind === 'all' || r.kind === ui.kind)
				&& (q === '' || `${r.title} ${r.summary}`.toLowerCase().includes(q)));
			// 分页 cap（P2）：万行账本全量渲染 DOM 卡死——列表只渲染前 200 条，
			// 详情仍可点（sel 取自全量 shown），剩余条数显形（检索缩小范围）。
			const PAGE_CAP = 200;
			const page = shown.slice(0, PAGE_CAP);
			const sel = shown.find((r) => r.key === ui.sel) ?? shown[0] ?? null;
			const factsN = led.facts?.rows ?? 0, cogN = led.cognition?.rows ?? 0, plN = led.pledges?.rows ?? 0;
			const totalN = factsN + cogN + plN;
			const pendingN = led.candidates?.pending ?? 0;
			const overdueN = led.pledges?.overdue ?? 0;
			const bytes = (led.facts?.file?.bytes ?? 0) + (led.cognition?.file?.bytes ?? 0) + (led.pledges?.file?.bytes ?? 0);
			const capTgt = overview.storage?.maxLedgerRows ?? 10000;
			const pct = Math.min(100, Math.round((totalN / capTgt) * 100));
			const kpis = [
				['事实', factsN, '#22d3ee', fmtBytes(led.facts?.file?.bytes)],
				['认知', cogN, '#f472b6', fmtBytes(led.cognition?.file?.bytes)],
				['承诺', plN, '#fbbf24', overdueN > 0 ? `超期 ${overdueN}` : `未决 ${led.pledges?.open ?? 0}`],
				['候选', led.candidates?.rows ?? 0, '#a78bfa', pendingN > 0 ? `待确认 ${pendingN}` : '已清空'],
			];
			const trEntries = trace?.entries ?? [];
			const trLatest = trEntries[0] ?? null;
			return h('div', { key: key ?? 'browse' }, [
				trace && trace.available ? h('div', { className: 'tc-trace', key: 'trace' }, [
					h('span', { className: 'tc-trace-badge' }, '自动注入'),
					trLatest
						? h('span', { className: 'tc-trace-body' },
							trLatest.n > 0
								? `本轮向模型注入 ${trLatest.n} 条记忆：${trLatest.sources.slice(0, 3).join('、')}${trLatest.sources.length > 3 ? ` 等 ${trLatest.sources.length} 条` : ''}`
								: '本轮检索无命中，未注入记忆')
						: h('span', { className: 'tc-trace-body' }, '浏览器已就绪，发一条消息后这里会显示注入了哪些记忆'),
					h('span', { className: 'tc-trace-meta' },
							trEntries.length ? `近 ${trEntries.length} 轮足迹 · 内存态不写账本` : '尚无足迹 · 发一条消息试试'),
				]) : null,
				h('div', { className: 'tc-cap', key: 'cap' }, [
					h('div', { className: 'tc-cap-line' }, [
						h('span', { className: 'tc-cap-title' }, '记忆容量'),
						h('span', { className: 'tc-cap-meta' },
							`第 ${overview.currentTurn ?? '—'} 轮 · 三账 ${totalN} 行 · ${fmtBytes(bytes)} · ${overview.index?.mode === 'hybrid' ? '混合检索' : '词法检索'}`),
					]),
					h('div', { className: 'tc-cap-bar' },
						h('div', { className: `tc-cap-fill${pct >= 80 ? ' hot' : ''}`, style: { width: `${Math.max(pct, totalN > 0 ? 2 : 0)}%` } })),
					h('div', { className: 'tc-hint', style: { padding: '5px 0 0' } },
						totalN >= capTgt
							? `已达 ${capTgt} 行建议线——${overview.storage?.suggested ? '建议切 SQLite（体检页有命令）' : '关注体检页'}`
							: `行数为三账合计；到 ${capTgt} 行给迁移建议（只提示不自动迁）`),
				]),
				h('div', { className: 'tc-kpis', key: 'kpis' }, kpis.map(([label, n, color, sub]) =>
					h('div', { className: 'tc-kpi', key: label, style: { '--kc': color } }, [
						h('div', { className: 'tc-kpi-n' }, String(n ?? 0)),
						h('div', { className: 'tc-kpi-l' }, label),
						h('div', { className: 'tc-kpi-s' }, sub),
					]))),
				h('div', { className: 'tc-tools', key: 'tools' }, [
					h('input', { 'data-in': 'browser-q', placeholder: '检索条目（实体/键/值/内容…）' }),
					...BROWSER_KINDS.map(([k, label]) => h('button', {
						key: k, className: 'tc-chip', 'data-action': 'browser-kind', 'data-kind': k,
						'data-on': (ui.kind ?? 'all') === k ? '1' : '0',
					}, `${label}${k === 'all' ? ` ${rows.length}` : ''}`)),
				]),
				ledger === null
					? h('div', { className: 'tc-card', key: 'loading' }, h('div', { className: 'tc-hint' }, '读取账本条目…'))
					: h('div', { className: 'tc-browse', key: 'browse' }, [
						h('div', { className: 'tc-bl', key: 'list' },
							shown.length === 0
								? h('div', { className: 'tc-detail-empty' }, '没有匹配的条目。换个词，或点「全部」。')
								: [
									...page.map((r) => h('div', {
										key: r.key, className: 'tc-brow', 'data-action': 'browser-sel', 'data-key': r.key,
										'data-on': sel?.key === r.key ? '1' : '0', style: { '--kc': r.color },
									}, [
										h('span', { className: 'tc-brow-k' }, r.label),
										h('span', { className: 'tc-brow-t' }, r.title),
										r.turn != null ? h('span', { className: 'tc-brow-turn' }, `第${r.turn}轮`) : null,
										h('span', { className: 'tc-brow-s' }, r.summary),
									])),
									shown.length > PAGE_CAP
										? h('div', { className: 'tc-hint', key: 'more' }, `…还有 ${shown.length - PAGE_CAP} 条未显示（用检索缩小范围）`)
										: null,
								]),
						h('div', { className: 'tc-br', key: 'detail' }, sel ? [
							h('div', { className: 'tc-detail-kicker', key: 'k', style: { '--kc': sel.color } }, `${sel.label} · node_id ${sel.key.split(':')[1] ?? '—'}`),
							h('div', { className: 'tc-detail-title', key: 't' }, sel.title),
							...sel.fields.filter(([, v]) => v != null && v !== '').map(([k, v], i) =>
								h('div', { className: 'tc-detail-row', key: `r${i}` }, [
									h('span', { className: 'tc-detail-k' }, k),
									h('span', { className: 'tc-detail-v' }, String(v)),
								])),
							sel.quote ? h('div', { className: 'tc-detail-quote', key: 'q' }, `引文：「${sel.quote}」`) : null,
							sel.note ? h('div', { className: 'tc-hint', key: 'n', style: { marginTop: '8px' } }, `注：${sel.note}`) : null,
							h('div', { className: 'tc-hint', key: 'src', style: { marginTop: '12px', borderTop: '1px dashed var(--tc-line-soft)', paddingTop: '9px' } },
								'时点账本视图 · 只读；点左栏其他条目切换，改动由 agent 经工具写入。'),
						] : h('div', { className: 'tc-detail-empty' }, '左栏还没有条目。让 agent 用 taichu_remember 记一件事。')),
					]),
			]);
		}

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
								// 子任务全兑现 → 计算层已还清：在「未决」里显形但不算欠账
								p.settledBySubs && !p.overdue ? h('span', { className: 'tc-badge' }, '子任务已兑现') : null,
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

		function RevocationsView({ data }) {
			if (!data) return h('div', { className: 'tc-hint' }, '撤销日志：谁在什么时候、以什么理由删了哪条记忆。');
			const rows = data.rows ?? [];
			const sum = data.summary ?? {};
			return [
				h('div', { className: 'tc-card', key: 'sum' }, [
					h('h3', null, '撤销与擦除（全部留审计）'),
					h('div', { className: 'tc-row' }, h('span', { className: 'tc-label' }, '总条数'), h('span', null, String(sum.total ?? rows.length))),
					...Object.entries(sum.byTarget ?? {}).map(([k, v], i) => h('div', { className: 'tc-row', key: i },
						h('span', { className: 'tc-label' }, k), h('span', null, String(v)))),
				]),
				h('div', { className: 'tc-card', key: 'rows' },
					rows.length === 0
						? h('div', { className: 'tc-hint' }, '没有任何撤销记录——这是好事。')
						: rows.slice().reverse().map((r, i) => h('div', { className: 'tc-hit', key: i }, [
							h('div', null,
								h('span', { className: 'tc-src' }, `${r.id} · ${r.target}`),
								h('span', { className: 'tc-badge' }, r.mode === 'revoke' ? '逻辑撤销' : r.mode === 'redact' ? '内容擦除' : '物理删除'),
								h('span', { className: 'tc-badge' }, `第${r.turn}轮`)),
							h('div', { className: 'tc-quote' }, r.rowId ? `行 ${r.rowId}` : `匹配 ${JSON.stringify(r.match ?? {})}`),
							r.reason ? h('div', { className: 'tc-hint' }, `理由：${r.reason} · ${r.by ?? 'agent'}${r.ts ? ` · ${r.ts}` : ''}`) : null,
						]))),
			];
		}

		function CandidatesView({ data }) {
			if (!data) return h('div', { className: 'tc-hint' }, '候选池：模型抽到的记忆先在这里排队；采纳才落账，仍要过逐字证据闸。');
			const pending = data.pending ?? [];
			const decided = data.decided ?? [];
			const sum = data.summary ?? {};
			const shape = (c) => (c.kind === 'fact' ? `${c.entity} · ${c.key} = ${c.value}` : `${c.alias} → ${c.canonical}`);
			return [
				h('div', { className: 'tc-card', key: 'sum' }, [
					h('h3', null, '抽取候选（未确认不进任何召回）'),
					h('div', { className: 'tc-row' }, h('span', { className: 'tc-label' }, '待确认'), h('span', { className: 'tc-num' }, String(sum.pending ?? pending.length))),
					h('div', { className: 'tc-row' }, h('span', { className: 'tc-label' }, '已采纳'), h('span', null, String(sum.accepted ?? 0))),
					h('div', { className: 'tc-row' }, h('span', { className: 'tc-label' }, '已拒绝'), h('span', null, String(sum.rejected ?? 0))),
				]),
				h('div', { className: 'tc-card', key: 'pending' },
					pending.length === 0
						? h('div', { className: 'tc-hint' }, '没有待确认候选。会话里出现「以后 / 记住 / 约定」这类话，或模型调用 propose，这里就会排队。')
						: pending.map((c, i) => h('div', { className: 'tc-hit', key: c.rowId ?? i }, [
							h('div', null,
								h('span', { className: 'tc-src' }, c.rowId ?? ''),
								h('span', { className: 'tc-badge' }, c.kind === 'fact' ? '事实' : '别名'),
								h('span', { className: 'tc-badge' }, `第${c.createdTurn}轮`)),
							h('div', { className: 'tc-quote' }, shape(c)),
							c.evidence ? h('div', { className: 'tc-hint' }, `证据：${c.evidence.source} · 「${c.evidence.quote}」`) : null,
							h('div', { className: 'tc-actions' }, [
								h('button', { key: 'a', 'data-action': 'cand-accept', 'data-id': c.rowId }, '采纳'),
								h('button', { key: 'r', 'data-action': 'cand-reject', 'data-id': c.rowId }, '拒绝'),
							]),
						]))),
				decided.length ? h('div', { className: 'tc-card', key: 'decided' }, [
					h('h3', null, '最近裁决'),
					...decided.slice(0, 10).map((c, i) => h('div', { className: 'tc-hit', key: c.rowId ?? i }, [
						h('div', null,
							h('span', { className: 'tc-src' }, c.rowId ?? ''),
							h('span', { className: `tc-badge${c.status === 'accepted' ? '' : ' red'}` }, c.status === 'accepted' ? '已采纳' : '已拒绝'),
							h('span', { className: 'tc-badge' }, `裁决于第${c.decidedTurn}轮`)),
						h('div', { className: 'tc-quote' }, shape(c)),
					])),
				]) : null,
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
		// 5 域导航（panel-reorg，对标 dsh-mnemon）：一级收 5 个域，域内二级 chips。
		// status/candidates 无 sub（域 key 即视图 key）；记忆域 6 个子视图走 sub。
		const DOMAINS = [
			{ key: 'status', label: '系统状态' },
			{ key: 'memory', label: '记忆', sub: ['browse', 'overview', 'star', 'canvas', 'doctor', 'ledger'], labels: { browse: '浏览器', overview: '总览', star: '星图', canvas: '画布', doctor: '体检', ledger: '账本' } },
			{ key: 'pledges', label: '承诺', sub: ['pledges', 'revocations'], labels: { pledges: '承诺', revocations: '撤销' } },
			{ key: 'candidates', label: '候选' },
			{ key: 'recall', label: '召回', sub: ['recall', 'eval'], labels: { recall: '召回', eval: '评测' } },
		];

		function TaichuPanel() {
			const [tab, setTab] = useState('status');
			const [overview, setOverview] = useState(null);
			const [ledger, setLedger] = useState(null);
			const [factsat, setFactsat] = useState(null);
			const [pledges, setPledges] = useState(null);
			const [revocations, setRevocations] = useState(null);
			const [candidates, setCandidates] = useState(null);
			const [recallRes, setRecallRes] = useState(null);
			const [evalRes, setEvalRes] = useState(null);
			const [starNode, setStarNode] = useState(null);
			const [entitiesGraph, setEntitiesGraph] = useState(null); // /entities 的真实实体图
			const starGraphRef = useRef(null); // 渲染时的当前图（点击代理闭包用，避免 stale）
			const [starLayout, setStarLayout] = useState('force'); // 'force'=自然 | 'grid'=网格
			const [err, setErr] = useState(null);
			const [busy, setBusy] = useState(false);
			// v0.18 新 tab 的状态追加在末尾：早期 useState 顺序是测试契约，插中间会错位。
			const [canvasData, setCanvasData] = useState(null);
			const [doctorData, setDoctorData] = useState(null);
			// 统一浏览器：index 16/17，追加在末尾。{kind, q, sel} 与注入足迹全在内存，不写账本。
			const [browserUI, setBrowserUI] = useState({ kind: 'all', q: '', sel: null });
			const [recallTrace, setRecallTrace] = useState(null);
			// panel-reorg 追加在末尾（18/19/20，早期顺序是测试契约，只追加不插中间）：
			const [sub, setSub] = useState('browse');        // 18 域内二级视图 key（status/candidates 域恒 null）
			const [conn, setConn] = useState(true);          // 19 连接状态点数据
			const [tick, setTick] = useState(0);             // 20 刷新计数（顶栏「刷新」重拉当前域数据）
			const rootRef = useRef(null);
			// 有效视图 = 域 key（无 sub 的域）或域内子视图 key
			const view = (DOMAINS.find((d) => d.key === tab) ?? {}).sub ? (sub ?? DOMAINS.find((d) => d.key === tab).sub[0]) : tab;

			const run = async (fn) => {
				setBusy(true); setErr(null);
				try { await fn(); } catch (e) { setErr(String(e?.message ?? e)); } finally { setBusy(false); }
			};

			// 每次切域/子视图/刷新拉新数据（面板永远显示盘上真相）
			useEffect(() => {
				if (view === 'status') run(async () => setOverview(await apiGet('overview')));
				if (view === 'browse') run(async () => {
					const [o, l, tr] = await Promise.all([
						apiGet('overview'), apiGet('ledger'),
						apiGet('recall-trace').catch(() => null), // 旧宿主/独立模式无此端点：降级不显示
					]);
					setOverview(o); setLedger(l); setRecallTrace(tr);
				});
				if (view === 'overview') run(async () => setOverview(await apiGet('overview')));
				if (view === 'star') run(async () => setEntitiesGraph(await apiGet('entities')));
				if (view === 'canvas') run(async () => setCanvasData(await apiGet('canvas')));
				if (view === 'doctor') run(async () => setDoctorData(await apiGet('doctor')));
				if (view === 'ledger') run(async () => setLedger(await apiGet('ledger')));
				if (view === 'pledges') run(async () => setPledges(await apiGet('pledges')));
				if (view === 'revocations') run(async () => setRevocations(await apiGet('revocations')));
				if (view === 'candidates') run(async () => setCandidates(await apiGet('candidates', {}, { fresh: true })));
				if (view === 'eval' && evalRes === null) run(async () => {
					// 宿主偶发 abort（"signal is aborted"）：静默重试一次再报错
					try { setEvalRes(await apiGet('eval')); }
					catch (e1) {
						if (!String(e1?.message ?? e1).includes('请求被宿主取消')) throw e1;
						setErr('首次请求被宿主取消，重试中…');
						setEvalRes(await apiGet('eval', {}, { fresh: true }));
					}
				});
			}, [tab, sub, tick]);

			// 容器级原生 click 代理：React 合成事件在宿主环境不可靠（novel-forge 教训）
			useEffect(() => {
				const el = rootRef.current;
				if (!el) return undefined;
				const onClick = (ev) => {
					const t = ev.target.closest('[data-action]');
					if (!t) return;
					const action = t.getAttribute('data-action');
					if (action === 'tab') {
						const k = t.getAttribute('data-tab') ?? 'status';
						setTab(k);
						// 切域重置 sub 到该域首项（无 sub 的域置 null，悬空子视图不复现）
						const d = DOMAINS.find((x) => x.key === k);
						setSub(d?.sub ? d.sub[0] : null);
					}
					if (action === 'sub-tab') setSub(t.getAttribute('data-sub'));
					if (action === 'browser-kind') setBrowserUI((prev) => ({ ...(prev ?? {}), kind: t.getAttribute('data-kind') ?? 'all', q: '', sel: null }));
					if (action === 'browser-sel') setBrowserUI((prev) => ({ ...(prev ?? {}), sel: t.getAttribute('data-key') ?? null }));
					if (action === 'star-layout') setStarLayout(t.getAttribute('data-layout') === 'grid' ? 'grid' : 'force');
					if (action === 'star-node') {
						const id = t.getAttribute('data-id');
						const g = starGraphRef.current;
						setStarNode((prev) => (prev?.id === id ? null : g?.nodes.find((n) => n.id === id) ?? null));
					}
					if (action === 'star-bg') setStarNode(null);
					if (action === 'star-asof') {
						const inp = el.querySelector('[data-in="star-turn"]');
						const n = (inp?.value ?? '').trim();
						if (!/^\d+$/.test(n)) { setErr('轮号要是非负整数'); return; }
						run(async () => { setEntitiesGraph(await apiGet('entities', { turn: n })); setStarNode(null); });
					}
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
				if (action === 'panel-refresh') setTick((v) => v + 1); // 重拉当前域数据（tick 已入取数 effect deps）
					if (action === 'cand-accept' || action === 'cand-reject') {
						const id = t.getAttribute('data-id');
						if (!id) return;
						run(async () => {
							await apiPost('candidates', { id, action: action === 'cand-accept' ? 'accept' : 'reject' });
							setCandidates(await apiGet('candidates', {}, { fresh: true }));
							setOverview(await apiGet('overview', {}, { fresh: true }));
						});
					}
				};
				el.addEventListener('click', onClick);
				return () => el.removeEventListener('click', onClick);
			}, []);

			// 浏览器检索框：原生 input 代理，输入即时过 client 侧列表（不发请求、不写账本）。
			useEffect(() => {
				const el = rootRef.current;
				if (!el) return undefined;
				const onInput = (ev) => {
					if (ev.target?.getAttribute?.('data-in') !== 'browser-q') return;
					setBrowserUI((prev) => ({ ...(prev ?? {}), q: ev.target.value ?? '', sel: null }));
				};
				el.addEventListener('input', onInput);
				return () => el.removeEventListener('input', onInput);
			}, []);

			const input = (inKey, placeholder) => h('input', {
				'data-in': inKey, placeholder,
			});

			return h('div', { 'data-taichu-panel': '1', ref: rootRef }, [
				h('div', { className: 'tc-head', key: 'head' }, [
					h('span', { className: 'tc-head-mark' }, h(TaichuGlyph, { size: 20 })),
					h('span', { className: 'tc-brand' }, '太初'),
					h('span', { className: 'tc-ver' }, `v${PLUGIN_VERSION} · 时点世界模型账本`),
				]),
				// 顶栏（panel-reorg）：路径 pill + 连接点 + 刷新。连接点用 err 驱动（err=null→绿）。
				h('div', { className: 'tc-phead', key: 'phead' }, [
					h('span', { className: 'tc-phead-path' }, overview ? shortPath(overview.root) : '…'),
					h('span', { className: `tc-dot${err ? ' off' : ''}` }, null),
					h('button', { className: 'tc-phead-btn', 'data-action': 'panel-refresh' }, '刷新'),
				]),
				h('div', { className: 'tc-nav', key: 'nav' }, DOMAINS.map((d) => h('button', {
					key: d.key, 'data-action': 'tab', 'data-tab': d.key, 'data-on': tab === d.key ? '1' : '0',
				}, d.label))),
				// 域内二级 chips（复用 .tc-chip 样式）：切域时事件代理已把 sub 重置到域首项
				DOMAINS.find((d) => d.key === tab)?.sub ? h('div', { className: 'tc-subtabs', key: 'subs' },
					DOMAINS.find((d) => d.key === tab).sub.map((k) => h('button', {
						key: k, className: 'tc-chip', 'data-action': 'sub-tab', 'data-sub': k, 'data-on': sub === k ? '1' : '0',
					}, DOMAINS.find((d) => d.key === tab).labels[k]))) : null,
				err ? h('div', { className: 'tc-err', key: 'err' }, err) : null,
				busy ? h('div', { className: 'tc-hint', key: 'busy' }, '读取账本…') : null,
				view === 'status' ? h(StatusView, { overview, key: 'v' }) : null,
			view === 'browse' ? h(BrowserView, { overview, ledger, browserUI, trace: recallTrace, key: 'v' }) : null,
				view === 'overview' ? h(OverviewView, { data: overview, key: 'v' }) : null,
				view === 'canvas' ? h(CanvasView, { data: canvasData, key: 'v' }) : null,
				view === 'doctor' ? h(DoctorView, { data: doctorData, key: 'v' }) : null,
				view === 'star' ? [
					(() => {
						const g = buildEntityGraph(entitiesGraph, starLayout);
						starGraphRef.current = g;
						return [
							h('div', { className: 'tc-star-head', key: 'sh' }, [
								h('span', { className: 'tc-star-title' }, '记忆星图'),
								h('div', { className: 'tc-star-layout-toggle', key: 'lt' }, [
								h('button', { key: 'f', 'data-action': 'star-layout', 'data-layout': 'force', 'data-on': starLayout === 'force' ? '1' : '0' }, '自然'),
								h('button', { key: 'g', 'data-action': 'star-layout', 'data-layout': 'grid', 'data-on': starLayout === 'grid' ? '1' : '0' }, '网格'),
							]),
							input('star-turn', 'as-of 轮号（空=最新）'),
							h('button', { 'data-action': 'star-asof' }, '回放'),
							h('span', { className: 'tc-star-meta' }, `${g.nodes.length} 实体 · ${g.edges.length} 关联${g.turn != null ? ` · 第 ${g.turn} 轮` : ''}${g.demo ? ' · 演示' : ''} · 可拖拽节点`),
							]),
							h(StarGraph, { graph: g, active: starNode, key: `sg-${starLayout}` }),
							starNode ? h('div', { className: 'tc-star-detail', key: 'sd' }, [
								h('span', { className: 'tc-star-detail-label' }, '选中节点'),
								h('strong', null, starNode.label),
								h('span', { className: 'tc-hint' }, starNode.counts
									? `事实 ${starNode.counts.facts} · 认知 ${starNode.counts.cognition} · 承诺 ${starNode.counts.pledges} · 推论 ${starNode.counts.derivations} · 关联 ${starNode.deg} 条${starNode.counts.aliases && starNode.counts.aliases.length ? ` · 别名 ${starNode.counts.aliases.join('、')}` : ''}`
									: `关联 ${starNode.deg} 条 · 点击空白处取消`),
							]) : null,
						];
					})(),
				] : null,
				view === 'ledger' ? [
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
				view === 'pledges' ? h(PledgesView, { data: pledges, key: 'v' }) : null,
				view === 'candidates' ? h(CandidatesView, { data: candidates, key: 'v' }) : null,
				view === 'revocations' ? h(RevocationsView, { data: revocations, key: 'v' }) : null,
				view === 'recall' ? [
					h('div', { className: 'tc-bar', key: 'bar' }, [
						input('recall-q', '查询词（如：迁移方案 / 部署环境）'),
						h('button', { 'data-action': 'recall-run' }, '检索'),
					]),
					h(RecallView, { res: recallRes, key: 'v' }),
				] : null,
				view === 'eval' ? [
					h('div', { className: 'tc-bar', key: 'bar' }, [
						h('button', { 'data-action': 'eval-run' }, '跑评测'),
					]),
					h(EvalView, { res: evalRes, key: 'v' }),
				] : null,
			]);
		}

		// ── 左栏图标 + 主区面板（仿 dsh-mnemon / misakanet 的主视图形态）────
		const PANEL_ID = 'taichu-memory';

		// 太初字形：按 docs/logo.png（804×804）像素坐标 1:1 还原的纯内联 SVG。
		// 太初图形标：豆包「原点网络」高清原稿（722×722）逐像素矢量还原。
		// 外轮廓 + 12 个内部孔洞用 evenodd 一条 path 描述；8 散点独立圆；中心核。
		// 青色主体 #298a9e 在暗底可见；中心核在暗底用亮青 #67d3e0（原稿深核 #071b20 在暗底会消失）。
		// 宿主不托管静态资源，故用内联 SVG 而非 data-URI PNG（原图 base64 200KB 会撑爆 client.js）。
		function TaichuGlyph({ size, className } = {}) {
			const side = size || 22;
			return h('svg', {
				width: side, height: side, viewBox: '0 0 722 722', fill: 'none',
				className: className ? `taichu-glyph ${className}` : 'taichu-glyph',
				'aria-hidden': 'true', focusable: 'false',
				style: { display: 'block', flex: 'none' },
			}, [
				h('path', { key: 'body', fillRule: 'evenodd', fill: '#298a9e', d:
					'M354.0 61.0L340.0 67.0L331.0 77.0L328.0 87.0L326.0 89.0L305.0 91.0L280.0 97.0L247.0 109.0L218.0 124.0L182.0 149.0L150.0 180.0L131.0 204.0L114.0 231.0L100.0 260.0L91.0 285.0L84.0 312.0L82.0 330.0L78.0 333.0L71.0 335.0L61.0 344.0L55.0 356.0L54.0 370.0L56.0 377.0L63.0 388.0L69.0 393.0L80.0 398.0L82.0 419.0L88.0 447.0L100.0 481.0L115.0 511.0L127.0 530.0L143.0 551.0L172.0 581.0L193.0 598.0L214.0 612.0L256.0 633.0L300.0 647.0L328.0 652.0L337.0 652.0L350.0 660.0L366.0 661.0L376.0 657.0L381.0 653.0L390.0 653.0L421.0 648.0L441.0 643.0L481.0 628.0L504.0 616.0L530.0 599.0L551.0 582.0L576.0 557.0L602.0 522.0L622.0 484.0L633.0 454.0L638.0 435.0L642.0 413.0L644.0 389.0L658.0 381.0L665.0 373.0L670.0 361.0L670.0 349.0L668.0 342.0L662.0 332.0L652.0 324.0L644.0 322.0L640.0 319.0L635.0 295.0L628.0 273.0L618.0 249.0L601.0 221.0L595.0 222.0L594.0 226.0L604.0 241.0L616.0 266.0L625.0 291.0L631.0 315.0L631.0 320.0L629.0 322.0L626.0 322.0L618.0 326.0L610.0 334.0L518.0 281.0L515.0 278.0L517.0 271.0L514.0 262.0L508.0 256.0L503.0 254.0L494.0 254.0L488.0 256.0L441.0 195.0L449.0 191.0L495.0 182.0L498.0 180.0L496.0 176.0L491.0 176.0L437.0 189.0L394.0 133.0L384.0 122.0L386.0 120.0L390.0 120.0L433.0 130.0L457.0 139.0L479.0 150.0L494.0 160.0L499.0 160.0L500.0 155.0L480.0 142.0L455.0 130.0L422.0 119.0L392.0 114.0L387.0 111.0L390.0 106.0L391.0 99.0L393.0 97.0L399.0 97.0L432.0 104.0L473.0 119.0L505.0 136.0L529.0 153.0L524.0 165.0L525.0 177.0L529.0 185.0L536.0 192.0L548.0 197.0L558.0 197.0L568.0 193.0L575.0 187.0L580.0 178.0L581.0 162.0L578.0 154.0L570.0 145.0L563.0 141.0L552.0 139.0L543.0 141.0L534.0 147.0L510.0 129.0L469.0 108.0L427.0 94.0L407.0 90.0L393.0 89.0L391.0 87.0L389.0 79.0L379.0 67.0L365.0 61.0ZM188.0 550.0L190.0 548.0L199.0 554.0L214.0 556.0L230.0 550.0L238.0 543.0L329.0 606.0L332.0 609.0L329.0 616.0L327.0 618.0L298.0 612.0L257.0 597.0L216.0 573.0ZM470.0 517.0L382.0 602.0L377.0 598.0L367.0 594.0L353.0 594.0L345.0 597.0L335.0 604.0L241.0 538.0L244.0 526.0L246.0 524.0L418.0 510.0L463.0 505.0ZM114.0 402.0L187.0 497.0L181.0 505.0L177.0 515.0L177.0 529.0L183.0 541.0L181.0 543.0L158.0 516.0L135.0 478.0L127.0 460.0L117.0 429.0L112.0 406.0ZM90.0 397.0L97.0 397.0L100.0 395.0L104.0 397.0L106.0 413.0L112.0 439.0L128.0 481.0L150.0 518.0L174.0 547.0L200.0 571.0L236.0 595.0L273.0 612.0L298.0 620.0L325.0 625.0L327.0 627.0L327.0 634.0L331.0 642.0L329.0 644.0L286.0 635.0L258.0 625.0L229.0 611.0L194.0 588.0L175.0 572.0L158.0 555.0L134.0 525.0L123.0 508.0L110.0 483.0L103.0 466.0L93.0 433.0L88.0 399.0ZM610.0 387.0L612.0 389.0L610.0 408.0L599.0 452.0L590.0 474.0L579.0 495.0L569.0 511.0L552.0 533.0L521.0 563.0L504.0 576.0L483.0 589.0L456.0 602.0L433.0 610.0L414.0 615.0L393.0 618.0L386.0 607.0L474.0 522.0L488.0 529.0L502.0 530.0L513.0 526.0L523.0 517.0L529.0 505.0L530.0 492.0L528.0 485.0L522.0 474.0ZM633.0 388.0L635.0 390.0L633.0 418.0L629.0 438.0L620.0 467.0L603.0 504.0L588.0 528.0L571.0 550.0L537.0 583.0L517.0 598.0L496.0 611.0L474.0 622.0L446.0 633.0L415.0 641.0L391.0 644.0L389.0 642.0L392.0 636.0L393.0 628.0L395.0 626.0L433.0 618.0L466.0 606.0L488.0 595.0L520.0 574.0L550.0 547.0L577.0 513.0L598.0 475.0L610.0 442.0L615.0 422.0L619.0 397.0L619.0 387.0L622.0 385.0L628.0 388.0ZM512.0 284.0L603.0 337.0L606.0 340.0L602.0 349.0L602.0 361.0L604.0 368.0L610.0 377.0L518.0 470.0L510.0 466.0L504.0 465.0L502.0 463.0L502.0 292.0ZM208.0 263.0L219.0 270.0L219.0 281.0L206.0 442.0L204.0 488.0L192.0 494.0L112.0 388.0L119.0 379.0L122.0 370.0L121.0 355.0L115.0 345.0ZM433.0 195.0L483.0 259.0L479.0 268.0L479.0 278.0L484.0 286.0L496.0 293.0L496.0 462.0L494.0 464.0L479.0 469.0L473.0 474.0L465.0 487.0L464.0 498.0L462.0 500.0L347.0 509.0L246.0 519.0L244.0 517.0L241.0 506.0L230.0 494.0L222.0 490.0L211.0 489.0L209.0 487.0L225.0 271.0L227.0 269.0L242.0 264.0L249.0 257.0L253.0 250.0L253.0 236.0L255.0 234.0ZM429.0 189.0L427.0 191.0L330.0 211.0L252.0 229.0L248.0 224.0L339.0 120.0L347.0 125.0L354.0 127.0L365.0 127.0L377.0 122.0ZM328.0 120.0L330.0 122.0L244.0 219.0L234.0 214.0L222.0 213.0L211.0 217.0L204.0 223.0L199.0 231.0L197.0 238.0L198.0 249.0L204.0 259.0L115.0 337.0L113.0 335.0L120.0 304.0L132.0 270.0L151.0 234.0L176.0 201.0L204.0 174.0L229.0 156.0L248.0 145.0L265.0 137.0L290.0 128.0ZM325.0 97.0L331.0 110.0L329.0 113.0L313.0 115.0L288.0 121.0L265.0 129.0L238.0 142.0L202.0 166.0L172.0 194.0L149.0 223.0L128.0 260.0L114.0 298.0L109.0 317.0L107.0 333.0L103.0 335.0L97.0 332.0L93.0 332.0L90.0 329.0L93.0 310.0L99.0 287.0L109.0 260.0L131.0 219.0L155.0 187.0L182.0 160.0L211.0 138.0L233.0 125.0L259.0 113.0L282.0 105.0L312.0 98.0Z' }),
				h('circle', { key: 'd0', cx: 517, cy: 646, r: 12, fill: '#298a9e' }),
				h('circle', { key: 'd1', cx: 57, cy: 265, r: 11, fill: '#298a9e' }),
				h('circle', { key: 'd2', cx: 668, cy: 269, r: 11, fill: '#298a9e' }),
				h('circle', { key: 'd3', cx: 174, cy: 110, r: 11, fill: '#298a9e' }),
				h('circle', { key: 'd4', cx: 58, cy: 479, r: 11, fill: '#298a9e' }),
				h('circle', { key: 'd5', cx: 492, cy: 83, r: 8, fill: '#298a9e' }),
				h('circle', { key: 'd6', cx: 218, cy: 647, r: 8, fill: '#298a9e' }),
				h('circle', { key: 'd7', cx: 660, cy: 477, r: 8, fill: '#298a9e' }),
				h('circle', { key: 'core', cx: 361.2, cy: 366.1, r: 72, fill: '#67d3e0' }),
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
			__internals: { API_BASE, FENCE, PANEL_ID, TaichuGlyph, TaichuPanelIcon, TaichuMainView, TaichuPanel, apiGet, apiPost, buildStarGraph, buildEntityGraph, StarGraph, BrowserView, browserRows, CanvasView, DoctorView, CandidatesView, DOMAINS, statusLevel, StatusView, __layoutCache: layoutCache },
		};
		return module.exports;
	},
});
