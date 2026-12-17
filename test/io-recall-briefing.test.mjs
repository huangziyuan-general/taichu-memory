// test/io-recall-briefing.test.mjs — io / 召回 / 简报三层端到端（合成语料，零模型）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ledgerPaths, readLedger, writeLedger, readMeta, writeMeta } from '../lib/store.js';
import { openIndex, upsertChunks, searchChunks, renderHits, pruneSource, bigrams, ftsQuery, hitRatio } from '../lib/recall.js';
import { assembleBriefing } from '../lib/briefing.js';
import { applyFactUpdates } from '../lib/facts.js';
import { applyCognitionUpdates } from '../lib/cognition.js';
import { makePledge } from '../lib/pledges.js';

const NOW = '2026-12-11T21:00:00.000Z';

// ── store：原子写 / fail-closed / 行守卫 ─────────────────────────────────────

test('store 读写往返 + 原子写不留 tmp + 目录自动创建', () => {
    const dir = mkdtempSync(join(tmpdir(), 'taichu-store-'));
    try {
        const p = ledgerPaths(`${dir}/project-a/ledgers`);
        writeLedger(p.facts, [{ entity: 'A', key: 'k', value: 'v', turn: 1 }]);
        assert.deepEqual(readLedger(p.facts), { rows: [{ entity: 'A', key: 'k', value: 'v', turn: 1 }], invalidCount: 0, rawRows: [{ entity: 'A', key: 'k', value: 'v', turn: 1 }] });
        // 原子写：没有 .tmp 残留
        assert.deepEqual(readdirSync(`${dir}/project-a/ledgers`).filter((f) => f.endsWith('.tmp')), []);
        // meta 往返
        writeMeta(p.meta, { lastTurn: 9 });
        assert.deepEqual(readMeta(p.meta), { lastTurn: 9 });
        // 顶层不是数组 → fail-closed
        writeFileSync(p.facts, '{"not":"array"}', 'utf8');
        assert.throws(() => readLedger(p.facts), /顶层必须是数组/);
        // 坏 JSON → fail-closed（拒绝当空账继续写）
        writeFileSync(p.facts, '{broken', 'utf8');
        assert.throws(() => readLedger(p.facts), /账本损坏/);
        // 不存在的账本 = 空账（首次使用合法）
        assert.deepEqual(readLedger(p.cognition), { rows: [], invalidCount: 0, rawRows: [] });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('store 行守卫：畸形行剔除且计数可见', () => {
    const dir = mkdtempSync(join(tmpdir(), 'taichu-guard-'));
    try {
        const p = ledgerPaths(dir);
        writeLedger(p.facts, [
            { entity: 'A', key: 'k', value: 'v', turn: 1 },
            { entity: '', key: 'k', value: 'v', turn: 1 },      // 畸形：entity 空
            { entity: 'B', key: 'k', value: 'v', turn: 'x' },   // 畸形：turn 非整数
        ]);
        const { rows, invalidCount } = readLedger(p.facts, { isValidRow: (r) => r !== null && typeof r === 'object' && typeof r.entity === 'string' && r.entity !== '' && Number.isInteger(r.turn) });
        assert.equal(rows.length, 1);
        assert.equal(invalidCount, 2);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// ── recall：FTS5 bigram bm25 / 时点闸门 / 标签增强 ──────────────────────────

test('recall 纯函数：bigram 保留字符过滤 + 命中比', () => {
    assert.deepEqual(bigrams('斗笠人'), ['斗笠', '笠人']);
    assert.deepEqual(bigrams('a"b(c)'), ['ab', 'bc']); // 保留字符剥离后按剩余码点切
    assert.equal(ftsQuery('"""'), '');           // 全保留字符 → 空表达式
    assert.equal(hitRatio('戴斗笠的人来了', '斗笠人'), 0.5); // 「笠人」在文本里不连续（隔了「的」），半命中
    assert.equal(hitRatio('戴着斗笠人来了', '斗笠人'), 1);
    assert.equal(hitRatio('完全无关的内容', '斗笠人'), 0);
});

test('recall 检索：中文命中、出处前缀、upTo 时点闸门、标签增强', async () => {
    const { ok, db, reason } = await openIndex(':memory:');
    assert.equal(ok, true, reason);
    try {
        const chunks = [
            { source: 'session-42', anchor: 3, seq: 0, text: '用户说生产环境是 TKE 集群，Redis 用的是腾讯云主从版。' },
            { source: 'session-42', anchor: 10, seq: 0, text: '用户改口：订单库从 MongoDB 迁到 MySQL 了。' },
            { source: 'doc-api', anchor: 2, seq: 0, text: '接口签名用 SM3 摘要算法，时间戳五分钟有效。', label: '签名鉴权' },
        ];
        const r1 = upsertChunks(db, chunks);
        assert.equal(r1.added, 3);
        // 幂等：同内容再写 = 全部 skipped
        const r2 = upsertChunks(db, chunks);
        assert.deepEqual(r2, { added: 0, updated: 0, skipped: 3 });

        // 中文检索命中 + 出处前缀
        const hits = searchChunks(db, 'Redis 用的什么');
        assert.equal(hits.length, 1);
        assert.equal(hits[0].source, 'session-42');
        assert.equal(hits[0].anchor, 3);
        assert.match(renderHits(hits)[0], /^session-42#3:0（命中 /);
        assert.match(renderHits(hits)[0], /腾讯云主从版/);

        // upTo 时点闸门：截至第 5 轮，改口那条查不到
        const past = searchChunks(db, 'MongoDB 订单库', { upTo: 5 });
        assert.equal(past.length, 0);
        const now = searchChunks(db, 'MongoDB 订单库');
        assert.equal(now.length, 1);
        assert.equal(now[0].anchor, 10);

        // 标签增强：查询词只出现在 label 里也能命中（词法盲区的药方）
        const viaLabel = searchChunks(db, '接口鉴权怎么做');
        assert.equal(viaLabel.length, 1);
        assert.equal(viaLabel[0].source, 'doc-api');
        assert.equal(viaLabel[0].label, '签名鉴权');

        // 形状校验 fail-closed
        assert.throws(() => upsertChunks(db, [{ source: '', anchor: 1, seq: 0, text: 'x' }]), /source 不能为空/);
        assert.throws(() => upsertChunks(db, [{ source: 's', anchor: 'x', seq: 0, text: 'x' }]), /anchor/);

        // pruneSource 清派生索引
        assert.equal(searchChunks(db, 'SM3 签名').length, 1);
        assert.equal(pruneSource(db, 'doc-api'), 1);
        assert.equal(searchChunks(db, 'SM3 签名').length, 0);
    } finally {
        db.close();
    }
});

// ── briefing：预算裁剪 / 负向条款整行 / 超期置顶 ─────────────────────────────

test('briefing 全链路：三本账 + 召回拼包，超期置顶，预算裁剪不截断负向条款', () => {
    // 账本数据（走真实内核产生，不手拼）
    let facts = applyFactUpdates([], [{ entity: '用户', key: '部署环境', value: 'TKE', evidence: { kind: 'asserted', source: 'manual' } }], { turn: 2, now: NOW }).facts;
    let cog = applyCognitionUpdates([], [{ subject: 'agent', verb: 'doesNotKnow', info: '用户的数据库密码已轮换为一批非常长的新口令并且只在保险柜里存放' }], { turn: 4, now: NOW }).rows;
    let pledges = makePledge([], { subject: 'agent', action: '给出 Redis 迁移方案', createdTurn: 5, dueTurn: 10 });

    // 超预算：只有 900 字，facts 与 cognition 都要进来，pledges 段被裁
    const b = assembleBriefing({ facts, cognitionRows: cog, pledges, hits: [], currentTurn: 12, budgetChars: 900 });
    assert.notEqual(b.text, '');
    assert.ok(b.usedChars <= b.budgetChars);
    // 超期置顶
    assert.match(b.text, /⚠ 超期承诺 1 条/);
    assert.ok(b.text.indexOf('⚠ 超期承诺') < b.text.indexOf('世界状态'));
    // 事实摘要显形
    assert.match(b.text, /用户·部署环境: TKE/);
    // 负向条款整行存在（不被字符截断反转语义）
    assert.match(b.text, /agent 不知道：用户的数据库密码已轮换为一批非常长的新口令并且只在保险柜里存放/);
    // 被裁的段落有交待
    const pledgesSection = b.sections.find((s) => s.name === 'pledges');
    assert.ok(pledgesSection === undefined || pledgesSection.included < pledgesSection.lines.length || b.usedChars <= b.budgetChars);

    // 宽预算：超期承诺只在置顶段出现一次——未结算段不重复同一条（重复记账是噪音）
    const big = assembleBriefing({ facts, cognitionRows: cog, pledges, hits: [], currentTurn: 12, budgetChars: 6000 });
    assert.match(big.text, /⚠ 超期承诺 1 条/);
    assert.equal((big.text.match(/给出 Redis 迁移方案/g) ?? []).length, 1);
    assert.equal(assembleBriefing({}).text, '');
});

test('briefing 预算旁路：被裁段不带正文行（lines 置空 + droppedLines），宿主 JSON 注入面不超预算', () => {
    // facts 值填满预算窗口（400 字）：facts 段整段进包、pledges 段整段被裁——预算旁路最小复现
    const value = 'TKE'.padEnd(347, '灰');
    const facts = applyFactUpdates([], [{ entity: '部署', key: '环境', value, evidence: { kind: 'asserted', source: 'manual' } }], { turn: 11, now: NOW }).facts;
    const pledges = makePledge([], { subject: 'agent', action: '给出 Redis 迁移方案并附带回滚步骤', createdTurn: 5, dueTurn: 50 });
    const b = assembleBriefing({ facts, pledges, currentTurn: 12, budgetChars: 400 });

    const factsSection = b.sections.find((s) => s.name === 'facts');
    const pledgesSection = b.sections.find((s) => s.name === 'pledges');
    assert.ok(factsSection !== undefined && factsSection.included > 0
        && factsSection.included === factsSection.lines.length, 'facts 段应整段进包');
    assert.ok(pledgesSection !== undefined, 'pledges 段应存在且被裁');
    assert.equal(pledgesSection.included, 0, 'pledges 段应被整段裁掉');

    // ② 被裁段不携带正文行，原行数挪到 droppedLines（裁掉多少行仍可见）
    assert.deepEqual(pledgesSection.lines, []);
    assert.ok(pledgesSection.droppedLines > 0);

    // ① 宿主把整个工具返回 JSON 塞进上下文：被裁段正文不得出现在注入面
    const json = JSON.stringify(b);
    assert.ok(!json.includes('Redis 迁移方案'), '被裁段正文不得出现在返回 JSON');
    assert.ok(json.includes('世界状态'), 'included 段正文照常');

    // ③ included 段的行字符总和 ≤ budget
    const includedChars = b.sections.filter((s) => s.included > 0)
        .reduce((n, s) => n + s.lines.reduce((m, l) => m + l.length, 0), 0);
    assert.ok(includedChars <= b.budgetChars, `included 段 ${includedChars} 字 ≤ 预算 ${b.budgetChars}`);

    // text 人读版行为不变：facts 在、被裁段不在、usedChars 不超预算
    assert.match(b.text, /世界状态/);
    assert.ok(!b.text.includes('Redis 迁移方案'));
    assert.ok(b.usedChars <= b.budgetChars);
});

test('briefing 召回段：hits 传入后带出处渲染', () => {
    const b = assembleBriefing({
        hits: [{ source: 'session-1', anchor: 2, seq: 0, score: -1.2, hitRatio: 0.5, snippet: '生产环境是 TKE', label: null }],
        budgetChars: 6000,
    });
    assert.match(b.text, /检索命中:/);
    assert.match(b.text, /session-1#2:0（命中 0.5）：生产环境是 TKE/);
});
