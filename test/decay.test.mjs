// test/decay.test.mjs — 遗忘曲线（v0.13.0）。
//
// 锁口径：只影响注意力（排序/计数），不删账；不给当前轮号时行为与旧版一致。

import test from 'node:test';
import assert from 'node:assert/strict';
import { recencyWeight, attentionScore, isDormant, dormantCount, sortByAttention } from '../lib/decay.js';
import { factsDigest } from '../lib/facts.js';
import { assembleBriefing } from '../lib/briefing.js';

const ev = { kind: 'asserted', source: 'test' };

test('recencyWeight：半衰期减半 / 未来与当期=1 / 关闭与缺省=1', () => {
    assert.equal(recencyWeight(100, 100), 1);
    assert.equal(recencyWeight(120, 100), 1); // 未来锚（补录）不衰减
    assert.equal(recencyWeight(0, 100, { halfLifeTurns: 100 }), 0.5);
    assert.ok(Math.abs(recencyWeight(1, 101, { halfLifeTurns: 50 }) - 0.25) < 1e-9);
    assert.equal(recencyWeight(1, 101, { halfLifeTurns: 0 }), 1); // 关闭
    assert.equal(recencyWeight(1, null), 1); // 不给时点
});

test('attentionScore：重要的事可以老而不忘', () => {
    const importantOld = { entity: '用户', key: '合规要求', value: 'x', turn: 1, importance: 100 };
    const trivialNew = { entity: '用户', key: '临时', value: 'y', turn: 100, importance: 50 };
    const a = attentionScore(importantOld, 100, { halfLifeTurns: 100 });
    const b = attentionScore(trivialNew, 100, { halfLifeTurns: 100 });
    assert.ok(a > b, `重要旧事实应排在琐碎新事实前（${a} vs ${b}）`);
});

test('isDormant：久未变更且不重要才算休眠；重要事实永不休眠', () => {
    assert.equal(isDormant({ turn: 1, importance: 50 }, 1000, { halfLifeTurns: 100 }), true);
    assert.equal(isDormant({ turn: 1, importance: 90 }, 1000, { halfLifeTurns: 100 }), false);
    assert.equal(isDormant({ turn: 990, importance: 10 }, 1000, { halfLifeTurns: 100 }), false);
    assert.equal(dormantCount([{ turn: 1, importance: 10 }, { turn: 999, importance: 10 }], { currentTurn: 1000, halfLifeTurns: 100 }), 1);
});

test('sortByAttention：分数降序、同分稳定', () => {
    const rows = [
        { id: 'old-low', turn: 1, importance: 10 },
        { id: 'new', turn: 100, importance: 50 },
        { id: 'old-high', turn: 1, importance: 100 },
    ];
    const sorted = sortByAttention(rows, { currentTurn: 100, halfLifeTurns: 100 }).map((r) => r.id);
    assert.deepEqual(sorted, ['old-high', 'new', 'old-low']);
});

test('factsDigest：给 currentTurn 时按注意力排序并显形休眠数；不给 = 旧顺序', () => {
    const facts = [
        { entity: '用户', key: '合规要求', value: '保留 180 天', turn: 1, evidence: ev, importance: 100 },
        { entity: '用户', key: '临时偏好', value: '咖啡', turn: 1, evidence: ev },
        { entity: '用户', key: '当前环境', value: 'EKS', turn: 400, evidence: ev },
    ];
    const plain = factsDigest(facts, {});
    assert.match(plain[0], /合规要求/); // 不给时点：important 降序 → 合规要求在前

    const withDecay = factsDigest(facts, { currentTurn: 1200, halfLifeTurns: 100 });
    assert.match(withDecay[0], /当前环境|合规要求/);
    assert.ok(withDecay.some((l) => /其中 \d+ 条久未变更/.test(l)), `应显形休眠计数：${withDecay.join('\n')}`);
    // 账本一行不少（休眠只是排序与计数）
    assert.equal(withDecay.filter((l) => l.includes('·')).length, 3);
});

test('简报：遗忘曲线只影响排序与计数，事实一条不少', () => {
    const facts = [];
    for (let i = 0; i < 5; i += 1) {
        facts.push({ entity: `旧实体${i}`, key: '设定', value: `v${i}`, turn: 1, evidence: ev, importance: 20 });
    }
    facts.push({ entity: '用户', key: '部署环境', value: 'EKS', turn: 500, evidence: ev, importance: 80 });
    const b = assembleBriefing({ facts, currentTurn: 1000, halfLifeTurns: 100, budgetChars: 6000 });
    assert.match(b.text, /部署环境/);
    assert.match(b.text, /其中 5 条久未变更/);
    assert.equal(b.sections.find((s) => s.name === 'facts').lines.length, 8); // 标题 + 6 行 + 久未变更说明
});
