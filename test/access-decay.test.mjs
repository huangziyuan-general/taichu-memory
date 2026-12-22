// test/access-decay.test.mjs — 访问加权衰减（v0.19.0，借鉴 ai-memory access reinforcement：
// 真实「被用过」的记忆衰减更慢，只增不减、对数封顶）。
//
// 锁三条纪律：
//   ① 只增不减：accessFactor(n) ≥ 1 恒成立（误计一次访问的后果是少衰减一点，
//      绝不是加速遗忘——与 ai-memory 同一安全侧）；
//   ② 对数封顶：n=1 倍 1.25、n=3 倍 1.5、n=15 倍 2.0——常用记忆提权有上限，
//      不挤垮时间衰减的主序；
//   ③ 零变化红线：无反馈 / n=0 → 分数与 0.18.x 的 attentionScore 逐位一致。

import test from 'node:test';
import assert from 'node:assert/strict';
import { accessFactor, usedAccess, attentionScore, attentionScoreWithAccess } from '../lib/decay.js';
import { makeFeedbackRow } from '../lib/feedback.js';
import { factsDigest } from '../lib/facts.js';

const NOW = '2026-12-15T00:00:00Z';
const ev = { kind: 'asserted', source: 'test' };

test('红线①②：accessFactor 只增不减、对数封顶', () => {
    assert.equal(accessFactor(0), 1);
    assert.equal(accessFactor(-5), 1, '负数按 0 处理（不降权）');
    assert.equal(accessFactor(1.5), 1, '非整数按 0 处理（计数只认整数）');
    const ladder = [accessFactor(1), accessFactor(3), accessFactor(15)];
    assert.ok(ladder[0] < ladder[1] && ladder[1] < ladder[2], '单调增');
    assert.ok(ladder[0] < 1.3, `n=1 倍率 ${ladder[0].toFixed(3)}`);
    assert.ok(Math.abs(ladder[2] - 2.0) < 1e-9, 'n=15 ≈ 2.0（log2(16)/4）');
    assert.ok(accessFactor(1000) < 4, '提权有量级上限');
});

test('usedAccess：只数 verdict=used（ignored/wrong 不算访问，被注入 ≠ 被使用）', () => {
    const rows = [
        makeFeedbackRow({ turn: 1, now: NOW, hits: [{ source: 's1', verdict: 'used' }] }),
        makeFeedbackRow({ turn: 2, now: NOW, hits: [{ source: 's1', verdict: 'used' }, { source: 's2', verdict: 'wrong' }] }),
        makeFeedbackRow({ turn: 3, now: NOW, hits: [{ source: 's1', verdict: 'ignored' }] }),
    ];
    assert.equal(usedAccess(rows, 's1'), 2, 's1 两次 used（ignored 不算）');
    assert.equal(usedAccess(rows, 's2'), 0, 'wrong 不算访问');
    assert.equal(usedAccess(rows, 'nope'), 0);
    assert.equal(usedAccess(rows, ''), 0);
});

test('红线③：无访问 = 旧行为逐位一致（零变化）', () => {
    const row = { turn: 1, importance: 80, evidence: ev };
    assert.equal(attentionScoreWithAccess(row, 101, { halfLifeTurns: 100, accessUsed: 0 }),
        attentionScore(row, 101, { halfLifeTurns: 100 }));
    // 有访问 = 同一行提权（只增）
    const boosted = attentionScoreWithAccess(row, 101, { halfLifeTurns: 100, accessUsed: 3 });
    assert.ok(boosted > attentionScore(row, 101, { halfLifeTurns: 100 }));
});

test('factsDigest：被 used 过的来源在账本里排前（同一新近度下访问提权）', () => {
    // 两条同 turn 同重要度、不同来源的事实；s-hot 被 used 过 3 次
    const facts = [
        { entity: '用户', key: 'a', value: '1', turn: 1, importance: 50, rowId: 'F1-0', evidence: { kind: 'asserted', source: 's-cold' } },
        { entity: '用户', key: 'b', value: '2', turn: 1, importance: 50, rowId: 'F2-0', evidence: { kind: 'asserted', source: 's-hot' } },
    ];
    const fb = [
        makeFeedbackRow({ turn: 2, now: NOW, hits: [{ source: 's-hot', verdict: 'used' }] }),
        makeFeedbackRow({ turn: 3, now: NOW, hits: [{ source: 's-hot', verdict: 'used' }] }),
        makeFeedbackRow({ turn: 4, now: NOW, hits: [{ source: 's-hot', verdict: 'used' }] }),
    ];
    // 缺省 = 旧行为（来源 a 在前：先写入）
    const oldOrder = factsDigest(facts, { currentTurn: 20, halfLifeTurns: 100 });
    assert.match(oldOrder[0], /a/);
    // 带反馈 = 被用过的 b 提前排
    const newOrder = factsDigest(facts, { currentTurn: 20, halfLifeTurns: 100, feedbackRows: fb });
    assert.match(newOrder[0], /b/, `被 used 的来源应提权排前：${newOrder.join(' | ')}`);
});

test('origin=auto 行在简报排序里降权（R3：未经确认的事实天然比用户确认过的低一档）', () => {
    // 两条同 turn 同重要度：origin=user vs origin=auto
    const facts = [
        { entity: '用户', key: 'user', value: 'u', turn: 1, importance: 50, rowId: 'F1-0', origin: 'user', evidence: { kind: 'asserted', source: 's' } },
        { entity: '用户', key: 'auto', value: 'a', turn: 1, importance: 50, rowId: 'F2-0', origin: 'auto', evidence: { kind: 'asserted', source: 's' } },
    ];
    const order = factsDigest(facts, { currentTurn: 2, halfLifeTurns: 100 });
    assert.match(order[0], /user/, `user 确认过的应排 auto 前：${order.join(' | ')}`);
});
