// test/capsule.test.mjs — 单文件记忆胶囊（v0.19.0，借鉴 Memvid Capsule Context：
// 拷走就能用，对账靠指纹，损坏拒收不静默）。
//
// 锁四条纪律：
//   ① 指纹确定性：同内容重打必同 digest；改任何一行指纹变；
//   ② 逐账本验指纹：某账本被改 = 整包拒收（定位到哪本，不静默 unpack）；
//   ③ 形状/版本守门：非对象 / 格式错 / 跨大版本 → 拒收不猜；
//   ④ 时钟注入：packedAt 缺省拒（纯函数不取钟）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { CAPSULE_LEDGER_KEYS, buildCapsule, verifyCapsule, renderCapsule } from '../lib/capsule.js';

const NOW = '2026-12-15T00:00:00Z';
const ledgers = {
    facts: [{ entity: '用户', key: '时区', value: 'UTC+8', turn: 1, rowId: 'F1-0' }],
    pledges: [{ id: 'P1', subject: '系统', action: '迁移', status: 'open', createdTurn: 1 }],
    meta: undefined,
};

test('红线①：指纹确定性——同内容重打同 digest，改一行指纹变', () => {
    const a = buildCapsule({ ledgers: { ...ledgers, meta: undefined }, meta: { lastTurn: 3 }, packedAt: NOW });
    const b = buildCapsule({ ledgers: { ...ledgers }, meta: { lastTurn: 3 }, packedAt: NOW });
    assert.equal(a.digest, b.digest);
    assert.equal(a.digest.length, 64, 'SHA-256 hex');
    // 改一行 = 指纹变（定位到哪本账）
    const c = buildCapsule({ ledgers: { ...ledgers, facts: [...ledgers.facts, { entity: '用户', key: '编辑器', value: 'vim', turn: 2 }] }, meta: { lastTurn: 4 }, packedAt: NOW });
    assert.notEqual(c.digest, a.digest);
    assert.equal(c.perLedger.pledges, a.perLedger.pledges, '未动的账本指纹稳定');
});

test('红线②：逐账本验指纹——被改过的账本整包拒收（指明哪本）', () => {
    const cap = buildCapsule({ ledgers: ledgers, meta: { lastTurn: 3 }, packedAt: NOW });
    assert.deepEqual(verifyCapsule(cap), { ok: true, reason: null });
    // 篡改某账本内容
    const tampered = JSON.parse(JSON.stringify(cap));
    tampered.ledgers.facts[0].value = 'UTC+0';
    const v = verifyCapsule(tampered);
    assert.equal(v.ok, false);
    assert.match(v.reason, /facts.*指纹不符|联合指纹/);
    // 拷残（截断 JSON）= 解不出直接拒
    const truncated = { ...cap, ledgers: { facts: [{ entity: '用户' }] } }; // 截断行
    assert.equal(verifyCapsule(truncated).ok, false);
});

test('红线③：形状/版本/格式守门——拒收不猜', () => {
    assert.equal(verifyCapsule(null).ok, false);
    assert.equal(verifyCapsule({ format: '别的' }).ok, false, 'format 不符');
    const cap = buildCapsule({ ledgers: ledgers, meta: {}, packedAt: NOW });
    const v2 = { ...cap, version: 99 };
    assert.equal(verifyCapsule(v2).ok, false, '跨大版本不猜');
    // 老胶囊缺新账本 = 合法（按空账本解）
    const oldCap = { ...cap };
    delete oldCap.ledgers.handoffs;
    delete oldCap.perLedger.handoffs;
    // 注意：缺键时联合指纹仍须一致——buildCapsule 全键输出，手工缺键的包验不过
    // （这是刻意的：胶囊必须全键，半包拒收）
    assert.equal(verifyCapsule(oldCap).ok, false, '半包拒收（缺账本键 = 不完整）');
});

test('红线④：时钟注入——packedAt 缺省拒（纯函数不取钟）', () => {
    assert.throws(() => buildCapsule({ ledgers: ledgers }), /packedAt 必填/);
});

test('renderCapsule：确定性序列化（同内容同字节），可 round-trip 回解', () => {
    const cap = buildCapsule({ ledgers: ledgers, meta: { lastTurn: 3, sessions: {} }, packedAt: NOW });
    const text1 = renderCapsule(cap);
    const text2 = renderCapsule(cap);
    assert.equal(text1, text2, '确定性：重打同内容必同字节');
    // round-trip
    const back = JSON.parse(text1);
    assert.deepEqual(verifyCapsule(back), { ok: true, reason: null });
    assert.equal(back.ledgers.facts[0].rowId, 'F1-0');
    // 全键白名单（真相层 12 本 + meta + 指纹）
    assert.deepEqual(Object.keys(cap.ledgers).sort(), [...CAPSULE_LEDGER_KEYS].sort());
});

test('账本值非数组 = 拒收（行日志纪律 fail-closed）', () => {
    assert.throws(() => buildCapsule({ ledgers: { ...ledgers, facts: { 不是: '数组' } }, packedAt: NOW }), /必须是行数组/);
});
