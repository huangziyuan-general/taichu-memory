#!/usr/bin/env node
// scripts/export-md.mjs — 账本 → 人类可读 Markdown（v0.20.0，EverOS/memU 的「可读真相源」子集）。
//
// 用法：node scripts/export-md.mjs [--root DIR] [--out FILE] [--sections facts,skills,pledges,abstractions,pages]
//
// 纪律：
//   ① 纯读侧导出：账本一行不动，Markdown 是**视图不是真相**（改 .md 不回写账本）；
//   ② 真相永远是账本行——要改走事实/forget 通道（与站页「视图不冒充事实」同红线）；
//   ③ 确定性渲染（同账本同参数逐字节稳定）→ 可 git diff、可 grep、可 Obsidian 打开。

import { existsSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ledgerPaths, readLedger } from '../lib/store.js';
import { filterRevoked } from '../lib/revoke.js';
import { factsToMarkdown, skillsToMarkdown, pledgesToMarkdown, abstractionsToMarkdown, pagesToMarkdown } from '../lib/ledger-md.js';

const argv = process.argv.slice(2);
const flag = (n) => { const i = argv.indexOf(`--${n}`); return i === -1 ? undefined : argv[i + 1]; };
const die = (m) => { console.error(`✖ ${m}`); process.exit(1); };

const root = flag('root') ?? process.env.TAICHU_ROOT ?? join(homedir(), '.taichu');
if (!existsSync(root)) die(`root 不存在：${root}`);
const paths = ledgerPaths(root);
const revocations = readLedger(paths.revocations).rows;
// 撤销 target 与账本文件的映射（与 dsh-entry 的 load* 同口径：standing-pages 的 target 是 'pages'）
const load = (file, target) => filterRevoked(readLedger(file).rows, revocations, target);
const standingPagesFile = paths.standingPages ?? `${root}/standing-pages.json`;

const sections = String(flag('sections') ?? 'facts,skills,pledges,abstractions,pages').split(',').map((s) => s.trim()).filter(Boolean);
const upTo = Number.isInteger(Number(flag('upto'))) ? Number(flag('upto')) : null;
const parts = [];
if (sections.includes('facts')) parts.push(factsToMarkdown(load(paths.facts, 'facts'), { upTo }));
if (sections.includes('skills')) parts.push(skillsToMarkdown(load(paths.skills, 'skills')));
if (sections.includes('pledges')) parts.push(pledgesToMarkdown(load(paths.pledges, 'pledges'), { upTo }));
if (sections.includes('abstractions')) parts.push(abstractionsToMarkdown(load(paths.abstractions, 'abstractions')));
if (sections.includes('pages')) parts.push(pagesToMarkdown(load(standingPagesFile, 'pages')));
const doc = parts.join('\n---\n\n');
const out = flag('out') ?? join(root, 'taichu-ledger.md');
writeFileSync(out, doc, 'utf8');
console.log(`✔ 已导出 ${out}（${sections.join(' / ')}，共 ${doc.length} 字符）`);
console.log('  这是读时现算的视图——账本变了重跑即得；改 .md 不回写账本（要改走事实/forget 通道）。可 git add 做版本化/diff。');
