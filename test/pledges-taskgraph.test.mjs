// test/pledges-taskgraph.test.mjs — 承诺任务图（sub-pledge DAG）单测。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    makePledge, makeSubPledge, settlePledge, parentPledgeStatus,
    overdueSubPledges, pledgesDigest, overduePledges,
} from '../lib/pledges.js';

// ── makeSubPledge 基本路径 ────────────────────────────────────────────────

test('makeSubPledge：正常创建 sub-pledge，带 parentId', () => {
    let pledges = makePledge([], { subject: 'agent', action: '4/8 全量切换', createdTurn: 1, dueTurn: 20 });
    const parentId = pledges[0].id;

    pledges = makeSubPledge(pledges, parentId, { subject: '老周', action: '迁移脚本', createdTurn: 1, dueTurn: 10 });
    assert.equal(pledges.length, 2);
    assert.equal(pledges[1].parentId, parentId);
    assert.equal(pledges[1].subject, '老周');
});

test('makeSubPledge：父承诺不存在 → 抛错', () => {
    let pledges = makePledge([], { subject: 'agent', action: 'x', createdTurn: 1 });
    assert.throws(
        () => makeSubPledge(pledges, 'P99', { subject: 'a', action: 'b', createdTurn: 1 }),
        /父承诺不存在/,
    );
});

test('makeSubPledge：父承诺已结算 → 拒绝挂子任务', () => {
    let pledges = makePledge([], { subject: 'agent', action: 'x', createdTurn: 1, dueTurn: 5 });
    pledges = settlePledge(pledges, 'P1', 'fulfilled', 5);
    assert.throws(
        () => makeSubPledge(pledges, 'P1', { subject: 'a', action: 'b', createdTurn: 1 }),
        /已结算/,
    );
});

// ── parentPledgeStatus：聚合状态 ─────────────────────────────────────────

test('parentPledgeStatus：无子任务 → 保持父自身状态', () => {
    let pledges = makePledge([], { subject: 'agent', action: 'x', createdTurn: 1 });
    const r = parentPledgeStatus(pledges, 'P1');
    assert.equal(r.status, 'open');
    assert.equal(r.subs.length, 0);
});

test('parentPledgeStatus：全部 sub fulfilled → 父 fulfilled', () => {
    let pledges = makePledge([], { subject: 'agent', action: '大任务', createdTurn: 1, dueTurn: 20 });
    pledges = makeSubPledge(pledges, 'P1', { subject: 'a', action: '子1', createdTurn: 1, dueTurn: 5 });
    pledges = makeSubPledge(pledges, 'P1', { subject: 'a', action: '子2', createdTurn: 1, dueTurn: 10 });
    pledges = settlePledge(pledges, 'P2', 'fulfilled', 5);
    pledges = settlePledge(pledges, 'P3', 'fulfilled', 10);
    const r = parentPledgeStatus(pledges, 'P1');
    assert.equal(r.status, 'fulfilled');
    assert.equal(r.subs.length, 2);
});

test('parentPledgeStatus：任一 sub broken → 父 at_risk', () => {
    let pledges = makePledge([], { subject: 'agent', action: '大任务', createdTurn: 1, dueTurn: 20 });
    pledges = makeSubPledge(pledges, 'P1', { subject: 'a', action: '子1', createdTurn: 1, dueTurn: 5 });
    pledges = settlePledge(pledges, 'P2', 'broken', 5, { note: '做不出来' });
    const r = parentPledgeStatus(pledges, 'P1');
    assert.equal(r.status, 'at_risk');
});

test('parentPledgeStatus：混合（1 fulfilled + 1 open）→ 父 open', () => {
    let pledges = makePledge([], { subject: 'agent', action: '大任务', createdTurn: 1, dueTurn: 20 });
    pledges = makeSubPledge(pledges, 'P1', { subject: 'a', action: '子1', createdTurn: 1, dueTurn: 5 });
    pledges = makeSubPledge(pledges, 'P1', { subject: 'a', action: '子2', createdTurn: 1, dueTurn: 15 });
    pledges = settlePledge(pledges, 'P2', 'fulfilled', 5);
    const r = parentPledgeStatus(pledges, 'P1');
    assert.equal(r.status, 'open');
});

// ── overdueSubPledges ────────────────────────────────────────────────────

test('overdueSubPledges：超期子任务被检出', () => {
    let pledges = makePledge([], { subject: 'agent', action: '大任务', createdTurn: 1, dueTurn: 30 });
    pledges = makeSubPledge(pledges, 'P1', { subject: 'a', action: '子1', createdTurn: 1, dueTurn: 5 });
    pledges = makeSubPledge(pledges, 'P1', { subject: 'a', action: '子2', createdTurn: 1, dueTurn: 20 });
    // turn=10：子1 超期（dueTurn=5），子2 未超期（dueTurn=20）
    const r = overdueSubPledges(pledges, 10);
    assert.equal(r.length, 1);
    assert.equal(r[0].subId, 'P2');
    assert.equal(r[0].parentId, 'P1');
});

// ── pledgesDigest：at_risk 渲染 ──────────────────────────────────────────

test('pledgesDigest：at_risk 父承诺排在最前，带阻塞标记', () => {
    let pledges = makePledge([], { subject: 'agent', action: '大任务', createdTurn: 1, dueTurn: 30 });
    pledges = makeSubPledge(pledges, 'P1', { subject: 'a', action: '子1', createdTurn: 1, dueTurn: 5 });
    pledges = settlePledge(pledges, 'P2', 'broken', 5, { note: '做不出来' });
    // 再加一个正常 open 承诺
    pledges = makePledge(pledges, { subject: 'b', action: '另一件事', createdTurn: 1, dueTurn: 25 });

    const digest = pledgesDigest(pledges, { currentTurn: 10 });
    // P1 是 at_risk → 排第一
    assert.match(digest[0], /P1/);
    assert.match(digest[0], /at_risk/);
    assert.match(digest[0], /阻塞/);
    // P4（正常 open）在 P1 之后
    assert.match(digest[1], /P3/);
});

test('pledgesDigest：无子任务时行为与 0.5.x 一致（回归安全）', () => {
    let pledges = makePledge([], { subject: 'agent', action: 'x', createdTurn: 1, dueTurn: 10 });
    const digest = pledgesDigest(pledges, { currentTurn: 12 });
    assert.equal(digest.length, 1);
    assert.match(digest[0], /未结算/);
    assert.match(digest[0], /已超期/);
});

// ── 与现有 overduePledges 不冲突 ─────────────────────────────────────────

test('overduePledges：sub-pledge 超期也进硬告警（不靠父 at_risk 兜底）', () => {
    let pledges = makePledge([], { subject: 'agent', action: '大任务', createdTurn: 1, dueTurn: 30 });
    pledges = makeSubPledge(pledges, 'P1', { subject: 'a', action: '子1', createdTurn: 1, dueTurn: 5 });
    // turn=10：子1（P2）超期 → 硬告警
    const overdue = overduePledges(pledges, 10);
    assert.ok(overdue.some((p) => p.id === 'P2'), 'sub-pledge 超期应进 overduePledges');
});
