// test/lossless.test.mjs — 工具输出边界的「无损 JSON」纪律（v0.11.0）
//
// 真机事故：taichu_recall 在真实宿主里返回 invalid output: value is not lossless JSON。
// 根因是 SQLite bm25() 在零分文档上返回 -0，而 JSON 表达不了 -0（JSON.stringify(-0) === '0'）。
// 宿主用「无损 JSON」快照校验工具返回值，一个 -0 就让整次调用作废。
//
// 这条测试钉两件事：
//   ① toLosslessJson/isLosslessJson 的口径（-0/NaN/Infinity/undefined/非纯对象）
//   ② 端到端：真跑一次带 bm25 的召回，返回值必须无损且不含 -0

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toLosslessJson, isLosslessJson } from '../lib/lossless.js';
import { apply } from '../lib/dsh-entry.js';
import { openIndex, searchChunks } from '../lib/recall.js';

function mockCtx() {
    const tools = [];
    return {
        ctx: {
            tools: { register: (t) => tools.push(t) },
            systemPrompt: { section: () => () => {} },
            on: () => () => {},
            logger: { info: () => {}, warn: () => {} },
        },
        tools,
    };
}

const toolOf = (tools, name) => tools.find((t) => t.name === name);

test('toLosslessJson：-0 归一为 0，NaN/Infinity/undefined 降级 null', () => {
    const out = toLosslessJson({
        negZero: -0,
        nan: Number.NaN,
        inf: Number.POSITIVE_INFINITY,
        undef: undefined,
        nested: [1, -0, { deep: Number.NaN }],
        text: '正常',
        flag: true,
        nil: null,
    });
    assert.equal(Object.is(out.negZero, -0), false);
    assert.equal(out.negZero, 0);
    assert.equal(out.nan, null);
    assert.equal(out.inf, null);
    assert.equal(out.undef, null);
    assert.equal(Object.is(out.nested[1], -0), false);
    assert.equal(out.nested[2].deep, null);
    assert.equal(out.text, '正常');
    assert.equal(out.flag, true);
    assert.equal(out.nil, null);
});

test('toLosslessJson：非纯对象（Date/Map/BigInt/函数）降级，不抛', () => {
    const out = toLosslessJson({
        date: new Date('2026-01-01T00:00:00.000Z'),
        map: new Map([['a', 1]]),
        big: 10n,
        fn: () => 1,
        arr: [new Date()],
    });
    assert.equal(out.date, null);
    assert.equal(out.map, null);
    assert.equal(out.big, null);
    assert.equal(out.fn, null);
    assert.equal(out.arr[0], null);
});

test('isLosslessJson：口径与 JSON 往返一致（-0/NaN 视为不无损）', () => {
    assert.equal(isLosslessJson({ a: 1, b: 'x', c: [1, 2], d: null }), true);
    assert.equal(isLosslessJson({ a: -0 }), false);
    assert.equal(isLosslessJson({ a: Number.NaN }), false);
    assert.equal(isLosslessJson({ a: undefined }), false);
    assert.equal(isLosslessJson({ a: new Date() }), false);
    assert.equal(isLosslessJson({ a: { b: [1, { c: 'ok' }] } }), true);
});

test('端到端：真跑一次 bm25 召回，工具返回值无损且不含 -0', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-lossless-'));
    try {
        const { ctx, tools } = mockCtx();
        await apply(ctx, { root });
        const indexTool = toolOf(tools, 'taichu_index');
        const recallTool = toolOf(tools, 'taichu_recall');

        // 两块都含同一个查询词 → bm25 同分，历史实现会给出 -0
        await indexTool.execute({
            docs: JSON.stringify([
                { source: '文档A', anchor: 1, seq: 0, text: '部署目标统一用 EKS 与 pnpm 安装依赖。' },
                { source: '文档B', anchor: 1, seq: 0, text: '旧方案用 npm，后来统一改 pnpm。' },
            ]),
        });

        const db = (await openIndex(join(root, 'index.db'))).db;
        const rawHits = searchChunks(db, 'pnpm', { limit: 8, minHitRatio: 0.1 });
        assert.ok(rawHits.length >= 1, '直接检索应当命中');

        const res = await recallTool.execute({ q: 'pnpm', limit: 8, minHitRatio: 0.1 });
        assert.equal(isLosslessJson(res), true, '工具返回值必须是无损 JSON');
        assert.equal(JSON.stringify(res), JSON.stringify(JSON.parse(JSON.stringify(res))));
        assert.ok(res.hits.length >= 1, '召回应当命中');
        for (const hit of res.hits) {
            assert.equal(Object.is(hit.score, -0), false, 'score 不能是 -0');
            assert.equal(Number.isFinite(hit.score), true);
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});