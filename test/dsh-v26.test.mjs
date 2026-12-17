// test/dsh-v26.test.mjs — v0.26.0 在 dsh 壳的接线冒烟：
//   · facts 动作 commitment 参数：显式才落字段（rejected 读侧摘出 / considered 简报标注）；
//   · commitmentAxis 开：autoPropose 自动抽的候选打 considered（缺省关 = 零标注）；
//   · piiRefine 开：redact 档下订单号放行、真卡号照打（缺省关 = 老误报面不变）。
// 纪律：纯函数内核；缺省全关 = 与 0.25.x 完全一致。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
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

test('facts 动作 commitment：显式落字段；rejected 读侧摘出（留痕不删）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-v26-c-'));
    const { tools } = boot(root);
    const index = toolOf(tools, 'taichu_index');
    const remember = toolOf(tools, 'taichu_remember');
    await index.execute({ docs: JSON.stringify([{ source: 'd', anchor: 1, seq: 0, text: '评审记录：方案定蓝绿，灰度暂不考虑。' }]) });
    const r1 = await remember.execute({ action: 'facts', turn: 2, facts: JSON.stringify([
        { entity: '用户', key: '方案', value: '蓝绿', source: 'd', quote: '方案定蓝绿', commitment: 'adopted' },
        { entity: '用户', key: '灰度', value: '暂不做', source: 'd', quote: '灰度暂不考虑', commitment: 'rejected' },
    ]) });
    assert.equal(r1.added.length, 2, '两条都落账（rejected 留痕）');
    // 账本文件里 rejected 行在（留痕不删），但 brief/factsDigest 读侧摘出
    const raw = JSON.parse(readFileSync(join(root, 'facts.json'), 'utf8'));
    const rows = raw.rows ?? raw;
    assert.ok(rows.some((f) => f.key === '灰度' && f.commitment === 'rejected'), 'rejected 行留痕在账本');
    // taichu_brief 世界状态段不含 rejected 值（读侧摘出）
    const brief = await toolOf(tools, 'taichu_brief').execute({});
    const sec = (brief.sections ?? []).find((x) => x.name === 'facts');
    const factText = sec ? sec.lines.join('\n') : '';
    assert.ok(factText !== '', '简报有世界状态段');
    assert.ok(!factText.includes('暂不做'), 'rejected 现行值不进简报');
    assert.ok(factText.includes('蓝绿'), 'adopted 照进简报');
    rmSync(root, { recursive: true, force: true });
});

test('commitmentAxis 缺省关 = autoPropose 零标注（老行为）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-v26-off-'));
    const { tools } = boot(root);
    const index = toolOf(tools, 'taichu_index');
    await index.execute({ docs: JSON.stringify([{ source: 's', anchor: 1, seq: 0, text: '记住：以后一律用 pnpm 管理依赖。' }]) });
    // 直接走候选池面（不经会话 hook）：显式不打 commitment = 候选行无该字段
    const remember = toolOf(tools, 'taichu_remember');
    const r = await remember.execute({
        action: 'propose', turn: 1,
        candidates: JSON.stringify([{ kind: 'fact', entity: '用户', key: '工具链', value: 'pnpm', source: 's', quote: '以后一律用 pnpm 管理依赖' }]),
    });
    assert.equal(r.added[0]?.commitment, undefined, '缺省关 = 候选行不写字段（零漂移）');
    rmSync(root, { recursive: true, force: true });
});

test('piiRefine 开：redact 档订单号放行 / 真卡号照打；缺省关老误报面不变', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-v26-pii-'));
    const { tools } = boot(root, { piiPolicy: 'redact', piiRefine: true });
    const index = toolOf(tools, 'taichu_index');
    // 订单号（Luhn 不过）放行；同一档下真卡号（Luhn 过）照打
    const r1 = await index.execute({ docs: JSON.stringify([
        { source: 'o', anchor: 1, seq: 0, text: '订单 1234567890123456 已发货' },
    ]) });
    assert.equal(r1.pii?.redacted ?? 0, 0, '订单号放行（精化降级，无脱敏块）');
    const r2 = await index.execute({ docs: JSON.stringify([
        { source: 'o', anchor: 2, seq: 0, text: '卡号 4242424242424242 记一下' },
    ]) });
    assert.equal(r2.pii?.redacted, 1, '真卡号照打（Luhn 过）');
    // 缺省关（不传 piiRefine）：同文本老误报面 = 订单号也打码
    const { tools: legacy } = boot(root, { piiPolicy: 'redact' });
    const r3 = await toolOf(legacy, 'taichu_index').execute({ docs: JSON.stringify([
        { source: 'o', anchor: 3, seq: 0, text: '订单 1234567890123456 已发货' },
    ]) });
    assert.equal(r3.pii?.redacted, 1, '缺省关 = 老误报面（订单号照打）');
    rmSync(root, { recursive: true, force: true });
});
