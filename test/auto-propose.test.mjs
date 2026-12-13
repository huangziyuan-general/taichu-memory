// test/auto-propose.test.mjs — 自动抽取候选（会话收尾那一环）。
// 覆盖：指令句抽取 / 疑问句排除 / 实体与键推断 / 去重 / hook 触发入池（只进 pending）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    buildProposals, looksMemoryWorthy, looksDurableStatement, inferEntity, inferKey,
    stripCue, splitSentences, AutoProposeState, AUTO_PROPOSE_SOURCE,
} from '../lib/auto-propose.js';
import { apply } from '../lib/dsh-entry.js';
import { ledgerPaths, readLedger } from '../lib/store.js';

test('切句与触发词：指令句留下，普通句与疑问句不留', () => {
    assert.deepEqual(splitSentences('以后统一用 pnpm。今天天气不错！以后怎么办？'), [
        '以后统一用 pnpm', '今天天气不错', '以后怎么办',
    ]);
    assert.equal(looksMemoryWorthy('以后统一用 pnpm'), true);
    assert.equal(looksMemoryWorthy('今天天气不错'), false);
    assert.equal(looksMemoryWorthy('以后怎么办'), false); // 疑问句不是记忆
    assert.equal(looksMemoryWorthy('短'), false);
});

test('实体与键推断：按人称/话题落到稳定名', () => {
    assert.equal(inferEntity('以后我们团队统一用 pnpm'), '团队');
    assert.equal(inferEntity('记住我的偏好是简洁'), '用户');
    assert.equal(inferEntity('生产集群以后只走 EKS'), '系统');
    assert.equal(inferKey('以后统一用 pnpm'), '约定');
    assert.equal(inferKey('部署环境以后用 EKS'), '部署环境');
    assert.equal(inferKey('时区改成 UTC+8'), '时区');
    assert.equal(inferKey('记住：命名统一小写'), '命名约定');
    assert.equal(stripCue('记住：部署环境用 EKS'), '部署环境用 EKS');
    // 真机回归：多重前缀要逐层剥干净，value 里不能残留「另外顺便记住：」
    assert.equal(stripCue('另外顺便记住：以后部署环境统一用 EKS'), '部署环境统一用 EKS');
    assert.equal(stripCue('请记住：约定：统一用 pnpm'), '统一用 pnpm');
    // 超过 90 字的句子多半是「整段指令被当成偏好」，不抽
    assert.equal(looksMemoryWorthy('以后' + '很长的说明'.repeat(20)), false);
    // 给模型下指令的句子（工具名/编号步骤）不该被抽成用户记忆
    assert.equal(looksMemoryWorthy('① 调用 taichu_index 存 docs=以后再说'), false);
});

test('buildProposals：带 quote 原句、限量、去重', () => {
    const props = buildProposals('以后统一用 pnpm。记住：部署环境用 EKS。发布流程走灰度。');
    assert.equal(props.length, 2);
    assert.equal(props[0].kind, 'fact');
    assert.equal(props[0].source, AUTO_PROPOSE_SOURCE);
    assert.equal(props[0].quote, '以后统一用 pnpm');
    assert.equal(props[0].value, '统一用 pnpm');
    assert.equal(props[1].key, '部署环境');
    // max 生效
    assert.equal(buildProposals('以后用 npm 装依赖。记住别用 yarn。约定发布走灰度。', { max: 2 }).length, 2);
    // 同一句重复只出一条
    assert.equal(buildProposals('以后统一用 pnpm。以后统一用 pnpm。').length, 1);
});

test('AutoProposeState：同一条消息只处理一次，非真人输入不处理', () => {
    const st = new AutoProposeState();
    const message = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '以后统一用 pnpm' }] };
    assert.equal(st.forMessage('s1', message).length, 1);
    assert.equal(st.forMessage('s1', message).length, 0); // 去重
    const toolInjected = { role: 'user', source: { kind: 'tool' }, content: [{ type: 'text', text: '以后统一用 pnpm' }] };
    assert.deepEqual(st.forMessage('s2', toolInjected), []); // 工具注入不触发
    st.forget('s1');
    assert.equal(st.forMessage('s1', message).length, 1); // forget 后可再抽
});

test('hook：user/message 触发抽取，候选落 pending 池且带证据引用', async () => {
    const root = mkdtempSync(join(tmpdir(), 'taichu-autopropose-'));
    try {
        const handlers = {};
        const ctx = {
            tools: { register: () => {} },
            systemPrompt: { section: () => {} },
            logger: { info: () => {}, warn: () => {} },
            on: (event, fn) => { handlers[event] = fn; },
        };
        apply(ctx, { root, autoPropose: true });
        assert.equal(typeof handlers['session/event'], 'function');

        handlers['session/event']({ id: 'sess-9' }, {
            type: 'user/message',
            data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '以后我们统一用 pnpm，别再装 npm 了。' }] },
        });

        const paths = ledgerPaths(root);
        const deadline = Date.now() + 3000;
        let rows = [];
        while (Date.now() < deadline) {
            rows = readLedger(paths.candidates).rows;
            if (rows.length > 0) break;
            await new Promise((r) => setTimeout(r, 25));
        }
        assert.equal(rows.length, 1);
        assert.equal(rows[0].status, 'pending');
        assert.equal(rows[0].kind, 'fact');
        assert.equal(rows[0].entity, '团队');
        assert.ok(rows[0].evidence.source.startsWith(AUTO_PROPOSE_SOURCE));
        assert.equal(rows[0].evidence.quote, '以后我们统一用 pnpm，别再装 npm 了');
        // 自动抽取只进候选池：facts 账本必须仍是空的
        assert.deepEqual(readLedger(paths.facts).rows, []);
        // 启动探针也要落盘（面板 404 的现场证据）
        const boot = JSON.parse(await import('node:fs').then((m) => m.readFileSync(`${root}/plugin-boot.json`, 'utf8')));
        assert.ok(['apply-start', 'tools-registered', 'web-queued（等 webServer 服务）', 'web-registered'].includes(boot.stage));
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
test('宽口径（scope=broad）：随口偏好也捞，但仍然只进候选池', () => {
    assert.equal(looksDurableStatement('我习惯用 pnpm 装依赖'), true);
    assert.equal(looksDurableStatement('我们的部署以后都走 EKS'), true);
    assert.equal(looksDurableStatement('我该怎么办？'), false);          // 疑问句
    assert.equal(looksDurableStatement('我帮你跑一下测试'), false);       // 没有情态词
    assert.equal(looksDurableStatement('① 调用 taichu_index 我决定以后再说'), false); // 任务指令
    assert.equal(looksDurableStatement('我'), false);                    // 太短

    // cue 句优先于宽口径句：一条消息里两者都在时，指令句不能被偏好挤掉
    const props = buildProposals('我习惯用 pnpm 装依赖。记住：部署环境用 EKS。', { scope: 'broad', max: 2 });
    assert.equal(props.length, 2);
    assert.equal(props[0].quote, '记住：部署环境用 EKS');
    assert.equal(props[1].quote, '我习惯用 pnpm 装依赖');

    // 默认 cue 口径不捞纯偏好
    assert.equal(buildProposals('我习惯用 pnpm 装依赖。').length, 0);
    assert.equal(buildProposals('我习惯用 pnpm 装依赖。', { scope: 'broad' }).length, 1);

    // State 透传 scope
    const st = new AutoProposeState({ scope: 'broad' });
    const message = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '我习惯用 pnpm 装依赖' }] };
    assert.equal(st.forMessage('s1', message).length, 1);
});
