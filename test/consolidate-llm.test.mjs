// test/consolidate-llm.test.mjs — 巩固拟稿（LLM 只写 text，covers/evidence 由代码绑定）。
//
// 锁三条红线：
//   ① LLM 没有权限决定「依据什么」——covers 只用候选自己的，evidence 从事实行 quote 取；
//   ② 前提失效照样被判（产物是 applyAbstractions 的输入，过完整闸）；
//   ③ LLM 失败 / 漏拟 → ok:false / drafts 空，降级人工 consolidate（不静默吞）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { draftAbstractions } from '../lib/consolidate-llm.js';
import { consolidationCandidates } from '../lib/consolidate.js';

// 三行同键变更（触发 pattern 候选）：都带 quote 类证据（可绑定 evidence）
function factsFor() {
    const mk = (turn, value, quote) => ({
        entity: '系统', key: '副本数', value, turn,
        rowId: `F${turn}-0`,
        evidence: { kind: 'quote', source: '会话:1', quote },
    });
    return [
        mk(1, '4', '副本数调成 4 了'),
        mk(5, '6', '副本数改到 6'),
        mk(9, '8', '副本数升到 8'),
    ];
}

function fakeChat(json) {
    return async () => ({ ok: true, content: json, reason: null });
}

test('draftAbstractions：covers/evidence 由代码绑定，LLM 只决定 text 与 kind', async () => {
    const facts = factsFor();
    const cands = consolidationCandidates({ facts, atTurn: 9 });
    const cand = cands.find((c) => c.kind === 'pattern');
    assert.ok(cand, '同键变更 ≥3 次应产出 pattern 候选');
    const res = await draftAbstractions(fakeChat(JSON.stringify([
        { id: 'cand-0', kind: 'pattern', text: '系统·副本数反复调整，改前先确认当前值' },
    ])), cands.map((c, i) => ({ ...c, id: `cand-${i}` })), facts, { max: 2 });
    assert.equal(res.ok, true);
    assert.equal(res.drafts.length, 1);
    const d = res.drafts[0];
    // 红线①：covers 与候选完全一致（模型不能扩大/缩窄前提）
    assert.deepEqual(d.covers, cand.covers);
    // evidence 从事实行 quote 类确定性绑定（3 行全有 quote）
    assert.equal(d.evidence.length, 3);
    assert.deepEqual(d.evidence[0], { source: '会话:1', quote: '副本数调成 4 了' });
    assert.equal(d.text, '系统·副本数反复调整，改前先确认当前值'); // LLM 写的
    assert.equal(d.kind, 'pattern');
});

test('红线①：模型给的 covers 被忽略——只认候选自己的（防模型扩大前提）', async () => {
    const facts = factsFor();
    const cands = consolidationCandidates({ facts, atTurn: 9 }).map((c, i) => ({ ...c, id: `cand-${i}` }));
    const cand = cands.find((c) => c.kind === 'pattern');
    const res = await draftAbstractions(fakeChat(JSON.stringify([
        { id: cand.id, kind: 'pattern', text: '副本数总在变', covers: ['F999-0'], evidence: [{ source: '编的', quote: '编的引文' }] },
    ])), cands, facts);
    assert.equal(res.ok, true);
    assert.equal(res.drafts.length, 1);
    // 模型塞的 F999-0 / 编的引文全被丢弃，用回候选自己的 covers
    assert.deepEqual(res.drafts[0].covers, cand.covers);
    assert.equal(res.drafts[0].evidence.map((e) => e.quote).length, 3);
});

test('evidence 绑定：只有 quote 类证据可绑——全 asserted 的候选放弃拟稿（降级人工）', async () => {
    const facts = [
        { entity: '系统', key: '副本数', value: '4', turn: 1, rowId: 'F1-0', evidence: { kind: 'asserted', source: '人工' } },
        { entity: '系统', key: '副本数', value: '6', turn: 5, rowId: 'F5-0', evidence: { kind: 'asserted', source: '人工' } },
        { entity: '系统', key: '副本数', value: '8', turn: 9, rowId: 'F9-0', evidence: { kind: 'asserted', source: '人工' } },
    ];
    const cands = consolidationCandidates({ facts, atTurn: 9 }).map((c, i) => ({ ...c, id: `cand-${i}` }));
    const cand = cands.find((c) => c.kind === 'pattern');
    const res = await draftAbstractions(fakeChat(JSON.stringify([
        { id: cand.id, kind: 'pattern', text: '副本数总在变' },
    ])), cands, facts);
    assert.equal(res.ok, true);
    assert.equal(res.drafts.length, 0); // 无 quote 类证据 → 放弃拟稿，交人工
});

test('红线②：模型漏拟 / 失败 / 坏 JSON → 降级，不静默吞', async () => {
    const facts = factsFor();
    const cands = consolidationCandidates({ facts, atTurn: 9 }).map((c, i) => ({ ...c, id: `cand-${i}` }));
    const cand = cands.find((c) => c.kind === 'pattern');

    // 失败
    const fail = await draftAbstractions(async () => ({ ok: false, content: null, reason: 'HTTP 500' }), cands, facts);
    assert.equal(fail.ok, false);
    assert.match(fail.reason, /HTTP 500/);

    // 坏 JSON
    const bad = await draftAbstractions(fakeChat('我不会写 JSON'), cands, facts);
    assert.equal(bad.ok, false);

    // 模型漏了该候选 → drafts 空（留给人工或下轮）
    const miss = await draftAbstractions(fakeChat(JSON.stringify([{ id: 'cand-99', kind: 'summary', text: '无关项' }])), cands, facts);
    assert.equal(miss.ok, true);
    assert.equal(miss.drafts.length, 0);
});

test('空候选短路（不花 token）', async () => {
    const r = await draftAbstractions(fakeChat('[]'), [], []);
    assert.equal(r.ok, true);
    assert.deepEqual(r.drafts, []);
});
