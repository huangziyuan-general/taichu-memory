// test/token-usage.test.mjs — Token 用量可观测（P2）：llm/embedding 调用的 usage
// 累积写 meta.tokenUsage（锁外防抖 flush），/overview 可见。
// 纪律：flush 绝不在 writeOp 锁内跑（withLedgerLock 不可重入）；usage 是派生统计，
// 丢一次不心疼，但不能把写路径堵死。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../lib/dsh-entry.js';

function boot(root, extra = {}) {
    const tools = [];
    apply({
        tools: { register: (t) => tools.push(t) },
        systemPrompt: { section: () => {} },
        logger: { info: () => {}, warn: () => {} },
    }, { root, budgetChars: 6000, ...extra });
    return { tools };
}
const toolOf = (tools, n) => tools.find((t) => t.name === n);

const flushWait = () => new Promise((r) => setTimeout(r, 30));

test('P2 token usage：embedding 调用累积写 meta.tokenUsage（锁外 flush）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-tok-emb-'));
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async (url) => {
        calls += 1;
        if (String(url).includes('/embeddings')) {
            return { ok: true, json: async () => ({ data: [{ index: 0, embedding: [1, 0] }], usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 } }) };
        }
        throw new Error(`unexpected fetch: ${url}`);
    };
    try {
        const { tools } = boot(root, { embeddingEnabled: true, embeddingBaseUrl: 'https://x/v1', embeddingModel: 'm1' });
        const recall = toolOf(tools, 'taichu_recall');
        await recall.execute({ q: 'hi' });
        await flushWait();
        assert.ok(calls >= 1, '应触发 embedding 调用');
        assert.ok(existsSync(join(root, 'meta.json')), 'meta.json 应生成');
        const meta = JSON.parse(readFileSync(join(root, 'meta.json'), 'utf8'));
        assert.ok(meta.tokenUsage, 'meta 带 tokenUsage');
        assert.equal(meta.tokenUsage.embedding.totalTokens, 10, 'embedding 用量入账');
        assert.equal(meta.tokenUsage.llm, undefined, '无 llm 调用不带 llm 桶');
        // 二次调用：累加（不清零）
        await recall.execute({ q: 'hi again' });
        await flushWait();
        const meta2 = JSON.parse(readFileSync(join(root, 'meta.json'), 'utf8'));
        assert.equal(meta2.tokenUsage.embedding.totalTokens, 20, '二次调用累加到 20');
    } finally {
        globalThis.fetch = originalFetch;
        rmSync(root, { recursive: true, force: true });
    }
});

test('P2 token usage：llm 调用（propose_llm）累积写 meta.tokenUsage', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-tok-llm-'));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
        if (String(url).includes('/chat/completions')) {
            return { ok: true, json: async () => ({
                choices: [{ message: { content: JSON.stringify([
                    { kind: 'fact', entity: '用户', key: 'k', value: 'v', quote: '原文里有原文' },
                ]) } }],
                usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
            }) };
        }
        throw new Error(`unexpected fetch: ${url}`);
    };
    try {
        const { tools } = boot(root, { llmEnabled: true, llmBaseUrl: 'https://x/v1', llmModel: 'm1' });
        const remember = toolOf(tools, 'taichu_remember');
        await remember.execute({ action: 'propose_llm', turn: 1, llmText: '原文里有原文', llmMax: 1 });
        await flushWait();
        const meta = JSON.parse(readFileSync(join(root, 'meta.json'), 'utf8'));
        assert.ok(meta.tokenUsage, 'meta 带 tokenUsage');
        assert.equal(meta.tokenUsage.llm.totalTokens, 25, 'llm 用量入账');
        assert.equal(meta.tokenUsage.llm.promptTokens, 20);
        assert.equal(meta.tokenUsage.llm.completionTokens, 5);
        assert.equal(typeof meta.tokenUsage.updatedAt, 'string', '带 updatedAt');
    } finally {
        globalThis.fetch = originalFetch;
        rmSync(root, { recursive: true, force: true });
    }
});
