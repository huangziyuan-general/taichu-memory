// test/m7-features.test.mjs — M7 三件事的验收：
//   ① hook 级自动召回（真人消息才触发、注入 contexts、失败降级）
//   ② 抽取候选池（propose 过证据闸进池、不参与召回、accept 才落账）
//   ③ LongMemEval 风格公开基准适配器（会话级 recall@k / MRR）

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../lib/dsh-entry.js';
import {
    AUTO_RECALL_CONTEXT_NAME,
    AUTO_RECALL_HEADER,
    renderAutoRecallSection,
    upsertAssembledContext,
    isUserAuthored,
    AutoRecallState,
} from '../lib/auto-recall.js';
import { addCandidates, pendingCandidates, decideCandidate, applyAcceptedCandidate, normalizeProposal } from '../lib/candidates.js';
import { parseDataset, evaluate, renderReport } from '../lib/longeval.js';
import { ledgerPaths, readLedger } from '../lib/store.js';

function mockCtx() {
    const tools = [];
    const sections = [];
    const listeners = new Map();
    return {
        ctx: {
            tools: { register: (t) => tools.push(t) },
            systemPrompt: { section: (s) => sections.push(s) },
            on: (name, fn) => {
                if (!listeners.has(name)) listeners.set(name, []);
                listeners.get(name).push(fn);
            },
            logger: { info: () => {}, warn: () => {} },
        },
        tools,
        sections,
        listeners,
    };
}

const toolOf = (tools, name) => tools.find((t) => t.name === name);
const userMessage = (id, text) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
const HIT = { source: '运维笔记', anchor: 1, seq: 0, hitRatio: 0.8, text: '生产环境的部署集群是 EKS。' };

test('① 自动召回：段落渲染有抬头/出处/预算截断，空命中返回空串', () => {
    assert.equal(renderAutoRecallSection([]), '');
    const ok = renderAutoRecallSection([HIT], { budgetChars: 800 });
    assert.ok(ok.startsWith(AUTO_RECALL_HEADER));
    assert.ok(ok.includes('运维笔记#1:0'));
    assert.ok(ok.includes('EKS'));
    // 预算极小：要么给出「超预算」提示，要么空串——绝不给半截标题
    const tiny = renderAutoRecallSection([HIT], { budgetChars: 40 });
    assert.ok(tiny === '' || tiny.includes('超出'));
    // 多条命中被截断时，明说只注入了前 N 条
    const many = renderAutoRecallSection([HIT, HIT, HIT, HIT], { budgetChars: 300 });
    if (many.includes('共 4 条命中')) assert.ok(many.includes('只注入前'));
});

test('① 自动召回：只认真人输入；同名 context 覆盖而不重复追加', () => {
    assert.equal(isUserAuthored(userMessage('m1', 'hi')), true);
    assert.equal(isUserAuthored({ role: 'user', source: { kind: 'tool' }, content: [] }), false);
    assert.equal(isUserAuthored({ role: 'assistant', source: { kind: 'user' }, content: [] }), false);

    const assembly = { contexts: [] };
    assert.equal(upsertAssembledContext(assembly, AUTO_RECALL_CONTEXT_NAME, 'a'), true);
    assert.equal(upsertAssembledContext(assembly, AUTO_RECALL_CONTEXT_NAME, 'b'), true);
    assert.equal(assembly.contexts.length, 1);
    assert.equal(assembly.contexts[0].text, 'b');
    assert.equal(upsertAssembledContext(assembly, 'x', '   '), false);
});

test('① 自动召回状态机：每条用户消息一次检索，异步段落可复用/可忘', async () => {
    let calls = 0;
    const state = new AutoRecallState({ recallFor: () => { calls += 1; return [HIT]; }, budgetChars: 400 });
    assert.equal(state.observe('s1', userMessage('m1', '部署集群是什么？')).promise instanceof Promise, true);
    const section = await state.sectionFor('s1');
    assert.ok(section.includes('EKS'));
    assert.equal(calls, 1);
    // 同一会话再次组装不重复检索
    assert.equal(await state.sectionFor('s1'), section);
    assert.equal(calls, 1);
    // 工具注入的消息不触发
    assert.equal(state.observe('s2', { id: 'm2', role: 'user', source: { kind: 'tool' }, content: [{ type: 'text', text: '工具回包' }] }), null);
    state.forget('s1');
    assert.equal(await state.sectionFor('s1'), '');
});

test('① 注入足迹：trace() 记录每轮检索（含零命中），纯内存零写账本', async () => {
    const state = new AutoRecallState({ recallFor: () => [HIT], budgetChars: 400 });
    assert.deepEqual(state.trace(), [], '初始应无足迹');
    state.observe('s1', userMessage('m1', '部署集群是什么？'));
    await state.sectionFor('s1');
    const tr = state.trace();
    assert.equal(tr.length, 1);
    assert.equal(tr[0].session, 's1');
    assert.equal(tr[0].n, 1);
    assert.deepEqual(tr[0].sources, ['运维笔记#1']);
    assert.ok(Number.isFinite(tr[0].at));
    // trace 是副本：外部改了不影响内部（面板只读语义）
    tr[0].sources.push('篡改');
    assert.deepEqual(state.trace()[0].sources, ['运维笔记#1'], 'trace 应返回拷贝');
    // 零命中也要记足迹（v0.26.1）：面板要能区分「没跑过」和「跑过但没命中」，
    // 否则用户看到「尚无足迹」会误以为 hook 没工作。
    const empty = new AutoRecallState({ recallFor: () => [], budgetChars: 400 });
    empty.observe('s2', userMessage('m2', '无关问题'));
    await empty.sectionFor('s2');
    const zero = empty.trace();
    assert.equal(zero.length, 1);
    assert.equal(zero[0].n, 0);
    assert.equal(zero[0].injected, false);
    assert.equal(zero[0].query, '无关问题');
    // 环形缓冲封顶
    const many = new AutoRecallState({ recallFor: () => [HIT], budgetChars: 400 });
    many.maxFootprints = 3;
    for (let i = 0; i < 5; i += 1) {
        many.observe(`s${i}`, userMessage(`m${i}`, '部署集群是什么？'));
        await many.sectionFor(`s${i}`);
    }
    assert.equal(many.trace().length, 3, '足迹应环形封顶');
});

test('① 插件集成：真人消息触发自动召回并注入 contexts；工具消息不注入；关掉则全不注册', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-m7-hook-'));
    try {
        const { ctx, tools, listeners } = mockCtx();
        apply(ctx, { root, panelEnabled: false, autoRecall: true, autoRecallHits: 2, autoRecallChars: 600, autoRecallMinRatio: 0.15 });
        assert.equal(listeners.has('system-prompt/assemble'), true);
        assert.equal(listeners.has('session/event'), true);

        const index = toolOf(tools, 'taichu_index');
        const ins = await index.execute({ docs: JSON.stringify([{ source: '运维笔记', anchor: 1, seq: 0, text: '生产环境的部署集群是 EKS，运维成本更低。' }]) });
        assert.equal(ins.added, 1);

        const emit = (sessionId, event) => listeners.get('session/event').forEach((fn) => fn({ id: sessionId }, event));
        const assemble = listeners.get('system-prompt/assemble')[0];
        const runAssemble = () => {
            const assembly = { sections: [], contexts: [], variables: {} };
            return assemble(assembly, { agent: { session: { id: 's1' } } }, async () => assembly);
        };

        // 工具注入的消息：不检索、不注入
        emit('s1', { type: 'user/message', data: { id: 'm-tool', role: 'user', source: { kind: 'tool' }, content: [{ type: 'text', text: '生产环境的部署集群是什么？' }] } });
        const quiet = await runAssemble();
        assert.equal(quiet.contexts.some((c) => c.name === AUTO_RECALL_CONTEXT_NAME), false);

        // 真人消息：注入相关记忆
        emit('s1', { type: 'user/message', data: userMessage('m1', '生产环境的部署集群是什么？') });
        const hit = await runAssemble();
        const entry = hit.contexts.find((c) => c.name === AUTO_RECALL_CONTEXT_NAME);
        assert.ok(entry, '应注入自动召回 context');
        assert.ok(entry.text.includes('EKS'));
        assert.equal(entry.interpolate, false);

        // 第二个会话也不串：没有用户消息就没有注入
        const other = await assemble({ contexts: [], sections: [], variables: {} }, { agent: { session: { id: 's2' } } }, async () => ({ contexts: [], sections: [], variables: {} }));
        assert.equal(other.contexts.length, 0);

        // 关掉开关：不注册任何 hook
        const off = mockCtx();
        apply(off.ctx, { root: join(root, 'off'), panelEnabled: false, autoRecall: false });
        assert.equal(off.listeners.has('system-prompt/assemble'), false);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('② 候选池：quote 逐字过闸才进池；重复候选去重；pending 不进召回', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-m7-cand-'));
    try {
        const { ctx, tools } = mockCtx();
        apply(ctx, { root, panelEnabled: false, autoRecall: false });
        const index = toolOf(tools, 'taichu_index');
        const remember = toolOf(tools, 'taichu_remember');
        await index.execute({ docs: JSON.stringify([{ source: '运维笔记', anchor: 1, seq: 0, text: '部署环境最终定为 EKS 集群，运维成本更低。' }]) });

        const proposals = JSON.stringify([
            { kind: 'fact', entity: '用户', key: '部署环境', value: 'EKS', source: '运维笔记', quote: '部署环境最终定为 EKS 集群' },
            { kind: 'fact', entity: '用户', key: '预算', value: '十万', source: '运维笔记', quote: '压根不存在的句子啊' },
        ]);
        const res = await remember.execute({ action: 'propose', turn: 3, candidates: proposals });
        assert.equal(res.added.length, 1);
        assert.equal(res.rejected.length, 1);
        assert.match(res.rejected[0].reason, /找不到|不在索引/);

        // 同一条候选再提一次：去重，不重复进池
        const dup = await remember.execute({ action: 'propose', turn: 3, candidates: proposals });
        assert.equal(dup.skipped, 1);

        const pending = await remember.execute({ action: 'candidates', turn: 3 });
        assert.equal(pending.pending, 1);
        const row = pending.rows[0];
        assert.equal(row.status, 'pending');
        assert.ok(row.rowId.startsWith('C3-'));

        // accept 后落账：仍过证据闸，事实带 evidence 与默认 importance
        const decided = decideCandidate(readLedger(ledgerPaths(root).candidates).rows, row.rowId, { status: 'accepted', turn: 4, now: new Date().toISOString(), by: 'user' });
        const out = await applyAcceptedCandidate(decided.row, {
            facts: readLedger(ledgerPaths(root).facts).rows,
            aliases: readLedger(ledgerPaths(root).aliases).rows,
            turn: 4,
            now: new Date().toISOString(),
            quoteCorpusOf: async () => '部署环境最终定为 EKS 集群，运维成本更低。',
        });
        assert.equal(out.applied.kind, 'fact');
        assert.equal(out.applied.row.importance ?? 50, 50);
        assert.equal(out.applied.row.evidence.source, '运维笔记');

        // 引文核实不了时，accept 必须失败
        await assert.rejects(
            applyAcceptedCandidate({ ...decided.row, evidence: { source: '运维笔记', quote: '这句不存在于原文里' } }, {
                facts: [], aliases: [], turn: 4, now: new Date().toISOString(), quoteCorpusOf: async () => '部署环境最终定为 EKS 集群，运维成本更低。',
            }),
            /找不到|证据/,
        );
        // 字段校验带下标，便于模型自纠
        assert.throws(() => normalizeProposal({ kind: 'fact', entity: 'x', key: 'y', value: 'z', source: 's', quote: '短引' }, 2), /candidates\[2\]/);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('③ LongMemEval 适配器：解析官方字段、会话级 recall@k 与 MRR', async () => {
    const fixture = JSON.parse(readFileSync(new URL('./fixtures/longeval-mini.json', import.meta.url), 'utf8'));
    const instances = parseDataset(JSON.stringify(fixture));
    assert.equal(instances.length, 4);
    const result = await evaluate(instances, { ks: [1, 3] });
    assert.equal(result.n, 4);
    assert.equal(result.metrics['recall@3'], 1);
    assert.ok(result.metrics['recall@1'] >= 0.75);
    assert.ok(result.metrics.mrr > 0.5);
    assert.match(renderReport(result), /recall@3/);
    // 缺字段要给出可定位的错误
    assert.throws(() => parseDataset(JSON.stringify([{ question: 'x', haystack_sessions: [] }])), /instances\[0\]/);
});
test('① 自动召回注入：库内原文读侧兜底脱敏（redactSecrets，v0.26.0 P1）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-m7-redact-'));
    try {
        const { ctx, tools, listeners } = mockCtx();
        apply(ctx, { root, panelEnabled: false, autoRecall: true, autoRecallHits: 2, autoRecallChars: 600, autoRecallMinRatio: 0.15 });
        const index = toolOf(tools, 'taichu_index');
        const KEY = 'sk-abcdefghijklmnopqrstuvwxyz123456';
        const ins = await index.execute({ docs: JSON.stringify([{ source: '运维笔记', anchor: 1, seq: 0, text: `生产环境的部署集群是 EKS，API key 是 ${KEY}。` }]) });
        assert.equal(ins.added, 1);

        const emit = (sessionId, event) => listeners.get('session/event').forEach((fn) => fn({ id: sessionId }, event));
        const assemble = listeners.get('system-prompt/assemble')[0];
        const runAssemble = () => {
            const assembly = { sections: [], contexts: [], variables: {} };
            return assemble(assembly, { agent: { session: { id: 's1' } } }, async () => assembly);
        };

        emit('s1', { type: 'user/message', data: userMessage('m1', '生产环境的部署集群是什么？') });
        const hit = await runAssemble();
        const entry = hit.contexts.find((c) => c.name === AUTO_RECALL_CONTEXT_NAME);
        assert.ok(entry, '应注入自动召回 context');
        assert.ok(entry.text.includes('EKS'), '正常内容照常注入');
        assert.ok(!entry.text.includes(KEY), '注入面不得携带原文密钥（读侧兜底脱敏）');
        assert.ok(entry.text.includes('[REDACTED:'), '命中应换占位符');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
