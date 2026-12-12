// test/evidence-sign.test.mjs — Ed25519 证据签名 + applyFactUpdates signer + verifyEvidence verifier。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    canonicalEvidencePayload, createSigner, createVerifier, generateEvidenceKeys,
} from '../lib/evidence-sign.js';
import { applyFactUpdates, verifyEvidence } from '../lib/facts.js';

const NOW = '2026-12-12T00:00:00Z';

// ── canonicalEvidencePayload ────────────────────────────────────────────────

test('canonicalEvidencePayload：key 排序确定性', () => {
    const e1 = { kind: 'quote', source: 's', quote: 'q' };
    const e2 = { quote: 'q', source: 's', kind: 'quote' };
    assert.equal(canonicalEvidencePayload(e1), canonicalEvidencePayload(e2));
    // kind 缺省 = quote
    assert.equal(
        canonicalEvidencePayload({ source: 's', quote: 'q' }),
        canonicalEvidencePayload({ kind: 'quote', source: 's', quote: 'q' }),
    );
    // asserted 类 quote 可空
    assert.equal(
        canonicalEvidencePayload({ kind: 'asserted', source: 's' }),
        JSON.stringify({ kind: 'asserted', quote: '', source: 's' }),
    );
});

// ── generateEvidenceKeys ───────────────────────────────────────────────────

test('generateEvidenceKeys：PEM 格式合法', () => {
    const { publicPem, privatePem } = generateEvidenceKeys();
    assert.match(publicPem, /BEGIN PUBLIC KEY/);
    assert.match(privatePem, /BEGIN PRIVATE KEY/);
});

// ── createSigner / createVerifier 往返 ─────────────────────────────────────

test('createSigner + createVerifier：正确密钥验签通过，错误 payload 验签失败', () => {
    const { publicPem, privatePem } = generateEvidenceKeys();
    const signer = createSigner(privatePem);
    const verifier = createVerifier(publicPem);
    const payload = canonicalEvidencePayload({ source: 'session-42#msg-7', quote: '生产环境是 TKE' });
    const sig = signer(payload);
    assert.ok(typeof sig === 'string' && sig.length > 0);
    assert.equal(verifier(payload, sig), true);
    // 篡改 payload → 验签失败
    assert.equal(verifier(payload + 'x', sig), false);
    // 篡改 sig → 验签失败
    assert.equal(verifier(payload, sig.slice(0, -2)), false);
});

test('createSigner：空 PEM 抛错', () => {
    assert.throws(() => createSigner(''), /PEM 不能为空/);
    assert.throws(() => createVerifier(''), /PEM 不能为空/);
});

// ── applyFactUpdates + signer ──────────────────────────────────────────────

test('applyFactUpdates：传入 signer 后 evidence 自动带 sig', () => {
    const { publicPem, privatePem } = generateEvidenceKeys();
    const signer = createSigner(privatePem);
    const verifier = createVerifier(publicPem);

    const updates = [{
        entity: '用户',
        key: '部署环境',
        value: 'TKE',
        evidence: { source: 'session-42#msg-7', quote: '生产环境是 TKE' },
    }];
    const { facts, added } = applyFactUpdates([], updates, { turn: 1, now: NOW, signer });
    assert.equal(added.length, 1);
    assert.ok(typeof added[0].evidence.sig === 'string');
    assert.ok(added[0].evidence.sig.length > 0);
    // 验签通过
    const payload = canonicalEvidencePayload(added[0].evidence);
    assert.equal(verifier(payload, added[0].evidence.sig), true);
});

test('applyFactUpdates：不传 signer 时 evidence 无 sig（0.4.x 兼容）', () => {
    const updates = [{
        entity: '用户',
        key: '部署环境',
        value: 'TKE',
        evidence: { source: 'session-42#msg-7', quote: '生产环境是 TKE' },
    }];
    const { facts } = applyFactUpdates([], updates, { turn: 1, now: NOW });
    assert.equal(facts[0].evidence.sig, undefined);
});

// ── verifyEvidence + verifier ──────────────────────────────────────────────

test('verifyEvidence：sig 存在 + verifier 可用 → 验签通过走 quote 校验', () => {
    const { publicPem, privatePem } = generateEvidenceKeys();
    const signer = createSigner(privatePem);
    const verifier = createVerifier(publicPem);

    const evidence = { source: 'session-42', quote: '生产环境是 TKE' };
    evidence.sig = signer(canonicalEvidencePayload(evidence));
    const sourceText = 'user: 我们生产环境是 TKE 集群。';
    // 验签通过 + quote 命中 → null
    assert.equal(verifyEvidence(evidence, sourceText, verifier), null);
});

test('verifyEvidence：sig 被篡改 → 拒收（比 quote 缺失更硬的告警）', () => {
    const { publicPem, privatePem } = generateEvidenceKeys();
    const signer = createSigner(privatePem);
    const verifier = createVerifier(publicPem);

    const evidence = { source: 'session-42', quote: '生产环境是 TKE' };
    evidence.sig = signer(canonicalEvidencePayload(evidence));
    // 篡改 sig（模拟原文被改后重签失败的场景）
    evidence.sig = evidence.sig.slice(0, -2) + 'ff';
    const sourceText = 'user: 我们生产环境是 TKE 集群。';
    const result = verifyEvidence(evidence, sourceText, verifier);
    assert.ok(typeof result === 'string');
    assert.match(result, /签名校验失败/);
});

test('verifyEvidence：无 verifier 时 sig 存在也不影响（默认关闭）', () => {
    const { privatePem } = generateEvidenceKeys();
    const signer = createSigner(privatePem);
    const evidence = { source: 'session-42', quote: '生产环境是 TKE' };
    evidence.sig = signer(canonicalEvidencePayload(evidence));
    const sourceText = 'user: 我们生产环境是 TKE 集群。';
    // 不传 verifier → sig 被忽略，只走 quote 校验
    assert.equal(verifyEvidence(evidence, sourceText), null);
});

test('applyFactUpdates：signer 非函数抛错', () => {
    assert.throws(
        () => applyFactUpdates([], [], { turn: 1, now: NOW, signer: 42 }),
        /signer 必须是函数/);
});
