// test/reflection-compact.test.mjs — ③ compact 建议带 covers（v0.21.0，借鉴 MemoryBear 融合保留溯源）
// + ④ 确定性反思通道（借鉴 MemoryBear 反思引擎 Layer2：矛盾巡检 → 可行动候选）：
//   · compactSuggestions 的被压建议带上「被顶旧行 rowId 清单」，压缩产物从此可接进
//     抽象前提追踪（covers 行被改/撤 → 代码显形「压缩依据动过了」）；缺 rowId 的旧行
//     如实不挂（误挂比漏挂危险）；候选 note 固化 covers 计数。
//   · reflectionCandidates 把 detectConflicts 的确定性可修复矛盾（alias-split /
//     near-duplicate）转成别名候选进池（人 confirm 才落账，产物仍过证据闸）；
//     需人裁决的（duplicate-entity / derivation-vs-fact）出 reviews 文本，不入池。
// 纪律：纯函数零 io、零模型、只出建议不裁决；缺省不调用 = 零变化。

import test from 'node:test';
import assert from 'node:assert/strict';
import { compactSuggestions, compactFactsToCandidates } from '../lib/compact.js';
import { reflectionCandidates, detectConflicts } from '../lib/conflicts.js';

test('③ compactSuggestions 带 covers（被顶旧行 rowId 清单，缺 rowId 的如实跳过）', () => {
    const facts = [
        { rowId: 'F1-0', entity: '用户', key: 'env', value: 'TKE', turn: 1, ts: 't1' },
        { rowId: 'F2-0', entity: '用户', key: 'env', value: 'EKS', turn: 2, ts: 't2' },
        { rowId: 'F3-0', entity: '用户', key: 'env', value: 'K8s', turn: 3, ts: 't3' },
        { entity: '团队', key: 'env', value: 'GKE', turn: 1, ts: 't1' }, // 无 rowId 的旧行（不挂 covers）
        { entity: '团队', key: 'env', value: 'AKS', turn: 2, ts: 't2' },
        { entity: '团队', key: 'env', value: 'EKS', turn: 3, ts: 't3' },
    ];
    const sug = compactSuggestions(facts, { minRuns: 3 });
    const userKey = sug.find((s) => s.entity === '用户');
    assert.ok(userKey, '改值 ≥3 的键出建议');
    assert.deepEqual(userKey.covers, ['F1-0', 'F2-0'], 'covers = 被顶的旧行 rowId（不含当前行 F3-0）');
    // 无 rowId 的旧行：covers 为空（误挂比漏挂危险）
    const teamKey = sug.find((s) => s.entity === '团队');
    assert.equal(teamKey.covers.length, 0, '缺 rowId 的旧行如实不挂 covers');
});

test('③ 候选 note 固化 covers 计数（可审计：压自几版、绑了几条前提）', () => {
    const facts = [
        { rowId: 'F1-0', entity: '用户', key: 'env', value: 'a', turn: 1, ts: 't1' },
        { rowId: 'F2-0', entity: '用户', key: 'env', value: 'b', turn: 2, ts: 't2' },
        { rowId: 'F3-0', entity: '用户', key: 'env', value: 'c', turn: 3, ts: 't3' },
    ];
    const sug = compactSuggestions(facts, { minRuns: 3 });
    const cands = compactFactsToCandidates(sug);
    assert.equal(cands.length, 1);
    assert.match(cands[0].note, /covers=2/);
    assert.equal(cands[0].origin, 'tool');
});

test('④ reflectionCandidates：可修复矛盾（alias-split / near-dup）→ 别名候选；需裁决的 → reviews', () => {
    // 造 detectConflicts 能检出的矛盾：别名分裂 + 近似重复实体
    const aliases = [
        { alias: 'k8s', canonical: 'K8s', turn: 1, ts: 't1' },
        { alias: 'k8s', canonical: 'Kubernetes', turn: 5, ts: 't5' }, // 分裂
    ];
    const facts = [
        { entity: '部署 环境', key: 'x', value: '1', turn: 1, ts: 't1' },
        { entity: '部署环境', key: 'x', value: '1', turn: 1, ts: 't1' }, // 近似重复（只差空格）
    ];
    const found = detectConflicts({ facts, aliases, derivations: [] });
    const { candidates, reviews } = reflectionCandidates(found);
    // alias-split → 出候选（登记到最新指向 Kubernetes）
    assert.ok(candidates.some((c) => c.kind === 'alias' && c.alias === 'k8s' && c.canonical === 'Kubernetes'));
    // near-dup → 出候选（归一：把「部署 环境」归到「部署环境」）
    assert.ok(candidates.some((c) => c.kind === 'alias' && c.alias === '部署 环境' && c.canonical === '部署环境'));
    // 候选全带审计注记 + origin
    for (const c of candidates) {
        assert.equal(c.origin, 'tool');
        assert.match(c.note, /反思/);
    }
    // 空矛盾 = 空产物（零变化）
    assert.deepEqual(reflectionCandidates([]), { candidates: [], reviews: [] });
});

test('④ derivation-vs-fact / duplicate-entity 出 reviews（不入池——语义裁决不归代码）', () => {
    const found = [
        { type: 'derivation-vs-fact', detail: '推论 D1 过期', entity: '团队', key: '规模' },
        { type: 'duplicate-entity', detail: '「用户」与「User」疑似同一', entities: ['用户', 'User'] },
    ];
    const { candidates, reviews } = reflectionCandidates(found);
    assert.equal(candidates.length, 0, '需人裁决的矛盾不入池');
    assert.equal(reviews.length, 2);
    assert.match(reviews[0], /derivation-vs-fact/);
    assert.match(reviews[1], /duplicate-entity/);
});

test('④ limit 截断 + 坏输入不抛（纯函数健壮性）', () => {
    const many = Array.from({ length: 5 }, (_, i) => ({
        type: 'near-duplicate-entity', entities: ['A', `B${i}`], detail: `d${i}`,
    }));
    const { candidates } = reflectionCandidates(many, { limit: 2 });
    assert.ok(candidates.length <= 2, 'limit 生效');
    assert.deepEqual(reflectionCandidates(null), { candidates: [], reviews: [] });
    assert.deepEqual(reflectionCandidates('x'), { candidates: [], reviews: [] });
});
