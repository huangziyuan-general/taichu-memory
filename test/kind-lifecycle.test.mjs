// test/kind-lifecycle.test.mjs — kind 感知生命周期（F）+ 停摆队列三问（G）（v0.22.0，借鉴 sleep）：
//   F：同一「静默」对不同 kind 不是同一个数——fact 短窗、preference 长窗、warning 最长，
//     每个数字的理由随表走（防后人把它改回去）；quietWindow 纯读、只点名，不 drop 不 demote。
//   G：久静候选的三种静默是三个不同事实（没人再学 / 从没被服务 / 塞了却没人理），
//     doctor 按 kind 窗口拆开点名，各配一个动作（confirm / 批量 reject / keep 停放）；
//     人显式 keep 窗口内三问全静默；全 report-only（不删不降权）。
// 锁三条纪律：理由随表走（window.why 可审计）；未知 kind = flat 缺省（旧数据零漂移）；
// 缺 currentTurn = 零变化（stale/unused 恒 false）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { quietWindow, KIND_LIFETIME, KIND_LIFETIME_DEFAULT } from '../lib/decay.js';
import { stalledQueueFindings, memoryDoctor } from '../lib/doctor.js';

test('F：kind 窗口表 + 理由随表走（每个数字有 why，防后人改回去）', () => {
    assert.equal(Object.keys(KIND_LIFETIME).sort().join(','), 'fact,preference,procedure,warning');
    for (const k of Object.keys(KIND_LIFETIME)) {
        assert.ok(KIND_LIFETIME[k].staleTurns > 0, `${k}.staleTurns 正数`);
        assert.ok(KIND_LIFETIME[k].unusedTurns >= KIND_LIFETIME[k].staleTurns, 'unused 窗 ≥ stale 窗（从没服务比没人再学更久）');
        assert.match(KIND_LIFETIME[k].why, /./, '每个窗口都带理由');
    }
    // 偏好比事实慢（人的陈述是慢变量）
    assert.ok(KIND_LIFETIME.preference.staleTurns > KIND_LIFETIME.fact.staleTurns);
    // 告警最长寿
    assert.ok(KIND_LIFETIME.warning.staleTurns >= KIND_LIFETIME.preference.staleTurns);
    assert.match(KIND_LIFETIME_DEFAULT.why, /flat/);
});

test('F：quietWindow 按 kind 判静默（warning 52 轮内不 stale，fact 早过窗）', () => {
    const fact = { kind: 'fact', turn: 1, lastActivityTurn: 1 };
    const warn = { kind: 'warning', turn: 1, lastActivityTurn: 1 };
    assert.equal(quietWindow(fact, { currentTurn: 10 }).stale, true, 'fact 第9轮静默 > 2 轮窗');
    assert.equal(quietWindow(warn, { currentTurn: 10 }).stale, false, 'warning 第9轮静默 < 13 轮窗');
    assert.equal(quietWindow(warn, { currentTurn: 20 }).stale, true, 'warning 第19轮静默 > 13 轮窗');
});

test('F：未知 kind = flat 缺省（旧数据零漂移）+ 缺 currentTurn = 零变化', () => {
    const row = { kind: 'mystery-kind', turn: 1, lastActivityTurn: 1 };
    const w = quietWindow(row, { currentTurn: 50 });
    assert.equal(w.kind, null, '未知 kind 归 null');
    assert.deepEqual([w.window.staleTurns, w.window.unusedTurns], [KIND_LIFETIME_DEFAULT.staleTurns, KIND_LIFETIME_DEFAULT.unusedTurns]);
    // 缺 currentTurn：stale/unused 恒 false（零变化）
    const noClock = quietWindow({ kind: 'fact', turn: 1 }, {});
    assert.equal(noClock.stale, false);
    assert.equal(noClock.unused, false);
});

test('F：keep 窗口内静默期豁免（人显式「停在这里 N 轮」可表达）', () => {
    const row = { kind: 'fact', turn: 1, lastActivityTurn: 1 };
    assert.equal(quietWindow(row, { currentTurn: 50, keptUntil: 60 }).stale, false, 'keep 到 60 轮，现在 50 = 豁免');
    assert.equal(quietWindow(row, { currentTurn: 50, keptUntil: 60 }).kept, true);
    assert.equal(quietWindow(row, { currentTurn: 70, keptUntil: 60 }).stale, true, 'keep 到期后三问复活');
});

test('F：unused 需「从没被服务过」（servedCount=0）——服务过就不是停摆堆积', () => {
    assert.equal(quietWindow({ kind: 'fact', turn: 1, servedCount: 0 }, { currentTurn: 50 }).unused, true);
    assert.equal(quietWindow({ kind: 'fact', turn: 1, servedCount: 3 }, { currentTurn: 50 }).unused, false, '被服务过 ≠ never-served');
});

test('G：三问各报各的（同一条久静候选按事实分型，不笼统报「堆积」）', () => {
    const cands = [
        { rowId: 'C1', status: 'pending', kind: 'fact', turn: 1, lastActivityTurn: 1, servedCount: 0 },        // 从没服务 + 久静 → never-served
        { rowId: 'C2', status: 'pending', kind: 'fact', turn: 1, lastActivityTurn: 30 },                       // 有活动但已静默超窗 → unrediscovered
        { rowId: 'C3', status: 'pending', kind: 'fact', turn: 1, lastActivityTurn: 40, lastServedTurn: 40, servedCount: 2 }, // 塞过2次无人理 → served-ignored
        { rowId: 'C4', status: 'pending', kind: 'fact', turn: 49, lastActivityTurn: 49 },                     // 新鲜 → 静默
        { rowId: 'C5', status: 'accepted', kind: 'fact', turn: 1, lastActivityTurn: 1 },                       // 非 pending → 不管
    ];
    const r = stalledQueueFindings(cands, { currentTurn: 50 });
    const types = r.findings.map((f) => f.type).join(',');
    assert.match(types, /stalled-never-served/);
    assert.match(types, /stalled-unrediscovered/);
    assert.match(types, /stalled-served-ignored/);
    assert.equal(r.counts.unused, 1);
    assert.equal(r.counts.stale, 1);
    assert.equal(r.counts.servedIgnored, 1);
    assert.ok(!r.findings.some((f) => f.candidate === 'C4'), '新鲜候选不报');
    assert.ok(!r.findings.some((f) => f.candidate === 'C5'), '非 pending 不报');
});

test('G：keep 窗口内三问全静默 + minServedIgnored 可调', () => {
    const c = [{ rowId: 'C1', status: 'pending', kind: 'fact', turn: 1, lastActivityTurn: 1, servedCount: 0, keptUntil: 100 }];
    assert.equal(stalledQueueFindings(c, { currentTurn: 50 }).findings.length, 0, 'keep 到 100 轮 = 三问豁免');
    const c2 = [{ rowId: 'C1', status: 'pending', kind: 'fact', turn: 1, lastActivityTurn: 40, lastServedTurn: 40, servedCount: 1 }];
    assert.equal(stalledQueueFindings(c2, { currentTurn: 50 }).counts.servedIgnored, 0, '1 次服务 < 缺省 2 = 不判停摆');
    assert.equal(stalledQueueFindings(c2, { currentTurn: 50, minServedIgnored: 1 }).counts.servedIgnored, 1, '阈值可配');
});

test('G：接进 memoryDoctor（传 currentTurn 才产三问，缺省零变化）', () => {
    const cands = [
        { rowId: 'C1', status: 'pending', kind: 'fact', turn: 1, lastActivityTurn: 1, servedCount: 0 },
    ];
    const withClock = memoryDoctor({ facts: [], candidates: cands, currentTurn: 50 });
    assert.ok(withClock.findings.some((f) => f.type === 'stalled-never-served'), '带 currentTurn → 三问进 findings');
    const noClock = memoryDoctor({ facts: [], candidates: cands });
    assert.ok(!noClock.findings.some((f) => f.type.startsWith('stalled-')), '缺 currentTurn = 零变化');
});
