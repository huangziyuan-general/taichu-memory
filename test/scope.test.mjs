// test/scope.test.mjs — 五维正交检索（v0.20.0，借鉴 EverOS user/agent/app/project/session）：
// 写侧 scopeTag 打标进块 label，读侧 searchChunks(scope) 命中后按维度过滤。
// 锁三条纪律：
//   ① 缺省不传 scope = 全量（零行为变化）；
//   ② 整 token 匹配（project:alpha 不误配 project:alpha2）；
//   ③ 有维度约束的检索只认打过标的块——没打标的块在 scope 检索下不可见（宁少勿混）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { openIndex, upsertChunks, searchChunks, SCOPE_DIMS, scopeTag, matchScope } from '../lib/recall.js';

test('SCOPE_DIMS 固定五维且顺序确定', () => {
    assert.deepEqual(SCOPE_DIMS, ['user', 'agent', 'app', 'project', 'session']);
});

test('scopeTag：维度按固定序拼接，值内空白归一为下划线', () => {
    assert.equal(scopeTag(null), '');
    assert.equal(scopeTag(undefined), '');
    assert.equal(scopeTag({}), '');
    assert.equal(scopeTag({ project: 'alpha' }), 'project:alpha');
    assert.equal(scopeTag({ user: 'zues', project: 'alpha' }), 'user:zues project:alpha');
    assert.equal(scopeTag({ user: 'z', agent: 'a', app: 'b', project: 'p', session: 's' }), 'user:z agent:a app:b project:p session:s');
    assert.equal(scopeTag({ user: 'a b c' }), 'user:a_b_c');
});

test('matchScope：整 token 精确匹配，前缀不误配（alpha vs alpha2）', () => {
    assert.equal(matchScope('project:alpha', { project: 'alpha' }), true);
    assert.equal(matchScope('project:alpha', { project: 'alpha2' }), false, '前缀不算命中');
    assert.equal(matchScope('project:alpha user:z', { project: 'alpha', user: 'z' }), true);
    assert.equal(matchScope('project:alpha', { project: 'alpha', user: 'z' }), false, '缺维不算命中');
    assert.equal(matchScope('', { project: 'alpha' }), false, '无标签 = 无维度可配');
    assert.equal(matchScope('', null), true, 'scope 缺省不限制');
    assert.equal(matchScope('', {}), true, '全缺省 scope 不限制');
    // 大小写归一
    assert.equal(matchScope('PROJECT:ALPHA', { project: 'alpha' }), true);
});

test('searchChunks：scope 检索只看打过标的块（宁少勿混），缺省 = 全量', async () => {
    const { ok, db } = await openIndex(':memory:');
    if (!ok) return; // node:sqlite 缺席（老 Node）时跳过——纯库测试不硬依赖
    upsertChunks(db, [
        { source: 's1', anchor: 1, seq: 0, text: '部署环境定成 EKS', label: 'project:alpha' },
        { source: 's2', anchor: 1, seq: 0, text: '部署环境定成 EKS 灰度', label: 'project:beta' },
        { source: 's3', anchor: 1, seq: 0, text: '部署环境定成 EKS 回滚', label: '' }, // 无标签
    ]);
    // 缺省 = 全量：3 块都可召回（零行为变化）
    const all = searchChunks(db, '部署环境', { limit: 8 });
    assert.equal(all.length, 3, '不传 scope 全量召回');
    // scope 收窄：只认 project:alpha 的块
    const scoped = searchChunks(db, '部署环境', { limit: 8, scope: { project: 'alpha' } });
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].source, 's1');
    // 前缀不误配：查 alpha2 = 空（没有 alpha2 的块）
    const prefix = searchChunks(db, '部署环境', { limit: 8, scope: { project: 'alpha2' } });
    assert.equal(prefix.length, 0, 'alpha2 不应误配 alpha 块');
    // 无标签块在 scope 检索下不可见（宁少勿混）
    const none = searchChunks(db, '部署环境', { limit: 8, scope: { user: 'zues' } });
    assert.equal(none.length, 0, '没打 user 标的块在 user 维度检索下不可见');
});
