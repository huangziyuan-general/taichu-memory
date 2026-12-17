// test/doctor.test.mjs — 记忆树体检（/doctor 的可守纪律子集：只读、只出建议、判据可配，v0.18.0）。
//
// 锁三条纪律：
//   ① 只读零写：memoryDoctor 收已加载账本，不改任何行（返回 findings + healthScore）；
//   ② 只出建议不裁决：findings 是 [{type, detail, advice}]，代码不自动修；
//   ③ 判据可配：阈值全走参数（碎片度/堆积/预算），不同规模记忆树用不同判据。

import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryDoctor } from '../lib/doctor.js';

const ev = { kind: 'asserted', source: 'test' };
const mkFacts = (entity, keys) => keys.map((k, i) => ({ entity, key: k, value: `v${i}`, turn: 1, rowId: `F${i}-0`, evidence: ev }));

test('① 干净记忆树 = 零 findings，healthScore 满分', () => {
    const facts = mkFacts('用户', ['时区', '语言']);
    const res = memoryDoctor({ facts, standingPages: [], candidates: [], abstractions: [] });
    assert.equal(res.findings.length, 0);
    assert.equal(res.healthScore, 100);
    // 入参不被改（只读）
    assert.equal(facts.length, 2);
});

test('② 碎片化实体：键数超阈值且无 scenario 站页 → 出建议（不自动登记）', () => {
    const facts = mkFacts('用户', ['时区', '语言', '编辑器', '部署环境', '副本数', '端口']); // 6 键 ≥ 5
    const res = memoryDoctor({ facts, standingPages: [], candidates: [], abstractions: [] });
    const frag = res.findings.find((f) => f.type === 'fragmented-entity');
    assert.ok(frag, '碎片化实体被点名');
    assert.match(frag.advice, /scenario/);
    // 已有该实体的 scenario 站页 → 不再出这条建议
    const withPage = memoryDoctor({ facts, standingPages: [{ recipe: { kind: 'scenario', entity: '用户', limit: 8 } }] });
    assert.equal(withPage.findings.some((f) => f.type === 'fragmented-entity'), false);
});

test('③ 候选池堆积：pending ≥ 阈值出建议（不静默吞，也不自动 accept）', () => {
    const cands = Array.from({ length: 25 }, (_, i) => ({ rowId: `C1-${i}`, status: 'pending', kind: 'fact' }));
    const res = memoryDoctor({ facts: [], candidates: cands });
    const stale = res.findings.find((f) => f.type === 'pending-stale');
    assert.ok(stale, '堆积被点名');
    assert.match(stale.detail, /25/);
    // 低于阈值不出
    const ok = memoryDoctor({ facts: [], candidates: cands.slice(0, 10) });
    assert.equal(ok.findings.some((f) => f.type === 'pending-stale'), false);
});

test('④ 站页预算：页多且行数高 → budget-bleed；健康度按条扣分有下限', () => {
    const pages = Array.from({ length: 5 }, (_, i) => ({ id: `PG${i}`, recipe: { kind: 'facts', limit: 50 } })); // 5 页 × 50 行
    const res = memoryDoctor({ facts: [], standingPages: pages, candidates: [], abstractions: [] });
    assert.ok(res.findings.some((f) => f.type === 'budget-bleed'));
    assert.ok(res.healthScore < 100 && res.healthScore >= 0);
    // 抽象失效堆积
    const brokenAbs = Array.from({ length: 4 }, (_, i) => ({ rowId: `A${i}`, broken: ['F1-0'] }));
    const res2 = memoryDoctor({ facts: [], candidates: [], abstractions: brokenAbs });
    assert.ok(res2.findings.some((f) => f.type === 'stale-abstractions'));
});

test('入参校验：null 直接抛（fail-closed 不静默当空账本）', () => {
    assert.throws(() => memoryDoctor(null), /对象/);
});
