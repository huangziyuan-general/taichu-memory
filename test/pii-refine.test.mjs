// test/pii-refine.test.mjs — v0.26.0 P0：PII 校验和精化层（mnemon mask.go 的
// 「patterns, checksums, no model」纪律词法版）。
// 纪律：纯函数；缺省 refine=false = 老命中面一字不变；密钥类无校验位照旧全信。

import test from 'node:test';
import assert from 'node:assert/strict';
import { luhnValid, ibanValid, idCardChecksumValid, refinePiiHits } from '../lib/pii-refine.js';
import { scanPii, applyPiiGate, redactPii } from '../lib/pii-gate.js';

test('Luhn：真卡号过、订单号/假号不过', () => {
    assert.equal(luhnValid('4242424242424242'), true, '经典测试卡号');
    assert.equal(luhnValid('4111111111111111'), true);
    assert.equal(luhnValid('5500005555555559'), true);
    assert.equal(luhnValid('1234567890123456'), false, '订单号（校验位不对）');
    assert.equal(luhnValid('6222020200113249'), false, '非 Luhn 序列');
    assert.equal(luhnValid('123'), false, '长度不在 12–19 直接否');
});

test('IBAN mod-97：标准样例过、尾位错不过', () => {
    assert.equal(ibanValid('GB82 WEST 1234 5698 7654 32'), true, '官方文档样例');
    assert.equal(ibanValid('GB82 WEST 1234 5698 7654 33'), false, '尾位改一 = 校验破');
    assert.equal(ibanValid('DE89 3704 0044 0532 0130 00'), true, '德国样例');
    assert.equal(ibanValid('GB82'), false, '太短');
});

test('大陆身份证 GB 11643 校验位', () => {
    // 自造一个校验位正确的号（前17位 11010119900307123，按加权和算出校验位）
    const w = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
    const map = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2'];
    const head = '11010119900307123';
    let sum = 0;
    for (let i = 0; i < 17; i += 1) sum += Number(head[i]) * w[i];
    const check = map[sum % 11];
    assert.equal(idCardChecksumValid(head + check), true, '校验位正确的号 = 过');
    assert.equal(idCardChecksumValid(head + (check === 'X' ? '1' : 'X')), false, '校验位错一位 = 不过');
    assert.equal(idCardChecksumValid('11010119900307123'), false, '17 位无校验位 = 不过');
});

test('refinePiiHits：bank_card/cn_id_card 过校验，密钥类不动', () => {
    // 订单号：scanPii 命中 bank_card，但 Luhn 不过 → 精化后降级掉
    const orderHits = scanPii('订单 1234567890123456 已发货');
    assert.ok(orderHits.some((h) => h.pattern === 'bank_card'), '正则候选命中');
    const orderRefined = refinePiiHits(orderHits, '订单 1234567890123456 已发货');
    assert.ok(!orderRefined.some((h) => h.pattern === 'bank_card'), '校验不过 = 降级掉');
    // 真卡号：Luhn 过 → 保留
    const cardHits = scanPii('卡号 4242424242424242 记一下');
    const cardRefined = refinePiiHits(cardHits, '卡号 4242424242424242 记一下');
    assert.ok(cardRefined.some((h) => h.pattern === 'bank_card'), 'Luhn 过 = 照打');
    // 密钥类无校验位可验 → 原样保留（漏报一条密钥比误报一个订单号贵）
    const keyText = 'token sk-abcDEF1234567890abcdef';
    const keyRefined = refinePiiHits(scanPii(keyText), keyText);
    assert.equal(keyRefined.length, scanPii(keyText).length, '密钥命中数不变');
});

test('applyPiiGate 缺省 refine=false = 老命中面一字不变', () => {
    const orderText = '订单 1234567890123456 已发货';
    const legacy = applyPiiGate(orderText, 'redact');
    assert.equal(legacy.action, 'redacted', '缺省：订单号照打码（老误报面）');
    const refined = applyPiiGate(orderText, 'redact', { refine: true });
    assert.equal(refined.refined, 1, '精化降级 1 条');
    assert.equal(refined.action, 'pass', '订单号放行后无命中');
    assert.equal(refined.text, orderText, '原文直通');
    // 真卡号 refine 开也照打
    const cardText = '卡号 4242424242424242 记一下';
    const cardRefined = applyPiiGate(cardText, 'redact', { refine: true });
    assert.equal(cardRefined.action, 'redacted');
    assert.match(cardRefined.text, /\[REDACTED:bank_card\]/);
    // 老 redactPii 入口一字不变（不接精化）
    assert.equal(redactPii(orderText).redacted, 1, 'redactPii 老入口 = 老行为');
});
