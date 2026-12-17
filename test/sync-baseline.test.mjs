// test/sync-baseline.test.mjs — 共享同步 baseline+delta（v0.16.0：团队共享升级）。
//
// 锁三条纪律（复用 applyExchange 的合并/幂等/拒收，基线+delta 只是分批发包方式）：
//   ① 基线 = 全量行 + 全量指纹，一次性吸收（整包 digest 进收据，幂等）；
//   ② 增量 = 基线之后的新行 + baselineId；没吸收过该基线就拒收（delta 缺基线会漏行）；
//   ③ 基线/delta 与普通交换包共用内容指纹去重（同一行重放零副作用）。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    buildExchange, applyExchange,
    buildBaseline, buildDelta, absorbBaseline, absorbDelta,
} from '../lib/sync.js';

const row = (v, author, turn) => ({ entity: '用户', key: '部署环境', value: v, author, space: 'ops', turn });

test('红线①：基线一次性吸收，重放幂等（整包 digest 进收据）', () => {
    const base = buildBaseline([row('EKS', 'a', 1), row('ACK', 'a', 5)], { from: 'a', space: 'ops', ledger: 'facts' });
    assert.equal(base.kind, 'baseline');
    assert.equal(base.baselineId, base.id);
    const r1 = absorbBaseline([], base);
    assert.equal(r1.appended.length, 2);
    assert.equal(r1.receipts[0].kind, 'baseline'); // 收据打了基线标记（delta 校验用）
    const r2 = absorbBaseline(r1.receipts, base); // 重放
    assert.equal(r2.appended.length, 0);
    assert.equal(r2.skipped, 2);
});

test('红线②：delta 没基线参照就拒收（先收基线包）', () => {
    const base = buildBaseline([row('EKS', 'a', 1)], { from: 'a', space: 'ops', ledger: 'facts' });
    const delta = buildDelta([row('TKE', 'a', 9)], { from: 'a', space: 'ops', ledger: 'facts', baselineId: base.id });
    assert.equal(delta.kind, 'delta');
    // 空收据：没吸收过基线 → 拒收
    const noBase = absorbDelta([], delta);
    assert.equal(noBase.rejected.length, 1);
    assert.match(noBase.rejected[0], /未吸收过基线/);
    // 先收基线 → delta 通过
    const withBase = absorbBaseline([], base);
    const ok = absorbDelta(withBase.receipts, delta);
    assert.equal(ok.rejected.length, 0);
    assert.equal(ok.appended.length, 1);
    assert.equal(ok.appended[0].value, 'TKE');
});

test('delta 缺 baselineId 拒收；基线/delta 类型错配拒收', () => {
    const base = buildBaseline([row('EKS', 'a', 1)], { from: 'a', space: 'ops', ledger: 'facts' });
    const noId = buildExchange({ from: 'a', space: 'ops', ledger: 'facts', rows: [row('TKE', 'a', 9)] }); // 普通包
    assert.throws(() => buildDelta([row('x', 'a', 2)], { from: 'a', space: 'ops', ledger: 'facts' }), /baselineId/);
    // 普通交换包走 absorbDelta → 拒（类型错配）
    assert.equal(absorbDelta([], noId).rejected.length, 1);
    // delta 走 absorbBaseline → 拒（类型错配）
    const delta = buildDelta([row('TKE', 'a', 9)], { from: 'a', space: 'ops', ledger: 'facts', baselineId: base.id });
    assert.equal(absorbBaseline([], delta).rejected.length, 1);
});

test('红线③：同一行经基线 + delta 重发，内容指纹去重不重复入账', () => {
    const base = buildBaseline([row('EKS', 'a', 1)], { from: 'a', space: 'ops', ledger: 'facts' });
    let receipts = absorbBaseline([], base).receipts;
    // delta 里带了一行基线已有的（同值同主同内容）→ 指纹命中，跳过
    const dup = buildDelta([row('EKS', 'a', 1)], { from: 'a', space: 'ops', ledger: 'facts', baselineId: base.id });
    const r = absorbDelta(receipts, dup);
    assert.equal(r.appended.length, 0);
    assert.equal(r.skipped, 1);
});
