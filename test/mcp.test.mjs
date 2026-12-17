// test/mcp.test.mjs — MCP 协议层（纯函数：JSON-RPC 编解码 + 工具 schema 转换 + 路由）。
//
// 锁三条纪律：
//   ① 宿主参数形状 {field: {type, required, description}} → JSON Schema（工具执行体不重写）；
//   ② 坏行 fail-soft（server 对客户端坏输入不回包、不崩）；
//   ③ 工具执行拒绝（证据闸/状态机）是**正常工具结果**（isError 回包），不是协议错误。

import test from 'node:test';
import assert from 'node:assert/strict';
import { toolsToJsonSchema, encodeRpc, decodeRpc, handleRpc, toolResult } from '../lib/mcp.js';

const SERVER_INFO = { name: 'taichu-memory', version: '0.16.0' };

test('toolsToJsonSchema：宿主参数 → JSON Schema（integer 类型 + required + enum 全保留）', () => {
    const defs = toolsToJsonSchema([{
        name: 'taichu_remember',
        description: '记',
        parameters: {
            action: { type: 'string', required: true, enum: ['facts', 'forget'], description: '动作' },
            turn: { type: 'integer', required: true, description: '轮号' },
            note: { type: 'string', description: '备注' },
        },
    }]);
    const schema = defs[0].inputSchema;
    assert.deepEqual(schema.properties.action.enum, ['facts', 'forget']);
    assert.equal(schema.properties.turn.type, 'integer');
    assert.deepEqual(schema.required, ['action', 'turn']);
    assert.equal(schema.properties.note.required, undefined); // 非必填不进 required
});

test('initialize / tools/list / ping 路由', () => {
    const tools = toolsToJsonSchema([]);
    const init = handleRpc(decodeRpc('{"jsonrpc":"2.0","id":7,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}'), { serverInfo: SERVER_INFO, tools, callTool: async () => '' });
    assert.equal(init.error, null);
    assert.equal(init.response.id, 7);
    assert.equal(init.response.result.protocolVersion, '2025-03-26');
    assert.equal(init.response.result.serverInfo.name, 'taichu-memory');

    const list = handleRpc(decodeRpc('{"jsonrpc":"2.0","id":8,"method":"tools/list"}'), { serverInfo: SERVER_INFO, tools, callTool: async () => '' });
    assert.deepEqual(list.response.result.tools, []);

    const ping = handleRpc(decodeRpc('{"jsonrpc":"2.0","id":9,"method":"ping"}'), { serverInfo: SERVER_INFO, tools, callTool: async () => '' });
    assert.deepEqual(ping.response.result, {});
});

test('红线②：坏行 fail-soft（不回包、不抛）', () => {
    const tools = toolsToJsonSchema([]);
    const bad = handleRpc(decodeRpc('这不是 JSON{'), { serverInfo: SERVER_INFO, tools, callTool: async () => '' });
    assert.equal(bad.response, null);
    assert.match(bad.error, /坏行/);
    // 通知（无 id）无需回包
    const notif = handleRpc(decodeRpc('{"jsonrpc":"2.0","method":"notifications/initialized"}'), { serverInfo: SERVER_INFO, tools, callTool: async () => '' });
    assert.equal(notif.response, null);
    assert.equal(notif.error, null);
});

test('未知方法（请求带 id）→ JSON-RPC 错误；未知工具 → isError 结果（不是协议错误）', () => {
    const fakeTool = { name: 'taichu_brief', description: '简报', parameters: { turn: { type: 'integer', required: true } }, execute: async () => ({ text: 'b' }) };
    const tools = toolsToJsonSchema([fakeTool]);
    // 未知方法（带 id）
    const unknown = handleRpc(decodeRpc('{"jsonrpc":"2.0","id":10,"method":"bogus"}'), { serverInfo: SERVER_INFO, tools, callTool: async () => '' });
    assert.equal(unknown.response.error.code, -32601);
    // tools/call 未知工具：直接回 isError 结果（工具层拒绝 ≠ 协议错误，server 不崩）
    const tc = handleRpc(decodeRpc('{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"nope","arguments":{}}}'), { serverInfo: SERVER_INFO, tools, callTool: async () => '' });
    assert.equal(tc.response.__pending, undefined);
    assert.equal(tc.response.result.isError, true);
    assert.match(tc.response.result.content[0].text, /未知工具/);
    // toolResult 形状（正常工具结果与错误结果同形，靠 isError 区分）
    const res = toolResult('未知工具：nope', true);
    assert.equal(res.isError, true);
});

test('红线③：tools/call 正常路由 → __pending（异步执行由 server 回包）', async () => {
    const fakeTool = { name: 'taichu_brief', description: '简报', parameters: { turn: { type: 'integer', required: true } } };
    const tools = toolsToJsonSchema([fakeTool]);
    const callTool = async () => ({ result: toolResult({ text: '世界状态' }), isError: false });
    const tc = handleRpc(decodeRpc('{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"taichu_brief","arguments":{"turn":3}}}'), { serverInfo: SERVER_INFO, tools, callTool });
    assert.equal(tc.response.__pending, true);
    assert.equal(tc.response.toolName, 'taichu_brief');
    assert.deepEqual(tc.response.args, { turn: 3 });
    // 回包形状（server 侧 await callTool 后写）
    const { result, isError } = await callTool();
    assert.equal(isError, false);
    assert.match(result.content[0].text, /世界状态/);
});

test('编解码往返（encodeRpc 一行一消息，decodeRpc 取回）', () => {
    const line = encodeRpc({ jsonrpc: '2.0', id: 1, result: { ok: true } });
    assert.match(line, /\n$/);
    const msg = decodeRpc(line);
    assert.equal(msg.id, 1);
    assert.equal(msg.result.ok, true);
    assert.equal(decodeRpc(''), null);
    assert.equal(decodeRpc('   '), null);
});
