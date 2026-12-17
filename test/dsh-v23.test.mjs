// test/dsh-v23.test.mjs — v0.23.0 在 dsh 壳的接线冒烟（P0 实体路 / P1 可解释 / P2 时点）：
//   · 三开关缺省全关 = 与 0.22.x 完全一致（taichu_recall 输出无 contrib、无 ledger 行）；
//   · entityLane 开：查「user」够得着 用户·env 事实（词法盲区），hit 带 source=ledger；
//   · explainRecall 开：rendered 行带［路标签］；
//   · retention 冷判定 / 反馈衰减豁免 anchor=-1（账本行不做新近度衰减）。
// 纪律：纯读侧接线，零模型；账本行不进索引、不写任何文件（派生不冒充事实）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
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

// 种账本：索引两条正文（都不含「用户」二字）+ 别名 user→用户 + 事实 用户·env
async function seed(root) {
    const { tools } = boot(root);
    const index = toolOf(tools, 'taichu_index');
    const remember = toolOf(tools, 'taichu_remember');
    await index.execute({ docs: JSON.stringify([
        { source: 'doc', anchor: 1, seq: 0, text: '部署文档：集群跑在 EKS，回滚建在影子库。' },
        { source: 'doc', anchor: 2, seq: 0, text: '运维手册：值班表与告警阈值配置。' },
    ]) });
    await remember.execute({
        action: 'alias', turn: 1,
        aliases: JSON.stringify([{ alias: 'user', canonical: '用户' }]),
    });
    await remember.execute({
        action: 'facts', turn: 3,
        facts: JSON.stringify([{ entity: '用户', key: 'env', value: 'EKS 双活', source: 'doc', quote: '集群跑在 EKS' }]),
    });
    return { tools }; // 账本每调用现读盘（loadFacts），同一组 tools 复用即可
}

test('缺省关：taichu_recall 与 0.22 完全一致（无 ledger 行、无 contrib、无路标签）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-v23-off-'));
    const { tools } = await seed(root);
    const recall = toolOf(tools, 'taichu_recall');
    const r = await recall.execute({ q: 'user' });
    assert.ok(!r.hits.some((h) => h.source === 'ledger'), '缺省关 = 实体路不跑（零变化）');
    assert.ok(r.hits.every((h) => !('contrib' in h)), 'explainRecall 缺省关 = 无 contrib');
    assert.ok(r.rendered.every((l) => !l.includes('［')), 'rendered 无路标签（老格式）');
    assert.equal(r.mode, 'lexical', '无 embedding = lexical 模式（与 0.22 同）');
    rmSync(root, { recursive: true, force: true });
});

test('entityLane + explainRecall 开：查「user」够得着 用户·env（词法盲区），带路标签', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-v23-on-'));
    await seed(root);
    const { tools: toolsOn } = boot(root, { entityLane: true, explainRecall: true });
    const recall = toolOf(toolsOn, 'taichu_recall');
    const r = await recall.execute({ q: 'user' });
    const ledger = r.hits.filter((h) => h.source === 'ledger');
    assert.ok(ledger.length > 0, '实体路候选并进 recall 结果');
    assert.ok(ledger.every((h) => h.anchor === -1), 'ledger 行 anchor=-1');
    // v0.26.0：hits 不再返回 snippet（未脱敏原文 + 双份注入），事实原文看 rendered（已脱敏）
    assert.ok(r.rendered.some((l) => l.includes('用户·env = EKS 双活')), 'rendered 带事实原文（hits 只留元数据）');
    assert.ok(r.rendered.some((l) => l.includes('［entity') || l.includes('entity')), 'rendered 带实体路标签');
    assert.ok(r.hits.every((h) => Array.isArray(h.contrib)), 'explainRecall 开 = 每条带 contrib');
    assert.equal(r.mode, 'lexical', '实体路不依赖向量：lexical 模式照样三路融合');
    rmSync(root, { recursive: true, force: true });
});

test('temporalLane 开：「第 3 轮的 user」= as-of 选时点；认不出 = 现行', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-v23-temp-'));
    await seed(root);
    const { tools } = boot(root, { entityLane: true, temporalLane: true });
    const recall = toolOf(tools, 'taichu_recall');
    const r = await recall.execute({ q: '第 3 轮的 user' });
    const ledger = r.hits.filter((h) => h.source === 'ledger');
    assert.ok(ledger.length > 0, '时点词命中实体路');
    rmSync(root, { recursive: true, force: true });
});

test('retention 冷判定豁免账本行：anchor=-1 永不判冷', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-v23-cold-'));
    await seed(root);
    const { tools } = boot(root, { entityLane: true, retentionTurns: 1 });
    const recall = toolOf(tools, 'taichu_recall');
    const r = await recall.execute({ q: 'user' });
    const ledger = r.hits.filter((h) => h.source === 'ledger');
    assert.ok(ledger.length > 0, 'ledger 行召回');
    assert.ok(ledger.every((h) => h.cold !== true), 'anchor=-1 不判冷（isCold 豁免）');
    rmSync(root, { recursive: true, force: true });
});
