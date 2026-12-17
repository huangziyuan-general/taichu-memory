// test/learning.test.mjs — 学习闭环（任务反馈 → 教训沉淀 → 下次先查教训）。
//
// 锁四条纪律：
//   ① 什么值得沉淀是代码判的（broken 永远值得，准时 fulfilled 不值得）；
//   ② 教训不直接落账——产物是候选形状（交 addCandidates 走证据闸通道）；
//   ③ 失败优先（broken 教训优先于 success）；
//   ④ 教训带任务上下文（lessonForTask 按任务目标查得到）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { makePledge, makeSubPledge, settlePledge } from '../lib/pledges.js';
import { lessonWorthy, taskFeedback, skillLesson, lessonForTask } from '../lib/learning.js';
import { recordSkill } from '../lib/skills.js';
import { addCandidates, pendingCandidates } from '../lib/candidates.js';

const NOW = '2026-12-14T00:00:00Z';
const ev = { kind: 'asserted', source: 'test' };

test('lessonWorthy：broken 永远值得；超期 fulfilled 值得；准时 fulfilled 不值得', () => {
    assert.equal(lessonWorthy({ id: 'P1', status: 'broken', settledTurn: 9 }).worthy, true);
    assert.equal(lessonWorthy({ id: 'P2', status: 'fulfilled', dueTurn: 5, settledTurn: 7 }).worthy, true);
    assert.equal(lessonWorthy({ id: 'P3', status: 'fulfilled', dueTurn: 9, settledTurn: 5 }).worthy, false); // 提前兑现
    assert.equal(lessonWorthy({ id: 'P4', status: 'open' }).worthy, false);
});

test('taskFeedback：违约步骤 → 教训候选（带任务上下文，交候选池不落账）', () => {
    let pledges = makePledge([], { subject: 'agent', action: '部署迁移', createdTurn: 1, dueTurn: 10 });
    pledges = makeSubPledge(pledges, 'P1', { subject: 'agent', action: '压测', createdTurn: 1 });
    pledges = makeSubPledge(pledges, 'P1', { subject: 'agent', action: '全量切换', createdTurn: 1 });
    pledges = settlePledge(pledges, 'P2', 'broken', 4, { note: '影子库未建，压测无法进行' });

    const { lesson, worthy, reason } = taskFeedback(pledges, 'P2', { turn: 4, now: NOW, by: 'agent' });
    assert.equal(worthy, true);
    assert.equal(lesson.kind, 'fact');
    assert.equal(lesson.entity, '教训');
    assert.equal(lesson.key, '违约·P2');
    // 教训 value 带父任务目标（同类任务开工前按目标查教训才能命中）
    assert.match(lesson.value, /部署迁移/);
    assert.match(lesson.value, /影子库未建/); // 结算注记进了 value

    // ② 教训不直接落账：交候选池 = pending
    const pool = addCandidates([], [lesson], { turn: 5, now: NOW });
    assert.equal(pool.added.length, 1);
    assert.equal(pendingCandidates(pool.rows).length, 1);

    // 未结算的承诺：taskFeedback 不产教训
    const openFb = taskFeedback(pledges, 'P3', { turn: 4, now: NOW });
    assert.equal(openFb.lesson, null);
    assert.equal(openFb.worthy, false);
});

test('skillLesson：最近失败 → 修正候选；全成功 → 无教训', () => {
    let sk = recordSkill([], { name: '压测', goal: '迁移压测', steps: ['灌 2 倍流量'], outcome: 'failure', note: '影子库未建', source: 't' }, { turn: 1, now: NOW }).skills;
    sk = recordSkill(sk, { name: '压测', goal: '迁移压测', steps: ['灌 2 倍流量'], outcome: 'failure', note: '影子库没建', source: 't' }, { turn: 2, now: NOW }).skills;

    const r = skillLesson(sk, '压测', { turn: 3, now: NOW, window: 3 });
    assert.equal(r.failures.length, 2);
    assert.equal(r.lesson.entity, '教训');
    assert.match(r.reason, /失败 2 次/);
    assert.match(r.lesson.value, /先复核步骤与前提/);

    // 全成功：无教训（不制造噪声）
    const okSk = recordSkill([], { name: '发布', goal: '上线', steps: ['灰度'], outcome: 'success', source: 't' }, { turn: 1, now: NOW }).skills;
    const r2 = skillLesson(okSk, '发布', { turn: 2, now: NOW });
    assert.equal(r2.lesson, null);
    assert.match(r2.reason, /全部成功/);
});

test('lessonForTask：按任务目标查教训（最新优先）；无关任务查不到', () => {
    const mk = (turn, value) => ({ entity: '教训', key: `违约·P${turn}`, value, turn, rowId: `F${turn}-0`, evidence: ev });
    const lessons = [mk(4, '部署迁移·agent「压测」未兑现（影子库未建）'), mk(8, '部署迁移·agent「全量切换」未兑现（回滚预案缺）')];
    const hits = lessonForTask(lessons, '部署迁移');
    assert.equal(hits.length, 2);
    assert.equal(hits[0].turn, 8); // 最新在前
    assert.equal(lessonForTask(lessons, '量子计算').length, 0); // 无关不查
});
