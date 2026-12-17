// lib/canvas.js — 符号化任务画布（确定性渲染，零模型：账本 → Mermaid + node_id 追溯）。
//
// 为什么：长任务里最烧 token 的不是历史记忆，是**中间工具输出**（搜索结果、代码、
// 报错堆栈）。市场解法（TencentDB Agent Memory）是：把任务状态压成高密度 Mermaid
// 画布注入上下文，全文外置，节点带 node_id，要核对时按 id 回捞原文。它家画布
// 靠 LLM 生成；太初用**确定性纪律**做同一件事，且更硬一档：
//
//   ① **画布是派生物**：从 pledges（任务 DAG）+ skills（执行史）+ facts（关键状态）
//      纯代码渲染，零模型零 token 成本——账本变了画布重渲即得，不存在「LLM 画错图」；
//   ② **node_id = 账本 rowId**：画布上每个节点直接就是可寻址的账本行（P1/F9-0/K2），
//      追溯路径 = 画布 → taichu_facts/asOf/实体过滤 → 原文索引块，与「账本是大脑」
//      同一口径，不新增任何存储；
//   ③ **注入预算封顶**：画布有字符帽（超了砍最旧的节点、明说砍了几行）——与
//      auto-recall 的预算纪律同源，自动注入也是记忆、可解释可关闭；
//   ④ **纯函数零 io**：输入是已加载的账本，渲染归调用方注入。
//
// 画布不是事实：它是「截至第 N 轮的任务视图」，进简报时标注视图属性（与 pages
// 同一口径）；节点状态（open/broken/fulfilled）全部是账本既有的代码判定态，不新算。

import { parentPledgeStatus, overdueSubPledges } from './pledges.js';
import { latestSkills } from './skills.js';

/** Mermaid 节点状态样式（账本状态机 → 图元，代码映射不靠模型）。 */
const STATUS_NODE = {
    broken: '([{id} ✗])', // 菱形-ish 的失败节点
    at_risk: '{id}⚠',
    open: '[{id}]',
    fulfilled: '([✓ {id}])',
};

/**
 * 渲染一张任务画布（确定性）。
 *
 * @param p {rootId?, pledges, skills?, facts?, currentTurn?, budgetChars?}
 *   rootId 给 = 该任务图的子 DAG（父+子）；不给 = 全量未决承诺（按到期排序）
 *   + 最近技能（各取预算内能放的行数）。
 * @returns {mermaid: string, nodes: [{id, status, label, trace}], asOf, dropped: number}
 *   nodes 带 trace = 追溯指令（怎么从 node_id 回到原文/账本行）：
 *   · 承诺节点：`taichu_facts entity=<subject>` 或直接看 pledges 账本行（id 即 P 编号）；
 *   · 技能节点：`taichu_brief` 的 skills 段（K 编号）→ skill 行的 source 指向原文；
 *   超预算的节点按「最旧 + 低优先」砍掉并计数显形（dropped），不静默。
 */
export function renderTaskCanvas({ rootId = null, pledges = [], skills = [], facts = [], currentTurn = null, budgetChars = 1200 } = {}) {
    const rows = Array.isArray(pledges) ? pledges : [];
    const asOf = Number.isInteger(currentTurn) ? currentTurn : null;
    const lines = ['graph LR'];
    const nodes = [];
    const dropped = [];

    const push = (id, status, label, trace, turn = null) => nodes.push({ id, status, label, trace, turn });

    if (rootId !== null && rootId !== undefined) {
        const root = rows.find((p) => p?.id === rootId);
        if (root === undefined) throw new Error(`任务图不存在：${rootId}——画布只认账本里立过的承诺`);
        const subs = rows.filter((p) => p?.parentId === root.id);
        const rootStatus = parentPledgeStatus(rows, rootId).status;
        lines.push(`  ${root.id}("${root.id} ${root.action}")${rootStatus === 'at_risk' ? ':::risk' : rootStatus === 'fulfilled' ? ':::done' : ''}`);
        push(root.id, rootStatus, `${root.id} ${root.action}`, `账本行 ${root.id}（subject=${root.subject}）；原文见 index source=${root.note || '(无)'}`, root.createdTurn);
        // 子任务按到期排序（先还旧账，与 pledgesDigest 同序）
        const order = [...subs].sort((a, b) =>
            (Number.isInteger(a.dueTurn) ? a.dueTurn : Number.POSITIVE_INFINITY) - (Number.isInteger(b.dueTurn) ? b.dueTurn : Number.POSITIVE_INFINITY)
            || (a.id < b.id ? -1 : 1));
        for (const s of order) {
            lines.push(`  ${root.id} --> ${s.id}`);
            lines.push(`  ${s.id}("${s.action}")${s.status === 'broken' ? ':::broken' : s.status === 'fulfilled' ? ':::done' : ''}`);
            push(s.id, s.status, `${s.id} ${s.action}（${s.status === 'open' ? `到期第${s.dueTurn ?? '?'}轮` : s.status}）`,
                `账本行 ${s.id}；结算注记：${s.note || '(无)'}；原文追溯 taichu_recall`, s.createdTurn);
        }
        if (subs.length === 0) {
            lines.push(`  ${root.id}("${root.action}（单任务）")`);
        }
    } else {
        // 全量未决：父承诺 + 各自子任务（预算内）
        const openRoots = rows.filter((p) => p?.status === 'open' && p.parentId === undefined);
        for (const r of openRoots.slice(0, 8)) {
            const st = parentPledgeStatus(rows, r.id).status;
            lines.push(`  ${r.id}("${r.action}")${st === 'at_risk' ? ':::risk' : ''}`);
            push(r.id, st, `${r.id} ${r.action}`, `账本行 ${r.id}`, r.createdTurn);
            const subs = rows.filter((p) => p?.parentId === r.id).slice(0, 4);
            for (const s of subs) {
                lines.push(`  ${r.id} --> ${s.id}`);
                lines.push(`  ${s.id}("${s.action}")${s.status === 'broken' ? ':::broken' : s.status === 'fulfilled' ? ':::done' : ''}`);
                push(s.id, s.status, `${s.id} ${s.action}（${s.status}）`, `账本行 ${s.id}；原文追溯 taichu_recall`, s.createdTurn);
            }
        }
    }

    // 技能节点：最近用过的技能（程序性记忆进画布 = 「这件事我会做，做过 N 次成 M 次」）
    const latest = latestSkills(Array.isArray(skills) ? skills : []).slice(0, 3);
    for (const s of latest) {
        const anchor = rootId !== null && rootId !== undefined ? rootId : 'SKILLS';
        lines.push(`  ${anchor} --> ${s.id}("技能 ${s.name}")`);
        push(s.id, s.successCount === 0 ? 'broken' : 'fulfilled',
            `${s.id} 技能「${s.name}」${s.successCount}/${s.uses} 成功`,
            `技能行 ${s.id}（v${s.version}）；步骤与前提看账本；source=${s.source || '(无)'}`, s.lastTurn ?? s.turn);
    }

    // 超期提醒（代码判定，不进画布主体，单独一行）
    const overdue = overdueSubPledges(rows, asOf);
    if (overdue.length > 0 && asOf !== null) {
        lines.push(`  note["⚠ 超期 ${overdue.length} 个：${overdue.map((o) => o.subId).join('、')}"]`);
        lines.push(`  ${rootId ?? overdue[0].parentId} -.-> note`);
    }

    // 样式块（确定性：状态 → 颜色，图例进注入段）
    lines.push('  classDef broken fill:#e0524e,color:#fff');
    lines.push('  classDef done fill:#22d3ee,color:#061018');
    lines.push('  classDef risk fill:#fbbf24,color:#061018');

    // 预算封顶：超了砍最旧节点（账本 turn 小、且非根节点）——只删该节点的边线+定义线，
    // 图其余部分保持合法；砍了几个明说（dropped），不静默。
    const isRoot = (id) => id === rootId;
    let allLines = lines.slice();
    let keptNodes = nodes.slice();
    let totalChars = allLines.join('\n').length;
    while (totalChars > budgetChars && keptNodes.length > 1) {
        // 可砍 = 非根 + 非告警态（broken / at_risk 是治理告警，必须显形，超预算也不砍）；
        // open / fulfilled 都可砍，按最旧（turn 小）优先
        const cuttable = keptNodes
            .filter((n) => !isRoot(n.id) && n.status !== 'broken' && n.status !== 'at_risk')
            .sort((a, b) => (a.turn ?? Number.POSITIVE_INFINITY) - (b.turn ?? Number.POSITIVE_INFINITY));
        const victim = cuttable[0];
        if (victim === undefined) break; // 只剩根/告警节点：停止砍，允许超预算（宁可超，不可藏违约）
        keptNodes = keptNodes.filter((n) => n !== victim);
        dropped.push(victim.id);
        allLines = allLines.filter((l) => !l.startsWith(`  ${victim.id}("`) && !l.endsWith(`--> ${victim.id}`) && !l.startsWith(`  ${victim.id} -->`));
        totalChars = allLines.join('\n').length;
    }
    const mermaid = allLines.join('\n') + (dropped.length > 0
        ? `\n  dropped["（超预算砍掉 ${dropped.length} 个旧节点：${dropped.join('、')}——taichu_brief 看全量）"]` : '');

    return {
        mermaid,
        nodes: keptNodes,
        dropped: dropped.length,
        asOf,
        legend: '节点=P/K 账本行号（node_id 即 rowId）；✗=broken  ⚠=at_risk  ✓=fulfilled；核对原文：taichu_recall / taichu_facts',
    };
}

/**
 * 画布 → 简报注入段（纯文本，不依赖宿主支持 Mermaid）：
 * 每节点一行「状态 + 标签 + 追溯指令」，预算内。
 * @returns string[]（与 briefing 段同形：行数组，调用方定预算）
 */
export function canvasLines(rendered, { limit = 12 } = {}) {
    const head = [`任务画布（第${rendered.asOf ?? '?'}轮视图，非事实本身；node_id=账本行号）:`];
    const body = rendered.nodes.slice(0, limit).map((n) => `  ${n.status === 'broken' ? '✗' : n.status === 'fulfilled' ? '✓' : n.status === 'at_risk' ? '⚠' : '·'} ${n.id} ${n.label}〔${n.trace}〕`);
    if (rendered.dropped > 0) body.push(`  （超预算砍掉 ${rendered.dropped} 个旧节点——全量走 taichu_brief）`);
    return [...head, ...body];
}

/**
 * token 节省估算（③ 一等指标：画布 vs 全量工具日志）。
 * 口径：全量 = 节点对应的账本行 JSON + 原文索引块全文；画布 = 注入段字符数。
 * 两者都从已加载数据算，零 io。返回 {fullChars, canvasChars, savedPct}。
 *
 * @param p {rendered, ledgerRowsOf: Map<nodeId, row>|null, chunkTextOf: (id)=>string|null, budgetChars}
 */
export function canvasSavings({ rendered, ledgerRowsOf = null, chunkTextOf = null } = {}) {
    const canvasChars = JSON.stringify(canvasLines(rendered)).length;
    let fullChars = 0;
    for (const n of rendered.nodes) {
        if (ledgerRowsOf !== null && ledgerRowsOf.has(n.id)) fullChars += JSON.stringify(ledgerRowsOf.get(n.id)).length;
        if (typeof chunkTextOf === 'function') {
            const t = chunkTextOf(n.id);
            if (typeof t === 'string') fullChars += t.length;
        }
    }
    if (fullChars === 0) return { fullChars: 0, canvasChars, savedPct: null }; // 没给源数据：不算（不假装省了）
    return { fullChars, canvasChars, savedPct: Math.max(0, (1 - canvasChars / fullChars) * 100) };
}
