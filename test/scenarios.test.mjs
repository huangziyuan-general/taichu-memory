// test/scenarios.test.mjs — 三个验收场景（泛化可行性的判据，不是普通单测）。
//
// 第 1 步的验收标准（2026-12-11 与仙尊对齐）：
//   ① 认知转变：doesNotKnow → 被来源纠正 → knows 自动顶掉，快照可重放；
//   ② 承诺 deadline：第 5 轮立下「周五交付」，第 12 轮未兑现 → 代码判定超期告警；
//   ③ 证据写入闸：facts 写入带来源引文，引文在来源文本里找不到就拒收。
//
// 每个场景都是可复跑断言，零模型、零 io。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyFactUpdates, verifyEvidence, factsAt, factsDigest, normEvidence, MIN_EVIDENCE_CHARS } from '../lib/facts.js';
import { applyCognitionUpdates, cognitionFlatRows, cognitionView } from '../lib/cognition.js';
import { makePledge, settlePledge, overduePledges, openPledges, pledgesDigest } from '../lib/pledges.js';

const NOW = '2026-12-11T20:00:00.000Z';

// ── 场景①：认知转变 ──────────────────────────────────────────────────────────

test('场景① 认知转变：doesNotKnow 被纠正后 knows 自动顶掉，时点快照可重放', () => {
    let rows = [];
    // 第 3 轮：agent 不知道用户的部署环境
    const r1 = applyCognitionUpdates(rows, [{ subject: 'agent', verb: 'doesNotKnow', info: '用户的部署环境' }], { turn: 3, now: NOW });
    rows = r1.rows;
    assert.equal(r1.regressions.length, 0);
    assert.equal(cognitionFlatRows(rows)[0].verb, 'doesNotKnow');

    // 第 9 轮：用户在对话里说「我们生产在 TKE 上」——认知转变
    const r2 = applyCognitionUpdates(rows, [{ subject: 'agent', verb: 'knows', info: '用户的部署环境' }], { turn: 9, now: NOW });
    rows = r2.rows;
    assert.equal(r2.regressions.length, 0);
    // knows 自动顶掉 doesNotKnow——同一 (subject, info) 只剩一条终态
    const flat = cognitionFlatRows(rows);
    assert.equal(flat.length, 1);
    assert.equal(flat[0].verb, 'knows');
    assert.equal(flat[0].turn, 9);

    // 时点重放：第 5 轮时 agent 仍然不知道——快照回到过去
    const past = cognitionFlatRows(rows, { atTurn: 5 });
    assert.equal(past.length, 1);
    assert.equal(past[0].verb, 'doesNotKnow');

    // 视图形状：当前视图里 doesNotKnow 清空
    const view = cognitionView(rows);
    const agent = view.subjects.find((s) => s.name === 'agent');
    assert.equal(agent.doesNotKnow.length, 0);
    assert.deepEqual(agent.knows, ['用户的部署环境']);
});

test('场景①补充 认知倒退显形不拦截', () => {
    let rows = applyCognitionUpdates([], [{ subject: 'agent', verb: 'knows', info: '数据库密码已轮换' }], { turn: 4, now: NOW }).rows;
    // 第 20 轮要求 agent「忘记」——合法，但必须留痕
    const r = applyCognitionUpdates(rows, [{ subject: 'agent', verb: 'doesNotKnow', info: '数据库密码已轮换' }], { turn: 20, now: NOW });
    assert.equal(r.regressions.length, 1);
    assert.match(r.regressions[0], /已经知道/);
    assert.equal(r.rows[r.rows.length - 1].verb, 'doesNotKnow');
});

// ── 场景②：承诺 deadline ────────────────────────────────────────────────────

test('场景② 承诺 deadline：第 5 轮立约，第 12 轮未兑现 → 超期告警', () => {
    let pledges = [];
    // 第 5 轮：agent 承诺周五前给出迁移方案
    pledges = makePledge(pledges, { subject: 'agent', action: '给出 Redis 迁移方案', createdTurn: 5, dueTurn: 10 });
    assert.equal(openPledges(pledges).length, 1);
    assert.equal(overduePledges(pledges, 10).length, 0); // 到期当天不算超期

    // 第 12 轮：还没兑现 → 代码判定超期
    const overdue = overduePledges(pledges, 12);
    assert.equal(overdue.length, 1);
    assert.equal(overdue[0].id, 'P1');
    // 简报里显形
    const digest = pledgesDigest(pledges, { currentTurn: 12 });
    assert.equal(digest.length, 1);
    assert.match(digest[0], /已超期/);

    // 结算：第 14 轮兑现 → 告警消失
    pledges = settlePledge(pledges, 'P1', 'fulfilled', 14);
    assert.equal(overduePledges(pledges, 14).length, 0);
    assert.equal(pledges[0].status, 'fulfilled');
    // 单向状态机：已结算不能再改
    assert.throws(() => settlePledge(pledges, 'P1', 'broken', 15), /不能再改/);
});

test('场景②补充 承诺登记的形状校验', () => {
    assert.throws(() => makePledge([], { subject: 'agent', action: 'x', createdTurn: 5, dueTurn: 3 }), /早于 createdTurn/);
    assert.throws(() => makePledge([], { subject: 'agent', action: 'x', createdTurn: 5, dueTurn: 0 }), /正整数/);
    assert.throws(() => settlePledge(makePledge([], { subject: 'a', action: 'x', createdTurn: 1 }), 'P99', 'fulfilled', 2), /不存在/);
    assert.throws(() => settlePledge(makePledge([], { subject: 'a', action: 'x', createdTurn: 1 }), 'P1', 'reopened', 2), /只认/);
});

// ── 场景③：证据写入闸 ───────────────────────────────────────────────────────

test('场景③ 证据写入闸：quote 在来源文本里找不到就拒收', () => {
    const sourceText = 'user: 我们生产环境是 TKE 集群，Redis 用的是腾讯云主从版。';
    // 引文真实存在 → 通过
    assert.equal(verifyEvidence({ source: 'session-42#msg-7', quote: 'Redis 用的是腾讯云主从版' }, sourceText), null);
    // 引文被改写转述 → 拒
    assert.match(verifyEvidence({ source: 'session-42', quote: 'Redis 是主从架构' }, sourceText), /逐字找不到/);
    // 引文太短 → 拒（仪式不是证据；3 字虽然真在原文里，定位不到具体内容）
    assert.match(verifyEvidence({ source: 's', quote: 'TKE' }, sourceText), /证据太短/);
    // 引文带空白差异 → 仍通过（归一化两侧同口径）
    assert.equal(verifyEvidence({ source: 's', quote: 'Redis 用的是  腾讯云\n主从版' }, sourceText), null);
    assert.equal(MIN_EVIDENCE_CHARS, 4);
});

test('场景③补充 facts 写入强制带证据（fail-closed）', () => {
    // 不带 evidence → 抛，不落账
    assert.throws(() => applyFactUpdates([], [{ entity: '用户', key: '部署环境', value: 'TKE' }], { turn: 1, now: NOW }), /不落账/);
    // evidence.source 为空 → 抛
    assert.throws(() => applyFactUpdates([], [{ entity: '用户', key: '部署环境', value: 'TKE', evidence: { quote: '生产在 TKE' } }], { turn: 1, now: NOW }), /source 不能为空/);
    // quote 为空 → 抛
    assert.throws(() => applyFactUpdates([], [{ entity: '用户', key: '部署环境', value: 'TKE', evidence: { source: 's1' } }], { turn: 1, now: NOW }), /quote/);
    // asserted 类：quote 可省，source 必填，账本里显形
    const { facts } = applyFactUpdates([], [{ entity: '用户', key: '时区', value: 'UTC+8', evidence: { kind: 'asserted', source: 'manual-2026-12-11' } }], { turn: 1, now: NOW });
    assert.equal(facts[0].evidence.kind, 'asserted');
    assert.equal(factsDigest(facts)[0], '用户·时区: UTC+8（第1轮起·人工）');
});

test('facts 冲突闸：同锚改值拒绝，跨锚更新放行留历史', () => {
    const source = 'user: 我们用 MongoDB 存订单。';
    let facts = applyFactUpdates([], [{ entity: '订单', key: '存储', value: 'MongoDB', evidence: { source: 's1', quote: 'MongoDB 存订单' } }], { turn: 2, now: NOW }).facts;
    // 同一轮改值 → conflict
    const c = applyFactUpdates(facts, [{ entity: '订单', key: '存储', value: 'MySQL', evidence: { kind: 'asserted', source: 'manual' } }], { turn: 2, now: NOW });
    assert.equal(c.conflicts.length, 1);
    assert.equal(c.facts.length, 1); // 没落进去
    // 第 10 轮用户改口（真实世界知识更新）→ 放行留历史
    const u = applyFactUpdates(facts, [{ entity: '订单', key: '存储', value: 'MySQL', note: '用户第 10 轮改口', evidence: { kind: 'asserted', source: 'manual' } }], { turn: 10, now: NOW });
    assert.equal(u.conflicts.length, 0);
    facts = u.facts;
    assert.equal(facts.length, 2);
    // 时点推演：第 5 轮时还是 MongoDB
    assert.equal(factsAt(facts, 5)[0].value, 'MongoDB');
    assert.equal(factsAt(facts, 10)[0].value, 'MySQL');
});

test('ledger-core 时间线：补录早期锚点不打乱时间序，畸形行不参与', () => {
    // 补录：先写第 9 轮、后补第 3 轮——快照必须仍按锚号取终态
    let facts = applyFactUpdates([], [{ entity: 'A', key: '状态', value: '旧值', evidence: { kind: 'asserted', source: 'm' } }], { turn: 9, now: NOW }).facts;
    facts = applyFactUpdates(facts, [{ entity: 'A', key: '状态', value: '补录值', evidence: { kind: 'asserted', source: 'm' } }], { turn: 3, now: NOW }).facts;
    assert.equal(factsAt(facts, 5)[0].value, '补录值'); // 第 5 轮 = 补录的值
    assert.equal(factsAt(facts, 9)[0].value, '旧值');   // 第 9 轮 = 原值
    // 畸形行（entity 空 / turn 非整数）不参与
    assert.equal(factsAt([{ entity: '', key: 'k', value: 'v', turn: 2 }, { entity: 'B', key: 'k', value: 'v', turn: 'x' }, { entity: 'B', key: 'k', value: 'ok', turn: 4 }], 10)[0].value, 'ok');
});

test('cognition 词表纪律：非法动词直接抛', () => {
    assert.throws(() => applyCognitionUpdates([], [{ subject: 'a', verb: '得知', info: 'x' }], { turn: 1, now: NOW }), /认知动词非法/);
    assert.throws(() => applyCognitionUpdates([], [{ subject: '', verb: 'knows', info: 'x' }], { turn: 1, now: NOW }), /不能为空/);
});
