// test/retention.test.mjs — 冷热分层（冷 ≠ 删；默认全热零行为变化；includeCold 垫底）。
//
// 锁三条纪律：
//   ① 默认关闭：retentionTurns=0 时所有块 hot，行为与 0.16.0 完全一致；
//   ② 冷 ≠ 删：markCold 只加布尔，hotOnly 过滤后冷块仍可用 includeCold 找回（排热后）；
//   ③ 纯读侧：不改入参数据、不碰账本。

import test from 'node:test';
import assert from 'node:assert/strict';
import { isCold, markCold, hotOnly, coldCount, includeCold } from '../lib/retention.js';

test('红线①：retentionTurns=0（默认）全热，旧行为不变', () => {
    const hits = [{ anchor: 1 }, { anchor: 99 }];
    const marked = markCold(hits, 100);
    assert.deepEqual(marked, [{ anchor: 1, cold: false }, { anchor: 99, cold: false }]);
    assert.equal(coldCount(marked), 0);
});

test('markCold：距最新 > retentionTurns 判冷；边界 = 不冷', () => {
    const hits = [{ anchor: 1 }, { anchor: 90 }, { anchor: 95 }, { anchor: 100 }];
    const marked = markCold(hits, 100, { retentionTurns: 5 });
    assert.deepEqual(marked.map((h) => h.cold), [true, true, false, false]); // 1:99→冷 90:10→冷 95:5 不>5→热 100:0→热
    assert.equal(isCold(1, 100, { retentionTurns: 5 }), true);
    assert.equal(isCold(95, 100, { retentionTurns: 5 }), false);
    assert.equal(isCold('x', 100, { retentionTurns: 5 }), false); // 非整 anchor 不判冷（不误伤）
});

test('红线②：冷 ≠ 删——hotOnly 过滤但 includeCold 全量找回，冷垫底', () => {
    const hits = [{ id: 'a', anchor: 1 }, { id: 'b', anchor: 98 }, { id: 'c', anchor: 100 }];
    const marked = markCold(hits, 100, { retentionTurns: 5 });
    const hot = hotOnly(marked);
    assert.deepEqual(hot.map((h) => h.id), ['b', 'c']);
    const full = includeCold(marked);
    assert.deepEqual(full.map((h) => h.id), ['b', 'c', 'a']); // 冷块垫底不丢
});

test('纯读侧：不改入参（新对象打标记）', () => {
    const hits = [{ anchor: 1 }];
    const marked = markCold(hits, 100, { retentionTurns: 5 });
    assert.equal('cold' in hits[0], false);
    assert.equal(marked[0].cold, true);
    assert.throws(() => markCold('不是数组', 100), /hits 必须是数组/);
});

test('非整 latestAnchor（未知语料端点）= 全热', () => {
    const marked = markCold([{ anchor: 1 }], undefined, { retentionTurns: 5 });
    assert.deepEqual(marked, [{ anchor: 1, cold: false }]);
});
