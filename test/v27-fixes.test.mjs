// test/v27-fixes.test.mjs — 审查修复的三条复现级回归（v0.27.0）：
//   ① versionChain 同轮升级行必须当选 head，整链（含现行行）可被 forget chain 撤除；
//   ② 同值 hard/pinned 升级继承原行元数据：importance/dependsOn 不剥、hard 不被 pinned 冲掉；
//   ③ sleeptime 自动整合落盘的抽象行必须带 rowId（先打标后落盘），forget 可撤。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyFactUpdates, queryFacts, dependencyWarnings, versionChain, chainRowIds } from '../lib/facts.js';
import { apply } from '../lib/dsh-entry.js';

const now = '2026-12-17T00:00:00.000Z';
const EV = { kind: 'asserted', source: 'test' };

// ── ① versionChain 同轮升级行（审查 H1 的复现场景）────────────────────────
test('versionChain：同轮 hard 升级行当选 head，chain 覆盖现行行与全部历史', () => {
    let r = applyFactUpdates([], [{ entity: '用户', key: 'env', value: '自建', evidence: EV }], { turn: 1, now });
    r.added[0].rowId = 'F1-0';
    r = applyFactUpdates(r.facts, [{ entity: '用户', key: 'env', value: 'EKS', evidence: EV }], { turn: 5, now });
    r.added[0].rowId = 'F5-0'; // 跨轮改值 → supersedes F1-0
    // 同一轮（turn 5）同值 hard 升级 → 账本第 3 行；裸 turn 排序会把 F5-0 当 head
    r = applyFactUpdates(r.facts, [{ entity: '用户', key: 'env', value: 'EKS', hard: true, evidence: EV }], { turn: 5, now });
    r.added[0].rowId = 'F5-1';

    const c = versionChain(r.facts, { entity: '用户', key: 'env' });
    assert.deepEqual(c.chain.map((x) => x.rowId), ['F5-1', 'F5-0', 'F1-0'],
        'head 必须是同轮最后写入的升级行，且沿 supersedes 走到全部历史');
    assert.equal(c.chain[0].head, true);
    assert.equal(c.gaps, 0, '升级行落链后无断链');
    assert.deepEqual(chainRowIds(r.facts, { entity: '用户', key: 'env' }),
        ['F5-1', 'F5-0', 'F1-0'], 'forget chain 撤的 id 必须含现行行');
    // ledger-core 口径对齐：现行值确实是升级行
    const cur = queryFacts(r.facts).find((f) => f.entity === '用户' && f.key === 'env');
    assert.equal(cur.rowId, 'F5-1');
});

// ── ② 升级继承元数据（审查 H2 的两个场景）────────────────────────────────
test('升级 hard：importance/dependsOn 随行继承，依赖失效告警不消失', () => {
    let r = applyFactUpdates([], [{
        entity: '用户', key: '部署', value: 'EKS', evidence: EV,
        importance: 90, dependsOn: [{ entity: '云', key: '账号', expected: '主' }],
    }], { turn: 1, now });
    r.added[0].rowId = 'F1-0';
    r = applyFactUpdates(r.facts, [{ entity: '用户', key: '部署', value: 'EKS', hard: true, evidence: EV }], { turn: 2, now });

    const cur = queryFacts(r.facts).find((f) => f.entity === '用户' && f.key === '部署');
    assert.equal(cur.hard, true, '升级生效');
    assert.equal(cur.importance, 90, 'importance 不许被升级剥掉');
    assert.deepEqual(cur.dependsOn, [{ entity: '云', key: '账号', expected: '主' }], 'dependsOn 随行继承');

    // 被依赖方改值 → 告警必须仍然触发（裸行升级会把它静默归零）
    r = applyFactUpdates(r.facts, [{ entity: '云', key: '账号', value: '备', evidence: EV }], { turn: 3, now });
    const w = dependencyWarnings(r.facts, 3);
    assert.equal(w.length, 1, `依赖失效告警应触发：${JSON.stringify(w)}`);
    assert.equal(w[0].stale[0].current, '备');
});

test('hard 行补 pinned：hard 不丢，后续无 overrideNote 的改值仍被拦', () => {
    let r = applyFactUpdates([], [{ entity: '财务', key: '金额单位', value: '整数分', hard: true, evidence: EV, note: '财务铁律' }], { turn: 1, now });
    r.added[0].rowId = 'F1-0';
    r = applyFactUpdates(r.facts, [{ entity: '财务', key: '金额单位', value: '整数分', pinned: true, evidence: EV }], { turn: 2, now });

    const cur = queryFacts(r.facts).find((f) => f.entity === '财务' && f.key === '金额单位');
    assert.equal(cur.pinned, true);
    assert.equal(cur.hard, true, 'hard 位只升不降——补 pinned 不许把 hard 冲掉');
    assert.equal(cur.note, '财务铁律', '未带 note 的升级沿袭原行 note');

    // 裸行升级会把 hard 冲掉 → 下一次跨轮改值不带 overrideNote 就溜过去了
    r = applyFactUpdates(r.facts, [{ entity: '财务', key: '金额单位', value: '整数元', evidence: EV }], { turn: 3, now });
    assert.equal(r.conflicts.length, 1, 'hard 行跨轮改值必须仍被拦');
    assert.match(r.conflicts[0].reason, /overrideNote/);
    // 带足理由 → 放行且留审计
    r = applyFactUpdates(r.facts, [{ entity: '财务', key: '金额单位', value: '整数元', evidence: EV, overrideNote: '集团统一改口径' }], { turn: 3, now });
    assert.equal(r.added.length, 1);
    assert.deepEqual(r.added[0].hardOverride, { of: 2, note: '集团统一改口径' });
});

// ── ③ sleeptime 抽象行带 rowId（审查宿主 H1 的复现场景）──────────────────
function mockCtx() {
    const tools = [];
    return {
        ctx: {
            tools: { register: (t) => tools.push(t) },
            systemPrompt: { section: () => {} },
            logger: { info: () => {}, warn: () => {} },
        },
        tools,
    };
}
const toolOf = (tools, n) => tools.find((t) => t.name === n);

test('sleeptime：自动整合落盘的抽象行带 rowId/clock，forget 可撤', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-sleeptime-'));
    try {
        const { ctx, tools } = mockCtx();
        apply(ctx, { root, budgetChars: 6000, autoRecall: false, autoPropose: false, sleeptimeEnabled: true, sleeptimeEvery: 1 });
        const index = toolOf(tools, 'taichu_index');
        const remember = toolOf(tools, 'taichu_remember');

        const DOC = '用户说：部署环境先用 TKE；中间切到 EKS；最终定在 ACK。';
        await index.execute({ docs: JSON.stringify([{ source: 'S', anchor: 1, seq: 0, text: DOC }]) });
        // 同键变更 3 次（quote 类证据）→ 确定性 pattern 候选
        const writes = [
            { value: 'TKE', quote: '部署环境先用 TKE' },
            { value: 'EKS', quote: '中间切到 EKS' },
            { value: 'ACK', quote: '最终定在 ACK' },
        ];
        for (let i = 0; i < writes.length; i += 1) {
            const r = await remember.execute({
                action: 'facts', turn: i + 1,
                facts: JSON.stringify([{ entity: '用户', key: '部署环境', value: writes[i].value, source: 'S', quote: writes[i].quote }]),
            });
            assert.equal(r.addedCount, 1, `第 ${i + 1} 条事实应落账`);
        }
        // sleeptimeEvery=1：技能结算即触发自动整合
        const r = await remember.execute({
            action: 'skill', turn: 4,
            skill: JSON.stringify({ name: '迁移压测', goal: '验证切换后延迟', steps: ['跑基线'], outcome: 'success' }),
        });
        assert.ok(r.sleeptime, 'sleeptime 结果应返回');
        assert.ok(r.sleeptime.consolidated >= 1, `应产出至少 1 条抽象：${JSON.stringify(r.sleeptime)}`);

        // 落盘行必须带 rowId/clock/recordedTurn（修复前写反了顺序，盘上是裸行）
        const raw = JSON.parse(readFileSync(join(root, 'abstractions.json'), 'utf8'));
        assert.ok(raw.length >= 1);
        for (const row of raw) {
            assert.ok(typeof row.rowId === 'string' && row.rowId !== '', `rowId 必须落盘：${JSON.stringify(row)}`);
            assert.ok(Number.isFinite(row.clock), 'clock 必须落盘');
            assert.ok(Number.isInteger(row.recordedTurn), 'recordedTurn 必须落盘');
        }

        // 撤销通道对这批行必须可用（修复前 forget 永远 0 命中）
        const f = await remember.execute({
            action: 'forget', turn: 5, target: 'abstractions', rowId: raw[0].rowId,
            reason: '测试：撤销 sleeptime 产物', confirmedByUser: true,
        });
        assert.ok(f.affected >= 1, `forget 应命中：${JSON.stringify(f)}`);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});