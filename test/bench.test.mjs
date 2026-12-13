// 长程回放基准（零 token，纯本地）：240 轮模拟会话，验证「记忆随轮次不丢、
// as-of 可重放、upto 不泄未来、撤销真的生效、承诺欠账只算一次、时钟单调」。
//
// 这是行为级而不是实现级的测试：全部走插件的真实工具（index / remember /
// recall / brief），读侧只用账本文件 + 撤销过滤重建「当时视图」——与插件读侧
// 同一条路径，避免基准自己造一套语义。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBenchmark } from '../lib/bench.js';

test('bench: 260 轮长程回放全绿（含派生账本与反馈）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-bench-'));
    const r = await runBenchmark({ turns: 260, root, cleanup: false });
    const failed = r.checks.filter((c) => !c.ok).map((c) => `${c.id}: ${c.detail}`);
    assert.equal(failed.length, 0, `失败项：\n${failed.join('\n')}`);
    assert.ok(r.checks.length >= 19, `检查项不足：${r.checks.length}`);
    for (const id of ['constraint-survives', 'asof-deploy@60', 'revoke-row-gone',
        'alias-merged-into-entity', 'skill-in-brief', 'derivation-in-brief',
        'feedback-learns', 'feedback-decay', 'vector-plumbing', 'clock-matches']) {
        assert.ok(r.checks.some((c) => c.id === id), `缺检查项 ${id}`);
    }
});

test('bench: 轮数不足时承诺检查自动跳过而不是误报', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-bench-'));
    const r = await runBenchmark({ turns: 120, root, cleanup: true });
    assert.equal(r.passed, r.checks.length, '120 轮应全绿');
    for (const id of ['pledge-overdue-in-brief', 'derivation-in-brief', 'feedback-learns', 'feedback-decay']) {
        assert.ok(!r.checks.some((c) => c.id === id), `未到门槛轮次不该查 ${id}`);
    }
    assert.ok(r.checks.some((c) => c.id === 'alias-merged-into-entity'), '120 轮应已覆盖别名并回');
});