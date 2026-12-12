// lib/evidence-sign.js — Ed25519 证据签名（opt-in 配件）。
//
// 为什么加：quote 逐字校验的前提是「原文还在本地且没被改」。
// 原文一旦被篡改，所有依赖它的 evidence 静默失效，账本不会报错。
// 签名是比 quote 缺失更硬的告警。
// 默认关闭：不传 signer/verifier 时行为与 0.4.x 完全一致。
//
// 零依赖：Node 22+ 内置 crypto.sign(null, data, key) 支持 Ed25519 PEM key，
// 不引任何 SDK。调用方注入 PEM 格式的私钥/公钥，库只做签名/验签。

import { sign, verify, generateKeyPairSync } from 'node:crypto';

/** 签名字段集合的 canonical JSON（排序 key，确定性）。 */
export function canonicalEvidencePayload(evidence) {
    const obj = {
        kind: evidence.kind ?? 'quote',
        source: evidence.source,
        quote: evidence.quote ?? '',
    };
    return JSON.stringify(obj, Object.keys(obj).sort());
}

/**
 * 创建 Ed25519 签名器。
 * @param pem string  Ed25519 私钥 PEM（PKCS8 格式）
 * @returns (payload: string) => hex string
 */
export function createSigner(pem) {
    if (typeof pem !== 'string' || pem.trim() === '') throw new Error('signer PEM 不能为空');
    return (payload) => {
        const buf = Buffer.from(String(payload), 'utf8');
        const sig = sign(null, buf, Buffer.from(pem.trim(), 'utf8'));
        return sig.toString('hex');
    };
}

/**
 * 创建 Ed25519 验签器。
 * @param pem string  Ed25519 公钥 PEM（SPKI 格式）
 * @returns (payload: string, sigHex: string) => boolean
 */
export function createVerifier(pem) {
    if (typeof pem !== 'string' || pem.trim() === '') throw new Error('verifier PEM 不能为空');
    return (payload, sigHex) => {
        if (typeof payload !== 'string' || typeof sigHex !== 'string') return false;
        try {
            return verify(
                null,
                Buffer.from(payload, 'utf8'),
                Buffer.from(pem.trim(), 'utf8'),
                Buffer.from(sigHex, 'hex'),
            );
        } catch {
            return false;
        }
    };
}

/** 生成 Ed25519 密钥对（PEM 格式）。纯工具，不进热路径。 */
export function generateEvidenceKeys() {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    return {
        publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    };
}
