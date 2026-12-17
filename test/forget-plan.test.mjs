// test/forget-plan.test.mjs — 配额制遗忘计划（v0.21.0，借鉴 MemoryBear 的 ForgetService）：
// 只出计划不落账——「若要收敛到 memoryLimit 该撤哪些行」（弱 ACT-R 激活优先），
// pinned / 枢纽实体（键数≥阈值）排除；执行走既有 forget（revoke 审计）通道。
// 锁三条纪律：
//   ① 只读：不写账本、不删行（物理删除仍只有 forget 一条路）；
//   ② 保护：pinned 永不进计划；实体保护阈值挡住枢纽实体；收不满如实报 overQuota；
//   ③ 确定性 + 缺省零变化：不传 memoryLimit = 只出体检不动手（plan 为空）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { forgetPlan, FORGET_PLAN_BATCH, ENTITY_PROTECTION_THRESHOLD } from '../lib/forget-plan.js';

const F = (entity, key, value, turn, extra = {}) => ({ rowId: `${entity}-${key}@${turn}`, entity, key, value, turn, ts: `t${turn}`, ...extra });

test('缺省（不传配额）= 只体检不动手：plan 为空、total 如实', () => {
    const facts = [F('用户', 'a', '1', 1), F('用户', 'b', '2', 1), F('团队', 'x', 'y', 1)];
    const r = forgetPlan(facts, { currentTurn: 100 });
    assert.deepEqual(r.plan, []);
    assert.equal(r.total, 3);
    assert.equal(r.overQuota, 0);
});

test('配额收敛：total=3 配到 1 → 撤 2 条（弱激活优先：久未访问的先走）', () => {
    const facts = [
        F('用户', 'a', '1', 1),           // 第 1 轮创建、很久没碰 → 弱
        F('用户', 'b', '2', 90),          // 第 90 轮才创建 → 强（当前 100 轮）
        F('团队', 'x', 'y', 1),
    ];
    const r = forgetPlan(facts, { currentTurn: 100, memoryLimit: 1 });
    assert.equal(r.plan.length, 2, '要撤 2 条才到配额');
    // 弱激活的排在前面：久未访问的行（turn=1 两条）先于 turn=90 的
    assert.ok(r.plan[0].turn < r.plan[1].turn || r.plan[0].activation <= r.plan[1].activation, '弱激活优先');
    assert.equal(r.remaining, 0, '三条全可撤 → 全撤后剩 0');
    // 部分保护时 remaining = 保护行数
    const facts2 = [...facts, F('铁律', 'x', 'y', 1, { pinned: true })];
    assert.equal(forgetPlan(facts2, { currentTurn: 100 }).remaining, 1, 'pinned 行撤不动 = 预期剩余');
});

test('pinned 永不进计划（即便它最弱）；收不满报 overQuota', () => {
    const facts = [
        F('用户', '铁律', '金额存整数分', 1, { pinned: true }),  // 最弱（最早创建）但 pinned
        F('用户', 'b', '2', 1),
        F('团队', 'x', 'y', 1),
    ];
    const r = forgetPlan(facts, { currentTurn: 100, memoryLimit: 1 });
    assert.ok(!r.plan.some((p) => p.key === '铁律'), 'pinned 不进计划');
    assert.equal(r.protected, 1, 'pinned 行被保护计数');
    assert.equal(r.overQuota, 0, 'limit=1 时 2 条可撤行恰好够撤，无 shortfall');
    // limit=0（想撤光）时：可撤 2 条撤了，pinned 撤不动 → shortfall=1 如实报
    const r0 = forgetPlan(facts, { currentTurn: 100, memoryLimit: 0 });
    assert.equal(r0.overQuota, 1, '撤光时保护行占了名额，撤不满如实报');
    assert.equal(r0.plan.length, 2, '可撤的 2 条都进计划了');
});

test('实体保护阈值：键数 ≥ 阈值的实体整实体不动', () => {
    const facts = [];
    for (let i = 0; i < ENTITY_PROTECTION_THRESHOLD; i += 1) {
        facts.push(F('用户', `k${i}`, `v${i}`, 1)); // 「用户」挂满阈值个键 = 枢纽
    }
    facts.push(F('临时', 'x', 'y', 1));
    const r = forgetPlan(facts, { currentTurn: 100, memoryLimit: 1, entityProtection: ENTITY_PROTECTION_THRESHOLD });
    assert.ok(!r.plan.some((p) => p.entity === '用户'), '枢纽实体的键不进计划');
    assert.ok(r.plan.some((p) => p.entity === '临时'), '非枢纽的可进');
    assert.equal(r.protected, ENTITY_PROTECTION_THRESHOLD);
    // entityProtection=0 = 不保护（显式关闭）
    const r2 = forgetPlan(facts, { currentTurn: 100, memoryLimit: 1, entityProtection: 0 });
    assert.equal(r2.protected, 0);
});

test('batchSize 截断 + 确定性排序（同激活按轮号新→旧、entity/key 稳定）', () => {
    const facts = [];
    for (let i = 0; i < FORGET_PLAN_BATCH + 5; i += 1) {
        facts.push(F(`e${i}`, 'k', 'v', 1)); // 全都同轮次同重要度 → 激活相同，走稳定排序
    }
    const r = forgetPlan(facts, { currentTurn: 100, memoryLimit: 0, batchSize: 7 });
    assert.equal(r.plan.length, 7, '一轮最多撤 batchSize 条');
    assert.equal(r.overQuota, FORGET_PLAN_BATCH + 5 - 7, '没撤完的如实报');
    const rAgain = forgetPlan(facts, { currentTurn: 100, memoryLimit: 0, batchSize: 7 });
    assert.deepEqual(r.plan, rAgain.plan, '确定性：两次同输入同输出');
});

test('空账本 / 非数组输入', () => {
    assert.deepEqual(forgetPlan([]).plan, []);
    assert.throws(() => forgetPlan(null), /必须是数组/);
});
