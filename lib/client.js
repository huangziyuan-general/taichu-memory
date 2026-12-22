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
		const PLUGIN_VERSION = '0.27.0';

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

		// 写面入口：POST /candidates（账本：采纳/拒绝候选）+ POST /panel-settings（旋钮覆盖层，非账本）。
		// 永不静默重试——写操作重试可能重复落账/重复写盘。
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

		// ── 样式：scoped 到面板根；内容指纹比对，旧元素自动升级 ──────────────────
		// 教训（2026-12-20 截图实证）：原先「有元素就 return」导致改版后旧 style 留在 DOM，
		// 新 CSS 一行都进不去，面板呈裸 HTML。改成比对文本，不等就原地覆写——不用硬刷新。
		const STYLE_ID = 'taichu-panel-style';
		const STYLE_CSS = `
				[data-taichu-panel]{
				  /* v0.28 视觉分层：背景压深、边框三级、语义色独立。
				     只改 token 不改类名——其余视图零回归，总览先吃到新视觉（阶段一）。 */
				  --tc-bg:#0a0e16; --tc-surface:#111827; --tc-surface-2:#1a2434;
				  --tc-raise:#1e2a3c;
				  --tc-line:#2a3850; --tc-line-soft:#1e2839;
				  --tc-ink:#e8eef7; --tc-dim:#9fb0c9; --tc-dim2:#6b7d96;
				  --tc-cyan:#5eead4; --tc-pink:#f472b6; --tc-amber:#fbbf24;
				  --tc-violet:#a78bfa; --tc-green:#34d399;
				  --tc-red:#f87171; --tc-red-soft:rgba(248,113,113,.1);
				  --tc-cyan-soft:rgba(94,234,212,.11);
				  --tc-radius:10px;
				  /* 对齐设计稿分层：根=页底色 #0a0e16 + 卡片边框圆角；顶栏/rail=亮一档 #111827 横带 */
				  background:var(--tc-bg); border:1px solid var(--tc-line-soft); border-radius:12px;
				  overflow:hidden;
				  font-size:14px; color:var(--tc-ink); line-height:1.6;
				  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Noto Sans",sans-serif;
				  position:relative; display:flex; flex-direction:column; flex:1;
				}
				[data-taichu-panel] *{box-sizing:border-box}
				[data-taichu-panel] ::selection{background:rgba(94,234,212,.22)}
				[data-taichu-panel] button{font-family:inherit}
				[data-taichu-panel] code,[data-taichu-panel] pre{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}

				/* 顶栏（单行：品牌 + 路径 pill + 连接点 + 刷新 + 版本） */
				/* 顶栏（单行横带，对标设计稿 .topbar：亮一档底色 + 底边线，横贯全宽） */
				.tc-phead{display:flex;align-items:center;gap:10px;padding:12px 16px;
				  background:var(--tc-surface);border-bottom:1px solid var(--tc-line)}
				.tc-phead-brand{display:flex;align-items:center;gap:8px;font-size:14px;font-weight:700;color:var(--tc-ink);letter-spacing:.2px}
				.tc-phead-sub{font-size:9.5px;font-weight:600;letter-spacing:1px;color:var(--tc-dim2);text-transform:uppercase}
				.tc-phead-path{font-size:11px;color:var(--tc-dim);font-family:ui-monospace,Menlo,monospace;
				  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:38%}
				.tc-phead-conn{margin-left:auto;display:flex;align-items:center;gap:6px;font-size:10.5px;color:var(--tc-dim)}
				.tc-phead-btn{appearance:none;background:transparent;border:1px solid var(--tc-line);color:var(--tc-dim);
				  font-size:11px;font-weight:600;border-radius:7px;padding:3px 11px;cursor:pointer;transition:all .15s}
				.tc-phead-btn:hover{border-color:var(--tc-cyan);color:var(--tc-ink)}
				.tc-phead-ver{font-size:10.5px;color:var(--tc-dim);white-space:nowrap}

				/* v0.28 导航：左侧 rail（图标+文字）+ 右侧工作区；域内二级 segmented 按钮组 */
				/* 内容少的视图（召回/体检）也要撑满宿主高度，不然切 tab 后面板塌成一条 */
				.tc-shell{display:flex;align-items:stretch;gap:0;flex:1;min-height:420px}
				.tc-rail{display:flex;flex-direction:column;gap:4px;flex:none;width:66px;
				  padding:10px 5px;border-right:1px solid var(--tc-line-soft);background:var(--tc-surface)}
				.tc-rail button{appearance:none;display:flex;flex-direction:column;align-items:center;gap:3px;
				  background:transparent;border:0;border-radius:8px;color:var(--tc-dim2);cursor:pointer;
				  padding:8px 2px;font-size:10.5px;font-weight:600;transition:background .15s,color .15s}
				.tc-rail button:hover{color:var(--tc-ink);background:var(--tc-surface-2)}
				.tc-rail button[data-on="1"]{color:var(--tc-cyan);background:var(--tc-cyan-soft)}
				.tc-rail svg{width:19px;height:19px;stroke:currentColor;fill:none;stroke-width:1.7;
				  stroke-linecap:round;stroke-linejoin:round}
				.tc-rail-tx{white-space:nowrap;line-height:1.2}
				.tc-rail-badge{min-width:15px;height:15px;padding:0 3px;border-radius:8px;background:var(--tc-amber);
				  color:#1a1206;font-size:9px;font-weight:700;display:flex;align-items:center;justify-content:center;
				  margin-top:-14px;margin-left:30px}
				.tc-rail-foot{margin-top:auto;font-size:8.5px;color:var(--tc-dim2);writing-mode:vertical-rl;
				  letter-spacing:1px;opacity:.6;white-space:nowrap}
				.tc-main{flex:1;min-width:0;padding:16px 18px 22px}
				.tc-subtabs{display:inline-flex;gap:2px;padding:3px;margin-bottom:14px;
				  background:var(--tc-surface);border:1px solid var(--tc-line-soft);border-radius:8px}
				.tc-subtabs button{appearance:none;background:transparent;border:0;color:var(--tc-dim);
				  border-radius:6px;padding:5px 13px;font-size:12px;font-weight:600;cursor:pointer;
				  transition:color .15s,background .15s;white-space:nowrap}
				.tc-subtabs button:hover{color:var(--tc-ink)}
				.tc-subtabs button[data-on="1"]{color:var(--tc-bg);background:var(--tc-cyan);font-weight:700}

				/* 状态条 / 错误 / 提示 */
				.tc-err{border:1px solid rgba(239,68,68,.4);background:var(--tc-red-soft);border-radius:8px;
				  padding:9px 12px;color:#fca5a5;font-size:12px;margin-bottom:12px}
				.tc-hint{font-size:11.5px;color:var(--tc-dim);padding:3px 0;line-height:1.7}

				/* 卡片 / 分区（扁平：无角标、无辉光） */
				.tc-card{background:var(--tc-surface);border:1px solid var(--tc-line-soft);
				  border-radius:var(--tc-radius);padding:16px 18px;margin-bottom:12px}
				.tc-card h3{margin:0 0 12px;font-size:13px;color:var(--tc-ink);font-weight:700;letter-spacing:0;text-transform:none}
				.tc-sect{margin:20px 0 10px;font-size:13px;font-weight:700;color:var(--tc-ink);
				  letter-spacing:0;display:flex;align-items:center;gap:8px;text-transform:none}
				.tc-sect .tc-badge{margin-left:auto;font-weight:500}

				/* KPI 网格（浏览器视图） */
				.tc-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-bottom:12px}
				.tc-grid .tc-card{margin-bottom:0;min-height:88px}
				.tc-num{font-size:20px;font-weight:700;line-height:1.2;letter-spacing:-.3px;color:var(--tc-ink);
				  font-variant-numeric:tabular-nums}
				.tc-num-muted{font-size:17px;font-weight:600;color:var(--tc-dim);font-variant-numeric:tabular-nums}
				.tc-label{font-size:11px;color:var(--tc-dim);letter-spacing:0;text-transform:none}
				.tc-row{display:flex;justify-content:space-between;gap:12px;padding:8px 0;font-size:12.5px}
				.tc-row+.tc-row{border-top:1px solid var(--tc-line-soft)}
				.tc-path{font-size:11px;color:var(--tc-dim);word-break:break-all;font-family:ui-monospace,Menlo,monospace}

				/* 徽章 / 状态点（纯色，无光晕） */
				.tc-badge{display:inline-block;font-size:10px;font-weight:600;border:1px solid var(--tc-line);
				  border-radius:5px;padding:1px 7px;margin-left:6px;color:var(--tc-dim);vertical-align:middle;background:var(--tc-surface-2)}
				.tc-badge.red{border-color:rgba(239,68,68,.5);color:#fca5a5;background:var(--tc-red-soft)}
				.tc-bad{color:#fca5a5}
				.tc-dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:#4ade80;flex:none;
				  box-shadow:0 0 0 3px rgba(52,211,153,.12)}
				.tc-dot.off{background:var(--tc-red);box-shadow:0 0 0 3px rgba(248,113,113,.12)}
				.tc-dot.amber{background:var(--tc-amber)}

				/* 工具条 / 输入 */
				.tc-bar{display:flex;gap:8px;margin:12px 0 14px;align-items:center}
				.tc-bar input{flex:1;background:var(--tc-surface);border:1px solid var(--tc-line);color:var(--tc-ink);
				  border-radius:8px;padding:8px 12px;font-size:12.5px;min-width:0;font-family:inherit}
				.tc-bar input:focus{outline:none;border-color:var(--tc-cyan)}
				.tc-bar input::placeholder{color:var(--tc-dim)}
				.tc-bar button{background:var(--tc-cyan);border:0;color:#0a0f14;border-radius:8px;padding:8px 16px;
				  cursor:pointer;font-size:12px;font-weight:700;white-space:nowrap;font-family:inherit}
				.tc-bar button:hover{filter:brightness(1.08)}
				.tc-actions{display:flex;gap:8px;margin-top:10px}
				.tc-actions button{appearance:none;background:transparent;border:1px solid var(--tc-line);color:var(--tc-ink);
				  font-size:11px;font-weight:600;border-radius:7px;padding:4px 14px;cursor:pointer;transition:border-color .15s}
				.tc-actions button:hover{border-color:var(--tc-cyan)}
				.tc-actions button[data-action="cand-reject"]:hover{border-color:var(--tc-red);color:#fca5a5}

				/* 列表 / 引用 */
				.tc-hit{border-top:1px solid var(--tc-line-soft);padding:10px 0;font-size:12.5px}
				.tc-hit:first-of-type{border-top:0}
				.tc-src{color:var(--tc-dim);font-size:11px;font-weight:600}
				.tc-quote{color:var(--tc-ink);opacity:.85;margin-top:3px;word-break:break-word;font-size:12px}
				.tc-case{display:flex;gap:10px;padding:8px 0;font-size:12px;align-items:baseline;border-top:1px solid var(--tc-line-soft)}
				.tc-case:first-of-type{border-top:0}
				.tc-mark{font-weight:700;flex:0 0 14px}

				/* 空状态 */
				.tc-empty{text-align:center;padding:36px 16px}
				.tc-empty-mark{font-size:24px;color:var(--tc-dim);line-height:1;margin-bottom:10px}
				.tc-empty-title{font-size:14px;font-weight:600;color:var(--tc-ink);margin-bottom:6px}
				.tc-empty-sub{font-size:11.5px;color:var(--tc-dim);line-height:1.8}

				/* 记忆星图（画布保留网格底纹，去辉光去扫描线；节点/图例用纯色点） */
				.tc-star{position:relative;border:1px solid var(--tc-line-soft);border-radius:var(--tc-radius);
				  background:
				             repeating-linear-gradient(0deg,transparent,transparent 39px,rgba(130,160,200,.04) 40px),
				             repeating-linear-gradient(90deg,transparent,transparent 39px,rgba(130,160,200,.04) 40px),
				             var(--tc-bg);
				  overflow:hidden}
				.tc-star-svg{display:block;width:100%;height:auto;max-height:520px}
				.tc-core-ring{fill:none;stroke:var(--tc-cyan);stroke-width:1;opacity:.3}
				.tc-core-ring2{fill:none;stroke:var(--tc-pink);stroke-width:1;opacity:.35}
				.tc-core-dot{fill:rgba(94,234,212,.15);stroke:var(--tc-cyan);stroke-width:1.5}
				.tc-core-label{fill:#fff;font-size:11px;font-weight:700;letter-spacing:1px}
				.tc-edge{stroke-width:1.3;opacity:.5}
				.tc-edge.dim{opacity:.08}
				.tc-edge.broken{stroke-dasharray:4 5;opacity:.85}
				.tc-node{cursor:pointer;transition:opacity .2s}
				.tc-node.dim{opacity:.15}
				.tc-node-halo{opacity:.1}
				.tc-node-dot{stroke:rgba(255,255,255,.65);stroke-width:.8}
				.tc-node.active .tc-node-halo{opacity:.25}
				.tc-node.active .tc-node-dot{stroke:#fff;stroke-width:1.4}
				.tc-node.dragged .tc-node-dot{stroke:#fff;stroke-width:1.3}
				.tc-node.dragged .tc-node-halo{opacity:.25}
				.tc-node-label{fill:var(--tc-ink);font-size:11px;opacity:.9;pointer-events:none;
				  paint-order:stroke;stroke:#0d1017;stroke-width:3px;stroke-linejoin:round}
				.tc-legend{position:absolute;left:14px;bottom:12px;display:flex;gap:14px;flex-wrap:wrap;font-size:10.5px;color:var(--tc-dim)}
				.tc-legend-item{display:inline-flex;align-items:center;gap:5px}
				.tc-lg{display:inline-block;width:7px;height:7px;border-radius:50%}
				.tc-lg.fact{background:var(--tc-cyan)}
				.tc-lg.cognition{background:var(--tc-pink)}
				.tc-lg.pledge{background:var(--tc-amber)}
				.tc-lg.entity{background:#e2e8f0}
				.tc-lg.broken{background:var(--tc-red)}
				.tc-lg.derivation{background:#a78bfa}
				.tc-graph-note{position:absolute;right:14px;top:12px;font-size:10.5px;color:var(--tc-amber)}
				.tc-star-head{display:flex;align-items:center;gap:12px;margin:2px 2px 12px;flex-wrap:wrap}
				.tc-star-layout-toggle{display:inline-flex;gap:4px;background:var(--tc-surface-2);
				  border:1px solid var(--tc-line-soft);border-radius:8px;padding:3px;margin-left:auto}
				.tc-star-layout-toggle button{appearance:none;background:transparent;border:0;color:var(--tc-dim);
				  border-radius:5px;padding:4px 11px;font-size:11px;font-weight:600;cursor:pointer;transition:all .15s}
				.tc-star-layout-toggle button:hover{color:var(--tc-ink)}
				.tc-star-layout-toggle button[data-on="1"]{color:var(--tc-cyan);background:var(--tc-surface)}
				.tc-star-title{font-size:14px;font-weight:700;letter-spacing:.2px;color:var(--tc-ink)}
				.tc-star-meta{font-size:10.5px;color:var(--tc-dim);margin-left:auto}
				.tc-star-detail{margin-top:12px;padding:10px 14px;border:1px solid var(--tc-line-soft);
				  border-radius:8px;background:var(--tc-surface);font-size:12px;display:flex;gap:10px;align-items:baseline}
				.tc-star-detail-label{font-size:10.5px;color:var(--tc-dim)}
				.tc-star-detail strong{color:var(--tc-ink)}
				.tc-star-detail .tc-hint{margin-left:auto}

				/* 统一浏览器 */
				.tc-trace{display:flex;gap:10px;align-items:baseline;flex-wrap:wrap;margin-bottom:12px;
				  padding:9px 13px;border:1px solid rgba(167,139,250,.25);border-radius:8px;background:rgba(167,139,250,.06)}
				.tc-trace-badge{font-size:9.5px;font-weight:700;letter-spacing:.5px;color:#c4b5fd;
				  border:1px solid rgba(167,139,250,.4);border-radius:5px;padding:1px 7px;flex:none}
				.tc-trace-body{font-size:11.5px;color:var(--tc-ink);opacity:.9;line-height:1.6}
				.tc-trace-meta{font-size:9.5px;color:var(--tc-dim);margin-left:auto;white-space:nowrap}
				.tc-cap{margin-bottom:14px;padding:11px 14px;border:1px solid var(--tc-line-soft);
				  border-radius:10px;background:var(--tc-surface)}
				.tc-cap-line{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap}
				.tc-cap-title{font-size:11px;font-weight:700;letter-spacing:.3px;color:var(--tc-ink);text-transform:none}
				.tc-cap-meta{font-size:10.5px;color:var(--tc-dim);margin-left:auto;white-space:nowrap}
				.tc-cap-bar{height:5px;border-radius:5px;background:var(--tc-surface-2);
				  border:1px solid var(--tc-line-soft);margin-top:9px;overflow:hidden}
				.tc-cap-fill{height:100%;border-radius:5px;background:var(--tc-cyan)}
				.tc-cap-fill.hot{background:var(--tc-amber)}
				.tc-kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin-bottom:13px}
				.tc-kpis-5{grid-template-columns:repeat(5,minmax(0,1fr))}
				@media (max-width:900px){.tc-kpis-5{grid-template-columns:repeat(3,minmax(0,1fr))}}
				@media (max-width:560px){.tc-kpis,.tc-kpis-5{grid-template-columns:repeat(2,minmax(0,1fr))}}
				.tc-kpi{background:var(--tc-surface);border:1px solid var(--tc-line-soft);border-radius:9px;padding:11px 13px}
				.tc-kpi-n{font-size:19px;font-weight:700;line-height:1.2;color:var(--tc-ink);
				  font-variant-numeric:tabular-nums}
				.tc-kpi-l{font-size:10.5px;color:var(--tc-dim);letter-spacing:.3px;margin-top:4px;text-transform:none}
				.tc-kpi-s{font-size:10.5px;color:var(--tc-dim);margin-top:2px}
				.tc-tools{display:flex;gap:7px;align-items:center;flex-wrap:wrap;margin-bottom:12px}
				.tc-tools input{flex:1;min-width:140px;background:var(--tc-surface);border:1px solid var(--tc-line);
				  color:var(--tc-ink);border-radius:8px;padding:7px 12px;font-size:12px;font-family:inherit}
				.tc-tools input:focus{outline:none;border-color:var(--tc-cyan)}
				.tc-tools input::placeholder{color:var(--tc-dim)}
				.tc-chip{appearance:none;background:transparent;border:1px solid var(--tc-line);color:var(--tc-dim);
				  border-radius:7px;padding:6px 11px;font-size:11.5px;font-weight:500;cursor:pointer;transition:all .15s;white-space:nowrap}
				.tc-chip:hover{border-color:var(--tc-cyan);color:var(--tc-ink)}
				.tc-chip[data-on="1"]{color:var(--tc-cyan);border-color:var(--tc-cyan);background:rgba(94,234,212,.08)}
				.tc-browse{display:grid;grid-template-columns:minmax(190px,.85fr) minmax(0,1.4fr);gap:12px;min-height:360px}
				@media (max-width:760px){.tc-browse{grid-template-columns:1fr}}
				.tc-bl{border:1px solid var(--tc-line-soft);border-radius:10px;background:var(--tc-surface);
				  overflow:auto;max-height:520px;padding:5px}
				.tc-br{border:1px solid var(--tc-line-soft);border-radius:10px;background:var(--tc-surface);
				  padding:15px 17px;overflow:auto;max-height:520px}
				.tc-brow{display:flex;gap:9px;align-items:baseline;padding:9px 10px;border-radius:7px;cursor:pointer;
				  font-size:12px;transition:background .14s;border:1px solid transparent}
				.tc-brow:hover{background:var(--tc-surface-2)}
				.tc-brow[data-on="1"]{background:var(--tc-surface-2);border-color:var(--tc-line)}
				.tc-brow-k{font-size:9px;font-weight:700;letter-spacing:.3px;padding:1px 6px;border-radius:4px;flex:none;
				  border:1px solid var(--tc-line);color:var(--tc-dim)}
				.tc-brow-t{color:var(--tc-ink);font-weight:600;word-break:break-word}
				.tc-brow-turn{font-size:9.5px;color:var(--tc-dim);margin-left:auto;white-space:nowrap;flex:none}
				.tc-brow-sess{font-size:9.5px;color:var(--tc-cyan);background:var(--tc-cyan-soft);border-radius:999px;
				  padding:1px 7px;max-width:130px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:none;margin-left:auto}
				.tc-brow-sess + .tc-brow-turn{margin-left:0}
				.tc-brow-s{font-size:10.5px;color:var(--tc-dim);margin-top:3px;line-height:1.5;word-break:break-word;
				  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
				.tc-detail-kicker{font-size:10.5px;font-weight:600;letter-spacing:.3px;color:var(--tc-dim);text-transform:none;margin-bottom:5px}
				.tc-detail-title{font-size:15px;font-weight:700;color:var(--tc-ink);margin-bottom:12px;word-break:break-word}
				.tc-detail-row{display:grid;grid-template-columns:88px minmax(0,1fr);gap:10px;padding:7px 0;
				  font-size:12px;border-top:1px solid var(--tc-line-soft)}
				.tc-detail-row:first-of-type{border-top:0}
				.tc-detail-k{color:var(--tc-dim);font-size:10.5px}
				.tc-detail-v{color:var(--tc-ink);word-break:break-word;line-height:1.6}
				.tc-detail-quote{margin-top:10px;padding:9px 12px;border-left:2px solid var(--tc-cyan);
				  background:var(--tc-surface-2);border-radius:0 8px 8px 0;font-size:11.5px;
				  color:var(--tc-ink);line-height:1.7;word-break:break-word}
				.tc-detail-empty{text-align:center;color:var(--tc-dim);font-size:12px;padding:44px 12px;line-height:1.8}

				/* 任务画布 / 记忆体检 */
				.tc-canvas-head{display:flex;align-items:baseline;gap:12px;margin:2px 2px 12px;flex-wrap:wrap}
				.tc-canvas-title{font-size:14px;font-weight:700;letter-spacing:.2px;color:var(--tc-ink)}
				.tc-canvas-meta{font-size:10.5px;color:var(--tc-dim);margin-left:auto}
				.tc-canvas-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(220px,.8fr);gap:14px}
				@media (max-width:720px){.tc-canvas-grid{grid-template-columns:1fr}}
				.tc-mermaid{white-space:pre;overflow:auto;margin:0;padding:14px 16px;font-size:11.5px;line-height:1.75;
				  background:var(--tc-bg);border:1px solid var(--tc-line-soft);border-radius:10px;
				  color:var(--tc-ink);max-height:420px}
				.tc-canvas-nodes{display:flex;flex-direction:column;gap:0}
				.tc-cnode{border-top:1px solid var(--tc-line-soft);padding:9px 2px;display:flex;gap:9px;align-items:baseline;font-size:12px}
				.tc-cnode:first-of-type{border-top:0}
				.tc-cnode-id{font-weight:700;font-size:11px;color:var(--tc-cyan);flex:0 0 auto;font-family:ui-monospace,Menlo,monospace}
				.tc-cnode-status{flex:0 0 auto;font-size:11px;color:var(--tc-dim)}
				.tc-cnode-status.open{color:var(--tc-dim)}
				.tc-cnode-status.fulfilled{color:var(--tc-cyan)}
				.tc-cnode-status.broken{color:var(--tc-red)}
				.tc-cnode-status.at_risk{color:var(--tc-amber)}
				.tc-cnode-trace{color:var(--tc-dim);font-size:10.5px;word-break:break-word;margin-top:3px}
				.tc-doctor-score{display:flex;align-items:center;gap:14px;padding:12px 16px;border-radius:10px;
				  border:1px solid var(--tc-line-soft);background:var(--tc-surface);margin-bottom:14px}
				.tc-doctor-num{font-size:26px;font-weight:700;line-height:1;color:var(--tc-ink);font-variant-numeric:tabular-nums}
				.tc-doctor-num.warn{color:var(--tc-amber)}
				.tc-doctor-num.bad{color:var(--tc-red)}
				.tc-finding{border-left:3px solid var(--tc-amber);padding:10px 14px;margin-bottom:10px;
				  background:rgba(251,191,36,.05);border-radius:0 8px 8px 0}
				.tc-finding[data-sev="1"]{border-left-color:var(--tc-red);background:rgba(239,68,68,.05)}
				.tc-finding[data-sev="3"]{border-left-color:var(--tc-cyan);background:rgba(94,234,212,.05)}
				.tc-finding-type{font-size:10.5px;font-weight:700;letter-spacing:.3px;color:var(--tc-amber);margin-bottom:4px}
				.tc-finding-detail{font-size:12px;line-height:1.7}
				.tc-finding-advice{font-size:11px;color:var(--tc-dim);line-height:1.7;margin-top:6px}

				/* 系统状态首页（扁平卡：点 + 标题行 / 数字 / 说明） */
				.tc-sec-head{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap;margin:4px 2px 14px}
				.tc-sec-title{margin:0;font-size:13px;font-weight:600;color:var(--tc-ink)}
				.tc-statchip{margin-left:auto;font-size:10.5px;font-weight:600;border:1px solid var(--tc-line);
				  border-radius:6px;padding:3px 10px;color:var(--tc-dim);background:var(--tc-surface-2)}
				.tc-statchip.warn{border-color:rgba(251,191,36,.5);color:var(--tc-amber);background:rgba(251,191,36,.08)}
				.tc-tag{font-size:10px;color:var(--tc-dim2);border:1px solid var(--tc-line);
				  border-radius:20px;padding:1px 8px;font-weight:400}
				.tc-sect-more{margin-left:auto;font-size:10.5px;color:var(--tc-cyan);cursor:pointer;white-space:nowrap}
				.tc-sect-more:hover{text-decoration:underline}
				.tc-sc{display:flex;flex-direction:column;background:var(--tc-surface);
				  border:1px solid var(--tc-line-soft);border-radius:10px;padding:12px 14px;gap:7px}
				.tc-sc .tc-dot{width:7px;height:7px}
				.tc-sc-top{display:flex;align-items:center;gap:7px}
				.tc-sc-title{font-size:11px;color:var(--tc-dim);font-weight:500}
				.tc-sc-num{font-size:17px;font-weight:700;color:var(--tc-ink);font-variant-numeric:tabular-nums;line-height:1.3}
				.tc-sc-sub{font-size:10.5px;color:var(--tc-dim)}
				.tc-sc-sub b{font-weight:600;color:var(--tc-cyan)}
				/* 设计稿对齐：大标题 + 4 张大数字卡 + 三列时间线 */
				.tc-ctx{display:flex;align-items:flex-end;gap:12px;padding:2px 2px 14px;
				  border-bottom:1px solid var(--tc-line-soft);margin-bottom:16px}
				.tc-ctx h1{margin:0;font-size:19px;font-weight:650;letter-spacing:.2px;line-height:1.2}
				.tc-ctx .desc{color:var(--tc-dim2);font-size:11px}
				.tc-kpi{position:relative;overflow:hidden;background:var(--tc-surface);border:1px solid var(--tc-line);
				  border-radius:var(--tc-radius);padding:13px 14px}
				.tc-kpi::before{content:"";position:absolute;left:0;top:0;bottom:0;width:2px;
				  background:var(--kc,var(--tc-cyan));opacity:.7}
				.tc-kpi .lab{display:flex;align-items:center;gap:6px;color:var(--tc-dim);font-size:11px}
				.tc-kpi .num{font-size:26px;font-weight:650;line-height:1.15;margin:9px 0;padding:9px 12px;
				  letter-spacing:-.5px;font-variant-numeric:tabular-nums;
				  background:var(--tc-bg);border:1px solid var(--tc-line-soft);border-radius:9px}
				.tc-kpi .sub{font-size:10.5px;color:var(--tc-dim2)}
				.tc-kpi .sub b{color:var(--kc,var(--tc-cyan));font-weight:600}
				.tc-kpi .sub b.red{color:var(--tc-red)}

				/* 总览叙事层（v0.28 阶段一）：脉搏 / 待办 / 容量 / 注入轨迹。
				   只用新类名，不动上面任何既有类——其余视图零回归。 */
				.tc-pulse{display:flex;align-items:center;gap:12px;padding:11px 14px;
				  border:1px solid rgba(94,234,212,.24);border-radius:var(--tc-radius);
				  background:linear-gradient(90deg,var(--tc-cyan-soft),rgba(94,234,212,0));margin-bottom:14px}
				.tc-pulse-ic{width:30px;height:30px;border-radius:50%;background:var(--tc-cyan-soft);
				  display:flex;align-items:center;justify-content:center;color:var(--tc-cyan);
				  font-size:15px;flex:none}
				.tc-pulse-b{flex:1;min-width:0}
				.tc-pulse-t{font-size:10.5px;color:var(--tc-cyan);font-weight:600;letter-spacing:.3px}
				.tc-pulse-m{font-size:12px;color:var(--tc-ink);margin-top:2px;line-height:1.7;
				  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
				.tc-pulse-m b{color:var(--tc-cyan)}
				.tc-pulse-meta{font-size:10px;color:var(--tc-dim2);white-space:nowrap}
				.tc-chip{display:inline-block;font-size:10px;padding:1px 7px;border-radius:20px;
				  border:1px solid var(--tc-line);color:var(--tc-dim);margin:2px 4px 0 0}
				.tc-chip.c{color:var(--tc-cyan);border-color:rgba(94,234,212,.32)}
				.tc-chip.p{color:var(--tc-pink);border-color:rgba(244,114,182,.32)}
				.tc-chip.a{color:var(--tc-amber);border-color:rgba(251,191,36,.32)}
				.tc-chip.d{color:var(--tc-dim2)}
				.tc-duo{display:grid;grid-template-columns:1fr 1fr;gap:11px;margin-bottom:4px}
				@media (max-width:760px){.tc-duo{grid-template-columns:1fr}}
				.tc-todo{display:flex;align-items:center;gap:10px;padding:10px 13px;border-top:1px solid var(--tc-line-soft)}
				.tc-todo:first-of-type{border-top:0}
				.tc-todo-ic{width:28px;height:28px;border-radius:5px;display:flex;align-items:center;
				  justify-content:center;font-size:13px;flex:none;color:var(--tc-dim)}
				.tc-todo-ic.v{color:var(--tc-violet);background:var(--tc-cyan-soft)}
				.tc-todo-ic.r{color:var(--tc-red);background:var(--tc-red-soft)}
				.tc-todo-ic.c{color:var(--tc-cyan);background:var(--tc-cyan-soft)}
				.tc-todo-tx{flex:1;min-width:0}
				.tc-todo-tx b{font-weight:600;font-size:12px}
				.tc-todo-tx div{font-size:10px;color:var(--tc-dim);margin-top:1px}
				.tc-todo-n{font-size:15px;font-weight:700;font-variant-numeric:tabular-nums;margin-right:3px}
				.tc-todo-btn{appearance:none;border:1px solid var(--tc-line);background:transparent;
				  color:var(--tc-dim);border-radius:6px;padding:3px 9px;font-size:10.5px;cursor:pointer;font-family:inherit}
				.tc-todo-btn:hover{border-color:var(--tc-cyan);color:var(--tc-ink)}
				.tc-cap2{padding:13px 14px}
				.tc-cap2-top{display:flex;justify-content:space-between;font-size:11px;color:var(--tc-dim);margin-bottom:8px}
				.tc-cap2-top .m{color:var(--tc-dim2);font-variant-numeric:tabular-nums}
				.tc-cap2-bar{height:7px;border-radius:4px;background:var(--tc-line-soft);overflow:hidden}
				.tc-cap2-bar i{display:block;height:100%;border-radius:4px;
				  background:linear-gradient(90deg,var(--tc-cyan),#22d3ee)}
				.tc-cap2-bar.a i{background:linear-gradient(90deg,var(--tc-violet),var(--tc-pink))}
				.tc-cap2-foot{display:flex;justify-content:space-between;font-size:10px;color:var(--tc-dim2);margin-top:7px}
				.tc-tl{padding:2px 14px}
				.tc-tl-row{display:grid;grid-template-columns:52px 14px 1fr;gap:8px;padding:9px 0;
				  border-top:1px solid var(--tc-line-soft);align-items:start}
				.tc-tl-turn{font-size:10px;color:var(--tc-dim2);text-align:right;padding-top:2px;
				  font-variant-numeric:tabular-nums;white-space:nowrap}
				.tc-tl-row:first-child{border-top:0}
				.tc-tl-dot{width:9px;height:9px;border-radius:50%;background:var(--tc-cyan);margin:5px auto 0;
				  box-shadow:0 0 0 3px var(--tc-cyan-soft)}
				.tc-tl-dot.miss{background:var(--tc-dim2);box-shadow:none}
				.tc-tl-b b{font-size:12px;font-weight:600}
				.tc-tl-b>div{margin-top:4px}

				/* 对话层回执（conversation.chat.turnTail）：挂在助手回合下方，
				   不进主面板 tc- 容器，样式自带回退色，宿主变量缺席也能读。 */
				.tc-tt{font-family:inherit;font-size:12px;line-height:1.5;margin:6px 0 2px;
				  color:var(--tc-ink,#d7e3e6)}
				.tc-tt-bar{appearance:none;display:inline-flex;align-items:center;gap:7px;
				  background:var(--tc-surface-2,rgba(41,138,158,.08));color:inherit;
				  border:1px solid var(--tc-line,rgba(41,138,158,.35));border-radius:7px;
				  padding:4px 10px;cursor:pointer;font:inherit;font-size:11.5px}
				.tc-tt-bar:hover{border-color:var(--tc-cyan,#67d3e0)}
				.tc-tt-mark{width:7px;height:7px;border-radius:50%;background:var(--tc-cyan,#67d3e0);flex:none}
				.tc-tt-label{font-weight:600;color:var(--tc-cyan,#67d3e0)}
				.tc-tt-metric{color:var(--tc-dim,#8fa5ab)}
				.tc-tt-chev{color:var(--tc-dim,#8fa5ab);font-size:10px}
				.tc-tt-body{margin-top:6px;padding:8px 10px;border:1px solid var(--tc-line,rgba(41,138,158,.25));
				  border-radius:7px;background:var(--tc-surface,rgba(0,0,0,.2))}
				.tc-tt-q{font-size:11px;color:var(--tc-dim,#8fa5ab);margin-bottom:6px}
				.tc-tt-srcs{display:flex;flex-wrap:wrap;gap:5px}

				/* 配置页：可编辑旋钮（非受控输入，值由容器 click 代理读） */
				.tc-cfg-grid{display:flex;flex-direction:column;gap:0}
				.tc-cfg-row{display:grid;grid-template-columns:minmax(0,1fr) 190px;gap:16px;
				  align-items:center;padding:9px 2px;border-bottom:1px solid var(--tc-line-soft);cursor:default}
				.tc-cfg-row:last-child{border-bottom:0}
				.tc-cfg-row>span:first-child{display:flex;flex-direction:column;gap:1px;min-width:0}
				.tc-cfg-label{font-size:12.5px;color:var(--tc-ink);font-weight:600}
				.tc-cfg-sub{font-size:10.5px;color:var(--tc-dim2);white-space:nowrap}
				.tc-cfg-toggle{appearance:none;flex:none;width:34px;height:19px;border-radius:10px;
				  background:var(--tc-surface-2);border:1px solid var(--tc-line);position:relative;cursor:pointer;transition:.15s}
				.tc-cfg-toggle::after{content:'';position:absolute;top:2px;left:2px;width:13px;height:13px;
				  border-radius:50%;background:var(--tc-dim);transition:.15s}
				.tc-cfg-toggle:checked{background:rgba(94,234,212,.22);border-color:var(--tc-cyan)}
				.tc-cfg-toggle:checked::after{left:17px;background:var(--tc-cyan)}
				.tc-cfg-ctrl{width:100%;display:flex;justify-content:flex-end;align-items:center;flex:none}
				.tc-cfg-num{width:86px;background:var(--tc-surface-2);border:1px solid var(--tc-line);
				  color:var(--tc-ink);border-radius:6px;padding:4px 8px;font-size:12px;text-align:right;
				  font-family:inherit;font-variant-numeric:tabular-nums}
				.tc-cfg-num:focus{outline:none;border-color:var(--tc-cyan)}
				.tc-cfg-actions{display:flex;align-items:center;gap:10px;margin-top:12px;flex-wrap:wrap}
				.tc-btn-primary{appearance:none;background:rgba(94,234,212,.14);border:1px solid var(--tc-cyan);
				  color:var(--tc-cyan);border-radius:7px;padding:5px 14px;font-size:12px;font-weight:600;cursor:pointer;transition:.15s}
				.tc-btn-primary:hover{background:rgba(94,234,212,.24)}
				.tc-btn-primary:disabled{opacity:.5;cursor:wait}
				.tc-notice{border:1px solid rgba(94,234,212,.35);background:rgba(94,234,212,.08);
				  color:var(--tc-cyan);border-radius:8px;padding:7px 10px;font-size:11.5px;margin-bottom:6px}

				/* 技能卡片：两列网格 + 成功率环，一眼看清复用/成功率/步骤 */
				.tc-skill-kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:12px}
				.tc-skill-kpi{background:var(--tc-surface-2);border:1px solid var(--tc-line-soft);
				  border-radius:8px;padding:9px 10px;display:flex;flex-direction:column;gap:2px}
				.tc-skill-kpi b{font-size:19px;line-height:1.2;font-weight:700;color:var(--tc-cyan);font-variant-numeric:tabular-nums}
				.tc-skill-kpi span{font-size:10.5px;color:var(--tc-dim)}
				.tc-skill-list{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
				@media (max-width:720px){.tc-skill-list{grid-template-columns:1fr}}
				.tc-skill-card{border:1px solid var(--tc-line-soft);border-radius:9px;padding:12px 13px;
				  background:var(--tc-surface-2);margin:0}
				.tc-skill-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px}
				.tc-skill-name{font-size:13px;font-weight:700;color:var(--tc-ink);flex:1;min-width:0}
				.tc-skill-ring{width:36px;height:36px;border-radius:50%;flex:none;display:flex;align-items:center;
				  justify-content:center;background:conic-gradient(var(--tc-ring,var(--tc-cyan)) var(--tc-pct,0%),var(--tc-line) 0)}
				.tc-skill-ring i{width:28px;height:28px;border-radius:50%;background:var(--tc-surface-2);
				  display:flex;align-items:center;justify-content:center;font-size:9.5px;font-style:normal;
				  font-weight:700;color:var(--tc-ink);font-variant-numeric:tabular-nums}
				.tc-skill-rate{display:flex;align-items:center;gap:7px;margin:6px 0}
				.tc-skill-bar{flex:1;height:5px;border-radius:3px;background:var(--tc-line);overflow:hidden}
				.tc-skill-bar i{display:block;height:100%;border-radius:3px;background:var(--tc-cyan)}
				.tc-skill-bar i.low{background:var(--tc-amber)}
				.tc-skill-rate-num{font-size:10.5px;color:var(--tc-dim);flex:none;font-variant-numeric:tabular-nums}
				.tc-skill-steps{display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin:5px 0}
				.tc-skill-step{font-size:10.5px;padding:2px 7px;border-radius:5px;background:var(--tc-surface);
				  border:1px solid var(--tc-line);color:var(--tc-ink)}
				.tc-skill-arrow{font-size:10px;color:var(--tc-dim)}
				.tc-skill-meta{font-size:10.5px;color:var(--tc-dim);font-variant-numeric:tabular-nums}
`;
		function ensureStyles() {
			let el = document.getElementById(STYLE_ID);
			if (el && el.textContent === STYLE_CSS) return; // 内容一致：零写入
			if (!el) {
				el = document.createElement('style');
				el.id = STYLE_ID;
				document.head.appendChild(el);
			}
			el.textContent = STYLE_CSS; // 旧版内容 → 原地升级（老用户不用硬刷新）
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

		// 足迹相对时间（v0.28）：footprint 只有 at(ms)，没有轮号——不冒充「第 N 轮」，
		// 如实写「刚刚 / N 分钟前」。时间倒流（时钟回拨）显 0 分钟。
		function traceAgo(at) {
			if (!Number.isFinite(at)) return '时间未知';
			const s = Math.max(0, Math.floor((Date.now() - at) / 1000));
			if (s < 60) return `${s} 秒前`;
			const m = Math.floor(s / 60);
			if (m < 60) return `${m} 分钟前`;
			const h = Math.floor(m / 60);
			return h < 24 ? `${h} 小时前` : `${Math.floor(h / 24)} 天前`;
		}

		// 足迹来源 chip：真实 sources 是「账本key#anchor」，设计稿是语义标签——映射成中文，anchor 不上界面。
		const SRC_LABELS = { facts: '事实', cognition: '认知', skills: '技能', candidates: '候选待确认', pledges: '承诺', aliases: '别名', feedback: '反馈', derivations: '衍生', abstractions: '抽象', revocations: '废止' };
		function srcLabel(s) { return SRC_LABELS[String(s ?? '').split('#')[0]] ?? String(s ?? ''); }
		// chip 配色按来源语义：事实/认知=青，技能/衍生/抽象=粉，候选/承诺=琥珀，其余=灰
		function srcChipCls(s) {
			const k = String(s ?? '').split('#')[0];
			if (k === 'facts' || k === 'cognition') return 'c';
			if (k === 'skills' || k === 'derivations' || k === 'abstractions') return 'p';
			if (k === 'candidates' || k === 'pledges') return 'a';
			return 'd';
		}

		function StatusView({ overview, trace, candidates, pledges, evalRes }) {
			if (overview == null) return h('div', { className: 'tc-hint' }, '读取系统状态…');
			const L = overview.ledgers ?? {};
			// 设计稿 4 张大数字卡：口径全部来自 overview 真值，不伪造轮次/命中率。
			// 候选「最久 N 轮」与承诺「本轮到期」来自 /candidates、/pledges 真值（缺席时如实降级）。
			const ledgerTotal = ['facts', 'cognition', 'pledges', 'skills'].reduce((n, k) => n + (L[k]?.rows ?? 0), 0);
			const candRows = Array.isArray(candidates?.pending) ? candidates.pending : [];
			const oldest = candRows.reduce((min, c) => (Number.isInteger(c?.createdTurn) && c.createdTurn < min ? c.createdTurn : min), Infinity);
			const candAge = Number.isFinite(oldest) && Number.isInteger(overview.currentTurn) ? overview.currentTurn - oldest : null;
			const openRows = Array.isArray(pledges?.open) ? pledges.open : [];
			const dueNow = openRows.filter((p) => Number.isInteger(p?.dueTurn) && p.dueTurn === (overview.currentTurn ?? null)).length;
			const overdueRows = openRows.filter((p) => Number.isInteger(p?.dueTurn) && Number.isInteger(overview.currentTurn) && overview.currentTurn > p.dueTurn);
			const cards = [
				{ key: 'total', title: '记忆总量', n: String(ledgerTotal), color: 'var(--tc-cyan)',
				  s: () => [h('b', { key: 'a' }, `事实 ${L.facts?.rows ?? 0}`), ' · ', h('b', { key: 'b' }, `认知 ${L.cognition?.rows ?? 0}`), ' · ', h('b', { key: 'c' }, `承诺 ${L.pledges?.rows ?? 0}`)] },
				{ key: 'cand', title: '待裁决候选', n: String(L.candidates?.pending ?? 0), color: 'var(--tc-violet)',
				  s: L.candidates?.pending > 0 ? (candAge !== null ? () => [h('b', { key: 'n' }, `最久 ${candAge} 轮`), '未处理'] : '不确认不入账') : '候选池已清空' },
				{ key: 'pledge', title: '未决承诺', n: String(L.pledges?.open ?? 0), color: 'var(--tc-amber)',
				  s: () => {
					  if (!Number.isInteger(L.pledges?.open) || L.pledges.open === 0) return '无未决承诺';
					  const o = L.pledges?.overdue ?? 0;
					  return [h('b', { key: 'o', className: o > 0 ? 'red' : undefined }, `超期 ${o}`), dueNow > 0 ? ` · 本轮到期 ${dueNow}` : null];
				  } },
				{ key: 'recall', title: '召回命中率', color: 'var(--tc-pink)',
				  n: evalRes?.available && evalRes.passRate != null ? `${Math.round(evalRes.passRate * 100)}%` : '—',
				  s: evalRes == null ? '跑分中…' : (evalRes.available
					  ? () => [h('b', { key: 'q' }, `词法基线 ${evalRes.passed}/${evalRes.total}`), ' · 随包题集']
					  : evalRes.reason ?? '题集不可用') },
			];
			// 注入足迹（v0.28 阶段一）：内存态近 40 轮；v0.27.0 起另有落盘轮迹（activity.json），
			// 跨重启持久。端点缺席/无足迹时如实占位。
			const entries = Array.isArray(trace?.entries) ? trace.entries : [];
			const activityCount = Number.isInteger(trace?.activity?.count) ? trace.activity.count : null;
			const latest = entries[0] ?? null;
			const sources = Array.isArray(latest?.sources) ? latest.sources : [];
			const pending = L.candidates?.pending ?? 0;
			const overdue = L.pledges?.overdue ?? 0;
			const totalN = ['facts', 'cognition', 'pledges'].reduce((n, k) => n + (L[k]?.rows ?? 0), 0);
			const capTgt = 10000; // 设计稿固定「建议线」；真实最大账本行数在存储页呈现
			const pct = Math.min(100, Math.round((totalN / capTgt) * 100));

			return [
				h('div', { className: 'tc-ctx', key: 'ctx' }, [
					h('h1', null, '总览'),
					h('span', { className: 'desc' }, '太初当前状态 · 记忆脉搏与待办'),
				]),
				// ① 记忆脉搏：回答「太初最近记住了什么」
				trace?.available ? h('div', { className: 'tc-pulse', key: 'pulse' }, [
					h('span', { className: 'tc-pulse-ic', key: 'ic' }, '◎'),
					h('div', { className: 'tc-pulse-b', key: 'b' }, [
						h('div', { className: 'tc-pulse-t', key: 't' }, latest ? '记忆脉搏 · 最近一轮' : '记忆脉搏 · 尚无足迹'),
						latest
							? h('div', { className: 'tc-pulse-m', key: 'm' }, [
								latest.n > 0
									? [h('b', { key: 'n' }, `向模型注入 ${latest.n} 条记忆`), '：', ...sources.slice(0, 3).map((s, i) => h('span', { className: `tc-chip ${srcChipCls(s)}`, key: `s${i}` }, srcLabel(s)))]
									: h('span', { key: 'miss' }, '本轮检索未命中，未注入记忆'),
							])
							: h('div', { className: 'tc-pulse-m', key: 'm' }, '发一条消息后，这里会显示太初向模型注入了哪些记忆'),
					]),
					latest ? h('span', { className: 'tc-pulse-meta', key: 'meta' }, `${traceAgo(latest.at)} · 内存足迹${activityCount != null ? ` · 已落账 ${activityCount} 行` : ''}`) : null,
				]) : null,
				h('div', { className: 'tc-kpis', key: 'cards' }, cards.map((c) => h('div', {
					key: c.key, className: 'tc-kpi', style: { '--kc': c.color },
				}, [
					h('div', { className: 'lab', key: 'l' }, c.title),
					h('div', { className: 'num', key: 'n' }, c.n),
					h('div', { className: 'sub', key: 's' }, typeof c.s === 'function' ? c.s() : c.s),
				]))),
				// ② 待办聚合 + ③ 容量：把散在候选/承诺域的「该处理什么」提到一屏
				h('div', { className: 'tc-duo', key: 'duo' }, [
					h('div', { key: 'todo' }, [
						h('div', { className: 'tc-sec-head', key: 'th' }, [
							h('h3', { className: 'tc-sec-title' }, '需要你处理'),
							h('span', { className: 'tc-tag' }, '聚合待办'),
						]),
						h('div', { className: 'tc-card', key: 'tc' }, [
						h('div', { className: 'tc-todo', key: 'c' }, [
							h('span', { className: 'tc-todo-ic v', key: 'i' }, '◇'),
							h('div', { className: 'tc-todo-tx', key: 'x' }, [
								h('b', { key: 'b' }, '候选待裁决'),
								h('div', { key: 's' }, pending > 0 ? '抽取结果待确认 · 不确认不入账' : '候选池已清空'),
							]),
							pending > 0 ? h('span', { className: 'tc-todo-n', style: { color: 'var(--tc-violet)' }, key: 'n' }, pending) : null,
							h('button', { className: 'tc-todo-btn', 'data-action': 'tab', 'data-tab': 'candidates', key: 'btn' }, '去裁决'),
						]),
						h('div', { className: 'tc-todo', key: 'p' }, [
							h('span', { className: `tc-todo-ic${overdue > 0 ? ' r' : ''}`, key: 'i' }, overdue > 0 ? '!' : '·'),
							h('div', { className: 'tc-todo-tx', key: 'x' }, [
								h('b', { key: 'b' }, '承诺超期'),
								h('div', { key: 's' }, overdue > 0 ? `${overdue} 条承诺已超期，需要结算` : '没有超期承诺'),
							]),
							overdue > 0 ? h('span', { className: 'tc-todo-n', style: { color: 'var(--tc-red)' }, key: 'n' }, overdue) : null,
							h('button', { className: 'tc-todo-btn', 'data-action': 'tab', 'data-tab': 'pledges', key: 'btn' }, '查看'),
						]),
						h('div', { className: 'tc-todo', key: 'h' }, [
							h('span', { className: 'tc-todo-ic c', key: 'i' }, '✓'),
							h('div', { className: 'tc-todo-tx', key: 'x' }, [
								h('b', { key: 'b' }, '记忆健康'),
								h('div', { key: 's' }, `索引 ${overview.index?.chunks ?? 0} 块 · ${overview.index?.available ? `${overview.index.mode === 'hybrid' ? '混合' : '词法'}检索正常` : '不可用'}${overview.invalidRows?.total ? ` · ${overview.invalidRows.total} 畸形行` : ''}`),
							]),
							h('button', { className: 'tc-todo-btn', 'data-action': 'tab', 'data-tab': 'memory', key: 'btn' }, '体检'),
						]),
						]),
					]),
					h('div', { key: 'cap' }, [
						h('div', { className: 'tc-sec-head', key: 'th' }, [
							h('h3', { className: 'tc-sec-title' }, '记忆容量'),
							h('span', { className: 'tc-tag' }, '派生物不入账'),
						]),
						h('div', { className: 'tc-card tc-cap2', key: 'cc' }, [
						h('div', { className: 'tc-cap2-top', key: 't' }, [
							h('span', null, '三账行数 / 建议线'),
							h('span', { className: 'm' }, `${totalN} / ${capTgt.toLocaleString()}`),
						]),
						h('div', { className: 'tc-cap2-bar', key: 'bar' }, h('i', { style: { width: `${Math.max(pct, totalN > 0 ? 2 : 0)}%` } })),
						h('div', { className: 'tc-cap2-foot', key: 'f' }, [
							h('span', null, `事实 ${L.facts?.rows ?? 0} · 认知 ${L.cognition?.rows ?? 0} · 承诺 ${L.pledges?.rows ?? 0} · 技能 ${L.skills?.rows ?? 0}`),
							h('span', null, `约 ${(capTgt > 0 ? totalN / capTgt * 100 : 0).toFixed(1)}%`),
						]),
						h('div', { className: 'tc-cap2-top', key: 't2', style: { marginTop: '14px' } }, [
							h('span', null, '索引状态'),
							h('span', { className: 'm' }, overview.index?.available ? `${overview.index.mode === 'hybrid' ? '混合' : '词法'} · ${overview.index.mode ?? 'lexical'}` : '索引不可用'),
						]),
						h('div', { className: 'tc-cap2-bar a', key: 'bar2' }, h('i', { style: { width: `${overview.index?.available ? Math.max(2, Math.min(100, overview.index.chunks ?? 0)) : 0}%` } })),
						h('div', { className: 'tc-cap2-foot', key: 'f2' }, [
							h('span', null, `${overview.index?.chunks ?? 0} 块 · ${overview.index?.vectors ?? 0} 向量`),
							h('span', null, overview.index?.available ? (overview.index.mode === 'lexical' ? 'embedding 关闭' : `embedding ${overview.index.mode}`) : '不可用'),
						]),
						]),
					]),
				]),
				// ④ 注入轨迹：新→旧，无命中也如实呈现（footprint 零命中也记）
				// 设计稿顺序：脉搏 → KPI → 待办/容量 → 轨迹；账本域/存储域下沉到系统页，不在总览铺开。
				trace?.available ? h('div', { key: 'trail' }, [
					h('div', { className: 'tc-sect', key: 'th' }, ['最近注入轨迹', h('span', { className: 'tc-tag', key: 'd' }, '每轮向模型注入了什么'), h('span', { className: 'tc-sect-more', key: 'more' }, activityCount != null ? `已落账 ${activityCount} 行 →` : '全部足迹 →')]),
					h('div', { className: 'tc-card tc-tl', key: 'card' },
						entries.length === 0
							? h('div', { className: 'tc-hint', key: 'empty' }, '尚无足迹——发一条消息后这里会逐轮显示注入了哪些记忆。')
							: entries.slice(0, 5).map((e, i) => {
								const ss = Array.isArray(e.sources) ? e.sources : [];
								return h('div', { className: 'tc-tl-row', key: `e${i}` }, [
									h('span', { className: 'tc-tl-turn', key: 'turn' }, i === 0 ? '最近' : `前 ${i} 次`),
									h('span', { className: `tc-tl-dot${e.n > 0 ? '' : ' miss'}`, key: 'd' }, null),
									h('div', { className: 'tc-tl-b', key: 'b' }, [
										h('b', null, e.n > 0 ? `注入 ${e.n} 条` : '无命中 · 未注入'),
										h('div', { key: 'src' }, ss.slice(0, 4).map((s, j) => h('span', { className: `tc-chip ${srcChipCls(s)}`, key: `s${j}` }, srcLabel(s)))),
									]),
								]);
							})),
				]) : null,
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
		// 写入时间：账本 ts 是 ISO（UTC），转本地「YYYY-MM-DD HH:mm」。无 ts 的账（pledges）如实不显示。
		function fmtWhen(iso) {
			const d = iso ? new Date(iso) : null;
			if (!d || Number.isNaN(d.getTime())) return null;
			const p = (n) => String(n).padStart(2, '0');
			return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
		}
		function whenShort(iso) { const w = fmtWhen(iso); return w ? w.slice(5, 10) : null; }
		// 来源生肉「会话:2026-12-17」→「2026-12-17 的会话」；其余格式原样透传。
		function srcHuman(s) {
			const m = /^会话[:：](.+)$/.exec(String(s ?? ''));
			return m ? `${m[1]} 的会话` : s;
		}
		// 来源会话标注（web.js /ledger 的 _session）→ 展示文案：有标题给标题，
		// 只有 id 给短 id；无法归因给 null（字段渲染会跳过 null，不造假行）。
		function sessLabel(s) {
			if (s === null || typeof s !== 'object') return null;
			if (typeof s.title === 'string' && s.title !== '') {
				const shortId = typeof s.id === 'string' ? s.id.replace(/^session-/, '').slice(0, 8) : '';
				return shortId !== '' ? `「${s.title}」(${shortId})` : `「${s.title}」`;
			}
			if (typeof s.id === 'string' && s.id !== '') return s.id.replace(/^session-/, '').slice(0, 8);
			return null;
		}
		function browserRows(ledger) {
			// P0 修复（v0.26.0）：_revoked 行是「已撤销」的审计痕迹，不该在现行浏览器视图复活。
			// /ledger 审计视图保留并标注 _revoked；浏览器看的是现行记忆，撤销行一律过滤。
			const live = (arr) => (arr ?? []).filter((r) => r && r._revoked !== true);
			const rows = [];
			live(ledger?.facts).forEach((f) => rows.push({
				key: `f:${f.rowId ?? rows.length}`, kind: 'facts', label: '事实', color: '#22d3ee',
				title: `${f.entity ?? '?'} · ${f.key ?? '?'}`, turn: f.turn, when: whenShort(f.ts),
				session: sessLabel(f._session),
				summary: String(f.value ?? ''),
				fields: [
					['实体', f.entity], ['键', f.key], ['值', f.value], ['轮号', f.turn],
					['写入时间', fmtWhen(f.ts)], ['重要度', f.importance], ['时钟', f.clock],
					['来源', srcHuman(f.evidence?.source)],
					['来源会话', sessLabel(f._session) ?? null],
					['写入通道', f.origin === 'auto' ? 'auto（未经确认，forget 可撤）' : (f.origin ?? 'user')],
					['rowId', f.rowId],
				],
				quote: f.evidence?.quote, note: f.note,
			}));
			live(ledger?.cognition).forEach((r) => rows.push({
				key: `c:${r.rowId ?? rows.length}`, kind: 'cognition', label: '认知', color: '#f472b6',
				title: String(r.subject ?? '?'), turn: r.turn, when: whenShort(r.ts),
				session: sessLabel(r._session),
				summary: String(r.info ?? ''),
				fields: [
					['主体', r.subject], ['动作', r.verb], ['内容', r.info], ['轮号', r.turn],
					['写入时间', fmtWhen(r.ts)], ['来源', srcHuman(r.source)],
					['来源会话', sessLabel(r._session) ?? null],
					['rowId', r.rowId],
				],
			}));
			live(ledger?.pledges).forEach((p) => rows.push({
				key: `p:${p.rowId ?? rows.length}`, kind: 'pledges', label: '承诺', color: '#fbbf24',
				title: String(p.subject ?? p.id ?? '?'), turn: p.createdTurn,
				session: sessLabel(p._session),
				summary: String(p.action ?? ''),
				fields: [
					['编号', p.id], ['主题', p.subject], ['动作', p.action], ['建轮', p.createdTurn],
					['到期', p.dueTurn], ['状态', p.status], ['结算轮', p.settledTurn],
					['来源会话', sessLabel(p._session) ?? null],
					['rowId', p.rowId],
				],
			}));
			return rows.sort((a, b) => (b.turn ?? -1) - (a.turn ?? -1));
		}
		// 配置页：行为旋钮可改（写 <root>/settings.json 覆盖层，非账本），存储/备份只读。
		// 输入一律非受控 + data-cfg-key，由 TaichuPanel 容器 click 代理里读值 → POST /panel-settings。
		// 进程不热更新：保存成功必须提示「重启 dsh 生效」。
		function ConfigView({ data }) {
			if (data == null) return h('div', { className: 'tc-hint' }, '读取配置…');
			const switches = [
				['autoOpenPanel', '面板自动打开', '启动 dsh 时自动展开太初面板'],
				['autoRecall', '自动召回', '每轮对话前把命中的账本片段注入模型'],
				['autoPropose', '自动抽取候选', '从对话里抽出候选事实，进候选池待确认'],
				['autoAccept', '自动入账', '候选不经确认直接落账（origin=auto）'],
				['autoProposeSemantic', '语义抽取', '用模型补抽候选（需配好 chat 客户端）'],
			];
			const numbers = [
				['autoRecallHits', '召回条数', 1, 100],
				['autoRecallChars', '召回字数预算', 1, 20000],
				['autoRecallMinRatio', '召回最小命中比', 0, 1],
				['autoProposeMaxPerMessage', '每条消息最多抽取', 1, 20],
				['autoAcceptMaxPerMessage', '每条消息最多入账', 1, 20],
				['retentionTurns', '冷热分层轮数', 0, 100000],
				['minHitRatio', '检索最小命中比', 0, 1],
			];
			// 面板边距/限宽（UI 旋钮，即时生效）：四边像素 + 最大宽度（0=不限）
			const uiNumbers = [
				['panelMarginLeft', '距左边框', 0, 200],
				['panelMarginRight', '距右边框', 0, 200],
				['panelMarginTop', '距上边框', 0, 200],
				['panelMarginBottom', '距下边框', 0, 200],
				['panelMaxWidth', '面板最大宽度（0=不限）', 0, 4096],
			];
			const st = data.storage ?? {};
			const idx = data.index ?? {};
			const bk = data.backup ?? {};
			return [
				h('div', { className: 'tc-sec-head', key: 'sh' }, [
					h('h3', { className: 'tc-sec-title' }, '配置与存储'),
					h('span', { className: 'tc-hint' }, `写入 ${shortPath(data.settingsPath ?? '')} · 重启 dsh 生效`),
				]),
				h('div', { className: 'tc-card', key: 'knobs' }, [
					h('h3', null, '行为开关'),
				h('div', { className: 'tc-cfg-grid' }, switches.map(([k, label, hint]) =>
					h('label', { className: 'tc-cfg-row', key: k }, [
						h('span', null, [
							h('span', { className: 'tc-cfg-label' }, label),
							h('span', { className: 'tc-cfg-sub' }, hint),
						]),
						h('span', { className: 'tc-cfg-ctrl' },
							h('input', { className: 'tc-cfg-toggle', type: 'checkbox', 'data-cfg-key': k, defaultChecked: Boolean(data[k]) })),
					]))),
				// 数值行与开关行同构：label + 小字范围在左，控件统一进 86px 右对齐容器——
				// 范围提示长短不一会撑歪行尾，所以挪到标签下方，右侧只留输入框。
				h('div', { className: 'tc-cfg-grid', key: 'nums' }, numbers.map(([k, label, min, max]) =>
					h('label', { className: 'tc-cfg-row', key: k }, [
						h('span', null, [
							h('span', { className: 'tc-cfg-label' }, label),
							h('span', { className: 'tc-cfg-sub' }, `范围 ${min}–${max}`),
						]),
						h('span', { className: 'tc-cfg-ctrl' },
							h('input', {
								className: 'tc-cfg-num', type: 'number', 'data-cfg-key': k,
								defaultValue: data[k] ?? min, min: String(min), max: String(max), step: k.includes('Ratio') ? '0.01' : '1',
							})),
					]))),
				// 面板布局旋钮（UI 即时生效）：四边留白像素 + 限宽，保存后广播 settings-saved 实时应用
				h('div', { className: 'tc-sec-head', key: 'ui-head' }, [
					h('h3', null, '面板布局'),
					h('span', { className: 'tc-hint' }, '四边留白像素与最大宽度 · 保存后即时生效，不用重启'),
				]),
				h('div', { className: 'tc-cfg-grid', key: 'ui-nums' }, uiNumbers.map(([k, label, min, max]) =>
					h('label', { className: 'tc-cfg-row', key: k }, [
						h('span', null, [
							h('span', { className: 'tc-cfg-label' }, label),
							h('span', { className: 'tc-cfg-sub' }, `范围 ${min}–${max}`),
						]),
						h('span', { className: 'tc-cfg-ctrl' },
							h('input', {
								className: 'tc-cfg-num', type: 'number', 'data-cfg-key': k,
								defaultValue: data[k] ?? min, min: String(min), max: String(max), step: '1',
							})),
					]))),
					// 枚举旋钮用 select（P2#9）：autoProposeScope 后端 SETTINGS_FIELDS 已允许写，
					// 前端不暴露 = 用户在面板改不了。cfg-save 按 tagName 识别走字符串收口。
					h('div', { className: 'tc-cfg-grid', key: 'enums' }, [
						h('label', { className: 'tc-cfg-row', key: 'autoProposeScope' }, [
							h('span', null, [
								h('span', { className: 'tc-cfg-label' }, '抽取范围'),
								h('span', { className: 'tc-cfg-sub' }, 'cue=只抽明说的；broad=连带推断（宽口径）'),
							]),
							h('span', { className: 'tc-cfg-ctrl' },
								h('select', {
									className: 'tc-cfg-sel', 'data-cfg-key': 'autoProposeScope',
									defaultValue: data.autoProposeScope === 'cue' ? 'cue' : 'broad',
								}, [
									h('option', { value: 'cue' }, 'cue'),
									h('option', { value: 'broad' }, 'broad'),
								])),
						]),
					]),
					h('div', { className: 'tc-cfg-actions', key: 'acts' }, [
						h('button', { className: 'tc-btn-primary', 'data-action': 'cfg-save' }, '保存设置'),
						h('span', { className: 'tc-hint' }, '只写 settings.json，不碰账本；root/模型/密钥请改 dsh 插件配置。'),
					]),
					// P2#10 联动如实提示：resolveConfig 有 `if (c.autoAccept) c.autoPropose = true`——
					// 用户单独关 autoPropose 保存，重启会被拉回 true，不提示 = UI 与生效值不一致。
					data.autoAccept ? h('div', { className: 'tc-err', key: 'warn' }, '自动入账已开：抽取的候选不经确认直接落账；且它会强制把「自动抽取候选」联动打开（autoAccept 开 = autoPropose 必开）。要回到「先确认再落账」，关掉它并保存。') : null,
				]),
				h('div', { className: 'tc-card', key: 'readonly' }, [
					h('h3', null, '只读状态（不可在面板修改）'),
					h('div', { className: 'tc-row' }, h('span', { className: 'tc-label' }, '混合检索'), h('span', null, data.embeddingEnabled ? `开（${data.embeddingModel ?? '模型未声明'}）` : '关（词法）')),
				]),
				h('div', { className: 'tc-card', key: 'store' }, [
					h('h3', null, '存储状态'),
					h('div', { className: 'tc-row' }, h('span', { className: 'tc-label' }, '账本目录'), h('span', null, shortPath(data.root))),
					h('div', { className: 'tc-row' }, h('span', { className: 'tc-label' }, '引擎'), h('span', null, `${st.engine ?? '?'}（SQLite 可用：${st.sqliteAvailable ? '是' : '否'}）`)),
					h('div', { className: 'tc-row' }, h('span', { className: 'tc-label' }, '最大账本'), h('span', null, `${st.maxLedgerRows ?? 0} 行`)),
					h('div', { className: 'tc-row' }, h('span', { className: 'tc-label' }, '索引'), h('span', null, idx.available ? `${idx.chunks ?? 0} 块 / ${idx.vectors ?? 0} 向量 · ${idx.mode ?? 'lexical'}` : `不可用${idx.reason ? `：${idx.reason}` : ''}`)),
					st.suggested ? h('div', { className: 'tc-err' }, st.reason) : null,
					h('div', { className: 'tc-card', key: 'rows' }, Object.entries(data.ledgerRows ?? {}).map(([k, v]) =>
						h('span', { className: 'tc-badge', key: k }, `${k} ${v}`))),
				]),
				h('div', { className: 'tc-card', key: 'backup' }, [
					h('h3', null, '备份与迁移'),
					h('div', { className: 'tc-row' }, h('span', { className: 'tc-label' }, '胶囊格式'), h('span', null, `${bk.format ?? '—'} v${bk.version ?? '—'}`)),
					h('div', { className: 'tc-row' }, h('span', { className: 'tc-label' }, '快照指纹'), h('span', { className: 'tc-src' }, bk.snapshotDigest ? String(bk.snapshotDigest).slice(0, 16) + '…' : '—')),
					h('div', { className: 'tc-quote' }, bk.commands?.pack ?? ''),
					h('div', { className: 'tc-quote' }, bk.commands?.unpack ?? ''),
					h('div', { className: 'tc-hint' }, bk.note ?? ''),
					h('div', { className: 'tc-hint' }, '指纹是核对凭证：备份前拍一张、恢复后比一张，不符说明拷残或被改过。'),
				]),
			];
		}

		function SkillsView({ data }) {
			if (data == null) return h('div', { className: 'tc-hint' }, '读取技能账本…');
			const latest = data.latest ?? [];
			const crystal = data.crystallizable ?? [];
			// KPI 用全部执行行统计（uses/successCount 是账本聚合值，不是 latest 行数）。
			const totalUses = latest.reduce((a, s) => a + (s.uses ?? 0), 0);
			const totalSuccess = latest.reduce((a, s) => a + (s.successCount ?? 0), 0);
			const overallRate = totalUses > 0 ? Math.round((totalSuccess / totalUses) * 100) : 0;
			const kpis = [
				['技能种类', latest.length, ''],
				['累计复用', totalUses, '次'],
				['平均成功率', overallRate, '%'],
				['可固化', crystal.length, '项'],
			];
			return [
				h('div', { className: 'tc-sec-head', key: 'sh' }, [
					h('h3', { className: 'tc-sec-title' }, '技能账本'),
					h('span', { className: 'tc-hint' }, `共 ${data.total ?? 0} 行执行记录 · 面板只读，写入走 taichu_remember action=skill。`),
				]),
				h('div', { className: 'tc-skill-kpis', key: 'kpis' }, kpis.map(([label, value, unit], i) =>
					h('div', { className: 'tc-skill-kpi', key: label }, [
						h('b', null, `${value}${unit}`), h('span', null, label),
					]))),
				h('div', { key: 'list' },
					latest.length === 0
						? h('div', { className: 'tc-empty' }, '还没记过技能。做成一件事后用 skill 记下步骤，下次同类任务能直接调出来。')
						: h('div', { className: 'tc-skill-list' }, latest.map((s, i) => {
							const uses = s.uses ?? 0;
							const rate = uses > 0 ? Math.round(((s.successCount ?? 0) / uses) * 100) : 0;
							const steps = Array.isArray(s.steps) ? s.steps : [];
							return h('div', { className: 'tc-skill-card', key: s.id ?? i }, [
							h('div', { className: 'tc-skill-head', key: 'h' }, [
								h('span', { className: 'tc-skill-name' }, s.name),
								h('span', { className: 'tc-badge' }, `v${s.version ?? 1}`),
								s.durable ? h('span', { className: 'tc-badge' }, '已固化') : null,
								h('span', {
									className: 'tc-skill-ring', key: 'ring',
									style: { '--tc-pct': `${rate}%`, '--tc-ring': rate < 50 ? 'var(--tc-amber)' : 'var(--tc-cyan)' },
								}, h('i', null, `${rate}%`)),
							]),
								h('div', { className: 'tc-hint', key: 'goal' }, s.goal ?? ''),
								h('div', { className: 'tc-skill-rate', key: 'rate' }, [
									h('span', { className: 'tc-skill-rate-num' }, '成功率'),
									h('div', { className: 'tc-skill-bar' },
										h('i', { className: rate < 50 ? 'low' : '', style: { width: `${rate}%` } })),
									h('span', { className: 'tc-skill-rate-num' }, `${rate}% · ${s.successCount ?? 0}/${uses}`),
								]),
								steps.length ? h('div', { className: 'tc-skill-steps', key: 'steps' }, steps.flatMap((st, j) => [
									j > 0 ? h('span', { className: 'tc-skill-arrow', key: `a${j}` }, '→') : null,
									h('span', { className: 'tc-skill-step', key: `s${j}` }, st),
								])) : null,
							h('div', { className: 'tc-skill-meta', key: 'meta' }, `复用 ${uses} 次 · 最近第 ${s.lastTurn ?? '—'} 轮 · ${s.id ?? '—'}`),
						]);
					}))),
				crystal.length ? h('div', { className: 'tc-card', key: 'crystal' }, [
					h('h3', null, '可固化建议（L1 → L2）'),
					h('div', { className: 'tc-hint' }, '纯计数判定：用得够多且多半成功。只出建议，不自动跳层——固化是人确认后的动作。'),
					...crystal.map((c, i) => h('div', { className: 'tc-finding', key: c.name ?? i }, [
						h('span', { className: 'tc-finding-type' }, c.name),
						h('div', { className: 'tc-finding-detail' }, c.advice),
					])),
				]) : null,
			];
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
								? `本轮向模型注入 ${trLatest.n} 条记忆：${trLatest.sources.slice(0, 3).map(srcLabel).join('、')}${trLatest.sources.length > 3 ? ` 等 ${trLatest.sources.length} 条` : ''}`
								: '本轮检索无命中，未注入记忆')
						: h('span', { className: 'tc-trace-body' }, '浏览器已就绪，发一条消息后这里会显示注入了哪些记忆'),
				h('span', { className: 'tc-trace-meta' },
						trEntries.length
							? `近 ${trEntries.length} 轮足迹${Number.isInteger(trace?.activity?.count) ? ` · 已落账 ${trace.activity.count} 行` : ' · 内存态'}`
							: '尚无足迹 · 发一条消息试试'),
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
										r.session ? h('span', { className: 'tc-brow-sess', title: r.session }, r.session) : null,
										r.turn != null ? h('span', { className: 'tc-brow-turn' }, `第${r.turn}轮${r.when ? ` · ${r.when}` : ''}`) : null,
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
		// 5 入口图标：内联 SVG（宿主不托管静态资源），当前色描边，不引外部依赖。
		const DOMAIN_ICONS = {
			grid: ['M3 3h7v7H3z', 'M14 3h7v7h-7z', 'M3 14h7v7H3z', 'M14 14h7v7h-7z'],
			nodes: ['M12 9a3 3 0 100 6 3 3 0 000-6z', 'M5 4a2 2 0 100 4 2 2 0 000-4z', 'M19 4a2 2 0 100 4 2 2 0 000-4z', 'M5 16a2 2 0 100 4 2 2 0 000-4z', 'M19 16a2 2 0 100 4 2 2 0 000-4z', 'M7 6l3 3M17 6l-3 3M7 18l3-3M17 18l-3-3'],
			shield: ['M12 2l9 3v7c0 5-3.5 8.5-9 10-5.5-1.5-9-5-9-10V5z', 'M8.5 12l2.5 2.5 4.5-4.5'],
			search: ['M11 4a7 7 0 100 14 7 7 0 000-14z', 'M20 20l-4.5-4.5'],
			gear: ['M12 8.5a3.5 3.5 0 100 7 3.5 3.5 0 000-7z', 'M19.4 15a1.7 1.7 0 00.3 1.9l.1.1-2 2-.1-.1a1.7 1.7 0 00-1.9-.3 1.7 1.7 0 00-1 1.6V21h-3v-.2a1.7 1.7 0 00-1-1.6 1.7 1.7 0 00-1.9.3l-.1.1-2-2 .1-.1a1.7 1.7 0 00.3-1.9 1.7 1.7 0 00-1.6-1H4v-3h.2a1.7 1.7 0 001.6-1 1.7 1.7 0 00-.3-1.9l-.1-.1 2-2 .1.1a1.7 1.7 0 001.9.3 1.7 1.7 0 001-1.6V4h3v.2a1.7 1.7 0 001 1.6 1.7 1.7 0 001.9-.3l.1-.1 2 2-.1.1a1.7 1.7 0 00-.3 1.9 1.7 1.7 0 001.6 1H21v3h-.2a1.7 1.7 0 00-1.4 1z'],
		};
		function DomainIcon({ name }) {
			return h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' },
				(DOMAIN_ICONS[name] ?? DOMAIN_ICONS.grid).map((d, i) => h('path', { key: i, d })));
		}

		// 5 入口（v0.28 UI 重设计）：总览/记忆/治理/召回/系统。
		// 红线：view key 全部保留——渲染/取数分支按 view key 判断，重组只动分组，不动分支。
		// 总览域 key 保持 'status'（无 sub，view=tab）；治理/系统用新 key（带 sub，view=sub，不受影响）。
		// 记忆 sub 收敛为 browse/star/canvas（列表/星图/画布），体检移到系统域。
		const DOMAINS = [
			{ key: 'status', label: '总览', icon: 'grid' },
			{ key: 'memory', label: '记忆', icon: 'nodes', sub: ['browse', 'star', 'canvas'], labels: { browse: '列表', star: '星图', canvas: '画布' } },
			{ key: 'govern', label: '治理', icon: 'shield', sub: ['candidates', 'pledges', 'revocations'], labels: { candidates: '候选', pledges: '承诺', revocations: '撤销' } },
			{ key: 'recall', label: '召回', icon: 'search', sub: ['recall', 'eval'], labels: { recall: '检索', eval: '评测' } },
			{ key: 'system', label: '系统', icon: 'gear', sub: ['storage', 'skills', 'doctor'], labels: { storage: '配置', skills: '技能', doctor: '体检' } },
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
			// 配置域追加在末尾（21/22，早期顺序是测试契约，只追加不插中间）：
			const [panelConfig, setPanelConfig] = useState(null); // 21 配置快照（旋钮可改，存储/备份只读）
			const [skillsData, setSkillsData] = useState(null);   // 22 技能账本视图（只读）
			const [cfgNotice, setCfgNotice] = useState(null);    // 23 配置保存提示（重启生效）
			const rootRef = useRef(null);
			// 有效视图 = 域 key（无 sub 的域）或域内子视图 key
			const view = (DOMAINS.find((d) => d.key === tab) ?? {}).sub ? (sub ?? DOMAINS.find((d) => d.key === tab).sub[0]) : tab;

			const run = async (fn) => {
				setBusy(true); setErr(null);
				try { await fn(); } catch (e) { setErr(String(e?.message ?? e)); } finally { setBusy(false); }
			};

			// 每次切域/子视图/刷新拉新数据（面板永远显示盘上真相）
			useEffect(() => {
				if (view === 'status') run(async () => {
					// 总览要显示记忆脉搏/轨迹：overview + 足迹并行拉。
					// 复用 state 17（浏览器视图已在用），不新增 useState——早期顺序是测试契约。
					// KPI②「最久 N 轮」与 KPI③「本轮到期」需要候选/承诺真值：复用 state #6/#4，
					// 旧宿主无此端点时 catch 降级——卡片退回纯 overview 口径，不阻塞首屏。
					const [o, tr, cd, pl] = await Promise.all([
						apiGet('overview'),
						apiGet('recall-trace').catch(() => null), // 旧宿主/独立模式无此端点：降级为不显示叙事层
						apiGet('candidates').catch(() => null),
						apiGet('pledges').catch(() => null),
					]);
					setOverview(o); setRecallTrace(tr);
					setCandidates(cd); setPledges(pl);
					// 第 4 卡「召回命中率」：随包题集纯内存词法跑分。fire-and-forget 不阻塞首屏，
					// 回来后 setEvalRes 补卡；失败静默——卡片停在「—」，不伪造数字。
					if (evalRes == null) apiGet('eval').then((v) => setEvalRes(v)).catch(() => {});
				});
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
				if (view === 'storage') run(async () => setPanelConfig(await apiGet('panel-config')));
				if (view === 'skills') run(async () => setSkillsData(await apiGet('skills')));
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
					if (action === 'cfg-save') {
						// 非受控输入：容器里按 data-cfg-key 读当前值，类型当场收口（后端还有一遍白名单校验）。
						const patch = {};
						const inputs = Array.from(el.querySelectorAll('[data-cfg-key]'));
						for (const inp of inputs) {
							const key = inp.getAttribute('data-cfg-key');
							if (inp.type === 'checkbox') { patch[key] = Boolean(inp.checked); continue; }
							if (inp.tagName === 'SELECT') { patch[key] = String(inp.value); continue; } // 枚举走字符串（后端 enum 校验）
							const raw = String(inp.value ?? '').trim();
							if (raw === '' || !Number.isFinite(Number(raw))) { setErr(`${key} 要是数字`); return; }
							patch[key] = Number(raw);
						}
						setCfgNotice(null);
						run(async () => {
							await apiPost('panel-settings', { patch });
							setPanelConfig(await apiGet('panel-config', {}, { fresh: true }));
							setCfgNotice('已写入 settings.json（不碰账本）——行为旋钮重启 dsh 生效；面板边距/限宽即时生效。');
							// 面板边距/限宽是 UI 旋钮：广播给 TaichuMainView 实时重拉，不用重启。
							if (typeof document !== 'undefined') document.dispatchEvent(new Event('taichu-settings-saved'));
							// ConfigView 是非受控输入（defaultChecked/defaultValue 只在挂载时生效）：
							// bump tick 让挂载 key 变化 → 强制重挂载，输入框回显服务端新值，
							// 而不是留着用户保存前的旧值误导「已保存」。
							setTick((v) => v + 1);
						});
					}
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
				// 顶栏单行（对标 dsh-mnemon）：品牌 + 路径 pill + 连接点 + 刷新 + 版本。连接点用 err 驱动（err=null→绿）。
				h('div', { className: 'tc-phead', key: 'phead' }, [
					h('span', { className: 'tc-phead-brand', key: 'brand' }, [
						h(TaichuGlyph, { size: 22, key: 'glyph' }),
						h('span', { key: 'name' }, '太初'),
						h('span', { className: 'tc-phead-sub', key: 'sub' }, 'MEMORY CONSOLE'),
					]),
					h('span', { className: 'tc-phead-path' }, overview ? shortPath(overview.root) : '…'),
					h('span', { className: 'tc-phead-conn' }, [
						h('span', { className: `tc-dot${err ? ' off' : ''}` }, null),
						err ? '异常' : '已连接',
					]),
					h('button', { className: 'tc-phead-btn', 'data-action': 'panel-refresh' }, '刷新'),
				]),
				h('div', { className: 'tc-shell', key: 'shell' }, [
					h('nav', { className: 'tc-rail', key: 'rail' }, [
						...DOMAINS.map((d) => h('button', {
							key: d.key, 'data-action': 'tab', 'data-tab': d.key, 'data-on': tab === d.key ? '1' : '0',
							title: d.label,
						}, [
							h(DomainIcon, { name: d.icon, key: 'ic' }),
							h('span', { className: 'tc-rail-tx', key: 'tx' }, d.label),
							// 治理待办数：来源 overview 真值，不是设计稿写死的 3
							d.key === 'govern' && (overview?.ledgers?.candidates?.pending ?? 0) > 0
								? h('span', { className: 'tc-rail-badge', key: 'badge' }, String(overview.ledgers.candidates.pending))
								: null,
						])),
						h('span', { className: 'tc-rail-foot', key: 'foot' }, `TAICHU v${PLUGIN_VERSION}`),
					]),
					h('div', { className: 'tc-main', key: 'main' }, [
						// 域内二级文字 tab（文字下划线，对标参考图；.tc-subtabs button 规则）：切域时事件代理已把 sub 重置到域首项
						DOMAINS.find((d) => d.key === tab)?.sub ? h('div', { className: 'tc-subtabs', key: 'subs' },
							DOMAINS.find((d) => d.key === tab).sub.map((k) => h('button', {
								key: k, 'data-action': 'sub-tab', 'data-sub': k, 'data-on': sub === k ? '1' : '0',
							}, DOMAINS.find((d) => d.key === tab).labels[k]))) : null,
						err ? h('div', { className: 'tc-err', key: 'err' }, err) : null,
						cfgNotice ? h('div', { className: 'tc-notice', key: 'cfg-notice' }, cfgNotice) : null,
						busy ? h('div', { className: 'tc-hint', key: 'busy' }, '读取账本…') : null,
						view === 'status' ? h(StatusView, { overview, trace: recallTrace, candidates, pledges, evalRes, key: 'v' }) : null,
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
						view === 'storage' ? h(ConfigView, { data: panelConfig, key: 'v-' + tick }) : null,
				view === 'skills' ? h(SkillsView, { data: skillsData, key: 'v' }) : null,
					]),
				]),
			]);
		}

		// ── 左栏图标 + 主区面板（仿 dsh-mnemon / misakanet 的主视图形态）────
		const PANEL_ID = 'taichu-memory';

		// 太初字形：按 docs/logo.png（804×804）像素坐标 1:1 还原的纯内联 SVG。
		// 太初图形标：豆包「原点网络」高清原稿（722×722）逐像素矢量还原。
		// 外轮廓 + 12 个内部孔洞用 evenodd 一条 path 描述；8 散点独立圆；中心核。
		// 配色对齐设计稿：亮青 #5eead4 主体（与 --tc-cyan 同源）+ 深色挖孔圆心 #0a0e16——挖孔效果靠亮身衬托，暗底上也成立。
		// 宿主不托管静态资源，故用内联 SVG 而非 data-URI PNG（原图 base64 200KB 会撑爆 client.js）。
		function TaichuGlyph({ size, className } = {}) {
			const side = size || 22;
			return h('svg', {
				width: side, height: side, viewBox: '0 0 722 722', fill: 'none',
				className: className ? `taichu-glyph ${className}` : 'taichu-glyph',
				'aria-hidden': 'true', focusable: 'false',
				style: { display: 'block', flex: 'none' },
			}, [
				h('path', { key: 'body', fillRule: 'evenodd', fill: '#5eead4', d:
					'M354.0 61.0L340.0 67.0L331.0 77.0L328.0 87.0L326.0 89.0L305.0 91.0L280.0 97.0L247.0 109.0L218.0 124.0L182.0 149.0L150.0 180.0L131.0 204.0L114.0 231.0L100.0 260.0L91.0 285.0L84.0 312.0L82.0 330.0L78.0 333.0L71.0 335.0L61.0 344.0L55.0 356.0L54.0 370.0L56.0 377.0L63.0 388.0L69.0 393.0L80.0 398.0L82.0 419.0L88.0 447.0L100.0 481.0L115.0 511.0L127.0 530.0L143.0 551.0L172.0 581.0L193.0 598.0L214.0 612.0L256.0 633.0L300.0 647.0L328.0 652.0L337.0 652.0L350.0 660.0L366.0 661.0L376.0 657.0L381.0 653.0L390.0 653.0L421.0 648.0L441.0 643.0L481.0 628.0L504.0 616.0L530.0 599.0L551.0 582.0L576.0 557.0L602.0 522.0L622.0 484.0L633.0 454.0L638.0 435.0L642.0 413.0L644.0 389.0L658.0 381.0L665.0 373.0L670.0 361.0L670.0 349.0L668.0 342.0L662.0 332.0L652.0 324.0L644.0 322.0L640.0 319.0L635.0 295.0L628.0 273.0L618.0 249.0L601.0 221.0L595.0 222.0L594.0 226.0L604.0 241.0L616.0 266.0L625.0 291.0L631.0 315.0L631.0 320.0L629.0 322.0L626.0 322.0L618.0 326.0L610.0 334.0L518.0 281.0L515.0 278.0L517.0 271.0L514.0 262.0L508.0 256.0L503.0 254.0L494.0 254.0L488.0 256.0L441.0 195.0L449.0 191.0L495.0 182.0L498.0 180.0L496.0 176.0L491.0 176.0L437.0 189.0L394.0 133.0L384.0 122.0L386.0 120.0L390.0 120.0L433.0 130.0L457.0 139.0L479.0 150.0L494.0 160.0L499.0 160.0L500.0 155.0L480.0 142.0L455.0 130.0L422.0 119.0L392.0 114.0L387.0 111.0L390.0 106.0L391.0 99.0L393.0 97.0L399.0 97.0L432.0 104.0L473.0 119.0L505.0 136.0L529.0 153.0L524.0 165.0L525.0 177.0L529.0 185.0L536.0 192.0L548.0 197.0L558.0 197.0L568.0 193.0L575.0 187.0L580.0 178.0L581.0 162.0L578.0 154.0L570.0 145.0L563.0 141.0L552.0 139.0L543.0 141.0L534.0 147.0L510.0 129.0L469.0 108.0L427.0 94.0L407.0 90.0L393.0 89.0L391.0 87.0L389.0 79.0L379.0 67.0L365.0 61.0ZM188.0 550.0L190.0 548.0L199.0 554.0L214.0 556.0L230.0 550.0L238.0 543.0L329.0 606.0L332.0 609.0L329.0 616.0L327.0 618.0L298.0 612.0L257.0 597.0L216.0 573.0ZM470.0 517.0L382.0 602.0L377.0 598.0L367.0 594.0L353.0 594.0L345.0 597.0L335.0 604.0L241.0 538.0L244.0 526.0L246.0 524.0L418.0 510.0L463.0 505.0ZM114.0 402.0L187.0 497.0L181.0 505.0L177.0 515.0L177.0 529.0L183.0 541.0L181.0 543.0L158.0 516.0L135.0 478.0L127.0 460.0L117.0 429.0L112.0 406.0ZM90.0 397.0L97.0 397.0L100.0 395.0L104.0 397.0L106.0 413.0L112.0 439.0L128.0 481.0L150.0 518.0L174.0 547.0L200.0 571.0L236.0 595.0L273.0 612.0L298.0 620.0L325.0 625.0L327.0 627.0L327.0 634.0L331.0 642.0L329.0 644.0L286.0 635.0L258.0 625.0L229.0 611.0L194.0 588.0L175.0 572.0L158.0 555.0L134.0 525.0L123.0 508.0L110.0 483.0L103.0 466.0L93.0 433.0L88.0 399.0ZM610.0 387.0L612.0 389.0L610.0 408.0L599.0 452.0L590.0 474.0L579.0 495.0L569.0 511.0L552.0 533.0L521.0 563.0L504.0 576.0L483.0 589.0L456.0 602.0L433.0 610.0L414.0 615.0L393.0 618.0L386.0 607.0L474.0 522.0L488.0 529.0L502.0 530.0L513.0 526.0L523.0 517.0L529.0 505.0L530.0 492.0L528.0 485.0L522.0 474.0ZM633.0 388.0L635.0 390.0L633.0 418.0L629.0 438.0L620.0 467.0L603.0 504.0L588.0 528.0L571.0 550.0L537.0 583.0L517.0 598.0L496.0 611.0L474.0 622.0L446.0 633.0L415.0 641.0L391.0 644.0L389.0 642.0L392.0 636.0L393.0 628.0L395.0 626.0L433.0 618.0L466.0 606.0L488.0 595.0L520.0 574.0L550.0 547.0L577.0 513.0L598.0 475.0L610.0 442.0L615.0 422.0L619.0 397.0L619.0 387.0L622.0 385.0L628.0 388.0ZM512.0 284.0L603.0 337.0L606.0 340.0L602.0 349.0L602.0 361.0L604.0 368.0L610.0 377.0L518.0 470.0L510.0 466.0L504.0 465.0L502.0 463.0L502.0 292.0ZM208.0 263.0L219.0 270.0L219.0 281.0L206.0 442.0L204.0 488.0L192.0 494.0L112.0 388.0L119.0 379.0L122.0 370.0L121.0 355.0L115.0 345.0ZM433.0 195.0L483.0 259.0L479.0 268.0L479.0 278.0L484.0 286.0L496.0 293.0L496.0 462.0L494.0 464.0L479.0 469.0L473.0 474.0L465.0 487.0L464.0 498.0L462.0 500.0L347.0 509.0L246.0 519.0L244.0 517.0L241.0 506.0L230.0 494.0L222.0 490.0L211.0 489.0L209.0 487.0L225.0 271.0L227.0 269.0L242.0 264.0L249.0 257.0L253.0 250.0L253.0 236.0L255.0 234.0ZM429.0 189.0L427.0 191.0L330.0 211.0L252.0 229.0L248.0 224.0L339.0 120.0L347.0 125.0L354.0 127.0L365.0 127.0L377.0 122.0ZM328.0 120.0L330.0 122.0L244.0 219.0L234.0 214.0L222.0 213.0L211.0 217.0L204.0 223.0L199.0 231.0L197.0 238.0L198.0 249.0L204.0 259.0L115.0 337.0L113.0 335.0L120.0 304.0L132.0 270.0L151.0 234.0L176.0 201.0L204.0 174.0L229.0 156.0L248.0 145.0L265.0 137.0L290.0 128.0ZM325.0 97.0L331.0 110.0L329.0 113.0L313.0 115.0L288.0 121.0L265.0 129.0L238.0 142.0L202.0 166.0L172.0 194.0L149.0 223.0L128.0 260.0L114.0 298.0L109.0 317.0L107.0 333.0L103.0 335.0L97.0 332.0L93.0 332.0L90.0 329.0L93.0 310.0L99.0 287.0L109.0 260.0L131.0 219.0L155.0 187.0L182.0 160.0L211.0 138.0L233.0 125.0L259.0 113.0L282.0 105.0L312.0 98.0Z' }),
				h('circle', { key: 'd0', cx: 517, cy: 646, r: 12, fill: '#5eead4' }),
				h('circle', { key: 'd1', cx: 57, cy: 265, r: 11, fill: '#5eead4' }),
				h('circle', { key: 'd2', cx: 668, cy: 269, r: 11, fill: '#5eead4' }),
				h('circle', { key: 'd3', cx: 174, cy: 110, r: 11, fill: '#5eead4' }),
				h('circle', { key: 'd4', cx: 58, cy: 479, r: 11, fill: '#5eead4' }),
				h('circle', { key: 'd5', cx: 492, cy: 83, r: 8, fill: '#5eead4' }),
				h('circle', { key: 'd6', cx: 218, cy: 647, r: 8, fill: '#5eead4' }),
				h('circle', { key: 'd7', cx: 660, cy: 477, r: 8, fill: '#5eead4' }),
				h('circle', { key: 'core', cx: 361.2, cy: 366.1, r: 72, fill: '#0a0e16' }),
			]);
		}

		// ── 对话层回执（conversation.chat.turnTail，对标 dsh-mnemon）───────────
		// 每条 closed 回合下方显示「太初本轮注入了什么」。数据来自 /recall-trace
		// （node 侧内存环形足迹，纯读零写账本），按 sessionId 过滤取最新一条。
		// 不依赖 connection / 专用协议：宿主没有该 slot 时 register 自己 try/catch 降级。
		// ── 足迹取数缓存（P2#5）────────────────────────────────────────────────
		// 每个 closed 回合的 turnTail 都全量 GET /recall-trace：长会话 = 每回合一次
		// 全量拉 + 线性扫，O(回合²)。5s TTL 内所有回执复用同一次请求；失败不缓存
		// （下次挂载重试），过期回流盘上（内存）真相。
		const TRACE_TTL_MS = 5000;
		let traceCache = { at: 0, promise: null };
		function getTraceCached() {
			const now = Date.now();
			if (traceCache.promise === null || now - traceCache.at >= TRACE_TTL_MS) {
				const entry = { at: now, promise: apiGet('recall-trace') };
				traceCache = entry;
				entry.promise.catch(() => { if (traceCache === entry) traceCache = { at: 0, promise: null }; });
			}
			return traceCache.promise;
		}

		function TaichuTurnTail({ turn, seq, sessionId }) {
			const [open, setOpen] = useState(false);
			const [footprint, setFootprint] = useState(undefined); // undefined=未加载, null=无足迹
			const ttRef = useRef(null);
			const closed = turn?.status === 'closed';
			const number = typeof turn?.turn === 'number' ? turn.turn : null;
			useEffect(() => {
				if (!closed) { setFootprint(null); return undefined; }
				// P2#6 fail-closed：宿主没给 sessionId 就不猜——猜 = 可能把别的会话的
				// 最新足迹冒充成「本回合注入」，跨会话串显示比不显示更糟。
				if (typeof sessionId !== 'string' || sessionId === '') { setFootprint(null); return undefined; }
				let alive = true;
				getTraceCached().then((res) => {
					if (!alive) return;
					const entries = res?.entries ?? [];
					// 足迹按时间新→旧排在首位；按 session 过滤取最新一条。
					// messageId 与宿主 seq 不同源，无法逐回合精确对齐——取该会话最近足迹，
					// 并在文案里如实说「最近一次」，不冒充「本回合精确」。
					const mine = entries.find((e) => e.session === sessionId) ?? null;
					setFootprint(mine);
				}).catch(() => { if (alive) setFootprint(null); });
				return () => { alive = false; };
			}, [closed, number, seq, sessionId]);
			// 容器级原生 click 代理（文件头纪律：宿主合成事件不可靠）。ref 不变，只绑一次。
			useEffect(() => {
				const el = ttRef.current;
				if (!el) return undefined;
				const onClick = (ev) => {
					if (ev.target.closest('[data-action="tc-tt-toggle"]')) setOpen((v) => !v);
				};
				el.addEventListener('click', onClick);
				return () => el.removeEventListener('click', onClick);
			}, []);
			// 渲染闸与 effect 同口径 fail-closed：sessionId 缺席或足迹 session 不匹配一律不渲染。
			if (!closed || number === null || footprint === undefined || footprint === null
				|| typeof sessionId !== 'string' || sessionId === '' || footprint.session !== sessionId) return null;
			const n = footprint.n ?? 0;
			const sources = Array.isArray(footprint.sources) ? footprint.sources : [];
			return h('div', { className: 'tc-tt', ref: ttRef }, [
				h('button', {
					className: 'tc-tt-bar', 'data-action': 'tc-tt-toggle',
					'aria-expanded': open ? 'true' : 'false',
				}, [
					h('span', { className: 'tc-tt-mark' }, null),
					h('span', { className: 'tc-tt-label' }, '太初记忆'),
					h('span', { className: 'tc-tt-metric' }, n > 0 ? `最近注入 ${n} 条` : '最近无命中'),
					h('span', { className: 'tc-tt-chev' }, open ? '▾' : '▸'),
				]),
				open ? h('div', { className: 'tc-tt-body' }, [
					h('div', { className: 'tc-tt-q' }, `查询：${footprint.query ?? ''}`),
					sources.length === 0
						? h('div', { className: 'tc-hint' }, '本轮检索没有命中——不代表记忆不存在，换个说法或显式 taichu_recall 再查。')
						: h('div', { className: 'tc-tt-srcs' }, sources.map((s, i) => h('span', { className: 'tc-badge', key: i }, s))),
					h('div', { className: 'tc-hint' }, '足迹来自内存，零写账本；展开主面板「记忆 → 浏览器」可看完整注入来源。'),
				]) : null,
			]);
		}

		// 宿主以 IconProps `{size, active, className}` 调用；26px 图标座。
		function TaichuPanelIcon(props = {}) {
			return h('span', {
				style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', opacity: props.active ? 1 : 0.75 },
			}, h(TaichuGlyph, { size: props.size || 22, className: props.className }));
		}

		// main 乘员：无会话绑定，浏览器级视图；铺满主区，居中限宽，可滚动。
		// 外层必须 width:100%——只有 maxWidth 时宿主 flex 容器会 shrink-to-fit 到内容宽度，
		// 表现为「两边留白大」且「切到内容少的 tab 面板突然变窄」。
		function TaichuMainView() {
			// 四边边距 + 限宽走 /panel-config（UI 旋钮，settings.json 覆盖层）。挂载拉一次，
			// 配置页保存后广播 settings-saved 立即重拉——重开面板都不用，实时生效。
			const [ui, setUi] = useState(null);
			useEffect(() => {
				let dead = false;
				const pull = () => apiGet('panel-config').then((c) => { if (!dead) setUi(c); }).catch(() => {});
				pull();
				if (typeof document !== 'undefined') {
					document.addEventListener('taichu-settings-saved', pull);
					return () => { dead = true; document.removeEventListener('taichu-settings-saved', pull); };
				}
				return () => { dead = true; };
			}, []);
			const num = (v, d) => (Number.isFinite(v) ? v : d);
			const pad = ui ? `${num(ui.panelMarginTop, 12)}px ${num(ui.panelMarginRight, 12)}px ${num(ui.panelMarginBottom, 12)}px ${num(ui.panelMarginLeft, 12)}px` : '12px';
			const mw = ui && ui.panelMaxWidth > 0 ? `${ui.panelMaxWidth}px` : 'none';
			// box-sizing 必须显式声明（v0.29.1 修复）：宿主全局若无 border-box，
			// width:100% + padding = 总宽超出容器 → 右 padding 被推出视口，
			// 表现为「距右边框」怎么调都看不见（上/左/下正常，只有右失效）。
			return h('div', {
				style: { boxSizing: 'border-box', height: '100%', width: '100%', display: 'flex', flexDirection: 'column', overflowY: 'auto', padding: pad },
			}, h('div', {
				style: { boxSizing: 'border-box', width: '100%', maxWidth: mw, margin: '0 auto', flex: '1', display: 'flex', flexDirection: 'column', minWidth: 0 },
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
			// 对话层回执：把 sessionId 交给组件，仅此一项（不注入 connection/settings，
			// 足迹走面板自己的只读 REST）。宿主无该 slot 时 register 内部 catch 降级。
			register('conversation.chat.turnTail', {
				name: 'conversation.chat.turnTail', id: 'taichu-memory/turn-tail', order: 100,
				inject: (sessionId) => ({ ...(typeof sessionId === 'string' && sessionId !== '' ? { sessionId } : {}) }),
			}, TaichuTurnTail, '对话回合回执');
		}

		module.exports = {
			inject,
			apply,
			PLUGIN_VERSION,
			__internals: { API_BASE, FENCE, PANEL_ID, TaichuGlyph, TaichuPanelIcon, TaichuMainView, TaichuPanel, apiGet, apiPost, buildStarGraph, buildEntityGraph, StarGraph, BrowserView, browserRows, CanvasView, DoctorView, CandidatesView, ConfigView, SkillsView, TaichuTurnTail, DOMAINS, statusLevel, StatusView, __layoutCache: layoutCache },
		};
		return module.exports;
	},
});
