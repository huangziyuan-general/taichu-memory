// test/snapshot.test.mjs — 记忆树快照指纹（v0.18.0，letta git 版本化的可守纪律子集）。
//
// 锁三条纪律：
//   ① 指纹确定性：同内容必同指纹（同账本两次读 = 同 SHA-256），内容变指纹变；
//   ② 纯读零写：snapshotDigest 不改任何账本文件（调用前后各账本字节不变）；
//   ③ 缺文件 fail-closed 显形：损坏账本该账本指纹 = null（不当空账本算）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { snapshotDigest, writeMeta } from '../lib/store.js';

function mkRoot() {
    const root = mkdtempSync(join(tmpdir(), 'taichu-snap-'));
    writeFileSync(join(root, 'facts.json'), JSON.stringify([{ entity: '用户', key: '时区', value: 'UTC+8', turn: 1 }]));
    writeFileSync(join(root, 'pledges.json'), JSON.stringify([{ id: 'P1', subject: '系统', action: '迁移', status: 'open', createdTurn: 1 }]));
    return root;
}

test('红线①：指纹确定性——同内容同指纹，内容变指纹变（可定位哪本账变了）', () => {
    const root = mkRoot();
    const a = snapshotDigest(root);
    const b = snapshotDigest(root);
    assert.equal(a.digest, b.digest, '同账本两次读 = 同联合指纹');
    assert.match(a.digest, /^[0-9a-f]{64}$/, 'SHA-256 hex');
    // 改 facts → facts 指纹变、联合指纹变；pledges 未动 → 该账本指纹稳定
    writeFileSync(join(root, 'facts.json'), JSON.stringify([
        { entity: '用户', key: '时区', value: 'UTC+8', turn: 1 },
        { entity: '用户', key: '编辑器', value: 'vim', turn: 2 },
    ]));
    const c = snapshotDigest(root);
    assert.notEqual(a.digest, c.digest);
    assert.notEqual(a.perLedger.facts, c.perLedger.facts);
    assert.equal(a.perLedger.pledges, c.perLedger.pledges);
    // 空账本 = 合法指纹（空数组的 SHA），与 null（损坏）区分开
    assert.match(c.perLedger.facts, /^[0-9a-f]{64}$/);
    rmSync(root, { recursive: true, force: true });
});

test('红线②：纯读零写——调用前后各账本字节不变', () => {
    const root = mkRoot();
    const before = readFileSync(join(root, 'facts.json'), 'utf8');
    snapshotDigest(root);
    snapshotDigest(root);
    assert.equal(readFileSync(join(root, 'facts.json'), 'utf8'), before);
    rmSync(root, { recursive: true, force: true });
});

test('红线③：损坏账本 fail-closed 显形（该账本指纹 = null，不当空账本）', () => {
    const root = mkRoot();
    writeFileSync(join(root, 'cognition.json'), '{不是数组');
    const snap = snapshotDigest(root);
    assert.equal(snap.perLedger.cognition, null, '损坏账本指纹显形为 null');
    assert.match(snap.perLedger.facts, /^[0-9a-f]{64}$/); // 正常账本照常出指纹
    // 缺文件（未创建）= 合法空账本指纹（与损坏的 null 区分开）
    assert.match(snap.perLedger.derivations, /^[0-9a-f]{64}$/);
    rmSync(root, { recursive: true, force: true });
});

test('联合指纹对 meta 变化同样敏感（lastTurn 推进 → digest 变）', () => {
    const root = mkRoot();
    writeMeta(join(root, 'meta.json'), { lastTurn: 1, clock: 1 });
    const a = snapshotDigest(root);
    writeMeta(join(root, 'meta.json'), { lastTurn: 2, clock: 2 });
    const b = snapshotDigest(root);
    assert.notEqual(a.digest, b.digest, 'meta（机器状态）进联合指纹');
    rmSync(root, { recursive: true, force: true });
});
