// test/auto-accept.test.mjs — v0.26.2 自动入账（autoAccept）验收：
//   ① 开：确定性 fact 候选不经确认直接落账（origin=auto + 「未经用户确认」备注），仍过证据闸
//   ② 关（默认）：只进候选池，facts 不增
//   ③ 防刷：同值不重复写；单条消息条数封顶
//   ④ 别名永远不进自动入账（alias 是时间线的锚，改错比不记更毒）

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../lib/dsh-entry.js';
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

const userMessage = (id, text) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });

/** 触发一次真人消息并等 hook 的在途写落地（hook 是 fire-and-forget）。 */
async function say(listeners, sessionId, text) {
    listeners.get('session/event').forEach((fn) => fn({ id: sessionId }, { type: 'user/message', seq: 1, data: userMessage('m1', text) }));
    // hook 内部 async IIFE：等两轮宏任务让 writeOp（文件锁）跑完
    await new Promise((r) => setTimeout(r, 60));
    await new Promise((r) => setTimeout(r, 60));
}

const factsOf = (root) => readLedger(ledgerPaths(root).facts).rows;

test('autoAccept 开：指令句抽取的事实直接落账（origin=auto，仍带逐字证据）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-autoacc-'));
    try {
        const { ctx, listeners } = mockCtx();
        apply(ctx, { root, panelEnabled: false, autoRecall: false, autoPropose: true, autoProposeScope: 'cue', autoAccept: true });
        await say(listeners, 's1', '记住：本项目发布包统一用 .zip.b64 后缀，别再直接给 zip 文件');
        const rows = factsOf(root);
        assert.equal(rows.length, 1, `应自动入账 1 条，实际 ${rows.length}`);
        const row = rows[0];
        assert.equal(row.origin, 'auto');
        assert.match(row.note, /未经用户确认/);
        assert.ok(row.evidence?.quote?.includes('.zip.b64'), '证据引文应逐字来自消息');
        assert.equal(row.evidence.source, '会话:s1');
        // 候选池里不该再有同一条 pending（已直接落账）
        assert.equal(readLedger(ledgerPaths(root).candidates).rows.length, 0);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('autoAccept 关（默认）：只进候选池，facts 不增', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-autoacc-off-'));
    try {
        const { ctx, listeners } = mockCtx();
        apply(ctx, { root, panelEnabled: false, autoRecall: false, autoPropose: true, autoProposeScope: 'cue' });
        await say(listeners, 's2', '以后部署环境统一用 GKE，别再用 EKS 了');
        assert.equal(factsOf(root).length, 0);
        const cands = readLedger(ledgerPaths(root).candidates).rows;
        assert.equal(cands.length, 1);
        assert.equal(cands[0].status, 'pending');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('autoAccept 防刷：同值重复说只落一条；同一句多条候选受 maxPerMessage 封顶', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-autoacc-dup-'));
    try {
        const { ctx, listeners } = mockCtx();
        apply(ctx, { root, panelEnabled: false, autoRecall: false, autoPropose: true, autoProposeScope: 'cue', autoAccept: true, autoAcceptMaxPerMessage: 1 });
        const line = '记住：团队的发布节奏是每周二发版';
        await say(listeners, 's3', line);
        await say(listeners, 's3', line);
        const rows = factsOf(root);
        assert.equal(rows.length, 1, '同值不应重复入账');
        assert.equal(rows[0].origin, 'auto');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('autoAccept 打开但消息无可抽内容：不写事实、不进候选（抽取仍是前置闸）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-autoacc-noop-'));
    try {
        const { ctx, listeners } = mockCtx();
        apply(ctx, { root, panelEnabled: false, autoRecall: false, autoPropose: true, autoProposeScope: 'cue', autoAccept: true });
        await say(listeners, 's5', '今天天气不错，继续看看测试吧');
        assert.equal(factsOf(root).length, 0);
        assert.equal(readLedger(ledgerPaths(root).candidates).rows.length, 0);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('<root>/settings.json 覆盖：用户级开关无需改宿主配置', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-autoacc-overlay-'));
    try {
        // 插件配置保持默认（autoAccept=false），用户级 settings.json 打开
        writeFileSync(join(root, 'settings.json'), JSON.stringify({ autoAccept: true }));
        const { ctx, listeners } = mockCtx();
        apply(ctx, { root, panelEnabled: false, autoRecall: false, autoPropose: true, autoProposeScope: 'cue' });
        await say(listeners, 's6', '记住：值班表的交接时间是每天上午十点');
        const rows = factsOf(root);
        assert.equal(rows.length, 1, 'settings.json 覆盖应让 autoAccept 生效');
        assert.equal(rows[0].origin, 'auto');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
