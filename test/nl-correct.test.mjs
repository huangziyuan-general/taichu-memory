// test/nl-correct.test.mjs — 自然语言纠错（v0.20.0，借鉴 memU 的 NL feedback 纠错）：
// 用户说「你记错了，X 其实是 Y」→ 词法精确定位旧账（entity+key，多条取最新）
// + 逐字引文门禁（转述不算证据）→ 生成可交候选池的纠错候选，不绕过证据闸。
// 锁三条纪律：
//   ① 定位不猜：命中旧行带审计（原值/原轮次），新旧同值 → 幂等不入池（你记的就是对的）；
//   ② 写入须证据：缺 evidence.source 或 quote<4 字 → ok:false + fail-loud 明示缺什么；
//   ③ 候选走人工确认通道（origin='user'），本模块零写（纯函数，不碰账本）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { nlCorrection, nlCorrections } from '../lib/nl-correct.js';

const F = (entity, key, value, turn) => ({ entity, key, value, turn, ts: `t${turn}` });

test('定位旧账 + 补逐字引文 → 生成可入池纠错候选（origin=user + 审计注记）', () => {
    const facts = [F('用户', '部署环境', 'TKE', 1), F('用户', '部署环境', 'EKS', 5)];
    const r = nlCorrection({
        facts,
        entity: '用户', key: '部署环境', value: 'K8s 自建',
        evidence: { source: '会话12', quote: '我们最终决定用 K8s 自建集群' },
    });
    assert.equal(r.ok, true);
    assert.equal(r.oldEqualsNew, false);
    assert.deepEqual(r.located, { entity: '用户', key: '部署环境', oldValue: 'EKS', oldTurn: 5 });
    // 候选合法：可交 addCandidates（evidence 逐字引文）
    assert.equal(r.proposal.kind, 'fact');
    assert.equal(r.proposal.origin, 'user');
    assert.equal(r.proposal.value, 'K8s 自建');
    assert.equal(r.proposal.evidence.quote, '我们最终决定用 K8s 自建集群');
    assert.match(r.proposal.note, /原值「EKS」/); // 审计固化 原值→新值 + 定位轮次
});

test('新旧同值 → 幂等，reason 明示「你记的就是对的」，不入池', () => {
    const facts = [F('用户', '部署环境', 'EKS', 5)];
    const r = nlCorrection({
        facts, entity: '用户', key: '部署环境', value: 'EKS',
        evidence: { source: 's', quote: '部署环境就是 EKS' },
    });
    assert.equal(r.oldEqualsNew, true);
    assert.match(r.reason, /你记的就是对的/);
});

test('缺引文（转述）→ ok:false + fail-loud（写入须证据红线）', () => {
    const facts = [F('用户', '部署环境', 'TKE', 1)];
    const r = nlCorrection({
        facts, entity: '用户', key: '部署环境', value: 'EKS',
        evidence: { source: '会话12', quote: '' }, // 没给逐字引文
    });
    assert.equal(r.ok, false);
    assert.match(r.reason, /逐字引文/);
});

test('缺 evidence.source → ok:false + fail-loud', () => {
    const facts = [F('用户', '部署环境', 'TKE', 1)];
    const r = nlCorrection({ facts, entity: '用户', key: '部署环境', value: 'EKS', evidence: { quote: '原文某句' } });
    assert.equal(r.ok, false);
    assert.match(r.reason, /evidence.source/);
});

test('库里没有该 key → 允许补记（仍带证据入池），reason 明示是补记不是纠错', () => {
    const facts = [F('用户', '部署环境', 'TKE', 1)];
    const r = nlCorrection({
        facts, entity: '用户', key: '数据库', value: 'RDS',
        evidence: { source: '会话12', quote: '数据库换成了 RDS' },
    });
    assert.equal(r.ok, true);
    assert.equal(r.located, null);
    assert.match(r.reason, /补记/);
    assert.match(r.proposal.note, /补记/);
});

test('缺 entity/key → ok:false（定位靠一级键，写全再提）', () => {
    const r = nlCorrection({ facts: [], key: '部署环境', value: 'EKS', evidence: { source: 's', quote: '原文某句' } });
    assert.equal(r.ok, false);
    assert.match(r.reason, /entity/);
});

test('批量 nlCorrections：同值/缺项的条如实跳过（skipped），可入池的入 proposals', () => {
    const facts = [F('用户', '部署环境', 'TKE', 1), F('用户', '数据库', 'RDS', 2)];
    const res = nlCorrections([
        // 有效纠错
        { entity: '用户', key: '部署环境', value: 'EKS', evidence: { source: 's1', quote: '改用 EKS 了' } },
        // 同值（幂等）→ 跳过
        { entity: '用户', key: '数据库', value: 'RDS', evidence: { source: 's1', quote: '数据库还是 RDS' } },
        // 缺引文 → 跳过
        { entity: '用户', key: '域名', value: 'x.com', evidence: { source: 's1', quote: '' } },
    ], facts);
    assert.equal(res.proposals.length, 1, '只有第 1 条可入池');
    assert.equal(res.proposals[0].entity, '用户');
    assert.equal(res.skipped, 2, '同值 + 缺引文各跳一条');
    assert.equal(res.audits.length, 3);
    assert.equal(res.audits[1].oldEqualsNew, true);
});
