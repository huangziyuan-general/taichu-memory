// test/llm.test.mjs — LLM 客户端（opt-in 出网，mock fetch 全程不联网）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeChatClient, parseLlmJsonArray } from '../lib/llm.js';

test('makeChatClient：成功路径（mock fetch 断言请求形状 + 顺序还原）', async () => {
    const seen = [];
    const chat = makeChatClient({
        baseUrl: 'https://api.example.com/v1', apiKey: 'sk-x', model: 'gpt-test',
        fetchImpl: async (url, init) => {
            seen.push({ url, body: JSON.parse(init.body) });
            return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '["a"]' } }] }) };
        },
    });
    const r = await chat([{ role: 'user', content: 'hi' }]);
    assert.equal(r.ok, true);
    assert.equal(r.content, '["a"]');
    assert.equal(seen[0].url, 'https://api.example.com/v1/chat/completions');
    assert.equal(seen[0].body.model, 'gpt-test');
    assert.equal(seen[0].body.temperature, 0);
});

test('makeChatClient：HTTP 错误 / 响应畸形 / 坏 messages / 缺必填 全部 fail-closed', async () => {
    const httpFail = makeChatClient({
        baseUrl: 'https://x/v1', model: 'm',
        fetchImpl: async () => ({ ok: false, status: 401, text: async () => 'bad key' }),
    });
    const r1 = await httpFail([{ role: 'user', content: 'x' }]);
    assert.equal(r1.ok, false);
    assert.match(r1.reason, /HTTP 401/);

    const shapeFail = makeChatClient({
        baseUrl: 'https://x/v1', model: 'm',
        fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [] }) }),
    });
    const r2 = await shapeFail([{ role: 'user', content: 'x' }]);
    assert.equal(r2.ok, false);
    assert.match(r2.reason, /content/);

    const r3 = await shapeFail({ role: 'user' });
    assert.equal(r3.ok, false); // 非数组

    assert.throws(() => makeChatClient({ baseUrl: '', model: 'm' }), /baseUrl 必填/);
    assert.throws(() => makeChatClient({ baseUrl: 'https://x/v1', model: '' }), /model 必填/);
});

test('makeChatClient：网络异常（fetch 抛错）→ ok:false 不炸', async () => {
    const chat = makeChatClient({
        baseUrl: 'https://x/v1', model: 'm',
        fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    });
    const r = await chat([{ role: 'user', content: 'x' }]);
    assert.equal(r.ok, false);
    assert.match(r.reason, /ECONNREFUSED/);
});

test('makeChatClient：usage 捕获与归一（透传 / 缺失归 null / 失败归 null）', async () => {
    // 带 usage → 归一为 {promptTokens, completionTokens, totalTokens} 透传
    const withUsage = makeChatClient({
        baseUrl: 'https://x/v1', model: 'm',
        fetchImpl: async () => ({
            ok: true, status: 200,
            json: async () => ({
                choices: [{ message: { content: 'ok' } }],
                usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 },
            }),
        }),
    });
    const r = await withUsage([{ role: 'user', content: 'x' }]);
    assert.equal(r.ok, true);
    assert.deepEqual(r.usage, { promptTokens: 11, completionTokens: 5, totalTokens: 16 });

    // 字段缺失 → 逐字段 null（能取多少取多少）
    const partial = makeChatClient({
        baseUrl: 'https://x/v1', model: 'm',
        fetchImpl: async () => ({
            ok: true, json: async () => ({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 3 } }),
        }),
    });
    assert.deepEqual((await partial([{ role: 'user', content: 'x' }])).usage,
        { promptTokens: 3, completionTokens: null, totalTokens: null });

    // usage 缺失 / 非对象 → null
    const noUsage = makeChatClient({
        baseUrl: 'https://x/v1', model: 'm',
        fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) }),
    });
    assert.equal((await noUsage([{ role: 'user', content: 'x' }])).usage, null);
    const badUsage = makeChatClient({
        baseUrl: 'https://x/v1', model: 'm',
        fetchImpl: async () => ({
            ok: true, json: async () => ({ choices: [{ message: { content: 'ok' } }], usage: 'a lot' }),
        }),
    });
    assert.equal((await badUsage([{ role: 'user', content: 'x' }])).usage, null);

    // 失败路径（HTTP 500 / 网络异常 / 响应畸形 / 坏 messages）→ ok:false 且 usage:null
    const httpFail = makeChatClient({
        baseUrl: 'https://x/v1', model: 'm',
        fetchImpl: async () => ({ ok: false, status: 500, text: async () => 'boom' }),
    });
    const f1 = await httpFail([{ role: 'user', content: 'x' }]);
    assert.equal(f1.ok, false);
    assert.equal(f1.usage, null);

    const netFail = makeChatClient({
        baseUrl: 'https://x/v1', model: 'm',
        fetchImpl: async () => { throw new Error('ECONNRESET'); },
    });
    const f2 = await netFail([{ role: 'user', content: 'x' }]);
    assert.equal(f2.ok, false);
    assert.equal(f2.usage, null);

    const shapeFail = makeChatClient({
        baseUrl: 'https://x/v1', model: 'm',
        fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [] }) }),
    });
    assert.equal((await shapeFail([{ role: 'user', content: 'x' }])).usage, null);
    assert.equal((await shapeFail({ role: 'user' })).usage, null); // 坏 messages
});

test('parseLlmJsonArray：围栏 / 前后废话 / 纯数组 / 坏 JSON 全口径', () => {
    assert.deepEqual(parseLlmJsonArray('["a", "b"]').array, ['a', 'b']);
    assert.deepEqual(parseLlmJsonArray('```json\n[{"k":1}]\n```').array, [{ k: 1 }]);
    assert.deepEqual(parseLlmJsonArray('结果是：[1,2] 以上。').array, [1, 2]);
    const bad = parseLlmJsonArray('没有数组');
    assert.equal(bad.ok, false);
    assert.match(bad.reason, /JSON 数组/);
    const notArray = parseLlmJsonArray('{ "x": 1 }');
    assert.equal(notArray.ok, false); // 顶层是对象不是数组
});
