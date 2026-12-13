// test/redact-inject.test.mjs — 脱敏 + 注入预算/去重单测。

import test from 'node:test';
import assert from 'node:assert/strict';
import { redactSecrets, isRedacted } from '../lib/redact.js';
import { applyInjectionBudget, makeInjectionDeduper } from '../lib/inject-budget.js';

// ── redactSecrets ───────────────────────────────────────────────────────────

test('redactSecrets：命中密钥类 → 占位替换', () => {
    const out = redactSecrets('sk-ABCDEFGHIJKLMNOPQRSTUVWXY 部署完成');
    assert.ok(out.includes('[REDACTED:API_KEY]'));
    assert.ok(!out.includes('ABCDEFGHIJKLMNOPQRSTUVWXY'));
});

test('redactSecrets：Bearer 头脱敏', () => {
    const out = redactSecrets('Authorization: Bearer abcdef1234567890');
    assert.ok(out.includes('[REDACTED:BEARER]'));
});

test('redactSecrets：身份证 / 手机号脱敏', () => {
    assert.ok(redactSecrets('证件 110101199001011234').includes('[REDACTED:ID_CARD]'));
    assert.ok(redactSecrets('电话 13812345678').includes('[REDACTED:PHONE]'));
});

test('redactSecrets：纯文本不变', () => {
    assert.equal(isRedacted('部署环境是 TKE', redactSecrets('部署环境是 TKE')), false);
});

// ── applyInjectionBudget ────────────────────────────────────────────────────

test('applyInjectionBudget：超帽丢尾部', () => {
    const items = ['a'.repeat(300), 'b'.repeat(300), 'c'.repeat(300)];
    const r = applyInjectionBudget(items, 600);
    assert.deepEqual(r.items, ['a'.repeat(300)]);
    assert.equal(r.truncated, true);
    assert.equal(r.usedChars, 300);
});

test('applyInjectionBudget：0 = 不限，全保留', () => {
    const items = ['x', 'y', 'z'];
    const r = applyInjectionBudget(items, 0);
    assert.deepEqual(r.items, items);
    assert.equal(r.truncated, false);
});

test('applyInjectionBudget：空输入', () => {
    const r = applyInjectionBudget([], 100);
    assert.deepEqual(r.items, []);
    assert.equal(r.usedChars, 0);
});

// ── makeInjectionDeduper ────────────────────────────────────────────────────

test('makeInjectionDeduper：同一条单会话最多注入 2 次', () => {
    const d = makeInjectionDeduper(2);
    assert.equal(d.shouldInject('k1'), true);
    assert.equal(d.shouldInject('k1'), true);
    assert.equal(d.shouldInject('k1'), false);
    assert.equal(d.shouldInject('k2'), true);
});

test('makeInjectionDeduper：cap=0 永不注入', () => {
    const d = makeInjectionDeduper(0);
    assert.equal(d.shouldInject('k1'), false);
    assert.equal(d.shouldInject('k1'), false);
    assert.equal(d.seen.get('k1'), undefined);
});
