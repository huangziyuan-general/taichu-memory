// test/eval.test.mjs — 评测内核单测 + 自带题集端到端。
// 端到端用 fixtures 里的合成语料，CI 零外部依赖。

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
    normalizeForGrade, checkQuote, gradeCase, validateSuite, scoreSuite,
    MIN_QUOTE_CHARS, EVAL_CATEGORIES,
} from '../lib/eval.js';
import { openIndex, upsertChunks, searchChunks, chunkFullTexts } from '../lib/recall.js';

const readFixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/eval/${name}`, import.meta.url), 'utf8'));

// ── normalizeForGrade ────────────────────────────────────────────────────────
test('normalizeForGrade：去空白与标点，保留文字数字', () => {
    assert.equal(normalizeForGrade(' 周五之前，把报告发到群里！'), '周五之前把报告发到群里');
    assert.equal(normalizeForGrade('“引号”「体例」全半角（差异）'), '引号体例全半角差异');
    assert.equal(normalizeForGrade('v1.2-beta'), 'v12beta');
    assert.equal(normalizeForGrade(null), '');
});

// ── checkQuote ───────────────────────────────────────────────────────────────
test('checkQuote：包含判定 + 太短拒判', () => {
    assert.equal(checkQuote('他周五之前把报告发到群里', '周五之前把报告发到群里').found, true);
    assert.equal(checkQuote('他周五之前把报告发到群里', '周五之前,把报告发到群里').found, true); // 标点差异不影响
    const short = checkQuote(' abcdefg ', 'abc');
    assert.equal(short.found, false);
    assert.equal(short.short, true);
    assert.equal(checkQuote('短于五字符的判分', '短于五字').short, true);
});

// ── gradeCase ────────────────────────────────────────────────────────────────
test('gradeCase：全中才算过，短引文置 invalid', () => {
    const recalled = [{ anchor: 3, text: '他周五之前把报告发到群里，逾期算违约。' }];
    const ok = gradeCase({ quotes: ['周五之前把报告发到群里'], expectAnchor: 3, recalled });
    assert.equal(ok.pass, true);
    assert.equal(ok.anchorHit, true);
    assert.equal(ok.bestRank, 1);

    const bad = gradeCase({ quotes: ['报告发到群里', '太短'], expectAnchor: 3, recalled });
    assert.equal(bad.pass, false);
    assert.equal(bad.invalid, true); // 一条无效引文 → 整题无效，不许混过去
});

test('gradeCase：跨块拼接不算命中（红线①的镜像）', () => {
    // 引文「前半段在块A尾、后半段在块B头」：逐块判不许命中
    const recalled = [
        { anchor: 1, text: '先在影子库跑' },
        { anchor: 2, text: '半小时再上灰度' },
    ];
    const g = gradeCase({ quotes: ['在影子库跑半小时'], recalled });
    assert.equal(g.pass, false);
    assert.equal(g.perQuote[0].found, false);
});

test('gradeCase：锚命中诊断——引文全中但期望锚不在召回集', () => {
    const recalled = [{ anchor: 9, text: '同一句话在别的锚也出现了一遍，周五之前交报告。' }];
    const g = gradeCase({ quotes: ['周五之前交报告'], expectAnchor: 3, recalled });
    assert.equal(g.pass, true);
    assert.equal(g.anchorHit, false); // 跨锚复现：分照记，诊断留痕
});

test('gradeCase：expectAnchor 为 null 不诊断锚', () => {
    const g = gradeCase({ quotes: ['至少五个字的引文'], expectAnchor: null, recalled: [{ anchor: 1, text: '至少五个字的引文在这里' }] });
    assert.equal(g.anchorHit, null);
    assert.equal(g.pass, true);
});

// ── validateSuite：先验题，再跑分 ─────────────────────────────────────────────
const corpusDocs = [
    { source: 'demo', anchor: 1, text: '草稿存储用 SQLite，理由是零运维、单文件好备份。' },
    { source: 'demo', anchor: 2, text: '三月底之前完成灰度，四月十五号之前全量切换。' },
];

test('validateSuite：假题 / 太短 / 缺字段 / 缺语料 / 坏 upto 全部报出', () => {
    const r = validateSuite({
        cases: [
            { id: 'a', q: '选了什么', expectAnchor: 1, expectQuotes: ['凭印象写的假引文一整条'] },
            { id: 'b', q: '工期', expectAnchor: 2, expectQuotes: ['灰度'] }, // 太短
            { id: 'c', q: '', expectAnchor: 2, expectQuotes: [] }, // 缺 q + 空引文
            { id: 'd', q: '越界', expectAnchor: 99, expectQuotes: ['至少五个字的引文'] }, // 语料没这锚
            { id: 'e', q: '坏 upto', expectAnchor: 1, upto: -1, expectQuotes: ['零运维、单文件好备份'] },
            { id: 'f', q: '坏分类', expectAnchor: 1, category: 'nope', expectQuotes: ['零运维、单文件好备份'] },
            { id: 'a', q: '重复题号', expectAnchor: 1, expectQuotes: ['零运维、单文件好备份'] },
        ],
    }, corpusDocs);
    assert.equal(r.ok, false);
    const joined = r.errors.join('\n');
    assert.match(joined, /疑似假题/);
    assert.match(joined, /不足 5 字/);
    assert.match(joined, /缺查询 q/);
    assert.match(joined, /expectQuotes 为空/);
    assert.match(joined, /#99/);
    assert.match(joined, /upto/);
    assert.match(joined, /未知 category/);
    assert.match(joined, /题号重复/);
});

test('validateSuite：好题集通过；Map 与数组两种语料形态都接受', () => {
    const suite = { cases: [{ id: 'q1', q: '选型', expectSource: 'demo', expectAnchor: 1, expectQuotes: ['零运维、单文件好备份'] }] };
    assert.equal(validateSuite(suite, corpusDocs).ok, true);
    const map = new Map(corpusDocs.map((d) => [`${d.source}#${d.anchor}`, d.text]));
    assert.equal(validateSuite(suite, map).ok, true);
    assert.equal(validateSuite({ cases: [] }, corpusDocs).ok, false);
});

test('EVAL_CATEGORIES 白名单齐全', () => {
    assert.deepEqual(EVAL_CATEGORIES, ['entity', 'event', 'timeline', 'relation', 'pledge', 'cognition']);
    assert.ok(MIN_QUOTE_CHARS >= 5);
});

// ── scoreSuite ───────────────────────────────────────────────────────────────
test('scoreSuite：汇总、分桶、quoteHitRate、anchorMisses', () => {
    const s = scoreSuite([
        { item: { id: 'a', category: 'entity' }, grade: { pass: true, quoteHits: 2, quoteTotal: 2, anchorHit: true } },
        { item: { id: 'b', category: 'entity' }, grade: { pass: false, quoteHits: 1, quoteTotal: 2, anchorHit: true } },
        { item: { id: 'c', category: 'pledge' }, grade: { pass: true, quoteHits: 1, quoteTotal: 1, anchorHit: false } },
        { item: { id: 'd' }, grade: { pass: false, quoteHits: 0, quoteTotal: 3 } },
    ]);
    assert.equal(s.total, 4);
    assert.equal(s.passed, 2);
    assert.equal(s.quoteHits, 4);
    assert.equal(s.quoteTotal, 8);
    assert.equal(s.byCategory.entity.passed, 1);
    assert.equal(s.byCategory.uncategorized.total, 1);
    assert.deepEqual(s.anchorMisses, ['c']);
});

// ── 端到端：自带题集全链路（零外部依赖） ─────────────────────────────────────
test('端到端：fixtures 语料 → 索引 → 题集自检 → 逐题判分 → 出分', async () => {
    const corpus = readFixture('corpus.json');
    const suite = readFixture('suite.json');
    const check = validateSuite(suite, corpus.docs);
    assert.equal(check.ok, true); // 自带题集必须是真题——先验

    const opened = await openIndex(':memory:');
    assert.equal(opened.ok, true, `索引打开失败：${opened.reason}`);
    const db = opened.db;
    upsertChunks(db, corpus.docs);

    const graded = [];
    for (const item of suite.cases) {
        const hits = searchChunks(db, item.q, { limit: 8, upTo: item.upto ?? null });
        const full = chunkFullTexts(db, hits);
        graded.push({ item, grade: gradeCase({ quotes: item.expectQuotes, expectAnchor: item.expectAnchor, recalled: full }) });
    }
    const scored = scoreSuite(graded);
    assert.ok(scored.total === suite.cases.length);
    assert.ok(scored.passed >= scored.total * 0.7, `自带基线不应低于 70%（当前 ${scored.passed}/${scored.total}）——跌了说明检索被改坏`);

    // 时点闸门在评测语境下生效：q07（upto=5）不得召回 anchor > 5 的块
    const q07 = graded.find(({ item }) => item.id === 'q07');
    assert.equal(q07.grade.anchorHit, true);
    const q07Hits = searchChunks(db, q07.item.q, { upTo: 5 });
    assert.ok(q07Hits.every((h) => h.anchor <= 5));
});

test('端到端：chunkFullTexts 对缺块条目丢弃、顺序保持', async () => {
    const opened = await openIndex(':memory:');
    assert.equal(opened.ok, true, `索引打开失败：${opened.reason}`);
    const db = opened.db;
    upsertChunks(db, [{ source: 's', anchor: 1, seq: 0, text: '唯一一块的正文内容' }]);
    const hits = searchChunks(db, '正文内容');
    const full = chunkFullTexts(db, [...hits, { source: 's', anchor: 404, seq: 0 }]);
    assert.equal(full.length, hits.length);
    assert.match(full[0].text, /唯一一块/);
});

// ── expectSession：跨 session 隔离诊断 ─────────────────────────────────────

test('gradeCase：expectSession 命中——召回里有期望 session 的块', () => {
    const recalled = [
        { source: 's2', anchor: 4, text: 'partition 数和吞吐上限是强相关的' },
        { source: 's3', anchor: 1, text: '另一块内容' },
    ];
    const g = gradeCase({
        quotes: ['partition 数和吞吐上限是强相关的'],
        expectAnchor: 4,
        expectSession: 's2',
        recalled,
    });
    assert.equal(g.pass, true);
    assert.equal(g.sessionHit, true);
});

test('gradeCase：expectSession 未命中——召回里没有任何块来自期望 session', () => {
    const recalled = [
        { source: 's3', anchor: 1, text: 'Kafka 进 ClickHouse 走物化视图' },
    ];
    const g = gradeCase({
        quotes: ['Kafka 进 ClickHouse 走物化视图'],
        expectAnchor: 1,
        expectSession: 's2',
        recalled,
    });
    // 引文全中但 session 不对 → pass=true（引文在），sessionHit=false（诊断）
    assert.equal(g.pass, true);
    assert.equal(g.sessionHit, false);
});

test('gradeCase：expectSession 为 null 不诊断 session', () => {
    const recalled = [{ source: 's1', anchor: 1, text: '至少五个字的引文在这里' }];
    const g = gradeCase({ quotes: ['至少五个字的引文'], expectSession: null, recalled });
    assert.equal(g.sessionHit, null);
});

test('scoreSuite：sessionMisses 收集跨 session 泄漏题', () => {
    const s = scoreSuite([
        { item: { id: 'a', expectSession: 's2' }, grade: { pass: true, quoteHits: 1, quoteTotal: 1, sessionHit: true } },
        { item: { id: 'b', expectSession: 's2' }, grade: { pass: true, quoteHits: 1, quoteTotal: 1, sessionHit: false } },
    ]);
    assert.deepEqual(s.sessionMisses, ['b']);
});

test('validateSuite：expectSession 类型校验', () => {
    const corpusDocs = [{ source: 's1', anchor: 1, text: '至少五个字的引文内容' }];
    const bad = validateSuite({
        cases: [{ id: 'x', q: '查', expectAnchor: 1, expectSession: 42, expectQuotes: ['至少五个字的引文内容'] }],
    }, corpusDocs);
    assert.equal(bad.ok, false);
    assert.match(bad.errors.join('\n'), /expectSession/);
});

// ── 端到端：跨 session 题集全链路 ──────────────────────────────────────────

test('端到端：cross-session fixtures 语料 → 索引 → 题集自检 → 逐题判分 → 出分', async () => {
    const corpusPath = new URL('./fixtures/eval/cross-session/corpus.json', import.meta.url);
    const suitePath = new URL('./fixtures/eval/cross-session/suite.json', import.meta.url);
    const corpus = JSON.parse(readFileSync(corpusPath, 'utf8'));
    const suite = JSON.parse(readFileSync(suitePath, 'utf8'));

    const check = validateSuite(suite, corpus.docs);
    assert.equal(check.ok, true, `跨 session 题集自检未通过：${check.errors.join('；')}`);

    const opened = await openIndex(':memory:');
    assert.equal(opened.ok, true);
    const db = opened.db;
    upsertChunks(db, corpus.docs);

    const graded = [];
    for (const item of suite.cases) {
        const hits = searchChunks(db, item.q, { limit: 8, upTo: item.upto ?? null });
        const full = chunkFullTexts(db, hits);
        graded.push({
            item,
            grade: gradeCase({
                quotes: item.expectQuotes,
                expectAnchor: item.expectAnchor,
                expectSession: item.expectSession ?? null,
                recalled: full,
            }),
        });
    }
    const scored = scoreSuite(graded);
    assert.equal(scored.total, suite.cases.length);
    // 跨 session 题集基线：8 题至少 5 题过（允许个别词法盲区）
    assert.ok(scored.passed >= 5, `跨 session 基线 ${scored.passed}/${scored.total}——低于 5/8 说明检索或语料有问题`);
});
