// test/superseded.test.mjs — 版本冷（被顶行退出默认召回，全史留账本，v0.18.0）。
//
// 锁三条纪律：
//   ① 纯读侧标记：markSuperseded 加 superseded 布尔，不改入参数据；
//   ② 无 rowId 的历史行不参与版本判定（误标比漏标危险）；
//   ③ 与时间冷并集：被顶行即使时间上很新也必冷（它已不是当前世界状态）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { markSuperseded, currentOnly, supersededCount } from '../lib/retention.js';

const ev = { kind: 'asserted', source: 'test' };

test('同键改值链：组内时间线非最新的行全部判被顶', () => {
    const facts = [
        { entity: '用户', key: '部署环境', value: 'TKE', turn: 3, rowId: 'F3-0', evidence: ev },
        { entity: '用户', key: '部署环境', value: 'EKS', turn: 9, rowId: 'F9-0', evidence: ev },
        { entity: '用户', key: '时区', value: 'UTC+8', turn: 1, rowId: 'F1-0', evidence: ev },
    ];
    const marked = markSuperseded(facts);
    const byRow = new Map(marked.map((f) => [f.rowId, f.superseded]));
    assert.equal(byRow.get('F3-0'), true, '旧值 TKE 被顶');
    assert.equal(byRow.get('F9-0'), false, '当前值 EKS 不被顶');
    assert.equal(byRow.get('F1-0'), false, '单值键不判被顶');
    assert.equal(supersededCount(marked), 1);
});

test('红线②：无 rowId 的历史行不判被顶（误标比漏标危险）', () => {
    const facts = [
        { entity: '用户', key: '语言', value: '中文', turn: 1 },
        { entity: '用户', key: '语言', value: '中文（简体）', turn: 5 },
    ];
    const marked = markSuperseded(facts);
    assert.deepEqual(marked.map((f) => f.superseded), [false, false]);
});

test('currentOnly：被顶行退出默认榜（全史仍在账本，只是不注默认面）', () => {
    const facts = [
        { entity: '用户', key: 'k', value: 'v1', turn: 1, rowId: 'F1-0', evidence: ev },
        { entity: '用户', key: 'k', value: 'v2', turn: 2, rowId: 'F2-0', evidence: ev },
    ];
    const marked = markSuperseded(facts);
    const cur = currentOnly(marked);
    assert.deepEqual(cur.map((f) => f.value), ['v2']);
});

test('as-of 时点：截至第 N 轮，该时点的组内最新行不被顶（重放口径）', () => {
    const facts = [
        { entity: '用户', key: 'k', value: 'v1', turn: 1, rowId: 'F1-0', evidence: ev },
        { entity: '用户', key: 'k', value: 'v2', turn: 5, rowId: 'F5-0', evidence: ev },
        { entity: '用户', key: 'k', value: 'v3', turn: 9, rowId: 'F9-0', evidence: ev },
    ];
    const at5 = markSuperseded(facts, 5);
    const byRow = new Map(at5.map((f) => [f.rowId, f.superseded]));
    assert.equal(byRow.get('F1-0'), true, '第 5 轮时 v1 已被 v2 顶');
    assert.equal(byRow.get('F5-0'), false, '第 5 轮时 v2 是最新');
    // 第 5 轮的世界：v3（第 9 轮）尚未落账，不参与该时点判定——输出里它 superseded=false
    assert.equal(byRow.get('F9-0'), false, '未来行不参与该时点判定（不判被顶也不判最新）');
});

test('红线①：纯读侧——入参不加字段，返回新对象', () => {
    const facts = [{ entity: 'a', key: 'b', value: '1', turn: 1, rowId: 'F1-0', evidence: ev }];
    markSuperseded(facts);
    assert.equal('superseded' in facts[0], false);
    assert.throws(() => markSuperseded('不是数组'), /facts 必须是数组/);
});
