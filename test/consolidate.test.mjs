// test/consolidate.test.mjs — 巩固/抽象（v0.13.0）。
//
// 锁口径：抽象必须挂前提（covers）与引文；禁未来前提；前提变了/被撤销 → 标失效；
// 抽象进简报单独一段，不冒充事实。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    consolidationCandidates, applyAbstractions, abstractionWarnings,
    abstractionDigest, abstractionStaleDigest, MIN_CHANGE_CHAIN,
} from '../lib/consolidate.js';
import { assembleBriefing } from '../lib/briefing.js';
import { apply } from '../lib/dsh-entry.js';

const ev = { kind: 'asserted', source: 'test' };
const fact = (rowId, entity, key, value, turn, importance) => ({
    rowId, entity, key, value, turn, evidence: ev, ...(importance !== undefined ? { importance } : {}),
});

test('consolidationCandidates：同键变更链 / 实体画像（无 rowId 的行不挂前提）', () => {
    const facts = [
        fact('F1-0', '用户', '部署环境', 'TKE', 1),
        fact('F2-0', '用户', '部署环境', 'EKS', 2),
        fact('F3-0', '用户', '部署环境', 'ACK', 3),
        fact('F3-1', '用户', '时区', 'UTC+8', 3),
        fact('F3-2', '用户', '语气', '简洁', 3),
        { entity: '临时', key: 'x', value: 'y', turn: 4, evidence: ev }, // 无 rowId：不能当候选前提
    ];
    const cands = consolidationCandidates({ facts });
    const pattern = cands.find((c) => c.kind === 'pattern' && c.entity === '用户');
    assert.ok(pattern !== undefined, '同键变更 3 次应产生 pattern 候选');
    assert.equal(pattern.covers.length, MIN_CHANGE_CHAIN);
    assert.match(pattern.text, /TKE → EKS → ACK/);
    const summary = cands.find((c) => c.kind === 'summary' && c.entity === '用户');
    assert.ok(summary !== undefined, '3 个键应产生 summary 候选');
    assert.equal(summary.covers.length, 3);
    assert.ok(cands.every((c) => c.covers.every((id) => id !== '')));
});

test('applyAbstractions：前提缺失 / 未来前提 / 无引文 → 拒收；幂等跳过', () => {
    const facts = [
        fact('F1-0', '用户', '部署环境', 'TKE', 1),
        fact('F2-0', '用户', '部署环境', 'EKS', 2),
    ];
    const base = { kind: 'pattern', text: '部署口径总在变，先确认再动手', covers: ['F1-0', 'F2-0'], evidence: [{ source: 's', quote: '部署环境 EKS' }] };
    const r1 = applyAbstractions([], [base], { turn: 3, now: '2026-12-14T00:00:00.000Z', facts });
    assert.equal(r1.added.length, 1);
    assert.equal(r1.added[0].covers.length, 2);

    const r2 = applyAbstractions(r1.abstractions, [base], { turn: 4, now: '2026-12-14T00:00:00.000Z', facts });
    assert.equal(r2.added.length, 0);
    assert.equal(r2.skipped.length, 1);

    const missing = applyAbstractions([], [{ ...base, covers: ['F9-9'] }], { turn: 3, now: '2026-12-14T00:00:00.000Z', facts });
    assert.equal(missing.added.length, 0);
    assert.match(missing.rejected[0].reason, /不存在的行/);

    // 未来前提：提交轮号早于前提行 → 这是后见之明，不是归纳
    const future = applyAbstractions([], [base], { turn: 1, now: '2026-12-14T00:00:00.000Z', facts });
    assert.equal(future.added.length, 0);
    assert.match(future.rejected[0].reason, /未来前提/);

    const noEvidence = applyAbstractions([], [{ ...base, evidence: [] }], { turn: 3, now: '2026-12-14T00:00:00.000Z', facts });
    assert.equal(noEvidence.added.length, 0);
    assert.match(noEvidence.rejected[0].reason, /evidence/);
});

test('abstractionWarnings：前提改值 → stale；前提被撤销（不可见）→ broken', () => {
    const facts = [
        fact('F1-0', '用户', '部署环境', 'TKE', 1),
        fact('F2-0', '用户', '部署环境', 'EKS', 2),
    ];
    const a = { rowId: 'A1-0', kind: 'pattern', text: '部署环境变过一次', covers: ['F1-0'], turn: 2 };
    const w1 = abstractionWarnings([a], { facts });
    assert.equal(w1.length, 1);
    assert.equal(w1[0].stale.length, 1);
    assert.equal(w1[0].stale[0].currentValue, 'EKS');

    // 前提被撤销后从可见视图消失 → broken
    const w2 = abstractionWarnings([a], { facts: facts.slice(1) });
    assert.equal(w2.length, 1);
    assert.deepEqual(w2[0].broken, ['F1-0']);

    // 同值重复落账不算前提失效（covers 指向当前值那一行）
    const same = [...facts, fact('F3-0', '用户', '部署环境', 'EKS', 3)];
    const dupAbs = { ...a, covers: ['F2-0'] };
    assert.equal(abstractionWarnings([dupAbs], { facts: same }).length, 0);
});

test('简报：抽象单独一段；前提失效进硬告警位', () => {
    const facts = [fact('F1-0', '用户', '部署环境', 'TKE', 1), fact('F2-0', '用户', '部署环境', 'EKS', 2)];
    const abstractions = [{ rowId: 'A1-0', kind: 'pattern', text: '部署环境改过一次，决定前先确认', covers: ['F2-0'], turn: 2 }];
    const b1 = assembleBriefing({ facts, abstractions, currentTurn: 2, budgetChars: 6000 });
    assert.ok(b1.sections.some((s) => s.name === 'abstraction'));
    assert.match(b1.text, /巩固（由多条事实归纳/);

    const b2 = assembleBriefing({ facts, abstractions, currentTurn: 3, budgetChars: 6000 });
    // covers F2-0 仍是当前值 → 不失效；把 covers 换成被覆盖的 F1-0 才失效
    const staleAbs = [{ ...abstractions[0], covers: ['F1-0'] }];
    const b3 = assembleBriefing({ facts, abstractions: staleAbs, currentTurn: 3, budgetChars: 6000 });
    assert.ok(b3.sections.some((s) => s.name === 'abstraction-stale'));
    assert.match(b3.text, /抽象前提失效/);
    assert.ok(b2.sections.every((s) => s.name !== 'abstraction-stale'));
    assert.match(abstractionDigest(abstractions)[0], /归纳自 1 条前提/);
    const staleLines = abstractionStaleDigest([{ kind: 'pattern', text: 'x', broken: [], stale: [{ entity: '用户', key: '部署环境', currentValue: 'EKS' }] }]);
    assert.match(staleLines[1], /前提变了/);
});

// ── 插件全链路：index → facts → consolidate → 前提变更 → brief 告警 ──────────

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

test('插件：consolidate 过证据闸落账，前提变更后 brief 显形失效', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-consolidate-'));
    try {
        const { ctx, tools } = mockCtx();
        apply(ctx, { root, budgetChars: 6000, autoRecall: false, autoPropose: false });
        const index = toolOf(tools, 'taichu_index');
        const remember = toolOf(tools, 'taichu_remember');
        const brief = toolOf(tools, 'taichu_brief');

        const DOC = '用户说：部署环境先用 TKE，后来切到 EKS；以后决定前先确认当前环境。';
        await index.execute({ docs: JSON.stringify([{ source: 'S', anchor: 1, seq: 0, text: DOC }]) });

        const f1 = await remember.execute({
            action: 'facts', turn: 1,
            facts: JSON.stringify([{ entity: '用户', key: '部署环境', value: 'TKE', source: 'S', quote: '部署环境先用 TKE' }]),
        });
        assert.equal(f1.addedCount, 1);
        const f2 = await remember.execute({
            action: 'facts', turn: 2,
            facts: JSON.stringify([{ entity: '用户', key: '部署环境', value: 'EKS', source: 'S', quote: '后来切到 EKS' }]),
        });
        assert.equal(f2.addedCount, 1);
        const covers = [f1.added[0].rowId, f2.added[0].rowId];

        // 候选信号（零模型）：同键变更 2 次未到阈值 → 无 pattern；显式提交仍可
        const read1 = await remember.execute({ action: 'abstractions', turn: 3 });
        assert.equal(read1.count, 0);
        assert.equal(read1.candidates.length, 0);

        const c = await remember.execute({
            action: 'consolidate', turn: 3,
            abstractions: JSON.stringify([{
                kind: 'pattern', text: '部署环境换过一次：决定前先确认当前值', covers,
                evidence: [{ source: 'S', quote: '决定前先确认当前环境' }], confidence: 80,
            }]),
        });
        assert.equal(c.addedCount, 1, JSON.stringify(c.rejected));
        assert.deepEqual(c.rejected, []);

        const b1 = await brief.execute({ turn: 3 });
        assert.match(b1.text, /巩固（由多条事实归纳/);
        assert.match(b1.text, /决定前先确认当前值/);

        // 前提被新事实覆盖 → covers 里的旧行不再是当前值 → 抽象失效
        await remember.execute({
            action: 'facts', turn: 8,
            facts: JSON.stringify([{ entity: '用户', key: '部署环境', value: 'ACK', source: 'S', quote: '部署环境先用 TKE' }]),
        });
        const b2 = await brief.execute({ turn: 9 });
        assert.match(b2.text, /抽象前提失效/);
        const read2 = await remember.execute({ action: 'abstractions', turn: 9 });
        assert.equal(read2.warnings.length, 1);
        assert.ok(read2.warnings[0].stale.length >= 1);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});