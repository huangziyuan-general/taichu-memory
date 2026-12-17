// test/agent-loop.test.mjs — agent 循环薄壳（plan → act → reflect → learn）。
//
// 锁四条纪律：
//   ① 规划靠账本（目标 → 父承诺 + 子任务 DAG，复用 makeSubPledge）；
//   ② 越权动作拒绝（决策器选的动作必须命中已登记 actions，否则回退确定性顺序）；
//   ③ 反思即回写（每步 recordSkill + settlePledge + taskFeedback，循环不跑完就忘）；
//   ④ at_risk 停步不硬闯（阻塞子任务摆出来交人裁决）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { planTask, nextStep, actAndReflect, runTaskLoop } from '../lib/agent-loop.js';

const NOW = '2026-12-14T00:00:00Z';

const threeSteps = () => planTask([], {
    subject: 'agent', goal: '部署迁移',
    steps: [{ action: '建影子库' }, { action: '压测' }, { action: '全量切换' }],
    dueTurn: 10, turn: 1, now: NOW,
});

test('planTask：目标 → 父承诺 + 子任务 DAG（parentId 全挂对）', () => {
    const { pledges, rootId, subs } = threeSteps();
    assert.equal(rootId, 'P1');
    assert.equal(subs.length, 3);
    assert.ok(subs.every((s) => s.parentId === 'P1'));
    assert.equal(pledges[0].status, 'open');
});

test('nextStep：到期最早优先；无 dueTurn 的排最后；at_risk 返回 null+blocked', () => {
    const { pledges, rootId } = threeSteps();
    const sel = nextStep(pledges, rootId, 1);
    assert.equal(sel.atRisk, false);
    assert.equal(sel.step.id, 'P2'); // 到期最早的 open 子任务

    // 一个子任务 broken → 父 at_risk → 循环不硬闯
    let p = pledges;
    p = p.map((x) => (x.id === 'P2' ? { ...x, status: 'broken', settledTurn: 4 } : x));
    const sel2 = nextStep(p, rootId, 5);
    assert.equal(sel2.atRisk, true);
    assert.equal(sel2.step, null);
    assert.ok(sel2.blocked.includes('P2'));
});

test('actAndReflect：成功 → fulfilled + success 技能；失败 → broken + failure 技能 + 教训候选', async () => {
    // 成功路径
    const { pledges: p1, rootId: r1 } = threeSteps();
    const ok = await actAndReflect({ pledges: p1, rootId: r1, stepId: 'P2', run: async () => ({ ok: true, note: '通过' }), turn: 2, now: NOW });
    assert.equal(ok.settled.status, 'fulfilled');
    assert.equal(ok.skills.length, 1);
    assert.equal(ok.skills[0].outcome, 'success');
    assert.equal(ok.failed, false);

    // 失败路径（违约 → 教训候选，失败也是资产）
    const { pledges: p2, rootId: r2 } = threeSteps();
    const bad = await actAndReflect({ pledges: p2, rootId: r2, stepId: 'P2', run: async () => ({ ok: false, note: '影子库未建' }), turn: 2, now: NOW });
    assert.equal(bad.settled.status, 'broken');
    assert.equal(bad.skills[0].outcome, 'failure');
    assert.equal(bad.failed, true);
    assert.equal(bad.lesson.entity, '教训'); // 违约自动产教训候选
    assert.match(bad.lesson.value, /部署迁移/);

    // 执行体抛错 → 记为失败（不静默吞）
    const { pledges: p3, rootId: r3 } = threeSteps();
    const threw = await actAndReflect({ pledges: p3, rootId: r3, stepId: 'P2', run: async () => { throw new Error('boom'); }, turn: 2, now: NOW });
    assert.equal(threw.failed, true);
    assert.match(threw.settled.note, /boom/);
});

test('runTaskLoop：全过 → done；某步失败 → at_risk 停步 + 教训；死循环防护', async () => {
    // 全过
    const good = threeSteps();
    const r1 = await runTaskLoop({ pledges: good.pledges, rootId: good.rootId, actions: ['建影子库', '压测', '全量切换'], run: async () => ({ ok: true }), turn: 5, now: NOW });
    assert.equal(r1.status, 'done');
    assert.equal(r1.log.length, 3);
    assert.equal(r1.skills.length, 3); // 每步都记了技能

    // 第 2 步失败 → at_risk 停步（不硬闯后续），违约教训候选产生
    let step = 0;
    const flaky = threeSteps();
    const r2 = await runTaskLoop({
        pledges: flaky.pledges, rootId: flaky.rootId,
        actions: ['建影子库', '压测', '全量切换'],
        run: async () => { step += 1; return { ok: step !== 2, note: step === 2 ? '压测超时' : '' }; },
        turn: 6, now: NOW,
    });
    assert.equal(r2.status, 'at_risk');
    assert.equal(r2.lessons.length, 1);
    assert.match(r2.lessons[0].value, /部署迁移/);

    // 死循环防护：3 步子任务但 maxSteps=2 → 超步抛错（循环不无限跑）
    const stuck = threeSteps();
    await assert.rejects(
        runTaskLoop({
            pledges: stuck.pledges, rootId: stuck.rootId,
            actions: ['建影子库', '压测', '全量切换'], run: async () => ({ ok: true }),
            turn: 1, now: NOW, maxSteps: 2,
        }),
        /超过 2 步/,
    );
});

test('越权动作拒绝：决策器选未登记动作 → 回退确定性顺序（不静默放行）', async () => {
    const t = threeSteps();
    const log = [];
    const r = await runTaskLoop({
        pledges: t.pledges, rootId: t.rootId,
        actions: ['建影子库', '压测', '全量切换'],
        nextAction: async () => '偷跑一个没登记的', // 越权
        run: async (a) => { log.push(a); return { ok: true }; },
        turn: 7, now: NOW,
    });
    assert.equal(r.status, 'done');
    // 越权被拒（log 里不该出现那个未登记动作），全走确定性顺序
    assert.ok(!log.includes('偷跑一个没登记的'));
    assert.equal(log.length, 3);
});
