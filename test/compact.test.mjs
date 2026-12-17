// test/compact.test.mjs — 抽取式冷压缩（v0.19.0，借鉴 ai-memory extractive compaction：
// 冷改值链压成 durable 建议，零模型、只出建议不删账、opt-in 转候选走池）。
//
// 锁三条纪律：
//   ① 建议纯读侧：compactSuggestions 不改入参账本（append-only 旧值一条不删）；
//   ② 压缩产物是候选不是事实：compactFactsToCandidates 产出可交 addCandidates 的
//      形状（人 confirm + 证据闸才落账），缺引文行 accept 时如实报「未回核」；
//   ③ 阈值判据：改值链 < minRuns 不出建议（碎片链不值得压，不制造噪声）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { compactSuggestions, compactFactsToCandidates, compactSupersededCount } from '../lib/compact.js';
import { addCandidates } from '../lib/candidates.js';

const NOW = '2026-12-15T00:00:00Z';
const ev = { kind: 'asserted', source: 'test' };
// 用户·部署环境改 3 次（≥3 出建议）；用户·时区改 1 次（<3 不出）
const facts = [
    { entity: '用户', key: '部署环境', value: 'TKE 集群', turn: 1, rowId: 'F1-0', evidence: ev },
    { entity: '用户', key: '部署环境', value: 'ACK 集群', turn: 2, rowId: 'F2-0', evidence: ev },
    { entity: '用户', key: '部署环境', value: 'EKS 集群', turn: 3, rowId: 'F3-0', evidence: ev },
    { entity: '用户', key: '时区', value: 'UTC+8', turn: 1, rowId: 'F4-0', evidence: ev },
];

test('① 建议纯读侧：改值链 ≥ minRuns 出建议（当前值 + 值域 + runs），入参不改', () => {
    const before = JSON.stringify(facts);
    const sugg = compactSuggestions(facts, { upTo: 3 });
    assert.equal(JSON.stringify(facts), before, '账本字节不变（旧值一条不删）');
    assert.equal(sugg.length, 1, '时区（1 次）不出建议');
    assert.equal(sugg[0].entity, '用户');
    assert.equal(sugg[0].key, '部署环境');
    assert.equal(sugg[0].currentValue, 'EKS 集群', '当前值 = 时间线最新');
    assert.equal(sugg[0].runs, 3);
    assert.equal(sugg[0].superseded, 2, '被顶的旧值 2 条');
    assert.match(sugg[0].run, /TKE 集群 → ACK 集群 → EKS 集群/);
    assert.match(sugg[0].advice, /压成一条 durable/);
});

test('② 压缩产物是候选不是事实：可交 addCandidates，origin=tool，缺引文如实占位', () => {
    const sugg = compactSuggestions(facts, { upTo: 3 });
    const cands = compactFactsToCandidates(sugg, { source: 'compact' });
    assert.equal(cands.length, 1);
    assert.equal(cands[0].kind, 'fact');
    assert.equal(cands[0].origin, 'tool', '来源通道：程序性压缩产出');
    assert.equal(cands[0].value, 'EKS 集群');
    assert.match(cands[0].note, /压缩自 3 版/);
    // 进候选池 = pending（人 confirm 才落账）；quote 占位用值——accept 时证据闸如实报
    const pool = addCandidates([], cands, { turn: 4, now: NOW, maxPerCall: 10 });
    assert.equal(pool.rows[0].status, 'pending');
    assert.equal(pool.rows[0].origin, 'tool', 'origin 透传进候选行');
});

test('③ 阈值判据 + as-of：改值链 < minRuns 不出；第 N 轮的世界只算到第 N 轮', () => {
    // 截至第 2 轮：部署环境只有 2 版（<3）→ 不出建议
    const at2 = compactSuggestions(facts, { upTo: 2 });
    assert.equal(at2.length, 0);
    // 第 3 轮起出 1 条
    assert.equal(compactSuggestions(facts, { upTo: 3 }).length, 1);
    // 调高阈值 = 更严（4 版才压）
    assert.equal(compactSuggestions(facts, { upTo: 3, minRuns: 4 }).length, 0);
});

test('compactSupersededCount：被顶旧值计数（「还有 N 个旧版本在账本里可 as-of 找回」显形）', () => {
    assert.equal(compactSupersededCount(facts, { upTo: 3 }), 2, '部署环境 2 个旧版本');
    assert.equal(compactSupersededCount(facts, { upTo: 3, minRuns: 4 }), 0, '低于阈值不计数');
    // 入参校验
    assert.throws(() => compactSuggestions('不是数组'), /facts 必须是数组/);
    assert.throws(() => compactFactsToCandidates(null), /suggestions 必须是数组/);
});
