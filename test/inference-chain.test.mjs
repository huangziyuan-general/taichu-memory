// test/inference-chain.test.mjs — 推理链零模型验证 + briefing 集成。

import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyInferenceChain, validateSuite } from '../lib/eval.js';
import { assembleBriefing } from '../lib/briefing.js';
import { applyFactUpdates } from '../lib/facts.js';

const NOW = '2026-12-12T00:00:00Z';

// 构建测试用 facts
function makeFacts() {
    return applyFactUpdates([], [
        { entity: '用户', key: '部署环境', value: 'TKE', evidence: { source: 's#1', quote: '生产环境是 TKE' } },
        { entity: '用户', key: '数据源', value: 'Kafka', evidence: { source: 's#2', quote: '数据源接 Kafka' } },
        { entity: '系统', key: '分区数', value: '128', evidence: { source: 's#3', quote: 'partition 扩到 128' } },
    ], { turn: 1, now: NOW }).facts;
}

// ── 完整链：每步前提可追溯 ────────────────────────────────────────────────

test('verifyInferenceChain：完整链（fact → 链式 → fact）complete=true', () => {
    const facts = makeFacts();
    const result = verifyInferenceChain({
        steps: [
            { conclusion: '吞吐上限提升', premise: '系统.分区数' },
            { conclusion: '不需要扩容', premise: '吞吐上限提升' },
            { conclusion: '成本可控', premise: '用户.数据源' },
        ],
        facts,
    });
    assert.equal(result.complete, true);
    assert.equal(result.gaps.length, 0);
});

// ── 中间断链 ──────────────────────────────────────────────────────────────

test('verifyInferenceChain：中间一步前提无据 → gap', () => {
    const facts = makeFacts();
    const result = verifyInferenceChain({
        steps: [
            { conclusion: 'A', premise: '用户.部署环境' },
            { conclusion: 'C', premise: '不存在的实体.不存在的键' },
            { conclusion: 'D', premise: 'C' },
        ],
        facts,
    });
    assert.equal(result.complete, false);
    assert.equal(result.gaps.length, 1);
    assert.equal(result.gaps[0].stepIndex, 1);
    assert.equal(result.gaps[0].premise, '不存在的实体.不存在的键');
    assert.equal(result.gaps[0].missingFrom, 'previous-step');
});

// ── 链头无据 ──────────────────────────────────────────────────────────────

test('verifyInferenceChain：链头前提不在账本 → gap (missingFrom=facts)', () => {
    const facts = makeFacts();
    const result = verifyInferenceChain({
        steps: [
            { conclusion: 'X', premise: '幽灵.键' },
        ],
        facts,
    });
    assert.equal(result.complete, false);
    assert.equal(result.gaps[0].missingFrom, 'facts');
    assert.match(result.gaps[0].detail, /账本里找不到/);
});

// ── 空链 / 畸形步骤 ──────────────────────────────────────────────────────

test('verifyInferenceChain：空步骤 → complete=true', () => {
    const result = verifyInferenceChain({ steps: [], facts: [] });
    assert.equal(result.complete, true);
    assert.equal(result.gaps.length, 0);
});

test('verifyInferenceChain：premise 为空 → gap', () => {
    const result = verifyInferenceChain({
        steps: [{ conclusion: 'X', premise: '' }],
        facts: makeFacts(),
    });
    assert.equal(result.complete, false);
    assert.equal(result.gaps.length, 1);
});

// ── atTurn 时点闸门 ───────────────────────────────────────────────────────

test('verifyInferenceChain：atTurn 限制——未来事实不参与', () => {
    // 先写 turn=1 的事实，再写 turn=9 的事实
    let facts = makeFacts();
    facts = applyFactUpdates(facts, [
        { entity: '系统', key: '延迟', value: '2ms', evidence: { source: 's#9', quote: '延迟降到 2ms' } },
    ], { turn: 9, now: NOW }).facts;

    // atTurn=5：turn=9 的事实不可见
    const result = verifyInferenceChain({
        steps: [{ conclusion: 'X', premise: '系统.延迟' }],
        facts,
        atTurn: 5,
    });
    assert.equal(result.complete, false);
    assert.equal(result.gaps[0].missingFrom, 'facts');

    // atTurn=12：全部可见
    const ok = verifyInferenceChain({
        steps: [{ conclusion: 'X', premise: '系统.延迟' }],
        facts,
        atTurn: 12,
    });
    assert.equal(ok.complete, true);
});

// ── validateSuite 对 inferenceChain 的自检 ──────────────────────────────

test('validateSuite：inferenceChain 形状校验', () => {
    const corpusDocs = [{ source: 'demo', anchor: 1, text: '至少五个字的引文内容' }];

    // 好链
    const good = validateSuite({
        cases: [{
            id: 'q1', q: '查', expectAnchor: 1, expectQuotes: ['至少五个字的引文内容'],
            inferenceChain: [
                { conclusion: '结论A', premise: '实体.键' },
                { conclusion: '结论B', premise: '结论A' },
            ],
        }],
    }, corpusDocs);
    assert.equal(good.ok, true);

    // 坏链：conclusion 为空
    const bad = validateSuite({
        cases: [{
            id: 'q2', q: '查', expectAnchor: 1, expectQuotes: ['至少五个字的引文内容'],
            inferenceChain: [
                { conclusion: '', premise: '实体.键' },
            ],
        }],
    }, corpusDocs);
    assert.equal(bad.ok, false);
    assert.match(bad.errors.join('\n'), /conclusion 不能为空/);

    // 坏链：inferenceChain 不是数组
    const bad2 = validateSuite({
        cases: [{
            id: 'q3', q: '查', expectAnchor: 1, expectQuotes: ['至少五个字的引文内容'],
            inferenceChain: 'not-array',
        }],
    }, corpusDocs);
    assert.equal(bad2.ok, false);
    assert.match(bad2.errors.join('\n'), /必须是数组/);
});

// ── briefing 集成：推理链残差段 ─────────────────────────────────────────

test('assembleBriefing：inferenceChain 有残差 → 简报里出现残差段', () => {
    const facts = makeFacts();
    const chain = [
        { conclusion: 'A', premise: '用户.部署环境' },
        { conclusion: 'C', premise: '幽灵.不存在' },
    ];
    const result = assembleBriefing({ facts, inferenceChain: chain, currentTurn: 12 });
    const sec = result.sections.find((s) => s.name === 'inference');
    assert.ok(sec, '应有 inference 段');
    assert.match(sec.lines.join('\n'), /推理链残差/);
    assert.match(sec.lines.join('\n'), /幽灵.不存在/);
});

test('assembleBriefing：inferenceChain 完整 → 无残差段', () => {
    const facts = makeFacts();
    const chain = [
        { conclusion: 'A', premise: '用户.部署环境' },
        { conclusion: 'B', premise: 'A' },
    ];
    const result = assembleBriefing({ facts, inferenceChain: chain, currentTurn: 12 });
    const sec = result.sections.find((s) => s.name === 'inference');
    assert.equal(sec, undefined, '完整链不应有 inference 段');
});

test('assembleBriefing：不传 inferenceChain → 无残差段（0.5.x 兼容）', () => {
    const facts = makeFacts();
    const result = assembleBriefing({ facts, currentTurn: 12 });
    const sec = result.sections.find((s) => s.name === 'inference');
    assert.equal(sec, undefined);
});
