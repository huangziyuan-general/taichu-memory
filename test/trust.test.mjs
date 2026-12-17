// test/trust.test.mjs — 来源信任封顶（v0.22.0，借鉴 sleep safety.py 的 trust ceiling）：
// 一条记录永远不可能比它的来源更可信——user 可 verified、agent/tool 封顶 observed、
// import 封顶 speculative（太初「不背书黑箱蒸馏」红线）。
// 锁三条纪律：
//   ① 封顶钳制：请求信任超来源上限 → 降回上限，且如实报 capped（审计点，不静默降）；
//   ② fail-closed：未知出处 = speculative 地板（没见过的不给高信任）；
//   ③ 缺省零变化：行未声明 trust = rowTrust 返回 undefined（不介入排序）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { capTrust, trustCeiling, rowTrust, trustScore, TRUST_LEVELS, TRUST_CEILING } from '../lib/trust.js';

test('信任级三档升序 + 出处上限表', () => {
    assert.deepEqual(TRUST_LEVELS, ['speculative', 'observed', 'verified']);
    assert.equal(trustCeiling('user'), 'verified', '人的话可确认');
    assert.equal(trustCeiling('agent'), 'observed', 'agent 抽取 = 人未确认');
    assert.equal(trustCeiling('tool'), 'observed');
    assert.equal(trustCeiling('import'), 'speculative', '外部黑箱蒸馏不背书');
    assert.equal(trustCeiling('shared'), 'observed');
    assert.equal(trustCeiling('weird-origin'), 'speculative', '未知出处 fail-closed 到地板');
});

test('capTrust：请求超上限 → 降回 + capped=true；不超 → 原样 + capped=false', () => {
    assert.deepEqual(capTrust('agent', 'verified'), { trust: 'observed', capped: true, ceiling: 'observed' }, 'agent 不能打到 verified');
    assert.deepEqual(capTrust('import', 'verified'), { trust: 'speculative', capped: true, ceiling: 'speculative' });
    assert.deepEqual(capTrust('user', 'verified'), { trust: 'verified', capped: false, ceiling: 'verified' });
    assert.deepEqual(capTrust('user', 'observed'), { trust: 'observed', capped: false, ceiling: 'verified' }, '低于上限照给');
    assert.deepEqual(capTrust('agent', 'speculative'), { trust: 'speculative', capped: false, ceiling: 'observed' }, '请求比上限低 = 尊重请求');
});

test('capTrust：缺省请求 = observed；非法请求值 = speculative 保守起', () => {
    assert.equal(capTrust('user').trust, 'observed', '缺省请求 observed（不是自动给 verified）');
    assert.equal(capTrust('user', 'not-a-level').trust, 'speculative');
    assert.equal(capTrust('agent', 'not-a-level').trust, 'speculative');
});

test('rowTrust：行未声明 trust = undefined（零变化）；声明了 = 走封顶', () => {
    assert.equal(rowTrust({ origin: 'agent' }), undefined, '未声明不介入');
    assert.equal(rowTrust(null), undefined);
    assert.deepEqual(rowTrust({ origin: 'import', trust: 'verified' }), { trust: 'speculative', capped: true, ceiling: 'speculative' });
    assert.deepEqual(rowTrust({ origin: 'user', trust: 'verified' }), { trust: 'verified', capped: false, ceiling: 'verified' });
});

test('trustScore：升序 0..1，speculative 最低', () => {
    assert.equal(trustScore('speculative'), 0);
    assert.equal(trustScore('verified'), 1);
    assert.ok(trustScore('observed') > 0 && trustScore('observed') < 1);
    assert.equal(trustScore('garbage'), trustScore('speculative'), '未知值 = 地板');
});

test('TRUST_CEILING 表导全（外部只读常量）', () => {
    assert.deepEqual(Object.keys(TRUST_CEILING).sort(), ['agent', 'import', 'shared', 'tool', 'user']);
});
