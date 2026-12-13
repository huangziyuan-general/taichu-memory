/**
 * 实体图：把账本里的「实体」归并成节点、共现成边。纯本地零模型。
 *
 * 两个不变式：
 *  ① 别名只认显式登记（aliases.json），**不做模糊自动合并**——错的合并比不合并更毒，
 *     而且一旦合并，时间线就再也拆不开；登记错了可以用 replace 显式纠正并留痕。
 *  ② 图是从账本派生的只读视图，不参与一致性判定，也不回写任何账本。
 *
 * 边（关系）的来源只有一处：**同一证据来源/同一推论里共现**。
 * 这比「字面同时出现」可靠——共现锚在 source 上，来源是证据，不是文本的巧合。
 */

/** 别名行规整：{alias, canonical, turn, now, note?}。 */
export function normalizeAliasRows(rows) {
    if (!Array.isArray(rows)) return [];
    return rows.filter((r) => r !== null && typeof r === 'object')
        .map((r) => ({
            alias: String(r.alias ?? '').trim(),
            canonical: String(r.canonical ?? '').trim(),
            turn: Number.isInteger(r.turn) ? r.turn : null,
            now: typeof r.now === 'string' ? r.now : '',
            note: typeof r.note === 'string' ? r.note : '',
        }))
        .filter((r) => r.alias !== '' && r.canonical !== '' && r.alias !== r.canonical);
}

/** 把别名解析成规范实体名。按登记顺序后者覆盖前者（replace 语义），最多 3 跳。 */
export function resolveEntity(name, aliasRows = []) {
    const map = new Map();
    for (const r of normalizeAliasRows(aliasRows)) map.set(r.alias, r.canonical);
    let cur = String(name ?? '').trim();
    for (let i = 0; i < 3; i += 1) {
        const next = map.get(cur);
        if (next === undefined || next === cur) break;
        cur = next;
    }
    return cur;
}

/** 该别名的当前指向（无则 null），用于登记冲突检测。 */
export function aliasTarget(alias, aliasRows = []) {
    const map = new Map();
    for (const r of normalizeAliasRows(aliasRows)) map.set(r.alias, r.canonical);
    return map.get(String(alias ?? '').trim()) ?? null;
}

function entityOfFact(row) { return String(row.entity ?? '').trim(); }
function entityOfCognition(row) { return String(row.subject ?? '').trim(); }
function entityOfPledge(row) { return String(row.subject ?? '').trim(); }

function pushNode(map, id, kind) {
    if (id === '') return;
    if (!map.has(id)) map.set(id, { id, facts: 0, cognition: 0, pledges: 0, derivations: 0, aliases: [], firstTurn: null, lastTurn: null });
    const n = map.get(id);
    n[kind] += 1;
    return n;
}

function touchTurn(node, turn) {
    if (!Number.isInteger(turn)) return;
    if (node.firstTurn === null || turn < node.firstTurn) node.firstTurn = turn;
    if (node.lastTurn === null || turn > node.lastTurn) node.lastTurn = turn;
}

function pushEdge(map, a, b, kind, turn) {
    if (a === '' || b === '' || a === b) return;
    const [x, y] = a < b ? [a, b] : [b, a];
    const key = `${x}\x1f${y}`;
    if (!map.has(key)) map.set(key, { a: x, b: y, weight: 0, kinds: new Set(), lastTurn: null });
    const e = map.get(key);
    e.weight += 1;
    e.kinds.add(kind);
    if (Number.isInteger(turn) && (e.lastTurn === null || turn > e.lastTurn)) e.lastTurn = turn;
}

/**
 * 建图。
 *
 * @param {object} params
 * @param {Array} params.facts
 * @param {Array} params.cognition
 * @param {Array} params.pledges
 * @param {Array} params.derivations
 * @param {Array} params.aliasRows
 * @param {number|null} params.turn  as-of：只算 turn ≤ N 的行（第 N 轮的世界网络）
 * @returns {{nodes: Array, edges: Array, stats: object}}
 */
export function buildGraph({ facts = [], cognition = [], pledges = [], derivations = [], aliasRows = [], turn = null } = {}) {
    const upTo = Number.isInteger(turn) ? turn : null;
    const inRange = (row) => upTo === null || !Number.isInteger(row.turn) || row.turn <= upTo;
    const aliasMap = new Map();
    for (const r of normalizeAliasRows(aliasRows)) aliasMap.set(r.alias, r.canonical);
    const canon = (name) => {
        let cur = String(name ?? '').trim();
        for (let i = 0; i < 3; i += 1) {
            const next = aliasMap.get(cur);
            if (next === undefined || next === cur) break;
            cur = next;
        }
        return cur;
    };

    const nodes = new Map();
    const edges = new Map();
    const sourceEntities = new Map(); // evidence.source → Set<canonical>

    const noteSource = (source, entity) => {
        if (typeof source !== 'string' || source === '' || entity === '') return;
        if (!sourceEntities.has(source)) sourceEntities.set(source, new Set());
        sourceEntities.get(source).add(entity);
    };

    for (const row of facts) {
        if (!inRange(row)) continue;
        const id = canon(entityOfFact(row));
        const n = pushNode(nodes, id, 'facts');
        if (n) touchTurn(n, row.turn);
        noteSource(row.evidence?.source ?? '', id);
    }
    for (const row of cognition) {
        if (!inRange(row)) continue;
        const id = canon(entityOfCognition(row));
        const n = pushNode(nodes, id, 'cognition');
        if (n) touchTurn(n, row.turn);
        noteSource(row.source ?? row.evidence?.source ?? '', id);
    }
    for (const row of pledges) {
        if (!inRange(row)) continue;
        const id = canon(entityOfPledge(row));
        const n = pushNode(nodes, id, 'pledges');
        if (n) touchTurn(n, row.turn ?? row.createdTurn);
    }
    for (const row of derivations) {
        if (!inRange(row)) continue;
        const ids = [];
        if (row.conclusion && typeof row.conclusion === 'object') ids.push(canon(row.conclusion.entity));
        for (const p of row.premises ?? []) if (p && typeof p === 'object') ids.push(canon(p.entity));
        const uniq = [...new Set(ids.filter(Boolean))];
        for (const id of uniq) {
            const n = pushNode(nodes, id, 'derivations');
            if (n) touchTurn(n, row.turn);
        }
        for (let i = 0; i < uniq.length; i += 1) {
            for (let j = i + 1; j < uniq.length; j += 1) pushEdge(edges, uniq[i], uniq[j], 'derivation', row.turn);
        }
    }
    // 同一证据来源里出现的实体 → 共现边（证据做锚，比字面共现可靠）
    for (const set of sourceEntities.values()) {
        const ids = [...set];
        for (let i = 0; i < ids.length; i += 1) {
            for (let j = i + 1; j < ids.length; j += 1) pushEdge(edges, ids[i], ids[j], 'source', null);
        }
    }

    // 别名挂回节点：alias 的规范名就是某节点 → 记进该节点
    for (const [alias, target] of aliasMap) {
        const n = nodes.get(target);
        if (n && alias !== target && !n.aliases.includes(alias)) n.aliases.push(alias);
    }

    const nodeList = [...nodes.values()]
        .filter((n) => n.facts + n.cognition + n.pledges + n.derivations > 0)
        .map((n) => ({ ...n, aliases: n.aliases.slice().sort(), total: n.facts + n.cognition + n.pledges + n.derivations }))
        .sort((a, b) => (b.total - a.total) || (a.id < b.id ? -1 : 1));
    const edgeList = [...edges.values()]
        .map((e) => ({ a: e.a, b: e.b, weight: e.weight, kinds: [...e.kinds].sort(), lastTurn: e.lastTurn }))
        .sort((a, b) => (b.weight - a.weight) || (a.a < b.a ? -1 : a.a > b.a ? 1 : a.b < b.b ? -1 : 1));
    return {
        nodes: nodeList,
        edges: edgeList,
        stats: {
            entities: nodeList.length,
            edges: edgeList.length,
            aliases: aliasMap.size,
            turn: upTo,
            byKind: nodeList.reduce((acc, n) => {
                acc.facts += n.facts; acc.cognition += n.cognition; acc.pledges += n.pledges; acc.derivations += n.derivations;
                return acc;
            }, { facts: 0, cognition: 0, pledges: 0, derivations: 0 }),
        },
    };
}