// lib/ledger-md.js — 账本 → 人类可读 Markdown（v0.20.0，借鉴 EverOS/memU 的「可读真相源」：
// 太初的账本是 JSON 行日志（机器可重放），但人不能直接 grep/diff/git 版本化。
// 本模块做纯读侧导出——账本变成按实体/键分组的 Markdown，可 open in Obsidian、可 git 版本化。
//
// 纪律（与「页是派生物」同一口径）：
//   ① 纯读侧零写：ledgerToMarkdown 收已加载的账本，落盘/镜像归调用方（store.js 纪律）；
//   ② 导出是视图不是真相：Markdown 是账本的可读投影（人审阅面），**真相永远是账本行**——
//      改了 .md 不会回写账本（要改走 forget/新事实通道，与站页「视图不冒充事实」同红线）；
//   ③ 确定性：同账本同参数渲染逐字节稳定（可重放、可 diff、可 git blame）。

import { latestSkills } from './skills.js';

const clip = (v, max = 40) => {
    const s = String(v ?? '');
    return s.length <= max ? s : `${s.slice(0, max)}…`;
};

/**
 * 事实账本 → Markdown（按实体分组、实体内按键、键内时间线最新值 + 改值史折叠）。
 *
 * @param facts 已撤销过滤后的事实行
 * @param p {upTo?, title?, showHistory?}
 *   upTo        时点（缺省 = 全量）
 *   showHistory 每个键列出改值史（缺省 true——人审阅要知道「怎么变的」，不只当前值）
 * @returns string（Markdown 文本）
 */
export function factsToMarkdown(facts, { upTo = null, title = '太初 · 事实账本', showHistory = true } = {}) {
    if (!Array.isArray(facts)) throw new Error('facts 必须是数组');
    // 按实体分组：改值史要用**全量行**按 turn 排序（latestFactRows 会折叠成最新一行，
    // 折叠后 hist 永远长度 1，showHistory 分支永远走不到）——upTo 截断后逐条留痕。
    const upToTurn = Number.isInteger(upTo) ? upTo : null;
    const lines = [`# ${title}`, ''];
    lines.push(`> 截至第 ${upToTurn ?? '最新'} 轮 · ${facts.length} 行 · 读时现算的视图（非账本本身，改账本请走事实通道）`);
    lines.push('');
    if (facts.length === 0) {
        lines.push('_（空账本）_');
        return lines.join('\n');
    }
    const inRange = (f) => f !== null && typeof f === 'object'
        && (upToTurn === null || (Number.isInteger(f.turn) && f.turn <= upToTurn));
    const rows = facts.filter(inRange).sort((a, b) => (a.turn - b.turn));
    const byEntity = new Map();
    for (const f of rows) {
        const list = byEntity.get(f.entity) ?? new Map();
        list.set(f.key, [...(list.get(f.key) ?? []), f]);
        byEntity.set(f.entity, list);
    }
    for (const [entity, keys] of [...byEntity.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        lines.push(`## ${entity}`);
        lines.push('');
        for (const [key, hist] of [...keys.entries()].sort(([a], [b]) => a.localeCompare(b))) {
            const current = hist[hist.length - 1];
            const cur = clip(current.value, 60);
            if (hist.length > 1 && showHistory) {
                const trail = hist.map((h) => clip(h.value, 24)).join(' → ');
                lines.push(`- **${key}** = ${cur}（第${current.turn ?? '?'}轮；${hist.length} 版改值史：${trail}）`);
            } else {
                lines.push(`- **${key}** = ${cur}（第${current.turn ?? '?'}轮起）`);
            }
        }
        lines.push('');
    }
    return lines.join('\n').trimEnd() + '\n';
}

/**
 * 技能账本 → Markdown（每个技能最新版 + 执行史：用过几次/成几次）。
 * @param skills 已撤销过滤后的技能行
 * @returns string
 */
export function skillsToMarkdown(skills, { title = '太初 · 技能账本' } = {}) {
    if (!Array.isArray(skills)) throw new Error('skills 必须是数组');
    const latest = latestSkills(skills);
    const lines = [`# ${title}`, '', `> ${latest.length} 个技能 · 同名多行 = 执行史（失败也是资产）`];
    if (latest.length === 0) {
        lines.push('');
        lines.push('_（空账本）_');
        return lines.join('\n');
    }
    for (const s of latest) {
        const rate = s.uses > 0 ? `${s.successCount}/${s.uses} 成功` : '未执行';
        lines.push(`## ${s.name}（v${s.version}，第${s.lastTurn}轮 · ${rate}）`);
        lines.push(`_目标：${clip(s.goal, 80)}_`);
        lines.push('');
        for (const [i, step] of (s.steps ?? []).entries()) lines.push(`${i + 1}. ${clip(step, 120)}`);
        if (s.preconditions?.length > 0) {
            lines.push('', `**前提**：${s.preconditions.map((p) => clip(p, 40)).join('；')}`);
        }
        lines.push('');
    }
    return lines.join('\n').trimEnd() + '\n';
}

/**
 * 整棵记忆树 → 一个 Markdown（事实 + 技能 + 承诺 + 抽象 + 站页，人一眼看全）。
 * 纯读侧：收已加载的账本，落盘归调用方（scripts/export-md.mjs）。
 *
 * @param p {facts?, skills?, pledges?, abstractions?, standingPages?, upTo?}
 * @returns string（完整 Markdown 文档）
 */
export function ledgerToMarkdown(p = {}) {
    if (p === null || typeof p !== 'object') throw new Error('输入必须是对象');
    const upTo = Number.isInteger(p.upTo) ? p.upTo : null;
    const parts = [
        factsToMarkdown(p.facts ?? [], { upTo, showHistory: true }),
        skillsToMarkdown(p.skills ?? []),
        pledgesToMarkdown(p.pledges ?? [], { upTo }),
        abstractionsToMarkdown(p.abstractions ?? []),
    ];
    if (Array.isArray(p.standingPages) && p.standingPages.length > 0) {
        parts.push(pagesToMarkdown(p.standingPages));
    }
    return parts.join('\n---\n\n');
}

/** 承诺账本 → Markdown（未决在前，超期/at_risk 显形）。 */
export function pledgesToMarkdown(pledges, { upTo = null } = {}) {
    if (!Array.isArray(pledges)) throw new Error('pledges 必须是数组');
    const cur = Number.isInteger(upTo) ? upTo : null;
    const open = pledges.filter((p) => p.status === 'open');
    const settled = pledges.filter((p) => p.status !== 'open');
    const lines = ['# 太初 · 承诺账本', '', `> ${open.length} 未决 / ${settled.length} 已结算`];
    if (open.length > 0) {
        lines.push('## 未决');
        for (const p of open) {
            const overdue = cur !== null && Number.isInteger(p.dueTurn) && cur > p.dueTurn ? ' · ⚠超期' : '';
            const due = Number.isInteger(p.dueTurn) ? `第${p.dueTurn}轮前` : '无期限';
            const sub = p.parentId !== undefined ? `（父 ${p.parentId}）` : '';
            lines.push(`- ${p.id}·${p.subject}「${clip(p.action, 48)}」${sub}（${due}${overdue}）`);
        }
        lines.push('');
    }
    if (settled.length > 0) {
        lines.push('## 已结算');
        for (const p of settled) {
            const mark = p.status === 'fulfilled' ? '✓' : '✗';
            lines.push(`- ${mark} ${p.id}·${p.subject}「${clip(p.action, 48)}」（第${p.settledTurn}轮 ${p.status}）`);
        }
        lines.push('');
    }
    return lines.join('\n').trimEnd() + '\n';
}

/** 抽象账本 → Markdown（归纳/视图，标注「非事实」属性）。 */
export function abstractionsToMarkdown(abstractions) {
    if (!Array.isArray(abstractions)) throw new Error('abstractions 必须是数组');
    const lines = ['# 太初 · 巩固抽象（归纳，非事实本身）', '', `> ${abstractions.length} 条 · 每条带前提（covers），前提失效会被代码显形`];
    for (const a of abstractions) {
        const mark = Array.isArray(a.broken) && a.broken.length > 0 ? ' · ⚠前提断链' : '';
        lines.push(`- [${a.kind ?? '?'}] ${clip(a.text, 90)}（前提 ${a.covers?.length ?? 0} 行${mark}）`);
    }
    return lines.join('\n').trimEnd() + '\n';
}

/** 常设问题页 → Markdown（只列「问题 + 配方」，答案是读时现算的不落这里）。 */
export function pagesToMarkdown(pages) {
    if (!Array.isArray(pages)) throw new Error('pages 必须是数组');
    const lines = ['# 太初 · 常设问题页（派生视图，答案读时现算）', ''];
    for (const p of pages) {
        lines.push(`- ${p.id} · ${p.question}（配方：${p.recipe?.kind}${p.recipe?.entity ? `·${p.recipe.entity}` : ''}）`);
    }
    return lines.join('\n').trimEnd() + '\n';
}
