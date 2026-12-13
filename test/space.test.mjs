// 多 agent 共享记忆空间：契约校验（溯源必填 / 追加写 / 空间隔离）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSpace, listSpaces, appendToSpace, readSpaceLedger, spaceRoot } from '../lib/space.js';

function makeRoot() {
    return mkdtempSync(join(tmpdir(), 'taichu-space-'));
}

test('空间：创建/列出/隔离（两个空间同一实体键互不污染）', () => {
    const root = makeRoot();
    try {
        createSpace(root, 'team-alpha', { title: 'A 组' });
        createSpace(root, 'team-beta');
        assert.deepEqual(listSpaces(root).map((s) => s.spaceId), ['team-alpha', 'team-beta']);

        appendToSpace(root, {
            spaceId: 'team-alpha', ledger: 'facts',
            rows: [{ rowId: 'F1-0', entity: '用户', key: '时区', value: 'UTC+8', turn: 1 }],
            author: 'agent-a',
        });
        appendToSpace(root, {
            spaceId: 'team-beta', ledger: 'facts',
            rows: [{ rowId: 'F1-0', entity: '用户', key: '时区', value: 'UTC-5', turn: 1 }],
            author: 'agent-b',
        });

        const a = readSpaceLedger(root, 'team-alpha', 'facts').rows;
        const b = readSpaceLedger(root, 'team-beta', 'facts').rows;
        assert.equal(a[0].value, 'UTC+8');
        assert.equal(b[0].value, 'UTC-5');
        assert.equal(a[0].space, 'team-alpha');
        assert.equal(b[0].author, 'agent-b');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('契约：共享空间拒绝无主行（author 必填）', () => {
    const root = makeRoot();
    try {
        createSpace(root, 'shared');
        assert.throws(
            () => appendToSpace(root, {
                spaceId: 'shared', ledger: 'facts',
                rows: [{ rowId: 'F2-0', entity: '用户', key: '时区', value: 'UTC+8', turn: 2 }],
            }),
            /author/,
        );
        assert.equal(readSpaceLedger(root, 'shared', 'facts').rows.length, 0);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('空间 id 与账本名都有白名单；不存在的空间不静默创建', () => {
    const root = makeRoot();
    try {
        assert.throws(() => spaceRoot(root, 'Bad/Id'), /空间 id 非法/);
        assert.throws(() => spaceRoot(root, ''), /空间 id 非法/);
        createSpace(root, 'ok-space');
        assert.throws(() => appendToSpace(root, {
            spaceId: 'missing', ledger: 'facts', rows: [{ a: 1 }], author: 'x',
        }), /空间不存在/);
        assert.throws(() => appendToSpace(root, {
            spaceId: 'ok-space', ledger: 'meta', rows: [{ a: 1 }], author: 'x',
        }), /账本名非法/);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});