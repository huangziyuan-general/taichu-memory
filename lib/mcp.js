// lib/mcp.js — MCP（Model Context Protocol）协议层（纯函数，零依赖）。
//
// 为什么：太初的接入面只有 DSH 宿主壳；MemPalace / codebase-memory-mcp / Hindsight
// 的 MCP server 是 agent 记忆项目的标配接入面。本模块把 7 个 taichu_* 工具包成
// MCP stdio server——任何 MCP 客户端（Claude Code / Cursor / 任意 MCP 兼容 agent）
// 都能用上证据闸账本，接入面一夜对齐。
//
// 纪律：
//   ① **纯函数协议层**：JSON-RPC 编解码、工具 schema 转换、路由分发全是纯函数——
//      可单测、零 io；stdio 读写归调用方（scripts/mcp-server.mjs）；
//   ② **零依赖**：MCP stdio 传输就是「一行一个 JSON-RPC 消息」（官方传输规范），
//      手写 80 行即可，不引任何 SDK——零依赖红线在接入面同样守住；
//   ③ **工具实现不重写**：MCP 壳只做「协议翻译」，执行体仍是 dsh-entry 装配出的
//      同一批 taichu_* 工具（证据闸/时钟/锁一条通道，不因走 MCP 而放宽）。

/**
 * 把宿主工具（{name, description, parameters, execute}）转成 MCP 工具定义。
 * 宿主参数形状 {field: {type, required?, description?, enum?}} → JSON Schema。
 * @returns [{name, description, inputSchema}]
 */
export function toolsToJsonSchema(tools) {
    return (Array.isArray(tools) ? tools : []).map((t) => {
        const properties = {};
        const required = [];
        for (const [field, spec] of Object.entries(t.parameters ?? {})) {
            const p = { type: spec.type === 'integer' ? 'integer' : 'string', description: spec.description ?? '' };
            if (Array.isArray(spec.enum)) p.enum = spec.enum;
            properties[field] = p;
            if (spec.required) required.push(field);
        }
        return {
            name: t.name,
            description: t.description ?? '',
            inputSchema: { type: 'object', properties, ...(required.length > 0 ? { required } : {}) },
        };
    });
}

/** JSON-RPC 2.0 行编码（stdio 传输：一行一个消息）。 */
export function encodeRpc(msg) {
    return `${JSON.stringify(msg)}\n`;
}

/** 解一行 JSON-RPC；坏行 → {error} 而不是抛（server 对客户端坏输入 fail-soft）。 */
export function decodeRpc(line) {
    const s = String(line ?? '').trim();
    if (s === '') return null;
    try {
        const msg = JSON.parse(s);
        if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) return null;
        return msg;
    } catch {
        return null;
    }
}

const JSONRPC_ERRORS = {
    PARSE: -32700,
    INVALID_REQUEST: -32600,
    METHOD_NOT_FOUND: -32601,
    INVALID_PARAMS: -32602,
    INTERNAL: -32603,
};

/**
 * 处理一条 JSON-RPC 消息（纯路由，工具执行由 callTool 注入）。
 * @param msg decodeRpc 产物（null = 坏行）
 * @param p {serverInfo: {name, version}, tools, callTool: async (name, args) => {content: string, isError?: boolean}}
 * @returns {response: object|null, error?: string}
 *   response=null 表示这是通知（无需回包）；error 非空 = 坏消息（调用方自行丢弃或回报）。
 */
export function handleRpc(msg, { serverInfo, tools, callTool }) {
    if (msg === null) return { response: null, error: '坏行（非 JSON-RPC 消息），已忽略' };
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;
    const reply = (result) => (isNotification ? null : { jsonrpc: '2.0', id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

    switch (method) {
        case 'initialize':
            return { response: reply({
                protocolVersion: String(params?.protocolVersion ?? '2024-11-05'),
                capabilities: { tools: {} },
                serverInfo: { name: serverInfo.name, version: serverInfo.version },
            }), error: null };
        case 'initialized':
        case 'notifications/initialized':
            return { response: null, error: null };
        case 'ping':
            return { response: reply({}), error: null };
        case 'tools/list':
            return { response: reply({ tools }), error: null };
        case 'tools/call': {
            const name = String(params?.name ?? '');
            const args = params?.arguments ?? {};
            if (typeof callTool !== 'function') return { response: fail(JSONRPC_ERRORS.INTERNAL, 'callTool 未装配'), error: null };
            const tool = (Array.isArray(tools) ? tools : []).find((t) => t.name === name);
            if (tool === undefined) {
                return { response: isNotification ? null : { jsonrpc: '2.0', id, result: {
                    content: [{ type: 'text', text: `未知工具：${name || '(空)'}——可用：${(Array.isArray(tools) ? tools : []).map((t) => t.name).join('、')}` }],
                    isError: true,
                } }, error: null };
            }
            // 工具执行放异步钩子（execute 是 async）：handleRpc 保持同步纯函数，
            // 调用方在 message 循环里 await callTool 后回包——用 __pending 标记
            return { response: { __pending: true, toolName: name, args }, error: null };
        }
        default:
            if (isNotification) return { response: null, error: null }; // 未知通知：静默（MCP 客户端会发各种心跳）
            return { response: fail(JSONRPC_ERRORS.METHOD_NOT_FOUND, `未知方法：${method ?? '(缺)'}`), error: null };
    }
}

/** tools/call 的结果包成 MCP content（无损 JSON 文本块 + isError 标记）。 */
export function toolResult(result, isError = false) {
    const text = typeof result === 'string' ? result : JSON.stringify(result ?? null, null, 2);
    return {
        content: [{ type: 'text', text }],
        ...(isError ? { isError: true } : {}),
    };
}
