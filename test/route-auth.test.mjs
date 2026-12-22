// test/route-auth.test.mjs — 宿主路由准入整改（v0.26.5）
//
// 背景：awesome-dsh-plugin 目录在合入 PR #23883 后披露——插件的 webServer 路由
// 未声明宿主准入（未接 connection.requestRejection/admit，也未显式 auth），
// 旧宿主上账本数据可能匿名可读。整改两条一起才有效：
//   ① webServer.register 显式 auth: 'required'（缺省值在 0.2.3+ 才是 required）；
//   ② package.json engines.dsh >=0.2.3（把「旧宿主」挡在安装之外）。
// 本测试锁死这两条，防止未来重构把 auth 字段丢掉（丢了编译不会报错，只会静默裸奔）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../lib/dsh-entry.js';
import { PREFIX } from '../lib/web.js';

test('webServer 路由显式声明 auth=required，且 engines.dsh >=0.2.3', () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-route-auth-'));
    try {
        const registered = [];
        const ctx = {
            tools: { register: () => {} },
            systemPrompt: { section: () => {} },
            logger: { info: () => {}, warn: () => {} },
            on: () => {},
            // panelEnabled 时 apply 会 ctx.inject(['webServer'], cb)：模拟宿主注入
            inject: (deps, cb) => {
                assert.deepEqual(deps, ['webServer']);
                cb({
                    effect: (fn) => fn(),
                    webServer: { register: (route) => registered.push(route) },
                });
            },
        };
        apply(ctx, { root, panelEnabled: true, autoRecall: false, autoPropose: false });

        assert.equal(registered.length, 1, '应注册一条面板 API 路由');
        const route = registered[0];
        assert.equal(route.kind, 'prefix');
        assert.equal(route.path, PREFIX);
        assert.equal(route.auth, 'required', '路由必须显式 required——缺省值在旧宿主上不是 required');
        assert.equal(typeof route.handler, 'function');

        const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
        assert.ok(pkg.engines?.dsh, 'package.json 必须声明 engines.dsh');
        assert.equal(pkg.engines.dsh, '>=0.2.3', '准入语义自 0.2.3 起才默认 required，范围不能更宽');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});