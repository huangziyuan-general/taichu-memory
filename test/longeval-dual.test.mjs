// test/longeval-dual.test.mjs — 检索双指标（any-hit vs strict recall-all，v0.18.0）。
//
// 锁两条纪律：
//   ① 双指标分列：any = K 内至少 1 条必需源（「够用了」），all = K 内全部必需源
//      （「完整了」）——多必需源题上 all ≤ any，混报会把 1/N 的召回当满分；
//   ② 诚实边界进报告：打印显式标注「检索层测量，非端到端答对率」。

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseDataset, evaluate, renderReport } from '../lib/longeval.js';

test('指标双列：any-hit（recall@k）与 strict recall-all（allRecall@k）+ 命中比', async () => {
    const fixture = JSON.parse(readFileSync(new URL('./fixtures/longeval-mini.json', import.meta.url), 'utf8'));
    const instances = parseDataset(JSON.stringify(fixture));
    const res = await evaluate(instances, { ks: [3] });
    // 旧指标不变（回归锚）
    assert.equal(res.metrics['recall@3'], 1);
    // 新指标存在且合法：allRecall ≤ recall（全必需源在榜 ⇒ 至少 1 源在榜）
    assert.ok(res.metrics['allRecall@3'] !== undefined, 'allRecall@3 分列');
    assert.ok(res.metrics['allRecall@3'] <= res.metrics['recall@3']);
    assert.ok(res.metrics['hitRatio@3'] !== undefined && res.metrics['hitRatio@3'] >= 0 && res.metrics['hitRatio@3'] <= 1);
    // 单必需源题：any 与 all 同值（判分口径自洽）
    for (const q of res.perQuestion) {
        if (q.evidence.length === 1) assert.equal(q.allRecall[3], q.recall[3]);
        assert.ok(q.hitRatio[3] >= 0 && q.hitRatio[3] <= 1);
    }
});

test('多必需源题：strict 口径 = 命中比 100%（混报高估处双指标才看得见）', async () => {
    // 两必需源题：s1 强命中（查询词全在），s2 弱命中（同词只出现一次）。
    // 断言的是**判分口径自洽**（allRecall ⇔ hitRatio===1、anyRecall ⇔ hitRatio>0），
    // 不赌 BM25 一定把弱源捞进 K——召回质量是另一层（e2e/人工）的事。
    const instances = parseDataset(JSON.stringify([
        {
            question_id: 'multi1',
            question: '金丝雀发布的灰度比例是多少',
            haystack_sessions: [
                [{ role: 'user', content: '金丝雀发布灰度比例定 10% 了' }],
                [{ role: 'user', content: '灰度比例这个值' }],
            ],
            answer_session_ids: ['s1', 's2'],
        },
    ]));
    const res = await evaluate(instances, { ks: [2] });
    const q = res.perQuestion[0];
    assert.equal(q.allRecall[2], q.hitRatio[2] === 1, 'strict = 命中比 100%');
    assert.equal(q.recall[2], q.hitRatio[2] > 0, 'any-hit = 命中比 > 0');
    assert.ok(q.allRecall[2] <= q.recall[2], '全必需源在榜 ⇒ 至少 1 源在榜（恒等）');
});

test('报告渲染：双指标分节 + 诚实边界标注', async () => {
    const fixture = JSON.parse(readFileSync(new URL('./fixtures/longeval-mini.json', import.meta.url), 'utf8'));
    const res = await evaluate(parseDataset(JSON.stringify(fixture)), { ks: [3] });
    const report = renderReport(res);
    assert.match(report, /allRecall@3/);
    assert.match(report, /hitRatio@3/);
    assert.match(report, /检索层/, '诚实边界进报告（不冒充端到端答对率）');
});
