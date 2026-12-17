// test/origin.test.mjs — 来源通道（origin channel：谁的嘴进来的，写入时点打标，v0.18.0）。
//
// 锁三条纪律：
//   ① 缺省 user（旧行/旧数据零漂移，读侧「缺字段即 user」口径）；
//   ② 显式值必须白名单（user/agent/import/tool），不认识的通道直接抛（审计维度不接受脏值）；
//   ③ 自动面显式打标：候选池 addCandidates 带 origin 透传、importFacts 打 import、
//      技能 recordSkill 带 origin 入行。

import test from 'node:test';
import assert from 'node:assert/strict';
import { applyFactUpdates, ORIGIN_CHANNELS, normalizeOrigin } from '../lib/facts.js';
import { addCandidates } from '../lib/candidates.js';
import { recordSkill } from '../lib/skills.js';
import { importFacts } from '../lib/import.js';

const NOW = '2026-12-14T00:00:00Z';
const ev = { kind: 'asserted', source: 'test' };

test('红线①：缺省 user——旧行不补字段，零行为变化', () => {
    assert.equal(normalizeOrigin(undefined), 'user');
    assert.equal(normalizeOrigin(null), 'user');
    const res = applyFactUpdates([], [{ entity: '用户', key: '时区', value: 'UTC+8', evidence: ev }], { turn: 1, now: NOW });
    assert.equal(res.added[0].origin, undefined, '缺省不打字段（历史数据不漂移，读侧按 user 口径）');
    assert.deepEqual(ORIGIN_CHANNELS, ['user', 'agent', 'import', 'tool', 'auto'], 'v0.26.2 增 auto：未经确认的自动入账要与 agent 主动写入分开审计');
});

test('红线②：显式 origin 白名单校验（脏通道直接抛，不静默归 user）', () => {
    const res = applyFactUpdates([], [{ entity: '用户', key: '时区', value: 'UTC+8', evidence: ev, origin: 'agent' }], { turn: 1, now: NOW });
    assert.equal(res.added[0].origin, 'agent');
    assert.throws(() => applyFactUpdates([], [{ entity: '用户', key: '时区', value: 'UTC+8', evidence: ev, origin: 'god' }], { turn: 1, now: NOW }), /origin 只认/);
});

test('候选池：origin 透传进 pending 行（自动抽取打 agent，人一眼分清谁写的）', () => {
    const res = addCandidates([], [
        { kind: 'fact', entity: '用户', key: '时区', value: 'UTC+8', source: '会话s1', quote: '我用的是 UTC+8 时区', origin: 'agent' },
        { kind: 'fact', entity: '用户', key: '编辑器', value: 'vim', source: '会话s1', quote: '我一直用 vim 编辑器' },
    ], { turn: 2, now: NOW });
    assert.equal(res.rows[0].origin, 'agent');
    assert.equal(res.rows[1].origin, undefined, '缺省不打字段（人工通道零漂移）');
    // 脏 origin 在候选层同样拒收（normalizeOrigin 同口径）
    assert.throws(() => addCandidates([], [{ kind: 'fact', entity: 'u', key: 'k', value: 'v', source: 's', quote: '足够长的引文文本', origin: 'x' }], { turn: 2, now: NOW }), /origin 只认/);
});

test('importFacts：导入候选恒打 origin=import（外部黑箱蒸馏的维度留痕）', () => {
    const res = importFacts({ items: [{ entity: '用户', key: '框架', value: 'vue', quote: '这个项目用的是 vue 框架' }], source: 'import:mem0' });
    assert.equal(res.candidates[0].origin, 'import');
});

test('recordSkill：技能行带 origin（工具回流打 tool）', () => {
    const res = recordSkill([], { name: '压测', goal: '灌流量', steps: ['加压'], outcome: 'success', origin: 'tool' }, { turn: 1, now: NOW });
    assert.equal(res.skill.origin, 'tool');
    assert.throws(() => recordSkill([], { name: 'x', goal: 'g', steps: ['s'], outcome: 'success', origin: 'nope' }, { turn: 1, now: NOW }), /origin 只认/);
});
