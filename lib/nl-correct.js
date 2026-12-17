// 太初记忆 · 自然语言纠错（v0.20.0，借鉴 memU 的 NL feedback 纠错）
//
// memU：用户用自然语言说「你记错了，X 其实应该是 Y」，系统定位对应记忆行、
// 生成纠错（supersede）。太初借这个**交互形态**，但落法守自家红线：
//
//   ① 零模型可判定：定位靠「entity + key 词法精确匹配」（不是向量模糊搜），
//     同 entity+key 多条取最新，命中不到就明说，不猜。
//   ② 写入须证据：NL 说的「应该是 Y」本身不是证据（转述），必须配一条
//     逐字引文（evidence.quote）——没引文就生成不了纠错候选，fail-loud 报缺。
//     不开放 asserted 断言（那等于绕过证据闸）。
//   ③ 不绕过候选池：纠错走 addCandidates（origin='user'、kind='fact'），
//     人 accept 时才 applyAcceptedCandidate（再过证据闸 + 冲突判定）落账。
//   ④ 审计留痕：纠错候选的 note 里固化「原值 → 新值 + 定位的账本行号」，
//     事后可追溯这次纠错纠正了哪条。
//
// 纯函数（零 I/O）：只吃账本行 + NL 意图参数，产出「可交 addCandidates 的候选
// 行 + 定位审计」，不写账本。写入是调用方（dsh-entry 的 correct 动作）的事。
import { latestFactRows } from './facts.js';

const str = (v) => (typeof v === 'string' ? v.trim() : '');

/**
 * 把一条自然语言纠错意图解析成「带证据的 fact 候选 + 定位审计」。
 *
 * @param p {
 *   facts:  当前事实账本行（latestFactRows 可吃的形状）,
 *   entity, key,    // 定位：账本一级键，词法精确（同 entity+key 多条取最新）
 *   value,          // 新值（NL 说的「应该是」）
 *   evidence,       // 逐字引文 { source, quote }——缺 quote = 转述，进不了候选池
 *   note?,          // 补充说明
 * }
 * @returns {
 *   proposal,      // 可直接交 addCandidates（origin='user'）的候选对象（ok 时合法）
 *   located,       // {entity,key,oldValue,oldTurn} —— 定位到的旧账本行（审计用）；null = 库里没有
 *   oldEqualsNew,  // 新值 == 旧值？true = 幂等（其实没改错，明说无需入池）
 *   ok,            // 是否产出了可入池的合法候选（证据+定位齐全）
 *   reason,        // 缺项 / 幂等 / 补记 的明示文案（全齐且非幂等时为 null）
 * }
 *
 * 设计取舍：
 *   · 定位不模糊——entity/key 是账本一级键，词法精确是零模型可判定的上限；
 *     命中 0 条也允许（补记一条漏记的 fact），但 reason 明说「这是补记不是纠错」。
 *   · 证据缺 quote → ok:false + reason 明说「转述不算证据，补一句来源原话」
 *     ——这就是「写入须证据」红线在 NL 纠错上的落点：自然语言是**意图**，
 *     引文才是**证据**，两者缺一不可。
 */
export function nlCorrection({ facts, entity, key, value, evidence = null, note = '' } = {}) {
    const e = str(entity);
    const k = str(key);
    const v = str(value);
    const src = str(evidence?.source);
    const quote = str(evidence?.quote);

    // ① 词法精确定位（零模型）：同 entity+key 多条取最新
    let located = null;
    let oldEqualsNew = false;
    if (e !== '' && k !== '') {
        const hit = latestFactRows(Array.isArray(facts) ? facts : []).get(`${e}\u0000${k}`);
        if (hit !== undefined) {
            located = { entity: e, key: k, oldValue: hit.f.value, oldTurn: hit.f.turn };
            oldEqualsNew = hit.f.value === v;
        }
    }

    // ② 证据 + 定位门禁（fail-loud，逐项明说缺什么）
    let ok = true;
    let reason = null;
    if (e === '' || k === '') {
        ok = false;
        reason = '缺 entity / key——纠错定位靠账本一级键词法精确匹配，写全再提';
    } else if (v === '') {
        ok = false;
        reason = '缺 value——你说的「应该是 Y」没给新值';
    } else if (src === '') {
        ok = false;
        reason = '缺 evidence.source——说清新值从哪段原文来的（会话 id / 文档名）';
    } else if (quote.length < 4) {
        ok = false;
        reason = '缺逐字引文 evidence.quote（至少 4 字）——你描述的「应该是 Y」是转述，不算证据；补一句来源里的原话再提';
    } else if (oldEqualsNew) {
        reason = `「${e}.${k}」当前已是「${v}」——你记的就是对的，无需纠错`;
    } else if (located === null) {
        reason = `库里没有「${e}.${k}」——这条是补记一条漏记的 fact（仍带证据入池，人确认后再落账）`;
    }

    // ③ 候选（origin='user' 走人工确认通道；审计注记固化 原值→新值 + 定位行号）
    const audit = located
        ? `纠错：${e}.${k} 原值「${located.oldValue}」（第${located.oldTurn}轮）→「${v}」`
        : `补记：${e}.${k} =「${v}」`;
    const proposal = {
        kind: 'fact',
        entity: e,
        key: k,
        value: v,
        origin: 'user',
        evidence: { source: src, quote },
        note: [note, audit].filter(Boolean).join('；'),
    };

    return { proposal, located, oldEqualsNew, ok, reason };
}

/**
 * 批量：把多条 NL 纠错意图解析成候选 + 定位审计。
 * @param items [{entity, key, value, evidence, note?}]
 * @param facts 当前事实账本行
 * @returns { proposals: 可交 addCandidates 的候选, audits: [{entity,key,ok,reason,located,oldEqualsNew}], skipped }
 *   skipped 是「新旧同值（幂等）」条数——如实上报，不静默吞（库没改错就不入池）。
 */
export function nlCorrections(items, facts) {
    const proposals = [];
    const audits = [];
    let skipped = 0;
    for (const it of Array.isArray(items) ? items : []) {
        const r = nlCorrection({ facts, ...it });
        audits.push({
            entity: str(it?.entity),
            key: str(it?.key ?? ''),
            ok: r.ok,
            reason: r.reason,
            located: r.located,
            oldEqualsNew: r.oldEqualsNew,
        });
        if (r.ok && !r.oldEqualsNew) proposals.push(r.proposal);
        else skipped += 1;
    }
    return { proposals, audits, skipped };
}
