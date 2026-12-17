// lib/reconcile.js — 读侧 reconcile：把落账后的记忆拿到「来源原文」面前回核（v0.24.0）。
//
// 借鉴 dsh-prime-memory 的核对器纪律（src/pipeline/reconcile.ts）：
//   · 三态判定 supported / superseded / unverifiable，**证据缺失一律 unverifiable，
//     永不判冲突**——它实测 85/391 会话已归档、21 个日志真的丢了，把「读不到」当
//     「没谈过」会批量误判；假阳性比漏检更糟（漏检只是没查出，假阳性会驱动人去
//     「修正」一条本来正确的记忆）；
//   · 引文落地闸：核账引用的原文片段必须**真的出现在证据语料里**（空白归一、≥4 字），
//     核不上 = unverifiable，不管谁自称支持。
//
// 太初落法（纯函数、零模型、零 io）：
//   · 判定对象 = 每 entity·key 的**全部现行与历史值**（latestFactRows 的竞逐族）：
//       - supported   现行行 + 引文在语料里回核通过（asserted 行 = 有声明即 supported，
//                     不猜不核——asserted 的证据语义是「当事人亲口说的」，不在引文口径内）
//       - superseded  被同键更新值顶掉的旧行（账本内部的「冲突」是词法可见的：
//                     更晚轮次同键异值。它不是错，是**历史**——顶掉即失效，留痕不删）
//       - unverifiable 引文核不上 / 语料缺失 / 证据太短——一律降级，**永不**反向判冲突
//   · 只读边界（与 prime 的核对器同硬约束）：本模块**绝不写账、绝不撤销**。判定只进
//     报告；要撤某条走 forget（revoke 审计 + 人确认）通道，这里不留执行面。
//
// 与写侧 verifyEvidence 的分工：verifyEvidence 管「写的时候证据在不在」（二态，
// 不过不落账）；reconcile 管「落账之后证据还核得上吗」（三态，报告驱动体检）。

import { latestFactRows } from './facts.js';

/** 引文归一（与 facts.normEvidence 同纪律：空白全删——同一归一两侧可比）。 */
export const normQuote = (s) => String(s ?? '').replace(/\s+/g, '');

/** 引文落地闸：quote 必须真的出现在语料里（空白归一后包含；<4 字没有证明力）。 */
export function quoteGrounded(quote, corpusText) {
    const q = normQuote(quote);
    if (q.length < 4) return false;
    return normQuote(corpusText).includes(q);
}

/**
 * 读侧 reconcile（纯函数，零 io，绝不写账）。
 *
 * @param facts      已撤销过滤的账本行（与简报同口径）
 * @param p.corpusBySource  来源键 → 原文串（调用方从索引 sourceCorpus 聚合；
 *   缺失的来源键不传 = 该来源「语料不可得」，其行判 unverifiable，**永不** superseded/冲突）
 * @param p.upTo     时点（缺省 = 不设界）
 * @param p.currentTurn  现行判定的轮号基准（缺省 = latestFactRows 全量竞逐）
 * @returns {
 *   verdicts: [{ rowId, entity, key, value, turn, state, reason, current }],
 *   counts: { supported, superseded, unverifiable },
 * }
 *   verdicts 按严重度排序（unverifiable 最前——最该担心的排第一屏）。
 */
export function reconcileFacts(facts, { corpusBySource = null, upTo = null, currentTurn = null } = {}) {
    if (!Array.isArray(facts)) throw new Error('facts 必须是数组');
    const corpus = corpusBySource && typeof corpusBySource === 'object' ? corpusBySource : {};
    const current = new Map(); // key → 现行行
    for (const { f } of latestFactRows(facts, { upTo: upTo ?? currentTurn }).values()) current.set(`${f.entity}\u0000${f.key}`, f);

    // 竞逐族：每个键的全部有效行（历史值也判——被顶的是历史，留痕可核）。
    // as-of：limit 非 null 时，未来的行（turn > limit）不进族——截至第 N 轮的世界
    // 模型里没有第 N+1 轮才写下的行；把它们拉进来判 superseded 是把「还没发生」当成「被顶掉」。
    const limit = upTo ?? currentTurn;
    const families = new Map();
    for (const f of facts) {
        if (f === null || typeof f !== 'object' || f.entity === '' || f.key === '' || !Number.isInteger(f.turn)) continue;
        if (limit !== null && limit !== undefined && f.turn > limit) continue;
        const k = `${f.entity}\u0000${f.key}`;
        if (!families.has(k)) families.set(k, []);
        families.get(k).push(f);
    }

    const verdicts = [];
    const counts = { supported: 0, superseded: 0, unverifiable: 0 };
    for (const [k, rows] of families) {
        rows.sort((a, b) => a.turn - b.turn);
        const cur = current.get(k);
        for (const f of rows) {
            // 同键同轮只可能一行（写侧已拦同锚改值）→ 现行判定按 turn 唯一
            const isCurrent = cur !== undefined && f.turn === cur.turn;
            let state;
            let reason;
            if (!isCurrent) {
                // 被同键更晚值顶掉：账本内部的「冲突」词法可见，判 superseded（不是错，是历史）
                state = 'superseded';
                reason = `第${f.turn}轮值被第${cur?.turn ?? '?'}轮「${cur?.value ?? '?'}」顶掉（留痕不删，as-of 重放仍可见）`;
            } else {
                const ev = f.evidence;
                const source = ev && typeof ev === 'object' ? String(ev.source ?? '') : '';
                const kind = ev?.kind === 'asserted' ? 'asserted' : 'quote';
                if (kind === 'asserted') {
                    // 当事人亲口（无引文可核）：有声明即 supported——不猜、不反向核
                    state = 'supported';
                    reason = 'asserted（当事人亲口，无引文口径）';
                } else if (corpus[source] === undefined) {
                    // 语料不可得：一律 unverifiable，**永不**判冲突（铁律：假阳性比漏检更糟）
                    state = 'unverifiable';
                    reason = `来源「${source}」语料不可得（索引未存或已清）——引文无法回核，按 unverifiable 处理，不判冲突`;
                } else if (typeof ev?.quote !== 'string' || quoteGrounded(ev.quote, corpus[source]) === false) {
                    state = 'unverifiable';
                    reason = '引文在现行语料里逐字核不上（被改写/截断/源文变化）——需人工裁决';
                } else {
                    state = 'supported';
                    reason = '引文回核通过';
                }
            }
            counts[state] += 1;
            verdicts.push({ rowId: f.rowId ?? null, entity: f.entity, key: f.key, value: String(f.value ?? ''), turn: f.turn, state, reason, current: isCurrent });
        }
    }
    const rank = { unverifiable: 0, superseded: 1, supported: 2 };
    verdicts.sort((a, b) => rank[a.state] - rank[b.state] || a.turn - b.turn || a.entity.localeCompare(b.entity));
    return { verdicts, counts };
}
