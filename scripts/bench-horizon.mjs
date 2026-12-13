#!/usr/bin/env node
// 长期基准 CLI：多会话 / 30 天的跨会话记忆断言。
//
//   node scripts/bench-horizon.mjs [--days 30] [--budget 1500] [--root DIR]
//
// 退出码：0 全通过；1 有断言失败（逐条打印 where/fix）；2 运行出错。

import { runHorizonBenchmark, renderHorizonReport, HORIZON_DAYS } from '../lib/horizon.js';

const argv = process.argv.slice(2);

function arg(name, fallback) {
    const i = argv.indexOf(name);
    if (i === -1 || i + 1 >= argv.length) return fallback;
    return argv[i + 1];
}

const days = Number(arg('--days', HORIZON_DAYS));
const budgetChars = Number(arg('--budget', 1500));
const root = arg('--root', undefined);

if (!Number.isFinite(days) || days < 7) {
    console.error('--days 必须是 ≥ 7 的数字（长期基准至少要跨一周会话）');
    process.exit(2);
}
if (!Number.isFinite(budgetChars) || budgetChars < 300) {
    console.error('--budget 必须是 ≥ 300 的数字');
    process.exit(2);
}

try {
    const result = await runHorizonBenchmark({ days, budgetChars, root });
    console.log(renderHorizonReport(result));
    process.exit(result.ok ? 0 : 1);
} catch (err) {
    console.error(`长期基准运行出错：${err?.stack ?? err}`);
    process.exit(2);
}