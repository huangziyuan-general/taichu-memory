// test/handoff.test.mjs — 工作流交接协议（v0.19.0，借鉴 ai-memory 的 claim-once handoff）。
//
// 锁三条纪律：
//   ① 交接快照 = 账本确定性计算态（openPledges/overdue/atRisk/候选数），行构造零自由发挥；
//   ② claim-once 单向状态机：open → claimed，已领取的交接第二棒再 claim 直接抛（谁接了说得清）；
//   ③ 无主交接无审计：from / by 必填，缺省拒绝。

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHandoff, claimHandoff, pendingHandoffs, handoffDigest } from '../lib/handoff.js';

const NOW = '2026-12-15T00:00:00Z';

test('makeHandoff：快照段全可空（空交接合法 = 只声明「这件事在推进」），id 命名空间 H1…', () => {
    const { handoffs, added } = makeHandoff([], { from: 'agent-a', subject: '迁移压测' }, { turn: 5, now: NOW });
    assert.equal(added[0].id, 'H1');
    assert.equal(added[0].status, 'open');
    assert.deepEqual(added[0].openPledges, []);
    // 无主交接拒收
    assert.throws(() => makeHandoff([], { from: '', subject: 'x' }, { turn: 1, now: NOW }), /from 必填/);
    assert.throws(() => makeHandoff([], { from: 'a', subject: '' }, { turn: 1, now: NOW }), /subject 必填/);
    // 快照段：带全的计算态
    const full = makeHandoff([], {
        from: 'a', subject: '迁移',
        openPledges: [{ id: 'P1', subject: '系统', action: '压测', dueTurn: 9 }],
        overdue: [{ id: 'P2', dueTurn: 3 }],
        atRisk: [{ id: 'P1' }],
        pendingCandidates: 7,
    }, { turn: 5, now: NOW });
    assert.equal(full.added[0].pendingCandidates, 7);
});

test('红线②：claim-once 单向——第二棒不能抢第一棒的交接', () => {
    const { handoffs } = makeHandoff([], { from: 'agent-a', subject: '迁移压测', summary: '脚本写了，压测没跑' }, { turn: 5, now: NOW });
    const c1 = claimHandoff(handoffs, 'H1', { by: 'agent-b', turn: 6, now: NOW });
    assert.equal(c1.row.status, 'claimed');
    assert.equal(c1.row.claimedBy, 'agent-b');
    // 第二棒再 claim = 抛（不静默，谁接了必须说得清）
    assert.throws(() => claimHandoff(c1.handoffs, 'H1', { by: 'agent-c', turn: 7, now: NOW }), /已被「agent-b」/);
    // 已领取的不再进 pending 榜
    assert.deepEqual(pendingHandoffs(c1.handoffs), []);
    assert.throws(() => claimHandoff(c1.handoffs, 'H99', { by: 'a', turn: 7, now: NOW }), /交接不存在/);
    // 缺 by 拒收
    assert.throws(() => claimHandoff(handoffs, 'H1', { by: '', turn: 7, now: NOW }), /by 必填/);
});

test('pendingHandoffs + handoffDigest：未领取的交接是下一棒开工前的置顶榜（视图非事实标注）', () => {
    const { handoffs } = makeHandoff([], {
        from: 'agent-a', subject: '迁移压测', summary: '压测脚本就绪，等扩容后灌流量',
        openPledges: [{ id: 'P1', action: '扩容' }],
        overdue: [{ id: 'P2', dueTurn: 3 }],
        atRisk: [{ id: 'P1' }],
        pendingCandidates: 3,
    }, { turn: 5, now: NOW });
    assert.equal(pendingHandoffs(handoffs).length, 1);
    const digest = handoffDigest(handoffs[0]);
    assert.match(digest[0], /H1/);
    assert.match(digest.join('|'), /超期 P2/);
    assert.match(digest.join('|'), /at_risk P1/);
    assert.match(digest.join('|'), /候选池待确认 3 条/);
});
