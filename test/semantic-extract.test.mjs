// test/semantic-extract.test.mjs — 语义抽取（LLM 候选仍走证据闸通道）。
//
// 锁三条红线：
//   ① LLM 只产候选，不直接落账——产物交 addCandidates 仍逐字过证据闸；
//   ② LLM 编造的 quote 过不了闸就被丢（用真实 verifyEvidence 验，不 mock）；
//   ③ LLM 失败 / 回非 JSON → ok:false 降级，不静默吞。

import test from 'node:test';
import assert from 'node:assert/strict';
import { extractSemantic } from '../lib/semantic-extract.js';
import { addCandidates, normalizeProposal } from '../lib/candidates.js';
import { verifyEvidence } from '../lib/facts.js';

/** 假 LLM：把「抽取提示词 + 原文」里的稳定句回吐成候选（确定性、可断言）。 */
function fakeChat(proposalsJson) {
    return async (messages) => ({ ok: true, content: proposalsJson, reason: null });
}

const TEXT = '把 K8s 的副本数调到 8。我们以后所有服务都部署到 EKS，别再碰 TKE 了。';

test('extractSemantic：fact 与 alias 候选都产出（带 source，LLM 只负责捞）', async () => {
    const r = await extractSemantic(fakeChat(JSON.stringify([
        { kind: 'fact', entity: '系统', key: '副本数', value: '8', quote: '把 K8s 的副本数调到 8' },
        { kind: 'alias', alias: 'k8s', canonical: 'K8s 集群', quote: '把 K8s 的副本数调到 8' },
    ])), TEXT, { source: '会话:9', max: 4 });
    assert.equal(r.ok, true);
    assert.equal(r.proposals.length, 2);
    assert.deepEqual(r.proposals[0], { kind: 'fact', entity: '系统', key: '副本数', value: '8', quote: '把 K8s 的副本数调到 8', source: '会话:9' });
    assert.equal(r.proposals[1].kind, 'alias');
});

test('红线①：候选交 addCandidates 仍过证据闸——真 quote 进池，编造 quote 被丢', async () => {
    const good = await extractSemantic(fakeChat(JSON.stringify([
        { kind: 'fact', entity: '团队', key: '部署环境', value: 'EKS', quote: '我们以后所有服务都部署到 EKS，别再碰 TKE 了' },
        { kind: 'fact', entity: '团队', key: '部署环境', value: 'GCP', quote: '模型编造的引文（原文里没有）' },
    ])), TEXT, { source: '会话:9' });
    const accepted = [];
    const rejected = [];
    for (const p of good.proposals) {
        const norm = normalizeProposal(p, 0);
        const bad = verifyEvidence({ kind: 'quote', source: norm.evidence.source, quote: norm.evidence.quote }, TEXT);
        if (bad === null) accepted.push(norm); else rejected.push({ p, reason: bad });
    }
    assert.equal(accepted.length, 1);
    assert.equal(rejected.length, 1);
    assert.match(rejected[0].reason, /逐字找不到/);
    // 真 quote 进池 = pending（与确定性抽取同一通道）
    const res = addCandidates([], accepted, { turn: 3, now: new Date().toISOString() });
    assert.equal(res.added.length, 1);
    assert.equal(res.added[0].status, 'pending');
});

test('红线②：LLM 失败 / 坏回复 → ok:false，降级确定性抽取（不静默吞）', async () => {
    const fail = await extractSemantic(async () => ({ ok: false, content: null, reason: 'HTTP 500' }), TEXT);
    assert.equal(fail.ok, false);
    assert.match(fail.reason, /HTTP 500/);
    assert.deepEqual(fail.proposals, []);

    const badJson = await extractSemantic(fakeChat('我没法输出 JSON'), TEXT);
    assert.equal(badJson.ok, false);
    assert.match(badJson.reason, /JSON/);
});

test('空原文短路（不花 token）；max 截断生效', async () => {
    const r = await extractSemantic(fakeChat('[]'), '  ');
    assert.deepEqual(r, { ok: true, proposals: [], reason: null, usage: null });
    const many = await extractSemantic(fakeChat(JSON.stringify([
        { kind: 'fact', entity: 'a', key: 'k', value: 'v', quote: '把 K8s 的副本数调到 8'.slice(0, 8) },
        { kind: 'fact', entity: 'b', key: 'k2', value: 'v2', quote: '把 K8s 的副本数调到 8'.slice(0, 8) },
        { kind: 'fact', entity: 'c', key: 'k3', value: 'v3', quote: '把 K8s 的副本数调到 8'.slice(0, 8) },
    ])), TEXT, { max: 2 });
    assert.equal(many.proposals.length, 2);
});
