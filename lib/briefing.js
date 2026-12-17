// lib/briefing.js — 上下文简报组装（纯函数）。
//
// 把三本账的视图 + 召回结果拼成一个有预算的上下文包。novel-forge 的 briefing
// 是「写第 N 章」服务的；太初的 briefing 是「agent 开工前看一眼世界」服务的——
// 内容同构，消费方不同。
//
// 预算纪律（继承）：
//   · 超期承诺**置顶**——欠着的账是当前最要紧的事；
//   · cognition 负向条款（不知道）整条呈现、按行裁剪、绝不按字符截断
//     ——截断一条否定句会反转它的语义；
//   · 超预算从最低优先级段落整体裁起，段内从尾部按行裁——不做字符级截断；
//   · 空段落不占预算（返回 null 的段落直接跳过）。

import { factsDigest, dependencyDigest } from './facts.js';
import { DEFAULT_HALF_LIFE_TURNS } from './decay.js';
import { cognitionView, cognitionSection } from './cognition.js';
import { overduePledges, pledgesDigest } from './pledges.js';
import { derivationWarnings, derivationsDigest } from './derivations.js';
import { skillsDigest } from './skills.js';
import { renderHits } from './recall.js';
import { verifyInferenceChain } from './eval.js';
import { conflictDigest } from './conflicts.js';
import { abstractionWarnings, abstractionStaleDigest, abstractionDigest } from './consolidate.js';

// 默认预算对齐竞品"存在性锚点"定位：灵枢自动召回整块硬帽 ~1400 字符（≈470 tok），
// prime-memory 整轮注入帽 2000。6000 是"全量账本快照"定位，当常规开销会每会话
// 固定烧 3000+ token；真正要全量时调用方显式传 budgetChars 覆盖。
export const DEFAULT_BUDGET_CHARS = 1500;

/** 段落优先级：越小越要紧，超预算从大号裁起。 */
const PRIORITY = { overdue: 0, dependency: 0, derivationWarning: 0, abstractionStale: 0, conflict: 1, facts: 1, cognition: 2, recall: 3, derivation: 3, abstraction: 3, skills: 3, inference: 3, pledges: 4 };

/** 组装简报。全部输入都是已加载的内存数据——本函数零 io、零模型。
 *
 * @param p {facts, cognitionRows, pledges, hits?, currentTurn?, entities?, budgetChars?}
 *   hits 是调用方先跑 searchChunks 拿到的结果（本函数不碰索引——检索按需，不强制）
 * @returns {text, sections, budgetChars, usedChars}
 *          sections = [{name, priority, lines, chars, included, droppedLines}]，裁剪决策全程可见；
 *          included=0 的段 lines 为空数组（正文不随 sections 外泄），原行数在 droppedLines
 */
export function assembleBriefing(p = {}) {
    const {
        facts = [],
        cognitionRows = [],
        pledges = [],
        hits = null,
        currentTurn = null,
        entities = undefined,
        canon = null,
        budgetChars = DEFAULT_BUDGET_CHARS,
        inferenceChain = null,
        derivations = [],
        skills = [],
        halfLifeTurns = DEFAULT_HALF_LIFE_TURNS,
        conflicts = [],
        abstractions = [],
        feedbackRows = null,
    } = p;

    const turnTxt = Number.isInteger(currentTurn) ? `（截至第${currentTurn}轮）` : '';
    const sections = [];

    // ── 超期承诺（置顶：欠着的账先看）──
    const overdue = overduePledges(pledges, currentTurn ?? Number.POSITIVE_INFINITY);
    if (overdue.length > 0) {
        const lines = [`⚠ 超期承诺 ${overdue.length} 条${turnTxt}:`];
        for (const o of overdue) {
            lines.push(`  ${o.id}·第${o.dueTurn}轮到期已过: ${o.subject} 承诺「${o.action}」——先处理，再谈新的`);
        }
        sections.push({ name: 'overdue', priority: PRIORITY.overdue, lines });
    }

    // ── 事实依赖失效（同硬告警位：前提变了 / 依赖断链，需复核）──
    const depLines = dependencyDigest(facts, currentTurn ?? Number.POSITIVE_INFINITY);
    if (depLines.length > 0) {
        sections.push({ name: 'dependency', priority: PRIORITY.dependency, lines: depLines });
    }

    // ── 推论前提失效（推论的结论不是事实：前提垮了，结论可能已经错了）──
    const dw = derivationWarnings(derivations, { facts, atTurn: currentTurn });
    if (dw.length > 0) {
        const lines = [`⚠ 推论前提失效 ${dw.length} 条（结论可能已不成立，需复核）:`];
        for (const w of dw) {
            const parts = [];
            if (w.broken.length > 0) parts.push(`断链 ${w.broken.map((b) => (b.derivation ? `推论${b.derivation}` : `${b.entity}·${b.key}`)).join('、')}`);
            if (w.stale.length > 0) parts.push(`前提变了 ${w.stale.map((x) => `${x.entity}·${x.key}→${x.current}`).join('、')}`);
            lines.push(`  ${w.id}·${w.conclusion?.entity}·${w.conclusion?.key}: ${parts.join('；')}`);
        }
        sections.push({ name: 'derivation-warning', priority: PRIORITY.derivationWarning, lines });
    }

    // ── 抽象前提失效（同硬告警位：归纳的前提垮了，结论可能已经错了）──
    const absWarnings = abstractionWarnings(abstractions, { facts, cognitionRows, atTurn: currentTurn });
    if (absWarnings.length > 0) {
        sections.push({ name: 'abstraction-stale', priority: PRIORITY.abstractionStale, lines: abstractionStaleDigest(absWarnings) });
    }

    // ── 账本矛盾（别名分裂 / 推论与事实冲突 / 疑似同实体）──
    // 由 detectConflicts 在调用方算好传进来（只读检测，不写账）。
    const conflictLines = conflictDigest(conflicts);
    if (conflictLines.length > 0) {
        sections.push({ name: 'conflict', priority: PRIORITY.conflict, lines: conflictLines });
    }

    // ── 事实摘要 ──
    // currentTurn 交给 factsDigest 做遗忘曲线排序（重要度+新近度）；不给 = 旧行为。
    // feedbackRows（v0.19.0）：真实被用过（verdict=used）的来源提权，衰减更慢。
    const factLines = factsDigest(facts, { entities, canon, currentTurn, halfLifeTurns, feedbackRows });
    if (factLines.length > 0) {
        sections.push({ name: 'facts', priority: PRIORITY.facts, lines: [`世界状态${turnTxt}:`, ...factLines.map((l) => `  ${l}`)] });
    }

    // ── 认知边界 ──
    const cogText = cognitionSection(cognitionView(cognitionRows));
    if (cogText !== null) {
        sections.push({ name: 'cognition', priority: PRIORITY.cognition, lines: cogText.split('\n').map((l) => `  ${l}`) });
    }

    // ── 召回证据 ──
    if (Array.isArray(hits) && hits.length > 0) {
        sections.push({ name: 'recall', priority: PRIORITY.recall, lines: ['检索命中:', ...renderHits(hits).map((l) => `  ${l}`)] });
    }

    // ── 推论（非事实！置信度与前提都摆出来，让调用方知道这是推的）──
    const derLines = derivationsDigest(derivations);
    if (derLines.length > 0) {
        sections.push({ name: 'derivation', priority: PRIORITY.derivation, lines: ['推论（由账本事实推出，非事实本身，按置信度谨慎使用）:', ...derLines.map((l) => `  ${l}`)] });
    }

    // ── 巩固/抽象（归纳，不是事实本身：前提与条数都摆出来）──
    const absLines = abstractionDigest(abstractions);
    if (absLines.length > 0) {
        sections.push({ name: 'abstraction', priority: PRIORITY.abstraction, lines: ['巩固（由多条事实归纳，非事实本身，按前提谨慎使用）:', ...absLines.map((l) => `  ${l}`)] });
    }

    // ── 程序性记忆（做过什么、怎么做的、成没成）──
    const skillLines = skillsDigest(skills);
    if (skillLines.length > 0) {
        sections.push({ name: 'skills', priority: PRIORITY.skills, lines: ['已积累技能（同名多行为多次执行）:', ...skillLines.map((l) => `  ${l}`)] });
    }

    // ── 推理链残差（opt-in：传入 inferenceChain 才渲染）──
    // 残差 = 某步前提在账本/上一步结论里找不到——只显形不阻断。
    if (Array.isArray(inferenceChain) && inferenceChain.length > 0) {
        const { complete, gaps } = verifyInferenceChain({ steps: inferenceChain, facts, atTurn: currentTurn });
        if (!complete) {
            const lines = [`⚠ 推理链残差 ${gaps.length} 处：`];
            for (const g of gaps) lines.push(`  第${g.stepIndex}步 前提「${g.premise}」：${g.detail}`);
            sections.push({ name: 'inference', priority: PRIORITY.inference, lines });
        }
    }

    // ── 未结算承诺（非超期部分）──
    const pledgeLines = pledgesDigest(pledges, { currentTurn: currentTurn ?? null });
    const openOnly = overdue.length > 0
        ? pledgeLines.filter((l) => !overdue.some((o) => l.startsWith(o.id)))
        : pledgeLines;
    if (openOnly.length > 0) {
        sections.push({ name: 'pledges', priority: PRIORITY.pledges, lines: ['未结算承诺:', ...openOnly.map((l) => `  ${l}`)] });
    }

    // ── 预算裁剪：从最低优先级整体裁起；留下的段内从尾部按行裁（绝不字符截断）──
    // 注入面纪律：sections 是宿主工具返回值的一部分（整个 JSON 会进上下文）——
    // 被整段裁掉的段（included=0）绝不能继续携带正文行，否则预算只裁了 text，
    // 正文却从 sections 绕过 budgetChars。原行数挪到 droppedLines，裁剪可见性不丢。
    const header = `【太初简报】${turnTxt === '' ? '' : turnTxt.slice(1, -1)}\n`;
    const sep = '──\n';
    let usedChars = header.length;
    const kept = [];
    const sorted = [...sections].sort((a, b) => a.priority - b.priority);
    for (const s of sorted) {
        const render = (ls) => ls.map((l) => `${l}\n`).join('');
        // 整段能放下 → 收；放不下 → 按行从尾部裁（负向条款整行为单位，语义不反转）
        const full = render(s.lines);
        if (usedChars + full.length + sep.length <= budgetChars) {
            kept.push(s);
            usedChars += full.length + sep.length;
            s.included = s.lines.length;
            s.droppedLines = 0;
            continue;
        }
        let avail = budgetChars - usedChars - sep.length;
        if (avail <= 0) {
            s.included = 0;
            s.droppedLines = s.lines.length;
            s.lines = [];
            continue;
        }
        const keptLines = [];
        for (const line of s.lines) {
            const cost = line.length + 1;
            if (cost > avail) break;
            keptLines.push(line);
            avail -= cost;
        }
        if (keptLines.length === 0) {
            s.included = 0;
            s.droppedLines = s.lines.length;
            s.lines = [];
            continue;
        }
        s.included = keptLines.length;
        s.droppedLines = s.lines.length - keptLines.length;
        const trimmed = keptLines.length < s.lines.length
            ? [...keptLines, `  （预算所限，本段其余 ${s.lines.length - keptLines.length} 行略）`]
            : keptLines;
        kept.push({ ...s, lines: trimmed });
        usedChars += render(trimmed).length + sep.length;
    }

    if (kept.length === 0) return { text: '', sections, budgetChars, usedChars: 0 };
    const body = kept
        .sort((a, b) => a.priority - b.priority)
        .map((s) => `${sep}${s.lines.map((l) => `${l}\n`).join('')}`)
        .join('');
    return { text: `${header}${body}`, sections, budgetChars, usedChars };
}
