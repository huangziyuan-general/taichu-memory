// lib/pii-gate.js — Memory Defense：写入前防线（纯规则、零模型、零依赖）。
//
// 为什么：太初的遗忘通道（revoke/redact/purge）是**事后**擦除——秘密一旦进账本，
// 就算删了也留在撤销审计里。写入前防线把最高危的内容拦在进账本之前：
// 密钥、私钥、手机号、证件号这些「进去就洗不干净」的东西，进库前先扫。
//
// 与 redact.js 的分工：redact.js 是给**注入段**做展示脱敏（防上下文泄露），
// 本模块是**写入闸**（防秘密进账本）——一个管出口一个管入口。
//
// 纪律（与证据闸同一哲学）：
//   ① 纯规则零模型：一张**手工策展**的高危模式表（正则），判定确定、可复现、零 token；
//   ② 三态口径：off（默认，行为与 0.15.0 完全一致）/ redact（命中换占位符，入库但脱敏）
//      / block（命中即拒收，附命中项让调用方自己决定）——policy 由调用方选，不静默；
//   ③ 只扫不改语义：redact 模式把命中片段替换成 [REDACTED:<pattern>]，
//      原文一字不留（不截半、不掩码——掩码可被还原）；
//   ④ 宁可多报：误报一行进候选池由人看，漏报一条密钥进账本就洗不掉了
//      （与「删账比错删更贵」同一权衡，方向一致）。
//
// 模式表刻意保守：只收「进了账本就真危险」的高危项（密钥/私钥/口令类/证件号/手机号/
// 邮箱），不收「一般敏感但不致命」的（姓名、城市、公司名）——误报面太大反而没人敢开。

/** 高危模式表（名称进占位符与审计，正则捕获组即命中内容）。 */
export const PII_PATTERNS = [
    // ── 密钥 / 令牌 ──────────────────────────────────────────────
    { name: 'github_token', re: /\bgh[pousr]_[A-Za-z0-9]{16,255}\b/g },
    { name: 'github_pat', re: /\bgithub_pat_[A-Za-z0-9_]{20,255}\b/g },
    { name: 'openai_key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
    { name: 'aws_access_key', re: /\bAKIA[0-9A-Z]{16}\b/g },
    { name: 'private_key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
    { name: 'ssh_key', re: /\bssh-(rsa|ed25519|ecdsa)[A-Za-z0-9+/=]{20,}\b/g },
    { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
    { name: 'slack_token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
    { name: 'telegram_token', re: /\b\d{8,10}:AA[A-Za-z0-9_-]{30,}\b/g },
    { name: 'stripe_key', re: /\b(rk|sk|pk)_(test|live)_[A-Za-z0-9]{20,}\b/g },
    { name: 'npm_token', re: /\bnpm_[A-Za-z0-9]{20,}\b/g },
    // ── 口令 / 凭据赋值（高熵值才报，普通密码词不报——防误报）────────────────
    { name: 'password_assign', re: /\b(password|passwd|pwd|pw|secret|token|api_?key|apikey|credential|access_?key)\b\s*[:=]\s*['""]?([A-Za-z0-9+/=._-]{12,})/gi },
    // ── 个人证件 / 联系方式 ──────────────────────────────────────
    { name: 'cn_id_card', re: /\b[1-9]\d{5}(19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b/g },
    { name: 'cn_phone', re: /(?<!\d)1[3-9]\d{9}(?!\d)/g },
    { name: 'email', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
    { name: 'bank_card', re: /(?<!\d)\d{16,19}(?!\d)/g },
];

/**
 * 扫描文本，返回命中清单（不修改原文）。
 * @param text 要扫的文本（索引块原文 / 事实 value / 认知 info / 结算注记…）
 * @returns [{pattern, start, end, preview}] preview 只留首 4 字符（日志里不留全量秘密）
 */
export function scanPii(text) {
    const s = String(text ?? '');
    const hits = [];
    for (const p of PII_PATTERNS) {
        p.re.lastIndex = 0;
        let m;
        while ((m = p.re.exec(s)) !== null) {
            hits.push({ pattern: p.name, start: m.index, end: m.index + m[0].length, preview: m[0].slice(0, 4) });
            if (m.index === p.re.lastIndex) p.re.lastIndex += 1; // 零宽命中防死循环
        }
    }
    hits.sort((a, b) => a.start - b.start || b.end - a.end);
    return hits;
}

// 校验和精化层（v0.26.0，mnemon mask.go 的「patterns, checksums, no model」纪律）：
// 缺省不参与（applyPiiGate 第三参 refine=false 时本模块一行不跑，老误报面不变）。
import { refinePiiHits } from './pii-refine.js';

/**
 * 脱敏（命中清单 → 脱敏文本）：命中片段整体替换成 [REDACTED:<pattern>]
 * （后往前列，先替换不重叠区间）。重叠命中只留最外层（最晚起 + 最长），占位符不带原内容。
 * @returns {text, redacted: number}
 */
export function redactFromHits(hits, text) {
    const s = String(text ?? '');
    const list = Array.isArray(hits) ? hits : [];
    if (list.length === 0) return { text: s, redacted: 0 };
    const merged = [];
    for (const h of list) {
        const last = merged[merged.length - 1];
        if (last !== undefined && h.start < last.end) {
            if (h.end > last.end) { last.end = h.end; last.pattern = `${last.pattern}/${h.pattern}`; }
        } else {
            merged.push({ ...h });
        }
    }
    let out = '';
    let pos = 0;
    for (const h of merged) {
        out += s.slice(pos, h.start) + `[REDACTED:${h.pattern}]`;
        pos = h.end;
    }
    out += s.slice(pos);
    return { text: out, redacted: merged.length };
}

/**
 * 脱敏：命中片段整体替换成 [REDACTED:<pattern>]（后往前列，先替换不重叠区间）。
 * 重叠命中只留最外层（最晚起 + 最长），占位符不带原内容。
 * @returns {text, redacted: number}
 */
export function redactPii(text) {
    return redactFromHits(scanPii(text), text);
}

/**
 * 写入闸（policy 三态 + 可选校验和精化）。
 * @param policy 'off'（默认）| 'redact' | 'block'
 * @param p {refine?} refine=true（v0.26.0，缺省 false = 老行为一字不变）：bank_card/cn_id_card
 *   命中先过校验和确认（Luhn / 身份证 GB 11643 校验位），验不过的候选降级——
 *   订单号/时间戳不再被打码，真卡号/真证件号照打。密钥/口令类无校验位可验，照旧全信。
 * @returns {action: 'pass'|'redacted'|'blocked', text, hits, refined?}
 */
export function applyPiiGate(text, policy = 'off', { refine = false } = {}) {
    const s = String(text ?? '');
    let hits = scanPii(s);
    let refined = 0;
    if (refine === true && hits.length > 0) {
        const kept = refinePiiHits(hits, s);
        refined = hits.length - kept.length;
        hits = kept;
    }
    if (policy === 'off') return refined > 0 ? { action: 'pass', text: s, hits, refined } : { action: 'pass', text: s, hits };
    if (hits.length === 0) return refined > 0 ? { action: 'pass', text: s, hits: [], refined } : { action: 'pass', text: s, hits: [] };
    if (policy === 'redact') {
        const { text: red, redacted } = redactFromHits(hits, s);
        return { action: redacted > 0 ? 'redacted' : 'pass', text: red, hits, ...(refined > 0 ? { refined } : {}) };
    }
    return { action: 'blocked', text: null, hits, ...(refined > 0 ? { refined } : {}) };
}
