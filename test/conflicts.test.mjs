// test/conflicts.test.mjs — 矛盾检测（v0.13.0）。
//
// 锁口径：确定性检出四类矛盾；只显形不裁决（不写账）；简报把矛盾摆到硬告警位。
// 检测本身用真实账本行形状（facts / derivations / aliases），不 mock。

import test from 'node:test';
import assert from 'node:assert/strict';
import { detectConflicts, conflictDigest, conflictSummary } from '../lib/conflicts.js';
import { assembleBriefing } from '../lib/briefing.js';

const ev = { kind: 'asserted', source: 'test' };
const fact = (entity, key, value, turn = 1) => ({ entity, key, value, turn, evidence: ev });

test('alias-split：同一别名指向过多个规范名 → 时间线被劈开', () => {
    const conflicts = detectConflicts({
        aliases: [
            { alias: 'user', canonical: '用户', turn: 1 },
            { alias: 'user', canonical: 'User', turn: 9 },
            { alias: 'k8s', canonical: 'K8s 集群', turn: 2 },
        ],
    });
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].type, 'alias-split');
    assert.deepEqual(conflicts[0].canonicals, ['用户', 'User']);
});

test('derivation-vs-fact：推论结论与事实取值不一致（按 as-of 判定）', () => {
    const facts = [fact('用户', '部署环境', 'EKS', 6)];
    const derivations = [{
        id: 'D1', turn: 5, confidence: 70,
        conclusion: { entity: '用户', key: '部署环境', value: 'TKE-旧' },
        premises: [{ entity: '用户', key: '部署环境' }],
    }];
    // 第 5 轮时事实还是 TKE-旧（未落 EKS）——不算矛盾
    assert.equal(detectConflicts({ facts, derivations, atTurn: 5 }).length, 0);
    // 第 6 轮落账 EKS 后，推论与事实对不上
    const c = detectConflicts({ facts, derivations, atTurn: 6 });
    assert.equal(c.length, 1);
    assert.equal(c[0].type, 'derivation-vs-fact');
    assert.equal(c[0].factValue, 'EKS');
    assert.equal(c[0].derivationValue, 'TKE-旧');
});

test('duplicate-entity / near-duplicate-entity：实体分裂与写法分叉', () => {
    const dup = detectConflicts({
        facts: [
            fact('用户', '部署环境', 'EKS', 1), fact('用户', '时区', 'UTC+8', 1), fact('用户', '语气', '简洁', 1),
            fact('客户', '部署环境', 'EKS', 2), fact('客户', '时区', 'UTC+8', 2),
        ],
    });
    const dupTypes = dup.map((c) => c.type);
    assert.ok(dupTypes.includes('duplicate-entity'));
    const d = dup.find((c) => c.type === 'duplicate-entity');
    assert.deepEqual(d.entities.sort(), ['客户', '用户'].sort());
    assert.deepEqual(d.sharedKeys.sort(), ['时区', '部署环境'].sort());

    const near = detectConflicts({
        facts: [fact('K8s 集群', '版本', '1.28', 1), fact('k8s集群', '区域', '北京', 1)],
    });
    assert.equal(near.length, 1);
    assert.equal(near[0].type, 'near-duplicate-entity');
});

test('无矛盾时返回空数组（不制造噪声）', () => {
    const facts = [fact('用户', '部署环境', 'EKS', 1), fact('团队', '人数', '6', 1)];
    const derivations = [{ id: 'D1', turn: 1, conclusion: { entity: '用户', key: '部署环境', value: 'EKS' } }];
    assert.deepEqual(detectConflicts({ facts, derivations, aliases: [{ alias: 'user', canonical: '用户' }] }), []);
});

test('conflictDigest：空 = 无段；非空 = 计数 + 逐条 + 摘要', () => {
    assert.deepEqual(conflictDigest([]), []);
    const conflicts = detectConflicts({
        facts: [fact('K8s 集群', '版本', '1.28'), fact('k8s集群', '区域', '北京')],
    });
    const lines = conflictDigest(conflicts);
    assert.match(lines[0], /账本矛盾 1 处/);
    assert.match(lines[1], /near-duplicate-entity/);
    assert.deepEqual(conflictSummary(conflicts), { total: 1, byType: { 'near-duplicate-entity': 1 } });
});

test('简报：矛盾段进硬告警位，且不影响其它段', () => {
    const facts = [fact('用户', '部署环境', 'EKS', 1), fact('客户', '部署环境', 'EKS', 1), fact('客户', '时区', 'UTC+8', 1), fact('用户', '时区', 'UTC+8', 1)];
    const conflicts = detectConflicts({ facts });
    const b = assembleBriefing({ facts, currentTurn: 5, conflicts, budgetChars: 6000 });
    assert.match(b.text, /账本矛盾/);
    assert.ok(b.sections.some((s) => s.name === 'conflict'));
    assert.ok(b.sections.some((s) => s.name === 'facts'));
});