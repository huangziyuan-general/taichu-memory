// 长期基准（多会话 / 30 天）：把「跨会话还记得住」变成可复现的断言。
//
// **口径（v0.13.0 修正）**：宿主给模型的 turn 是**会话局部轮号**——每个新会话都从 1
// 重新数。旧版基准直接拿「第几天」当全局轮号，跨会话轮号重置这个真机条件根本没被
// 覆盖，等于用一条不存在的性质给自己打分。
//
// 现在每个会话都有自己的轮号 1..N，插件用 base（会话首次写入时的账本 lastTurn）把它
// 平移成账本全局轮号：effectiveTurn = base + localTurn。本文件用 clock.planStamp 复刻
// 同一套语义（写一次推进一次 lastTurn），所以断言验的是真机路径：
//   · 会话 2 的第 1 轮落在账本第 4 轮（不是第 1 轮）；
//   · 会话 3 第 1 轮写的新值必须压过会话 1 第 2 轮的旧值（否则「今天改的口径」永远
//     不生效——这正是旧口径掩盖掉的 bug）；
//   · dueTurn 同基准平移，跨会话立的约不会一立就判超期。
//
// 场景（五个会话，横跨 30 天）：
//   · 事实被新事实覆盖（部署环境 TKE-旧 → EKS，发生在第 3 个会话的第 1 轮）；
//   · 承诺跨会话到期（S1 立、S5 才发现超期）；
//   · 另一条承诺在 S3 兑现（之后不许再报超期）；
//   · 一条推论在 S4 从「人数」推出，S5 仍要在简报里；
//   · 一条记错的事实被撤销 + 一个带口令的召回块被物理删除——S5 都不可见；
//   · S5 问跨会话问题（发布流程/部署环境），必须命中 S1；
//   · 无关问题（量子计算）不许注入——自动召回宁缺毋滥。
//
// 全部走真实模块（planStamp / factsAt / assembleBriefing / searchChunks / 撤销过滤），
// 不造捷径。返回 { ok, checks, issues, days, sessions, sessionLedger }；issue 带
// where/fix 便于修复。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { factsAt } from './facts.js';
import { makePledge, settlePledge, overduePledges, openPledges } from './pledges.js';
import { applyDerivations } from './derivations.js';
import { filterRevoked } from './revoke.js';
import { assembleBriefing } from './briefing.js';
import { openIndex, upsertChunks, searchChunks, removeChunks } from './recall.js';
import { planStamp } from './clock.js';

export const HORIZON_DAYS = 30;
export const SESSION_DAYS = [2, 9, 16, 23, 30];

/** 每个会话的「本地轮号」都从 1 起（真机口径）；days 只决定 clock 时间戳。 */
const SESSIONS = [
    { id: 'S1', day: 2, turns: 3 },
    { id: 'S2', day: 9, turns: 2 },
    { id: 'S3', day: 16, turns: 2 },
    { id: 'S4', day: 23, turns: 2 },
    { id: 'S5', day: 30, turns: 1 },
];

const DAY_TEXT = {
    2: '第2天：部署环境用 TKE-旧，发布流程是灰度→观察→全量，时区 UTC+8，周二发布由我主导。',
    9: '第9天：团队 6 人，周五前要交压测报告，缓存方案还没定。',
    16: '第16天：部署环境切到 EKS，报告已交，临时口令 X-23 只在本会话用。',
    23: '第23天：缓存定为 Redis，值班轮转按两人一班排。',
    30: '第30天：复盘这一整月，把跨会话要记的事对一遍。',
};

const clockOf = (day) => `2026-12-${String(day).padStart(2, '0')}T09:00:00.000Z`;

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
        // ── 插件同款轮号翻译：base = 会话首次写入时的账本 lastTurn ──────────
        let meta = {};
        const sessionBase = {};
        const sessionLedger = [];
        const write = (sessionId, localTurn, day, fn) => {
            const base = Number.isInteger(meta?.sessions?.[sessionId])
                ? meta.sessions[sessionId]
                : (Number.isInteger(meta.lastTurn) ? meta.lastTurn : 0);
            const effTurn = base + localTurn;
            const plan = planStamp(meta, { turn: effTurn });
            meta = { ...plan.nextMeta, sessions: { ...(meta.sessions ?? {}), [sessionId]: base } };
            if (sessionBase[sessionId] === undefined) sessionBase[sessionId] = base;
            sessionLedger.push({ session: sessionId, day, localTurn, ledgerTurn: effTurn });
            return fn(plan.stamp, effTurn, base);
        };
        // 只读会话的轮号翻译（复刻插件的 ledgerTurnOf）：会话没写过账时 base = 当前 lastTurn，
        // 写过则用会话首次写入时记下的 base——读路径与写路径同基准。
        const readTurn = (sessionId, localTurn) => {
            const base = Number.isInteger(meta?.sessions?.[sessionId])
                ? meta.sessions[sessionId]
                : (Number.isInteger(meta.lastTurn) ? meta.lastTurn : 0);
            return base + localTurn;
        };

        // ── 账本：按会话追加，轮号每个会话从 1 重新数 ────────────────────
        const facts = [];
        const addFact = (sessionId, localTurn, day, { entity, key, value }) => {
            const row = write(sessionId, localTurn, day, (stamp, effTurn) => ({
                entity, key, value,
                turn: effTurn,
                recordedTurn: stamp.recordedTurn,
                clock: stamp.clock,
                sessionTurn: localTurn,
                evidence: { kind: 'asserted', source: `会话:${sessionId}` },
                ts: clockOf(day),
            }));
            row.rowId = `F${row.clock}-${facts.length}`;
            facts.push(row);
            return row;
        };
        // 写入必须按会话时间顺序发生（跨会话 base 依赖上一个会话结束时的 lastTurn），
        // 不能「先按账本类型批量建、再回填轮号」——那会把 S4 的写入排到 S3 结算之前。
        // ── 会话 1（第 2 天）：本地轮 1..3 ──
        addFact('S1', 1, 2, { entity: '用户', key: '部署环境', value: 'TKE-旧' });
        addFact('S1', 2, 2, { entity: '用户', key: '时区', value: 'UTC+8' });
        addFact('S1', 3, 2, { entity: '团队', key: '发布流程', value: '灰度→观察→全量' });
        const cognition = [write('S1', 3, 2, (stamp, effTurn) => ({
            rowId: `C${stamp.clock}-0`, clock: stamp.clock, recordedTurn: stamp.recordedTurn,
            subject: 'agent', verb: 'knows', info: '用户 主导周二发布',
            source: '会话:S1', turn: effTurn, ts: clockOf(2),
        }))];
        let pledges = [];
        // P1：S1 本地第 3 轮立，本地第 8 轮到（账本第 8 轮）——S4 第 2 轮才超期
        pledges = makePledge(pledges, {
            subject: '用户', action: '把部署迁移到 EKS',
            createdTurn: write('S1', 3, 2, (_stamp, effTurn) => effTurn),
            dueTurn: sessionBase.S1 + 8,
            note: 'S1 立的迁移承诺',
        });

        // ── 会话 2（第 9 天）：本地轮 1..2 ──
        const memberCount = addFact('S2', 1, 9, { entity: '团队', key: '人数', value: '6' });
        // 记错的临时口令，S3 撤销；S5 必须不可见
        const badPassword = addFact('S2', 2, 9, { entity: '用户', key: '临时口令', value: 'abc123' });
        // P2：S2 本地第 2 轮立、本地第 4 轮到（账本第 7 轮），S3 本地第 2 轮兑现
        pledges = makePledge(pledges, {
            subject: '团队', action: '交压测报告',
            createdTurn: write('S2', 2, 9, (_stamp, effTurn) => effTurn),
            dueTurn: sessionBase.S2 + 4,
        });

        // ── 会话 3（第 16 天）：本地轮 1..2 ──
        // 关键跨会话更新：本地第 1 轮（账本第 6 轮）必须压过 S1 第 2 轮（账本第 2 轮）
        addFact('S3', 1, 16, { entity: '用户', key: '部署环境', value: 'EKS' });
        const settleTurn = write('S3', 2, 16, (_stamp, effTurn) => effTurn);
        pledges = settlePledge(pledges, pledges[1].id, 'fulfilled', settleTurn);
        const revokeTurn = write('S3', 2, 16, (_stamp, effTurn) => effTurn);

        // ── 会话 4（第 23 天）：本地轮 1..2 ──
        addFact('S4', 1, 23, { entity: '系统', key: '缓存', value: 'Redis' });
        const derivationTurn = write('S4', 2, 23, (_stamp, effTurn) => effTurn);
        const derivations = applyDerivations([], [{
            conclusion: { entity: '团队', key: '值班轮转需人数', value: '2' },
            rule: '两人一班，三班倒',
            premises: [{ entity: '团队', key: '人数' }],
            confidence: 70,
        }], { turn: derivationTurn, now: clockOf(23), facts });

        const revocations = [{
            id: 'R1', target: 'facts', mode: 'revoke',
            rowId: badPassword.rowId, turn: revokeTurn, reason: '口令不该落账', by: 'user',
        }];
        const liveFacts = filterRevoked(facts, revocations, 'facts');

        // ── 召回索引：每个会话一个块（anchor 是索引侧序号，与账本轮号无关）──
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

        // 账本各会话的轮号区间（后续断言与报告共用）
        const ledgerTurns = (id) => sessionLedger.filter((x) => x.session === id).map((x) => x.ledgerTurn);
        const s1Turns = ledgerTurns('S1');
        const s2Turns = ledgerTurns('S2');
        const s3Turns = ledgerTurns('S3');
        const s4Turns = ledgerTurns('S4');
        // S5 只读：本地第 1 轮按读路径翻译（base = 当前 lastTurn = 9 → 账本第 10 轮）
        const s5Turn = readTurn('S5', 1);
        sessionLedger.push({ session: 'S5', day: 30, localTurn: 1, ledgerTurn: s5Turn, readOnly: true });
        const s4Turn = s4Turns[s4Turns.length - 1];

        // ① 会话局部轮号被翻译成账本全局轮号：S2 的第 1 轮 → 账本第 4 轮
        check(checks, issues, 'session-turn-translated',
            memberCount.turn === 4 && memberCount.sessionTurn === 1 && s1Turns[0] === 1,
            `S2 第 1 轮落到了账本第 ${memberCount.turn} 轮（应为 4），或 S1 首轮不是 1`,
            { where: 'write(): base + localTurn', fix: '跨会话翻译必须 base = 会话首次写入时的 lastTurn，不能直接拿会话轮号当账本锚' });

        // ② 每个会话确实从 1 重新数，且账本区间严格递进
        const sessionFirsts = [s1Turns[0], s2Turns[0], s3Turns[0], s4Turns[0], s5Turn];
        const strictlyIncreasing = sessionFirsts.every((t, i) => i === 0 || t > sessionFirsts[i - 1]);
        check(checks, issues, 'session-numbering-reset',
            sessionFirsts.every((t) => Number.isInteger(t)) && strictlyIncreasing && s5Turn === 10,
            `会话首个账本轮号不严格递进或 S5 不是第 10 轮（${sessionFirsts.join(',')} / S5=${s5Turn}）`,
            { where: 'sessionLedger', fix: '基准必须每会话从 1 数轮号，再由 base 平移——拿「天」当轮号就绕过了这条路径' });

        // ③ 时点事实：S2 结束时（账本第 5 轮）是 TKE-旧，S3 第 1 轮（第 6 轮）后是 EKS
        const d5 = factsAt(liveFacts, s2Turns[s2Turns.length - 1]);
        const d6 = factsAt(liveFacts, s3Turns[0]);
        const dEnd = factsAt(liveFacts, s5Turn);
        const deploy5 = d5.find((r) => r.entity === '用户' && r.key === '部署环境');
        const deploy6 = d6.find((r) => r.entity === '用户' && r.key === '部署环境');
        const deployEnd = dEnd.find((r) => r.entity === '用户' && r.key === '部署环境');
        check(checks, issues, 'asof-before-update', deploy5 && deploy5.value === 'TKE-旧',
            `S2 结束时部署环境应为 TKE-旧（实际 ${deploy5?.value ?? '无'}）`,
            { where: `factsAt(liveFacts, ${s2Turns[s2Turns.length - 1]})`, fix: '检查时点快照是否取 turn<=asOf 的最新行' });
        check(checks, issues, 'asof-after-update', deploy6 && deploy6.value === 'EKS' && deployEnd && deployEnd.value === 'EKS',
            `S3 第 1 轮后应为 EKS（S3 第 1 轮=${s3Turns[0]}，实际 ${deploy6?.value ?? '无'}；S5 实际 ${deployEnd?.value ?? '无'}）`,
            { where: 'factsAt(liveFacts, s3Turns[0])', fix: '新会话的第 1 轮必须能覆盖旧会话的更大轮号——这就是轮号翻译要解决的问题' });

        // ④ 撤销的事实到 S5 不可见
        const revokedVisible = dEnd.some((r) => r.key === '临时口令');
        check(checks, issues, 'revoked-fact-invisible', !revokedVisible,
            'S5 仍能看到已撤销的临时口令', { where: 'factsAt + filterRevoked', fix: '撤销过滤必须作用于所有读数路径' });

        // ⑤ 跨会话召回：S5 问「发布流程」必须命中 S1
        const flowHits = searchChunks(db, '发布流程 灰度 观察 全量', { upTo: 30, limit: 5 });
        check(checks, issues, 'cross-session-recall', flowHits.length > 0 && flowHits[0].source === '会话:S1',
            `跨会话召回没命中 S1（top=${flowHits[0]?.source ?? '无'}）`,
            { where: 'searchChunks(db,"发布流程…",{upTo:30})', fix: '检查索引是否按 source+anchor 建块、upTo 是否放行早期块' });

        // ⑥ 无关问题不注入：量子计算没有可信命中
        const noiseHits = searchChunks(db, '量子计算 超导 芯片 制程', { upTo: 30, limit: 5 });
        const maxNoise = noiseHits.reduce((m, h) => Math.max(m, h.hitRatio ?? h.score ?? 0), 0);
        check(checks, issues, 'no-false-injection', noiseHits.length === 0 || maxNoise < 0.18,
            `无关问题产生了可信命中（max=${maxNoise.toFixed(2)}）`,
            { where: 'searchChunks 噪声查询', fix: '自动召回的 minHitRatio 门槛不能低于 0.18' });

        // ⑦ 删除索引块后 S5 搜不到口令
        removeChunks(db, { source: '会话:S3' }); // 第16天（S3）的块里有口令
        const pwHits = searchChunks(db, '临时口令', { upTo: 30, limit: 5 });
        check(checks, issues, 'revoked-chunk-invisible', pwHits.length === 0,
            '删掉的召回块仍能被搜到', { where: 'removeChunks', fix: '检查 removeChunks 的 source+anchor 过滤' });

        // ⑧ 承诺跨会话：S3 第 2 轮 P2 已兑现、P1 未到期；S4 第 2 轮 P1 超期
        const briefS3 = assembleBriefing({
            facts: liveFacts, cognitionRows: cognition, pledges, derivations: derivations.derivations,
            hits: [], currentTurn: s3Turns[1], budgetChars,
        });
        const briefS4 = assembleBriefing({
            facts: liveFacts, cognitionRows: cognition, pledges, derivations: derivations.derivations,
            hits: [], currentTurn: s4Turn, budgetChars,
        });
        const briefS5 = assembleBriefing({
            facts: liveFacts, cognitionRows: cognition, pledges, derivations: derivations.derivations,
            hits: flowHits, currentTurn: s5Turn, budgetChars,
        });
        const textS3 = briefS3.text;
        const textS4 = briefS4.text;
        const textS5 = briefS5.text;
        check(checks, issues, 'settled-not-overdue', !textS3.includes('超期承诺'),
            `S3 第 2 轮不该有超期承诺（P1 未到期、P2 已兑现）：${textS3.slice(0, 120)}`,
            { where: `assembleBriefing(currentTurn:${s3Turns[1]})`, fix: '已结算承诺不应进超期段' });
        check(checks, issues, 'overdue-across-sessions', textS4.includes('超期承诺') && textS4.includes('迁移'),
            'S4 第 2 轮应置顶「迁移到 EKS」超期承诺',
            { where: `assembleBriefing(currentTurn:${s4Turn})`, fix: '检查 overduePledges 的 currentTurn 传递与 dueTurn 平移' });
        check(checks, issues, 'derivation-cross-session', textS5.includes('推论') && textS5.includes('值班轮转'),
            'S5 简报丢了 S4 从「人数」推出的推论',
            { where: 'assembleBriefing derivations', fix: '推论段要随账本一起进简报（且 turn 要按账本口径）' });
        check(checks, issues, 'cross-session-in-brief', textS5.includes('会话:S1') && textS5.includes('灰度'),
            'S5 简报没带出 S1 的发布流程', { where: 'assembleBriefing hits', fix: '自动召回段必须接收跨会话 hits' });
        check(checks, issues, 'brief-bounded', briefS5.usedChars <= budgetChars + 900,
            `S5 简报超预算（${briefS5.usedChars} > ${budgetChars}+900）`,
            { where: 'assembleBriefing budgetChars', fix: '预算裁剪段失效' });

        // ⑨ 未决/超期口径一致：S5 只剩 P1 一条超期
        const overdueEnd = overduePledges(openPledges(pledges), s5Turn);
        check(checks, issues, 'overdue-count@S5', overdueEnd.length === 1 && overdueEnd[0].subject === '用户',
            `S5 超期承诺数不对（${overdueEnd.map((p) => p.id).join(',') || '无'}）`,
            { where: 'overduePledges', fix: '检查 dueTurn 与 settledTurn 的竞态' });

        return {
            ok: checks.every((c) => c.pass),
            days,
            sessions: SESSION_DAYS,
            sessionLedger,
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

export function renderHorizonReport({ ok, days, sessions, sessionLedger, checks, issues }) {
    const lines = [`太初长期基准（${days} 天 · ${sessions.length} 个会话 · 每会话轮号从 1 起）${ok ? '全部通过' : '未通过'}：`];
    if (Array.isArray(sessionLedger)) {
        const byId = new Map();
        for (const x of sessionLedger) {
            const cur = byId.get(x.session) ?? { locals: new Set(), ledgers: [] };
            cur.locals.add(x.localTurn);
            cur.ledgers.push(x.ledgerTurn);
            byId.set(x.session, cur);
        }
        lines.push(`  轮号翻译：${[...byId.entries()].map(([id, x]) =>
            `${id} 本地1..${Math.max(...x.locals)} → 账本${Math.min(...x.ledgers)}..${Math.max(...x.ledgers)}`).join('；')}`);
    }
    for (const c of checks) {
        lines.push(`  ${c.pass ? '✔' : '✘'} ${c.name}${c.pass ? '' : `—— ${c.message}`}`);
    }
    for (const i of issues) lines.push(`  → 定位：${i.where}\n     修：${i.fix}`);
    return lines.join('\n');
}