// test/dup-gate-heal.test.mjs — v0.25.0 三内核（llm-wiki 范式词法版）：
//   P0 写侧近重复门控（dup-gate.js：值归一 + Jaccard，报告不拦）；
//   P1 heal 行动清单（heal-report.js：reconcile 三态 × 静默 × 使用率 → 每行一个动作）；
//   P2 supersedes 版本链（facts.js：跨轮改值显式指认被顶行 + versionChain/chainRowIds 行走器）。
// 纪律：纯函数、零模型；P2 只在被顶行带 rowId 时写字段（旧数据零漂移）；报告一律不拦不写。

import test from 'node:test';
import assert from 'node:assert/strict';
import { dupGate, valueSimilarity } from '../lib/dup-gate.js';
import { healReport } from '../lib/heal-report.js';
import { versionChain, chainRowIds } from '../lib/facts.js';

const F = (rowId, entity, key, value, turn, extra = {}) => ({ rowId, entity, key, value, turn, ...extra });

// ── P0 近重复门控 ──────────────────────────────────────────────────────
test('P0：同实体异键同值 = duplicate（头号腐蚀）；同键跳过（幂等/改值归 surfaceConflicts）', () => {
    const facts = [
        F('F1-0', '用户', 'env', 'EKS 双活', 3),
        F('F2-0', '用户', '部署环境', 'EKS 双活', 5),   // 异键同值（现行值）
        F('F4-0', '团队', 'env', 'EKS 双活', 4),         // 不同实体的同值合法，不拦
    ];
    const r = dupGate(facts, { entity: '用户', key: '新键', value: 'EKS 双活' });
    assert.equal(r.duplicates.length, 2, '两个异键同值（env/部署环境）都指出来');
    assert.ok(r.duplicates.every((d) => d.key !== '团队' && d.rowId !== 'F4-0'), '只跟同实体比（团队那行排除）');
    assert.ok(r.duplicates.every((d) => d.key !== '新键'), '异键（新键自身不在账本里）');
    // 同键查询：key='env' 时该键自身跳过（改值/幂等归 surfaceConflicts），异键部署环境仍报
    const r2 = dupGate(facts, { entity: '用户', key: 'env', value: 'EKS 双活' });
    assert.ok(!r2.duplicates.some((d) => d.key === 'env'), '同键跳过了（不属近重）');
    assert.ok(r2.duplicates.some((d) => d.key === '部署环境'), '异键照报');
});

test('P0：值 Jaccard 分档（≥near 近重 / [similar,near) 疑似相关 / 低分不报，自洽校验）', () => {
    const nearT = 0.85, simT = 0.5;
    const facts = [
        F('F1-0', '用户', 'a', '生产环境跑在 EKS 集群', 3),
        F('F2-0', '用户', 'b', '生产环境跑在 EKS', 4),
        F('F3-0', '用户', 'c', '中午吃面', 5),
    ];
    const qv = '生产环境跑在 EKS 集群版';
    const near = dupGate(facts, { entity: '用户', key: 'x', value: qv, nearThreshold: nearT, similarThreshold: simT });
    // 自洽：near.similar 里的行 = valueSimilarity 落在 [nearT, 1) 的现行异键
    for (const row of facts) {
        if (row.key === 'x') continue;
        const sc = valueSimilarity(qv, row.value);
        const inBand = sc >= nearT;
        assert.equal(near.similar.some((s) => s.rowId === row.rowId), inBand, `${row.rowId} sc=${sc}`);
    }
    assert.ok(near.similar.length > 0, '确有近重档（EKS 集群版 vs EKS 集群）');
    // 疑似相关：挑一个 Jaccard 落在 [simT, nearT) 的查询值
    const qv2 = '生产环境的回滚建在影子库';
    const rel = dupGate(facts, { entity: '用户', key: 'x', value: qv2, nearThreshold: nearT, similarThreshold: simT });
    for (const row of facts) {
        const sc = valueSimilarity(qv2, row.value);
        const inRel = sc >= simT && sc < nearT;
        assert.equal(rel.related.some((s) => s.rowId === row.rowId), inRel, `${row.rowId} sc=${sc}`);
    }
    // 确定性：同输入两次结果一致
    assert.deepEqual(dupGate(facts, { entity: '用户', key: 'x', value: qv, nearThreshold: nearT, similarThreshold: simT }).similar, near.similar);
});

test('P0：valueSimilarity 纯函数（空值/单字退化不炸）', () => {
    assert.equal(valueSimilarity('EKS 双活', 'eks 双活'), 1);
    assert.equal(valueSimilarity('', 'abc'), 0, '空值 = 0（不猜）');
    assert.equal(valueSimilarity('a', 'b'), 0, '单字无 bigram = 空集 = 0');
    assert.ok(valueSimilarity('部署环境', '部署方案') > 0 && valueSimilarity('部署环境', '部署方案') < 1);
});

// ── P1 heal 行动清单 ───────────────────────────────────────────────────
test('P1：supported 不进队列；superseded → forget；unverifiable 按静默/使用率分档', () => {
    const verdicts = [
        { rowId: 'F1-0', entity: '用户', key: 'env', value: 'ok', turn: 3, state: 'supported' },
        { rowId: 'F2-0', entity: '用户', key: 'env', value: 'old', turn: 1, state: 'superseded' },
        { rowId: 'F3-0', entity: '用户', key: 'env', value: '?', turn: 5, state: 'unverifiable' },
    ];
    const r = healReport({ verdicts, currentTurn: 9 });
    assert.equal(r.queue.length, 2, 'supported 不进「该干嘛」清单');
    assert.equal(r.queue.find((q) => q.rowId === 'F2-0').action, 'forget', '被顶旧值 = 可撤（排最后）');
    assert.equal(r.queue.find((q) => q.rowId === 'F3-0').action, 'reaffirm', '无静默信息 = 保守 reaffirm');
    assert.equal(r.queue[0].action, 'reaffirm', 'reaffirm（rank1）排在 forget（rank2）前');
    // 静默超窗 → re-revise
    const r2 = healReport({ verdicts, currentTurn: 9, quietRows: [{ rowId: 'F3-0', stale: true }] });
    assert.equal(r2.queue.find((q) => q.rowId === 'F3-0').action, 're-revise', '静默 + 核不上 = 撤旧重写');
    // 使用率为 0 → 同样 re-revise
    const r3 = healReport({ verdicts, currentTurn: 9, usage: [{ source: 'doc', attempts: 4, used: 0, rate: 0 }] });
    assert.equal(r3.queue.find((q) => q.rowId === 'F3-0').action, 're-revise', '没人用过 = 撤了没人疼');
    // 无 currentTurn = 只出保守判定（零变化口径）
    const r4 = healReport({ verdicts });
    assert.equal(r4.queue.find((q) => q.rowId === 'F3-0').action, 'reaffirm');
});

test('P1：counts 与 queue 对账（每行恰好计一次）', () => {
    const verdicts = [
        { rowId: 'A', entity: 'e', key: 'k', value: 'v', turn: 1, state: 'superseded' },
        { rowId: 'B', entity: 'e', key: 'k', value: 'v', turn: 2, state: 'unverifiable' },
        { rowId: 'C', entity: 'e', key: 'k', value: 'v', turn: 3, state: 'supported' },
    ];
    const r = healReport({ verdicts, currentTurn: 5 });
    assert.equal(r.counts.forget + r.counts.revise + r.counts.reaffirm, r.queue.length, '计数 = 队列行');
    assert.equal(r.counts.forget, 1);
    assert.equal(r.queue.filter((q) => q.rowId === 'C').length, 0, 'supported 不入队');
});

// ── P2 supersedes 版本链 ───────────────────────────────────────────────
test('P2：versionChain 沿 supersedes 走（新→旧）；旧数据无链 = 空断言不炸', () => {
    const facts = [
        F('F3-0', '用户', 'env', '双活', 5, { supersedes: 'F2-0' }),
        F('F2-0', '用户', 'env', 'EKS', 3, { supersedes: 'F1-0' }),
        F('F1-0', '用户', 'env', '自建', 1),
        // 旧数据（无 supersedes）：链走不到它（断链如实报 gaps）
        F('F0-0', '用户', 'env', '最旧', 0),
    ];
    const c = versionChain(facts, { entity: '用户', key: 'env' });
    assert.deepEqual(c.chain.map((x) => x.rowId), ['F3-0', 'F2-0', 'F1-0'], '显式链完整');
    assert.equal(c.chain[0].head, true, '链首 = 现行值');
    assert.equal(c.gaps, 0, '三段全显式指认 = 无断链');
    const ids = chainRowIds(facts, { entity: '用户', key: 'env' });
    assert.deepEqual(ids, ['F3-0', 'F2-0', 'F1-0'], '整链 id（forget chain 撤用）');
    // 旧数据无链：只有第 0 轮一行时，chain = 它自己（无 supersedes = 到链尾，不算断）
    const legacy = versionChain([F('F9-0', '用户', 'k2', 'v', 2)], { entity: '用户', key: 'k2' });
    assert.deepEqual(legacy.chain.map((x) => x.rowId), ['F9-0'], '无链数据 = 单行链');
    assert.equal(legacy.gaps, 0, '到链尾不算断');
    // 断链：supersedes 指到不存在的行 → gaps 如实报
    const broken = versionChain([F('F5-0', '用户', 'k3', 'v', 5, { supersedes: 'GHOST' })], { entity: '用户', key: 'k3' });
    assert.equal(broken.gaps, 1, '断链处如实报，不猜不补');
});
