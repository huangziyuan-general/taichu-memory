// test/dsh-v24.test.mjs — v0.24.0 在 dsh 壳的接线冒烟：
//   · action=reconcile（P0 读侧回核）：纯读不写——事实+别名+来源原文齐了后出三态判定；
//   · action=usage（P1 topN 使用口径）：feedback 空 = 空表（不伪造），留痕后出使用率；
//   · action=obsolete（P1 显式过时）：写 feedback 账本留痕 + 键不在现行事实拒收（不猜）；
//   · noiseGate 缺省关：机器流形状消息照走 autoPropose（零变化）。
// 纪律：reconcile/usage 零写账；obsolete 只写 feedback（观察值与记忆本体分离），撤除仍走 forget。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../lib/dsh-entry.js';

function boot(root, extra = {}) {
    const tools = [];
    apply({
        tools: { register: (t) => tools.push(t) },
        systemPrompt: { section: () => {} },
        logger: { info: () => {}, warn: () => {} },
    }, { root, budgetChars: 6000, limit: 8, minHitRatio: 0.25, allowAsserted: true, ...extra });
    return { tools };
}
const toolOf = (tools, n) => tools.find((t) => t.name === n);

async function seed(root) {
    const { tools } = boot(root);
    const index = toolOf(tools, 'taichu_index');
    const remember = toolOf(tools, 'taichu_remember');
    await index.execute({ docs: JSON.stringify([
        { source: 'doc', anchor: 1, seq: 0, text: '部署文档：集群跑在 EKS，回滚建在影子库。' },
    ]) });
    // 第 3 轮落账 用户·env（证据引文取自上面的 doc）
    await remember.execute({
        action: 'facts', turn: 3,
        facts: JSON.stringify([{ entity: '用户', key: 'env', value: 'EKS', source: 'doc', quote: '集群跑在 EKS' }]),
    });
    // 第 5 轮改值顶掉旧行（superseded 判定的对象）
    await remember.execute({
        action: 'facts', turn: 5,
        facts: JSON.stringify([{ entity: '用户', key: 'env', value: '双活', source: 'doc', quote: '回滚建在影子库' }]),
    });
    return { tools };
}

test('P0 reconcile：三态判定 + 纯读（不写任何账本）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-v24-r-'));
    const { tools } = await seed(root);
    const before = readFileSync(join(root, 'facts.json'), 'utf8');
    const remember = toolOf(tools, 'taichu_remember');
    const r = await remember.execute({ action: 'reconcile', turn: 6 });
    assert.equal(r.counts.supported >= 1, true, '现行值引文回核通过');
    assert.equal(r.counts.superseded, 1, '第3轮旧值被顶 = 历史留痕（不是错）');
    assert.equal(r.counts.unverifiable, 0, '语料齐时零 unverifiable');
    assert.equal(readFileSync(join(root, 'facts.json'), 'utf8'), before, '纯读：账本一行未动');
    rmSync(root, { recursive: true, force: true });
});

test('P1 usage：feedback 空 = 空表；留痕后按 topN 口径出使用率', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-v24-u-'));
    const { tools } = await seed(root);
    const remember = toolOf(tools, 'taichu_remember');
    const empty = await remember.execute({ action: 'usage', turn: 6 });
    assert.deepEqual(empty.rows, [], '无反馈 = 空表（不伪造使用率）');
    // 留痕：doc 进榜两次、一次 used 一次 ignored
    await remember.execute({ action: 'feedback', turn: 7, feedback: JSON.stringify([{ source: 'doc', verdict: 'used' }]) });
    await remember.execute({ action: 'feedback', turn: 8, feedback: JSON.stringify([{ source: 'doc', verdict: 'ignored' }]) });
    const r = await remember.execute({ action: 'usage', turn: 9 });
    assert.equal(r.rows.length, 1);
    assert.equal(r.rows[0].attempts, 2, '进榜两轮 = 两次尝试');
    assert.equal(r.rows[0].used, 1);
    assert.equal(r.rows[0].rate, 50, '使用率 = used/attempts = 1/2');
    rmSync(root, { recursive: true, force: true });
});

test('P1 obsolete：写 feedback 留痕 + 键不在现行事实拒收（不猜）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-v24-o-'));
    const { tools } = await seed(root);
    const remember = toolOf(tools, 'taichu_remember');
    // 现行事实里有 用户·env（第5轮双活）→ 可声明过时；幽灵键 → 拒收
    const r = await remember.execute({
        action: 'obsolete', turn: 9,
        obsolete: JSON.stringify([{ entity: '用户', key: 'env' }, { entity: '幽灵', key: '不存在' }]),
    });
    assert.equal(r.recorded, 1, '真键落账');
    assert.equal(r.rejected.length, 1, '幽灵键如实拒收');
    // feedback 账本里躺着 obsolete verdict + target（观察值与记忆本体分离）
    const fb = JSON.parse(readFileSync(join(root, 'feedback.json'), 'utf8'));
    const rows = fb.rows ?? fb;
    const row = rows.find((x) => x.hits?.some((h) => h.verdict === 'obsolete'));
    assert.ok(row, 'obsolete 行落 feedback 账本');
    assert.deepEqual(row.hits.find((h) => h.verdict === 'obsolete').target, { entity: '用户', key: 'env' });
    // facts 账本一行未动（声明不删行）
    const facts = JSON.parse(readFileSync(join(root, 'facts.json'), 'utf8'));
    assert.ok((facts.rows ?? facts).some((f) => f.entity === '用户' && f.key === 'env' && f.turn === 3), '旧值留痕还在（as-of 可重放）');
    rmSync(root, { recursive: true, force: true });
});
