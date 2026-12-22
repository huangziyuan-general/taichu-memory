// 太初记忆 · 自动召回（hook 级注入）
//
// 为什么需要它：市场主流程已经变了——「模型决定要不要查」改成「宿主每轮自动注入」。
// 但自动注入的风险也很清楚：上下文被灌脏、预算是无底洞、注入内容看起来像事实却没证据。
// 所以这里只做三件受控的事：
//
//   1. 触发口径：只对**真人输入**（source.kind === 'user'）的 user/message 触发，
//      工具注入、调度注入不触发——否则工具回包里的文字会被当成问题反复检索。
//   2. 一次性检索：一条用户消息只检索一次（promise 缓存），后续同一轮的多次
//      prompt 组装复用结果，不产生重复查询与重复账单。
//   3. 预算封顶：注入段落有字符帽，截断时明说截断，不假装全量。
//
// 注入点选 system-prompt/assemble 的 contexts（与官方 working-directory 插件同一机制：
// 动态模型上下文物化成 user-role 快照），而不是 agent/pre-step 改消息——后者改的是
// 对话结构，风险大；前者是宿主为「这一轮该知道什么」预留的位置。
//
// 失败隔离：任何异常都降级成「不注入」，绝不因为记忆插件把用户的对话弄挂。

/** 注入到 model 上下文里的条目名（同一会话内稳定，宿主按名字做快照替换而不是重复追加）。 */
export const AUTO_RECALL_CONTEXT_NAME = 'taichu-memory:auto-recall';
/** 段落抬头——让模型一眼看出这是自动注入、不是用户说的话。 */
export const AUTO_RECALL_HEADER = '【太初自动召回 · 与当前请求相关】';
export const AUTO_RECALL_FOOTER = '（自动检索注入，只作线索：引用事实前仍用 taichu_recall / taichu_brief 核对出处与时点。）';

/** 一条 user/message 的正文（拼 text block；非文本块忽略）。 */
export function userTextOf(message) {
    const content = Array.isArray(message?.content) ? message.content : [];
    return content
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n')
        .trim();
}

/** 只认真人输入：工具/调度注入的 user 角色消息不触发自动召回。 */
export function isUserAuthored(message) {
    return message?.role === 'user' && message?.source?.kind === 'user';
}

/** 单条命中渲染成一行：出处 + 相似度 + 截断正文。 */
export function formatAutoRecallHit(hit, { snippetChars = 120 } = {}) {
    const source = hit?.source ?? '未知来源';
    const anchor = hit?.anchor ?? '';
    const seq = hit?.seq ?? '';
    const sim = Number.isFinite(hit?.hitRatio) ? `（相关 ${(hit.hitRatio * 100).toFixed(0)}%）` : '';
    const raw = String(hit?.snippet ?? hit?.text ?? '').replace(/\s+/g, ' ').trim();
    const snippet = raw.length > snippetChars ? `${raw.slice(0, snippetChars)}…` : raw;
    return `- ${source}${anchor !== '' ? `#${anchor}` : ''}:${seq}${sim} ${snippet}`;
}

/**
 * 渲染自动召回段落。
 * @param hits 检索命中数组（按相关度）
 * @param options.budgetChars 整段字符帽（含提示语）
 * @returns 空串表示「没有可注入的内容」——调用方据此不注入，而不是注入空标题
 */
export function renderAutoRecallSection(hits, { budgetChars = 800 } = {}) {
    const textOf = (h) => (typeof h?.snippet === 'string' ? h.snippet : typeof h?.text === 'string' ? h.text : '');
    const list = Array.isArray(hits) ? hits.filter((h) => textOf(h).trim() !== '') : [];
    if (list.length === 0) return '';
    const head = `${AUTO_RECALL_HEADER}\n`;
    const tail = `\n${AUTO_RECALL_FOOTER}`;
    let body = '';
    let included = 0;
    for (const hit of list) {
        const line = `${formatAutoRecallHit(hit)}\n`;
        // 预留 tail 的长度：不要为了塞第一条把提示语挤掉
        if ((head + body + line + tail).length > budgetChars) break;
        body += line;
        included += 1;
    }
    if (included === 0) {
        // 单条都塞不下：给一条「有命中但超预算」的诚实提示，别静默
        const note = `${head}（有 ${list.length} 条命中，但均超出 ${budgetChars} 字符预算，未注入正文；需要时用 taichu_recall 显式检索。）`;
        return note.length <= budgetChars ? note : '';
    }
    const truncated = included < list.length ? `\n（共 ${list.length} 条命中，按预算只注入前 ${included} 条。）` : '';
    return head + body + truncated + tail;
}

/**
 * 把整段注入到一次 assembly 的 contexts 里（同名覆盖文本，不重复追加）。
 * @returns true 表示写入了
 */
export function upsertAssembledContext(assembly, name, text) {
    const contexts = assembly?.contexts;
    if (!Array.isArray(contexts) || typeof text !== 'string' || text.trim() === '') return false;
    const found = contexts.find((entry) => entry && entry.name === name);
    if (found) {
        found.text = text;
        if (found.interpolate !== false) found.interpolate = false;
        return true;
    }
    contexts.unshift({ name, text, interpolate: false });
    return true;
}

/**
 * 自动召回状态机：每条用户消息一次检索，同一轮复用。
 *
 * 不做的事（刻意）：不摘取「上一次注入过什么」来做对话摘要——那是宿主/模型的事；
 * 这里只当用户说了新话，就给这一轮准备一次与它相关的召回。
 */
export class AutoRecallState {
    constructor({ recallFor, budgetChars = 800, maxSessions = 200, minChars = 2, record = null } = {}) {
        if (typeof recallFor !== 'function') throw new Error('AutoRecallState 需要 recallFor(text) 函数');
        this.recallFor = recallFor;
        this.budgetChars = budgetChars;
        this.maxSessions = maxSessions;
        this.minChars = minChars;
        // 轮迹落账回调（v0.27.0，可选）：每条足迹（含零命中）交给宿主写 activity 账本。
        // 本模块保持纯内存零 io——落不落、怎么落，归调用方（dsh-entry 的 recordActivity）。
        // 回调抛错/拒绝由这里兜住（fire-and-forget），绝不影响注入路径。
        this.record = typeof record === 'function' ? record : null;
        this.sessions = new Map(); // sessionId -> { messageId, text, promise, section, error }
        // 注入足迹：纯内存环形缓冲（零写账本），供面板展示「本轮召回注入了什么」。
        // 自动化必须可解释——用户要能看见系统到底往模型里塞了哪些记忆。
        this.footprints = [];
        this.maxFootprints = 40;
    }

    /** 最近若干轮注入足迹（新→旧）；只读，不写账本。 */
    trace() {
        return this.footprints.map((f) => ({ ...f, sources: [...f.sources] }));
    }

    /** 观察一条消息；真人 user/message 触发一次检索（返回 entry 便于测试）。 */
    observe(sessionId, message) {
        if (!isUserAuthored(message)) return null;
        const text = userTextOf(message);
        if (text.length < this.minChars) return null;
        const entry = { messageId: message.id, text, promise: null, section: '', error: null };
        this.sessions.set(sessionId, entry);
        entry.promise = Promise.resolve()
            .then(() => this.recallFor(text))
            .then((hits) => {
                entry.section = renderAutoRecallSection(hits, { budgetChars: this.budgetChars });
                // 记一条可见足迹（v0.26.1）：**零命中也要记**——否则面板看到的是「还没跑过」，
                // 而不是「跑过、没命中」，用户分不清是 hook 没工作还是确实没有相关记忆。
                const sources = (Array.isArray(hits) ? hits : [])
                    .filter((h) => typeof h?.snippet === 'string' ? h.snippet.trim() !== '' : String(h?.text ?? '').trim() !== '')
                    .slice(0, 12)
                    .map((h) => `${h.source ?? '未知来源'}${h.anchor !== '' && h.anchor != null ? `#${h.anchor}` : ''}`);
                this.footprints.unshift({
                    session: sessionId, messageId: message.id ?? null,
                    query: entry.text.slice(0, 60),
                    n: sources.length, sources, injected: entry.section !== '', at: Date.now(),
                });
                if (this.footprints.length > this.maxFootprints) this.footprints.length = this.maxFootprints;
                // 轮迹落账（v0.27.0）：内存足迹是易失的（重启即丢、上限 40 条），落盘一份
                // 才有完整 attempts 分母。fire-and-forget，失败不影响注入。
                if (this.record !== null) {
                    try {
                        const r = this.record({ session: sessionId, messageId: message.id ?? null, query: entry.text.slice(0, 60), n: sources.length, sources, injected: entry.section !== '', at: this.footprints[0].at });
                        if (r !== null && typeof r === 'object' && typeof r.catch === 'function') r.catch(() => {});
                    } catch { /* 落账失败不进对话路径 */ }
                }
                return entry.section;
            })
            .catch((err) => {
                entry.error = err;
                entry.section = '';
                return '';
            });
        this.trim();
        return entry;
    }

    /** 等这一轮（该会话最新用户消息）的注入段落；没有就返回空串。 */
    async sectionFor(sessionId) {
        const entry = this.sessions.get(sessionId);
        if (!entry) return '';
        return entry.promise;
    }

    peek(sessionId) {
        return this.sessions.get(sessionId)?.section ?? '';
    }

    lastMessageId(sessionId) {
        return this.sessions.get(sessionId)?.messageId ?? null;
    }

    forget(sessionId) {
        this.sessions.delete(sessionId);
    }

    trim() {
        while (this.sessions.size > this.maxSessions) {
            this.sessions.delete(this.sessions.keys().next().value);
        }
    }
}