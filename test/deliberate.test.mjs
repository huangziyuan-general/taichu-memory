// test/deliberate.test.mjs — taichu_deliberate 动作前置判定（mock ctx 全链路）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../lib/dsh-entry.js';

function mockCtx() {
    const tools = [];
    const sections = [];
    return {
        ctx: {
            tools: { register: (t) => tools.push(t) },
            systemPrompt: { section: (s) => sections.push(s) },
            logger: { info: () => {}, warn: () => {} },
        },
        tools,
        sections,
    };
}
const toolOf = (tools, n) => tools.find((t) => t.name === n);

test('装配：7 工具注册（含 taichu_deliberate）', () => {
    const { ctx, tools } = mockCtx();
    apply(ctx, { root: join(tmpdir(), `taichu-del-${Date.now()}`) });
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
        'taichu_brief', 'taichu_deliberate', 'taichu_entities', 'taichu_facts', 'taichu_index', 'taichu_recall', 'taichu_remember',
    ]);
});

test('deliberate：全链——超期承诺 + 认知盲区 + 依赖断裂 → warnings 非空', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-deliberate-'));
    try {
        const { ctx, tools } = mockCtx();
        apply(ctx, { root, budgetChars: 6000, limit: 8, minHitRatio: 0.25, allowAsserted: false });
        const index = toolOf(tools, 'taichu_index');
        const remember = toolOf(tools, 'taichu_remember');
        const deliberate = toolOf(tools, 'taichu_deliberate');

        // ① 索引来源块
        await index.execute({ docs: JSON.stringify([
            { source: 's1', anchor: 1, seq: 0, text: '用户说：生产环境跑在 TKE 集群上。' },
        ]) });

        // ② 落账：facts（带 dependsOn）
        await remember.execute({
            action: 'facts', turn: 1,
            facts: JSON.stringify([
                { entity: '用户', key: '部署环境', value: 'TKE', source: 's1', quote: '生产环境跑在 TKE 集群上' },
                { entity: '系统', key: '延迟', value: '50ms', source: 's1', quote: '生产环境跑在 TKE', dependsOn: [{ entity: '用户', key: '部署环境', expected: 'TKE' }] },
            ]),
        });

        // ③ 承诺：一条已超期（dueTurn=3，当前 turn=6）
        await remember.execute({
            action: 'pledge_setup', turn: 1,
            subject: 'agent', statement: '给出迁移方案', dueTurn: 3,
        });

        // ④ 认知：agent 不知道「用户的部署环境」（turn=1）
        await remember.execute({
            action: 'cognition', turn: 1,
            cognition: JSON.stringify([
                { subject: 'agent', verb: 'doesNotKnow', info: '用户的部署环境', source: '会话记录' },
            ]),
        });

        // ⑤ 第 3 轮 agent 转为 knows（认知转变）
        await remember.execute({
            action: 'cognition', turn: 3,
            cognition: JSON.stringify([
                { subject: 'agent', verb: 'knows', info: '用户的部署环境', source: '会话记录' },
            ]),
        });

        // ⑥ turn=6：超期承诺 + 认知已转 knows（不该有认知盲区告警）
        const r6 = await deliberate.execute({ subject: 'agent', action: '配置用户的部署环境', turn: 6 });
        assert.equal(r6.ok, false, `超期承诺应触发告警，实际：${JSON.stringify(r6.warnings)}`);
        assert.ok(r6.warnings.some((w) => w.type === 'overdue-pledge'), '应有超期承诺告警');
        // turn=6 时 cognition 已是 knows（第 3 轮顶掉），不应有认知盲区
        assert.ok(!r6.warnings.some((w) => w.type === 'cognition-gap'), '认知已转 knows，不应有认知盲区告警');

        // ⑦ turn=2：认知还是 doesNotKnow → 有认知盲区告警
        const r2 = await deliberate.execute({ subject: 'agent', action: '配置用户的部署环境', turn: 2 });
        assert.ok(r2.warnings.some((w) => w.type === 'cognition-gap'), `turn=2 时应有认知盲区告警，实际：${JSON.stringify(r2.warnings)}`);
        // turn=2 时承诺未超期（dueTurn=3），不应有超期告警
        assert.ok(!r2.warnings.some((w) => w.type === 'overdue-pledge'), 'turn=2 时承诺未超期');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('deliberate：无告警场景 → ok=true', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-deliberate-'));
    try {
        const { ctx, tools } = mockCtx();
        apply(ctx, { root, budgetChars: 6000, limit: 8, minHitRatio: 0.25, allowAsserted: false });
        const index = toolOf(tools, 'taichu_index');
        const remember = toolOf(tools, 'taichu_remember');
        const deliberate = toolOf(tools, 'taichu_deliberate');

        // 空账本 + 无 turn → 三条检查都不跑 → ok
        const r = await deliberate.execute({ subject: 'anyone', action: '任意动作' });
        assert.equal(r.ok, true);
        assert.equal(r.warnings.length, 0);

        // 有 turn 但账本全空 → 三条检查都空 → ok
        const r2 = await deliberate.execute({ subject: 'anyone', action: '任意动作', turn: 99 });
        assert.equal(r2.ok, true);
        assert.equal(r2.warnings.length, 0);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('deliberate：不写账本——执行前后文件字节级一致', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-deliberate-'));
    try {
        const { ctx, tools } = mockCtx();
        apply(ctx, { root, budgetChars: 6000, limit: 8, minHitRatio: 0.25, allowAsserted: false });
        const index = toolOf(tools, 'taichu_index');
        const remember = toolOf(tools, 'taichu_remember');
        const deliberate = toolOf(tools, 'taichu_deliberate');

        await index.execute({ docs: JSON.stringify([{ source: 's1', anchor: 1, seq: 0, text: '用户说：生产环境是 TKE。' }]) });
        await remember.execute({
            action: 'facts', turn: 1,
            facts: JSON.stringify([{ entity: '用户', key: '部署环境', value: 'TKE', source: 's1', quote: '生产环境是 TKE' }]),
        });
        await remember.execute({
            action: 'pledge_setup', turn: 1,
            subject: 'agent', statement: '迁移', dueTurn: 2,
        });

        const before = readFileSync(join(root, 'facts.json'), 'utf8');
        const pledgesBefore = readFileSync(join(root, 'pledges.json'), 'utf8');
        // cognition.json 可能尚未创建（空账本）：用 readLedger 的语义——不存在 = 空数组
        const cognitionBefore = (() => {
            try { return readFileSync(join(root, 'cognition.json'), 'utf8'); }
            catch { return '[]'; }
        })();

        await deliberate.execute({ subject: 'agent', action: '测试', turn: 5 });

        assert.equal(readFileSync(join(root, 'facts.json'), 'utf8'), before);
        assert.equal(readFileSync(join(root, 'pledges.json'), 'utf8'), pledgesBefore);
        const cognitionAfter = (() => {
            try { return readFileSync(join(root, 'cognition.json'), 'utf8'); }
            catch { return '[]'; }
        })();
        assert.equal(cognitionAfter, cognitionBefore);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('deliberate：动作相关的账本矛盾 → conflict 告警（只读，不裁决）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-deliberate-'));
    try {
        const { ctx, tools } = mockCtx();
        apply(ctx, { root, budgetChars: 6000, allowAsserted: false });
        const index = toolOf(tools, 'taichu_index');
        const remember = toolOf(tools, 'taichu_remember');
        const deliberate = toolOf(tools, 'taichu_deliberate');

        await index.execute({ docs: JSON.stringify([{ source: 's1', anchor: 1, seq: 0, text: '用户与客户的部署环境都是 TKE，时区都是 UTC+8。' }]) });
        await remember.execute({
            action: 'facts', turn: 1,
            facts: JSON.stringify([
                { entity: '用户', key: '部署环境', value: 'TKE', source: 's1', quote: '部署环境都是 TKE' },
                { entity: '用户', key: '时区', value: 'UTC+8', source: 's1', quote: '时区都是 UTC+8' },
                { entity: '客户', key: '部署环境', value: 'TKE', source: 's1', quote: '部署环境都是 TKE' },
                { entity: '客户', key: '时区', value: 'UTC+8', source: 's1', quote: '时区都是 UTC+8' },
            ]),
        });

        const r = await deliberate.execute({ subject: '用户', action: '调整用户部署', turn: 5 });
        assert.ok(r.warnings.some((w) => w.type === 'conflict'), `应有矛盾告警：${JSON.stringify(r.warnings)}`);
        // 无关主体不报（避免把整本账的矛盾糊到每次动作上）
        const unrelated = await deliberate.execute({ subject: '旁观者', action: '看日志', turn: 5 });
        assert.ok(!unrelated.warnings.some((w) => w.type === 'conflict'));
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('系统提示：含第 6 条纪律（deliberate）', () => {
    const { ctx, sections } = mockCtx();
    apply(ctx, { root: join(tmpdir(), `taichu-del-${Date.now()}`) });
    const text = sections[0]?.text ?? '';
    assert.match(text, /taichu_deliberate/);
    assert.match(text, /呈给用户/);
    // 自主写入纪律：agent 主动落账 + 收尾对账 + 无需用户事前批
    assert.match(text, /主动落账/);
    assert.match(text, /收尾对账/);
    assert.match(text, /事前不需要用户批/);
});
