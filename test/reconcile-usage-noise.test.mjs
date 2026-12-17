// test/reconcile-usage-noise.test.mjs — v0.24.0 三内核：
//   P0 读侧 reconcile（reconcileFacts，prime-memory 核对器纪律的词法版）；
//   P1 topN 使用口径 + 显式过时（usageStats / obsoleteTargets / forgetPlan obsoleteFirst）；
//   P2 纯规则噪声闸（templatedSignal / scheduleSignal / isNoisyStream，honcho organizer 形态）。
// 纪律：纯函数零 io；三块缺省关 / 不传 = 老行为零变化。

import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileFacts, quoteGrounded } from '../lib/reconcile.js';
import { usageStats, obsoleteTargets } from '../lib/usage.js';
import { templatedSignal, scheduleSignal, isNoisyStream, messageSkeleton } from '../lib/noise.js';
import { makeFeedbackRow } from '../lib/feedback.js';
import { forgetPlan } from '../lib/forget-plan.js';

// ── P0 reconcile ─────────────────────────────────────────────────────────
const F = (entity, key, value, turn, ev, extra = {}) => ({ rowId: `${entity}-${key}@${turn}`, entity, key, value, turn, ts: `t${turn}`, ...(ev ? { evidence: ev } : {}), ...extra }); // evidence 挂行字段（与真实账本行同形）

test('P0：三态判定——证据缺失一律 unverifiable，永不判冲突', () => {
    const facts = [
        F('用户', 'env', 'EKS', 3, { source: 's1', quote: '生产环境跑在 EKS' }),   // 语料里有 → supported
        F('用户', 'env', '双活', 5, { source: 's1', quote: '改成双活部署' }),        // 顶掉旧值 → superseded
        F('用户', 'region', 'ap1', 4, { source: 'sGONE', quote: '区域在 ap1' }),    // 语料不可得 → unverifiable
        F('用户', 'owner', 'zues', 6, { kind: 'asserted', source: '用户亲口' }),     // asserted → supported
    ];
    const r = reconcileFacts(facts, { corpusBySource: { s1: '生产环境跑在 EKS。后来改成双活部署。' } });
    const byKey = new Map(r.verdicts.map((v) => [`${v.entity}·${v.key}@${v.turn}`, v.state]));
    assert.equal(byKey.get('用户·env@3'), 'superseded', '旧值被第5轮顶掉 = 历史');
    assert.equal(byKey.get('用户·env@5'), 'supported', '现行值引文回核通过');
    assert.equal(byKey.get('用户·region@4'), 'unverifiable', '语料不可得 = 不判冲突');
    assert.equal(byKey.get('用户·owner@6'), 'supported', 'asserted 亲口 = supported');
    assert.equal(r.counts.superseded, 1);
    assert.equal(r.counts.unverifiable, 1);
    assert.equal(r.counts.supported, 2);
});

test('P0：引文核不上 = unverifiable（改写/截断都不算支持）', () => {
    const facts = [F('用户', 'env', 'EKS', 3, { source: 's1', quote: '生产跑 EKS 双集群' })];
    const r = reconcileFacts(facts, { corpusBySource: { s1: '生产环境跑在 EKS 上。' } });
    assert.equal(r.verdicts[0].state, 'unverifiable', '引文「生产跑 EKS 双集群」语料里没有 = 核不上');
    // quoteGrounded 是纯函数：空白归一后包含才算落地
    assert.equal(quoteGrounded('生产 跑 在 EKS', '生产跑在EKS。'), true, '空白归一后可核');
    assert.equal(quoteGrounded('EKS', '生产跑在 EKS。'), false, '<4 字无证明力');
});

test('P0：as-of 时点——upTo 只看那个时点的竞逐族', () => {
    const facts = [
        F('用户', 'env', 'EKS', 3, { source: 's1', quote: '生产环境跑在 EKS' }),
        F('用户', 'env', '双活', 5, { source: 's1', quote: '改成双活' }),
    ];
    // 截至第 4 轮：双活（第5轮）还没落账，EKS 是现行
    const r4 = reconcileFacts(facts, { upTo: 4, corpusBySource: { s1: '生产环境跑在 EKS。' } });
    assert.deepEqual(r4.verdicts.map((v) => [v.turn, v.state]), [[3, 'supported']], 'upTo=4 只看到第3轮且它仍是现行');
});

// ── P1 usage / obsolete ──────────────────────────────────────────────────
test('P1：usageStats——进榜才算 attempts，判 used 才算使用，rate=used/attempts', () => {
    const rows = [
        makeFeedbackRow({ turn: 1, now: 't', query: 'q', hits: [
            { source: '文档A', verdict: 'used' },
            { source: '文档B', verdict: 'ignored' },
        ]}),
        makeFeedbackRow({ turn: 2, now: 't', query: 'q', hits: [
            { source: '文档A', verdict: 'used' },
            { source: '文档B', verdict: 'wrong' },
        ]}),
    ];
    const st = usageStats(rows);
    assert.equal(st.length, 2);
    const A = st.find((s) => s.source === '文档A');
    const B = st.find((s) => s.source === '文档B');
    assert.equal(A.attempts, 2);
    assert.equal(A.used, 2);
    assert.equal(A.rate, 100, 'A 两次进榜两次 used = 100%');
    assert.equal(B.attempts, 2);
    assert.equal(B.used, 0);
    assert.equal(B.ignored, 1);
    assert.equal(B.wrong, 1);
    assert.equal(B.rate, 0, 'B 进榜两次但没 used = 0%（召回了没人用 = 遗忘前兆）');
});

test('P1：obsolete verdict 必须指认到键（缺 target 拒收；有 target 才落）', () => {
    assert.throws(() => makeFeedbackRow({ turn: 1, now: 't', hits: [{ source: 's', verdict: 'obsolete' }] }), /target/, '缺 target 拒收');
    const row = makeFeedbackRow({ turn: 1, now: 't', hits: [{ source: '用户', verdict: 'obsolete', target: { entity: '用户', key: 'env' } }] });
    assert.deepEqual(row.hits[0].target, { entity: '用户', key: 'env' });
});

test('P1：obsoleteTargets 收指认键；forgetPlan obsoleteFirst 把它们排队首（缺省零变化）', () => {
    const fb = [makeFeedbackRow({ turn: 1, now: 't', hits: [{ source: '用户', verdict: 'obsolete', target: { entity: '用户', key: 'env' } }] })];
    const targets = obsoleteTargets(fb);
    assert.equal(targets.has(`用户\u0000env`), true);
    assert.equal(targets.get(`用户\u0000env`).count, 1);
    // 造一批事实：用户·env 弱激活（被声明过时），另一键强激活
    const facts = [
        F('用户', 'env', 'EKS', 1),
        F('部署', '策略', '蓝绿', 9),
    ];
    // 缺省（不传 obsoleteFirst）：弱激活优先 → 用户·env（轮1，最旧）排前
    const base = forgetPlan(facts, { currentTurn: 9, memoryLimit: 0, feedbackRows: fb });
    assert.ok(Array.isArray(base.plan));
    // 传 obsoleteFirst：被声明过时的 用户·env 排队首
    const boosted = forgetPlan(facts, { currentTurn: 9, memoryLimit: 0, feedbackRows: fb, obsoleteFirst: obsoleteTargets(fb) });
    assert.equal(boosted.plan[0].entity, '用户');
    assert.equal(boosted.plan[0].key, 'env', '过时效键排撤除队首');
});

test('P1：sourceScores 对 obsolete verdict 零感知（老三 verdict 不动）', async () => {
    const { sourceScores } = await import('../lib/feedback.js');
    const rows = [makeFeedbackRow({ turn: 1, now: 't', hits: [{ source: 'S', verdict: 'obsolete', target: { entity: 'e', key: 'k' } }] })];
    const map = sourceScores(rows);
    // obsolete 不是 used/ignored/wrong → 不进 adjust 权重（该 source 无 used/wrong 计分）
    assert.equal(map.get('S')?.adjust, 0, 'obsolete 不产生排序权重（它只管撤除，不管重排）');
});

// ── P2 噪声闸 ─────────────────────────────────────────────────────────────
test('P2：templatedSignal——≥70% 同一开头骨架 = 机器流指纹', () => {
    const msgs = [
        '告警：磁盘 N% 满了',
        '告警：CPU 负载 N',
        '告警：内存 N MB',
        '告警：网络延迟 N ms',
        '今天中午吃什么',
    ];
    const r = templatedSignal(msgs);
    assert.equal(r.templated, true, '5 条里 4 条同开头「告警：」= 80% ≥ 70%');
    // 正常对话流：开头各异
    const human = templatedSignal(['帮我看看这个 bug', '明天开会', '把依赖升一下', '中午吃什么', 'CI 挂了帮我修']);
    assert.equal(human.templated, false, '真人对话开头各异 = 非模板');
});

test('P2：messageSkeleton 抠掉变量位后留骨架', () => {
    assert.equal(messageSkeleton('CI 第 12 次失败，见 https://ci.x/r/12'), 'CI 第 N 次失败，见 §');
    assert.equal(messageSkeleton('磁盘 87% 满'), '磁盘 N % 满');
});

test('P2：scheduleSignal——等距间隔 = 机器节奏；乱序/缺失如实返回', () => {
    const at = [0, 60000, 120000, 180000, 240000]; // 每 60s 一条
    assert.equal(scheduleSignal(at).scheduled, true, '严格等距 = 机器节奏');
    assert.equal(scheduleSignal([0, 1000, 30000, 99000]).scheduled, false, '乱序间隔');
    assert.equal(scheduleSignal([0, 1000]).scheduled, false, '样本不足（<5 条）');
});

test('P2：isNoisyStream 置信度分档（双信号 high / 单 low / 无 none）', () => {
    const machine = Array.from({ length: 6 }, (_, i) => `告警：指标 ${i} 越限`);
    assert.equal(isNoisyStream(machine).noisy, 'low', '只有 templated 一信号 = low');
    const both = isNoisyStream(machine, { atMs: [0, 60000, 120000, 180000, 240000, 300000] });
    assert.equal(both.noisy, 'high', 'templated + schedule 双信号 = high');
    const human = isNoisyStream(['帮我修 bug', '明天开会', '升依赖', '中午吃啥', 'CI 挂了']);
    assert.equal(human.noisy, 'none', '真人对话无信号');
});
