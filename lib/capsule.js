// lib/capsule.js — 单文件记忆胶囊（v0.19.0，借鉴 Memvid 的 Capsule Context：
// 数据 + 结构 + 指纹打成一个可拷贝、可传输、可校验的单文件）。
//
// 为什么：一个 root = 12 本账本 + meta + index.db。备份/迁移/送人 = 拷整个目录，
// 容易拷残（index.db 的 WAL 没收尾、meta 与账本不同刻、拷一半被截断）。胶囊把
// 「真相层」打成单文件：**拷走就能用，对账靠指纹，损坏拒收不静默**。
//
// 口径（与 sync 交换包同一传输纪律）：
//   ① **index.db 不进胶囊**——索引是派生物（删了重跑 taichu_index 即得），
//      进包反而引入跨机 WAL 不一致；包里的只有账本 + meta（真相层）；
//   ② **指纹即对账凭证**：digest = 各账本规范化 JSON 的 SHA-256 联合（与
//      store.snapshotDigest 同一算法口径），unpack 时逐账本验指纹，不符整包拒收
//      （与交换包「被篡改整包拒收」同一红线）；
//   ③ 纯函数零 io：buildCapsule / verifyCapsule 收已加载的账本，落盘/读文件
//      归调用方（scripts/capsule.mjs 收口，store.js 纪律）；
//   ④ 时钟注入：packedAt 由调用方传入（纯函数不取钟，与账本家族同一纪律）。

import { createHash } from 'node:crypto';

/** 胶囊格式名与版本（未来结构变更按 major 升，旧版读新版拒收不猜）。 */
export const CAPSULE_FORMAT = 'taichu-capsule';
export const CAPSULE_VERSION = 1;

/** 进胶囊的账本白名单（真相层全量；与 store.snapshotDigest 的 LEDGER_KEYS 同口径）。 */
export const CAPSULE_LEDGER_KEYS = ['facts', 'cognition', 'pledges', 'derivations', 'skills', 'revocations', 'aliases', 'feedback', 'candidates', 'abstractions', 'standingPages', 'handoffs'];

function sha256(text) {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 单账本指纹（行日志按写入序规范化 JSON——append-only 顺序即时间序）。 */
function ledgerDigest(rows) {
    if (!Array.isArray(rows)) throw new Error('capsule：账本值必须是行数组');
    return sha256(JSON.stringify(rows));
}

/**
 * 打一个胶囊（纯函数）。
 *
 * @param p {ledgers: {facts:[…], …}, meta, packedAt}
 *   ledgers 是各账本**已撤销过滤前**的 raw 行（备份口径：审计行不能丢，
 *   撤销行本身也是账本行）；缺的账本 = 空数组（新 root 只落了部分账本合法）。
 * @returns {{format, version, packedAt, ledgers, meta, digest, perLedger}}
 */
export function buildCapsule({ ledgers = {}, meta = null, packedAt = '' } = {}) {
    if (packedAt === '' || typeof packedAt !== 'string') throw new Error('capsule：packedAt 必填（ISO 时间戳，纯函数不取钟）');
    const perLedger = {};
    const out = {};
    for (const key of CAPSULE_LEDGER_KEYS) {
        const rows = ledgers[key] ?? [];
        if (!Array.isArray(rows)) throw new Error(`capsule：账本「${key}」必须是行数组（收到 ${String(rows)}）`);
        out[key] = rows;
        perLedger[key] = ledgerDigest(rows);
    }
    const metaObj = meta === null || typeof meta !== 'object' || Array.isArray(meta) ? {} : meta;
    const combined = JSON.stringify({ ledgers: perLedger, meta: sha256(JSON.stringify(metaObj)) });
    return {
        format: CAPSULE_FORMAT,
        version: CAPSULE_VERSION,
        packedAt,
        ledgers: out,
        meta: metaObj,
        perLedger,
        digest: sha256(combined),
    };
}

/**
 * 校验一个胶囊（纯函数，零 io）：形状 + 逐账本指纹 + 联合指纹。
 * @returns {{ok: boolean, reason?: string}}
 *   任何一步不符 = 整包拒收（备份损坏/截断/被改过，都不许静默 unpack）。
 */
export function verifyCapsule(capsule) {
    if (capsule === null || typeof capsule !== 'object' || Array.isArray(capsule)) return { ok: false, reason: '胶囊必须是对象' };
    if (capsule.format !== CAPSULE_FORMAT) return { ok: false, reason: `不是太初胶囊（format=${String(capsule.format)}）` };
    if (capsule.version !== CAPSULE_VERSION) return { ok: false, reason: `胶囊版本 v${String(capsule.version)} 与本机 v${CAPSULE_VERSION} 不符——跨大版本不猜，升级后重打` };
    for (const key of CAPSULE_LEDGER_KEYS) {
        const rows = capsule.ledgers?.[key];
        if (rows === undefined) continue; // 老胶囊缺新账本 = 合法（按空账本解）
        try {
            const d = ledgerDigest(rows);
            if (capsule.perLedger?.[key] !== undefined && d !== capsule.perLedger[key]) {
                return { ok: false, reason: `账本「${key}」指纹不符（被改过或截断）——整包拒收` };
            }
        } catch (error) {
            return { ok: false, reason: `账本「${key}」形状非法：${error.message}` };
        }
    }
    const metaObj = capsule.meta === null || typeof capsule.meta !== 'object' || Array.isArray(capsule.meta) ? {} : capsule.meta;
    const combined = JSON.stringify({ ledgers: capsule.perLedger, meta: sha256(JSON.stringify(metaObj)) });
    if (capsule.digest !== sha256(combined)) {
        return { ok: false, reason: '联合指纹不符（perLedger/meta 与 digest 对不上）——整包拒收' };
    }
    return { ok: true, reason: null };
}

/** 胶囊 → 单文件文本（JSON，确定性序列化：键序固定，重打同内容必同字节）。 */
export function renderCapsule(capsule) {
    const check = verifyCapsule(capsule);
    if (!check.ok) throw new Error(`胶囊不可序列化：${check.reason}`);
    return JSON.stringify({
        format: capsule.format,
        version: capsule.version,
        packedAt: capsule.packedAt,
        digest: capsule.digest,
        perLedger: capsule.perLedger,
        meta: capsule.meta,
        ledgers: capsule.ledgers,
    }, null, 2);
}
