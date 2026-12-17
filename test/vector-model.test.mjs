// test/vector-model.test.mjs — 向量模型绑定（v0.19.0，借鉴 Memvid set_vec_model / ModelMismatch）：
// 不同几何空间的向量混在一个索引里，数字上能算余弦、语义上全错且不报错。
// 锁三条纪律：
//   ① 模型随 vecmeta 落库：syncVectors(db, fn, {model}) 记录模型指纹；
//   ② 换模型（含「老库无指纹 = 来源不明」）= 向量表整体作废全量重嵌（modelSwitched 显形）；
//   ③ 读侧对账：vecSearch/hybridSearch 带 model 参数，库内模型 ≠ 查询模型 → degraded 显形，
//      不静默出脏结果；缺省 '' = 不对账（老调用方零变化）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { openIndex, upsertChunks, syncVectors, vecSearch, hybridSearch, vectorModel } from '../lib/recall.js';

const CH = (source, anchor, text, label = '') => ({ source, anchor, seq: 0, text, label });
// 确定性 mock：dims = [默认, 上新/灰度, 备份]
function semanticEmbed() {
    return async (texts) => ({
        ok: true,
        vectors: texts.map((t) => {
            if (/上新|灰度/.test(t)) return new Float32Array([0, 1, 0]);
            if (/备份|回滚/.test(t)) return new Float32Array([0, 0, 1]);
            return new Float32Array([1, 0, 0]);
        }),
    });
}

test('红线①：模型指纹随 syncVectors 落库（vectorModel 可读回）', async () => {
    const { ok, db } = await openIndex(':memory:');
    if (!ok) return; // node:sqlite 缺席（老 Node）时跳过——纯库测试不硬依赖
    upsertChunks(db, [CH('s1', 1, '部署环境定成 EKS')]);
    assert.equal(vectorModel(db), '', '空库无指纹');
    const r = await syncVectors(db, semanticEmbed(), { model: 'm1' });
    assert.equal(r.modelSwitched, false, '首嵌不算换模型');
    assert.equal(vectorModel(db), 'm1');
    // 同模型再跑 = 不作废（去重跳过）
    const r2 = await syncVectors(db, semanticEmbed(), { model: 'm1' });
    assert.equal(r2.modelSwitched, false);
    assert.equal(r2.embedded, 0, '未变内容不重嵌');
});

test('红线②：换模型 = 向量表整体作废全量重嵌（modelSwitched 显形）', async () => {
    const { ok, db } = await openIndex(':memory:');
    if (!ok) return;
    upsertChunks(db, [CH('s1', 1, '部署环境定成 EKS'), CH('s1', 2, '备份窗口凌晨三点')]);
    await syncVectors(db, semanticEmbed(), { model: 'm1' });
    assert.equal(vectorModel(db), 'm1');
    // 同维（3 维）但换模型名 = 不同几何空间，必须全量重嵌
    const r = await syncVectors(db, semanticEmbed(), { model: 'm2' });
    assert.equal(r.modelSwitched, true);
    assert.equal(r.embedded, 2, '整体作废后全量重嵌');
    assert.equal(vectorModel(db), 'm2');
    // 老库无指纹 + 本次给了模型 = 来源不明，同样作废（宁可重嵌一次不可混排）
    const { ok: ok2, db: db2 } = await openIndex(':memory:');
    upsertChunks(db2, [CH('s', 1, '部署')]);
    await syncVectors(db2, semanticEmbed()); // 不传模型（老调用方）
    assert.equal(vectorModel(db2), '');
    const r2 = await syncVectors(db2, semanticEmbed(), { model: 'm1' });
    assert.equal(r2.modelSwitched, true, '无指纹库给模型 = 来源不明 → 作废');
});

test('红线③：读侧对账——库内模型 ≠ 查询模型 → degraded 显形（不静默混排）', async () => {
    const { ok, db } = await openIndex(':memory:');
    if (!ok) return;
    upsertChunks(db, [CH('s1', 1, '部署环境定成 EKS')]);
    await syncVectors(db, semanticEmbed(), { model: 'm1' });
    // 同模型查询 = 正常出榜（「部署环境定成 EKS」落默认桶 [1,0,0]，查同方向余弦=1）
    const good = vecSearch(db, new Float32Array([1, 0, 0]), { model: 'm1' });
    assert.equal(good.degraded, false);
    assert.ok(good.hits.length > 0);
    // 换模型查询 = 拒排（不同几何空间的余弦没有意义，先对账再谈数值）
    const bad = vecSearch(db, new Float32Array([1, 0, 0]), { model: 'm2' });
    assert.equal(bad.degraded, true);
    assert.match(bad.reason, /m1.*m2|m2/);
    assert.deepEqual(bad.hits, []);
    // hybridSearch 同一口径：模型不符 → 向量榜降级，词法兜底不静默
    const hy = hybridSearch(db, '部署', new Float32Array([1, 0, 0]), { model: 'm2' });
    // 词法兜底仍在（不崩）；向量榜拒排 → 词法候选 sim = null
    assert.ok(hy.length > 0, '词法兜底不丢');
    assert.ok(hy.every((h) => h.sim === null), `模型不符时向量候选 sim 应全 null：${JSON.stringify(hy.map((h) => h.sim))}`);
    // 缺省 '' = 不对账（老调用方零变化）
    const legacy = vecSearch(db, new Float32Array([1, 0, 0]));
    assert.equal(legacy.degraded, false);
});
