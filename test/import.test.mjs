// test/import.test.mjs — 外部记忆导入（导入 = 候选不是事实；不猜实体；时钟补录不伪造）。
//
// 锁四条纪律：
//   ① 导入行进 pending 候选（可交 addCandidates），不进事实账本；
//   ② 缺 entity/key 的行不猜——进 unverifiable 由人补全，不静默丢弃也不静默猜；
//   ③ 无引文行 quote 用 value 占位 + unverifiable 标记（accept 时证据闸如实报「未回核」）；
//   ④ 时钟缺省 = lastTurn+1 补录新锚点，不伪造「当时说过」；显式 turn 照用。

import test from 'node:test';
import assert from 'node:assert/strict';
import { importFacts, importMem0, importTurn } from '../lib/import.js';

test('红线①：合法行进候选池（addCandidates 可接受的形状）', () => {
    const res = importFacts({
        items: [{ entity: '用户', key: '时区', value: 'UTC+8', quote: '我用的是 UTC+8', evidenceSource: 'import:mem0' }],
        source: 'import:mem0',
    });
    assert.equal(res.candidates.length, 1);
    const c = res.candidates[0];
    assert.equal(c.kind, 'fact');
    assert.equal(c.entity, '用户');
    assert.equal(c.key, '时区');
    assert.match(c.note, /导入自 external/);
    assert.equal(res.unverifiable.length, 0);
    assert.equal(res.rejected.length, 0);
});

test('红线②：缺 entity/key 不猜（进 unverifiable，人工补全）', () => {
    const res = importFacts({
        items: [{ key: '时区', value: 'UTC+8' }, { entity: '用户', value: 'UTC+8' }, { value: '没有实体也没有键' }],
        source: 'import:mem0',
    });
    assert.equal(res.candidates.length, 0, '猜不出实体键的候选一个不生成');
    assert.equal(res.unverifiable.length, 3);
    assert.match(res.unverifiable.join('|'), /缺 entity\/key/);
});

test('红线③：无引文行 quote 用 value 占位 + unverifiable 显形（不背书黑箱蒸馏）', () => {
    const res = importFacts({
        items: [{ entity: '用户', key: '框架', value: 'vue' }],
        source: 'import:mem0',
    });
    assert.equal(res.candidates.length, 1);
    assert.equal(res.candidates[0].quote, 'vue'); // 占位，accept 时证据闸回核「导入原文库」
    assert.match(res.unverifiable[0], /外部无引文/);
});

test('形状不合法行进 rejected（缺 value / 非对象，不猜直接报）', () => {
    const res = importFacts({
        items: [{ entity: '用户', key: 'x' }, 'garbage', null, { entity: '用户', key: 'k', value: ' ' }],
        source: 'import:mem0',
    });
    assert.equal(res.candidates.length, 0);
    assert.equal(res.rejected.length, 4);
});

test('importMem0：Mem0 形状 → 候选（蒸馏产物全 unverifiable，人确认才落账）', () => {
    const res = importMem0({
        memories: [
            { id: 'm1', text: '用户偏好简洁回答', metadata: { entity: '用户', type: 'preference' } },
            { id: 'm2', text: '无元数据的记忆' },
        ],
        source: 'import:mem0',
    });
    // m1 有 entity+type → 候选（无引文 → unverifiable）；m2 无 entity → unverifiable 不猜
    assert.equal(res.candidates.length, 1);
    assert.equal(res.candidates[0].key, 'preference');
    assert.equal(res.unverifiable.length, 2);
    assert.match(res.unverifiable.join('|'), /m2|items\[1\]/);
});

test('红线④：时钟——缺省 = lastTurn+1 补录新锚点；显式 turn 照用', () => {
    assert.equal(importTurn({}, 7), 8);
    assert.equal(importTurn({ turn: 42 }, 7), 42);
    assert.equal(importTurn({ turn: 0 }, 7), 8); // 0 不是合法锚点，落回补录
    assert.equal(importTurn({ turn: -1 }, 7), 8);
    assert.equal(importTurn({ turn: 3.5 }, 7), 8); // 非整数拒
    assert.equal(importTurn({}, undefined), 1); // 无 lastTurn 基线：从 1 起
});

test('校验：items 非数组 / source 空 直接抛（fail-closed 不静默）', () => {
    assert.throws(() => importFacts({ items: 'x', source: 's' }), /items 必须是数组/);
    assert.throws(() => importFacts({ items: [], source: '  ' }), /source 必填/);
});
