// 长期基准（多会话 / 30 天）回归：跨会话召回、时点事实、承诺跨会话到期、
// 撤销/擦除在长跨度上仍然生效。真实模块直跑，不 mock。

import test from 'node:test';
import assert from 'node:assert/strict';
import { runHorizonBenchmark, renderHorizonReport } from '../lib/horizon.js';

test('长期基准：30 天 / 5 个会话全部通过', async () => {
    const r = await runHorizonBenchmark();
    assert.equal(r.ok, true, renderHorizonReport(r));
    assert.equal(r.days, 30);
    assert.deepEqual(r.sessions, [2, 9, 16, 23, 30]);
    assert.equal(r.checks.length, 12);
    assert.ok(r.checks.every((c) => c.pass));
    assert.deepEqual(r.issues, []);
    const names = r.checks.map((c) => c.name);
    for (const must of [
        'asof-deploy@5',
        'asof-deploy@30',
        'revoked-fact-invisible',
        'cross-session-recall',
        'no-false-injection',
        'revoked-chunk-invisible',
        'overdue-across-sessions',
        'settled-not-overdue',
        'derivation-cross-session',
        'cross-session-in-brief',
        'brief-bounded',
        'overdue-count@30',
    ]) {
        assert.ok(names.includes(must), `缺断言 ${must}`);
    }
});

test('长期基准：报告文本把失败断言翻成可执行修复', async () => {
    // 用一份不可能通过的预算断言走失败分支渲染（budgetChars 极小 → brief-bounded 仍过，
    // 故直接构造报告对象验证渲染，不依赖真实失败）
    const text = renderHorizonReport({
        ok: false,
        days: 30,
        sessions: [2, 9, 16, 23, 30],
        checks: [{ name: 'x', pass: false, message: '坏了' }],
        issues: [{ where: 'factsAt(liveFacts,5)', fix: '检查取值序', message: '坏了' }],
    });
    assert.match(text, /未通过/);
    assert.match(text, /✘ x—— 坏了/);
    assert.match(text, /定位：factsAt\(liveFacts,5\)/);
    assert.match(text, /修：检查取值序/);
});