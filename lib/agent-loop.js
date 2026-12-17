// lib/agent-loop.js — 通用 agent 循环薄壳（plan → act → reflect → learn）。
//
// 为什么：太初的记忆是「宿主 LLM 调 7 个工具」，没有自己的任务循环。本模块补上
// 循环骨架，但守「薄壳」纪律——
//   ① **规划靠账本不靠黑箱**：目标 → 父承诺 + 子任务 DAG（复用 makeSubPledge），
//      任务状态全程是 pledges 状态机（代码判定），不是提示词里的「待办清单」；
//   ② **执行靠注入**：本模块不绑任何工具框架——actions 是调用方注册的名字→函数表，
//      每轮做什么由 nextAction 决定（缺省确定性规则：到期最早的 open 子任务；
//      LLM 决策器可注入，但它的输出必须命中已登记的 action 名，越权即拒）；
//   ③ **反思即回写**：每步结果 recordSkill（success/failure 照记）、settlePledge
//      （单向状态机）、taskFeedback（教训进候选池）——循环不是跑完就忘，
//      跑完的每一步都进账本，下次同类任务先查 lessonForTask；
//   ④ **纯编排零 io**：状态全在传入的账本（facts/pledges/skills/候选池）里，
//      本模块不读盘不写盘——持久化与锁仍归调用方（store.js 纪律不变）。
//
// 一句话：agent 循环的每一步都可重放、可审计——循环是薄壳，账本才是大脑。

import { makePledge, makeSubPledge, settlePledge, parentPledgeStatus, overdueSubPledges } from './pledges.js';
import { recordSkill } from './skills.js';
import { taskFeedback } from './learning.js';
import { renderTaskCanvas, canvasLines } from './canvas.js';

export const LOOP_STATUS = ['planned', 'running', 'done', 'at_risk'];

/**
 * 开一个任务图：目标 → 父承诺 + 子任务 DAG。
 *
 * @param p {subject, goal, steps?, dueTurn?, now, turn}
 *   steps = [{action, label?, dueTurn?}]：可选分解（LLM 或人给的计划）。
 *   不给 steps = 单任务（父承诺即任务本身，循环直接驱动它）。
 * @param pledges 既有台账
 * @returns {pledges, rootId, subs}  rootId = 父承诺 id（循环的根）
 */
export function planTask(pledges, { subject, goal, steps = [], dueTurn = null, turn, now }) {
    const live = makePledge(pledges, { subject, action: goal, createdTurn: turn, dueTurn, note: '任务图根节点（agent-loop）' });
    const root = live[live.length - 1];
    let out = live;
    const subs = [];
    for (let i = 0; i < steps.length; i += 1) {
        const s = steps[i];
        if (s === null || typeof s !== 'object') throw new Error(`steps[${i}] 必须是对象`);
        if (typeof s.action !== 'string' || s.action.trim() === '') throw new Error(`steps[${i}].action 不能为空——步骤必须指向一个可执行动作名`);
        out = makeSubPledge(out, root.id, {
            subject: String(s.subject ?? subject),
            action: s.action.trim(),
            createdTurn: turn,
            dueTurn: Number.isInteger(s.dueTurn) ? s.dueTurn : null,
            note: typeof s.label === 'string' ? s.label : '',
        });
        subs.push(out[out.length - 1]);
    }
    return { pledges: out, rootId: root.id, subs };
}

/**
 * 选下一步（缺省确定性规则）。
 *
 * 规则（代码判定，不靠模型自觉）：
 *   · 父承诺已 at_risk（子任务违约/超期）→ 返回 null 并标 at_risk——先裁决阻塞，
 *     循环不硬闯（与 taichu_deliberate 的「warnings 非空由用户裁决」同口径）；
 *   · 否则取**到期最早**的 open 子任务（无子任务则取父承诺本身）；
 *   · 无 dueTurn 的子任务排在有 dueTurn 的后面（先还旧账，与 pledgesDigest 同序）。
 *
 * @returns {step: object|null, atRisk: boolean, blocked: Array}
 */
export function nextStep(pledges, rootId, currentTurn) {
    const root = pledges.find((p) => p.id === rootId);
    if (root === undefined) throw new Error(`任务图不存在：${rootId}`);
    const status = parentPledgeStatus(pledges, rootId);
    if (status.status === 'at_risk') {
        const blocked = status.subs.filter((s) => s.status === 'broken' || (s.status === 'open' && Number.isInteger(s.dueTurn) && currentTurn > s.dueTurn));
        return { step: null, atRisk: true, blocked: blocked.map((s) => s.id) };
    }
    if (status.status === 'fulfilled') return { step: null, atRisk: false, done: true };
    const open = status.subs.length > 0
        ? pledges.filter((p) => p.parentId === rootId && p.status === 'open')
        : [root];
    if (open.length === 0) return { step: null, atRisk: false, done: true };
    open.sort((a, b) => (
        (Number.isInteger(a.dueTurn) ? a.dueTurn : Number.POSITIVE_INFINITY) - (Number.isInteger(b.dueTurn) ? b.dueTurn : Number.POSITIVE_INFINITY)
        || (a.createdTurn - b.createdTurn)
    ));
    return { step: open[0], atRisk: false, blocked: [] };
}

/**
 * 执行一步 + 反思（act → reflect 一条通道）。
 *
 * @param p {pledges, skills, rootId, stepId, action, run, turn, now}
 *   run = async (actionName, step) => {ok, note?} —— 调用方的真实执行体（工具调用）。
 *   执行成功 → 子任务 settle(fulfilled)；失败/抛错 → settle(broken) + skill 记 failure
 *   （失败是资产，照记不美化）；两种结果都过 taskFeedback 生成教训候选（broken 永远
 *   值得沉淀，fulfilled 只在超期时值得——learning.js 的口径）。
 * @returns {pledges, skills, settled, lesson, failed}
 *   lesson = 教训候选（调用方交 addCandidates 进 pending 池；null = 本轮无教训）
 */
export async function actAndReflect({ pledges, skills = [], rootId, stepId, run, turn, now }) {
    if (typeof run !== 'function') throw new Error('run 必填：(actionName, step) => {ok, note?}——执行体由调用方注入');
    if (!Number.isInteger(turn) || turn < 1) throw new Error('turn 必须是正整数');
    if (typeof now !== 'string' || now === '') throw new Error('now 必填（ISO 时间戳）');
    const step = pledges.find((p) => p.id === stepId);
    if (step === undefined) throw new Error(`步骤不存在：${stepId}`);
    if (step.status !== 'open') throw new Error(`步骤 ${stepId} 已结算为 ${step.status}——不能重复执行`);

    let result;
    try {
        result = await run(step.action, step);
        if (result === null || typeof result !== 'object' || typeof result.ok !== 'boolean') {
            throw new Error('run 必须返回 {ok: boolean}（可带 note）——执行结果必须显式报账');
        }
    } catch (e) {
        result = { ok: false, note: `执行抛错：${String(e?.message ?? e)}` };
    }

    // 反思①：技能回写（成功失败照记）
    const skillInput = {
        name: String(step.action ?? step.id),
        goal: step.note !== '' ? step.note : `任务图 ${rootId} 的步骤`,
        steps: [step.action],
        outcome: result.ok ? 'success' : 'failure',
        note: typeof result.note === 'string' ? result.note : '',
        source: 'agent-loop',
    };
    const sk = recordSkill(skills, skillInput, { turn, now });

    // 反思②：结算（单向状态机）
    let next = settlePledge(pledges, step.id, result.ok ? 'fulfilled' : 'broken', turn, {
        note: result.ok ? (skillInput.note || '执行成功') : `执行失败：${skillInput.note}`,
    });

    // 反思③：教训候选（broken 永远值得沉淀；fulfilled 只在超期时值得）
    const fb = taskFeedback(next, step.id, { turn, now, by: 'agent-loop' });
    return {
        pledges: next,
        skills: sk.skills,
        settled: next.find((p) => p.id === step.id),
        lesson: fb.lesson,
        failed: !result.ok,
    };
}

/**
 * 跑完一个任务图（plan → 循环 act → 直到全清或 at_risk）。
 *
 * 薄壳纪律：循环**只驱动到期最早的一步**（nextStep 的确定性规则），每步过
 * actAndReflect 全通道（技能回写 + 结算 + 教训候选）；父承诺 at_risk 时**停步**，
 * 把阻塞子任务摆出来交人裁决——不硬闯、不重试（重试策略归调用方，循环只报状态）。
 *
 * @param p {pledges, skills, rootId, actions, nextAction?, run, turn, now, maxSteps?}
 *   actions = 已登记的动作名表（Array）——nextAction 的选择必须命中其中之一；
 *   nextAction = (openSubs, rootId) => actionName 可选决策器（LLM 注入点）；
 *   缺省 = nextStep 的确定性顺序。
 * @returns {pledges, skills, lessons, log, status, blocked?}
 *   log = 每步审计行（step/status/note/turn）——循环全程可重放。
 */
export async function runTaskLoop({ pledges, skills = [], rootId, actions = [], nextAction = null, run, turn, now, maxSteps = 50 } = {}) {
    if (typeof run !== 'function') throw new Error('run 必填（执行体）');
    if (!Array.isArray(actions)) throw new Error('actions 必填：已登记的动作名数组——越权动作必须显式拒绝');
    const allowed = new Set(actions.map(String));
    let p = pledges;
    let sk = skills;
    const lessons = [];
    const log = [];
    let guard = 0;
    for (;;) {
        guard += 1;
        if (guard > Math.max(1, Number(maxSteps) || 50)) throw new Error(`任务图 ${rootId} 超过 ${maxSteps} 步未清（死循环防护）——检查 dueTurn 与 run 的失败率`);
        const sel = nextStep(p, rootId, turn);
        if (sel.atRisk) {
            // 停步不硬闯（治理红线）：把阻塞画成任务画布（确定性渲染，node_id 即 rowId）——
            // 调用方注入简报/交人裁决时用的就是这张图，不是黑箱总结
            const canvas = renderTaskCanvas({ rootId, pledges: p, skills: sk, currentTurn: turn });
            return { pledges: p, skills: sk, lessons, log, status: 'at_risk', blocked: sel.blocked, canvas, canvasLines: canvasLines(canvas) };
        }
        if (sel.step === null) {
            const ps = parentPledgeStatus(p, rootId);
            return { pledges: p, skills: sk, lessons, log, status: ps.status === 'fulfilled' ? 'done' : 'planned' };
        }
        // 决策器（opt-in LLM 注入点）：从 open 子任务里选一个动作名；不命中登记表即拒
        let target = sel.step;
        if (nextAction !== null) {
            if (typeof nextAction !== 'function') throw new Error('nextAction 必须是函数（调用方注入的决策器）');
            const openSubs = parentPledgeStatus(p, rootId).subs.filter((s) => s.status === 'open');
            const chosen = await nextAction(openSubs.map((s) => p.find((x) => x.id === s.id)), rootId);
            const hit = openSubs.map((s) => p.find((x) => x.id === s.id)).find((s) => s.action === chosen);
            if (hit === undefined || !allowed.has(hit.action)) {
                log.push({ step: sel.step.id, status: 'rejected', note: `决策器选中的动作「${String(chosen)}」不在登记表或未落子任务——回退确定性顺序` });
            } else {
                target = hit;
            }
        }
        const r = await actAndReflect({ pledges: p, skills: sk, rootId, stepId: target.id, run, turn, now });
        p = r.pledges;
        sk = r.skills;
        if (r.lesson !== null) lessons.push(r.lesson);
        log.push({ step: target.id, action: target.action, status: r.failed ? 'broken' : 'fulfilled', turn, note: r.settled.note });
    }
}
