// test/sync.test.mjs — 共享空间传输层（契约层之上的搬运：追加、幂等、不裁决）。
//
// 锁四条契约在传输层的落地：
//   ① 无主行进不了交换包（author 必填）；
//   ② 接收幂等（内容指纹去重，重放零副作用）；
//   ③ 冲突不裁决（追加写，时间线解冲突留给读侧）；
//   ④ 空间隔离（定向 to 不是我不收）；被改的包整包拒收（不半包合并）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    buildExchange, applyExchange, rowDigest,
    exportExchange, collectExchanges, retireExchange,
} from '../lib/sync.js';

const fact = (v, author) => ({ entity: '用户', key: '部署环境', value: v, author, space: 'ops', turn: 3 });

test('契约①：缺 author 的行进不了交换包（无主行=谣言）', () => {
    assert.throws(() => buildExchange({ from: 'a', ledger: 'facts', rows: [{ entity: 'u', key: 'k', value: 'v' }] }), /author/);
    assert.throws(() => buildExchange({ from: '', ledger: 'facts', rows: [fact('EKS', 'a')] }), /from 必填/);
});

test('契约②：接收幂等——重放同一交换包零副作用', () => {
    const ex = buildExchange({ from: 'agent-a', ledger: 'facts', rows: [fact('EKS', 'agent-a')] });
    const first = applyExchange([], ex);
    assert.equal(first.appended.length, 1);
    const replay = applyExchange(first.receipts, ex);
    assert.equal(replay.appended.length, 0);
    assert.equal(replay.skipped, 1); // 指纹命中收据 → 跳过
});

test('契约③：冲突不裁决——追加写，新旧值都进来（时间线解留给读侧）', () => {
    const exOld = buildExchange({ from: 'a', ledger: 'facts', rows: [fact('TKE', 'a')] });
    const exNew = buildExchange({ from: 'b', ledger: 'facts', rows: [fact('EKS', 'b')] });
    const r1 = applyExchange([], exOld);
    const r2 = applyExchange(r1.receipts, exNew);
    // 两条都追加（不同 agent / 不同值 = 不同指纹）——传输层不替谁决定「EKS 赢」
    assert.equal(r1.appended.length, 1);
    assert.equal(r2.appended.length, 1);
    assert.deepEqual(r2.appended.map((r) => r.value), ['EKS']);
});

test('契约④：空间隔离——定向 to 不是本端就不收', () => {
    const ex = buildExchange({ from: 'a', to: 'other', ledger: 'facts', rows: [fact('EKS', 'a')] });
    const r = applyExchange([], ex, { targetFrom: 'me' });
    assert.equal(r.rejected.length, 1);
    assert.match(r.rejected[0], /空间隔离/);
    assert.equal(r.appended.length, 0);
});

test('被篡改的包整包拒收（digest 对不上 = 传输损坏或中途被改）', () => {
    const ex = buildExchange({ from: 'a', ledger: 'facts', rows: [fact('EKS', 'a')] });
    const tampered = { ...ex, rows: [{ ...ex.rows[0], value: 'TAMPERED' }] }; // digests 没跟着变
    const r = applyExchange([], tampered);
    assert.equal(r.rejected.length, 1);
    assert.match(r.rejected[0], /指纹不符/);
    assert.equal(r.appended.length, 0);
});

test('rowDigest：内容+author 参与指纹（同名不同主不去重）', () => {
    const d1 = rowDigest(fact('EKS', 'a'));
    const d2 = rowDigest(fact('EKS', 'b'));
    assert.notEqual(d1, d2); // author 不同 → 指纹不同
    assert.equal(d1, rowDigest(fact('EKS', 'a'))); // 同内容同主 → 稳定
});

// ── 文件交换目录（dropbox 语义）─────────────────────────────────────────
test('export/collect/retire：交换目录往返，定向包按 me 过滤，损坏包保留报错', () => {
    const dir = mkdtempSync(join(tmpdir(), 'taichu-sync-'));
    try {
        const dirX = join(dir, '.exchange');
        const ex1 = buildExchange({ from: 'a', ledger: 'facts', rows: [fact('EKS', 'a')] });
        exportExchange(ex1, dirX);
        const ex2 = buildExchange({ from: 'b', to: 'me', ledger: 'cognition', rows: [{ subject: 'agent', verb: 'knows', info: 'x', author: 'b', space: 'ops' }] });
        exportExchange(ex2, dirX);
        const ex3 = buildExchange({ from: 'c', to: 'someone-else', ledger: 'facts', rows: [fact('TKE', 'c')] });
        exportExchange(ex3, dirX);

        // me='me'：收 ex1（不定向）+ ex2（to=me），跳过 ex3（to=别人）
        const got = collectExchanges(dirX, { me: 'me' });
        assert.equal(got.length, 2);
        assert.ok(got.every((g) => g.reason === null));
        const ids = got.map((g) => g.exchange.id).sort();
        assert.deepEqual(ids, [ex1.id, ex2.id].sort());

        // 损坏包：保留文件并报错（不静默吞）
        const bad = buildExchange({ from: 'z', ledger: 'facts', rows: [fact('x', 'z')] });
        const badFile = exportExchange(bad, dirX).file;
        writeFileSync(badFile, '{not json', 'utf8');
        const got2 = collectExchanges(dirX, { me: 'me' });
        assert.equal(got2.length, 3);
        const damaged = got2.find((g) => g.file === badFile);
        assert.equal(damaged.exchange, null);
        assert.match(damaged.reason, /损坏/);

        // retire：处理完移走（防重复扫描）
        const res = retireExchange(got[0].file, { doneDir: join(dir, 'done') });
        assert.equal(res.moved, true);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
