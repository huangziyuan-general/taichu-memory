// test/clock.test.mjs — 写入时钟的边界（v0.11.0 加固）
// stampRows 曾静默跳过非对象条目，把 undefined 写进账本变成一行 null（真机 accept 脚本踩到）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { planStamp, stampRows } from '../lib/clock.js';

test('stampRows：非对象条目当场报错，不把 undefined 写进账本', () => {
    const stamp = { clock: 3, recordedTurn: 2 };
    assert.throws(() => stampRows([undefined], stamp, 'F'), /rows 必须全是对象/u);
    assert.throws(() => stampRows([{ a: 1 }, null], stamp, 'F'), /rows 必须全是对象/u);
    assert.throws(() => stampRows('not-array', stamp, 'F'), /rows 必须全是对象/u);
});

test('stampRows：正常行拿到 rowId/clock/recordedTurn，补记打 backfilled', () => {
    const stamp = { clock: 3, recordedTurn: 2, backfilled: true };
    const rows = stampRows([{ entity: 'e', key: 'k' }, { entity: 'e2', key: 'k2', backfilled: false }], stamp, 'F');
    assert.equal(rows[0].rowId, 'F3-0');
    assert.equal(rows[0].clock, 3);
    assert.equal(rows[0].recordedTurn, 2);
    assert.equal(rows[0].backfilled, true);
    assert.equal(rows[1].backfilled, false, '调用方显式声明的不覆盖');
});

test('planStamp：轮号单调推进，回填时记 backfilled 并保留 lastTurn', () => {
    const first = planStamp({}, { turn: 1 });
    const second = planStamp(first.nextMeta, { turn: 5 });
    assert.equal(second.stamp.clock, 2);
    assert.equal(second.nextMeta.lastTurn, 5);
    const back = planStamp(second.nextMeta, { turn: 3 });
    assert.equal(back.stamp.backfilled, true);
    assert.equal(back.stamp.recordedTurn, 5, '回填时 recordedTurn 取 max(lastTurn, turn)——账本时钟不回退');
    assert.equal(back.nextMeta.lastTurn, 5, '回填不改 lastTurn');
});
import { writeFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readLedger, writeLedger } from '../lib/store.js';

test('readLedger：null/非对象行不进 rows，invalidCount 如实暴露', () => {
    const dir = mkdtempSync(join(tmpdir(), 'taichu-ledger-'));
    const file = join(dir, 'x.json');
    writeFileSync(file, JSON.stringify([{ a: 1 }, null, 'str', [1], { b: 2 }]));
    const { rows, invalidCount } = readLedger(file);
    assert.equal(rows.length, 2);
    assert.equal(invalidCount, 3);
});

test('writeLedger：无效行拒绝落盘（不写半个账本）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'taichu-ledger-'));
    const file = join(dir, 'y.json');
    assert.throws(() => writeLedger(file, [{ a: 1 }, undefined]), /含无效行/u);
    assert.throws(() => writeLedger(file, [null]), /含无效行/u);
    writeLedger(file, [{ a: 1 }]);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).length, 1);
});
