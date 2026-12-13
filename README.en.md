<p align="center"><img src="docs/logo-banner.png" alt="Taichu — append-only world-model ledger" width="560"></p>

<h1 align="center">Taichu — taichu-memory</h1>

<p align="center"><b>Others store what was said. Taichu stores the state of the world.</b></p>

<p align="center">Zero-model judgeable · Evidence-gated writes · Point-in-time replayable</p>

<p align="center">
  <a href="https://www.npmjs.com/package/taichu-memory"><img src="https://img.shields.io/npm/v/taichu-memory?color=C3272B" alt="npm version"></a>
  <a href="https://github.com/huangziyuan-general/taichu-memory/actions"><img src="https://img.shields.io/badge/tests-169%2F169_passing-brightgreen" alt="tests"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/npm/l/taichu-memory" alt="license"></a>
  <img src="https://img.shields.io/node/v/taichu-memory" alt="node version">
</p>

<p align="center">
  <a href="./README.md">简体中文</a> · English ·
  <a href="#the-three-ledgers">Ledgers</a> ·
  <a href="#companion-modules">Modules</a> ·
  <a href="#usage">Usage</a> ·
  <a href="#dsh-plugin-shell">DSH Plugin</a> ·
  <a href="#eval">Eval</a> ·
  <a href="#design-red-lines">Design</a>
</p>

---

An append-only **point-in-time world-model ledger**: who believed the world looked like what at turn N, what debts are owed, and how state has evolved. Pure functions, zero dependencies, zero io — persistence is the caller's call (JSON / SQLite / any store).

## The Three Ledgers

| Ledger | Question | Key mechanics |
|---|---|---|
| `facts` | What the world looks like | Same-anchor value change rejected (terminal-state book); **every write must carry evidence**: `quote` verified verbatim against source text, `asserted` requires explicit human action; optional `dependsOn` declares fact-to-fact dependencies — broken chains produce hard, code-computed warnings; `applyFactTransition` records state transitions (old→new), participates in point-in-time snapshots |
| `cognition` | Who believes what | `knows` automatically supersedes `doesNotKnow` (belief change is a legal event); belief regression isn't blocked but is made visible |
| `pledges` | What debts are owed | open → fulfilled/broken one-way state machine; due-but-unsettled = hard, code-judgeable alarm; `makeSubPledge` hangs task DAGs under parent pledges; parent aggregate status (`at_risk`) computed from sub-tasks |

Three shared disciplines (`lib/ledger-core.js`):

1. **Row guard** — malformed rows never compete for current value;
2. **Timeline ordering** — ascending by `(turn, original index)`; array order is not time order;
3. **Point-in-time snapshot** — per groupKey, take the last row on the timeline; replayable and auditable.

## Companion Modules

| Module | Responsibility |
|---|---|
| `store` | JSON persistence: atomic write (tmp+rename), fail-closed on corruption |
| `recall` | Retrieval: `node:sqlite` FTS5 + CJK bigram + bm25; `upTo` time-gate; `label` enrichment; optional embedding vector recall (RRF hybrid) |
| `briefing` | Context briefing: three-ledger view + derivations + skills + recall + inference-chain gaps packed within budget; overdue pledges pinned to top |
| `revoke` | Forget channel: revoke / redact / purge, every action audited in `revocations.json`; deletion is user-initiated only (`scripts/forget.mjs` for humans) |
| `eval` | Eval kernel: pure functions for case-authoring / zero-model grading (`gradeCase` / `validateSuite` / `scoreSuite` / `verifyInferenceChain`); cross-session eval |
| `evidence-sign` | Ed25519 evidence signing (opt-in): auto-sign on write, verify on read; default off |
| `dsh-entry` | DSH host plugin shell: 5 `taichu_*` tools + resident memory-discipline prompt |

The index is a derived artifact — the source of truth is always the ledger + the caller's document chunks.

## Usage

```js
import { applyFactUpdates, verifyEvidence, factsAt } from 'taichu-memory/facts';
import { applyCognitionUpdates, cognitionFlatRows } from 'taichu-memory/cognition';
import { makePledge, overduePledges } from 'taichu-memory/pledges';

const NOW = new Date().toISOString();

// Belief change: after correction, knows automatically supersedes doesNotKnow
let cog = applyCognitionUpdates([], [{ subject: 'agent', verb: 'doesNotKnow', info: 'user deployment environment' }], { turn: 3, now: NOW }).rows;
cog = applyCognitionUpdates(cog, [{ subject: 'agent', verb: 'knows', info: 'user deployment environment' }], { turn: 9, now: NOW }).rows;
cognitionFlatRows(cog);            // → [{ verb: 'knows', turn: 9 }]
cognitionFlatRows(cog, { atTurn: 5 }); // → [{ verb: 'doesNotKnow', turn: 3 }]

// Evidence write gate: a quote not found verbatim in the source text is rejected
const source = 'user: our production runs on a TKE cluster.';
let facts = applyFactUpdates([], [{ entity: 'user', key: 'deployment', value: 'TKE', evidence: { source: 'session-42#msg-7', quote: 'production runs on a TKE cluster' } }], { turn: 9, now: NOW }).facts;
verifyEvidence(facts[0].evidence, source); // → null (passed)
factsAt(facts, 5);                         // → [] (doesn't exist yet at turn 5)

// Pledge deadline: due-but-unsettled = hard alarm
let pledges = makePledge([], { subject: 'agent', action: 'deliver the migration plan', createdTurn: 5, dueTurn: 10 });
overduePledges(pledges, 12); // → [P1] overdue
```

### State Transitions

```js
import { applyFactTransition, renderTransition } from 'taichu-memory/facts';

// Record "TKE → ACK (turn 9 change)" explicitly
const { facts: next, conflict } = applyFactTransition(facts, {
    entity: 'user', key: 'deployment',
    from: 'TKE', to: 'ACK',
    evidence: { source: 's2#t2', quote: 'switched to ACK' },
}, { turn: 9, now: NOW });
// conflict !== null → your declared `from` doesn't match the ledger's latest value
renderTransition(next[next.length - 1]); // → 'user·deployment: TKE → ACK (turn 9 change)'
```

### Evidence Signing (opt-in)

```js
import { createSigner, createVerifier, generateEvidenceKeys } from 'taichu-memory/evidence-sign';

const { privatePem, publicPem } = generateEvidenceKeys();
const signer = createSigner(privatePem);
const verifier = createVerifier(publicPem);

// Auto-sign on write
let facts = applyFactUpdates([], [/* ... */], { turn: 9, now: NOW, signer }).facts;
// evidence.sig is written automatically (hex)

// Verify on read: tampered source → reject (harder than missing quote)
verifyEvidence(facts[0].evidence, tamperedSource, verifier); // → 'signature verification failed…'
```

Without `signer` / `verifier`, behavior is identical to v0.4.x.

### Inference Chain Verification

```js
import { verifyInferenceChain } from 'taichu-memory/eval';

const { complete, gaps } = verifyInferenceChain({
    steps: [
        { conclusion: 'throughput limit raised', premise: 'system.partitionCount' },
        { conclusion: 'no scaling needed', premise: 'throughput limit raised' },
        { conclusion: 'cost manageable', premise: 'user.dataSource' },
    ],
    facts,
    atTurn: 12,
});
// complete=true → every step's premise is traceable
// gaps=[{stepIndex:1, premise:'system.latency', missingFrom:'facts'}] → unsupported step
```

### Pledge Task Graph

```js
import { makePledge, makeSubPledge, parentPledgeStatus, overdueSubPledges } from 'taichu-memory/pledges';

let pledges = makePledge([], { subject: 'agent', action: 'full cutover by 4/8', createdTurn: 1, dueTurn: 20 });
pledges = makeSubPledge(pledges, 'P1', { subject: 'dev', action: 'migration script', createdTurn: 1, dueTurn: 10 });
pledges = makeSubPledge(pledges, 'P1', { subject: 'dev', action: 'rollback plan', createdTurn: 1, dueTurn: 12 });

// Parent aggregate status (code-computed, not model-judged)
const { status, subs } = parentPledgeStatus(pledges, 'P1');
// status: 'open' | 'at_risk' (any sub broken/overdue) | 'fulfilled' (all subs fulfilled)

// Overdue sub-tasks
overdueSubPledges(pledges, 15); // → [{parentId:'P1', subId:'P3', subDueTurn:12, ...}]
```

### Retrieval (optional layer)

```js
import { openIndex, upsertChunks, searchChunks, renderHits } from 'taichu-memory/recall';

const { ok, db } = await openIndex('./ledgers/index.db');
upsertChunks(db, [{ source: 'session-42', anchor: 9, seq: 0, text: 'user: production is TKE', label: 'deployment' }]);
const hits = searchChunks(db, 'what is the deployment environment', { upTo: 12 });
renderHits(hits); // "session-42#9:0 (hit 0.62·deployment): snippet"
```

#### Vector recall (opt-in)

```js
import { syncVectors, hybridSearch } from 'taichu-memory/recall';
import { makeEmbedder } from 'taichu-memory/embedding';

const embed = makeEmbedder({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-...', model: 'text-embedding-3-small' });
await syncVectors(db, embed);
const hits = hybridSearch(db, query, queryVec, { minSim: 0.3 });
```

## DSH Plugin Shell

Mounts 5 tools + a resident memory-discipline prompt:

| Tool | Responsibility |
|---|---|
| `taichu_index` | Put source text chunks into the recall index |
| `taichu_remember` | Nine actions: facts / cognition / pledge_setup / pledge_settle / **derive** / **skill** / **alias** / **feedback** / **forget** — every fact must carry source+quote; every cognition must carry source; `asserted` disabled by default |
| `taichu_recall` | Retrieval + `upto` time gate; citations carry provenance `source#anchor:seq` |
| `taichu_brief` | Context briefing: world state + beliefs + debts + inference gaps + optional recall |
| `taichu_entities` | Entity graph (derived view): alias-merged nodes, evidence-anchored edges, as-of by `turn` |
| `taichu_deliberate` | Pre-action gate: overdue pledges / broken dependencies / cognition gaps; read-only; user adjudicates when warnings are non-empty |

### Web Panel (v0.5.0+, on by default)

A "☰ Taichu" tab in the web-profile right sidebar, eight views (seven read-only, one write — only candidate confirmation writes ledgers):

| View | Content |
|---|---|
| Overview | Ledger rows & sizes / current turn / index state (chunks · vectors · lexical or hybrid) / storage paths |
| Entity graph | Alias-merged entities + evidence-anchored links (from `/entities`), with **as-of turn** freeze, force/grid layout |
| Ledger | Raw fact / cognition / pledge rows (keyword filter); **point-in-time replay**: enter turn N, see the world as it was |
| Pledges | Open / fulfilled / broken groups, overdue flagged red |
| Candidates | Pending extraction proposals with Accept / Reject — accept goes through the same locked, evidence-gated, clock-stamped path as the CLI; reject only flips status |
| Recall | Query playground: provenance + snippet + hit ratio (+ vector sim), mode and degradation reported as-is |
| Eval | Run the bundled suite, per-case ✓/✗ |
| Revocations | Revocation log: who removed which row, why (revoke / redact / purge all audited) |

The node half is a REST API under `/api/taichu/*` with exactly **one write surface**: `POST /candidates` (confirm a pending candidate). Everything else is read-only. Guards: Host allowlist (loopback) + Origin check + fence header; the write endpoint adds a 405 method allowlist and a 64KB JSON-body cap (413). When the `webServer` service is absent (standalone MCP mode) the panel silently degrades and the tools still mount. The client is a hand-written classic script (React from the host module table) — **zero build step, zero dependencies**.

## Auto-recall, Candidate Pool, Public Benchmark (v0.9.0+)

**Auto-propose (v0.10.0)**: dictation-shaped user messages (`记住/以后/约定/别再/一律`…) are deterministically turned into candidate-pool rows by a host hook (zero model, zero tokens), verbatim-checked against the indexed message, and kept *pending* until the user runs `npm run candidates -- accept`.

- **Auto-recall (hook-level)**: a real user message triggers one retrieval and injects a budgeted, sourced section through the host's `system-prompt/assemble` contexts — never rewriting the conversation structure; tool-injected messages don't trigger it; failures degrade to "no injection".
- **Candidate pool**: model-extracted facts/aliases go through a verbatim evidence gate into a pending pool that is invisible to recall and briefing until the user accepts — either in the panel's Candidates view (`POST /api/taichu?action=candidates`) or via `npm run candidates -- list|accept|reject` (accept re-verifies the quote in both paths).
- **LongMemEval-style adapter**: `npm run longeval -- --data dataset.json` reports session-level recall@k / MRR on the official LongMemEval fields — retrieval layer only, not end-to-end QA.

## Lossless Output & Host Loading (v0.11.0)

- **Tool output must be lossless JSON**: the host snapshots tool return values, and `-0` / `NaN` / `undefined` make the whole call fail with `invalid output`. Real incident: SQLite `bm25()` returns `-0` for zero-score docs (`JSON.stringify(-0) === '0'`), which killed `taichu_recall`. Every tool now passes through `toLosslessJson` at the boundary.
- **Host peers must resolve**: if `@deepseek-ai/schemastery` / `@deepseek-ai/dsh-tools` cannot be resolved, the plugin falls back to a shim `z`, the host fails evaluating `Config` (`... reading 'validate'`), and the **whole plugin never loads** — `taichu_*` tools vanish and `/api/taichu` 404s. Install them as devDependencies aligned with your DSH version (declared as optional peers).
- Diagnose with `<root>/plugin-boot.json` (mount stages `apply-start → tools-registered → web-queued → web-registered`).

## Eval

```bash
npm run recall-eval            # single-session (11 cases, baseline 10/11)
npm run cross-session-eval     # cross-session (8 cases, baseline 6/8)
npm run bench                  # long-horizon replay: 300 turns, 20 as-of/revoke/derive/brief checks, 0 model calls (~0.3s)
npm run bench:horizon          # cross-session: 5 sessions across 30 days, 12 checks, 0 model calls (~0.2s)
```

**Cross-session benchmark** (`runHorizonBenchmark()` from `taichu-memory/horizon`): one user, five sessions on days 2/9/16/23/30 — a deployment fact overwritten (TKE-旧 → EKS), a pledge due day 20 discovered late on day 23, another pledge settled on day 16, a derivation landed on day 23 that must still reach the day-30 briefing, a mistyped password revoked plus its index chunk physically removed. Checks: point-in-time facts, cross-session recall (day-30 question hits the day-2 session), no false injection on unrelated queries, revoked facts/chunks invisible, cross-session pledge state, derivation persistence, briefing budget. Failures carry `where/fix`, not just a red cross.

Zero-model grading: author cases → retrieve → normalized quote-containment → score. Three red lines:

1. Grade against chunk full text, never snippets;
2. Suite self-check precedes grading — fake quotes are rejected before scoring;
3. Same normalization on both sides.

## Storage Engine (JSON by default / SQLite(WAL) opt-in)

Ledgers are JSON line logs: atomic write (tmp + rename), single-writer file lock, human-readable and diff-able. Past tens of thousands of rows every write rewrites the whole file — then switch to SQLite(WAL):

```bash
npm run migrate:sqlite               # one-shot migration: JSON → <root>/ledger.db + storage.json marker
npm run migrate:sqlite -- --status   # show current engine and node:sqlite availability
```

- **Same semantics**: ledgers stay append-only line logs (`rows(ledger, seq, data)`), now with transactions + WAL — single-writer/multi-reader no longer depends on an external lock, crash recovery is SQLite's job;
- **JSON stays as a mirror**: every write also lands JSON (readable, backup-able, diff-able), but **reads come from the db** — a hand-edited mirror cannot poison reads;
- **One-command rollback**: delete `storage.json` (or set `TAICHU_STORE=json`) — no migration script needed;
- **Honest degradation**: without `node:sqlite` (Node < 22.3) it falls back to JSON and `--status` says so;
- Migration is idempotent: ledgers already in the db are skipped, never overwritten.

## Shared Memory Spaces (contract first)

Multi-agent memory is not a field — it is a contract. Without one, parallel writers end in overwrites and owner-less rumours. The space layer (`lib/space.js`) ships **contract + directories**, not sync:

- **One space = one ledger directory** (`<root>/spaces/<id>/`, same layout as a single-host root) — facts/briefing/revocation/retrieval modules work unchanged; a space is just another root;
- **Four rules**: ① in-row provenance — shared writes must carry `author` and `space`, missing either is rejected; ② append-only + timeline resolution — same entity/key is never overwritten in place, readers take the newest by turn/clock; ③ revocation belongs to the author — a revocation row carries `by`, nobody deletes someone else's memory; ④ isolation by directory — cross-space reads are explicit, no implicit "search all spaces";
- **API**: `createSpace(root,id)` / `listSpaces(root)` / `appendToSpace(root,{spaceId,ledger,rows,author})` / `readSpaceLedger(root,spaceId,ledger)`; space ids and ledger names are allowlisted (`meta`/`index` excluded);
- **Out of scope** (stated): cross-machine sync, permission service, conflict-adjudication UI. Transport is a separate layer, never mixed into the contract.

## Design Red Lines

- **Governance never exceeds data volume**: every facts write must carry `evidence.source`; `quote` kind must hit the source text verbatim.
- **Code enforcement > prompt self-discipline**: conflict rejection, one-way state machines, overdue alarms, inference-chain gaps — all code-judged.
- **Boundary with TME-Agent**: `facts.dependsOn` borrows dependency-propagation but **warns only, never edits** — world knowledge is a semantic event; a human decides how to fix a broken premise.
- **Pure functions never read the clock**: every function takes `{ turn, now }`; timing is injected by the caller.
- **Index is a derived artifact**: the truth is always the ledger + the caller's document chunks.

## Provenance

The kernel disciplines were ported from dsh-novel-forge (a ledger family validated on ten-thousand-chapter data), generalized into memory for arbitrary agents.

## License

[Apache-2.0](./LICENSE)
