// lib/redact.js — 敏感信息脱敏（纯函数）。
//
// 为什么：证据闸要求「逐字原文」入库，原文里夹带的密钥/token/身份证/手机号
// 会原样进 sqlite，再被 brief/recall 注入回模型上下文（读侧无闸=凭据回显）。
// 写侧一次脱敏、库内即干净，读侧零成本。竞品 prime-memory / 灵枢 均默认开脱敏，
// 对齐：密钥/token 类 8 形态 + 中国身份证 18 位 + 手机号 11 位。
//
// 红线：纯函数、零依赖、只替换**注入/存储副本**，不改账本正文语义
// （脱敏是安全卫生，不是证据语义——被脱掉的本来就是凭据，非「事实」）。

const RULES = [
    // PEM 密钥块（----BEGIN ... KEY---- 到 ----END ... KEY---- 整段）
    { re: /-----BEGIN [A-Z ]*PRIVATE KEY----[\s\S]*?-----END [A-Z ]*PRIVATE KEY----/g, tag: 'PEM_KEY' },
    // Bearer / Authorization 头
    { re: /(Bearer|Authorization)[ \t]+[A-Za-z0-9\-._~+/]+=*/gi, tag: 'BEARER' },
    // 厂商 API key 字面（sk- / xoxb- / AKIA 等前缀）
    { re: /\b(?:sk|sk-live|sk-test|pk|AKIA|ASIA|xox[bpsra]-|ghp_|gho_|github_pat_|AIza|hf_|sk-ant-)[A-Za-z0-9\-_]{16,}\b/g, tag: 'API_KEY' },
    // 通用 token / secret / 密钥 标签: 值 形态
    { re: /\b(token|secret|apikey|api_key|access_key|password|passwd|pwd|credential|client_secret)\b[ \t]*[:=][ \t]*[A-Za-z0-9\-._~+/=]{8,}/gi, tag: 'SECRET' },
    // 邮箱
    { re: /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, tag: 'EMAIL' },
    // 中国身份证 18 位
    { re: /\b\d{6}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b/g, tag: 'ID_CARD' },
    // 中国手机号 11 位（1[3-9] 开头）
    { re: /\b1[3-9]\d{9}\b/g, tag: 'PHONE' },
];

/**
 * 脱敏文本。命中任意规则 → 整条用 `[REDACTED:<TAG>]` 占位替换（保留「这里有过一条」的信号，
 * 不静默吞掉——对齐灵枢 redactKeepPlaceholders 的诚实边界）。
 * @param {string} text
 * @returns {string}
 */
export function redactSecrets(text) {
    let out = String(text ?? '');
    for (const { re, tag } of RULES) {
        out = out.replace(re, `[REDACTED:${tag}]`);
    }
    return out;
}

/** 脱敏结果是否命中过（调用方统计用，不进上下文）。 */
export function isRedacted(text, redacted) {
    return redacted !== text;
}
