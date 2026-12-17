// SQLite(WAL) 存储引擎：迁移 / 读写 / 回滚口。默认仍是 JSON，标记后才切。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ledgerPaths, readLedger, writeLedger, readMeta, writeMeta } from '../lib/store.js';
import { migrateToSqlite, readStorageMarker, sqliteCtor } from '../lib/store-sqlite.js';

const HAS_SQLITE = sqliteCtor() !== null;

function makeRoot() {
    return mkdtempSync(join(tmpdir(), 'taichu-sqlite-'));
}

test('SQLite 迁移：JSON 账本灌库、写标记、读取以 db 为准', { skip: !HAS_SQLITE }, () => {
    const root = makeRoot();
    try {
        const paths = ledgerPaths(root);
        writeFileSync(paths.facts, JSON.stringify([
            { rowId: 'F1-0', entity: '用户', key: '时区', value: 'UTC+8', turn: 1 },
            { rowId: 'F2-0', entity: '团队', key: '人数', value: '6', turn: 2 },
        ]));
        writeFileSync(paths.meta, JSON.stringify({ lastTurn: 2 }));
        assert.equal(readStorageMarker(root).engine, 'json');

        const m = migrateToSqlite(root);
        assert.equal(m.migrated, true);
        assert.equal(m.rows, 2);
        assert.equal(readStorageMarker(root).engine, 'sqlite');
        assert.ok(existsSync(join(root, 'ledger.db')), '缺 ledger.db');

        // 读取以 db 为准：把 JSON 篡改成空数组，读数不变
        writeFileSync(paths.facts, '[]');
        const read = readLedger(paths.facts);
        assert.equal(read.rows.length, 2);
        assert.equal(read.rows[0].entity, '用户');
        assert.deepEqual(readMeta(paths.meta), { lastTurn: 2 });

        // 写：db 生效 + JSON 镜像同步（人可读）
        writeLedger(paths.facts, [...read.rows, { rowId: 'F3-0', entity: '系统', key: '缓存', value: 'Redis', turn: 3 }]);
        assert.equal(readLedger(paths.facts).rows.length, 3);
        const mirror = JSON.parse(readFileSync(paths.facts, 'utf8'));
        assert.equal(mirror.length, 3, 'JSON 镜像未同步');

        // meta 写回
        writeMeta(paths.meta, { lastTurn: 3 });
        assert.deepEqual(readMeta(paths.meta), { lastTurn: 3 });
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('SQLite 迁移幂等：db 已有行时二次迁移不覆盖', { skip: !HAS_SQLITE }, () => {
    const root = makeRoot();
    try {
        const paths = ledgerPaths(root);
        writeFileSync(paths.facts, JSON.stringify([{ rowId: 'F1-0', entity: '用户', key: '时区', value: 'UTC+8', turn: 1 }]));
        migrateToSqlite(root);
        const second = migrateToSqlite(root);
        assert.equal(second.rows, 0);
        assert.ok(second.skipped.some((s) => s.startsWith('facts')));
        assert.equal(readLedger(paths.facts).rows.length, 1);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('SQLite 真相源丢失：标记在而 ledger.db 缺失 → 读写 fail-closed，不静默建空库', { skip: !HAS_SQLITE }, () => {
    const root = makeRoot();
    try {
        const paths = ledgerPaths(root);
        writeFileSync(paths.facts, JSON.stringify([
            { rowId: 'F1-0', entity: '用户', key: '时区', value: 'UTC+8', turn: 1 },
        ]));
        migrateToSqlite(root);
        // 模拟事故：db 连同 WAL 附属文件一起丢失（JSON 镜像还在，但读数以 db 为准）
        for (const f of ['ledger.db', 'ledger.db-wal', 'ledger.db-shm']) rmSync(join(root, f), { force: true });
        assert.throws(() => readLedger(paths.facts), /ledger\.db 缺失/u);
        assert.throws(() => writeLedger(paths.facts, [{ rowId: 'F2-0', entity: 'A', key: 'k', value: 'v', turn: 2 }]), /ledger\.db 缺失/u);
        assert.ok(!existsSync(join(root, 'ledger.db')), '不得静默建空库（空库会盖掉全部历史）');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('SQLite 逃生口：TAICHU_STORE=sqlite 强制口在 JSON 有数据而 db 缺失时拒绝（先 migrate）', { skip: !HAS_SQLITE }, () => {
    const root = makeRoot();
    try {
        const paths = ledgerPaths(root);
        writeFileSync(paths.facts, JSON.stringify([{ rowId: 'F1-0', entity: '用户', key: '时区', value: 'UTC+8', turn: 1 }]));
        process.env.TAICHU_STORE = 'sqlite';
        try {
            assert.throws(() => readLedger(paths.facts), /ledger\.db 缺失/u);
        } finally {
            delete process.env.TAICHU_STORE;
        }
        // 无任何 JSON 数据的全新 root：强制口允许建新库（不涉及丢失）
        const fresh = makeRoot();
        try {
            process.env.TAICHU_STORE = 'sqlite';
            try {
                assert.deepEqual(readLedger(join(fresh, 'facts.json')), { rows: [], invalidCount: 0, rawRows: [] });
            } finally {
                delete process.env.TAICHU_STORE;
            }
        } finally {
            rmSync(fresh, { recursive: true, force: true });
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('SQLite 逃生口：TAICHU_STORE=json 强制回 JSON 读（回滚路径可用）', { skip: !HAS_SQLITE }, () => {
    const root = makeRoot();
    try {
        const paths = ledgerPaths(root);
        writeFileSync(paths.facts, JSON.stringify([{ rowId: 'F1-0', entity: '用户', key: '时区', value: 'UTC+8', turn: 1 }]));
        migrateToSqlite(root);
        writeFileSync(paths.facts, JSON.stringify([{ rowId: 'F9-0', entity: '用户', key: '时区', value: 'CST', turn: 9 }]));
        assert.equal(readLedger(paths.facts).rows[0].rowId, 'F1-0', '默认应读 db');
        process.env.TAICHU_STORE = 'json';
        try {
            assert.equal(readLedger(paths.facts).rows[0].rowId, 'F9-0', 'TAICHU_STORE=json 应回 JSON');
        } finally {
            delete process.env.TAICHU_STORE;
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});