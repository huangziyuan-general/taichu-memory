// test/actr.test.mjs — ACT-R 统一记忆激活值（v0.21.0，借鉴 MemoryBear 遗忘引擎 actr_calculator）：
// R = offset + (1-offset)·exp(-λ·t / Σ(I·t_k^(-d)))——最近度 + 完整访问史 + 重要度熔进一个值，
// offset 保底（「老而不忘」有数学落点）。纯函数零 io，轮号制不读时钟，opt-in 缺省关闭。
// 锁三条纪律：
//   ① 保底项：再久没碰也不低于 offset（pinned 行恒 1）；
//   ② 访问史提权：被反复真实访问的行，激活高于同轮次的一次性行（安全方向）；
//   ③ 确定性：同输入同输出，无随机、无时钟（时间锚由 currentTurn 传入）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { actrActivation, accessHistoryTurns, ACR_DEFAULTS } from '../lib/decay.js';

const F = (entity, key, value, turn, extra = {}) => ({ entity, key, value, turn, ts: `t${turn}`, ...extra });

test('边界：pinned 恒 1 / 缺时间锚 = 1 / 空访问史且无行自身 turn = 1', () => {
    const row = F('用户', '部署环境', 'EKS', 10);
    assert.equal(actrActivation(row, [], 1000, { pinned: true }), 1, 'pinned 不吃衰减');
    assert.equal(actrActivation(row, [], null), 1, '无 currentTurn 不衰减');
    assert.equal(actrActivation(row, [], 10), 1, '本轮刚访问（t=0）= 满激活');
});

test('保底项：很久没碰 + 低重要度 → 落在 offset 地板附近（不降到 0）', () => {
    const row = F('团队', '口号', '冲冲冲', 1, { importance: 50 });
    const r = actrActivation(row, [], 1000);
    assert.ok(r >= ACR_DEFAULTS.offset - 1e-9, `激活 ${r} 不低于 offset ${ACR_DEFAULTS.offset}`);
    assert.ok(r <= ACR_DEFAULTS.offset + 1e-9, '久访未碰应收敛到地板（不该更高）');
});

test('访问史提权：同一行被反复真实访问，激活高于从没被访问的（安全方向）', () => {
    const used = F('用户', '部署环境', 'EKS', 10, { importance: 70 });
    const ignored = F('用户', '备用口号', 'x', 10, { importance: 70 });
    // 常用行：访问史到第 95 轮；冷行：只有创建那一次
    const rUsed = actrActivation(used, [30, 60, 95], 100);
    const rCold = actrActivation(ignored, [], 100);
    assert.ok(rUsed > rCold, `常用 ${rUsed} 应高于 冷 ${rCold}`);
});

test('确定性：同输入连算两次逐位相同（无随机/无时钟）', () => {
    const row = F('用户', '部署环境', 'EKS', 5, { importance: 80 });
    const a = actrActivation(row, [20, 40], 50);
    const b = actrActivation(row, [20, 40], 50);
    assert.equal(a, b);
    assert.ok(Number.isFinite(a) && a >= 0 && a <= 1, '激活值在 [0,1]');
});

test('参数可调：offset=0 时可掉到地板 0（不保底）；d 越大衰减越快', () => {
    const row = F('团队', '口号', 'x', 1, { importance: 50 });
    const withOffset = actrActivation(row, [], 500, { offset: ACR_DEFAULTS.offset });
    const noOffset = actrActivation(row, [], 500, { offset: 0 });
    assert.ok(noOffset <= withOffset, 'offset=0 地板更低');
    const fast = actrActivation(row, [], 100, { decayConstant: 1.0 });
    const slow = actrActivation(row, [], 100, { decayConstant: 0.1 });
    assert.ok(fast <= slow, 'd 大 = 历史贡献衰减快 = 激活更低');
});

test('accessHistoryTurns：只收 verdict=used（ignored/wrong 不算访问），同轮多 hit 记一次，升序', () => {
    const rows = [
        { turn: 1, hits: [{ source: 's', verdict: 'used' }, { source: 's', verdict: 'used' }] }, // 同轮两次 = 记一次
        { turn: 5, hits: [{ source: 's', verdict: 'ignored' }, { source: 'other', verdict: 'used' }] }, // ignored 不算、other 不算 s
        { turn: 3, hits: [{ source: 's', verdict: 'used' }] },
        { turn: 2, hits: [] },
    ];
    assert.deepEqual(accessHistoryTurns(rows, 's'), [1, 3]);
    assert.deepEqual(accessHistoryTurns(rows, ''), []);
    assert.deepEqual(accessHistoryTurns([], 's'), []);
    assert.deepEqual(accessHistoryTurns(null, 's'), [], 'null 输入不抛');
});
