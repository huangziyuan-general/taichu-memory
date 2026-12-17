// test/dsh-v25.test.mjs — v0.25.0 在 dsh 壳的接线冒烟：
//   · check 动作出 duplicates 段（P0 近重复门控，纯读不拦）；
//   · heal 动作出行动清单（P1，reconcile × 使用率合流，只建议不裁决）；
//   · forget chain 按 supersedes 版本链逐行 revoke（P2，各留一条审计）；
//   · dupPreFilter 缺省关：异键同值照进池（零变化）。
// 纪律：纯读动作零写账；chain 撤除 = 人发起 + 逐行审计；预筛缺省关。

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
    await index.execute({ docs: JSON.stringify([{ source: 'doc', anchor: 1, seq: 0, text: '部署文档：集群跑在 EKS，回滚建在影子库，环境为双活。' }]) });
    // 第 3 轮 用户·env = EKS；第 5 轮改值双活（跨轮 → 新行带 supersedes 链）
    await remember.execute({ action: 'facts', turn: 3, facts: JSON.stringify([{ entity: '用户', key: 'env', value: 'EKS', source: 'doc', quote: '集群跑在 EKS' }]) });
    await remember.execute({ action: 'facts', turn: 5, facts: JSON.stringify([{ entity: '用户', key: 'env', value: '双活', source: 'doc', quote: '环境为双活' }]) });
    return { tools };
}

test('P0：check 出 duplicates 段（异键近重复显形，不拦写）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-v25-p0-'));
    const { tools } = await seed(root);
    const remember = toolOf(tools, 'taichu_remember');
    // 同实体异键装同一件事：用户·部署环境 = 双活（与现行 env=双活 同值异键）
    const r = await remember.execute({ action: 'check', turn: 6, proposals: JSON.stringify([{ entity: '用户', key: '部署环境', value: '双活' }]) });
    assert.equal(r.surfaces.length, 1);
    // 异键近重/同值应被显形（duplicates 或 nearDup 之一非空）
    assert.ok(r.surfaces[0].duplicates?.length > 0 || r.surfaces[0].nearDup?.length > 0, 'check 端出近重复');
    // 纯读不写：账本没变（facts.json 无新行）
    const facts = JSON.parse(readFileSync(join(root, 'facts.json'), 'utf8'));
    assert.ok(!(facts.rows ?? facts).some((f) => f.key === '部署环境'), 'check 不写账');
    rmSync(root, { recursive: true, force: true });
});

test('P2：跨轮改值落 supersedes 链；forget chain 整链逐行 revoke', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-v25-p2-'));
    const { tools } = await seed(root);
    const remember = toolOf(tools, 'taichu_remember');
    // 现行 双活 行应带 supersedes → 指认被顶的 EKS 行
    const facts = JSON.parse(readFileSync(join(root, 'facts.json'), 'utf8'));
    const rows = facts.rows ?? facts;
    const head = rows.find((f) => f.entity === '用户' && f.key === 'env' && f.value === '双活');
    assert.equal(typeof head.supersedes, 'string', '跨轮改值新行带 supersedes 指认');
    // chain 撤除：整版本线（双活 + 被顶 EKS）逐行 revoke
    const r = await remember.execute({
        action: 'forget', turn: 9, target: 'facts',
        chain: JSON.stringify({ entity: '用户', key: 'env' }),
        confirmedByUser: true, reason: '整套环境值过时，连版本史一起撤',
    });
    assert.equal(r.chain.rows >= 2, true, '整链 ≥2 行（双活 + EKS）');
    assert.equal(r.revocations >= 2, true, '逐行各留一条审计');
    const revs = JSON.parse(readFileSync(join(root, 'revocations.json'), 'utf8'));
    const revRows = (revs.rows ?? revs).filter((x) => String(x.reason).includes('版本链'));
    assert.equal(revRows.length, r.revocations, '链撤的审计行落账本');
    rmSync(root, { recursive: true, force: true });
});

test('P1：heal 出行动清单（reconcile 未决行 × 使用率，只建议不裁决）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-v25-p1-'));
    const { tools } = await seed(root);
    const remember = toolOf(tools, 'taichu_remember');
    const r = await remember.execute({ action: 'heal', turn: 6 });
    assert.ok(Array.isArray(r.queue), 'queue 是清单');
    assert.ok(typeof r.counts.reaffirm === 'number' && typeof r.counts.revise === 'number' && typeof r.counts.forget === 'number');
    // 种子第3轮 EKS 被第5轮双活顶掉 = superseded → heal 应列它（forget 建议，排最后）；
    // 现行值语料齐 = supported 不入队。
    assert.equal(r.queue.length, 1, '只列 superseded 旧值（supported 不入队）');
    assert.equal(r.queue[0].state, 'superseded');
    assert.equal(r.queue[0].action, 'forget', '被顶旧值 = 可撤建议');
    assert.equal(r.counts.forget, 1);
    assert.equal(r.counts.reaffirm, 0, '语料齐 = 无 unverifiable 待复核');
    rmSync(root, { recursive: true, force: true });
});

test('P1′ heal：quietRows 接线（unverifiable + 静默超窗 → re-revise，v0.25.0 P1 修复）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-v25-p1q-'));
    const { tools } = await seed(root);
    // 删掉索引里 doc 的语料 → 现行值引文核不上 → reconcile 判 unverifiable（语料不可得）
    const { openIndex, removeChunks } = await import('../lib/recall.js');
    const { ok, db } = await openIndex(join(root, 'index.db'));
    assert.ok(ok, '索引应可打开');
    removeChunks(db, { source: 'doc' });
    const remember = toolOf(tools, 'taichu_remember');
    const r = await remember.execute({ action: 'heal', turn: 10 });
    const unv = r.queue.find((q) => q.state === 'unverifiable');
    assert.ok(unv, '应有 unverifiable 行入队');
    // 静默超窗（现行值 turn=5 距今 > staleTurns=2）+ 使用率空 → re-revise（撤旧值重写），
    // 而非无 quietRows 时保守的 reaffirm
    assert.equal(unv.action, 're-revise', '静默超窗的 unverifiable 行应给 re-revise（quietRows 已接线）');
    rmSync(root, { recursive: true, force: true });
});
