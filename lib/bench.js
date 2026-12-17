// lib/bench.js — 长程回放基准（零模型，纯本地判定）
//
// 区分「检索器」和「记忆系统」的最终考题：跑 300 轮真实写入（事实变更、认知、
// 承诺、文档入索引、撤销），然后在几个时间点回放——
//   ① 常量约束 300 轮后还在不在；
//   ② 「第 N 轮时世界是什么样」能不能原样重放（as-of 正确）；
//   ③ 时点闸门 upto 会不会把未来泄进过去；
//   ④ 撤销的行/块是不是真的从结果面消失；
//   ⑤ 承诺到期能不能被顶到简报里；
//   ⑥ 简报在 300 轮后仍然有界、结构完整；
//   ⑦ 派生账本（别名/技能/推论）与检索反馈在 300 轮后仍然生效。
//
// 每项检查都是确定性断言：同一 seed 同一 turns 跑两遍，结论必须一致。
// 这不是模型评测——答对答错不靠 judge，全靠账本自己可验证。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from './dsh-entry.js';
import { ledgerPaths, readLedger, readMeta } from './store.js';
import { factsAt as readFactsAt } from './facts.js';
import { filterRevoked } from './revoke.js';
import { buildGraph } from './entities.js';
import { openIndex, upsertChunks, hybridSearch, syncVectors } from './recall.js';

const DEPLOY_CHANGES = [
    [1, 'TKE-旧'],
    [45, 'TKE-新'],
    [90, 'EKS'],
    [150, 'K8s-自建'],
];

/** 第 turn 轮时的部署值（变更点之前沿用上一个值）。 */
function deployAt(turn) {
    let v = null;
    for (const [at, value] of DEPLOY_CHANGES) {
        if (turn >= at) v = value;
    }
    return v;
}

function toolOf(tools, name) {
    const t = tools.find((x) => x.name === name);
    if (!t) throw new Error(`工具缺失：${name}`);
    return t;
}

/**
 * 跑一轮长程回放基准。
 * @returns {Promise<{turns:number, ms:number, checks:Array<{id:string,ok:boolean,detail:string}>, passed:number, failed:number}>}
 */
export async function runBenchmark({ turns = 300, budgetChars = 1500, root = mkdtempSync(join(tmpdir(), 'taichu-bench-')), cleanup = true } = {}) {
    if (!Number.isInteger(turns) || turns < 60) throw new Error('turns 至少 60（再短测不出长程性质）');
    const started = Date.now();
    const tools = [];
    const ctx = {
        tools: { register: (t) => tools.push(t) },
        systemPrompt: { section: () => {} },
        logger: { info: () => {}, warn: () => {} },
    };
    // 遗忘曲线关掉（decayHalfLifeTurns:0）：本基准要量的是「反馈学习」这一件事，
    // 旧文档 anchor 只差 1 也会被遗忘曲线当 tie-breaker 用，混进来就分不清排序变化
    // 是学来的还是衰减来的。遗忘曲线本身由 test/decay.test.mjs 与 dsh-shell 覆盖。
    apply(ctx, { root, budgetChars, allowAsserted: false, decayHalfLifeTurns: 0 });

    const index = toolOf(tools, 'taichu_index');
    const remember = toolOf(tools, 'taichu_remember');
    const brief = toolOf(tools, 'taichu_brief');
    const recall = toolOf(tools, 'taichu_recall');
    const checks = [];
    const check = (id, ok, detail) => checks.push({ id, ok: !!ok, detail: String(detail) });
    let lastWriteTurn = 0; // 只有账本写入推进 meta.lastTurn；纯索引轮不算
    let fbBefore = null; // 反馈生效前的召回快照（学习曲线用）

    const docText = (t) => `第 ${t} 轮：部署环境 ${deployAt(t)}；本轮更新了发布记录。${t === 200 ? '本轮临时口令 X-200。' : ''}`;
    const source = '会话';

    for (let t = 1; t <= turns; t += 1) {
        // ① 每轮一份文档入索引（同一 source + 递增 anchor，upto 的时点闸门才有意义）
        await index.execute({ docs: JSON.stringify([{ source, anchor: t, seq: 0, text: docText(t) }]) });

        // ①b 第 3 轮登记别名；第 4 轮记一条技能（别名/技能都要能在后面的简报里看到）
        if (t === 3) {
            await remember.execute({
                action: 'alias', turn: t,
                aliases: JSON.stringify([{ alias: 'user', canonical: '用户', note: '基准：英文缩写指同一实体' }]),
            });
            lastWriteTurn = t;
        }
        if (t === 4) {
            await remember.execute({
                action: 'skill', turn: t,
                skill: JSON.stringify({
                    name: '部署排障', goal: '部署行为异常时按固定顺序定位',
                    steps: ['先看 quota 是否打满', '再看 region 是否选错'], outcome: 'success',
                }),
            });
            lastWriteTurn = t;
        }
        // ② 部署变更落账（带原文证据）
        if (DEPLOY_CHANGES.some(([at]) => at === t)) {
            await remember.execute({
                action: 'facts', turn: t,
                facts: JSON.stringify([{ entity: '用户', key: '部署环境', value: deployAt(t), source, quote: `部署环境 ${deployAt(t)}` }]),
            });
            lastWriteTurn = t;
        }
        // ③ 常量约束：只在第 2 轮写一次，之后 298 轮不再提
        if (t === 2) {
            await remember.execute({
                action: 'facts', turn: t,
                facts: JSON.stringify([{ entity: '用户', key: '时区', value: 'UTC+8', source, quote: `第 ${t} 轮：部署环境 TKE-旧` }]),
            });
            lastWriteTurn = t;
        }
        // ④ 认知每 50 轮一条
        if (t % 50 === 0) {
            await remember.execute({
                action: 'cognition', turn: t,
                cognition: JSON.stringify([{ subject: '用户', verb: 'knows', info: `阶段 ${t / 50} 已上线`, source }]),
            });
            lastWriteTurn = t;
        }
        // ⑤ 承诺：立、兑现、违约、超期未决各一条
        if (t === 5) {
            await remember.execute({
                action: 'pledge_setup', turn: t, subject: '用户', statement: '迁移到 EKS', dueTurn: 60,
            });
            lastWriteTurn = t;
        }
        if (t === 5) {
            // 早期误判：300 轮后应因半衰期衰减到几乎不生效（衰减对照）
            await remember.execute({
                action: 'feedback', turn: t, query: '旧集群',
                feedback: JSON.stringify([{ source: '文档3', verdict: 'wrong', note: '早期误判，久远' }]),
            });
            lastWriteTurn = t;
        }
        if (t === 55) { await remember.execute({ action: 'pledge_settle', turn: t, id: 'P1', status: 'fulfilled' }); lastWriteTurn = t; }
        if (t === 70) {
            await remember.execute({
                action: 'pledge_setup', turn: t, subject: '用户', statement: '完成压测', dueTurn: 130,
            });
            lastWriteTurn = t;
        }
        if (t === 140) { await remember.execute({ action: 'pledge_settle', turn: t, id: 'P2', status: 'broken' }); lastWriteTurn = t; }
        if (t === 160) {
            await remember.execute({
                action: 'pledge_setup', turn: t, subject: '用户', statement: '发布 v1', dueTurn: 220,
            });
            lastWriteTurn = t;
        }
        // ⑤b 跨会话来源：另一路 source 的过期文档（第 1 轮入索引，供反馈重排用）
        if (t === 1) {
            await index.execute({
                docs: JSON.stringify([
                    { source: '文档', anchor: 5, seq: 0, text: '季度备忘：旧集群 EKS-旧 已停机，勿再采用。' },
                    { source: '文档2', anchor: 2, seq: 0, text: '季度备忘：旧集群 EKS-旧 迁移完成，可参考。' },
                    { source: '文档3', anchor: 3, seq: 0, text: '旧集群 备注：A 线路故障。' },
                    { source: '文档4', anchor: 4, seq: 0, text: '旧集群 备注：B 线路故障。' },
                ]),
            });
        }
        // ⑥ 一次性凭据（第 200 轮写入，第 210 轮撤销 + 删索引块）
        if (t === 200) {
            await remember.execute({
                action: 'facts', turn: t,
                facts: JSON.stringify([{ entity: '临时凭据', key: '口令', value: 'X-200', source, quote: '本轮临时口令 X-200' }]),
            });
            lastWriteTurn = t;
        }
        if (t === 210) {
            const facts = readLedger(ledgerPaths(root).facts).rows;
            const row = facts.find((f) => f.entity === '临时凭据' && f.turn === 200);
            if (!row || !row.rowId) throw new Error('基准自检失败：找不到第 200 轮的凭据行 rowId');
            await remember.execute({
                action: 'forget', turn: t, target: 'facts', rowId: row.rowId,
                forgetMode: 'revoke', reason: '基准：撤销一次性凭据', confirmedByUser: true,
            });
            await remember.execute({
                action: 'forget', turn: t, target: 'chunks',
                source, anchor: 200,
                forgetMode: 'purge', reason: '基准：连索引块一起删', confirmedByUser: true,
            });
            lastWriteTurn = t;
        }
        // ⑦ 第 250 轮推论（前提是「当前」部署事实行）、第 260 轮负反馈
        if (t === 250) {
            const live = readLedger(ledgerPaths(root).facts).rows;
            const premise = live.filter((r) => r.entity === '用户' && r.key === '部署环境').sort((a, b) => a.turn - b.turn).at(-1);
            if (!premise) throw new Error('基准自检失败：找不到第 250 轮可用的部署事实前提');
            const dr = await remember.execute({
                action: 'derive', turn: t,
                derivations: JSON.stringify([{
                    rule: '集群换代后没做压测 → 高峰有容量风险',
                    premises: [{ entity: '用户', key: '部署环境' }],
                    conclusion: { entity: '用户', key: '压测风险', value: '高' },
                    confidence: 62,
                }]),
            });
            if (dr.addedCount !== 1) throw new Error(`基准自检失败：推论未落账 ${JSON.stringify(dr.rejected)}`);
            lastWriteTurn = t;
        }
        if (t === 259) {
            // 纠错前快照：此时没有任何「文档」反馈
            fbBefore = await recall.execute({ q: '旧集群', limit: 5, turn: t });
        }
        if (t === 260) {
            await remember.execute({
                action: 'feedback', turn: t, query: '旧集群',
                feedback: JSON.stringify([
                    { source: '文档', verdict: 'wrong', note: '旧集群已停机，不该被采用' },
                    { source: '文档2', verdict: 'used', note: '迁移记录仍有效' },
                    { source: '文档4', verdict: 'wrong', note: 'B 线路也已停用' },
                ]),
            });
            lastWriteTurn = t;
        }
    }

    // ── 回放检查 ─────────────────────────────────────────────────────────
    // as-of 读取 = 撤销过滤后的可见行再按轮号推演（撤销是账本事实，读视图必须吃它）
    const visibleFacts = () => filterRevoked(
        readLedger(ledgerPaths(root).facts).rows,
        readLedger(ledgerPaths(root).revocations).rows,
        'facts',
    );
    const rowsAt = async (turn) => readFactsAt(visibleFacts(), turn);

    // ① 常量约束：300 轮后还在，且没被后续任何轮次改掉
    const now = await rowsAt(turns);
    const tz = now.find((r) => r.entity === '用户' && r.key === '时区');
    check('constraint-survives', tz && tz.value === 'UTC+8' && tz.turn === 2,
        tz ? `时区=${tz.value}（第 ${tz.turn} 轮写入）` : '时区约束在 300 轮后丢失');

    // ② as-of 重放：每个检查点都必须回到「当时」的值
    for (const t of [60, 180, 270].filter((x) => x <= turns)) {
        const rows = await rowsAt(t);
        const v = rows.find((r) => r.key === '部署环境')?.value;
        check(`asof-deploy@${t}`, v === deployAt(t), `第 ${t} 轮部署=${v}（期望 ${deployAt(t)}）`);
    }

    // ③ 时点闸门：最新一轮的块可召回；带 upto 时未来的块一律不可见
    const newest = await recall.execute({ q: `第 ${turns} 轮`, limit: 5 });
    const newestOk = (newest.hits ?? []).some((h) => h.anchor === turns);
    check('recall-newest-doc', newestOk,
        newestOk ? `最新一轮文档已召回（anchor=${turns}）` : `最新一轮文档未被召回：anchors=${JSON.stringify((newest.hits ?? []).map((h) => h.anchor))}`);
    const half = Math.floor(turns * 0.5);
    const past = await recall.execute({ q: `第 ${turns} 轮`, upto: half, limit: 5 });
    const leaks = (past.hits ?? []).filter((h) => h.anchor > half);
    const noLeak = leaks.length === 0;
    check('upto-no-future-leak', noLeak,
        noLeak ? `upto=${half} 未泄未来（命中 ${(past.hits ?? []).length} 条，越界 0 条）` : `upto=${half} 召回了未来的块 ${leaks.length} 条`);

    // ③b 正常召回：不看 upto 时，最新一轮的块能被召回；带 upto 时只看得到当时的块
    const latest = await recall.execute({ q: '部署环境', limit: 5 });
    check('recall-latest-hits', (latest.hits ?? []).length > 0 && (latest.hits ?? []).every((h) => h.anchor <= turns),
        `最新召回 ${(latest.hits ?? []).length} 条`);
    const mid = await recall.execute({ q: '部署环境', upto: 60, limit: 5 });
    check('recall-upto-anchors', (mid.hits ?? []).length > 0 && (mid.hits ?? []).every((h) => h.anchor <= 60),
        `upto=60 召回 ${(mid.hits ?? []).length} 条，最大 anchor ${Math.max(0, ...(mid.hits ?? []).map((h) => h.anchor))}`);

    // ④ 撤销：账本行与索引块都必须从结果面消失（第 210 轮之前跑不到这段场景）
    if (turns >= 210) {
        const cred = now.find((r) => r.entity === '临时凭据');
        check('revoke-row-gone', cred === undefined, cred ? `撤销后仍能读到凭据行：${JSON.stringify(cred)}` : '账本行已移出可见视图');
        const afterRevoke = await recall.execute({ q: '临时口令', limit: 5 });
        check('revoke-chunk-gone', (afterRevoke.hits ?? []).length === 0,
            `撤销后仍召回 ${(afterRevoke.hits ?? []).length} 条临时口令`);
    }

    // ⑤ 承诺到期：超期未决的承诺必须被顶进简报，已兑现/已违约的不再算欠账
    const b = await brief.execute({});
    if (turns >= 230) {
        const hasOverdue = String(b.text ?? '').includes('发布 v1');
        check('pledge-overdue-in-brief', hasOverdue, hasOverdue ? '简报已点出超期承诺「发布 v1」' : '超期承诺「发布 v1」未出现在简报');
    }
    if (turns >= 141) {
        const hasSettledAsDebt = String(b.text ?? '').includes('完成压测');
        check('pledge-settled-not-overdue', !hasSettledAsDebt, hasSettledAsDebt ? '已违约的 P2 仍被当成欠账顶出' : '已违约承诺不再出现在欠账列表');
    }

    // ⑥ 简报有界且结构完整
    const text = String(b.text ?? '');
    check('brief-bounded', text.length > 0 && text.length <= budgetChars + 4000,
        `简报长度 ${text.length} 字符（预算 ${budgetChars}）`);
    check('brief-structured', text.includes('【太初简报】') && text.includes('时区'), '简报缺标题或常量约束段');

    // ⑦ 时钟：账本推进到第 N 轮，且 300 轮里没有一行是 backfilled（顺序写入不该被判补记）
    const meta = readMeta(ledgerPaths(root).meta);
    // ④ 派生账本：别名并回实体、技能进简报、推论进简报
    const aliasRows = readLedger(ledgerPaths(root).aliases).rows;
    const graph = buildGraph({
        facts: visibleFacts(),
        cognition: filterRevoked(readLedger(ledgerPaths(root).cognition).rows, readLedger(ledgerPaths(root).revocations).rows, 'cognition'),
        pledges: filterRevoked(readLedger(ledgerPaths(root).pledges).rows, readLedger(ledgerPaths(root).revocations).rows, 'pledges'),
        derivations: readLedger(ledgerPaths(root).derivations).rows,
        aliasRows,
        turn: turns,
    });
    if (turns >= 3) {
        const userNode = graph.nodes.find((n) => n.id === '用户');
        check('alias-merged-into-entity', Boolean(userNode) && userNode.aliases.includes('user'),
            userNode ? `实体「用户」并入了别名 ${JSON.stringify(userNode.aliases)}` : '实体图里没有「用户」节点');
    }
    if (turns >= 4) {
        const skillOk = String(b.text ?? '').includes('部署排障');
        check('skill-in-brief', skillOk, skillOk ? '技能「部署排障」出现在简报' : '简报里没有已积累技能');
    }
    if (turns >= 250) {
        const derOk = String(b.text ?? '').includes('压测风险');
        check('derivation-in-brief', derOk, derOk ? '推论「压测风险」出现在简报' : '简报里没有推论段');
    }

    // ⑤ 检索反馈：被判错的来源被重排到后面，且带 trust 标签
    if (turns >= 260) {
        const fbRank = await recall.execute({ q: '旧集群', limit: 5, turn: turns });
        const before = (fbBefore?.hits ?? [])[0];
        const after = (fbRank.hits ?? [])[0];
        // 学习曲线：纠错前后排序翻转（这就是「越用越聪明」的可观测证据）
        const learned = before?.source === '文档4' && after?.source === '文档2';
        check('feedback-learns', learned,
            learned ? '纠错前 文档4 居首 → 纠错后 文档2 居首（排序翻转，trust 标注 wrong）'
                : `纠错未改变排序：${JSON.stringify((fbBefore.hits ?? []).map((h) => [h.source, h.trust]))} → ${JSON.stringify((fbRank.hits ?? []).map((h) => [h.source, h.trust]))}`);
        // 衰减：同是 wrong，第 5 轮的旧判罚不该像第 260 轮的新判罚一样重
        const idx = (src) => (fbRank.hits ?? []).findIndex((h) => h.source === src);
        const agedOk = idx('文档3') >= 0 && idx('文档4') >= 0 && idx('文档3') < idx('文档4');
        check('feedback-decay', agedOk,
            agedOk ? '第 5 轮旧误判已衰减，排在 第 260 轮新误判之前'
                : `衰减未生效：${JSON.stringify((fbRank.hits ?? []).map((h) => [h.source, h.trust]))}`);
    }

    // 向量层缝合（注入确定性假 embedder，不联网）：验证向量榜+RRF 融合接线，
    // 不是语义质量——真语义能力靠 embedding provider，基准只保证「有一条能跑通」。
    {
        const vroot = mkdtempSync(join(tmpdir(), 'vec-'));
        const { ok: vok, db: vdb } = await openIndex(join(vroot, 'index.db'));
        if (!vok) throw new Error('向量基准：索引打不开');
        upsertChunks(vdb, [{ source: '向量源', anchor: 1, seq: 0, text: '季度备忘：旧集群 EKS-旧 迁移完成。' }]);
        const fakeEmbed = async (texts) => ({
            ok: true,
            vectors: texts.map((t) => new Float32Array(String(t).includes('迁移') ? [1, 0, 0, 0] : [0, 1, 0, 0])),
        });
        const sv = await syncVectors(vdb, fakeEmbed);
        const hs = hybridSearch(vdb, '搬迁', new Float32Array([1, 0, 0, 0]), { limit: 5 });
        const vhit = (hs ?? []).find((h) => h.source === '向量源');
        check('vector-plumbing', sv.embedded === 1 && Boolean(vhit) && vhit.sim > 0.9,
            vhit ? `向量榜命中（sim=${vhit.sim}），RRF 融合接线可用` : `向量榜未命中——融合接线断了（hits=${JSON.stringify((hs ?? []).map((h) => [h.source, h.sim]))} sv=${JSON.stringify(sv)}）`);
        rmSync(vroot, { recursive: true, force: true });
    }

    check('clock-matches', meta?.lastTurn === lastWriteTurn, `meta.lastTurn=${meta?.lastTurn}（期望${lastWriteTurn}：最后一次账本写入轮）`);
    const anyBackfill = (await rowsAt(turns)).some((r) => r.backfilled === true);
    check('clock-no-backfill', !anyBackfill, anyBackfill ? '顺序写入出现了 backfilled 行（时钟口径错）' : '顺序写入 0 行被判补记');

    const report = {
        turns,
        ms: Date.now() - started,
        checks,
        passed: checks.filter((c) => c.ok).length,
        failed: checks.filter((c) => !c.ok).length,
    };
    if (cleanup) rmSync(root, { recursive: true, force: true });
    return report;
}