// test/capability-health.test.mjs — 能力健康报告（v0.20.0，借鉴 EverOS / MemOS fail-loud）：
// 静默降级是坑：embedding 没配好时混合检索悄悄退词法，调用方拿到「看着正常」的
// 结果却不知向量侧缺席。capabilityHealth 把每个能力独立判「配齐没有 / 为什么 / 怎么修」。
// 锁三条纪律：
//   ① fail-loud：缺能力带 reason + fix（明示怎么修），不静默；
//   ② 模型对账：embeddingModel ≠ 库内绑定 storedModel → hybrid 判不可用（换模型余弦无意义）；
//   ③ 零变化：index/lexical 底座在即可用，hybrid 才受 embedding 配置约束。

import test from 'node:test';
import assert from 'node:assert/strict';
import { capabilityHealth } from '../lib/web.js';

// describeIndex 的输出形状：{ available, chunks, vectors, storedModel, mode }
const IDX = (o) => ({ available: true, chunks: 10, vectors: 10, storedModel: null, mode: 'lexical', ...o });

test('底座在、embedding 关 → index/lexical 健康，hybrid 不可用（reason 明示未开）', () => {
    const h = capabilityHealth({ indexInfo: IDX({}) });
    const by = Object.fromEntries(h.caps.map((c) => [c.name, c]));
    assert.equal(by.index.ok, true);
    assert.equal(by.lexical.ok, true);
    assert.equal(by.hybrid.ok, false);
    assert.match(by.hybrid.reason, /embedding 未开启/);
    assert.match(by.hybrid.fix, /embeddingEnabled/);
    assert.deepEqual(h.healthy, ['index', 'lexical']);
    assert.deepEqual(h.degraded, ['hybrid']);
});

test('embedding 开 + 向量表有内容 + 无模型约束 → hybrid 可用', () => {
    const h = capabilityHealth({ indexInfo: IDX({}), embeddingEnabled: true, embeddingModel: '' });
    assert.equal(Object.fromEntries(h.caps.map((c) => [c.name, c])).hybrid.ok, true);
});

test('embedding 开但向量表为空 → hybrid 不可用（reason 明示 vectors=0）', () => {
    const h = capabilityHealth({ indexInfo: IDX({ vectors: 0 }), embeddingEnabled: true });
    const hybrid = h.caps.find((c) => c.name === 'hybrid');
    assert.equal(hybrid.ok, false);
    assert.match(hybrid.reason, /向量表为空/);
});

test('模型对账：查询模型 ≠ 库内绑定 → hybrid 不可用（fail-loud 换模型）', () => {
    const h = capabilityHealth({ indexInfo: IDX({ vectors: 5, storedModel: 'm1' }), embeddingEnabled: true, embeddingModel: 'm2' });
    const hybrid = h.caps.find((c) => c.name === 'hybrid');
    assert.equal(hybrid.ok, false);
    assert.match(hybrid.reason, /不符/);
    assert.match(hybrid.fix, /重建向量/);
});

test('模型对账通过：查询模型 = 库内绑定 → hybrid 可用', () => {
    const h = capabilityHealth({ indexInfo: IDX({ vectors: 5, storedModel: 'm1' }), embeddingEnabled: true, embeddingModel: 'm1' });
    assert.equal(h.caps.find((c) => c.name === 'hybrid').ok, true);
});

test('索引不可用 → 三项全不可用（index 是底座）', () => {
    const h = capabilityHealth({ indexInfo: { available: false, reason: '未初始化', chunks: 0, vectors: 0, storedModel: null }, embeddingEnabled: true });
    assert.deepEqual(h.healthy, []);
    assert.deepEqual(h.degraded, ['index', 'lexical', 'hybrid']);
});

test('空库：available 但 chunks=0 → lexical 健康（无料不判病）', () => {
    const h = capabilityHealth({ indexInfo: IDX({ chunks: 0, vectors: 0 }) });
    const lexical = h.caps.find((c) => c.name === 'lexical');
    assert.equal(lexical.ok, true);
    assert.match(lexical.reason ?? '', /索引为空/, '空库 reason 提示无料，但不判不健康');
});
