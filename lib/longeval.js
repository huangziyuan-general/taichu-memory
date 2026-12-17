// 太初记忆 · 公开基准适配器（LongMemEval 风格）
//
// 为什么要有它：记忆产品的自评都长得很漂亮，但外部基准一跑经常打脸（LongMemEval 上
// Mem0 与 Zep 的分数在第三方复现里差出一大截）。这个适配器让太初能被同一把尺子量：
//   · 输入是 LongMemEval 数据集格式（question + haystack_sessions + answer_session_ids）；
//   · 每个会话当作一个索引块，问句直接走太初自己的检索（词法 FTS5，与线上同一套）；
//   · 指标是会话级 recall@k / MRR——「答案所在会话有没有被召回」，不掺生成质量。
//
// 诚实边界：这只是**检索层**指标，衡量的是「找不找得回来」，不含摘要/改写/推理；
// 不要拿它冒充端到端问答分数。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openIndex, upsertChunks, searchChunks } from './recall.js';

const SESSION_TEXT_CAP = 6000;

/** 一条会话（多轮）压成一个索引块文本。 */
export function sessionText(turns, { cap = SESSION_TEXT_CAP } = {}) {
    const parts = (Array.isArray(turns) ? turns : [])
        .map((t) => `${String(t?.role ?? 'unknown')}: ${String(t?.content ?? '').trim()}`)
        .filter((line) => line !== '');
    const text = parts.join('\n');
    return text.length > cap ? text.slice(0, cap) : text;
}

/**
 * 校验并归一化一条 LongMemEval 实例。
 * 兼容两种键名：haystack_sessions/haystack_session_ids 与 sessions/ids。
 */
export function normalizeInstance(raw, index = 0) {
    const at = `instances[${index}]`;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${at} 必须是对象`);
    const question = String(raw.question ?? raw.query ?? '').trim();
    if (question === '') throw new Error(`${at}.question 不能为空`);
    const sessions = raw.haystack_sessions ?? raw.sessions;
    const ids = raw.haystack_session_ids ?? raw.session_ids;
    if (!Array.isArray(sessions) || sessions.length === 0) throw new Error(`${at}.haystack_sessions 必须是非空数组（外层是会话、内层是该会话的轮次）`);
    const sessionIds = Array.isArray(ids) && ids.length === sessions.length
        ? ids.map((s) => String(s))
        : sessions.map((_, i) => `s${i + 1}`);
    const evidence = raw.answer_session_ids ?? raw.evidence_session_ids ?? raw.evidence ?? [];
    if (!Array.isArray(evidence) || evidence.length === 0) throw new Error(`${at}.answer_session_ids 必须是非空数组（哪些会话里有答案）`);
    return {
        qid: String(raw.question_id ?? raw.id ?? `q${index + 1}`),
        type: String(raw.question_type ?? raw.type ?? 'unknown'),
        question,
        evidence: evidence.map((s) => String(s)),
        sessions: sessions.map((turns, i) => ({
            sid: sessionIds[i],
            text: sessionText(turns),
        })),
    };
}

/** 解析数据集文件/字符串：接受数组、{instances:[...]}、或 JSONL。 */
export function parseDataset(text) {
    const trimmed = String(text ?? '').trim();
    if (trimmed === '') throw new Error('数据集为空');
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        const parsed = JSON.parse(trimmed);
        const list = Array.isArray(parsed) ? parsed : parsed?.instances;
        if (!Array.isArray(list)) throw new Error('数据集必须是数组，或 { instances: [...] }');
        return list.map(normalizeInstance);
    }
    // JSONL：一行一条
    return trimmed.split('\n').filter((line) => line.trim() !== '').map((line, i) => normalizeInstance(JSON.parse(line), i));
}

/**
 * 跑一次基准评估。
 * @param {object[]} instances 已归一化的实例
 * @param {{ks?: number[], limit?: number, root?: string, keepIndex?: boolean, progress?: boolean}} options
 * @returns {{n: number, metrics: Record<string, number>, perQuestion: object[], skipped: number}}
 */
export async function evaluate(instances, { ks = [1, 5, 10], limit = null, root = null, keepIndex = false, progress = false } = {}) {
    if (!Array.isArray(instances) || instances.length === 0) throw new Error('instances 不能为空');
    const total = limit !== null && Number.isInteger(limit) && limit > 0 ? Math.min(limit, instances.length) : instances.length;
    const maxK = Math.max(...ks);
    const workdir = root ?? mkdtempSync(join(tmpdir(), 'taichu-longeval-'));
    const { ok, db, reason } = await openIndex(join(workdir, 'index.db'));
    if (!ok) throw new Error(`索引不可用：${reason}`);
    const perQuestion = [];
    let skipped = 0;
    try {
        for (let i = 0; i < total; i += 1) {
            const inst = instances[i];
            upsertChunks(db, inst.sessions.map((s, seq) => ({
                source: `lme:${inst.qid}:${s.sid}`,
                anchor: i,
                seq,
                text: s.text,
            })));
            const hits = searchChunks(db, inst.question, { limit: maxK, minHitRatio: 0 });
            const hitSids = hits.map((h) => String(h.source).split(':').at(-1));
            let firstGold = 0;
            for (let rank = 0; rank < hitSids.length; rank += 1) {
                if (inst.evidence.includes(hitSids[rank])) {
                    firstGold = rank + 1;
                    break;
                }
            }
            if (firstGold === 0) skipped += 0; // 未命中计入 recall@k=0，不是跳过
            // 双指标按**去重后的证据命中**算（同一 session 多 chunk 只算一次命中，
            // 否则 hitRatio 能超 1——「召回到几/N 的必需源」才是命中比的语义）。
            // v0.27.0 收口：证据含重复 sid 时按集合算（此前 all 用 length 比对，重复 sid
            // 让 all 恒假）；空证据 = 无必需源，any/all 与 hitRatio 同口径记满（此前
            // allRecall=true 而 recall=false 口径分裂）。
            const goldInTopK = (k) => {
                const top = new Set(hitSids.slice(0, k));
                const gold = [...new Set(inst.evidence)];
                const found = [...top].filter((sid) => gold.includes(sid));
                return {
                    any: gold.length === 0 || found.length > 0,
                    all: gold.every((sid) => top.has(sid)), // 严格：全部必需源（去重后）都在 K 内
                    hitRatio: gold.length === 0 ? 1 : found.length / gold.length,
                };
            };
            perQuestion.push({
                qid: inst.qid,
                type: inst.type,
                question: inst.question,
                // recall@k = any-hit（至少 1 条必需源）；allRecall@k = strict recall-all（全部必需源）
                recall: Object.fromEntries(ks.map((k) => [k, goldInTopK(k).any])),
                allRecall: Object.fromEntries(ks.map((k) => [k, goldInTopK(k).all])),
                hitRatio: Object.fromEntries(ks.map((k) => [k, goldInTopK(k).hitRatio])),
                firstGoldRank: firstGold,
                retrieved: hitSids,
                evidence: inst.evidence,
            });
            if (progress && (i + 1) % 20 === 0) process.stdout.write(`  已评估 ${i + 1}/${total}\n`);
        }
    } finally {
        try {
            db.close?.();
        } catch {
            /* 关闭失败不影响结果 */
        }
        if (!keepIndex && root === null) {
            try {
                rmSync(workdir, { recursive: true, force: true });
            } catch {
                /* 临时目录清理失败不致命 */
            }
        }
    }
    const n = perQuestion.length;
    const metrics = {};
    for (const k of ks) {
        // any-hit：K 内至少 1 条必需源（「够用了」）；all：K 内全部必需源（「完整了」）
        // ——两档分开报，混报会把「召回到 1/N 的必需源」当成满分
        metrics[`recall@${k}`] = n === 0 ? 0 : perQuestion.filter((q) => q.recall[k]).length / n;
        metrics[`allRecall@${k}`] = n === 0 ? 0 : perQuestion.filter((q) => q.allRecall[k]).length / n;
        metrics[`hitRatio@${k}`] = n === 0 ? 0 : perQuestion.reduce((sum, q) => sum + q.hitRatio[k], 0) / n;
    }
    metrics.mrr = n === 0 ? 0 : perQuestion.reduce((sum, q) => sum + (q.firstGoldRank > 0 ? 1 / q.firstGoldRank : 0), 0) / n;
    return { n, metrics, perQuestion, skipped };
}

/** 把结果渲染成可读文本（CLI 与测试共用）。 */
export function renderReport({ n, metrics, perQuestion }) {
    const lines = [`LongMemEval 风格 · 会话级检索（n=${n}）`];
    lines.push('  [检索层双指标] any-hit = K 内至少 1 条必需源；all = K 内全部必需源（严格，多必需源题上 all < any）：');
    for (const [key, value] of Object.entries(metrics)) {
        lines.push(`  ${key.padEnd(9)} ${(value * 100).toFixed(1)}%`);
    }
    lines.push('  （诚实边界：以上是检索层测量，不含摘要/改写/推理——端到端答对率看 e2e-eval）');
    const misses = perQuestion.filter((q) => q.firstGoldRank === 0);
    if (misses.length > 0) {
        lines.push(`  未检索到证据会话 ${misses.length} 条：`);
        for (const q of misses.slice(0, 5)) lines.push(`    - ${q.qid}「${q.question.slice(0, 40)}」证据=${q.evidence.join(',')}`);
    }
    return lines.join('\n');
}