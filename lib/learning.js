// lib/learning.js — 学习闭环（任务反馈 → 教训沉淀，零模型确定性内核）。
//
// 为什么：现有反馈只重排检索（「哪条来源可信」），「做过的事 → 下次怎么做得更好」
// 没有回路——一个 broken 的承诺、一次失败的技能执行，教训只散落在账本里，
// 下次同类任务照样从零摸索。学习闭环把这条回路做出来，且全程守太初红线：
//
//   ① **零模型判定**：哪些结算值得沉淀、沉淀成什么形状，由代码判（状态机 + 统计），
//      LLM 只在可选的拟稿环节出场（consolidate-llm 通道），不是学习的前提；
//   ② **教训不直接落账**：产出的是一等候选（skill 候选 / 巩固候选信号），
//      走既有候选池 + 证据闸 + 人确认通道（与 auto-propose 同一纪律）——
//      学习不能拆证据闸；
//   ③ **失败是资产**：broken / failure 的教训优先于 success——「知道这条路不通」
//      比「记住一次成功」更有复利，与 skills.js 的 outcome 纪律同口径；
//   ④ **教训带前提**：沉淀的抽象必挂 covers（关联的账本行 rowId），前提失效
//      由既有代码判 stale——归纳永远不冒充事实。
//
// 闭环形状：
//   pledge settle(fulfilled/broken) → taskFeedback → 教训候选（pending 池）
//   skill 执行(failure) → skillLesson → 修正建议候选（待人工/LLM 拟稿）
//   人/LLM 确认 → 落账（skill 新版本 / abstractions 行）→ 下次同类任务先查教训
//
// 读侧：lessonForTask 把「该记住的教训」摆到台面上——任务开工前的简报素材。

export const LESSON_KINDS = ['task-feedback', 'skill-lesson'];

/** 教训重要度缺省：教训比普通事实高半档（它直接影响下次同类任务）。 */
export const DEFAULT_LESSON_IMPORTANCE = 70;

const clip = (v, max = 40) => {
    const s = String(v ?? '');
    return s.length <= max ? s : `${s.slice(0, max)}…`;
};

/**
 * 一条承诺结算后，值不值得沉淀成教训（代码判定）。
 *
 * 口径：**broken（违约）永远值得**——欠的账没还上，原因必须留痕；
 * fulfilled 里**超期才兑现**（settledTurn > dueTurn）也值得——「答应了没按时」
 * 是下次排期的直接输入；提前或准时的 fulfilled 不沉淀（成功且守时没有教训）。
 *
 * @param pledge 结算后的单条承诺行（status 已是 fulfilled/broken）
 * @returns {worthy, reason}
 */
export function lessonWorthy(pledge) {
    const p = pledge ?? {};
    if (p.status === 'broken') {
        return { worthy: true, reason: `承诺 ${p.id} 违约（${p.settledTurn} 轮结算）——教训优先：知道这条路不通比记住一次成功更有复利` };
    }
    if (p.status === 'fulfilled' && Number.isInteger(p.dueTurn) && Number.isInteger(p.settledTurn) && p.settledTurn > p.dueTurn) {
        return { worthy: true, reason: `承诺 ${p.id} 超期兑现（第${p.settledTurn}轮 > 到期${p.dueTurn}轮）——下次排期要算上它` };
    }
    return { worthy: false, reason: p.status === 'fulfilled' ? '准时兑现，无教训可沉淀' : '未结算，无教训可沉淀' };
}

/**
 * 把一条结算的承诺变成教训候选（一等候选形状，交候选池通道）。
 *
 * @param pledges 完整台账（含子任务）
 * @param settledId 刚结算的承诺 id
 * @param ctx {turn, now, by}
 * @returns {lesson: object|null, worthy: boolean, reason: string}
 *   lesson = addCandidates 可接受的候选（kind=fact，entity=「教训」，
 *   evidence.quote = 结算注记或状态描述——由调用方保证来源已在索引；
 *   没有可引用的原文时 quote 走 asserted 豁免，但**教训行在候选池必须人确认**，
 *   与「自动抽取只进 pending」同一纪律）。
 */
export function taskFeedback(pledges, settledId, { turn, now, by = 'agent' } = {}) {
    if (!Array.isArray(pledges)) throw new Error('pledges 必须是数组');
    if (typeof settledId !== 'string' || settledId.trim() === '') throw new Error('settledId 必填（刚结算的承诺 id）');
    if (!Number.isInteger(turn) || turn < 1) throw new Error('turn 必须是正整数');
    if (typeof now !== 'string' || now === '') throw new Error('now 必填（ISO 时间戳）');
    const p = pledges.find((x) => x?.id === settledId);
    if (p === undefined) throw new Error(`承诺不存在：${settledId}`);
    const gate = lessonWorthy(p);
    if (!gate.worthy) return { lesson: null, worthy: false, reason: gate.reason };

    // 违约时把子任务的阻塞点摘出来（代码算，不靠模型总结）
    const subs = pledges.filter((s) => s.parentId === p.id);
    const blocked = subs.filter((s) => s.status === 'broken' || (s.status === 'open' && Number.isInteger(s.dueTurn) && turn > s.dueTurn));
    const detail = p.status === 'broken'
        ? (blocked.length > 0 ? `（阻塞子任务：${blocked.map((s) => `${s.id}${s.status === 'broken' ? '违约' : '超期'}`).join('、')}）` : '')
        : `（超期 ${turn - p.dueTurn} 轮）`;
    // 父任务目标写进教训 value（同类任务开工前按目标查教训才能命中——
    // 教训挂在「步骤」上，检索词却是「任务」，不桥接起来就查不到）
    const parent = p.parentId ? pledges.find((x) => x.id === p.parentId) : null;
    const taskCtx = parent ? `${parent.action}（${parent.id}）` : p.subject;
    const note = String(p.note ?? '').trim() !== '' ? String(p.note).trim() : null; // 结算注记 = 失败原因，进教训正文
    // quote 必须 ≥4 字（证据闸最低线，与 normalizeProposal 同口径）：结算注记太短/缺失时
    // 用「结算事件行」兜底——它永远 ≥12 字，且与索引里落的原文一致（dsh 侧按 lesson.quote 索引）
    const fallbackQuote = `${p.id} ${p.subject}「${p.action}」在第${p.settledTurn ?? p.turn ?? '?'}轮结算为 ${p.status}${detail}`;
    const noteOnly = String(p.note ?? '').trim();
    const quote = noteOnly.length >= 4 ? noteOnly : fallbackQuote;
    const lesson = {
        kind: 'fact',
        entity: '教训',
        key: p.status === 'broken' ? `违约·${p.id}` : `超期·${p.id}`,
        value: clip(`${taskCtx}·${p.subject}「${p.action}」${p.status === 'broken' ? '未兑现' : `第${p.settledTurn}轮才兑现`}${detail}${note ? `：${note}` : ''}`, 60),
        source: by,
        quote,
        importance: DEFAULT_LESSON_IMPORTANCE,
        covers: p.rowId !== undefined ? [p.rowId] : [], // 教训挂结算行本身做前提（rowId 引用；无 rowId 的旧行不给 covers）
        // 证据自引显形（v0.27.0）：quote 是系统当场生成的结算事件行/结算注记，
        // 「逐字回核」核的是自己刚写进索引的字符串——这是自引证据，不是当事人原文。
        // 候选池必须人确认才有裁决力，note 里把这一点写明，不让证据闸给这批候选虚增可信度。
        note: `任务反馈（${gate.reason}）——自动沉淀，确认后才落账；quote 为系统生成的结算事件行，非当事人原文（自引证据，采纳与否由人裁决）`,
    };
    return { lesson, worthy: true, reason: gate.reason };
}

/**
 * 一次失败的技能执行 → 修正建议候选。
 *
 * 代码只做两件事：识别「这个技能最近失败了 N 次」（统计，零模型），
 * 生成一条「该技能需要修正」的教训候选 + consolidateSkillLesson 的拟稿输入。
 * **修正本身（新步骤）不猜**——失败原因只有执行人知道，候选只把「它坏了」
 * 显形，怎么修交给人或 LLM 拟稿（draftAbstractions 通道）。
 *
 * @param skills 技能行日志
 * @param name   技能名
 * @param ctx {turn, now, window?: 看最近几次执行（默认 3）}
 * @returns {lesson: object|null, failures: Array, reason: string}
 */
export function skillLesson(skills, name, { turn, now, window = 3 } = {}) {
    const list = (Array.isArray(skills) ? skills : []).filter((s) => s && s.name === name && Number.isInteger(s.turn));
    if (list.length === 0) return { lesson: null, failures: [], reason: `技能 ${name} 没有执行记录` };
    const recent = [...list].sort((a, b) => b.turn - a.turn).slice(0, Math.max(1, Number(window) || 3));
    const failures = recent.filter((s) => s.outcome === 'failure');
    if (failures.length === 0) return { lesson: null, failures, reason: `技能 ${name} 最近 ${recent.length} 次全部成功，无教训可沉淀` };
    const last = failures[0];
    const lesson = {
        kind: 'fact',
        entity: '教训',
        key: `技能失败·${name}`,
        value: clip(`「${name}」最近 ${recent.length} 次执行失败 ${failures.length} 次${last.note ? `：${last.note}` : ''}——下次执行前先复核步骤与前提`, 60),
        source: 'agent',
        quote: clip(`「${name}」最近 ${recent.length} 次执行失败 ${failures.length} 次——下次先复核步骤与前提`, 60),
        importance: DEFAULT_LESSON_IMPORTANCE,
        // 证据自引显形（v0.27.0）：quote 是系统生成的失败事件描述，非当事人原文
        note: `技能失败沉淀（第${last.turn}轮 outcome=failure）——自动候选，确认后才落账；quote 为系统生成的失败事件描述，非当事人原文（自引证据，采纳与否由人裁决）`,
    };
    return {
        lesson,
        failures: failures.map((s) => ({ id: s.id, turn: s.turn, note: s.note, preconditions: s.preconditions })),
        reason: `技能 ${name} 最近 ${recent.length} 次中失败 ${failures.length} 次——该技能需要修正`,
    };
}

/**
 * 开工前查教训（读侧）：任务/技能名相关的未消化教训。
 * @param lessons 教训账本行（facts 里 entity=教训 的行）
 * @param query  任务关键词或技能名
 * @returns 相关教训（最新优先，limit 条）
 */
export function lessonForTask(lessons, query, { limit = 3 } = {}) {
    const q = String(query ?? '').trim().toLowerCase();
    if (q === '') return [];
    const rows = (Array.isArray(lessons) ? lessons : [])
        .filter((l) => l && String(l.entity ?? '') === '教训' && Number.isInteger(l.turn))
        .filter((l) => `${l.key} ${l.value}`.toLowerCase().includes(q))
        .sort((a, b) => b.turn - a.turn)
        .slice(0, Math.max(1, Number(limit) || 3));
    return rows.map((l) => ({ key: l.key, value: l.value, turn: l.turn, rowId: l.rowId ?? null }));
}
