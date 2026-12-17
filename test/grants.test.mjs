// test/grants.test.mjs — 读写权限分离（v0.20.0，借鉴 MemOS writable/readable cubes）：
// 交换包带 grants 位（readBy / writeBy），接收侧 applyExchange 按本端身份做写侧校验。
// 锁三条纪律：
//   ① 缺省（老包无 grants）= 对等全开，零变化——不破坏现有交换语义；
//   ② 受管包 fail-closed：writeBy 不含本端 → 整包拒收（可读不可写，写你自己的 cube）；
//   ③ 通配 '*' 与逐名命中两条路；read 位放行读、可写必可读。

import test from 'node:test';
import assert from 'node:assert/strict';
import { checkGrants, buildExchange, applyExchange } from '../lib/sync.js';

const ROW = (author) => ({ entity: '用户', key: 'x', value: 'y', author, turn: 1, ts: 't', evidence: { source: 's', quote: 'orig' } });

test('checkGrants 缺省（null/undefined/数组）= 全放行（对等，零变化）', () => {
    assert.equal(checkGrants(null, 'a', 'write').ok, true);
    assert.equal(checkGrants(undefined, 'a', 'write').ok, true);
    assert.equal(checkGrants([], 'a', 'write').ok, true, '数组非对象 = 当作缺省');
    assert.equal(checkGrants({}, 'a', 'write').ok, true, '空对象 {} = 一位都没声明 = 老对等全开');
});

test('受管包 write 模式：writeBy 命中放行、不含本端拒收（fail-closed）', () => {
    assert.equal(checkGrants({ writeBy: ['b'] }, 'b', 'write').ok, true, 'writeBy 含本端 b → 可写');
    assert.equal(checkGrants({ writeBy: ['b'] }, 'c', 'write').ok, false, 'writeBy 不含 c → 拒收');
    assert.match(checkGrants({ writeBy: ['b'] }, 'c', 'write').reason, /writeBy 不含/);
    // 只声明 readBy（受管）= 可读不可写：write 模式拒
    assert.equal(checkGrants({ readBy: ['c'] }, 'c', 'write').ok, false, '受管包没写 writeBy = 不可写');
    assert.equal(checkGrants({ readBy: ['c'] }, 'c', 'read').ok, true, '但 read 模式放行');
});

test('通配 *：writeBy=["*"] 对任意身份放行', () => {
    assert.equal(checkGrants({ writeBy: ['*'] }, 'whoever', 'write').ok, true);
    assert.equal(checkGrants({ readBy: ['*'] }, 'whoever', 'read').ok, true);
});

test('可写必可读：writeBy 命中 → read 模式也放行', () => {
    assert.equal(checkGrants({ writeBy: ['b'] }, 'b', 'read').ok, true);
});

test('buildExchange 透传 grants：带上写进包、不带则包里没有该字段', () => {
    const withG = buildExchange({ from: 'a', ledger: 'facts', rows: [ROW('a')], grants: { writeBy: ['b'] } });
    assert.deepEqual(withG.grants, { writeBy: ['b'] });
    const plain = buildExchange({ from: 'a', ledger: 'facts', rows: [ROW('a')] });
    assert.equal('grants' in plain, false, '缺省不写 grants 字段（老包零变化）');
});

test('applyExchange 落点：受管包 writeBy 不含本端 → 整包拒收（appended 空）', () => {
    const ex = buildExchange({ from: 'owner', ledger: 'facts', rows: [ROW('owner')], grants: { writeBy: ['owner'] } });
    // 本端身份 'me' 不在 writeBy → 拒收
    const res = applyExchange([], ex, { as: 'me' });
    assert.equal(res.appended.length, 0);
    assert.equal(res.rejected.length, 1);
    assert.match(res.rejected[0], /writeBy 不含/);
    // 本端身份 'owner' 在 writeBy → 放行
    const ok = applyExchange([], ex, { as: 'owner' });
    assert.equal(ok.appended.length, 1);
    assert.deepEqual(ok.rejected, []);
});

test('applyExchange 缺省 as（对等）：无 grants 的老包照常全收（零变化）', () => {
    const ex = buildExchange({ from: 'a', ledger: 'facts', rows: [ROW('a')] });
    const res = applyExchange([], ex, {});
    assert.equal(res.appended.length, 1, '无 grants 老包零变化全收');
});
