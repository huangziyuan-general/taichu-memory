// test/ledger-md.test.mjs — 账本 → 人类可读 Markdown（v0.20.0，借鉴 EverOS/memU 可读真相源）：
// 纯读侧视图，确定性渲染，可 grep/diff/git 版本化。改了 .md 不回写账本（视图不冒充事实）。
// 锁三条纪律：
//   ① 确定性：同账本同参数 → 逐字节稳定（连跑两次输出相同）；
//   ② 时点：upTo 截断，只渲染截至该轮的改值；
//   ③ 派生视图：Markdown 是投影，输入是已加载账本，无写操作（本测试全程零写）。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    factsToMarkdown, skillsToMarkdown, pledgesToMarkdown,
    abstractionsToMarkdown, pagesToMarkdown, ledgerToMarkdown,
} from '../lib/ledger-md.js';

const FACTS = [
    { entity: '用户', key: '部署环境', value: 'TKE', turn: 1, ts: 't1' },
    { entity: '用户', key: '部署环境', value: 'EKS', turn: 5, ts: 't5' },
    { entity: '团队', key: '规模', value: '8人', turn: 2, ts: 't2' },
];

test('factsToMarkdown：按实体分组、键内列改值史、最新值在前', () => {
    const md = factsToMarkdown(FACTS);
    assert.match(md, /# 太初 · 事实账本/);
    assert.match(md, /## 用户/);
    assert.match(md, /## 团队/);
    assert.match(md, /部署环境/);
    // 改值史：TKE → EKS，2 版
    assert.match(md, /TKE/);
    assert.match(md, /EKS/);
    assert.match(md, /2 版改值史/);
});

test('factsToMarkdown：upTo 时点截断（第 3 轮时 EKS 未生效，最新还是 TKE）', () => {
    const md = factsToMarkdown(FACTS, { upTo: 3 });
    assert.match(md, /TKE/);
    assert.ok(!md.includes('EKS'), '第 3 轮前 EKS 不应出现');
});

test('factsToMarkdown：空账本给占位行，不抛', () => {
    const md = factsToMarkdown([]);
    assert.match(md, /空账本/);
});

test('确定性：同账本同参数连渲染两次逐字节相同', () => {
    const a = factsToMarkdown(FACTS);
    const b = factsToMarkdown(FACTS);
    assert.equal(a, b);
});

test('skillsToMarkdown：列最新版 + 执行史（用过几次/成几次）', () => {
    const skills = [
        { id: 'K1', name: '迁移压测', goal: '验证切换后延迟', steps: ['跑基线', '灌 2 倍流量'], preconditions: [], outcome: 'success', version: 1, turn: 1, ts: 't1' },
        { id: 'K2', name: '迁移压测', goal: '验证切换后延迟', steps: ['跑基线'], preconditions: [], outcome: 'failure', version: 2, turn: 4, ts: 't4' },
    ];
    const md = skillsToMarkdown(skills);
    assert.match(md, /迁移压测/);
    assert.match(md, /1\/2 成功/);
});

test('pledgesToMarkdown：未决在前、超期显形', () => {
    const pledges = [
        { id: 'P1', subject: '部署', action: '周五前完成', status: 'open', dueTurn: 3 },
        { id: 'P2', subject: '备份', action: '建回滚点', status: 'fulfilled', settledTurn: 2 },
    ];
    const md = pledgesToMarkdown(pledges, { upTo: 5 });
    assert.match(md, /未决/);
    assert.match(md, /已结算/);
    assert.match(md, /超期/); // P1 dueTurn=3 < upTo=5
});

test('abstractionsToMarkdown：标注「非事实」、前提断链显形', () => {
    const abstractions = [
        { kind: 'summary', text: '团队偏好 EKS', covers: ['F1'], broken: [], ts: 't' },
        { kind: 'pattern', text: '每次改都先建影子库', covers: ['F2'], broken: ['F3'], ts: 't' },
    ];
    const md = abstractionsToMarkdown(abstractions);
    assert.match(md, /非事实/);
    assert.match(md, /前提断链/);
});

test('pagesToMarkdown：只列问题 + 配方，不落答案', () => {
    const pages = [
        { id: 'PG1', question: '现在部署环境是什么', recipe: { kind: 'facts', entity: '用户', keys: ['部署环境'] } },
    ];
    const md = pagesToMarkdown(pages);
    assert.match(md, /PG1/);
    assert.match(md, /现在部署环境是什么/);
    assert.match(md, /配方：facts/);
});

test('ledgerToMarkdown：整棵记忆树拼一个文档（--- 分隔）', () => {
    const md = ledgerToMarkdown({
        facts: FACTS,
        skills: [{ id: 'K1', name: '迁移压测', goal: 'g', steps: ['s'], preconditions: [], outcome: 'success', version: 1, turn: 1, ts: 't' }],
        pledges: [{ id: 'P1', subject: '部署', action: '完成', status: 'open', dueTurn: 3 }],
        abstractions: [{ kind: 'summary', text: 'x', covers: ['F1'], broken: [], ts: 't' }],
        standingPages: [{ id: 'PG1', question: 'q', recipe: { kind: 'facts', entity: '用户' } }],
        upTo: 10,
    });
    assert.match(md, /太初 · 事实账本/);
    assert.match(md, /太初 · 技能账本/);
    assert.match(md, /太初 · 承诺账本/);
    assert.match(md, /巩固抽象/);
    assert.match(md, /常设问题页/);
    // 各段之间用 --- 分隔
    assert.ok(md.includes('\n---\n'));
});
