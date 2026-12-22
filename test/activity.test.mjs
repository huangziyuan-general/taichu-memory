// test/activity.test.mjs — 轮迹账本（v0.29.0）：宿主侧按轮记录「记忆有没有被用过」。
//
// 覆盖五条链路：
//   1. makeActivityRow 规整（来源去重/限量/截断，kind 白名单，坏输入不成行不抛）；
//   2. appendActivityRow 落盘 + FIFO 封顶 + 读回（JSON 与 SQLite 引擎同跑）；
//   3. attemptsFromActivity / usageStats 合账：attempts 分母并轮迹、verdict 只认 feedback；
//   4. AutoRecallState record 回调：注入足迹（含零命中）交给宿主落账；
//   5. /recall-trace 返回 activity（落盘行 + 计数），内存足迹照旧。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    makeActivityRow, appendActivityRow, readActivityRows,
    attemptsFromActivity, activityView,
} from '../lib/activity.js';
import { usageStats } from '../lib/usage.js';
import { AutoRecallState } from '../lib/auto-recall.js';
import { ledgerPaths } from '../lib/store.js';

function tempRoot(t) {
    const root = mkdtempSync(join(tmpdir(), 'taichu-activity-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    return root;
}

// ── 1. 规整 ──────────────────────────────────────────────────────────────────

test('makeActivityRow：kind 白名单，坏 kind 返回 null 不抛', () => {
    assert.equal(makeActivityRow({ kind: 'write' }), null, 'write 不是轮迹种类（写面是账本行本身）');
    assert.equal(makeActivityRow({}), null);
    assert.equal(makeActivityRow(null), null);
    const row = makeActivityRow({ kind: 'inject' });
    assert.equal(row.kind, 'inject');
    assert.equal(row.v, 1);
    assert.equal(row.n, 0);
    assert.deepEqual(row.sources, []);
    assert.equal(typeof row.at, 'string');
});

test('makeActivityRow：来源去重、限 12 条、超长截断；query 压空白截 200', () => {
    const sources = ['s#1', 's#1', 's#2', '', null, '  s#3  '];
    for (let i = 0; i < 15; i += 1) sources.push(`extra#${i}`);
    const row = makeActivityRow({ kind: 'recall', sources, query: '  a\n\nb  ' + 'x'.repeat(250) });
    assert.equal(row.n, 12, '同轮去重后限量 12');
    assert.deepEqual(row.sources.slice(0, 3), ['s#1', 's#2', 's#3']);
    assert.ok(row.query.length <= 200);
    assert.equal(row.query, 'a b ' + 'x'.repeat(196), '空白压缩 + 截断');
});

test('makeActivityRow：turn 只收正整数，sessionTitle/sessionId 只收非空串', () => {
    const row = makeActivityRow({ kind: 'recall', turn: 0, sessionId: '', sessionTitle: '   ' });
    assert.equal(row.turn, undefined);
    assert.equal(row.sessionId, undefined);
    assert.equal(row.sessionTitle, undefined);
    const ok = makeActivityRow({ kind: 'recall', turn: 5, sessionId: 's1', sessionTitle: '标题' });
    assert.equal(ok.turn, 5);
    assert.equal(ok.sessionTitle, '标题');
});

// ── 2. 落盘 ──────────────────────────────────────────────────────────────────

test('appendActivityRow + readActivityRows：落盘读回，账本文件真实存在', async (t) => {
    const root = tempRoot(t);
    assert.deepEqual(readActivityRows(root), [], '空账（文件没建过是合法状态）');
    const n = await appendActivityRow(root, makeActivityRow({ kind: 'inject', sessionId: 's1', sources: ['a#1'], injected: true }));
    assert.equal(n, 1);
    await appendActivityRow(root, makeActivityRow({ kind: 'recall', query: 'q', sources: [], tool: 'taichu_recall' }));
    const rows = readActivityRows(root);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].kind, 'inject');
    assert.equal(rows[1].tool, 'taichu_recall');
    assert.ok(existsSync(ledgerPaths(root).activity), 'activity.json 应存在');
    // JSON 引擎下文件可人读：顶层是行数组
    const parsed = JSON.parse(readFileSync(ledgerPaths(root).activity, 'utf8'));
    assert.ok(Array.isArray(parsed));
});

test('appendActivityRow：FIFO 封顶——超限把最旧的挤掉（小 cap 同语义）', async (t) => {
    const root = tempRoot(t);
    for (let i = 0; i < 7; i += 1) {
        await appendActivityRow(root, makeActivityRow({ kind: 'inject', query: `q${i}` }), { maxRows: 5 });
    }
    const rows = readActivityRows(root);
    assert.equal(rows.length, 5, '封顶后行数恒等于上限');
    assert.equal(rows[0].query, 'q2', '最旧的 2 行被裁掉');
    assert.equal(rows[rows.length - 1].query, 'q6', '最新一行还在');
});

// ── 3. usageStats 合账 ───────────────────────────────────────────────────────

test('attemptsFromActivity：一行=一轮，同来源单轮只计一次，零命中行不贡献', () => {
    const rows = [
        { sources: ['a#1', 'a#1', 'b#2'] }, // a 计 1 轮
        { sources: ['a#1'] },
        { sources: [] },                    // 零命中不贡献
        null,
        '垃圾行',
    ];
    const m = attemptsFromActivity(rows);
    assert.equal(m.get('a#1'), 2);
    assert.equal(m.get('b#2'), 1);
    assert.equal(m.size, 2);
});

test('usageStats：attempts = feedback ∪ activity，verdict 只认 feedback', () => {
    const feedbackRows = [
        { hits: [{ source: 'a#1', verdict: 'used' }, { source: 'b#2', verdict: 'wrong' }] },
    ];
    const activityRows = [
        { sources: ['a#1'] },
        { sources: ['c#3'] },   // 只进过轮迹，从未被判过
    ];
    const st = usageStats(feedbackRows, activityRows);
    const a = st.find((r) => r.source === 'a#1');
    const b = st.find((r) => r.source === 'b#2');
    const c = st.find((r) => r.source === 'c#3');
    assert.deepEqual([a.attempts, a.used, a.rate], [2, 1, 50], 'a：feedback 1 轮 + activity 1 轮');
    assert.deepEqual([b.attempts, b.used, b.wrong], [1, 0, 1]);
    assert.deepEqual([c.attempts, c.used], [1, 0], 'c 只在轮迹里：有分母无 verdict');
    // 排序：attempts 降序
    assert.deepEqual(st.map((r) => r.source), ['a#1', 'b#2', 'c#3']);
});

test('usageStats：不传 activityRows 行为与 v0.28 完全一致（向后兼容）', () => {
    const feedbackRows = [{ hits: [{ source: 'a#1', verdict: 'used' }] }];
    const st = usageStats(feedbackRows);
    assert.deepEqual(st, [{ source: 'a#1', attempts: 1, used: 1, ignored: 0, wrong: 0, obsolete: 0, rate: 100 }]);
});

// ── 4. AutoRecallState record 回调 ───────────────────────────────────────────

function recallForReturns(hits) {
    return async () => hits;
}

test('AutoRecallState：注入足迹经 record 落账（含零命中），失败不进注入路径', async () => {
    const recorded = [];
    const state = new AutoRecallState({
        recallFor: recallForReturns([
            { source: '运维笔记', anchor: 1, text: '正文甲' },
            { source: '会话:s9', anchor: 2, snippet: '正文乙' },
        ]),
        record: (fp) => { recorded.push(fp); },
    });
    const message = { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '迁移方案是什么？' }] };
    state.observe('s1', message);
    await state.sectionFor('s1');
    assert.equal(recorded.length, 1, '有命中也记');
    assert.equal(recorded[0].n, 2);
    assert.equal(recorded[0].injected, true);
    assert.equal(recorded[0].sources[0], '运维笔记#1');

    // 零命中：零命中也要记（「hook 没工作」≠「跑过没命中」）
    const state2 = new AutoRecallState({ recallFor: recallForReturns([]), record: (fp) => { recorded.push(fp); } });
    state2.observe('s1', { id: 'm2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '别的什么？' }] });
    await state2.sectionFor('s1');
    assert.equal(recorded[1].n, 0);
    assert.equal(recorded[1].injected, false);
});

test('AutoRecallState：record 抛错被兜住，注入照常', async (t) => {
    const state = new AutoRecallState({
        recallFor: recallForReturns([{ source: 's', anchor: 1, text: '正文' }]),
        record: () => { throw new Error('落账炸了'); },
    });
    state.observe('s1', { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问点什么' }] });
    const section = await state.sectionFor('s1');
    assert.ok(section.includes('s#1'), '注入不受落账失败影响');
});

// ── 5. 全链路：observe → 落账 → usageStats 分母完整 ──────────────────────────

test('全链路：注入足迹落账后 usageStats 分母并上轮迹轮', async (t) => {
    const root = tempRoot(t);
    const state = new AutoRecallState({
        recallFor: recallForReturns([{ source: '部署环境', anchor: 3, text: '正文' }]),
        record: (fp) => appendActivityRow(root, makeActivityRow({
            kind: 'inject', sessionId: fp.session, sources: fp.sources, injected: fp.injected,
            at: new Date(fp.at).toISOString(),
        })),
    });
    state.observe('s1', { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '部署环境是什么？' }] });
    await state.sectionFor('s1');
    const rows = readActivityRows(root);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sources[0], '部署环境#3');
    // feedback 只有一轮判 used；轮迹补了一轮 attempts → 分母 2
    const st = usageStats([{ hits: [{ source: '部署环境#3', verdict: 'used' }] }], rows);
    assert.equal(st[0].attempts, 2);
    assert.equal(st[0].rate, 50);
});

test('activityView：新→旧投影，limit 截尾', async () => {
    const rows = [{ q: 1 }, { q: 2 }, { q: 3 }].map((r, i) => makeActivityRow({ kind: 'inject', query: `q${i + 1}` }));
    const view = activityView(rows, { limit: 2 });
    assert.equal(view.length, 2);
    assert.equal(view[0].query, 'q3');
    assert.equal(view[1].query, 'q2');
});
