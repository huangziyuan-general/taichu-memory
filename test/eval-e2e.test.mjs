// test/eval-e2e.test.mjs — 端到端评测内核（答案要素到没送到材料里）。
//
// 锁口径：材料用块全文、归一化与 eval.js 同函数、期望要素必须非空、
// LLM 裁判 opt-in（只作参考列，不改确定性判分）。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    buildE2eMaterial, validateE2eSuite, gradeE2eCase, scoreE2eSuite, judgeE2eCase,
} from '../lib/eval-e2e.js';

test('buildE2eMaterial：briefing + 召回块全文拼接，空项不占位', () => {
    const m = buildE2eMaterial({
        briefing: '世界状态: 用户·存储=SQLite',
        recalled: [{ text: '草稿存储用 SQLite，零运维。' }, { text: '' }],
    });
    assert.match(m, /世界状态/);
    assert.match(m, /草稿存储用 SQLite/);
    assert.equal(m.split('SQLite').length - 1, 2); // 两个来源都进材料
});

test('validateE2eSuite：空期望 / 未知键 / 太短引文 都拒收（先验题再判分）', () => {
    const ok = validateE2eSuite({ cases: [{ id: 'e1', question: '存储用什么', expect: { keywords: ['SQLite'] } }] });
    assert.equal(ok.ok, true);

    const empty = validateE2eSuite({ cases: [{ id: 'e1', question: 'x', expect: {} }] });
    assert.equal(empty.ok, false);
    assert.match(empty.errors.join('\n'), /必须至少给/);

    const unknown = validateE2eSuite({ cases: [{ id: 'e1', question: 'x', expect: { keywords: ['a'], bogus: 1 } }] });
    assert.match(unknown.errors.join('\n'), /未知键/);

    const dup = validateE2eSuite({ cases: [{ id: 'e', question: 'x', expect: { keywords: ['a'] } }, { id: 'e', question: 'x', expect: { keywords: ['b'] } }] });
    assert.match(dup.errors.join('\n'), /题号重复/);
});

test('gradeE2eCase：全中才 pass，缺要素显形，归一化去标点同口径', () => {
    const material = buildE2eMaterial({ briefing: '', recalled: [{ text: '草稿存储用 SQLite，零运维、单文件好备份。' }] });
    const pass = gradeE2eCase({ question: '存储', material, expect: { keywords: ['SQLite'], quotes: ['草稿存储用 SQLite'] } });
    assert.equal(pass.pass, true);
    assert.equal(pass.keywordHits, 1);
    assert.equal(pass.quoteHits, 1);

    const miss = gradeE2eCase({ question: 'x', material, expect: { keywords: ['PostgreSQL'] } });
    assert.equal(miss.pass, false);
    assert.match(miss.missing[0], /keyword/);
});

test('scoreE2eSuite：逐要素口径的命中率比逐题通过率更细腻', () => {
    const m = buildE2eMaterial({ recalled: [{ text: '草稿存储用 SQLite。' }] });
    const graded = [
        { item: { id: 'e1', category: 'entity' }, grade: gradeE2eCase({ question: 'a', material: m, expect: { keywords: ['SQLite'] } }) },
        { item: { id: 'e2', category: 'event' }, grade: gradeE2eCase({ question: 'b', material: m, expect: { keywords: ['Kafka'] } }) },
    ];
    const s = scoreE2eSuite(graded);
    assert.equal(s.cases, 2);
    assert.equal(s.passed, 1);
    assert.equal(s.keywordHitRate, 0.5); // 1/2 要素命中
});

test('judgeE2eCase：LLM 裁判 opt-in——只作参考列，chat 缺席直接拒', async () => {
    // 没开 LLM：同步抛错（不是题失败）——async 函数的拒绝用 rejects 口径
    await assert.rejects(
        () => judgeE2eCase(null, { question: 'x', material: 'm', reference: 'r' }),
        /LLM 裁判是 opt-in/,
    );
    // 开了：裁判回复解析成功 → 参考列；坏回复 → ok:false 不影响判分
    const fakeChat = async () => ({ ok: true, content: '{"pass":true,"verdict":"材料足够"}', reason: null });
    const j = await judgeE2eCase(fakeChat, { question: 'x', material: 'm', reference: 'r' });
    assert.equal(j.ok, true);
    assert.equal(j.pass, true);
    assert.equal(j.verdict, '材料足够');
    const bad = async () => ({ ok: true, content: '不是JSON', reason: null });
    const jb = await judgeE2eCase(bad, { question: 'x', material: 'm', reference: 'r' });
    assert.equal(jb.ok, false);
});
