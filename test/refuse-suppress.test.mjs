// test/refuse-suppress.test.mjs — 候选池拒绝封锁（v0.22.0，借鉴 sleep 的 refused_collision）：
// 人拒过的候选内容，自动抽取再捞一遍**不再回流**（被拒是判断不是队列条目）。
// 锁三条纪律：
//   ① 同内容 rejected 在池里 → 同内容新提案不入池，suppressed 如实上报（谁挡的/匹配了哪条）；
//   ② 内容变化 = 新事实（sameProposal 严格比对，值改一字符 → 正常入池）；
//   ③ suppressRejected=false = 老行为（同内容可再入池，零变化开关）；pending 去重不受影响。

import test from 'node:test';
import assert from 'node:assert/strict';
import { addCandidates, decideCandidate, pendingCandidates } from '../lib/candidates.js';
import { capTrust } from '../lib/trust.js';

const P = (entity, key, value, extra = {}) => ({ kind: 'fact', entity, key, value, source: 'doc', quote: `原文：${value}`, ...extra });

test('被拒内容不回流：reject 后同内容提案 → suppressed（不入池，如实上报）', () => {
    // 第 1 轮：提案 C1 pending → 人 reject（留下审计行）
    let r = addCandidates([], [P('用户', '部署环境', 'EKS')], { turn: 1, now: 't1' });
    assert.equal(r.added.length, 1);
    const rowId = r.added[0].rowId;
    r = decideCandidate(r.rows, rowId, { status: 'rejected', turn: 2, now: 't2', by: 'user' });
    // 第 3 轮：自动抽取把同一句再捞一遍（同 entity/key/value）→ 被封锁
    const again = addCandidates(r.rows, [P('用户', '部署环境', 'EKS')], { turn: 3, now: 't3' });
    assert.equal(again.added.length, 0, '同内容被拒后不再入池');
    assert.equal(again.suppressed.length, 1);
    assert.equal(again.suppressedCount, 1);
    assert.equal(again.suppressed[0].matchedRowId, rowId, '如实指向拒掉它的那条审计行');
    assert.match(again.suppressed[0].reason, /被拒是判断/);
    // pending 里没有它
    assert.equal(pendingCandidates(again.rows).length, 0);
});

test('内容变化 = 新事实：值改一字符 → 正常入池（封锁只挡「同样的话」）', () => {
    let r = addCandidates([], [P('用户', '部署环境', 'EKS')], { turn: 1, now: 't1' });
    const rowId = r.added[0].rowId;
    r = decideCandidate(r.rows, rowId, { status: 'rejected', turn: 2, now: 't2' });
    const newFact = addCandidates(r.rows, [P('用户', '部署环境', 'K8s 自建')], { turn: 3, now: 't3' });
    assert.equal(newFact.added.length, 1, '不同值 = 新事实，不被封锁');
    assert.equal(newFact.suppressed.length, 0);
});

test('suppressRejected=false = 老行为（同内容可再入池，零变化开关）', () => {
    let r = addCandidates([], [P('用户', 'x', '1')], { turn: 1, now: 't1' });
    const rowId = r.added[0].rowId;
    r = decideCandidate(r.rows, rowId, { status: 'rejected', turn: 2, now: 't2' });
    const legacy = addCandidates(r.rows, [P('用户', 'x', '1')], { turn: 3, now: 't3', suppressRejected: false });
    assert.equal(legacy.added.length, 1, '关掉封锁 = 旧语义');
    assert.equal(legacy.suppressed.length, 0, '关掉封锁 = 不产 suppressed 记录');
});

test('pending 去重不受封锁影响（同内容已有 pending = skipped，不是 suppressed）', () => {
    let r = addCandidates([], [P('用户', 'y', '2')], { turn: 1, now: 't1' });
    const dup = addCandidates(r.rows, [P('用户', 'y', '2')], { turn: 2, now: 't2' });
    assert.equal(dup.skipped, 1);
    assert.equal(dup.suppressed.length, 0);
});

test('accepted 的行不构成封锁（只 rejected 是判断；accept 后同内容再提 = pending 去重路径）', () => {
    let r = addCandidates([], [P('用户', 'z', '3')], { turn: 1, now: 't1' });
    const rowId = r.added[0].rowId;
    r = decideCandidate(r.rows, rowId, { status: 'accepted', turn: 2, now: 't2' });
    const again = addCandidates(r.rows, [P('用户', 'z', '3')], { turn: 3, now: 't3' });
    assert.equal(again.suppressed.length, 0, 'accepted 不封锁');
    // 同内容 accepted 行在池里 ≠ pending 去重（pending 只比对 pending 行）→ 可再入池
    assert.equal(again.added.length, 1);
});

test('A 信任封顶落在候选池：autoPropose 用 capTrust 打 trust，addCandidates 原样透传进池', () => {
    // 上游（autoPropose）对 agent 出处请求 verified → 封顶 observed
    const capped = capTrust('agent', 'verified');
    assert.equal(capped.trust, 'observed');
    const r = addCandidates([], [P('用户', 'k', 'v', { origin: 'agent', trust: capped.trust })], { turn: 1, now: 't1' });
    assert.equal(r.added[0].trust, 'observed', '候选行带封顶后的 trust（不静默降，如实搬运）');
    assert.equal(r.added[0].origin, 'agent');
    // 未打 trust 的候选 = 不写字段（零漂移）
    const r2 = addCandidates([], [P('用户', 'k2', 'v2')], { turn: 1, now: 't1' });
    assert.equal(r2.added[0].trust, undefined, '未请求 trust 不写字段');
});
