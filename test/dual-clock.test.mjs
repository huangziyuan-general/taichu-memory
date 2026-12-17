// test/dual-clock.test.mjs — 双时钟 + 有效区间（v0.22.0，借鉴 sleep 的 ts/event_at + Zep bi-temporal valid 区间）：
//   B：fact 加可选 eventAt（记录明说了「事情发生在第 N 轮」才写；缺省不写，旧数据零漂移）。
//     现行值/新旧裁决按**事件时**排——补录「上周定的」不会被当成「今天的新断言」。
//   K：fact 加可选 validUntil（显式失效轮号；失效不删——as-of 重放仍可见，读侧可标「已过期」）。
// 锁三条纪律：只写显式字段（零漂移）；矛盾裁决 eventAt 优先、缺钟保守排前；isExpired 纯判定不删行。

import test from 'node:test';
import assert from 'node:assert/strict';
import { applyFactUpdates, eventClockOf, eventNotLater, adjudicateByEvent, isExpired } from '../lib/facts.js';

const now = '2026-01-01T00:00:00Z';
const EV = { source: 'doc', quote: '原文一句，用于证据闸' };

test('eventAt/validUntil 只写显式字段（缺省零漂移）', () => {
    const r = applyFactUpdates([], [
        { entity: '用户', key: 'a', value: '1', evidence: EV },
        { entity: '用户', key: 'b', value: '2', eventAt: 3, evidence: EV },
        { entity: '用户', key: 'c', value: '3', validUntil: 50, evidence: EV },
    ], { turn: 1, now });
    assert.equal(r.added[0].eventAt, undefined, '未给 eventAt 不写字段');
    assert.equal(r.added[0].validUntil, undefined, '未给 validUntil 不写字段');
    assert.equal(r.added[1].eventAt, 3);
    assert.equal(r.added[2].validUntil, 50);
});

test('eventClockOf：eventAt 优先、缺失退回 turn、双缺 = undefined', () => {
    assert.equal(eventClockOf({ turn: 5, eventAt: 2 }), 2, '事件时优先于记录时');
    assert.equal(eventClockOf({ turn: 5 }), 5, '缺 eventAt 退回记录时');
    assert.equal(eventClockOf({ eventAt: 2 }), 2);
    assert.equal(eventClockOf({}), undefined);
    assert.equal(eventClockOf(null), undefined);
});

test('adjudicateByEvent：谁描述更旧的状态（event_at 指名旧的一方）', () => {
    const oldState = { entity: 'x', key: 'k', value: 'TKE', turn: 9, eventAt: 2 }; // 第9轮补录第2轮的状态
    const newState = { entity: 'x', key: 'k', value: 'EKS', turn: 5, eventAt: 4 };
    // 记录时补录行更新（turn 9 > 5），但事件时它描述的是更旧的状态
    assert.equal(adjudicateByEvent(oldState, newState), 'a', '按事件时：补录行描述的是旧状态');
    assert.equal(adjudicateByEvent(newState, oldState), 'b');
    assert.equal(adjudicateByEvent({ turn: 1 }, { turn: 1 }), 'simultaneous');
    assert.equal(adjudicateByEvent({}, {}), 'unknown', '双钟都缺 = 无从比（不猜）');
    assert.equal(eventNotLater({ turn: 1 }, { turn: 5 }), true, '缺钟的保守排前（不当最新）');
});

test('isExpired：validUntil 早于当前时点 = 已过期（纯判定，不删行）', () => {
    const row = { entity: 'x', key: 'k', value: 'v', turn: 1, validUntil: 50 };
    assert.equal(isExpired(row, 49), false);
    assert.equal(isExpired(row, 50), true, '到失效轮 = 已过期');
    assert.equal(isExpired(row, 80), true);
    // 无 validUntil / 无 currentTurn = false（零变化）
    assert.equal(isExpired({ entity: 'x', key: 'k', value: 'v', turn: 1 }, 80), false);
    assert.equal(isExpired(row, null), false);
});

test('补录旧状态不被当成新断言（事件时排序贯穿 applyFactUpdates 的读侧）', () => {
    // 第 1 轮写 TKE；第 9 轮补录「其实第 2 轮时是 EKS」（eventAt=2 描述更早状态）
    let r = applyFactUpdates([], [
        { entity: '用户', key: 'env', value: 'TKE', eventAt: 1, evidence: EV },
    ], { turn: 1, now });
    r = applyFactUpdates(r.facts, [
        { entity: '用户', key: 'env', value: 'EKS', eventAt: 2, evidence: EV },
    ], { turn: 9, now });
    const rows = r.facts;
    const tke = rows.find((f) => f.value === 'TKE');
    const eks = rows.find((f) => f.value === 'EKS');
    // 事件时上 EKS（第2轮状态）比 TKE 补录（记录第1轮）晚 → TKE 描述的是更早的状态
    assert.equal(adjudicateByEvent(tke, eks), 'a', 'TKE 描述的是更旧状态（按 eventAt，不是按 turn 记录时）');
    assert.equal(eventNotLater(tke, eks), true);
});
