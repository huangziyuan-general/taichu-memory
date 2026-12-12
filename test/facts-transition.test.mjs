// test/facts-transition.test.mjs — 冲突感知摄取（状态迁移）单测。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    applyFactUpdates, applyFactTransition, factsDigest, renderTransition,
} from '../lib/facts.js';

const NOW = '2026-12-12T00:00:00Z';

// ── applyFactTransition 基本路径 ───────────────────────────────────────────

test('applyFactTransition：正常写入 transition 行，kind=transition', () => {
    const ev = { source: 's1#turn3', quote: '部署环境是 TKE' };
    const { facts, added, conflict } = applyFactTransition([], {
        entity: '用户', key: '部署环境',
        from: 'TKE', to: 'ACK',
        evidence: ev,
    }, { turn: 9, now: NOW });

    assert.equal(conflict, null);
    assert.equal(added.length, 1);
    assert.equal(added[0].kind, 'transition');
    assert.equal(added[0].from, 'TKE');
    assert.equal(added[0].value, 'ACK');
    assert.equal(added[0].turn, 9);
});

test('applyFactTransition：from 与最新值不匹配 → 写入但 conflict 记录差异', () => {
    const ev1 = { source: 's1#t1', quote: '部署环境是 TKE' };
    const ev2 = { source: 's1#t5', quote: '改成了 EKS' };
    const ev3 = { source: 's2#t2', quote: '再改成 ACK' };

    let facts = applyFactUpdates([], [{ entity: '用户', key: '部署环境', value: 'TKE', evidence: ev1 }], { turn: 1, now: NOW }).facts;
    facts = applyFactUpdates(facts, [{ entity: '用户', key: '部署环境', value: 'EKS', evidence: ev2 }], { turn: 5, now: NOW }).facts;
    // 最新值是 EKS，但声明 from=TKE → conflict
    const { added, conflict } = applyFactTransition(facts, {
        entity: '用户', key: '部署环境',
        from: 'TKE', to: 'ACK',
        evidence: ev3,
    }, { turn: 9, now: NOW });

    assert.ok(conflict !== null, 'from 与最新值不匹配时 conflict 应有记录');
    assert.equal(added.length, 1); // 仍写入
    assert.equal(conflict?.declaredFrom, 'TKE');
    assert.equal(conflict?.actualLatest, 'EKS');
    assert.match(conflict?.reason, /迁移基准可能已过期/);
});

test('applyFactTransition：from 与最新值匹配 → conflict=null', () => {
    const ev1 = { source: 's1#t1', quote: '部署环境是 TKE' };
    const ev2 = { source: 's2#t2', quote: '改成了 ACK' };
    let facts = applyFactUpdates([], [{ entity: '用户', key: '部署环境', value: 'TKE', evidence: ev1 }], { turn: 1, now: NOW }).facts;
    const { conflict } = applyFactTransition(facts, {
        entity: '用户', key: '部署环境',
        from: 'TKE', to: 'ACK',
        evidence: ev2,
    }, { turn: 9, now: NOW });
    assert.equal(conflict, null);
});

test('applyFactTransition：from === to → 不写入', () => {
    const ev = { source: 's1#t1', quote: '部署环境是 TKE' };
    let facts = applyFactUpdates([], [{ entity: '用户', key: '部署环境', value: 'TKE', evidence: ev }], { turn: 1, now: NOW }).facts;
    const { facts: next, added, conflict } = applyFactTransition(facts, {
        entity: '用户', key: '部署环境',
        from: 'TKE', to: 'TKE',
        evidence: ev,
    }, { turn: 9, now: NOW });
    assert.equal(added.length, 0);
    assert.equal(conflict, null);
    assert.equal(next, facts); // 未修改
});

// ── 参数校验 ────────────────────────────────────────────────────────────────

test('applyFactTransition：from 为空抛错', () => {
    assert.throws(
        () => applyFactTransition([], { entity: 'a', key: 'b', from: '', to: 'x', evidence: { source: 's', quote: '至少四字' } }, { turn: 1, now: NOW }),
        /from 不能为空/,
    );
});

test('applyFactTransition：to 为空抛错', () => {
    assert.throws(
        () => applyFactTransition([], { entity: 'a', key: 'b', from: 'x', to: '', evidence: { source: 's', quote: '至少四字' } }, { turn: 1, now: NOW }),
        /to 不能为空/,
    );
});

// ── factsDigest 渲染 transition ────────────────────────────────────────────

test('factsDigest：transition 行渲染「旧 → 新（第 N 轮变更）」', () => {
    const ev1 = { source: 's1#t1', quote: '部署环境是 TKE' };
    const ev2 = { source: 's2#t2', quote: '改成了 ACK' };
    let facts = applyFactUpdates([], [{ entity: '用户', key: '部署环境', value: 'TKE', evidence: ev1 }], { turn: 1, now: NOW }).facts;
    facts = applyFactTransition(facts, {
        entity: '用户', key: '部署环境',
        from: 'TKE', to: 'ACK',
        evidence: ev2,
    }, { turn: 9, now: NOW }).facts;

    const digest = factsDigest(facts, {});
    // 最后一行（transition）应渲染为「用户·部署环境: TKE → ACK（第9轮变更）」
    const last = digest[digest.length - 1];
    assert.match(last, /TKE → ACK/);
    assert.match(last, /第9轮变更/);
});

test('renderTransition：asserted 类迁移标注「·人工」', () => {
    const fact = {
        entity: '用户', key: '部署环境',
        from: 'TKE', value: 'ACK',
        turn: 9, note: '', ts: NOW,
        kind: 'transition',
        evidence: { kind: 'asserted', source: 'human#decree', quote: '' },
    };
    assert.equal(renderTransition(fact), '用户·部署环境: TKE → ACK（第9轮变更·人工）');
});

// ── factsAt 时点快照包含 transition ────────────────────────────────────────

test('factsAt：transition 行参与时点快照（同锚取最大 turn）', async () => {
    const { factsAt } = await import('../lib/facts.js');
    const ev1 = { source: 's1#t1', quote: '部署环境是 TKE' };
    const ev2 = { source: 's2#t2', quote: '改成了 ACK' };
    let facts = applyFactUpdates([], [{ entity: '用户', key: '部署环境', value: 'TKE', evidence: ev1 }], { turn: 1, now: NOW }).facts;
    facts = applyFactTransition(facts, {
        entity: '用户', key: '部署环境',
        from: 'TKE', to: 'ACK',
        evidence: ev2,
    }, { turn: 9, now: NOW }).facts;

    // 第 5 轮：transition 还没发生，最新值仍是 TKE
    const at5 = factsAt(facts, 5);
    const row5 = at5.find((r) => r.key === '部署环境');
    assert.equal(row5.value, 'TKE');

    // 第 12 轮：transition 已生效，最新值是 ACK
    const at12 = factsAt(facts, 12);
    const row12 = at12.find((r) => r.key === '部署环境');
    assert.equal(row12.value, 'ACK');
});
