#!/usr/bin/env node
// scripts/sync.mjs — 共享空间传输层 CLI（契约层之上的搬运工具）。
//
// 用法：
//   node scripts/sync.mjs export --root DIR --space ID --ledger facts [--to <peer>] [--note 备注]
//       把某共享空间的账本导出成一个交换包文件（<root>/spaces/<id>/.exchange/*.json）
//   node scripts/sync.mjs import --root DIR --space ID [--done]
//       扫描 .exchange/ 下发给本空间的交换包，逐包合并进本空间账本（幂等：
//       按内容指纹去重，重放零副作用；已处理的可 --done 移走）
//   node scripts/sync.mjs push --root DIR --space ID --ledger facts --http URL [--api-key K] [--to <peer>]
//   node scripts/sync.mjs pull --root DIR --space ID --http URL [--api-key K] [--from <peer>]
//       HTTP 交换（opt-in 出网，需显式给 URL；对端自实现 /exchanges 两个端点）
//
// 与 space.js 的分工：本脚本只做「行在目录之间怎么搬」；行本身的溯源/时间线/撤销
// 纪律全在 space.js 契约层（sealRow / appendToSpace），本脚本不新增语义。
//
// 红线：import 合并是**追加写**——同实体·键的新旧值由读侧时间线解，传输层不裁决；
// 交换包经内容指纹校验，中途被改的包整包拒收（半包合并比整包拒更毒）。

import { existsSync, mkdtempSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
    buildExchange, applyExchange, readReceipts,
    exportExchange, collectExchanges, retireExchange,
    pullOverHttp, pushOverHttp,
} from '../lib/sync.js';
import { createSpace, spaceRoot, readSpaceLedger, appendToSpace } from '../lib/space.js';
import { ledgerPaths } from '../lib/store.js';

const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = (name) => {
    const i = argv.indexOf(`--${name}`);
    return i === -1 ? undefined : argv[i + 1];
};
const die = (msg) => { console.error(`✖ ${msg}`); process.exit(1); };
const usage = () => {
    console.log(`太初 · 共享空间同步（传输层）

  node scripts/sync.mjs export --root DIR --space ID --ledger facts [--to <peer>]
  node scripts/sync.mjs import --root DIR --space ID [--done]
  node scripts/sync.mjs push   --root DIR --space ID --ledger facts --http URL [--api-key K]
  node scripts/sync.mjs pull   --root DIR --space ID --http URL [--api-key K] [--from <peer>]

  交换包目录：<root>/spaces/<id>/.exchange/
  幂等：按内容指纹去重（receipts.json），重放零副作用；损坏/被改的包整包拒收`);
    process.exit(0);
};
if (!cmd || cmd === 'help' || cmd === '--help') usage();

const root = flag('root') ?? process.env.TAICHU_ROOT ?? join(homedir(), '.taichu');
const spaceId = String(flag('space') ?? '').trim();
if (spaceId === '') die('space 必填（--space <id>）');
const exchangeDir = join(spaceRoot(root, spaceId), '.exchange');
const ledgerName = flag('ledger') ?? 'facts';

// 收据：本空间的幂等记账（<root>/spaces/<id>/.receipts.json）
const receiptsFile = join(spaceRoot(root, spaceId), '.receipts.json');
const receipts = readReceipts(receiptsFile);

// import 合并后把行写回空间账本（走 space.js 的 appendToSpace 契约通道，
// 行已带 author/space，sealRow 只是补 space 字段——缺 author 的包在 build 侧就被拒了）。
const flushAppended = (appended, ex) => {
    if (appended.length === 0) return 0;
    const res = appendToSpace(root, { spaceId, ledger: ledgerName, rows: appended, author: ex.from });
    return res.appended;
};

if (cmd === 'export') {
    const dir = spaceRoot(root, spaceId);
    if (!existsSync(dir)) die(`空间不存在：${spaceId}——先 createSpace`);
    const current = readSpaceLedger(root, spaceId, ledgerName).rows;
    if (current.length === 0) die(`空间「${spaceId}」的 ${ledgerName} 账本为空，无内容可导出`);
    const author = flag('author') ?? spaceId;
    // 导出前给缺 author 的历史行补溯源（导出方即本空间 owner；缺 author 的行不能进交换包）
    const sealed = current.map((r) => (typeof r.author === 'string' && r.author !== '' ? r : { ...r, author, space: spaceId }));
    const ex = buildExchange({ from: author, to: flag('to') ?? null, ledger: ledgerName, rows: sealed, space: spaceId, note: flag('note') ?? '' });
    const { file, exchangeId } = exportExchange(ex, exchangeDir);
    console.log(`已导出交换包 ${exchangeId}（${ledgerName} ${ex.rows.length} 行${ex.to ? ` → to=${ex.to}` : '（不定向，任何空间可收）'}）`);
    console.log(`  文件：${file}`);
    console.log(`  对端：node scripts/sync.mjs import --root ${root} --space ${spaceId}`);
    process.exit(0);
}

if (cmd === 'create') {
    const res = createSpace(root, spaceId, { title: flag('title') ?? '' });
    console.log(`${res.created ? '创建' : '已存在'}空间 ${spaceId}：${res.root}`);
    process.exit(0);
}

if (cmd === 'import' || cmd === 'pull') {
    createSpace(root, spaceId); // 幂等：pull 目标空间不存在时兜底建
    const doneDir = argv.includes('--done') ? join(spaceRoot(root, spaceId), '.exchange-done') : null;
    let exchanges;
    if (cmd === 'pull') {
        const url = flag('http');
        if (typeof url !== 'string' || url.trim() === '') die('pull 需 --http <baseUrl>（opt-in 出网）');
        const pulled = await pullOverHttp(url, { me: spaceId, peer: flag('from') ?? null, apiKey: flag('api-key') ?? '' });
        exchanges = pulled.map((e) => ({ file: null, exchange: e, reason: null }));
    } else {
        exchanges = collectExchanges(exchangeDir, { me: spaceId });
    }
    if (exchanges.length === 0) { console.log('没有可处理的交换包'); process.exit(0); }
    let totalAppended = 0;
    let totalSkipped = 0;
    let rejectedPkgs = 0;
    for (const { file, exchange, reason } of exchanges) {
        if (reason !== null || exchange === null) {
            rejectedPkgs += 1;
            console.log(`✗ ${file ?? '(http)'}：${reason}`);
            continue;
        }
        const targetLedger = exchange.ledger ?? ledgerName;
        const res = applyExchange(receipts, exchange, { targetFrom: spaceId });
        if (res.rejected.length > 0) {
            rejectedPkgs += 1;
            console.log(`✗ 交换包 ${exchange.id} 拒收：${res.rejected.join('；')}`);
            continue;
        }
        // 按包内 ledger 分组写回（一个包只含一个账本，见 buildExchange）
        totalAppended += flushAppended(res.appended, exchange);
        totalSkipped += res.skipped;
        // 收据落盘（幂等记账）
        import('node:fs').then(({ writeFileSync }) => {
            writeFileSync(receiptsFile, `${JSON.stringify(res.receipts, null, 4)}\n`, 'utf8');
        });
        console.log(`✓ 交换包 ${exchange.id}（from=${exchange.from}，${targetLedger}）：追加 ${res.appended.length} 行，去重 ${res.skipped}`);
        if (file !== null && doneDir !== null) retireExchange(file, { doneDir });
    }
    console.log(`\n完成：追加 ${totalAppended} 行，去重 ${totalSkipped}，拒收 ${rejectedPkgs} 包`);
    if (totalAppended > 0) console.log('时间线解冲突：同实体·键的新旧值由读侧取最新，本工具不裁决');
    process.exit(0);
}

if (cmd === 'push') {
    const url = flag('http');
    if (typeof url !== 'string' || url.trim() === '') die('push 需 --http <baseUrl>（opt-in 出网）');
    const dir = spaceRoot(root, spaceId);
    if (!existsSync(dir)) die(`空间不存在：${spaceId}`);
    const current = readSpaceLedger(root, spaceId, ledgerName).rows;
    if (current.length === 0) die(`空间「${spaceId}」的 ${ledgerName} 账本为空`);
    const author = flag('author') ?? spaceId;
    const sealed = current.map((r) => (typeof r.author === 'string' && r.author !== '' ? r : { ...r, author, space: spaceId }));
    const ex = buildExchange({ from: author, to: flag('to') ?? null, ledger: ledgerName, rows: sealed, space: spaceId });
    const res = await pushOverHttp(url, ex, { apiKey: flag('api-key') ?? '' });
    console.log(`已推送交换包 ${res.exchangeId}（${ex.rows.length} 行）→ ${url}`);
    process.exit(0);
}

die(`未知命令：${cmd}（help 看用法）`);
