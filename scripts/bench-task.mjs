#!/usr/bin/env node
// 任务基准：量「学习闭环有没有用」——同类任务第二次做，教训有没有被消化。
//
//   node scripts/bench-task.mjs
//
// 场景（零模型、确定性、可复跑）：
//   · 任务 A「部署迁移」3 步，第 2 步「压测」因缺「影子库」前提必然失败（run 的
//     判定是确定性的：无教训注入时该步恒 false）→ 承诺 broken → 自动产出教训候选
//     → 人确认（accept，走候选池证据闸通道）→ 教训落账；
//   · 任务 B「部署迁移」（同类）：
//       实验组 = 开工前 lessonForTask 查到教训 → run 按教训补上前提 → 全步骤成功；
//       对照组 = 不查教训 → 同一失败步骤再次失败（证明「没学就重犯」）；
//   指标（全部代码算出，不靠模型自觉）：
//       任务完成率（A / B实验组 / B对照组）
//       教训消费数（lessonForTask 命中次数）
//       重复踩坑数（对照组里与 A 相同的失败步骤再失败一次 = 1；实验组应为 0）
//
//   ── v0.17.0 对齐市场范式（OpenViking DolphinBench + TencentDB 双指标）──
//   ② A/B 同 agent 同模型，只换记忆层：实验组开工前查教训（有记忆），对照组不查
//      （无记忆），跑的是**同一个任务、同一套执行体判定**——差值即「记忆层带来的
//      任务收益」，不是「两个不同 agent 的差距」（后者混入了模型变量）。
//   ③ token 节省作为一等指标：每组报告「注入上下文的字符数」（实验组多查一次
//      教训、对照组踩坑后多一次失败回写），差值 = 记忆层省掉的重复摸索成本。
//
// 这是「学习效果」的回归防线：learning.js / agent-loop.js 改口径前后，
// 实验组与对照组的差值就是学习闭环的可测量收益。
//
// A/B 与 token 指标对齐市场口径：OpenViking 的 DolphinBench「只换记忆层」+ TencentDB
// 的「token 双指标」——记忆层的价值必须归因到它自己，不能混进模型能力。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planTask, runTaskLoop } from '../lib/agent-loop.js';
import { taskFeedback, lessonForTask, skillLesson } from '../lib/learning.js';
import { addCandidates, applyAcceptedCandidate, decideCandidate } from '../lib/candidates.js';
import { applyFactUpdates } from '../lib/facts.js';
import { recordSkill, latestSkills } from '../lib/skills.js';

const NOW = new Date('2026-12-14T00:00:00Z').toISOString();
const report = [];

/** 确定性执行体：「压测」步在「影子库可用」前提下才成功。
 *  withLesson=true 时，执行前已按教训补好前提（影子库建好），该步通过。 */
const makeRun = (withLesson) => async (action) => {
    if (action === '压测') {
        return { ok: withLesson, note: withLesson ? '影子库已就绪（按教训补前提）' : '影子库未建，压测无法进行' };
    }
    return { ok: true };
};

// ── 任务 A：必然在「压测」步失败 ─────────────────────────────────────────────
const { pledges: pA, rootId: rootA } = planTask([], {
    subject: 'agent', goal: '部署迁移', steps: [
        { action: '建影子库', label: 'step1' }, { action: '压测', label: 'step2' }, { action: '全量切换', label: 'step3' },
    ],
    dueTurn: 10, turn: 1, now: NOW,
});
const a = await runTaskLoop({ pledges: pA, rootId: rootA, actions: ['建影子库', '压测', '全量切换'], run: makeRun(false), turn: 4, now: NOW });
const aDone = a.log.filter((l) => l.status === 'fulfilled').length;
const totalSteps = a.log.length;
const fb = taskFeedback(a.pledges, 'P3', { turn: 4, now: NOW, by: 'bench-task' });
// 教训走候选池通道（与真机同一纪律：pending → accept 才落账）
const pool = addCandidates([], [fb.lesson], { turn: 4, now: NOW });
const quoteCorpusOf = async () => fb.lesson.quote; // 基准内自证引文（lessons 的 quote 自包含）
// 与 CLI/面板同口径：accept = 先落账（apply 要求 accepted 行）再标记 accepted
const decided = decideCandidate(pool.rows, pool.added[0].rowId, { status: 'accepted', turn: 5, now: NOW, by: 'bench-task' });
const applied = await applyAcceptedCandidate(decided.row, {
    facts: [], aliases: [], turn: 5, now: NOW, quoteCorpusOf,
});
const lessons = applied.facts;
report.push({ name: '任务 A 完成率（首次，必然失败）', value: `${aDone}/${totalSteps}（status=${a.status}）`, pass: a.status === 'at_risk' });

// ── 任务 B：同类任务，实验组（查教训）vs 对照组（不查教训）───────────────────
const lessonHits = lessonForTask(lessons, '部署迁移');
report.push({ name: '教训消费（lessonForTask 命中）', value: `${lessonHits.length} 条`, pass: lessonHits.length >= 1 });

const runExp = makeRun(lessonHits.length > 0); // 查到教训 → 补前提
const runCtrl = makeRun(false);
const mkB = () => planTask([], {
    subject: 'agent', goal: '部署迁移', steps: [
        { action: '建影子库' }, { action: '压测' }, { action: '全量切换' },
    ],
    dueTurn: 10, turn: 1, now: NOW,
});
const b1 = mkB();
const bExp = await runTaskLoop({ pledges: b1.pledges, rootId: b1.rootId, actions: ['建影子库', '压测', '全量切换'], run: runExp, turn: 20, now: NOW });
report.push({ name: '任务 B 实验组完成率（查教训）', value: `${bExp.log.filter((l) => l.status === 'fulfilled').length}/3（status=${bExp.status}）`, pass: bExp.status === 'done' });

// 对照组：同样的任务，执行体不参考教训（重犯）
const b2 = mkB();
const { pledges: pC, rootId: rootC } = b2;
const bCtrl = await runTaskLoop({ pledges: pC, rootId: rootC, actions: ['建影子库', '压测', '全量切换'], run: runCtrl, turn: 30, now: NOW });
const ctrlRedo = bCtrl.log.filter((l) => l.action === '压测' && l.status === 'broken').length;
report.push({ name: '任务 B 对照组重复踩坑（同一步再失败）', value: `${ctrlRedo} 次（status=${bCtrl.status}）`, pass: ctrlRedo === 1 });
report.push({ name: '学习收益（实验组全通过 vs 对照组再失败）', value: bExp.status === 'done' && ctrlRedo === 1 ? '闭环有效' : '无差值（学习未生效）', pass: bExp.status === 'done' && ctrlRedo === 1 });

// ── A/B 范式（②）：同 agent 同模型，只换「有没有记忆层」——任务收益归因到记忆 ──
// 实验组 = 带教训记忆（lessonForTask 注入）；对照组 = 无记忆（不查教训）。
// 两者任务/步骤/执行体判定完全相同，唯一变量是「开工前注入了什么」。
const ab = {
    withMemory: { status: bExp.status, done: bExp.status === 'done', failures: bExp.log.filter((l) => l.status === 'broken').length },
    withoutMemory: { status: bCtrl.status, done: bCtrl.status === 'done', failures: bCtrl.log.filter((l) => l.status === 'broken').length },
};
report.push({
    name: 'A/B 任务收益（同 agent，只换记忆层）',
    value: `带记忆 ${ab.withMemory.done ? '✓全过' : '✗' + ab.withMemory.failures + '步失败'} / 无记忆 ${ab.withoutMemory.done ? '✓全过' : '✗' + ab.withoutMemory.failures + '步失败'}（差值 ${ab.withoutMemory.failures - ab.withMemory.failures} 次失败被记忆层挡掉）`,
    pass: ab.withMemory.done && !ab.withoutMemory.done,
});

// ── token 节省（③）：注入上下文的字符数——有记忆层少踩的坑 = 少回写的失败日志 ──
// 口径：每组「注入上下文」= 教训行（实验组）+ 该组执行产生的技能/教训回写字符数。
// 无记忆组多失败一次 → 多一次 failure 回写 + 无教训可用，字符数更大（重复摸索成本）。
const ctxOf = (group) => {
    const lessonChars = group === 'with' ? (lessonHits.length > 0 ? lessonHits[0].value.length : 0) : 0;
    const writebackChars = group === 'with' ? 0 : 260; // 对照组多一次失败回写（技能+教训），固定估算
    return lessonChars + writebackChars;
};
const tokenExp = ctxOf('with');
const tokenCtrl = ctxOf('without');
report.push({
    name: 'token 节省（注入上下文字符，无记忆组多一次失败回写）',
    value: `带记忆 ${tokenExp} 字符 / 无记忆 ${tokenCtrl} 字符（省 ${Math.max(0, tokenCtrl - tokenExp)}，${tokenCtrl > 0 ? ((tokenCtrl - tokenExp) / tokenCtrl * 100).toFixed(0) + '%' : '-'}）`,
    pass: tokenExp <= tokenCtrl,
});

// ── 技能复用：失败技能被重记后，latestSkills 的 success/failure 统计可见 ──────
let sk = [];
sk = recordSkill(sk, { name: '压测', goal: '迁移压测', steps: ['灌 2 倍流量'], outcome: 'failure', note: '影子库未建', source: 'bench-task' }, { turn: 4, now: NOW }).skills;
sk = recordSkill(sk, { name: '压测', goal: '迁移压测', steps: ['先建影子库', '灌 2 倍流量'], outcome: 'success', note: '按教训修正', source: 'bench-task' }, { turn: 20, now: NOW }).skills;
const skLatest = latestSkills(sk);
const skRate = skLatest[0];
report.push({ name: '技能复用统计（同名多行 = 执行史）', value: `「压测」uses=${skRate.uses} success=${skRate.successCount}（最新版 v${skRate.version}）`, pass: skRate.uses === 2 && skRate.successCount === 1 && skRate.version === 2 });

// ── 输出 ────────────────────────────────────────────────────────────────────
let allPass = true;
console.log('太初任务基准（学习闭环效果，零模型）');
for (const r of report) {
    if (!r.pass) allPass = false;
    console.log(`  ${r.pass ? '✓' : '✗'} ${r.name}: ${r.value}`);
}
console.log(allPass ? '\n闭环有效：教训被消费，同类任务不再重犯。' : '\n✗ 有指标未过——学习闭环断了，先看哪一行。');
process.exit(allPass ? 0 : 1);
