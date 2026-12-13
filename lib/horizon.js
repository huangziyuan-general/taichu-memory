// 长期基准（多会话 / 30 天）：把「跨会话还记得住」变成可复现的断言。
//
// 场景：同一用户、五个会话、横跨 30 天（第 2/9/16/23/30 天）。中间有：
//   · 事实被新事实覆盖（部署环境 TKE-旧 → EKS）；
//   · 承诺跨会话到期（第 2 天立、第 20 天到期，第 23 天才被发现超期）；
//   · 另一条承诺在第 16 天兑现（之后不许再报超期）；
//   · 一条推论在第 23 天从「人数」推出，第 30 天仍要在简报里；
//   · 一条记错的事实被撤销 + 一个带口令的召回块被物理删除——第 30 天都不可见；
//   · 第 30 天问跨会话问题（发布流程/部署环境），必须命中第 2 天的会话；
//   · 无关问题（量子计算）不许注入——自动召回宁缺毋滥。
//
// 全部走真实模块（factsAt / assembleBriefing / searchChunks / 撤销过滤），不造捷径。
// 返回 { ok, checks, issues, days, sessions }；issue 带 where/fix 便于修复。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyFactUpdates, factsAt } from './facts.js';
import { makePledge, settlePledge, overduePledges, openPledges } from './pledges.js';
import { applyDerivations } from './derivations.js';
import { filterRevoked } from './revoke.js';
import { assembleBriefing } from './briefing.js';
import { openIndex, upsertChunks, searchChunks, removeChunks } from './recall.js';

export const HORIZON_DAYS = 30;
export const SESSION_DAYS = [2, 9, 16, 23, 30];

const DAY_TEXT = {
    2: '第2天：部署环境用 TKE-旧，发布流程是灰度→观察→全量，时区 UTC+8，周二发布由我主导。',
    9: '第9天：团队 6 人，周五前要交压测报告，缓存方案还没定。',
    16: '第16天：部署环境切到 EKS，报告已交，临时口令 X-23 只在本会话用。',
    23: '第23天：缓存定为 Redis，值班轮转按两人一班排。',
    30: '第30天：复盘这一整月，把跨会话要记的事对一遍。',
};

function rowIdOf(prefix, day, n) {
    return `${prefix}${day}-${n}`;
}

function makeFactRow({ day, n, entity, key, value, note, revoked }) {
    return {
        rowId: rowIdOf('F', day, n),
        entity, key, value,
        ...(note ? { note } : {}),
        turn: day,
        recordedTurn: day,
        clock: `2026-12-${String(day).padStart(2, '0')}T09:00:00.000Z`,
        ...(revoked ? { revoked: true } : {}),
    };
}

function makeCognitionRow(day, subject, verb, info) {
    return {
        rowId: rowIdOf('C', day, 0),
        subject, verb, info,
        source: `会话:S${SESSION_DAYS.indexOf(day) + 1}`,
        turn: day,
        recordedTurn: day,
        clock: `2026-12-${String(day).padStart(2, '0')}T09:00:00.000Z`,
    };
}

export async function runHorizonBenchmark({
    days = HORIZON_DAYS,
    budgetChars = 1500,
    root,
} = {}) {
    const createdRoot = root == null;
    const dir = createdRoot ? mkdtempSync(join(tmpdir(), 'taichu-horizon-')) : root;
    const checks = [];
    const issues = [];
    const indexDir = join(dir, 'index.db');
    let db;
    try {
        // ── 账本：按天追加，跨会话连续 ────────────────────────────────
        const facts = [];
        facts.push(makeFactRow({ day: 2, n: 0, entity: '用户', key: '部署环境', value: 'TKE-旧' }));
        facts.push(makeFactRow({ day: 2, n: 1, entity: '用户', key: '时区', value: 'UTC+8' }));
        facts.push(makeFactRow({ day: 2, n: 2, entity: '团队', key: '发布流程', value: '灰度→观察→全量' }));
        facts.push(makeFactRow({ day: 9, n: 0, entity: '团队', key: '人数', value: '6' }));
        facts.push(makeFactRow({ day: 16, n: 0, entity: '用户', key: '部署环境', value: 'EKS' }));
        // 记错的临时口令，第 16 天撤销；第 30 天必须不可见
        facts.push(makeFactRow({ day: 9, n: 1, entity: '用户', key: '临时口令', value: 'abc123' }));
        facts.push(makeFactRow({ day: 23, n: 0, entity: '系统', key: '缓存', value: 'Redis' }));

        const revocations = [{
            id: 'R1', target: 'facts', mode: 'revoke',
            rowId: rowIdOf('F', 9, 1), turn: 16, reason: '口令不该落账', by: 'user',
        }];

        const cognition = [
            makeCognitionRow(2, 'agent', 'knows', '用户 主导周二发布'),
        ];

        let pledges = [];
        pledges = makePledge(pledges, {
            subject: '用户', action: '把部署迁移到 EKS', createdTurn: 2, dueTurn: 20,
            note: '第2天会话立下的迁移承诺',
        });
        pledges = makePledge(pledges, {
            subject: '团队', action: '交压测报告', createdTurn: 9, dueTurn: 12,
        });
        pledges = settlePledge(pledges, pledges[1].id, 'fulfilled', 16);

        const derivations = applyDerivations([], [{
            conclusion: { entity: '团队', key: '值班轮转需人数', value: '2' },
            rule: '两人一班，三班倒',
            premises: [{ entity: '团队', key: '人数' }],
            confidence: 70,
        }], { turn: 23, now: '2026-12-23T09:00:00.000Z', facts });

        const liveFacts = filterRevoked(facts, revocations, 'facts');

        // ── 召回索引：每个会话一个块；第 23 天的块带口令，第 30 天删掉 ──
        const opened = await openIndex(indexDir);
        if (!opened.ok) {
            throw new Error(`检索层不可用：${opened.reason ?? 'node:sqlite 缺失'}`);
        }
        db = opened.db;
        for (const day of [2, 9, 16, 23]) {
            upsertChunks(db, [{
                source: `会话:S${SESSION_DAYS.indexOf(day) + 1}`,
                anchor: day, seq: 0, text: DAY_TEXT[day],
            }]);
        }

        // ① 时点事实：第 5 天是 TKE-旧，第 30 天是 EKS（新值覆盖旧值）
        const d5 = factsAt(liveFacts, 5);
        const d30 = factsAt(liveFacts, 30);
        const deploy5 = d5.find((r) => r.entity === '用户' && r.key === '部署环境');
        const deploy30 = d30.find((r) => r.entity === '用户' && r.key === '部署环境');
        check(checks, issues, 'asof-deploy@5', deploy5 && deploy5.value === 'TKE-旧',
            '第5天部署环境应为 TKE-旧', { where: 'factsAt(liveFacts,5)', fix: '检查 status_at 是否取最新值而非时点值' });
        check(checks, issues, 'asof-deploy@30', deploy30 && deploy30.value === 'EKS',
            '第30天部署环境应为 EKS（新值覆盖）', { where: 'factsAt(liveFacts,30)', fix: '检查同实体·键多行时的取值序' });

        // ② 撤销的事实第 30 天不可见
        const revokedVisible = d30.some((r) => r.key === '临时口令');
        check(checks, issues, 'revoked-fact-invisible', !revokedVisible,
            '第30天仍能看到已撤销的临时口令', { where: 'factsAt + filterRevoked', fix: '撤销过滤必须作用于所有读数路径' });

        // ③ 跨会话召回：第 30 天问「发布流程」必须命中第 2 天的会话
        const flowHits = searchChunks(db, '发布流程 灰度 观察 全量', { upTo: 30, limit: 5 });
        check(checks, issues, 'cross-session-recall', flowHits.length > 0 && flowHits[0].source === '会话:S1',
            `跨会话召回没命中第 2 天会话（top=${flowHits[0]?.source ?? '无'}）`,
            { where: 'searchChunks(db,"发布流程…",{upTo:30})', fix: '检查索引是否按 source+anchor 建块、upTo 是否放行早期块' });

        // ④ 无关问题不注入：量子计算没有可信命中
        const noiseHits = searchChunks(db, '量子计算 超导 芯片 制程', { upTo: 30, limit: 5 });
        const maxNoise = noiseHits.reduce((m, h) => Math.max(m, h.hitRatio ?? h.score ?? 0), 0);
        check(checks, issues, 'no-false-injection', noiseHits.length === 0 || maxNoise < 0.18,
            `无关问题产生了可信命中（max=${maxNoise.toFixed(2)}）`,
            { where: 'searchChunks 噪声查询', fix: '自动召回的 minHitRatio 门槛不能低于 0.18' });

        // ⑤ 删除索引块后第 30 天搜不到口令
        removeChunks(db, { source: '会话:S3' }); // 第16天（S3）的块里有口令
        const pwHits = searchChunks(db, '临时口令', { upTo: 30, limit: 5 });
        check(checks, issues, 'revoked-chunk-invisible', pwHits.length === 0,
            '删掉的召回块仍能被搜到', { where: 'removeChunks', fix: '检查 removeChunks 的 source+anchor 过滤' });

        // ⑥ 承诺跨会话：第 16 天 P2 已兑现、P1 还没到期；第 23 天 P1 超期
        const brief16 = assembleBriefing({
            facts: liveFacts, cognitionRows: cognition, pledges, derivations: derivations.derivations,
            hits: [], currentTurn: 16, budgetChars,
        });
        const brief23 = assembleBriefing({
            facts: liveFacts, cognitionRows: cognition, pledges, derivations: derivations.derivations,
            hits: [], currentTurn: 23, budgetChars,
        });
        const brief30 = assembleBriefing({
            facts: liveFacts, cognitionRows: cognition, pledges, derivations: derivations.derivations,
            hits: flowHits, currentTurn: 30, budgetChars,
        });
        const text16 = brief16.text;
        const text23 = brief23.text;
        const text30 = brief30.text;
        check(checks, issues, 'overdue-across-sessions', text23.includes('超期承诺') && text23.includes('迁移'),
            '第23天应置顶「迁移到 EKS」超期承诺', { where: 'assembleBriefing(currentTurn:23)', fix: '检查 overduePledges 的 currentTurn 传递' });
        check(checks, issues, 'settled-not-overdue', !text16.includes('超期承诺'),
            '第16天不该有超期承诺（P1 未到期、P2 已兑现）', { where: 'assembleBriefing(currentTurn:16)', fix: '已结算承诺不应进超期段' });
        check(checks, issues, 'derivation-cross-session', text30.includes('推论') && text30.includes('值班轮转'),
            '第30天简报丢了第23天从「人数」推出的推论', { where: 'assembleBriefing derivations', fix: '推论段要随账本一起进简报' });
        check(checks, issues, 'cross-session-in-brief', text30.includes('会话:S1') && text30.includes('灰度'),
            '第30天简报没带出第2天的发布流程', { where: 'assembleBriefing hits', fix: '自动召回段必须接收跨会话 hits' });
        const briefChars = brief30.usedChars;
        check(checks, issues, 'brief-bounded', briefChars <= budgetChars + 900,
            `第30天简报超预算（${briefChars} > ${budgetChars}+900）`, { where: 'assembleBriefing budgetChars', fix: '预算裁剪段失效' });

        // ⑦ 未决/超期口径一致
        const overdue30 = overduePledges(openPledges(pledges), 30);
        check(checks, issues, 'overdue-count@30', overdue30.length === 1 && overdue30[0].subject === '用户',
            `第30天超期承诺数不对（${overdue30.map((p) => p.id).join(',') || '无'}）`,
            { where: 'overduePledges', fix: '检查 dueTurn 与 settledTurn 的竞态' });

        return {
            ok: checks.every((c) => c.pass),
            days,
            sessions: SESSION_DAYS,
            checks,
            issues,
        };
    } finally {
        if (db) db.close();
        if (createdRoot) rmSync(dir, { recursive: true, force: true });
    }
}

function check(checks, issues, name, pass, message, { where, fix }) {
    checks.push({ name, pass: !!pass, ...(pass ? {} : { message }) });
    if (!pass) issues.push({ where, fix, message });
}

export function renderHorizonReport({ ok, days, sessions, checks, issues }) {
    const lines = [`太初长期基准（${days} 天 · ${sessions.length} 个会话）${ok ? '全部通过' : '未通过'}：`];
    for (const c of checks) {
        lines.push(`  ${c.pass ? '✔' : '✘'} ${c.name}${c.pass ? '' : `—— ${c.message}`}`);
    }
    for (const i of issues) lines.push(`  → 定位：${i.where}\n     修：${i.fix}`);
    return lines.join('\n');
}