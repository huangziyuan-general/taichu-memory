// lib/import.js — 外部记忆系统导入（迁移通道：Mem0 / 任意 JSON 行日志 → 太初账本）。
//
// 为什么：市场方案（Cognee 的 COGX 导入格式、各家迁移工具）都把「从旧记忆系统搬进来」
// 当成迁移入口。太初的纪律不同——**导入不是免检通道**：
//
//   ① **导入行 = 候选，不是事实**：外部系统抽出的事实直接进太初 facts 账本 = 把别人
//      的黑箱蒸馏结果洗成自己的证据。红线是「每条写入必须带证据」，所以导入统一走
//      **候选池 + 人确认**（与 auto-propose 同一通道）：导入生成 pending 候选，
//      accept 才落账（accept 仍过证据闸——外部引文必须能在「导入原文库」里逐字回核）。
//   ② **导入原文也要进索引**：外部事实的 quote 必须指回可核验的原文——导入时把
//      来源块写进 taichu_index（source=import:<provider>），证据闸才有原文可比；
//      没原文的（纯蒸馏产物）标记 `unverified`，accept 前必须人工补证据或走 asserted
//      （asserted 默认禁用——裁决权在人）。
//   ③ **时钟通道**：导入行不伪造「第 N 轮说过的」——turn 由调用方给（缺省 = 当前
//      lastTurn+1，补录新锚点，不伪造历史），backfilled 标记照打。
//   ④ 纯函数零 io：本模块只做「外部形状 → 太初候选形状」的转换 + 校验，
//      落盘/锁/时钟归调用方（store.js + dsh-entry 纪律不变）。
//
// 支持形状：
//   · 通用 JSON 行日志（{items:[{entity,key,value,evidence?|quote?,source?}]}）
//   · Mem0 记忆（{id, text, data?} → 候选，text 当 value，需人工补 entity/key 或走 asserted）

const clip = (v, max = 40) => {
    const s = String(v ?? '');
    return s.length <= max ? s : `${s.slice(0, max)}…`;
};

/**
 * 通用导入：外部事实行 → 太初候选（pending，交 addCandidates 走证据闸通道）。
 *
 * @param p {items, provider, source}
 *   items = [{entity?, key?, value?, quote?|text?, evidenceSource?}]
 *   provider = 来源系统名（进候选 note，审计用）
 *   source = 导入原文库键（证据闸按它回核；调用方须先把原文 upsert 进索引）
 * @returns {candidates, unverifiable: string[], rejected: string[]}
 *   candidates = addCandidates 可接受的候选数组；
 *   unverifiable = 没有可回核引文的行（纯蒸馏产物，accept 前须补证据或走人工裁决）；
 *   rejected = 形状不合法的行（缺 value / 非对象，不猜、直接报）。
 */
export function importFacts({ items, provider = 'external', source = '' } = {}) {
    if (!Array.isArray(items)) throw new Error('items 必须是数组');
    if (typeof source !== 'string' || source.trim() === '') throw new Error('source 必填（导入原文库键，证据闸按它回核引文）');
    const candidates = [];
    const unverifiable = [];
    const rejected = [];
    for (let i = 0; i < items.length; i += 1) {
        const it = items[i];
        if (it === null || typeof it !== 'object' || Array.isArray(it)) { rejected.push(`items[${i}] 不是对象`); continue; }
        const value = String(it.value ?? it.text ?? '').trim();
        if (value === '') { rejected.push(`items[${i}] 缺 value/text`); continue; }
        const quote = String(it.quote ?? it.evidence?.quote ?? '').trim();
        const evidenceSource = String(it.evidenceSource ?? source).trim();
        const entity = String(it.entity ?? '').trim();
        const key = String(it.key ?? '').trim();
        if (entity === '' || key === '') {
            // 外部系统没给实体/键：不猜（与 auto-propose 的 inferEntity 不同——
            // 导入的是别人的结论，实体归属只有人知道），进 unverifiable 由人补
            unverifiable.push(`items[${i}]：缺 entity/key（「${clip(value, 20)}」）——导入不猜实体，人工补全`);
            continue;
        }
        candidates.push({
            kind: 'fact',
            entity, key, value,
            source: evidenceSource,
            quote: quote !== '' ? quote : value, // 无引文时用 value 占位（accept 时证据闸会如实报「引文未回核」）
            origin: 'import', // 来源通道维度：外部系统导入（与 user/agent 正交，审计「谁写的」）
            note: `导入自 ${provider}（原文库 ${evidenceSource}，确认后才落账）`,
        });
        if (quote === '') unverifiable.push(`items[${i}]（${entity}·${key}）：外部无引文，accept 前须人工补证据或走 asserted 裁决`);
    }
    return { candidates, unverifiable, rejected };
}

/**
 * Mem0 形状导入：{id, text, metadata?} → 太初候选（Mem0 是 LLM 蒸馏产物，
 * 没有可回核引文，所以全部进 unverifiable——导入不背书别人的蒸馏，人确认时才落账）。
 */
export function importMem0({ memories, provider = 'mem0', source = '' } = {}) {
    const items = (Array.isArray(memories) ? memories : []).map((m) => ({
        entity: String(m?.metadata?.entity ?? m?.user_id ?? '').trim(),
        key: String(m?.metadata?.type ?? 'memory').trim() || 'memory',
        value: String(m?.text ?? '').trim(),
    }));
    return importFacts({ items, provider, source });
}

/** 导入行时钟口径：turn 缺省 = 补录新锚点（lastTurn+1），不伪造「当时说过」。 */
export function importTurn(input, lastTurn) {
    if (Number.isInteger(input.turn) && input.turn >= 1) return input.turn;
    return Number.isInteger(lastTurn) ? lastTurn + 1 : 1;
}
