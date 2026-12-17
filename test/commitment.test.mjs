// test/commitment.test.mjs — v0.26.0 P1：承诺程度轴（cairn claim-qualification 词法版）。
// 纪律：纯函数；旧数据无 commitment = adopted（零漂移）；rejected 留痕不删、只摘注入面。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    COMMITMENTS, normalizeCommitment, commitmentOf, isCurrentClaim, filterRejectedClaims,
    applyFactUpdates, factsDigest,
} from '../lib/facts.js';
import { addCandidates } from '../lib/candidates.js';

const NOW = new Date().toISOString();

test('COMMITMENTS 词表 + normalizeCommitment 白名单（脏值报错不猜）', () => {
    assert.deepEqual(COMMITMENTS, ['adopted', 'considered', 'rejected']);
    assert.equal(normalizeCommitment('considered'), 'considered');
    assert.equal(normalizeCommitment('rejected'), 'rejected');
    assert.equal(normalizeCommitment(undefined), undefined, '缺省不写字段（旧数据零漂移）');
    assert.throws(() => normalizeCommitment('maybe'), /只认/, '词表外脏值 fail-closed');
});

test('commitmentOf：旧行无字段 = adopted（缺省行为不变）', () => {
    assert.equal(commitmentOf({}), 'adopted');
    assert.equal(commitmentOf({ commitment: 'considered' }), 'considered');
    assert.equal(commitmentOf({ commitment: 'rejected' }), 'rejected');
    assert.equal(commitmentOf({ commitment: 'nonsense' }), 'adopted', '脏值不降档不升档 = 按缺省');
});

test('applyFactUpdates：显式 commitment 才落字段（缺省不打）', () => {
    const { added } = applyFactUpdates([], [
        { entity: '用户', key: 'env', value: 'EKS', evidence: { kind: 'asserted', source: 'user' }, commitment: 'considered' },
        { entity: '用户', key: 'region', value: 'ap1', evidence: { kind: 'asserted', source: 'user' } },
    ], { turn: 1, now: NOW });
    assert.equal(added[0].commitment, 'considered', '显式字段落账');
    assert.equal(added[1].commitment, undefined, '缺省不打字段（旧数据同形）');
    assert.throws(() => applyFactUpdates([], [{ entity: 'a', key: 'b', value: 'v', evidence: { kind: 'asserted', source: 's' }, commitment: 'maybe' }], { turn: 1, now: NOW }), /只认/);
});

test('filterRejectedClaims：rejected 摘出、旧数据恒等（零变化）', () => {
    const rows = [
        { entity: '用户', key: 'env', value: 'EKS', turn: 1 },
        { entity: '用户', key: 'env', value: 'TKE', turn: 2, commitment: 'rejected' },
        { entity: '用户', key: 'region', value: 'ap1', turn: 1 },
    ];
    const kept = filterRejectedClaims(rows);
    assert.equal(kept.length, 2, 'rejected 行摘出');
    assert.ok(!kept.some((r) => r.commitment === 'rejected'));
    // 旧数据（全无字段）= 恒等映射
    assert.equal(filterRejectedClaims(rows.filter((r) => r.commitment === undefined)).length, 2);
});

test('factsDigest：considered 标「·仅考虑」、rejected 现行值不进注入面、旧数据零漂移', () => {
    // 裸账本行（每键一行 = 各自现行值），隔离验证承诺轴对 digest 的三档影响
    const facts = [
        { entity: '用户', key: 'env', value: 'TKE', turn: 2, commitment: 'rejected', evidence: { kind: 'asserted', source: 'user' } },
        { entity: '用户', key: 'region', value: 'ACK', turn: 2, commitment: 'considered', evidence: { kind: 'asserted', source: 'user' } },
        { entity: '用户', key: 'legacy', value: 'EKS', turn: 1, evidence: { kind: 'asserted', source: 'user' } }, // 无 commitment = 旧数据
    ];
    const lines = factsDigest(facts, {});
    assert.ok(lines.some((l) => l.includes('region') && l.includes('仅考虑')), 'considered 现行值带「·仅考虑」标注');
    assert.ok(!lines.some((l) => l.includes('TKE')), 'rejected 现行值摘出（否决不再当现行主张注入）');
    assert.ok(lines.some((l) => l.includes('legacy') && l.includes('EKS')), '旧数据（无字段）照常进 digest');
    // 旧数据渲染一字不变（无 ·仅考虑 / 无摘出）
    const legacy = factsDigest([facts[2]], {});
    assert.equal(legacy[0], '用户·legacy: EKS（第1轮起·人工）', '旧数据渲染零漂移');
});

test('addCandidates：commitment 显式透传（与 trust 同纪律，缺省不打）', () => {
    const { added } = addCandidates([], [
        { kind: 'fact', entity: '用户', key: 'env', value: 'EKS', source: '会话', quote: '环境是 EKS 双活', commitment: 'considered' },
        { kind: 'fact', entity: '用户', key: 'region', value: 'ap1', source: '会话', quote: '区域在 ap1' },
    ], { turn: 1, now: NOW });
    assert.equal(added[0].commitment, 'considered', '显式落候选行');
    assert.equal(added[1].commitment, undefined, '缺省不打');
    // 脏值在归一层拒收（白名单 fail-closed）
    assert.throws(() => addCandidates([], [{ kind: 'fact', entity: 'a', key: 'b', value: 'v', source: 's', quote: '原文引文够长', commitment: 'maybe' }], { turn: 1, now: NOW }), /只认/);
});
