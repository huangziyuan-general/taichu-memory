// test/pii-gate.test.mjs — Memory Defense 写入前防线（纯规则、零模型、三态 policy）。
//
// 锁四条纪律：
//   ① 默认 off = 原文直通（与 0.15.0 行为完全一致，不静默拦截）；
//   ② redact = 命中整体换占位符（原文一字不留，不截半不掩码——掩码可还原）；
//   ③ block = 命中即拒收（附命中项，原文不入账）；
//   ④ 保守策展：低熵普通密码词不报（误报面大反而没人敢开），高危模式才进表。

import test from 'node:test';
import assert from 'node:assert/strict';
import { PII_PATTERNS, scanPii, redactPii, applyPiiGate } from '../lib/pii-gate.js';

test('模式表策展（高危才进表，可复现）', () => {
    assert.ok(PII_PATTERNS.length >= 15);
    const names = PII_PATTERNS.map((p) => p.name);
    for (const n of ['github_token', 'openai_key', 'private_key', 'cn_phone', 'cn_id_card', 'email', 'password_assign']) {
        assert.ok(names.includes(n), `缺模式 ${n}`);
    }
    // 模式名唯一（占位符与审计靠名）
    assert.equal(new Set(names).size, names.length);
});

test('scanPii：多模式命中 + 预览只留 4 字符（日志不留全量秘密）', () => {
    const hits = scanPii('token sk-abcDEF1234567890abcdef 手机 13812345678');
    const patterns = hits.map((h) => h.pattern);
    assert.ok(patterns.includes('openai_key'));
    assert.ok(patterns.includes('cn_phone'));
    for (const h of hits) assert.equal(h.preview.length, Math.min(4, h.end - h.start));
});

test('红线①：默认 off 原文直通（行为与 0.15.0 一致，不静默改）', () => {
    const dirty = '用 sk-abcDEF1234567890abcdef 部署';
    const r = applyPiiGate(dirty); // 默认 off
    assert.equal(r.action, 'pass');
    assert.equal(r.text, dirty); // 原文一字不动
    assert.ok(r.hits.length > 0); // 但命中被算出来（调用方可选显形，不静默）
});

test('红线②：redact 命中整体换占位符（原文一字不留，不截半不掩码）', () => {
    const r = applyPiiGate('sk-abcDEF1234567890abcdef', 'redact');
    assert.equal(r.action, 'redacted');
    assert.match(r.text, /\[REDACTED:openai_key\]/);
    assert.doesNotMatch(r.text, /abcDEF1234567890/); // 原内容完全消失
});

test('redact 重叠区间只留最外层（占位符不嵌套）', () => {
    // 私钥块内含长串，整块一个占位符
    const key = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowI...（省略长串）\n-----END RSA PRIVATE KEY-----';
    const r = redactPii(key);
    assert.equal(r.redacted, 1);
    assert.match(r.text, /^\[REDACTED:private_key\]$/);
});

test('红线③：block 命中即拒收（原文不入账，附命中项交调用方）', () => {
    const r = applyPiiGate('密码 pw=SuperSecret12345', 'block');
    assert.equal(r.action, 'blocked');
    assert.equal(r.text, null);
    assert.ok(r.hits.some((h) => h.pattern === 'password_assign'));
});

test('红线④：低熵普通词不误报（保守策展）', () => {
    assert.equal(applyPiiGate('password=hunter2 short', 'block').action, 'pass');
    assert.equal(applyPiiGate('今天部署走 EKS，没有秘密', 'block').action, 'pass');
});

test('CN 证件号 / 银行卡 模式（高危个人证件）', () => {
    assert.equal(scanPii('身份证 11010119900307123X').some((h) => h.pattern === 'cn_id_card'), true);
    assert.equal(scanPii('卡号 6222020200113249').some((h) => h.pattern === 'bank_card'), true);
});
