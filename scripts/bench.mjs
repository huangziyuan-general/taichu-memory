#!/usr/bin/env node
// 长程回放基准 CLI：node scripts/bench.mjs [--turns 300] [--budget 1500] [--keep]
// 退出码 0=全过，1=有检查失败（可直接进 CI）。

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBenchmark } from '../lib/bench.js';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : dflt;
};

const turns = Number(opt('turns', 300));
const budgetChars = Number(opt('budget', 1500));
const keep = args.includes('--keep');
const root = keep ? mkdtempSync(join(tmpdir(), 'taichu-bench-')) : undefined;

const report = await runBenchmark({ turns, budgetChars, root, cleanup: !keep });

console.log(`\n太初长程基准 · ${report.turns} 轮 · ${(report.ms / 1000).toFixed(1)}s`);
console.log('─'.repeat(64));
for (const c of report.checks) {
    console.log(`${c.ok ? '✔' : '✘'} ${c.id.padEnd(24)} ${c.detail}`);
}
console.log('─'.repeat(64));
console.log(`通过 ${report.passed} / ${report.checks.length}${report.failed ? ` · 失败 ${report.failed}` : ''}`);
if (keep && root) console.log(`账本保留在：${root}`);
process.exit(report.failed === 0 ? 0 : 1);