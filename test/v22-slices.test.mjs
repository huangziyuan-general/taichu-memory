// test/v22-slices.test.mjs — v0.22.0 剩余三项内核 + dsh 接线冒烟：
//   H（indexedHit）：长观察注入「开头断言 + 取全文指针」，缺全文退回 snippet（零变化）；
//   I（selectiveArchive）：只归档本轮真出了建议的键的旧行，未消费键原样留缓冲（半程不排空，可报告对账）；
//   J（replayVerdict / healthHygiene）：同 prompt 两臂 = 报 measured-nothing 不装样；
//     「最后变更」≠「最后体检」，跳过留痕——静默没跑 ≠ 健康库。
// 纪律：纯函数、缺省零变化、只报告不裁决。

import test from 'node:test';
import assert from 'node:assert/strict';
import { headClaim, indexedHit } from '../lib/recall.js';
import { selectiveArchive } from '../lib/compact.js';
import { replayVerdict, healthHygiene } from '../lib/eval-e2e.js';

// ── H：断言 + 指针 ────────────────────────────────────────────────
test('headClaim：不截在句中（回退到句界）；短文本原样', () => {
    assert.equal(headClaim('短句。', 80), '短句。');
    const long = '部署环境定成 EKS。灰度后切全量。回滚点建在影子库。';
    const c = headClaim(long, 12);
    assert.ok(c.length <= 12 + 1);
    // 回退到最近句界，不把断言截在「集群」这种半句
    assert.ok(c.endsWith('。') || c.endsWith('…'), `断言应落在句界：「${c}」`);
});

test('indexedHit：有全文 = 断言 + 指针（省注入）；showFull = 连全文；缺全文 = 退 snippet', () => {
    const hit = { source: 's1', anchor: 3, seq: 0, snippet: 'EKS 灰度', hitRatio: 0.9, label: null };
    const full = '部署环境定成 EKS。灰度后切全量。回滚点建在影子库，观察 30 分钟。';
    const idx = indexedHit(hit, full, { maxChars: 10 });
    assert.match(idx.pointer, /全文：taichu_recall s1#3:0/, '带取全文指针');
    assert.ok(idx.text.includes(idx.pointer));
    assert.equal(idx.full, full);
    // showFull = 断言 + 全文
    const fullOut = indexedHit(hit, full, { showFull: true });
    assert.ok(fullOut.text.includes(full), 'showFull 带全文');
    assert.equal(fullOut.pointer, '', 'showFull 不需要指针');
    // 缺全文 = 退回 snippet（零变化）
    const noFull = indexedHit(hit, '');
    assert.equal(noFull.claim, hit.snippet);
    assert.equal(noFull.pointer, '');
});

// ── I：选择性归档（半程不排空缓冲）────────────────────────────────
test('selectiveArchive：只归档已消费键的被顶旧行，未消费键原样留缓冲', () => {
    const all = [
        { entity: 'A', key: 'k', value: 'old', rowId: 'F1', superseded: true },
        { entity: 'A', key: 'k', value: 'cur', rowId: 'F2', superseded: false }, // 当前值（不归档）
        { entity: 'B', key: 'k', value: 'old', rowId: 'F3', superseded: true }, // 未消费键
    ];
    const r = selectiveArchive({ all, consumed: [{ entity: 'A', key: 'k' }] });
    assert.deepEqual(r.moved.map((x) => x.rowId), ['F1'], '只归档已消费键 A 的被顶旧行');
    assert.deepEqual(r.remaining.map((x) => x.rowId).sort(), ['F2', 'F3'], '当前值 + 未消费键留在缓冲');
    assert.equal(r.report.unconsumed, 1, '未消费键 B 如实报告（半程不排空的对账证据）');
});

test('selectiveArchive：onlySuperseded=false 时连当前值一起归档；缺 all 抛错', () => {
    const all = [{ entity: 'A', key: 'k', value: 'cur', rowId: 'F2', superseded: false }];
    const r = selectiveArchive({ all, consumed: [{ entity: 'A', key: 'k' }], onlySuperseded: false });
    assert.deepEqual(r.moved.map((x) => x.rowId), ['F2']);
    assert.throws(() => selectiveArchive({ consumed: ['A'] }), /all/);
});

// ── J：诚实回放 + 体检卫生 ────────────────────────────────────────
test('replayVerdict：两臂 prompt 相同 = measured-nothing（不冒充无差异）', () => {
    const r = replayVerdict({ withMemory: { pass: false }, withoutMemory: { pass: false }, promptEqual: true });
    assert.equal(r.verdict, 'measured-nothing');
    assert.equal(r.honest, false);
    assert.match(r.note, /没测任何东西/);
});

test('replayVerdict：prompt 不同的三种裁决（helps/hurts/ties）', () => {
    assert.equal(replayVerdict({ withMemory: { pass: true }, withoutMemory: { pass: false } }).verdict, 'helps');
    assert.equal(replayVerdict({ withMemory: { pass: false }, withoutMemory: { pass: true } }).verdict, 'hurts');
    assert.equal(replayVerdict({ withMemory: { pass: true }, withoutMemory: { pass: true } }).verdict, 'ties');
    assert.equal(replayVerdict({ withMemory: { pass: false }, withoutMemory: { pass: false } }).verdict, 'ties');
});

test('healthHygiene：跳过留痕 / 体检落后于变更 / 跟上节奏 三态', () => {
    // 静默没跑 = 不装健康
    const skipped = healthHygiene({ skipReason: '积压超窗', consecutiveSkips: 3 });
    assert.equal(skipped.healthy, false);
    assert.match(skipped.note, /静默没跑/);
    // 体检早于变更 = 结论基于旧账
    const stale = healthHygiene({ lastChangeAt: 100, lastHealthAt: 50 });
    assert.equal(stale.healthy, false);
    assert.match(stale.note, /早于/);
    // 跟上 = 健康
    const ok = healthHygiene({ lastChangeAt: 50, lastHealthAt: 60 });
    assert.equal(ok.healthy, true);
});
