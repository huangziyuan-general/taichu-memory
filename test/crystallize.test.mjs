// test/crystallize.test.mjs — 技能固化阶梯（v0.20.0，借鉴 MemOS L1 traces → L2 policies → crystallized）：
// crystallizableSkills 纯读侧扫描执行史，把「用过 ≥ minUses 且成功率 ≥ minSuccessRate」
// 的技能标成可结晶建议。锁三条纪律：
//   ① 零模型：判据是纯计数（uses/successCount 账本统计），不调 LLM；
//   ② 只出建议不自动跳层：返回 advice 文案，不修改行（不标 durable）；
//   ③ 阈值可配、缺省 minUses=3 / minSuccessRate=0.5，按 uses 降序。

import test from 'node:test';
import assert from 'node:assert/strict';
import { crystallizableSkills, recordSkill } from '../lib/skills.js';

// 造执行史：同名技能跑 N 次（不同 turn），outcome 按指定序列
function runSkill(name, outcomes) {
    let rows = [];
    for (let i = 0; i < outcomes.length; i += 1) {
        const r = recordSkill(rows, { name, goal: `做${name}`, steps: ['步骤A'], outcome: outcomes[i] }, { turn: i + 1, now: `t${i + 1}` });
        rows = r.skills;
    }
    return rows;
}

test('达标技能进建议：4 次 4 成（100%）→ 可结晶', () => {
    const rows = runSkill('压测', ['success', 'success', 'success', 'success']);
    const out = crystallizableSkills(rows);
    assert.equal(out.length, 1);
    assert.equal(out[0].name, '压测');
    assert.equal(out[0].uses, 4);
    assert.equal(out[0].successCount, 4);
    assert.equal(out[0].successRate, 1);
    assert.match(out[0].advice, /值得固化/);
});

test('成功率不足：4 用 1 成（25% < 50%）→ 不进', () => {
    const rows = runSkill('压测', ['success', 'failure', 'failure', 'failure']);
    assert.equal(crystallizableSkills(rows).length, 0);
});

test('次数不足：2 用 2 成（100% 但 2 < 3）→ 不进', () => {
    const rows = runSkill('压测', ['success', 'success']);
    assert.equal(crystallizableSkills(rows).length, 0);
});

test('阈值可配：minUses=1 时 1 用 1 成就进', () => {
    const rows = runSkill('压测', ['success']);
    assert.equal(crystallizableSkills(rows, { minUses: 1 }).length, 1);
});

test('边界：恰好 3 用 2 成（66% ≥ 50%）→ 进；2 用 1 成（50% 但次数不足）→ 出', () => {
    assert.equal(crystallizableSkills(runSkill('压测', ['success', 'success', 'failure'])).length, 1);
    assert.equal(crystallizableSkills(runSkill('压测', ['success', 'failure'])).length, 0);
});

test('只出建议不改账本：返回后原行仍无 durable 标记', () => {
    const rows = runSkill('压测', ['success', 'success', 'success']);
    const out = crystallizableSkills(rows);
    assert.equal(out.length, 1);
    assert.equal(rows.find((r) => r.name === '压测').durable, undefined, '纯读侧不写 durable');
});

test('多技能按 uses 降序 + limit 截断', () => {
    const a = runSkill('常用', ['success', 'success', 'success', 'success']);
    const b = runSkill('少用', ['success', 'success', 'success']);
    const rows = [...a, ...b];
    const out = crystallizableSkills(rows);
    assert.equal(out.length, 2);
    assert.equal(out[0].name, '常用', 'uses 多的排前');
    assert.equal(out[1].name, '少用');
    assert.equal(crystallizableSkills(rows, { limit: 1 }).length, 1);
    assert.equal(crystallizableSkills(rows, { limit: 1 })[0].name, '常用');
});

test('空账本 → 空数组，不抛', () => {
    assert.deepEqual(crystallizableSkills([]), []);
});
