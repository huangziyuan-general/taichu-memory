// test/bind-evidence.test.mjs — 确定性证据绑定（零模型拟稿，sleeptime 触发器用，v0.18.0）。
//
// 锁三条纪律：
//   ① 只绑已落账的引文：evidence 全部来自 covers 行的 quote 类证据，模型/调用方
//      没有机会新造一行引文；
//   ② covers 不许扩大/缩窄：绑出的 evidence 严格对应候选自己的 covers；
//   ③ 无引文不背书：covers 行全是 asserted（无引文）的候选被跳过，留给人裁决。

import test from 'node:test';
import assert from 'node:assert/strict';
import { consolidationCandidates, bindConsolidationEvidence, applyAbstractions } from '../lib/consolidate.js';

const NOW = '2026-12-14T00:00:00Z';
// 同一键改值 3 次（触发 pattern 候选），带 quote 证据
const facts = [
    { entity: '用户', key: '部署环境', value: 'TKE', turn: 1, rowId: 'F1-0', evidence: { kind: 'quote', source: '会话s1', quote: '先用 TKE 集群顶着' } },
    { entity: '用户', key: '部署环境', value: 'ACK', turn: 2, rowId: 'F2-0', evidence: { kind: 'quote', source: '会话s2', quote: '成本算下来还是 ACK 划算' } },
    { entity: '用户', key: '部署环境', value: 'EKS', turn: 3, rowId: 'F3-0', evidence: { kind: 'quote', source: '会话s3', quote: '最终定成 EKS，不再折腾' } },
    // asserted 键（无引文，单独一组）
    { entity: '系统', key: '副本数', value: '8', turn: 1, rowId: 'F4-0', evidence: { kind: 'asserted', source: '人工录入' } },
    { entity: '系统', key: '副本数', value: '12', turn: 2, rowId: 'F5-0', evidence: { kind: 'asserted', source: '人工录入' } },
    { entity: '系统', key: '副本数', value: '16', turn: 3, rowId: 'F6-0', evidence: { kind: 'asserted', source: '人工录入' } },
];

test('①②：绑定产物 = applyAbstractions 可直接落账的输入（covers/evidence 全来自已落账行）', () => {
    const cands = consolidationCandidates({ facts, limit: 10 });
    assert.ok(cands.length >= 1, '同键改值 3 次应出 pattern 候选');
    const bound = bindConsolidationEvidence(cands, facts);
    // 部署环境候选（有引文）应被绑定
    const pattern = bound.find((b) => b.entity === '用户' && b.kind === 'pattern');
    assert.ok(pattern, '有引文的候选被绑定');
    assert.deepEqual(pattern.covers, cands.find((c) => c.entity === '用户').covers);
    assert.ok(pattern.evidence.length > 0, 'evidence 非空');
    for (const e of pattern.evidence) {
        // 每条引文都必须在 facts 里逐字找得到（不新造）
        const src = facts.find((f) => f.evidence?.source === e.source);
        assert.ok(src, `引文来源 ${e.source} 必须已落账`);
        assert.equal(e.quote, src.evidence.quote);
    }
    // 落账走完整闸：covers 已落账、无未来前提 → 接受
    const res = applyAbstractions([], bound, { turn: 4, now: NOW, facts });
    assert.equal(res.rejected.length, 0, JSON.stringify(res.rejected));
    assert.ok(res.added.length >= 1);
});

test('③：covers 全 asserted（无引文）的候选被跳过——无出处归纳不背书', () => {
    const cands = consolidationCandidates({ facts, limit: 10 });
    const bound = bindConsolidationEvidence(cands, facts);
    // 系统·副本数 候选（全 asserted 行）不应被绑定
    assert.ok(!bound.some((b) => b.entity === '系统'), '全 asserted 候选被跳过');
    assert.ok(bound.every((b) => b.evidence.length > 0), '绑出的每条都有引文');
});

test('输入校验：候选非数组直接抛（不猜不静默）', () => {
    assert.throws(() => bindConsolidationEvidence(null, facts), /candidates 必须是数组/);
});
