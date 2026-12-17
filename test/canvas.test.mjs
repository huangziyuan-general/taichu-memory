// test/canvas.test.mjs — 符号化任务画布（确定性渲染、node_id=账本 rowId、预算砍最旧非告警节点）。
//
// 锁四条纪律：
//   ① 画布是派生物：同账本同参数渲染结果逐字节稳定（确定性，可重放）；
//   ② node_id 即账本 rowId（P/K 编号），节点带 trace 追溯指令，不新增存储；
//   ③ 预算封顶砍最旧非告警节点：broken / at_risk 不可砍（宁可超预算不可藏违约），
//      砍了几行 dropped 显形；
//   ④ 超期提醒单独一行（代码判定，不进图主体）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { renderTaskCanvas, canvasLines, canvasSavings } from '../lib/canvas.js';

const NOW = '2026-12-14T00:00:00Z';
const pledges = [
    { id: 'P1', action: '压测', subject: '系统', status: 'open', createdTurn: 1, dueTurn: 9, note: '' },
    { id: 'P2', action: '扩容', subject: '系统', status: 'fulfilled', parentId: 'P1', createdTurn: 2, dueTurn: 4, note: '完成' },
    { id: 'P3', action: '迁移', subject: '系统', status: 'broken', parentId: 'P1', createdTurn: 3, dueTurn: 5, note: '失败' },
    { id: 'P4', action: '备份', subject: '系统', status: 'open', parentId: 'P1', createdTurn: 6, dueTurn: 8, note: '' },
];
const skills = [
    { id: 'K1', name: '压测', goal: '灌流量', outcome: 'success', turn: 6, version: 1, source: 'test' },
    { id: 'K2', name: '压测', goal: '灌流量', outcome: 'fail', turn: 7, version: 2, source: 'test' },
];

test('确定性：同输入两次渲染逐字节一致（零模型可判定）', () => {
    const a = renderTaskCanvas({ rootId: 'P1', pledges, skills, currentTurn: 10 });
    const b = renderTaskCanvas({ rootId: 'P1', pledges, skills, currentTurn: 10 });
    assert.equal(a.mermaid, b.mermaid);
    assert.deepEqual(a.nodes, b.nodes);
});

test('node_id = 账本 rowId：节点即 P/K 行号，带 trace 与创建轮', () => {
    const r = renderTaskCanvas({ rootId: 'P1', pledges, skills, currentTurn: 10 });
    const ids = r.nodes.map((n) => n.id);
    assert.ok(ids.includes('P1') && ids.includes('P3') && ids.includes('K2'), ids.join(','));
    const broken = r.nodes.find((n) => n.id === 'P3');
    assert.equal(broken.status, 'broken');
    assert.match(broken.trace, /账本行 P3/);
    assert.match(r.mermaid, /P3\("迁移"\):::broken/);
    assert.equal(r.asOf, 10);
});

test('预算封顶：砍最旧非告警节点，broken / at_risk 不砍，dropped 显形', () => {
    // 极小预算：P4(第6轮, open) 与 P2(第2轮, fulfilled) 可砍；P3 broken 不可砍
    const r = renderTaskCanvas({ rootId: 'P1', pledges, skills: [], currentTurn: 10, budgetChars: 200 });
    const ids = r.nodes.map((n) => n.id);
    assert.ok(ids.includes('P1'), '根节点永不砍');
    assert.ok(ids.includes('P3'), 'broken 节点不可砍（宁可超预算不可藏违约）');
    assert.ok(!ids.includes('P2'), '最旧非告警节点被砍');
    assert.ok(r.dropped > 0, 'dropped 计数显形');
    assert.match(r.mermaid, /超预算砍掉/);
    // 被砍节点的边线与定义线一并删除，图其余部分保持合法
    assert.ok(!r.mermaid.includes('P2("') && !r.mermaid.includes('--> P2'), '砍行不残留');
});

test('超期提醒：代码判定单独一行，不混入图主体节点', () => {
    const r = renderTaskCanvas({ rootId: 'P1', pledges, skills: [], currentTurn: 12 }); // P3 第 5 轮到期 broken
    assert.match(r.mermaid, /超期 \d+ 个/);
    assert.ok(!r.nodes.some((n) => n.id === 'note'), '提醒不是节点');
});

test('canvasLines：纯文本行（宿主不支持 Mermaid 的注入面），预算内', () => {
    const r = renderTaskCanvas({ rootId: 'P1', pledges, skills, currentTurn: 10 });
    const lines = canvasLines(r, { limit: 2 });
    assert.equal(lines.length, 3); // 标题行 + 正文 2 行（limit 数的是正文节点）
    assert.match(lines[0], /^任务画布（/);
    assert.ok(lines.every((l) => typeof l === 'string' && l.length > 0));
});

test('canvasSavings：画布 vs 账本原文的 token 节省（双指标之一）', () => {
    const r = renderTaskCanvas({ rootId: 'P1', pledges, skills: [], currentTurn: 10 });
    const row = { id: 'P1', action: '压测', subject: '系统', status: 'open', createdTurn: 1, dueTurn: 9, note: '很长的结算注记'.repeat(20) };
    const s = canvasSavings({
        rendered: r,
        ledgerRowsOf: new Map(r.nodes.map((n) => [n.id, row])),
        chunkTextOf: () => '原文块'.repeat(30),
    });
    assert.ok(s.fullChars > s.canvasChars, `${s.fullChars} vs ${s.canvasChars}`);
    assert.ok(s.savedPct >= 0 && s.savedPct <= 100, String(s.savedPct));
    // 不给源数据 = 不算（不假装省了）
    const none = canvasSavings({ rendered: r });
    assert.equal(none.savedPct, null);
});

test('不存在的 rootId 直接拒（画布只认账本立过的承诺）', () => {
    assert.throws(() => renderTaskCanvas({ rootId: 'P99', pledges }), /任务图不存在/);
});
