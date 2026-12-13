// lib/clock.js — 双时间戳与逻辑时钟（纯函数，零 io，零依赖）。
//
// 解决什么问题：`turn` 是**事件时间**（模型声称这件事发生在第 N 轮），由模型传入，
// 可以被回填到任意早于当前轮的锚点。回填本身是合法需求（补录旧会话、迁移历史），
// 但它让「第 N 轮时世界是什么样」的重放变得不可信——你无法区分「当时就知道」
// 与「后来补记成当时」。
//
// 解法不是禁止回填（禁不掉，也伤合法场景），而是**记住两件事**：
//   · recordedTurn —— 写这条时，账本已经推进到第几轮（**摄入时间**）；
//   · clock        —— 全局单调递增的逻辑时钟（**写入顺序**，跨会话唯一）。
// 于是时点重放可以问两个问题：「第 N 轮的世界」与「第 N 轮的世界，按当时已知」，
// 后者用 recordedTurn <= N 过滤；backfilled 标记把「事后补记」摆在明面上。
//
// 纪律：
//   · 纯函数不取钟、不读盘；meta 由调用方在锁内读出、传回、写回；
//   · clock 只在一次写操作内 +1（同一批行共享一个 clock，用 rowId 区分）；
//   · strict=true 时拒绝回填（严谨场景显式开启；默认关——跨会话 turn 会重置，
//     全局强制单调会把新会话的第 1 轮误判成回填）。

/** 从 meta 读出时钟状态（缺省/畸形一律当 0，首次使用是合法状态）。 */
export function readClock(meta) {
    return {
        lastTurn: Number.isInteger(meta?.lastTurn) ? meta.lastTurn : 0,
        clock: Number.isInteger(meta?.clock) ? meta.clock : 0,
    };
}

/**
 * 规划一次写入的时间戳。
 *
 * @param meta   当前 meta（readMeta 的结果）
 * @param p.turn 本次写入的事件锚（正整数）
 * @param p.strict 回填即拒（默认 false）
 * @returns {{stamp:{clock,recordedTurn,backfilled}, nextMeta}}
 *   stamp.recordedTurn = max(lastTurn, turn)——「写这条时账本已推进到第几轮」
 *   stamp.backfilled   = turn < lastTurn——事后补记
 */
export function planStamp(meta, { turn, strict = false } = {}) {
    if (!Number.isInteger(turn) || turn < 1) throw new Error('turn 必须是正整数（时间锚）');
    const { lastTurn, clock } = readClock(meta);
    const backfilled = turn < lastTurn;
    if (strict && backfilled) {
        throw new Error(`TURN_OUT_OF_ORDER: 收到第 ${turn} 轮，但账本已推进到第 ${lastTurn} 轮——strictTurns 开启时不允许回填历史锚点（要补录旧会话请直连库 API 或关掉 strictTurns）`);
    }
    const stamp = {
        clock: clock + 1,
        recordedTurn: Math.max(lastTurn, turn),
        backfilled,
    };
    return {
        stamp,
        nextMeta: { ...meta, lastTurn: stamp.recordedTurn, clock: stamp.clock },
    };
}

/**
 * 给一批新行打标（原地修改并返回）。
 *
 * rowId 形状 `${prefix}${clock}-${n}`：clock 全局递增，n 是批内下标——同一次写入
 * 的多行不会撞号。**不用 `id` 字段**：pledges 的 id（P1…）是业务主键，不能被覆盖。
 *
 * @param rows   刚由纯函数产出的新行（不要传既有账本行）
 * @param stamp  planStamp 的 stamp
 * @param prefix rowId 前缀，一个字符（F/C/P/D/K）
 */
export function stampRows(rows, stamp, prefix = 'X') {
    // 静默跳过非对象条目会把 undefined 写进账本（真机事故：accept 脚本传了 undefined，
    // 账本里多出一行 null）。宁可当场报错，也不留垃圾行。
    if (!Array.isArray(rows) || rows.some((row) => row === null || typeof row !== 'object')) {
        throw new Error('stampRows：rows 必须全是对象——遇到 undefined/null 说明上游取错了字段（如 applied.added 不存在，应为 applied.row）');
    }
    rows.forEach((row, n) => {
        row.rowId = `${String(prefix).slice(0, 1)}${stamp.clock}-${n}`;
        row.clock = stamp.clock;
        row.recordedTurn = stamp.recordedTurn;
        if (stamp.backfilled && row.backfilled === undefined) row.backfilled = true;
    });
    return rows;
}