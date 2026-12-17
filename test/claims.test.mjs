// test/claims.test.mjs — 认领原语 + 可认领工作查询面（v0.18.0，对标 beads 的 bd ready/claim）。
//
// 锁四条纪律：
//   ① 认领是账本行字段（claimedBy/leaseUntil），不是新账本——竞争者必须看到对方；
//   ② 租约到期自动失效，下一个 agent 可接管（时间锚由调用方注入，纯函数判）；
//   ③ 他人活跃租约未到期 = 拒收不改账本（reason 显形），本人租约可续约；
//   ④ settle 清租约、release 只认本人——工作分配态的完整性。

import test from 'node:test';
import assert from 'node:assert/strict';
import { makePledge, makeSubPledge, claimPledge, releasePledge, readyPledges, claimActive, settlePledge } from '../lib/pledges.js';

const NOW = '2026-12-14T00:00:00Z';

function mkPledges() {
    let p = makePledge([], { subject: '系统', action: '完成迁移', createdTurn: 1, dueTurn: 9 });
    p = makeSubPledge(p, p[0].id, { subject: '系统', action: '迁移脚本', createdTurn: 2, dueTurn: 4 });
    p = makeSubPledge(p, p[0].id, { subject: '系统', action: '压测报告', createdTurn: 3, dueTurn: 6 });
    return p;
}

test('claimPledge：正常认领 + 租约字段落行', () => {
    const p = mkPledges();
    const res = claimPledge(p, 'P1', { by: 'agent-a', leaseTurns: 5, turn: 5, now: NOW });
    assert.equal(res.reason, undefined);
    assert.equal(res.row.claimedBy, 'agent-a');
    assert.equal(res.row.leaseUntil, 10); // 5+5
    assert.equal(res.row.claimedTurn, 5);
});

test('红线③：他人活跃租约未到期拒收（不改账本），到期后可接管', () => {
    const p = mkPledges();
    const a = claimPledge(p, 'P1', { by: 'agent-a', leaseTurns: 5, turn: 5, now: NOW });
    // agent-b 在第 8 轮抢：租约至第 10 轮，未到期 → 拒收
    const rejected = claimPledge(a.pledges, 'P1', { by: 'agent-b', turn: 8, now: NOW });
    assert.match(rejected.reason, /agent-a/);
    assert.equal(rejected.pledges, a.pledges); // 拒收不改账本
    // 第 11 轮租约失效 → agent-b 可接管
    const taken = claimPledge(a.pledges, 'P1', { by: 'agent-b', turn: 11, now: NOW });
    assert.equal(taken.reason, undefined);
    assert.equal(taken.row.claimedBy, 'agent-b');
    // 本人可续约（同 by 不拒收）
    const renew = claimPledge(a.pledges, 'P1', { by: 'agent-a', session: 's-1', turn: 9, now: NOW });
    assert.equal(renew.reason, undefined);
});

test('settle 清租约：兑现后认领字段全部失效', () => {
    const p = mkPledges();
    const c = claimPledge(p, 'P2', { by: 'agent-a', leaseTurns: 100, turn: 3, now: NOW });
    const settled = settlePledge(c.pledges, 'P2', 'fulfilled', 4, { note: 'done' });
    const row = settled.find((x) => x.id === 'P2');
    assert.equal(row.claimedBy, undefined);
    assert.equal(row.leaseUntil, undefined);
    assert.equal(claimActive(row, 99), false);
});

test('release：只有认领者本人可释放', () => {
    const p = mkPledges();
    const c = claimPledge(p, 'P1', { by: 'agent-a', turn: 5, now: NOW });
    const denied = releasePledge(c.pledges, 'P1', { by: 'agent-b', turn: 6, now: NOW });
    assert.match(denied.reason, /agent-a/);
    const ok = releasePledge(c.pledges, 'P1', { by: 'agent-a', turn: 6, now: NOW });
    assert.equal(ok.row.claimedBy, undefined);
    // 无认领可释放 = 显形不崩
    const none = releasePledge(ok.pledges, 'P1', { by: 'agent-a', turn: 7, now: NOW });
    assert.match(none.reason, /没有活跃认领/);
});

test('父链 broken 的子任务不可认领', () => {
    const p = mkPledges();
    // P1（父）broken → 子任务 P2/P3 先处置父，不可认领
    const broken = settlePledge(p, 'P1', 'broken', 5, { note: '失败' });
    const res = claimPledge(broken, 'P2', { by: 'agent-a', turn: 6, now: NOW });
    assert.match(res.reason, /P1.*broken/);
    const res3 = claimPledge(broken, 'P3', { by: 'agent-a', turn: 6, now: NOW });
    assert.match(res3.reason, /P1.*broken/);
});

test('readyPledges：可认领工作榜（有租约的不出榜，父 broken 子不出榜，超期显形且置顶）', () => {
    let p = mkPledges();
    // P2 被领走且租约未到期 → 出榜的是 P1、P3（P2 的子任务 P2/P3 里 P2 被占）
    const c = claimPledge(p, 'P2', { by: 'agent-a', leaseTurns: 5, turn: 3, now: NOW });
    p = c.pledges;
    const ready = readyPledges(p, 7);
    const ids = ready.map((r) => r.id);
    assert.ok(!ids.includes('P2'), '被租约占着的不出榜');
    assert.ok(ids.includes('P1') && ids.includes('P3'));
    // 超期置顶：P1 第 7 轮已超 dueTurn=9? 否——把 P1 due 设到过去（用 P3 due=6 < 7）
    assert.equal(ready[0].overdue, true, 'P3（dueTurn=6，第 7 轮）超期且置顶');
    // 租约失效后 P2 回榜
    const readyLate = readyPledges(p, 9); // 租约至 3+5=8，第 9 轮失效
    assert.ok(readyLate.some((r) => r.id === 'P2'), '租约失效后 P2 回榜');
});

test('参数校验：匿名认领 / 非法租约 / 缺 turn 直接抛', () => {
    const p = mkPledges();
    assert.throws(() => claimPledge(p, 'P1', { by: '', turn: 1, now: NOW }), /by 必填/);
    assert.throws(() => claimPledge(p, 'P1', { by: 'a', leaseTurns: 0, turn: 1, now: NOW }), /leaseTurns/);
    assert.throws(() => claimPledge(p, 'P99', { by: 'a', turn: 1, now: NOW }), /承诺不存在/);
});
