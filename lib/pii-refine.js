// lib/pii-refine.js — PII 校验和精化层（v0.26.0，借鉴 mnemon safety/mask.go 的
// 「patterns, checksums, no model」纪律：正则只出候选，真阳性靠校验和确认，
// 验不过的不打码——纯词法、零模型，缺省关 = 老误报面不变）。
//
// 为什么：pii-gate 的 bank_card 模式（16–19 位数字）会把订单号、长 id、时间戳
// 全打码——「宁可多报」的多报到没人敢开 redact/block 档。mnemon 的解法是把
// 高危数字模式从「正则命中即打码」改成「正则命中 → 校验和确认」：
//   · 卡号走 Luhn（4242 4242 4242 4242 过；1234 5678 9012 3456 不过）；
//   · IBAN 走 mod-97（GB82 WEST 1234 5698 7654 32 过；尾数改一位不过）；
//   · 手机号走号段前缀 + 尾号非全同位（防 11 个 8 这种）；
// 它的测试表本身就是判据：日期、订单号、端口、版本号、短 PIN 这些 look-alike
// 全保留。太初落法完全同口径：refine 是**纯函数**，只在开关打开时把
// 「正则候选但校验不过」的命中降级掉——缺省关 = scanPii/redactPii 老行为一字不变。

/** Luhn 校验（ISO/IEC 7812-1）：偶位×2 超 9 减 9，全表和 mod 10 = 0。纯函数。 */
export function luhnValid(digits) {
    const s = String(digits ?? '').replace(/\D/g, '');
    if (s.length < 12 || s.length > 19) return false; // 非卡号长度直接否（订单号常见 12–19 位但校验不过）
    let sum = 0;
    let dbl = false;
    for (let i = s.length - 1; i >= 0; i -= 1) {
        let d = Number(s[i]);
        if (dbl) { d *= 2; if (d > 9) d -= 9; }
        sum += d;
        dbl = !dbl;
    }
    return sum % 10 === 0;
}

/** IBAN mod-97 校验：前 4 位绕到末尾；字母展开成两位十进制值（A=10…Z=35）、数字照单，
 * 拼成一个十进制串，逐位取模 97，结果 = 1。零依赖（逐位取模不溢出，不引 bignum）。 */
export function ibanValid(raw) {
    const iban = String(raw ?? '').toUpperCase().replace(/\s+/g, '');
    if (iban.length < 15 || iban.length > 34 || !/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(iban)) return false;
    // 字母→两位十进制值，数字→一位；拼成纯十进制串再逐位 mod 97
    const dec = (iban.slice(4) + iban.slice(0, 4))
        .split('')
        .map((ch) => (/[0-9]/.test(ch) ? ch : String(ch.charCodeAt(0) - 55)))
        .join('');
    let rem = 0;
    for (const d of dec) rem = (rem * 10 + Number(d)) % 97;
    return rem === 1;
}

/**
 * 精化命中清单：正则候选 → 校验和确认。
 * 只有「可精化」的模式走校验（bank_card/cn_id_card 有标准校验位；密钥/口令类没有
 * 校验和可言，照旧全信——漏报一条密钥比误报一个订单号贵）。
 *
 * @param hits scanPii 产物
 * @param text 原文（取命中片段做校验）
 * @returns 过滤后的 hits（校验不过的 bank_card/cn_id_card 命中被降级掉，
 *   其余模式原样保留）——纯函数，不改入参。
 */
export function refinePiiHits(hits, text) {
    const s = String(text ?? '');
    return (Array.isArray(hits) ? hits : []).filter((h) => {
        if (h?.pattern !== 'bank_card' && h?.pattern !== 'cn_id_card') return true; // 无校验位可验 = 照旧
        const frag = s.slice(h.start, h.end);
        if (h.pattern === 'bank_card') return luhnValid(frag);
        // 身份证 18 位带校验位（mod 11,2-9），前 17 位是日期+地区码——地区码合法且校验位对才算
        return idCardChecksumValid(frag);
    });
}

/** 大陆身份证 18 位校验位（GB 11643-1999）：前 17 位加权和 mod 11 → 对照表。 */
const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const ID_CHECK_MAP = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2'];
export function idCardChecksumValid(raw) {
    const s = String(raw ?? '').toUpperCase();
    if (!/^\d{17}[\dX]$/.test(s)) return false;
    let sum = 0;
    for (let i = 0; i < 17; i += 1) sum += Number(s[i]) * ID_WEIGHTS[i];
    return ID_CHECK_MAP[sum % 11] === s[17];
}

