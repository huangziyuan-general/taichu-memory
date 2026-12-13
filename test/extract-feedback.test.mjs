// 别名候选抽取 + 反馈时间衰减（v0.8.0）：零模型、确定性、无网络。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractAliasCandidates } from '../lib/extract.js';
import { sourceScores } from '../lib/feedback.js';

test('extract: 中文（缩写）只出候选，带证据', () => {
    const chunks = [
        { source: '会话', anchor: 12, text: '用户（user）要求把部署（deploy）流程记下来。' },
        { source: '会话', anchor: 40, text: '用户（user）又提了一次。' },
    ];
    const got = extractAliasCandidates(chunks, { knownAliases: new Set() });
    const byAlias = new Map(got.map((c) => [c.alias, c]));
    assert.equal(byAlias.get('user').canonical, '用户');
    assert.equal(byAlias.get('deploy').canonical, '部署');
    assert.equal(byAlias.get('user').score, 2);
    assert.equal(byAlias.get('user').evidence.source, '会话');
    assert.equal(byAlias.get('user').evidence.anchor, 12);
    assert.match(byAlias.get('user').evidence.quote, /用户（user）/);
});

test('extract: 已登记别名不再出现；无括号不产生候选', () => {
    const chunks = [
        { source: '会话', anchor: 1, text: '用户（user）和 owner（owner）都提到。' },
        { source: '会话', anchor: 2, text: '这里只是普通文本，没有别名。' },
    ];
    const got = extractAliasCandidates(chunks, { knownAliases: new Set(['user']) });
    assert.ok(got.every((c) => c.alias !== 'user'));
    assert.ok(got.every((c) => c.alias !== 'owner')); // 自己指向自己不是别名
    assert.ok(got.every((c) => c.evidence.quote !== ''));
});

test('sourceScores: 时间衰减让旧误判变轻，不衰减时新旧等价', () => {
    const rows = [
        { turn: 5, hits: [{ source: '旧', verdict: 'wrong' }] },
        { turn: 290, hits: [{ source: '新', verdict: 'wrong' }] },
    ];
    const decayed = sourceScores(rows, { atTurn: 300, halfLifeTurns: 100 });
    assert.ok(decayed.get('旧').adjust > decayed.get('新').adjust,
        `旧误判承受的惩罚应更轻：旧=${decayed.get('旧').adjust} 新=${decayed.get('新').adjust}`);
    assert.ok(decayed.get('新').adjust <= -0.09);
    assert.ok(decayed.get('旧').adjust > -0.02);
    const flat = sourceScores(rows);
    assert.equal(flat.get('旧').adjust, flat.get('新').adjust);
});

test('sourceScores: used 正反馈、wrong 负反馈、封顶 ±0.24', () => {
    const rows = [{ turn: 1, hits: [{ source: 'A', verdict: 'used' }] }, { turn: 2, hits: [{ source: 'B', verdict: 'wrong' }] }];
    const st = sourceScores(rows, { atTurn: 1 });
    assert.ok(st.get('A').adjust > 0 && st.get('A').adjust <= 0.06);
    assert.ok(st.get('B').adjust < 0 && st.get('B').adjust >= -0.24);
    const many = Array.from({ length: 20 }, () => ({ turn: 1, hits: [{ source: 'C', verdict: 'wrong' }] }));
    assert.equal(sourceScores(many, { atTurn: 1 }).get('C').adjust, -0.24);
});
