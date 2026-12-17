// test/context-footprint.test.mjs — 注入成本双列（v0.19.0，借鉴 Memori LoCoMo 报告法：
// 精度与上下文成本同列报，只报命中率会掩盖「每次塞多少上下文才换到的」）。
//
// 锁两条纪律：
//   ① 估算口径写死（CJK=1 token、ASCII=0.3），是「估算」不是计费数字；
//   ② 全上下文比 = 材料 / fullContextChars（Memori 的 2.8% 同口径），没给全上下文 = null 不猜。

import test from 'node:test';
import assert from 'node:assert/strict';
import { contextFootprint } from '../lib/eval-e2e.js';

test('① 估算口径：CJK 按 1、ASCII 按 0.3（混合文本落两值之间，标注估算非计费）', () => {
    // 10 个汉字 = 10 token（CJK 1:1）
    const cjk = contextFootprint({ material: '太初记忆' });
    assert.equal(cjk.chars, 4);
    assert.equal(cjk.estTokens, 4);
    // 10 个 ASCII 字符 = 3 token（0.3 启发式）
    const ascii = contextFootprint({ material: 'abcdefghij' });
    assert.equal(ascii.chars, 10);
    assert.equal(ascii.estTokens, 3);
    // 混合：2 汉字 + 10 ASCII = 2 + 3 = 5
    const mixed = contextFootprint({ material: '迁移abcdefghij' });
    assert.equal(mixed.estTokens, 5);
    // 空材料 = 0
    assert.deepEqual(contextFootprint({}), { chars: 0, estTokens: 0, ratioOfFull: null });
});

test('② 全上下文比：Memori 同口径（材料/全上下文），没给 = null 不猜', () => {
    const fp = contextFootprint({ material: '短材料'.repeat(10), fullContextChars: 3000 });
    assert.equal(fp.chars, 30);
    assert.ok(Math.abs(fp.ratioOfFull - 30 / 3000) < 1e-9, '2.8% 式比例');
    // 缺省 = null（不假装算了）
    assert.equal(contextFootprint({ material: 'x' }).ratioOfFull, null);
    // 全上下文 0/负数 = null（除零不炸）
    assert.equal(contextFootprint({ material: 'x', fullContextChars: 0 }).ratioOfFull, null);
});
