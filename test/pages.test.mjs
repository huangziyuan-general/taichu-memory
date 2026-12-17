// test/pages.test.mjs — 常设问题页（standing pages：定义一次问题，答案随账本现算）。
//
// 锁四条纪律：
//   ① 页是派生物：只存「问题 + 配方」，答案不落盘（读时现算，与账本同刻）；
//   ② 配方确定性：取料范围由代码执行，模型不碰（entity/keys/limit 白名单）；
//   ③ 页不是事实：渲染标注「视图」属性（与 abstractions 同口径）；
//   ④ LLM 拟稿只改呈现不改取材（确定性行永远在前，拟稿标 refreshedBy）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { makePage, renderPage, refreshPage, pageDigest, PAGE_RECIPES } from '../lib/pages.js';

const NOW = '2026-12-14T00:00:00Z';
const ev = { kind: 'asserted', source: 'test' };
const facts = [
    { entity: '用户', key: '部署环境', value: 'EKS', turn: 9, rowId: 'F9-0', evidence: ev },
    { entity: '用户', key: '时区', value: 'UTC+8', turn: 1, rowId: 'F1-0', evidence: ev },
    { entity: '系统', key: '副本数', value: '8', turn: 12, rowId: 'F12-0', evidence: ev },
];

test('makePage：配方白名单校验 + 命名空间稳定 id', () => {
    const { pages, added } = makePage([], { question: '用户现在用什么部署环境？', recipe: { kind: 'facts', entity: '用户' } }, { turn: 13, now: NOW });
    assert.equal(added[0].id, 'PG1');
    assert.equal(added[0].recipe.entity, '用户');
    // 非法配方拒绝
    assert.throws(() => makePage([], { question: 'x', recipe: { kind: 'bogus' } }, { turn: 1, now: NOW }), /recipe.kind/);
    assert.throws(() => makePage([], { question: '', recipe: { kind: 'facts' } }, { turn: 1, now: NOW }), /question 不能为空/);
    assert.throws(() => makePage([], { question: 'x', recipe: { kind: 'facts', limit: 999 } }, { turn: 1, now: NOW }), /limit 必须是 1-50/);
    assert.deepEqual(PAGE_RECIPES, ['facts', 'skills', 'abstractions', 'mixed', 'scenario', 'persona']);
});

test('红线①：页的答案不落盘——账本变答案就变（无后台重写可挂）', () => {
    const { pages } = makePage([], { question: '用户部署环境？', recipe: { kind: 'facts', entity: '用户', keys: ['部署环境'] } }, { turn: 9, now: NOW });
    const pg = pages[0];
    // 「第 5 轮的世界」：那时账本里是 TKE（第 3 轮落账）——同页同配方，as-of 不同答案就不同
    const before = renderPage(pg, { facts: [{ ...facts[0], value: 'TKE', turn: 3 }], currentTurn: 5 });
    assert.match(before.lines[0], /TKE/);
    // 账本更新后（同页、同配方）答案自动跟变——不需要「重写任务」
    const after = renderPage(pg, { facts, currentTurn: 13 });
    assert.match(after.lines[0], /EKS/);
    assert.notEqual(before.lines[0], after.lines[0]);
});

test('红线②：时点闸门——as-of 第 N 轮只看该轮及以前的账本', () => {
    const { pages } = makePage([], { question: '用户部署环境？', recipe: { kind: 'facts', entity: '用户', keys: ['部署环境'] } }, { turn: 13, now: NOW });
    const at5 = renderPage(pages[0], { facts, currentTurn: 5 });
    assert.equal(at5.lines.length, 1);
    assert.match(at5.lines[0], /账本里还没有/); // 第 5 轮时 EKS 还没落账（第 9 轮才写）
    assert.equal(at5.asOf, 5);
});

test('红线③：渲染标注「视图」属性，不冒充事实', () => {
    const { pages } = makePage([], { question: '用户偏好？', recipe: { kind: 'mixed', entity: '用户' } }, { turn: 13, now: NOW });
    const r = renderPage(pages[0], { facts, currentTurn: 13 });
    const digest = pageDigest(r);
    assert.match(digest[0], /视图，非事实本身/);
    assert.ok(r.factsUsed >= 1);
});

test('skills / abstractions 配方（程序性记忆与巩固也进页）', () => {
    const skills = [{ name: '压测', goal: '迁移压测', steps: ['灌流量'], outcome: 'success', uses: 2, successCount: 1, turn: 5 }];
    const abstractions = [{ kind: 'pattern', text: '系统副本数反复调整', covers: ['F1-0'], turn: 3 }];
    const { pages } = makePage([], { question: '压测怎么做？', recipe: { kind: 'skills', name: '压测' } }, { turn: 13, now: NOW });
    const r1 = renderPage(pages[0], { skills });
    assert.match(r1.lines[0], /压测/);
    const { pages: p2 } = makePage([], { question: '有什么规律？', recipe: { kind: 'abstractions' } }, { turn: 13, now: NOW });
    const r2 = renderPage(p2[0], { abstractions });
    assert.match(r2.lines[0], /副本数反复调整/);
});

test('scenario / persona 配方（记忆金字塔 L2 场景 / L3 画像，只聚合已落账内容）', () => {
    const sceneFacts = [
        { entity: '用户', key: '部署环境', value: 'TKE', turn: 3, rowId: 'F3-0', evidence: ev },
        { entity: '用户', key: '部署环境', value: 'EKS', turn: 9, rowId: 'F9-0', evidence: ev },
        { entity: '用户', key: '时区', value: 'UTC+8', turn: 1, rowId: 'F1-0', evidence: ev },
        { entity: '系统', key: '副本数', value: '8', turn: 12, rowId: 'F12-0', evidence: ev },
    ];
    // 缺 entity 必须拒（画像/场景不锚实体 = 空集）
    assert.throws(() => makePage([], { question: 'x', recipe: { kind: 'scenario' } }, { turn: 1, now: NOW }), /entity 必填/);
    assert.throws(() => makePage([], { question: 'x', recipe: { kind: 'persona' } }, { turn: 1, now: NOW }), /entity 必填/);
    // scenario：同实体各键归并当前值 + 改值轮次，别的实体不进页
    const { pages } = makePage([], { question: '用户当前偏好场景？', recipe: { kind: 'scenario', entity: '用户' } }, { turn: 13, now: NOW });
    const r = renderPage(pages[0], { facts: sceneFacts, currentTurn: 13 });
    assert.match(r.lines.join(''), /部署环境=EKS（第9轮起）/);
    assert.match(r.lines.join(''), /时区=UTC\+8（第1轮起）/);
    assert.ok(!r.lines.some((l) => l.includes('系统')), '其他实体的键不得进该场景页');
    // as-of：第 5 轮时 EKS 还没落账，场景页只能看到 TKE
    const at5 = renderPage(pages[0], { facts: sceneFacts, currentTurn: 5 });
    assert.match(at5.lines.join(''), /部署环境=TKE（第3轮起）/);
    assert.ok(!at5.lines.some((l) => l.includes('EKS')));
    // persona：全当前事实 + 提到该实体的已落账抽象（标注「已落账，非新造」）
    const { pages: p2 } = makePage([], { question: '用户跨会话画像？', recipe: { kind: 'persona', entity: '用户' } }, { turn: 13, now: NOW });
    const abstractions = [{ rowId: 'A1', kind: 'profile', entity: '用户', text: '「用户」已知画像：部署环境=EKS', covers: ['F9-0'] }];
    const r2 = renderPage(p2[0], { facts: sceneFacts, abstractions, currentTurn: 13 });
    assert.match(r2.lines.join(''), /部署环境=EKS（第9轮起）/);
    assert.match(r2.lines.join(''), /归纳：\[profile\] 「用户」已知画像：部署环境=EKS（已落账，非新造）/);
    assert.ok(!r2.lines.some((l) => l.includes('系统')), '别的实体的事实不进画像页');
    // 空账本不崩：显式提示「暂无可聚合」
    const r3 = renderPage(p2[0], { facts: [], abstractions: [], currentTurn: 13 });
    assert.match(r3.lines[0], /暂无可聚合/);
});

test('红线④：refreshPage LLM 缺席 = 纯确定性行；拟稿只改呈现（确定性行永远在前）', async () => {
    const { pages } = makePage([], { question: '用户部署环境？', recipe: { kind: 'facts', entity: '用户', keys: ['部署环境'] } }, { turn: 13, now: NOW });
    const pg = pages[0];
    // 无 chat：确定性行即答案（零模型）
    const noLlm = await refreshPage(null, pg, { facts, currentTurn: 13 });
    assert.equal(noLlm.prose, undefined);
    assert.equal(noLlm.refreshedBy, undefined);
    assert.ok(noLlm.lines.length > 0);
    // 有 chat：拟稿只改呈现，确定性行仍在（不信拟稿看 lines）
    const fakeChat = async () => ({ ok: true, content: '用户现在用 EKS 部署。', reason: null });
    const withLlm = await refreshPage(fakeChat, pg, { facts, currentTurn: 13 });
    assert.equal(withLlm.refreshedBy, 'llm');
    assert.equal(withLlm.prose, '用户现在用 EKS 部署。');
    assert.deepEqual(withLlm.lines, noLlm.lines); // 拟稿没改取材，确定性行原样
    // 拟稿失败：确定性行仍可用（不静默吞）
    const failChat = async () => ({ ok: false, content: null, reason: 'HTTP 500' });
    const failed = await refreshPage(failChat, pg, { facts, currentTurn: 13 });
    assert.match(failed.reason, /HTTP 500/);
    assert.ok(failed.lines.length > 0);
});
