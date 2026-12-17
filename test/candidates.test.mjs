// test/candidates.test.mjs — 候选池计数（v0.26.0 P1 修复：全量计数 vs 截断展示）。
//
// 背景：pendingCandidates 默认 limit=20 是「展示截断」语义，但 dsh-entry 里
// `pendingCandidates(rows).length >= 40` 这类「池上限闸 / 上报计数」误用了它——
// .length 永远 ≤ 20，闸门永假。countPending 是全量计数（无截断），专供闸门与上报。

import test from 'node:test';
import assert from 'node:assert/strict';
import { pendingCandidates, countPending, addCandidates } from '../lib/candidates.js';

const P = (n, status = 'pending') => ({ id: `p${n}`, entity: 'e', key: `k${n}`, value: 'v', kind: 'fact', status, turn: n, ts: new Date(0).toISOString() });

test('countPending：全量计数不截断（闸门永假 bug 的根治）', () => {
    const rows = Array.from({ length: 50 }, (_, i) => P(i + 1));
    // pendingCandidates 截断 20（展示语义）——这正是 :726 永假闸的根因
    assert.equal(pendingCandidates(rows).length, 20);
    // countPending 全量：50 条 pending → 50
    assert.equal(countPending(rows), 50);
    // 非 pending 状态不计
    const mixed = [...rows.map((r) => ({ ...r, status: 'accepted' })), P(51)];
    assert.equal(countPending(mixed), 1);
    // 空 / 非数组 → 0
    assert.equal(countPending([]), 0);
    assert.equal(countPending(null), 0);
    assert.equal(countPending(undefined), 0);
});

test('countPending：闸门用例——池满即拒、未满放行', () => {
    const rows = Array.from({ length: 40 }, (_, i) => P(i + 1));
    assert.ok(countPending(rows) >= 40, '40 条 pending 应触发上限闸');
    const fewer = rows.slice(0, 39);
    assert.ok(countPending(fewer) < 40, '39 条不触发');
});

test('countPending：与 pendingCandidates 对账（pendingCandidates 是 countPending 的截断视图）', () => {
    const rows = Array.from({ length: 30 }, (_, i) => P(i + 1));
    const counted = countPending(rows);
    const shown = pendingCandidates(rows).length;
    assert.equal(shown, Math.min(counted, 20));
});

test('countPending：addCandidates 后的真实池计数（回归）', () => {
    const res = addCandidates([], [
        { kind: 'fact', entity: 'a', key: 'k1', value: 'v1', source: 'src', quote: 'k1 是 v1', trust: 'observed' },
        { kind: 'fact', entity: 'a', key: 'k2', value: 'v2', source: 'src', quote: 'k2 是 v2', trust: 'observed' },
    ], { turn: 1, now: new Date(0).toISOString() });
    assert.equal(countPending(res.rows), 2);
});
