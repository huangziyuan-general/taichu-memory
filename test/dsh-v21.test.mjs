// test/dsh-v21.test.mjs — v0.21.0 六项在 dsh 壳的接线冒烟（P0–P2 全量）：
//   ⑦ hard/pinned 透传 + overrideNote 审计；⑨ facts 返回 surfaces（写前冲突显形）；
//   ⑧ action=check（纯读不写）；② action=forget-plan（只出计划不落账）；
//   ④ sleeptimeReflect 反思通道（矛盾→别名候选进池，人 confirm 才落账）。
// 纪律：所有新动作缺省零变化（不触发就一行不写）；物理删除仍只有 forget 一条路。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply, Config } from '../lib/dsh-entry.js';

function mockCtx() {
    const tools = [];
    return {
        ctx: {
            tools: { register: (t) => tools.push(t) },
            systemPrompt: { section: () => {} },
            logger: { info: () => {}, warn: () => {} },
        },
        tools,
    };
}
const toolOf = (tools, n) => tools.find((t) => t.name === n);
const DOC = '财务规定：金额一律按整数分存储，不得用浮点元。';

async function boot() {
    const root = mkdtempSync(join(tmpdir(), 'taichu-v21-'));
    const { ctx, tools } = mockCtx();
    apply(ctx, { root, budgetChars: 6000, limit: 8, minHitRatio: 0.25, allowAsserted: false });
    return { root, tools };
}

test('⑦⑨ facts：hard 落账 + surfaces 端出冲突（含 who/when/why）+ overrideNote 审计', async () => {
    const { root, tools } = await boot();
    const index = toolOf(tools, 'taichu_index');
    const remember = toolOf(tools, 'taichu_remember');
    await index.execute({ docs: JSON.stringify([{ source: 'fin', anchor: 1, seq: 0, text: DOC }]) });

    // ⑦ 第 1 轮落 hard 铁律
    const r1 = await remember.execute({ action: 'facts', turn: 1, facts: JSON.stringify([{
        entity: '财务', key: '金额单位', value: '整数分', hard: true, source: 'fin', quote: '金额一律按整数分存储',
    }]) });
    assert.equal(r1.added.length, 1);
    assert.equal(r1.added[0].hard, true);
    assert.equal(r1.surfaces[0].conflicts.length, 0, '首写无冲突');

    // ⑨ 同键再写（值不同）→ surfaces 端出现行事实（origin/note/turn 带出）
    const r2 = await remember.execute({ action: 'facts', turn: 2, facts: JSON.stringify([{
        entity: '财务', key: '金额单位', value: '元', source: 'fin', quote: '金额一律按整数分存储',
    }]) });
    // hard 铁律跨轮覆盖无理由 → 进 conflicts 拒收（⑦），行不落地
    assert.equal(r2.added.length, 0);
    assert.match(r2.conflicts[0].reason, /硬约束|hard/);
    // surfaces 已端出冲突行（纯读，不拦写）
    assert.equal(r2.surfaces[0].conflicts.length, 1);
    assert.equal(r2.surfaces[0].conflicts[0].value, '整数分');
    assert.equal(r2.surfaces[0].conflicts[0].hard, true);

    // ⑦ 带 overrideNote → 放行 + 审计固化
    const r3 = await remember.execute({ action: 'facts', turn: 3, facts: JSON.stringify([{
        entity: '财务', key: '金额单位', value: '元', overrideNote: '2026 新规：改用元存储', source: 'fin', quote: '金额一律按整数分存储',
    }]) });
    assert.equal(r3.added.length, 1, '带理由放行');
    assert.deepEqual(r3.added[0].hardOverride, { of: 1, note: '2026 新规：改用元存储' });
    rmSync(root, { recursive: true, force: true });
});

test('⑧ check：纯读不写（账本行数不变）+ 冲突带 who/when/why', async () => {
    const { root, tools } = await boot();
    const index = toolOf(tools, 'taichu_index');
    const remember = toolOf(tools, 'taichu_remember');
    await index.execute({ docs: JSON.stringify([{ source: 'fin', anchor: 1, seq: 0, text: DOC }]) });
    await remember.execute({ action: 'facts', turn: 1, facts: JSON.stringify([{
        entity: '财务', key: '金额单位', value: '整数分', hard: true, note: '五月定的', source: 'fin', quote: '金额一律按整数分存储',
    }]) });

    const factsFile = join(root, 'facts.json');
    const before = readFileSync(factsFile, 'utf8');
    const chk = await remember.execute({ action: 'check', turn: 2, proposals: JSON.stringify([{
        entity: '财务', key: '金额单位', value: '元',
    }]) });
    assert.equal(readFileSync(factsFile, 'utf8'), before, 'check 纯读：账本一字未动');
    assert.equal(chk.conflicts, 1);
    const hit = chk.surfaces[0].conflicts[0];
    assert.equal(hit.value, '整数分');
    assert.equal(hit.hard, true);
    assert.equal(hit.note, '五月定的', 'why 带出（note）');
    assert.equal(chk.surfaces[0].related.length >= 0, true);
    rmSync(root, { recursive: true, force: true });
});

test('② forget-plan：只出计划不落账（facts.json 不变）+ 缺配额只体检', async () => {
    const { root, tools } = await boot();
    const index = toolOf(tools, 'taichu_index');
    const remember = toolOf(tools, 'taichu_remember');
    await index.execute({ docs: JSON.stringify([{ source: 's', anchor: 1, seq: 0, text: DOC }]) });
    for (const [e, k, v] of [['a', 'x', '1'], ['b', 'x', '2'], ['c', 'x', '3']]) {
        await remember.execute({ action: 'facts', turn: 1, facts: JSON.stringify([{ entity: e, key: k, value: v, source: 's', quote: DOC.slice(0, 10) }]) });
    }
    const factsFile = join(root, 'facts.json');
    const before = readFileSync(factsFile, 'utf8');

    const r1 = await remember.execute({ action: 'forget-plan', turn: 10 });
    assert.equal(r1.plan.length, 0, '缺配额 = 只体检不动手');
    assert.equal(r1.total, 3);

    const r2 = await remember.execute({ action: 'forget-plan', turn: 10, memoryLimit: 1 });
    assert.equal(r2.plan.length, 2, 'total=3 配到 1 → 计划撤 2 条');
    assert.ok(r2.plan.every((p) => Number.isFinite(p.activation)), '每条带激活值');
    assert.equal(readFileSync(factsFile, 'utf8'), before, '计划不落账：facts.json 一字未动');
    assert.match(r2.next, /forget/);
    rmSync(root, { recursive: true, force: true });
});

test('④ sleeptimeReflect：矛盾巡检 → 别名候选进池（不自动落账）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-v21r-'));
    const { ctx, tools } = mockCtx();
    apply(ctx, {
        root, budgetChars: 6000, limit: 8, minHitRatio: 0.25, allowAsserted: true,
        sleeptimeEnabled: true, sleeptimeEvery: 1, sleeptimeReflect: true,
    });
    const remember = toolOf(tools, 'taichu_remember');
    // 造一个 near-duplicate 矛盾：两个只差内部空格的实体名（trim 消不掉，别名闸会保留）
    for (const [e, k, v] of [['部署 环境', 'env', '1'], ['部署环境', 'env', '1'], ['团队', 'size', '8']]) {
        await remember.execute({ action: 'facts', turn: 1, facts: JSON.stringify([{ entity: e, key: k, value: v, asserted: true, source: 'fin' }]) });
    }
    // skill 结算触发 sleeptime（every=1 → 立即跑一轮）
    const res = await remember.execute({
        action: 'skill', turn: 2,
        skill: JSON.stringify({ name: '压测', goal: '验证延迟', steps: ['跑基线'], outcome: 'success' }),
    });
    assert.ok(res.sleeptime, 'sleeptime 轮已跑');
    assert.ok(res.sleeptime.reflected, '反思通道已接进 sleeptime');
    assert.ok(res.sleeptime.reflected.contradictions >= 1, '检出近重复实体矛盾');
    assert.ok(res.sleeptime.reflected.candidates >= 1, '近重复 → 归一别名候选');
    // 反思候选只进 candidates 池（pending），未自动落 aliases 账本：
    //   aliases.json 缺席/空 = 没被自动写；candidates.json 里有 pending 的反思候选。
    const aliasFile = join(root, 'aliases.json');
    const aliasRaw = existsSync(aliasFile) ? readFileSync(aliasFile, 'utf8').trim() : '';
    assert.ok(aliasRaw === '[]' || aliasRaw === '', '反思候选不自动落 aliases 账本');
    const candRaw = readFileSync(join(root, 'candidates.json'), 'utf8');
    assert.match(candRaw, /反思|部署 环境|部署环境/, '反思候选进了 candidates 池（待人 confirm）');
    rmSync(root, { recursive: true, force: true });
});

test('缺省零变化：不开 sleeptimeReflect 时 skill 结算无 reflected 字段', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-v21d-'));
    const { ctx, tools } = mockCtx();
    apply(ctx, { root, budgetChars: 6000, limit: 8, minHitRatio: 0.25, sleeptimeEnabled: true, sleeptimeEvery: 1 });
    const remember = toolOf(tools, 'taichu_remember');
    const res = await remember.execute({
        action: 'skill', turn: 1,
        skill: JSON.stringify({ name: '压测', goal: 'g', steps: ['s'], outcome: 'success' }),
    });
    assert.ok(res.sleeptime, 'sleeptime 照跑');
    assert.equal(res.sleeptime.reflected, undefined, '反思通道缺省关（零变化）');
    rmSync(root, { recursive: true, force: true });
});

test('②′ forget-plan：obsoleteFirst 接线（人声明过时的键排撤除队首，v0.24.0 P1 修复）', async () => {
    const { root, tools } = await boot();
    const index = toolOf(tools, 'taichu_index');
    const remember = toolOf(tools, 'taichu_remember');
    await index.execute({ docs: JSON.stringify([{ source: 's', anchor: 1, seq: 0, text: DOC }]) });
    for (const [e, k, v] of [['a', 'x', '1'], ['b', 'x', '2'], ['c', 'x', '3']]) {
        await remember.execute({ action: 'facts', turn: 1, facts: JSON.stringify([{ entity: e, key: k, value: v, source: 's', quote: DOC.slice(0, 10) }]) });
    }
    // 人声明 b·x 过时（写 feedback verdict=obsolete + target）
    const ob = await remember.execute({ action: 'obsolete', turn: 2, obsolete: JSON.stringify([{ entity: 'b', key: 'x' }]) });
    assert.ok(ob, 'obsolete 声明应成功');
    // 收敛到 1 条 → 撤 2 条，obsolete 的 b·x 必须排首
    const r = await remember.execute({ action: 'forget-plan', turn: 10, memoryLimit: 1 });
    assert.equal(r.plan.length, 2, 'total=3 配到 1 → 撤 2 条');
    assert.equal(r.plan[0].entity, 'b', 'obsoleteFirst：人声明过时的键应排撤除队首');
    rmSync(root, { recursive: true, force: true });
});

test('②″ action=skill：failure → skillLesson 沉淀教训候选（学习闭环 P1 修复）', async () => {
    const { root, tools } = await boot();
    const remember = toolOf(tools, 'taichu_remember');
    await remember.execute({ action: 'skill', turn: 1, skill: JSON.stringify({ name: '压测', goal: '验证延迟', steps: ['跑基线', '灌流量', '比对 p99'], outcome: 'failure', note: 'p99 超标' }) });
    const raw = JSON.parse(readFileSync(join(root, 'candidates.json'), 'utf8'));
    const rows = raw.rows ?? raw;
    const lesson = rows.find((r) => r.entity === '教训' && String(r.key ?? '').includes('压测'));
    assert.ok(lesson, 'skill failure 应沉淀教训候选（skillLesson 接线）');
    assert.equal(lesson.status, 'pending', '教训只进候选池，accept 才落账');
    // 全成功：不产教训
    await remember.execute({ action: 'skill', turn: 2, skill: JSON.stringify({ name: '发布', goal: '灰度', steps: ['灰度10%', '观察'], outcome: 'success' }) });
    const raw2 = JSON.parse(readFileSync(join(root, 'candidates.json'), 'utf8'));
    const rows2 = raw2.rows ?? raw2;
    assert.ok(!rows2.some((r) => String(r.key ?? '').includes('发布')), '全成功不产教训');
    rmSync(root, { recursive: true, force: true });
});

test('②‴ taichu_brief：query 命中教训注入（lessonForTask 消费端，学习闭环 P1 修复）', async () => {
    const { root, tools } = await boot();
    const index = toolOf(tools, 'taichu_index');
    const remember = toolOf(tools, 'taichu_remember');
    const brief = toolOf(tools, 'taichu_brief');
    await index.execute({ docs: JSON.stringify([{ source: 's', anchor: 1, seq: 0, text: DOC }]) });
    // 落一条教训事实（entity=教训）
    await remember.execute({ action: 'facts', turn: 1, facts: JSON.stringify([
        { entity: '教训', key: '违约·p1', value: '部署迁移未兑现，因影子库没跑', source: 's', quote: DOC.slice(0, 10) },
    ]) });
    // query 命中教训 → brief 返回 lessons
    const r = await brief.execute({ turn: 10, query: '部署迁移' });
    assert.ok(Array.isArray(r.lessons), 'brief 应带 lessons 数组');
    assert.equal(r.lessons.length, 1, 'query 命中 1 条教训');
    assert.equal(r.lessons[0].entity ?? '教训', '教训');
    assert.ok(String(r.lessons[0].value).includes('部署迁移'));
    // query 不命中 → 无 lessons 字段
    const r2 = await brief.execute({ turn: 10, query: '量子计算' });
    assert.ok(!Array.isArray(r2.lessons) || r2.lessons.length === 0, '无关 query 不注入教训');
    rmSync(root, { recursive: true, force: true });
});
