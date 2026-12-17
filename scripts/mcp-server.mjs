#!/usr/bin/env node
// scripts/mcp-server.mjs — 太初记忆 MCP stdio server（任何 MCP 客户端可用）。
//
// 用法：
//   MCP 客户端配置（Claude Code / Cursor / 任意 MCP 兼容 agent）：
//   {
//     "mcpServers": {
//       "taichu-memory": {
//         "command": "node",
//         "args": ["<repo>/scripts/mcp-server.mjs", "--root", "~/.taichu"]
//       }
//     }
//   }
//   裸跑（stdio 交互）：node scripts/mcp-server.mjs
//
// 纪律：
//   · 协议层 = lib/mcp.js 纯函数（JSON-RPC 编解码 + 路由），本脚本只碰 stdio；
//   · 工具执行体 = dsh-entry 装配出的同一批 taichu_*（证据闸/时钟/锁一条通道）——
//     走 MCP 不放宽任何治理；
//   · stdout 只出 JSON-RPC 消息（MCP 传输要求）；日志一律 stderr；
//   · 零依赖：MCP stdio 传输手写（一行一个 JSON-RPC），不引任何 SDK。

import { homedir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../lib/dsh-entry.js';
import { toolsToJsonSchema, handleRpc, toolResult, encodeRpc, decodeRpc } from '../lib/mcp.js';

const argv = process.argv.slice(2);
const flag = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
};
const root = flag('--root') ?? process.env.TAICHU_ROOT ?? join(homedir(), '.taichu');
const budgetChars = Number(flag('--budget')) || 1500;
const version = await (async () => {
    try {
        const fs = await import('node:fs');
        return JSON.parse(fs.readFileSync(join(new URL('.', import.meta.url).pathname, '..', 'package.json'), 'utf8')).version;
    } catch {
        return 'unknown';
    }
})();

// ── mock ctx 装配（MCP 壳不挂 host hook：自动召回/自动抽取的宿主事件面不存在，
//    显式工具面全开——证据闸、时钟、锁、候选池一条通道不变）────────────────────
const tools = [];
apply({
    tools: { register: (t) => tools.push(t) },
    logger: { info: (...a) => console.error('[taichu-memory]', ...a), warn: (...a) => console.error('[taichu-memory]', ...a) },
}, { root, budgetChars });

const defined = toolsToJsonSchema(tools); // 7 工具全开（MCP 壳不挑宿主工具）
const toolByName = new Map(tools.map((t) => [t.name, t]));
const serverInfo = { name: 'taichu-memory', version };

const callTool = async (name, args) => {
    const tool = toolByName.get(name);
    if (tool === undefined) return { result: toolResult(`未知工具：${name}`, true), isError: true };
    // execute(args, exec)：exec 在 MCP 壳里没有宿主会话（无 session 轮号翻译），
    // 传一个最小 exec 让工具读 session id 为 null → 轮号直读（跨会话基准的
    // sessionTurn 口径在纯库用法下就是账本轮号）。
    try {
        const raw = await tool.execute(args ?? {}, {});
        return { result: toolResult(raw), isError: false };
    } catch (e) {
        // 治理拒绝（证据闸/状态机/超期）是**正常工具结果**，不是协议错误——
        // 带 isError=true 回包，让 agent 看到拒绝原因（fail-soft，server 不崩）
        return { result: toolResult(e?.message ?? String(e), true), isError: true };
    }
};

// ── stdio 消息循环 ──────────────────────────────────────────────────────────
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', async (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        const msg = decodeRpc(line);
        const handled = handleRpc(msg, { serverInfo, tools: defined, callTool });
        if (handled.error !== null) {
            console.error(`[taichu-memory] ${handled.error}`);
            continue;
        }
        if (handled.response === null) continue; // 通知：无需回包
        if (handled.response.__pending === true) {
            const { toolName, args } = handled.response;
            const { result, isError } = await callTool(toolName, args);
            process.stdout.write(encodeRpc({ jsonrpc: '2.0', id: msg.id, result }));
            continue;
        }
        process.stdout.write(encodeRpc(handled.response));
    }
});
process.stdin.on('end', () => process.exit(0));
console.error(`[taichu-memory] MCP server ready（root=${root}，${defined.length} 工具）`);
