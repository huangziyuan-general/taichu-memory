// 太初记忆 · 自动抽取候选（会话收尾那一环）
//
// 为什么需要它：候选池已经建好（lib/candidates.js），但「谁来抽」还是靠模型自觉——
// 模型忘记调 propose，会话里说过的「以后一律用 pnpm」就永远进不了账。市场结论也很一致：
// 「模型自觉落账」是不可靠的，宿主得替它把可疑句子捞出来。
//
// 所以这里做**确定性**的抽取（零模型、零 token）：
//   用户消息里带「记住 / 以后 / 约定 / 别再用 / 一律」这类指令句
//   → 切成句、按触发词筛、推断实体与键
//   → 生成候选（每条带 quote 原句）
//   → 由宿主侧（lib/dsh-entry.js 的 hook）把消息原文写进索引并过证据闸，进 pending 池
//
// 边界（同样是底线）：
//   · 只处理**真人输入**（调用方用 isUserAuthored 过滤），工具注入不触发；
//   · 只进 pending 候选池——不落账、不进召回、不进简报，用户 accept 才生效；
//   · 抽不准宁可不抽：触发词不命中、句子太短、疑问句（除了「记住…吗」）都不进。

import { userTextOf, isUserAuthored } from './auto-recall.js';

/** 自动抽取的候选统一落在这个来源名下（与消息原文同源，证据闸可核验）。 */
export const AUTO_PROPOSE_SOURCE = '会话';

/** 触发词：命中一个就算「像记忆指令」的句子。 */
export const PROPOSE_CUES = [
    '记住', '记一下', '以后', '今后', '从今往后', '下次', '约定', '规矩',
    '偏好', '别再', '不要再用', '不要再', '一律', '统一用', '默认用',
    '改成', '改用', '切换到', '部署在', '原则', '规范',
];

/** 句末标点切句（中文/英文/换行），保留原文用词。 */
export function splitSentences(text) {
    return String(text ?? '')
        .split(/[。！？!?\n]+/u)
        .map((s) => s.trim())
        .filter((s) => s !== '');
}

/** 持久事实的「人称 + 情态」标记：用户随口说的偏好/约束/决定，多数不带「记住」二字。 */
const BROAD_PERSON = /(?:我|我们|咱们)/u;
const BROAD_MODAL = /(?:以后|今后|将来|下次|默认|习惯|偏好|要求|决定|必须|不要|不能|别再|一律|统一|约定|规矩|规则|原则|规范|改成|改用|切到)/u;

/**
 * 这一句像不像「值得长期记住的世界状态」？宽口径（autoProposeScope=broad）。
 *
 * 为什么要有它：真机上用户不会说「记住：以后一律用 pnpm」，多数时候是
 * 「我习惯用 pnpm 装依赖」这种平铺直叙——只认触发词的 cue 口径会漏掉九成。
 * 宽口径放宽到「第一人称 + 情态词」，仍然坚持三条红线：
 *   · 疑问句不收（问句是问题，不是状态）；
 *   · 对模型下任务的句子（带工具名/参数/编号步骤）不收；
 *   · 只进 pending 候选池，用户确认才落账——放宽的是「捞」，不是「记」。
 */
export function looksDurableStatement(sentence) {
    const s = String(sentence ?? '').trim();
    if (s.length < 6 || s.length > 120) return false;
    if (/[?？]$/u.test(s)) return false;
    if (/taichu_|drama_|novel_|xuanji_|voice_|①|②|③|docs=|--\w+=/u.test(s)) return false;
    if (!BROAD_PERSON.test(s)) return false;
    return BROAD_MODAL.test(s);
}

/**
 * 这一句像记忆指令吗？
 * 规则：6–120 字、命触发词；疑问句一律排除（「以后怎么办？」不是记忆，是问题）。
 */
export function looksMemoryWorthy(sentence) {
    const s = String(sentence ?? '').trim();
    // 上限 90 字：再长的句子多半是「把整段指令当成偏好」的误抽（真机 C1-1 就是这么来的）
    if (s.length < 6 || s.length > 90) return false;
    if (!PROPOSE_CUES.some((cue) => s.includes(cue))) return false;
    if (/[?？]$/u.test(s)) return false;
    // 给模型下指令的句子不是「用户的记忆」：带工具名/编号步骤/参数装载的整段指令跳过
    // （真机 C1-1 事故：一条 test prompt 被抽成「用户·流程」）。
    if (/taichu_|①|②|③|docs=|调用/u.test(s)) return false;
    return true;
}

/** 实体推断：按人称/主语落到一个稳定实体名，宁可粗也不要乱拆。 */
export function inferEntity(sentence) {
    const s = String(sentence ?? '');
    if (/我们|咱们|团队|公司|项目组|部门/u.test(s)) return '团队';
    if (/客户|甲方/u.test(s)) return '客户';
    if (/系统|平台|服务|集群/u.test(s)) return '系统';
    return '用户';
}

/** 键推断：命中已知话题就用稳定键，否则落「约定」。 */
export function inferKey(sentence) {
    const s = String(sentence ?? '');
    const rules = [
        [/部署|环境/u, '部署环境'],
        [/时区|时间/u, '时区'],
        [/命名|前缀|规范/u, '命名约定'],
        [/命令|脚本/u, '命令'],
        [/凭据|密码|密钥|token/iu, '凭据'],
        [/语气|风格|文风|口吻/u, '风格'],
        [/语言|用中文|用英文|英文|中文/u, '语言'],
        [/流程|发布|测试/u, '流程'],
    ];
    for (const [re, key] of rules) if (re.test(s)) return key;
    return '约定';
}

/** 去掉句首的指令词，留下的才是「世界状态」。 */
export function stripCue(sentence) {
    // 真机教训：用户会说「另外顺便记住：以后…」，一层 replace 只剥掉最外层一个词，
    // value 里会残留「另外顺便记住：」。逐层剥，最多三轮。
    const lead = /^(?:请|麻烦|另外|顺便|还有|以及|然后|记住|记一下|记下来|注意|提醒一下|提醒|以后|今后|从今往后|下次|约定|规矩|偏好)[:：，,。\s]*/u;
    let s = String(sentence ?? '').trim();
    for (let i = 0; i < 8; i += 1) {
        const next = s.replace(lead, '').trim();
        if (next === s) break;
        s = next;
    }
    // 残留的「约定：/规矩：/偏好：」前缀也去掉
    return s.replace(/^(?:约定|规矩|偏好)[:：]\s*/u, '').trim();
}

/**
 * 从一段用户文本里抽出候选（纯函数，便于测试）。
 * @param text 用户消息正文
 * @param options.source 证据来源名（默认「会话」）
 * @param options.max 每条消息最多抽几条（默认 2，小步确认）
 * @returns 归一化前的候选数组（带 source/quote，交给 addCandidates）
 */
export function buildProposals(text, { source = AUTO_PROPOSE_SOURCE, max = 2, scope = 'cue' } = {}) {
    const candidates = [];
    const seen = new Set();
    const sentences = splitSentences(text);
    // 两轮：先捞「记住/以后」这类高置信句，再用宽口径补足到上限——
    // 一条消息里既有明确指令又有随口偏好时，不能让偏好把指令挤掉。
    for (const sentence of sentences) {
        if (!looksMemoryWorthy(sentence)) continue;
        const value = stripCue(sentence);
        if (value.length < 4 || seen.has(value)) continue;
        seen.add(value);
        candidates.push({ sentence, value });
    }
    if (scope === 'broad') {
        for (const sentence of sentences) {
            if (candidates.length >= max) break;
            if (!looksDurableStatement(sentence)) continue;
            const value = stripCue(sentence);
            if (value.length < 4 || seen.has(value)) continue;
            seen.add(value);
            candidates.push({ sentence, value });
        }
    }
    return candidates.slice(0, max).map(({ sentence, value }) => ({
        kind: 'fact',
        entity: inferEntity(sentence),
        key: inferKey(sentence),
        value,
        source,
        quote: sentence,
        note: '自动抽取（待用户确认后才进账）',
    }));
}

/**
 * 会话级状态：同一条消息只处理一次（宿主可能对同一消息多次 emit）。
 * 只记最近一条文本的指纹，内存级即可——重启后从头算也不会重复入池（addCandidates 会去重）。
 */
export class AutoProposeState {
    constructor({ maxPerMessage = 2, scope = 'cue' } = {}) {
        this.maxPerMessage = maxPerMessage;
        this.scope = scope === 'broad' ? 'broad' : 'cue';
        this.last = new Map();
    }

    /**
     * @returns 候选数组；空数组表示「这条消息没有可抽的」或「已处理过」。
     */
    forMessage(sessionId, message) {
        if (!isUserAuthored(message)) return [];
        const text = userTextOf(message);
        if (text === '') return [];
        const key = String(sessionId ?? '');
        if (this.last.get(key) === text) return [];
        this.last.set(key, text);
        return buildProposals(text, { max: this.maxPerMessage, scope: this.scope });
    }

    forget(sessionId) {
        this.last.delete(String(sessionId ?? ''));
    }
}