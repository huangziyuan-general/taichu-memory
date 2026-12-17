// test/reconfirm.test.mjs — v0.26.0 P2：reconfirmation 分型（cairn CONTEXT.md 的
// Reconfirmation suggestion 概念落太初依赖失效判据）。
// 口径：前提**改值** = challenge（结论可能仍成立，动作是重新确认不是撤销）；
// 前提**没了** = broken（结论失去支撑）。stale 行加 challenge 字段（additive，
// 旧断言 stale[0].current 不动）；digest 话术跟着分。

import test from 'node:test';
import assert from 'node:assert/strict';
import { applyFactUpdates, dependencyWarnings, dependencyDigest } from '../lib/facts.js';

const NOW = new Date().toISOString();

function seed() {
    // 上线·灰度 依赖 迁移·方案（预期值 = 影子库先行）
    return applyFactUpdates([], [
        { entity: '迁移', key: '方案', value: '影子库先行', evidence: { kind: 'asserted', source: 'user' } },
        {
            entity: '上线', key: '灰度', value: '影子库验证后上灰度',
            evidence: { kind: 'asserted', source: 'user' },
            dependsOn: [{ entity: '迁移', key: '方案', expected: '影子库先行' }],
        },
    ], { turn: 6, now: NOW }).facts;
}

test('前提改值 = challenge（stale 行带 challenge:true，旧字段 current 保留）', () => {
    let facts = seed();
    facts = applyFactUpdates(facts, [
        { entity: '迁移', key: '方案', value: '全量直上', evidence: { kind: 'asserted', source: 'user' } },
    ], { turn: 10, now: NOW }).facts;
    const w = dependencyWarnings(facts, 10);
    assert.equal(w.length, 1);
    assert.equal(w[0].stale.length, 1);
    assert.equal(w[0].stale[0].current, '全量直上', '旧断言面：current 保留');
    assert.equal(w[0].stale[0].challenge, true, '改值 = challenge（需重新确认，非已失效）');
    assert.equal(w[0].broken.length, 0);
});

test('前提没了 = broken（与 challenge 分型，不混）', () => {
    const facts = seed();
    // 前提键「迁移·方案」不在账本（从未落账 / 已删）= 断链。
    // applyFactUpdates 产出行不带 rowId（rowId 由落账侧 stampRows 打），这里直接拿掉行
    // 来模拟「前提没了」——正是 broken 的定义（depRow === undefined）。
    const live = facts.filter((f) => !(f.entity === '迁移' && f.key === '方案'));
    const w = dependencyWarnings(live, 6);
    assert.equal(w.length, 1);
    assert.equal(w[0].broken.length, 1, '前提键不在账本 = 断链');
    assert.equal(w[0].stale.length, 0, '不是 challenge（键没了不是值变了）');
});

test('digest 话术分型：challenge 报「需重新确认」、断链报「失去支撑」（旧词保留）', () => {
    let facts = seed();
    // 第 6 轮前提还在：无告警
    assert.deepEqual(dependencyDigest(facts, 6), []);
    // 第 10 轮前提改值：challenge 话术
    facts = applyFactUpdates(facts, [
        { entity: '迁移', key: '方案', value: '全量直上', evidence: { kind: 'asserted', source: 'user' } },
    ], { turn: 10, now: NOW }).facts;
    const lines = dependencyDigest(facts, 10);
    assert.ok(lines[0].includes('事实依赖失效'), '总标题保留（旧断言面）');
    assert.ok(lines[1].includes('前提变了'), '旧词保留');
    assert.ok(lines[1].includes('需重新确认'), 'challenge 语义显形');
    assert.ok(lines[1].includes('不一定是错'), '不把改值当已失效');
});
