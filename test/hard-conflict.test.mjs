// test/hard-conflict.test.mjs — 硬约束 + 写前冲突显形（v0.21.0）：
//   ⑦ hard（Trail-code always-follow）：跨轮覆盖 hard 事实必须带 ≥4 字 overrideNote，
//      不悄悄绕；同锚改值拒绝纪律 hard 不豁免；hard 可后补（不改值只升级标记）。
//   ⑧⑨ surfaceConflicts（engram conflict surfacing + Trail trail check）：纯读扫账本，
//      端出「本提案会顶掉的现行事实」+「同实体相关事实」，带 who/when/why（origin/note/turn/hard）。
// 锁三条纪律：只显形不裁决（surfaceConflicts 不写账）；缺省零变化（不传 hard/pinned 旧数据零漂移）；
// 审计留痕（hardOverride 固化「谁盖掉的 hard、第几轮、为什么」）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { applyFactUpdates, surfaceConflicts, latestFactRows } from '../lib/facts.js';

const now = '2026-01-01T00:00:00Z';
const EV = { source: 'doc', quote: '部署环境就是 EKS，灰度后再切全量' };

test('⑦ 覆盖 hard 事实：不带 overrideNote → 进 conflicts 拒收；带 ≥4 字 → 落账 + 审计', () => {
    // 第 1 轮落一条 hard 铁律
    let r = applyFactUpdates([], [{ entity: '用户', key: '金额单位', value: '整数分', hard: true, evidence: EV, note: '财务铁律' }], { turn: 1, now });
    assert.equal(r.added[0].hard, true, 'hard 位落进事实行');
    // 第 5 轮跨轮覆盖、不给理由 → 被拒（进 conflicts，不加行）
    r = applyFactUpdates(r.facts, [{ entity: '用户', key: '金额单位', value: '元', evidence: EV }], { turn: 5, now });
    assert.equal(r.added.length, 0, '无理由覆盖 hard 被拒');
    assert.equal(r.conflicts.length, 1);
    assert.match(r.conflicts[0].reason, /硬约束/);
    // 带 overrideNote → 放行，且行上固化 hardOverride 审计
    r = applyFactUpdates(r.facts, [{ entity: '用户', key: '金额单位', value: '元', evidence: EV, overrideNote: '财务新规：2026 起全部用元存储' }], { turn: 5, now });
    assert.equal(r.added.length, 1, '带理由放行');
    assert.deepEqual(r.added[0].hardOverride, { of: 1, note: '财务新规：2026 起全部用元存储' });
    // 同锚改值拒绝纪律：hard 不豁免
    const sameTurn = applyFactUpdates(r.facts, [{ entity: '用户', key: '金额单位', value: '分', evidence: EV, overrideNote: '同锚乱改' }], { turn: 5, now });
    assert.equal(sameTurn.added.length, 0, '同锚改值仍拒');
});

test('⑦ hard 可后补：不改值、只给现行事实打 hard 标记（同值升级不静默跳过）', () => {
    let r = applyFactUpdates([], [{ entity: '用户', key: '时区', value: 'UTC+8', evidence: EV }], { turn: 1, now });
    assert.equal(r.added[0].hard, undefined, '缺省不写 hard 字段（旧数据零漂移）');
    r = applyFactUpdates(r.facts, [{ entity: '用户', key: '时区', value: 'UTC+8', hard: true, evidence: EV }], { turn: 2, now });
    assert.equal(r.added.length, 1, '同值升级 hard 标记成功');
    assert.equal(r.added[0].hard, true);
    // 再写一遍同值同标记 = 真幂等（不重复）
    r = applyFactUpdates(r.facts, [{ entity: '用户', key: '时区', value: 'UTC+8', hard: true, evidence: EV }], { turn: 3, now });
    assert.equal(r.added.length, 0, '已 hard 再标 hard = 幂等跳过');
});

test('⑦ pinned 位落账 + 缺省零漂移', () => {
    const r = applyFactUpdates([], [
        { entity: '用户', key: '昵称', value: '仙尊', pinned: true, evidence: EV },
        { entity: '用户', key: '手机号', value: '000', evidence: EV },
    ], { turn: 1, now });
    assert.equal(r.added[0].pinned, true);
    assert.equal(r.added[1].pinned, undefined, '不传 pinned 不写字段');
});

test('⑧⑨ surfaceConflicts：顶掉现行行的算冲突、同实体/同键其他行算相关（带 who/when/why）', () => {
    let r = applyFactUpdates([], [
        { entity: '用户', key: '部署环境', value: 'TKE', importance: 90, origin: 'user', note: '五月定的', evidence: EV },
        { entity: '用户', key: '回滚策略', value: '影子库', evidence: EV },
        { entity: '团队', key: '部署环境', value: 'EKS', turn: 1, evidence: EV },
    ].map((u) => u), { turn: 1, now });
    const facts = r.facts;
    const s = surfaceConflicts(facts, { entity: '用户', key: '部署环境', value: 'ACK' });
    // ① 冲突：同键现行值 TKE ≠ ACK → 端出来，带 who/when/why
    assert.equal(s.conflicts.length, 1);
    assert.equal(s.conflicts[0].value, 'TKE');
    assert.equal(s.conflicts[0].origin, 'user');
    assert.equal(s.conflicts[0].note, '五月定的');
    assert.equal(s.conflicts[0].turn, 1);
    assert.equal(s.conflicts[0].importance, 90);
    // ② 相关：同实体「用户」的其他键 + 同键的其他实体
    const relatedKeys = new Set(s.related.map((x) => `${x.entity}·${x.key}`));
    assert.ok(relatedKeys.has('用户·回滚策略'), '同实体其他键');
    assert.ok(relatedKeys.has('团队·部署环境'), '同键其他实体');
    assert.ok(!relatedKeys.has('用户·部署环境'), '本体不算相关（它进 conflicts）');
});

test('⑧⑨ surfaceConflicts：同值幂等不算冲突；hard/pinned 标记随冲突端出', () => {
    const facts = [
        { entity: '用户', key: 'a', value: '1', turn: 1, ts: now },
        { entity: '用户', key: 'b', value: '2', turn: 1, ts: now, hard: true, pinned: true },
    ];
    const same = surfaceConflicts(facts, { entity: '用户', key: 'a', value: '1' });
    assert.equal(same.conflicts.length, 0, '同值 = 幂等，不报冲突');
    const hardS = surfaceConflicts(facts, { entity: '用户', key: 'b', value: '3' });
    assert.equal(hardS.conflicts[0].hard, true);
    assert.equal(hardS.conflicts[0].pinned, true);
});

test('⑧⑨ 缺省零变化 + 坏输入 fail-closed', () => {
    assert.deepEqual(surfaceConflicts([], { entity: 'x', key: 'y', value: 'z' }), { conflicts: [], related: [] });
    assert.throws(() => surfaceConflicts([], { key: 'y', value: 'z' }), /entity/);
    assert.throws(() => surfaceConflicts([], { entity: 'x', value: 'z' }), /key/);
});

test('latestFactRows 对账：surfaceConflicts 取的是时间线最新值（不是数组尾）', () => {
    // 补录第 1 轮旧值放在数组尾——surfaceConflicts 仍应以第 3 轮为现行
    const facts = [
        { entity: '用户', key: 'env', value: 'v3', turn: 3, ts: now },
        { entity: '用户', key: 'env', value: 'v1', turn: 1, ts: now },
    ];
    const s = surfaceConflicts(facts, { entity: '用户', key: 'env', value: 'v4' });
    assert.equal(s.conflicts.length, 1);
    assert.equal(s.conflicts[0].turn, 3, '现行 = 时间线最新（第 3 轮），不是数组尾的补录行');
});
