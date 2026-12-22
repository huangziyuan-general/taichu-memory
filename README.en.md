<p align="center"><img src="docs/logo-banner.png" alt="Taichu — append-only world-model ledger" width="560"></p>

<h1 align="center">Taichu — taichu-memory</h1>

<p align="center"><b>Others store what was said. Taichu stores the state of the world.</b></p>

<p align="center">Zero-model judgeable · Evidence-gated writes · Point-in-time replayable</p>

<p align="center">
  <a href="https://www.npmjs.com/package/taichu-memory"><img src="https://img.shields.io/npm/v/taichu-memory?color=C3272B" alt="npm version"></a>
  <a href="https://github.com/huangziyuan-general/taichu-memory/actions"><img src="https://img.shields.io/badge/tests-583%2F583_passing-brightgreen" alt="tests"></a>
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
| `store` | JSON persistence: atomic write (tmp+rename), fail-closed on corruption, `(mtimeMs,size)` parse cache |
| `recall` | Retrieval: `node:sqlite` FTS5 + CJK bigram + bm25; `upTo` time-gate; `label` enrichment; optional embedding vector recall (RRF hybrid); vector norms + decode cache |
| `briefing` | Context briefing: three-ledger view + derivations + skills + recall + inference-chain gaps packed within budget; overdue pledges, broken dependencies, conflicts and stale abstractions pinned to top |
| `decay` | Forgetting curve (v0.13.0): attention = importance + `2^(-Δt/halfLife)` — ranking and counting only, never deletion |
| `conflicts` | Conflict detection (v0.13.0): alias splits / derivation-vs-fact / duplicate entities / near-duplicate names; read-only |
| `consolidate` | Consolidation (v0.13.0): deterministic candidates + induction entries with `covers`/`evidence`; code flags stale premises |
| `revoke` | Forget channel: revoke / redact / purge, every action audited in `revocations.json`; deletion is user-initiated only (`scripts/forget.mjs` for humans) |
| `eval` | Eval kernel: pure functions for case-authoring / zero-model grading (`gradeCase` / `validateSuite` / `scoreSuite` / `verifyInferenceChain`); cross-session eval |
| `evidence-sign` | Ed25519 evidence signing (opt-in): auto-sign on write, verify on read; default off |
| `llm` | LLM semantic layer (opt-in, v0.14.0): OpenAI-compatible chat client + reply JSON parsing; unless configured, it never participates — all semantic enhancement flows through this one outbound port |
| `semantic-extract` | Semantic extraction (v0.14.0): LLM mines facts / alias candidates from source text; the candidates join the same pending pool and still pass the evidence gate — "fetch more" does not loosen governance |
| `consolidate-llm` | Consolidation drafting (v0.14.0): LLM writes only the summary / pattern text; `covers` / `evidence` are bound deterministically by code — a stale premise is still flagged by code |
| `eval-e2e` | End-to-end eval (v0.14.0): deterministic grading of "did the answer elements reach the material" + opt-in LLM judge (reference column, does not change the score); `scripts/e2e-eval.mjs` |
| `sync` | Shared-space transport layer (v0.14.0): exchange packs (content-fingerprint dedup, idempotent replay, tampered packs rejected whole) + file-dir / HTTP adapters; semantics untouched, timeline conflict resolution stays on the read side |
| `sync` baseline+delta (v0.16.0) | `buildBaseline`/`buildDelta`/`absorbBaseline`/`absorbDelta`: a baseline pack carries all rows + all fingerprints and is absorbed once (idempotent); a delta pack carries only post-baseline rows and must carry `baselineId` — a delta without its baseline is rejected (a delta with no baseline reference loses rows). Merge/dedup/reject all reuse `applyExchange` |
| `learning` | Learning loop (v0.15.0): a broken / overdue pledge auto-sediments a lesson; failing skills emit a fix-signal; same-kind tasks check lessons before starting — zero-model verdicts, products only enter the candidate pool (evidence gate + human confirmation), never written straight to the ledger |
| `agent-loop` | Agent-loop thin shell (v0.15.0): plan (goal → pledge DAG) → act → reflect (per-step skill write-back + settlement + lesson candidate) → stop-and-escalate; planning leans on the ledger, not a black box; out-of-registry actions are explicitly rejected |
| `mcp` + `scripts/mcp-server.mjs` | MCP stdio surface (v0.16.0): all 7 `taichu_*` tools packaged as an MCP server for any MCP client (Claude Code / Cursor / any compatible agent); protocol layer is pure functions, zero-dependency (hand-written JSON-RPC, no SDK); execution bodies are the same tools — going through MCP loosens no governance |
| `pii-gate` | Memory Defense write gate (v0.16.0): high-signal pattern table (tokens / private keys / passwords / national ID / phone / bank card / email), pure rules, zero model; `piiPolicy` tri-state off (default) / redact (verbatim content replaced by `[REDACTED:<pattern>]` before indexing) / block (rejected) |
| `pages` | Standing pages (v0.16.0): `remember action=page` registers a question + deterministic recipe; `action=pages` renders the answer **at read time** — pages are derived views, answers never stored, the ledger changes so the answer changes; optional LLM drafting rewrites presentation only |
| `embedding-local` | Local ONNX vector source (v0.16.0, opt-in): `onnxruntime-node` + local weights, text never leaves the machine; absent → degrades to lexical. Three vector tiers share `syncVectors` + RRF fusion |
| `canvas` | Symbolic task canvas (v0.17.0): ledger DAG → Mermaid, rendered by pure code — every `node_id` is a ledger row (P3 / K1) you can trace back to the source; budget ceiling drops oldest non-alert nodes (dropped count made explicit; **broken / at_risk never cut — better over-budget than hide a breach**) |
| `retention` | Hot/cold tiering (v0.17.0): stale chunks drop out of default auto-recall, **cold ≠ deleted** (physical deletion still has exactly one channel: `forget`); `includeCold` retrieves cold rows at the tail; `retentionTurns=0` (default) = all-hot, zero behavior change |
| `import` | External memory import (v0.17.0): Mem0 / JSON line logs → candidate pool, never endorsed as distilled fact; missing entity/key is not guessed (goes to `unverifiable`, human completes it), no quote → marked `unverified`, clock defaults to a backfill anchor (no faking "was said at turn N"); `scripts/import-memory.mjs` |
| `pages` pyramid recipes (v0.17.0) | `scenario` (L2: per-key current values of one entity, cross-scene change history kept) and `persona` (L3: all current facts of an entity + landed abstractions mentioning it — aggregate only, never invented); fully deterministic, view-labelled |
| `pledges` claim primitives (v0.18.0) | `claimPledge` / `releasePledge` / `readyPledges` (mirrors beads' `bd ready` / `bd claim`): a claim is a **ledger row field** (competitors must see each other, so it is stored), leases expire and the next agent can take over; the ready list = no open blocker + no active lease + parent chain not broken; settle auto-clears leases. Multi-agent surface, zero behavior change for single-session use |
| origin channel (v0.18.0) | optional `origin` on fact / candidate / skill / imported rows (user by default / agent / import / tool, allowlist, dirty values throw) — stamps "whose mouth this came in through", orthogonal to `evidence.source` (where the content came from); auto-extraction marks `agent`, import marks `import`, human paths omit the field (zero drift for old data) |
| `retention` version-cold (v0.18.0) | `markSuperseded` / `currentOnly` / `supersededCount`: superseded values of a changed key leave default recall (cold by *version*), full history stays in the ledger; union with time-cold; rows without a rowId are never marked (a wrong mark is worse than a missed one) |
| `longeval` dual retrieval metrics (v0.18.0) | any-hit@K (≥1 required source in top-K) and strict recall-all@K (all required sources in top-K) reported on separate lines, plus a deduplicated hit-ratio (never > 1); the report states explicitly that this is a retrieval-layer measure, not end-to-end QA |
| sleeptime auto-consolidation (v0.18.0, opt-in, zero model) | `sleeptimeEnabled` + `sleeptimeEvery`: every N skill settlements run one background pass "deterministic consolidation candidates → `bindConsolidationEvidence` (zero-model binding) → `applyAbstractions` full code gate". The trigger is only a timer; every judgment stays in the gate; counter lives in `meta.sleeptime`, off by default |
| `store` snapshot digest (v0.18.0) | `snapshotDigest(root)`: SHA-256 combined fingerprint over all ledgers + meta (the keepable discipline subset of letta's git-versioned memory tree) — take one fingerprint photo before rollback/migration; pure read, zero writes; a corrupted ledger fingerprints as null (never as empty) |
| `doctor` memory-tree audit (v0.18.0) | `memoryDoctor` (mirrors letta's /doctor): standing pages eating briefing budget / candidate-pool backlog / fragmented entities (time for a scenario page) / mass stale abstractions — suggestions only, no verdicts (same posture as `storageAdvice`) |
| `handoff` (v0.19.0) | Workflow handoff protocol (mirrors ai-memory's claim-once handoff): `makeHandoff` derives the handoff snapshot **deterministically** from existing ledgers (open pledges / overdue / at-risk / candidate count — no invented memory), `claimHandoff` is a one-way state machine open→claimed (a second agent cannot steal it), `taichu_brief` pins unclaimed handoffs to the top |
| `compact` (v0.19.0) | Extractive cold compaction (deterministic version of ai-memory's extractive compaction): keys with ≥3 value changes collapse into a durable suggestion — superseded values leave default recall but **none are deleted** (as-of replay still sees them); `toPool=true` sends the suggestion to the candidate pool (still through the evidence gate); `action=compact` defaults to suggestions only |
| access-weighted decay (v0.19.0) | `accessFactor` / `usedAccess` / `attentionScoreWithAccess` (ai-memory's access reinforcement): sources genuinely marked `verdict=used` get a `1+log2(1+n)/4` boost (monotonic, log-capped); `factsDigest` / `assembleBriefing` take the feedback ledger; no feedback = byte-identical old behavior |
| `capsule` + `scripts/capsule.mjs` (v0.19.0) | Single-file memory capsule (Memvid-style portable migration): 12 ledgers + meta packed into one copyable file (index.db, a derived artifact, stays out), SHA-256 per-ledger fingerprints, tamper/truncation rejected whole-pack; unpack is human-initiated and never overwrites live ledgers; `npm run capsule` |
| vector model binding (v0.19.0) | `syncVectors` stamps the model fingerprint into `vecmeta` (Memvid's ModelMismatch discipline): a model switch (including "legacy store has no fingerprint = unknown origin") invalidates and re-embeds the whole vector table; `vecSearch` / `hybridSearch` reconcile on read — mismatch → degraded, no silent dirty results; default `''` = no check (zero change for old callers) |
| `eval-e2e` dual-column cost (v0.19.0) | `contextFootprint` (Memori's LoCoMo reporting method): benchmarks report accuracy **and** "avg N chars ≈ M tokens per question (estimation, not billing)" side by side — reporting hit-rate alone hides how much context each answer cost |
| `recall` five-dimension scoped search (v0.20.0) | `searchChunks` gains a `scope` (user/agent/app/project/session, EverOS-style orthogonal dimensions): write side stamps dimensions into chunk `label` via `scopeTag`, read side filters post-hit on **whole-token exact match** (prefixes never bleed: `project:alpha` does not hit `project:alpha2`); absent dimensions are unrestricted, omitting `scope` = full scan (zero change), untagged chunks are invisible under scoped search (prefer few over mixed) |
| `ledger-md` human-readable export (v0.20.0) | Ledger JSON line logs → entity/key-grouped Markdown (EverOS/memU's "readable source of truth"): `factsToMarkdown` / `skillsToMarkdown` / `ledgerToMarkdown` render deterministically (byte-stable, git-versionable); the view **never writes back** to the ledger (changes go through the fact/forget channels); `scripts/export-md.mjs` (`npm run export-md`) |
| `skills` crystallization ladder (v0.20.0) | `crystallizableSkills` (MemOS L1 traces → L2 policies): a pure read-side scan of execution history that flags skills with `uses ≥ minUses` and `successRate ≥ minSuccessRate` as crystallization candidates (advice text) — **suggestions only, no automatic tier jump** (marking durable / abstracting is a human decision); defaults minUses=3 / minSuccessRate=0.5, ordered by usage |
| `sync` read/write permission separation (v0.20.0) | Exchange packets gain a `grants` field (MemOS's writable/readable cubes): `buildExchange` / `buildBaseline` / `buildDelta` accept `grants={readBy,writeBy}` (with `'*'` wildcards); receiving side validates writes via `as` (own identity) in `applyExchange` / `absorbBaseline` / `absorbDelta` — a managed packet whose `writeBy` excludes the receiver is rejected whole (readable, not writable: write to your own cube, not the peer's); `checkGrants` is a pure function; **default (legacy packets) = peer parity, zero change** |
| `web` capability health report (v0.20.0) | Fail-loud (EverOS/MemOS): when embeddings are misconfigured, hybrid search silently degrades to lexical and callers get "normal-looking" results. Now: `capabilityHealth` (pure function) checks index/lexical/hybrid each for "is it ready / why not / how to fix" (including model binding: query model ≠ stored model → unavailable, cross-geometry cosine is meaningless); `GET /capabilities` always returns 200 with the report; `GET /recall?expect=hybrid` explicitly requesting hybrid without it → **422 CAPABILITY_UNAVAILABLE, no silent lexical fallback**; omitting `expect` keeps the old silent degradation (zero change) |
| `nl-correct` natural-language correction (v0.20.0) | `nlCorrection` / `nlCorrections` (memU's NL feedback): NL is the *intent*, a verbatim quote is the *evidence* — locate the old ledger row by exact `entity`+`key` lexical match (latest wins), missing quote fails loud ("paraphrase is not evidence, quote the source line"); output is a correction candidate for the pool (`origin=user`, audit note "old value → new value + located row"), human accepts before the ledger changes (still through the evidence gate); same-value = idempotent, not pooled; `taichu_remember` gains a `correct` action (24th) with batch `corrections` param |
| ACT-R memory activation (v0.21.0) | `actrActivation` / `accessHistoryTurns` (MemoryBear's forgetting engine): `R = offset + (1-offset)·exp(-λt / Σ I·t_k^(-d))` — recency + full access history + importance fused into one activation value, with an offset floor ("old but not forgotten" has a mathematical anchor, not a tuning fudge); access history comes from the feedback ledger (real `used` hits, turn-number clock); pinned rows activate at 1; pure function, **opt-in, default-off** |
| `forget-plan` quota-driven forget plan (v0.21.0) | `forgetPlan` (deterministic version of MemoryBear's ForgetService): "if converging to `memoryLimit`, which rows to revoke (weakest ACT-R activation first) and why" — **plan only, no ledger write**; execution goes through the existing `forget` (revoke = soft, audited); three protections: pinned rows never planned, hub entities (≥ threshold keys) untouched, `overQuota` reported honestly; `action=forget-plan` defaults to health-check only (no plan without `memoryLimit`) |
| compact suggestions with `covers` (v0.21.0) | `compactSuggestions` gains `covers` = the rowIds of superseded old rows (MemoryBear's fusion-keeps-provenance): compaction output now plugs into the existing abstraction premise-tracking (if a covered row is changed/revoked, code surfaces "the basis for this compaction moved"); old rows lacking `rowId` are honestly not linked (wrong link is worse than missed link); candidate note records the `covers=N` count |
| deterministic reflection channel (v0.21.0) | `reflectionCandidates` (actionable version of MemoryBear's Layer-2 reflection sweep): `detectConflicts`'s alias-split / near-duplicate-entity findings become deterministic alias candidates for the pool (human confirms before landing, still through the evidence gate); semantic calls (stale derivation / suspected entity merge) come out as `reviews` text, **not** pooled (semantic adjudication is not the code's job); wired into sleeptime via `sleeptimeReflect` (default-off, same opt-in discipline) |
| hard / pinned constraint flags (v0.21.0) | fact rows gain optional `hard` (Trail-code's always-follow): overriding a hard fact across turns **requires a ≥4-char `overrideNote`** (changing the rule is fine, silently routing around it is not); the change is fixed into a `hardOverride={of, note}` audit; `pinned` (MemoryBear's permanent marking): ACT-R activation stays 1 and the row never enters forget plans; flags stored only when explicitly `true` (no field by default, zero drift for old data) |
| pre-write conflict surfacing (v0.21.0) | `surfaceConflicts` (engram's conflict surfacing + Trail-code's trail check): a proposed write is scanned against the ledger — `conflicts` = the current row it would supersede (carrying origin/note/turn/hard/pinned/importance: who/when/why) + `related` = same-entity other keys & same-key other entities; **pure read, no write, no blocking** — `action=facts` returns a new `surfaces` field (additive, zero change by default), `action=check` does a pre-write batch scan (ledger not touched at all) |
| `trust` provenance ceiling (v0.22.0) | `capTrust` / `rowTrust` (sleep's safety trust ceiling): a record **can never be more trusted than its source** — user→verified, agent/tool→observed, import→speculative (external black-box distillation is not endorsed); a request above the ceiling is clamped back **and reported as `capped`** (audit point, never silent); unknown provenance fails closed to the floor; candidate-pool `trust` field passes through (autoPropose lands at observed) |
| dual clock + validity interval (v0.22.0) | fact gains optional `eventAt` (written only when the record **states a date**; back-dated states aren't passed off as newer claims) + `validUntil` (bi-temporal "invalidate, don't delete", Zep's interval semantics); `eventClockOf` / `adjudicateByEvent` adjudicate conflicts by **event time** (sleep's ts/event_at names the older side), missing clocks sort conservatively early, never guessed; `isExpired` is a pure check, never deletes; only explicit fields are written, zero drift for old data |
| candidate-pool refusal lockout (v0.22.0) | `addCandidates`'s `suppressed` (sleep's refused_collision): a proposal whose content a human **rejected** (a rejected audit row is in the pool) is not re-pooled by the next auto-extraction — a refusal is a verdict, not a queue entry; a one-char content change is a new fact and pools normally; unlock by changing content or clearing the audit row; `suppressRejected=false` restores the old behavior; suppressions are reported honestly (who blocked it, which row it matched) |
| zero-model cross-session preference mining (v0.22.0) | `mineRecurring` (deterministic version of sleep's mine.py): a recurring directive (signal words: always/一律/never/prefer…) appearing in **≥2 unrelated sessions** is the cheapest evidence it's a standing preference, not one-off context (a repeat within one session is a repeat, not a pattern — cross-session is what counts). Output is the person's **own words** (not a paraphrase), trust=observed (repetition ≠ confirmation); zero model, still runs on a night when the network is down; `recurringToProposals` turns it into candidates, human confirms before it lands |
| self-instruction quarantine (v0.22.0) | `isSelfInstruction` (sleep's safety third gate): machine-produced instruction-shaped text / injection payloads **never become candidates** — "a machine-generated prompt cannot claim user provenance"; anchored to strong markers at the head, a project note that merely *quotes* a marker doesn't count (prefer a miss over a false positive on real user directives). `selfIsolation` three states on the auto-extract candidate gate: **off (default, zero change) / report (mark, don't block) / quarantine (block + warn)** |
| kind-aware lifetimes (v0.22.0) | `quietWindow` (sleep's KIND_LIFETIME table): how long quietness is normal depends on kind — fact short, preference long (a statement about a person, and people are slow), warning longest; **the rationale travels with each number** (so the next reader can't "tidy" it back). Pure read, names but never drops or demotes; unknown kind = flat default (zero drift); an explicit keep-window silences the checks (a parking decision must be expressible) |
| stalled-queue three questions (v0.22.0) | `stalledQueueFindings` (feeds `memoryDoctor`): three different silences for a quiet candidate are **three different facts** — nobody re-learned it / nobody ever saw it / served ≥2 times and ignored (each paired with an action: confirm·keep / batch reject / adjudicate, don't wait); all report-only; zero change without `currentTurn` |
| claim + pointer injection (v0.22.0) | `indexedHit` / `headClaim` (sleep's indexed-by-default): a long observation is injected as its opening claim (backing off to a sentence boundary, never a half-sentence) plus a "fetch the full text" pointer; missing full text falls back to snippet (zero change); `showFull` ≈ --full |
| selective archive (v0.22.0) | `selectiveArchive` (sleep's selective-archive discipline): a compaction pass archives **only the old rows of the keys it actually produced a suggestion for**; unconsumed keys stay in the buffer — a half pass never drains the buffer, never re-reads what it already archived; the report counts (moved/remaining/unconsumed) reconcile |
| honest replay + health hygiene (v0.22.0) | `replayVerdict` (two arms with the same prompt → reports "measured nothing", doesn't fake a no-difference) + `healthHygiene` ("last change" ≠ "last check"; a skipped check leaves a reason + consecutive-skip count — silent non-runs don't get dressed up as a healthy store); pure functions, consumed by benchmarks / sleeptime |
| entity-linked retrieval lane (v0.23.0) | `entityLane` (mem0's third retrieval signal, "entities linked across memories for retrieval boosting"): query terms that hit a **registered entity or alias** pull that entity's current facts into the lexical/vector RRF — "user" reaches `用户·env` even when the chunk text never says the word; no vectors needed, pure lexical, zero-model; `entityLane` default off = old two-lane search, zero change |
| explainable recall (v0.23.0) | `explain` / `renderHitsExplain` (agentdb's explain_recall): hits carry `contrib` (which lanes pushed them up: lexical / vector / entity), rendered as a `［lexical+entity］` lane tag — "how did this rank" is readable, not guessable; pure annotation, ledger untouched; off by default |
| temporal awareness (v0.23.0) | `temporalIntent` / `temporalEntityLane` (mem0's temporal reasoning, lexical approximation): "turn N / earlier / last week" → as-of picks the old instance; "now / currently" → the current value; **word-trigger only** (intent classification would cross the zero-model line); unrecognized = default (zero change); `temporalLane` off by default |
| read-side reconcile (v0.24.0) | `reconcileFacts` (the lexical version of dsh-prime-memory's reconciler discipline): re-check **already-recorded** facts against their source text — three states `supported` / `superseded` / `unverifiable`, with **missing evidence always `unverifiable`, never "contradicted"** (a false positive drives someone to "fix" a memory that was right all along); quote grounding gate (≥4 chars, whitespace-normalized, ungrounded → downgrade); read-only, never writes the ledger; to delete go through the `forget` channel; remember `action=reconcile` always available |
| topN usage + explicit obsolete (v0.24.0) | `usageStats` / `obsoleteTargets` (prime-memory's recall-usage / -1-score shape): **entering the recall board counts as an attempt, a `used` verdict counts as a use**, `rate = used/attempts` ("recalled but unused" ≠ "never recalled" — two different facts, kept out of one counter); `verdict=obsolete` + `target:{entity,key}` lets a person declare a memory obsolete → `forgetPlan(obsoleteFirst)` queues it ahead of weak activation; observations write only to the feedback ledger (separate from the memory body), deletion still goes through `forget` (revoke audit); remember `action=usage` / `obsolete` |
| pure-rule noise gate (v0.24.0) | `isNoisyStream` (the pure-rule shape of honcho's organizer/bots.py): machine-stream fingerprinting (**majority common prefix** opening ≥70% = templated signal; equidistant intervals = schedule signal; two signals → high / one → low), hooked before autoPropose — alerts/CI/webhook forwarding are not the person's preferences, high blocks, low only warns; zero-model, zero-database, `noiseGate` off by default = zero change |
| write-side near-duplicate gate (v0.25.0) | `dupGate` (the lexical version of llm-wiki's similarity gate): a new fact is checked against the **current values of other keys on the same entity** — normalized-equal value = the same fact under a different key (the top rot source), Jaccard ≥ threshold = near-duplicate; **report-only, never blocks** (same discipline as `check`: surfacing is a signal, not a rejection). Wired into `action=check` (duplicates section) + `dupPreFilter` pre-screen before autoPropose pools a duplicate. Lexical-only (Taichu ships without embeddings by default, and vector similarity would cross the zero-model line); thresholds are calibratable by replaying against your own ledger |
| heal action list (v0.25.0) | `healReport` (the lexical version of llm-wiki's heal pass): reconciles open reconcile verdicts (unverifiable/superseded) × quiet windows × usage rates into one **review queue, one action per row** — `reaffirm` (still in use → pin + re-evidence) / `re-revise` (quiet or zero-use → drop-and-rewrite) / `forget` (superseded old value → droppable, history kept by default). "Found it → tells you what to do"; proposes, never adjudicates — execution stays on the existing channels; remember `action=heal` is read-only |
| supersedes version chain (v0.25.0) | `versionChain` / `chainRowIds` (the lexical version of llm-wiki's `derived_events` discipline): a cross-turn value change carries `supersedes:` = the displaced row's `rowId` (written **only when the displaced row actually has one** — no guessing, old data zero drift). Walks the full version line for an entity·key without inferring from turn order, reports `gaps` where a chain link is missing; `forget` accepts `chain={entity,key}` to revoke the whole version line, one audited revoke per row |
| PII checksum refinement (v0.26.0) | `refinePiiHits` (mnemon's mask.go discipline, "patterns, checksums, no model"): bank-card / ID-card regex hits are confirmed against a check digit before redaction — Luhn for cards, GB 11643 mod-11 for Chinese ID cards. An order number that fails Luhn no longer gets masked; a real card/ID still does. Key/password patterns have no check digit to test, so they stay fully trusted. `piiRefine` off by default = the old over-report surface, bit-for-bit |
| commitment axis (v0.26.0) | `COMMITMENTS` / `commitmentOf` / `filterRejectedClaims` (cairn's claim-qualification commitment enum, lexical): a fact carries how strongly it is held — `adopted` (a current claim) / `considered` (weighed, not decided; briefed as "·only considered") / `rejected` (a rejection is still a judgment: kept in the ledger, but pulled out of every injected surface). Old rows without the field = `adopted`, so existing ledgers are zero-drift; auto-extracted candidates are auto-stamped `considered` when `commitmentAxis` is on |
| reconfirmation typing (v0.26.0) | `dependencyWarnings` now types the two failure shapes cairn's CONTEXT.md separates: a dependency whose value **changed** is a *challenge* (the conclusion may still hold — the action is to re-confirm, not to revoke); one that **vanished** is *broken* (the premise is gone). `stale` rows carry `challenge: true`; the briefing wording follows the split instead of calling everything "stale" |
| `dsh-entry` | DSH host plugin shell: 7 `taichu_*` tools (remember carries 30 actions) + resident memory-discipline prompt |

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

Mounts 7 tools + a resident memory-discipline prompt:

| Tool | Responsibility |
|---|---|
| `taichu_index` | Put source text chunks into the recall index |
| `taichu_remember` | Thirteen actions: facts / cognition / pledge_setup / pledge_settle / **derive** / **skill** / **alias** / **feedback** / **propose** / **candidates** / **consolidate** / **abstractions** / **forget** — every fact must carry source+quote; every cognition must carry source; `asserted` disabled by default |
| `taichu_recall` | Retrieval + `upto` time gate; citations carry provenance `source#anchor:seq` |
| `taichu_brief` | Context briefing: world state + beliefs + debts + inference gaps + optional recall |
| `taichu_entities` | Entity graph (derived view): alias-merged nodes, evidence-anchored edges, as-of by `turn` |
| `taichu_facts` | Structured fact lookup (read-only): filter by entity/key/value + `asOf`, returns current values or the world as of turn N — the digest caps at 40 rows, so use this to query a specific key |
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

The node half is a REST API under `/api/taichu/*` with exactly **one ledger write surface**: `POST /candidates` (confirm a pending candidate). There is also `POST /panel-settings`, which writes behavior knobs to `<root>/settings.json` (non-ledger, allowlisted and type-checked, takes effect after restarting dsh). Everything else is read-only. Guards: Host allowlist (loopback) + Origin check + fence header; the write endpoint adds a 405 method allowlist and a 64KB JSON-body cap (413). When the `webServer` service is absent (standalone MCP mode) the panel silently degrades and the tools still mount. The client is a hand-written classic script (React from the host module table) — **zero build step, zero dependencies**.

## Auto-recall, Candidate Pool, Public Benchmark (v0.9.0+)

**Auto-propose (v0.10.0)**: dictation-shaped user messages (`记住/以后/约定/别再/一律`…) are deterministically turned into candidate-pool rows by a host hook (zero model, zero tokens), verbatim-checked against the indexed message, and kept *pending* until the user runs `npm run candidates -- accept`.

- **Auto-recall (hook-level)**: a real user message triggers one retrieval and injects a budgeted, sourced section through the host's `system-prompt/assemble` contexts — never rewriting the conversation structure; tool-injected messages don't trigger it; failures degrade to "no injection".
- **Candidate pool**: model-extracted facts/aliases go through a verbatim evidence gate into a pending pool that is invisible to recall and briefing until the user accepts — either in the panel's Candidates view (`POST /api/taichu?action=candidates`) or via `npm run candidates -- list|accept|reject` (accept re-verifies the quote in both paths).
- **LongMemEval-style adapter**: `npm run longeval -- --data dataset.json` reports session-level recall@k / MRR on the official LongMemEval fields — retrieval layer only, not end-to-end QA.

## Lossless Output & Host Loading (v0.11.0)

- **Tool output must be lossless JSON**: the host snapshots tool return values, and `-0` / `NaN` / `undefined` make the whole call fail with `invalid output`. Real incident: SQLite `bm25()` returns `-0` for zero-score docs (`JSON.stringify(-0) === '0'`), which killed `taichu_recall`. Every tool now passes through `toLosslessJson` at the boundary.
- **Host peers must resolve**: if `@deepseek-ai/schemastery` / `@deepseek-ai/dsh-tools` cannot be resolved, the plugin falls back to a shim `z`, the host fails evaluating `Config` (`... reading 'validate'`), and the **whole plugin never loads** — `taichu_*` tools vanish and `/api/taichu` 404s. Install them as devDependencies aligned with your DSH version (declared as optional peers).
- Diagnose with `<root>/plugin-boot.json` (mount stages `apply-start → tools-registered → web-queued → web-registered`).

## Ledger Timeline Semantics & Cross-Session Turns (v0.12.0)

Fixes a class of "green unit tests, broken across sessions" bugs — all of them timeline inconsistency:

- **Cross-session turn translation**: the model passes a *session-local* turn (every new session restarts at 1), but the ledger must be one globally monotonic timeline. Without translation, session #2's turn 1 is forever smaller than session #1's turn 300, and "latest value wins" silently hides the newer write on **every** read path. On a session's first write the plugin records the ledger's `lastTurn` as that session's base, then stores `ledgerTurn = base + sessionTurn`; `dueTurn` is shifted by the same base (relative deadlines preserved). Responses return `turn` (ledger) plus `sessionTurn` (what you passed), and read paths (`taichu_brief` / `taichu_entities` / `taichu_deliberate` / `taichu_facts`' `asOf`) apply the same translation. Intra-session backfill is still marked `backfilled`, and `strictTurns` still rejects it.
- **Judgement follows the timeline, not the array tail**: `applyFactUpdates` / `applyFactTransition` now resolve "same-anchor change" and "idempotent skip" via `latestFactRows(upTo: turn)`. With the old array-tail lookup, one backfilled row made same-anchor changes unguardable and made legitimate state changes silently disappear.
- **Parent pledges honour their computed state**: once `parentPledgeStatus` reports `fulfilled`, `pledgesDigest` / `overduePledges` stop listing it as open/overdue; `settlePledge` validates "settle not before create" for pledges without a `dueTurn` too.
- **`taichu_facts`**: structured facts finally have a lookup path (previously only the 40-row briefing digest). Filter by entity/key/value, optional `asOf`, read-only.
- **Auto-extraction anchors survive restarts**: the in-memory counter used to restart at 0 and overwrite chunk `anchor=1`, replacing the source text that older evidence pointed at; the next anchor is now derived from the index.

## Performance, Forgetting, Conflicts & Consolidation (v0.13.0)

### Performance: remove the constants from "read-all / rewrite-all"

`npm run bench:perf` prints reproducible numbers (10k ledger rows, 10k index chunks, 10k × 128-dim vectors; local measurements):

| Path | Before | After | How |
|---|---|---|---|
| Read a 10k-row ledger (avg of 100) | 6.5ms | 0.06ms | In-process parse cache keyed by `(mtimeMs, size)` — any writer changes `stat`; write-through after every atomic write; failures are never cached |
| Batch-write 100 facts | O(N·M) rescan per item | O(N) snapshot + incremental (10k rows in 460ms) | `applyFactUpdates` builds `latestFactRows` once and replaces the per-key snapshot as rows are appended |
| Index 10k chunks | 15.5s | 0.11s | Index DB uses WAL+NORMAL, one transaction per batch, and new chunks no longer run a full FTS5 table DELETE |
| Vector full scan (10k × 128) | recomputed both norms per query | 16ms cold / 13ms warm | Norm stored in `vectors.norm` + bounded decode cache (no BLOB reads on repeat queries). Zero-dependency means no ANN — the measurement is the honest boundary |

Single-fact writes on a 10k-row ledger still cost ~8ms (read 10k + rewrite 10k is inherent to a JSON line log); switch to the SQLite engine at the next order of magnitude.

### Forgetting curve: attention only, never deletion

`lib/decay.js`: recency `2^(-Δt/halfLife)`, attention = `0.5 × importance + 0.5 × recency`.

- **Important things age well**: an importance-100 old fact can outrank a default-importance new one;
- **Briefing**: facts sorted by attention, low-weight rows are trimmed first under budget; dormant rows (long unchanged, low importance) are counted, not hidden — `(M dormant: not deleted, just ranked lower)`;
- **Recall**: when `turn` is given, hits are reweighted by chunk-anchor distance from the latest anchor (anchors are index-local; point-in-time gating still belongs to `upto`);
- **Configurable**: `decayHalfLifeTurns` (default 100, 0 = off); without `turn`/`currentTurn` behaviour is identical to the previous version.

### Conflict detection: believing two contradictory things is worse than forgetting

`lib/conflicts.js` detects four classes deterministically. They surface in `taichu_brief` (hard-warning section) and `taichu_deliberate` (when relevant to the action). Read-only — nothing is written:

| Type | Rule | Fix |
|---|---|---|
| `alias-split` | one alias pointed at different canonicals over time | unify the canonical name or revoke the old mapping |
| `derivation-vs-fact` | derivation conclusion differs from the fact at the same key (as-of aware) | re-derive, or correct the fact |
| `duplicate-entity` | two entities share identical values on ≥2 keys | register an alias and merge timelines |
| `near-duplicate-entity` | entity names differ only in whitespace/case | register an alias before timelines fork |

`taichu_brief` now returns a `conflicts` count; conflicts never enter recall — they are "the ledger's own books", not world knowledge.

### Consolidation: episodic → semantic, only with premises

`lib/consolidate.js` + a new `abstractions.json` ledger (`taichu_remember action=consolidate` / `abstractions`):

- **Deterministic candidates** (zero model): a key changed ≥3 times → `pattern`; an entity with ≥3 keys → `summary`. Candidates are only "this looks worth abstracting";
- **Enforced on submit**: `kind` (summary / pattern / preference), `text`, `covers` (ledger rowIds of premises, non-empty) and `evidence` (verbatim quotes through the same gate as facts); **future premises are rejected** (a cover's turn must be ≤ the submit turn);
- **Premise decay is code-decided**: a cover row superseded by a newer value → `stale`; revoked/erased → `broken`; stale abstractions go to the briefing's hard-warning slot;
- **Abstractions are not facts**: they get their own briefing section labelled "induction, not fact", with the premise count; `forget target=abstractions` can revoke them.

## Semantic Layer, End-to-End Eval & Shared Sync (v0.14.0)

These fill the **semantic intelligence layer** — the part Taichu deliberately leaves out (extraction, induction, quality, scale, cross-machine). All of it holds one red line: **the LLM only "fetches more precisely / abstracts better / judges fairly"; the governance gates (evidence, premises, point-in-time, revocability) are not loosened by a single line.** Everything is off by default — pure-library users stay zero-perception and zero-network.

### Semantic layer: the LLM comes back, but never into the ledger (opt-in)

`lib/llm.js` + `lib/semantic-extract.js` + `lib/consolidate-llm.js`, configured by `llmEnabled` (default `false`):

- **Semantic extraction** (`taichu_remember action=propose_llm`): hand source text to an LLM to mine fact / alias candidates; the output flows through the *same channel* as deterministic `auto-propose` — into the pending pool, verbatim through the evidence gate, waiting for a human `accept`. A quote the LLM fabricated fails the gate and is dropped. "Fetch more" ≠ "bypass the gate."
- **Consolidation drafting** (`action=draft_abstractions`): hand deterministic candidates to an LLM to draft the one-line summary + kind. `covers` / `evidence` are **bound deterministically by code** from the candidate and the fact rows — the model decides "how to phrase it", never "what it is based on." The draft is input to `action=consolidate` and still passes the full `applyAbstractions` gate (future premises rejected, stale flagged by code).
- **Auto semantic extraction** (`autoProposeSemantic`, default off): when deterministic extraction doesn't fill `maxPerMessage`, the LLM re-mines the same source text to top up, through the same evidence gate.
- Outbound discipline matches embedding: without `llmBaseUrl` / `llmModel` it never participates; silent egress is a betrayal. Failures degrade to the deterministic path and report `reason` honestly.

### End-to-end eval: did the answer reach the material?

`lib/eval-e2e.js` + `scripts/e2e-eval.mjs` (`npm run e2e-eval`):

- The retrieval layer (LongMemEval) only proves "can it be found." It does not prove "did memory actually help." The e2e metric: **given the material memory pushed into context (briefing + full recall chunks), are the expected answer elements present** — if so, the closed loop delivered what should be known; if not, the budget trimmed it / recall missed / the time-gate blocked it wrongly.
- Grading is always zero-model (normalized element-containment, same `normalizeForGrade` as `eval.js`); the LLM judge is opt-in (`--judge-model`) and its verdict is only a **reference column** — it does not change the deterministic numbers, so swapping/losing the judge never drifts the regression.
- Default runs the bundled `test/fixtures/eval/e2e-suite.json` (self-contained material, zero network / zero model); `--corpus` + `--recall-suite` feed the retrieval suite's hits in as the material, measuring the whole chain.

### Shared-space sync: the transport layer above the contract (the stated boundary, now built)

`lib/sync.js` + `scripts/sync.mjs` (`node scripts/sync.mjs …`):

- space.js fixes four contracts (in-row provenance / timeline resolution / author-only revocation / directory isolation); "how do rows move between two directories" was unbuilt. This module only **transports and dedupes**, semantics untouched:
- **Exchange packs** = a batch of sealed rows (must carry `author`; owner-less rows cannot enter a pack). The receiver records receipts by **content fingerprint** (sha1 of canonicalized JSON + author), so replay is idempotent; a tampered pack (fingerprint mismatch) is rejected whole — a half-merge is more poisonous than a whole reject.
- **No conflict arbitration**: appending the remote row completes the merge; same entity/key old-vs-new is resolved by the read-side timeline (ledger-core). The transport never decides "which side is right."
- Two adapters, one merge path: a file exchange directory (drop-box semantics, zero-dep) and HTTP push/pull (opt-in egress, zero-dep — Node 22+ built-in fetch).

## Eval

```bash
npm run recall-eval            # single-session (11 cases, baseline 10/11)
npm run cross-session-eval     # cross-session (8 cases, baseline 6/8)
npm run bench                  # long-horizon replay: 300 turns, 22 as-of/revoke/derive/brief checks, 0 model calls (~0.3s)
npm run bench:horizon          # cross-session: 5 sessions across 30 days, 14 checks, per-session turns restart at 1 (~0.3s)
npm run bench:perf             # performance numbers: 10k-row ledger / 10k chunks / 10k vectors
npm run e2e-eval           # end-to-end: did the answer elements reach the material (zero-model; opt-in LLM judge)
npm run export-md          # ledger → human-readable Markdown (readable source of truth, git-versionable)
npm run capsule           # single-file memory capsule (pack / unpack, migration backup)
```

**Cross-session benchmark** (`runHorizonBenchmark()` from `taichu-memory/horizon`): one user, five sessions on days 2/9/16/23/30, each session numbering its turns **from 1 again** (real-host semantics). The benchmark replays the plugin's translation (`ledgerTurn = base + sessionTurn`, base = `lastTurn` at the session's first write), so assertions cover the real path: S2's turn 1 lands on ledger turn 4, and S3's turn-1 write must outrank S1's turn-2 value — the bug the old "day as turn" metric used to hide. Scenario: a deployment fact overwritten (TKE-旧 → EKS), a pledge due turn 8 discovered late in S4, another pledge settled in S3, a derivation landed in S4 that must still reach the S5 briefing, a mistyped password revoked plus its index chunk physically removed. 14 checks: turn translation, numbering reset, as-of before/after the update, cross-session recall, no false injection, revoked facts/chunks invisible, pledge state, derivation persistence, briefing budget. Failures carry `where/fix`, and the result includes `sessionLedger` (local turn → ledger turn per session).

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
- **Recall index follows the same rules**: `index.db` also runs WAL + NORMAL and writes each batch in one transaction — indexing 10k chunks drops from 15.5s to 0.12s (the index is derived; if it dies, rebuild it);
- Migration is idempotent: ledgers already in the db are skipped, never overwritten.

**Scale health check (v0.14.0)**: `storageAdvice(root)` turns "should we switch" into a reproducible verdict — when the largest ledger holds ≥10k rows (the bench-perf measured boundary; threshold configurable) and the engine is still JSON, it returns `suggested: true` with the migrate command; the Web panel overview's `storage` field shows the same. It only advises, never touches files: migration is still a human-explicit `npm run migrate:sqlite` (destructive ops stay human-initiated, same discipline as `forget`).

## Shared Memory Spaces (contract first)

Multi-agent memory is not a field — it is a contract. Without one, parallel writers end in overwrites and owner-less rumours. The space layer (`lib/space.js`) ships **contract + directories**, not sync:

- **One space = one ledger directory** (`<root>/spaces/<id>/`, same layout as a single-host root) — facts/briefing/revocation/retrieval modules work unchanged; a space is just another root;
- **Four rules**: ① in-row provenance — shared writes must carry `author` and `space`, missing either is rejected; ② append-only + timeline resolution — same entity/key is never overwritten in place, readers take the newest by turn/clock; ③ revocation belongs to the author — a revocation row carries `by`, nobody deletes someone else's memory; ④ isolation by directory — cross-space reads are explicit, no implicit "search all spaces";
- **API**: `createSpace(root,id)` / `listSpaces(root)` / `appendToSpace(root,{spaceId,ledger,rows,author})` / `readSpaceLedger(root,spaceId,ledger)`; space ids and ledger names are allowlisted (`meta`/`index` excluded);
- **Transport layer (v0.14.0)**: `lib/sync.js` + `scripts/sync.mjs` — exchange packs (content-fingerprint dedup, idempotent replay, tampered packs rejected whole) + file-dir / HTTP adapters. Transport-only: it moves and dedupes, never arbitrates (the read-side timeline resolves conflicts).
- **Out of scope** (stated): permission service, conflict-adjudication UI — sync is append + timeline, and "which side is right" is always decided by the reader and the adjudicating human; the transport layer never decides for them.

## Learning Loop & Agent Loop (v0.15.0)

A memory system that stops at "remember" makes the agent stop there too. This version turns **remember → abstract → do better next time** into an audited, deterministic loop — the loop is the thin shell, the ledger is the brain.

### Learning loop (`lib/learning.js`)

```
pledge_settle(broken) → taskFeedback (code decides: broken is always worth
                          sedimenting; overdue-fulfilled is worth; on-time
                          fulfilled is not)
                      → lesson candidate into the pending pool (never in recall / briefing)
                      → human accept (still through the verbatim evidence gate —
                        the settlement text is indexed as the source of truth)
                      → lesson lands in facts (entity=lesson, covers the settlement row)

before a same-kind task  → lessonForTask matches lessons by task goal → check lessons first
repeated skill failures   → skillLesson counts "M of the last N failed" → fix-signal candidate
```

Three disciplines:
- **Zero-model verdicts**: what is worth sedimenting comes from the state machine + statistics (`lessonWorthy`); the LLM only appears in the optional drafting step;
- **Lessons never land directly**: products are first-class candidates through the same candidate-pool + evidence-gate + human-confirm channel as auto-propose — learning must not break the evidence gate;
- **Failures first**: `broken` / `failure` lessons outrank success — "knowing this road doesn't work" compounds harder than remembering one win (same discipline as the skills.js outcome rule).

Wired into the plugin: `taichu_remember action=pledge_settle` on a broken settlement auto-pockets the lesson as a candidate (returns a `lesson` field) and indexes the settlement text (`source=settlement:<id>`) for the accept-time evidence check; on-time settlements produce no candidate (no noise).

### Agent-loop thin shell (`lib/agent-loop.js`)

| Loop | What it does | Ledger discipline reused |
| --- | --- | --- |
| plan | goal → parent pledge + sub-task DAG | `makeSubPledge` (task graph hangs under pledges; parent state is code-computed) |
| act | earliest-due open sub-task; an optional decider picks the action but **must hit the registered table — out-of-registry is rejected** | the executor is caller-injected; the loop is not bound to any tool framework |
| reflect | per step: `recordSkill` (success/failure recorded alike) + `settlePledge` (one-way state machine) + `taskFeedback` (lesson candidate) | every executed step lands in the ledger; the next same-kind task checks `lessonForTask` first |
| stop | parent pledge at_risk (sub broken / overdue) → the loop does not push on, it surfaces the blocker for human adjudication | same posture as `taichu_deliberate` warnings |

`runTaskLoop` returns a full audit `log` (step/status/note/turn) — the loop is replayable, same philosophy as the 300-turn replay benchmark.

### Task benchmark (`npm run bench:task`)

Learning effect is not "feels smarter" — it is the **experimental / control gap** (zero-model, deterministic, re-runnable):

| Check | What it proves |
| --- | --- |
| Task A deterministically fails its first "load-test" step (missing shadow-DB premise) | the failure is real, not contrived |
| the broken step auto-produces a lesson candidate; accept lands it | the sediment channel is the same one as the real host (candidate pool + evidence gate) |
| experimental group (checks `lessonForTask` before starting, fills the premise) passes 3/3 | the lesson is consumed; the same-kind task no longer stumbles |
| control group (no lesson check) fails the same step again, once | the gap is measurable — "stumble again when unlearned" is a visible number |
| skill execution history (multi-row same name) uses/success counts | the compounding of procedural memory is visible |

Run `bench:task` before and after any change to `learning.js` / `agent-loop.js`; the gap speaks — "does learning work" stops being an adjective.

## Surface, Write-Gate, Standing Pages & Trusted Benchmarks (v0.16.0)

This release fills the **ecosystem and credibility** gap: make the evidence-gated ledger usable from any MCP client, keep secrets out of the ledger, get settled answers from one DB read, and make benchmark numbers defensible in front of a third party.

### MCP stdio surface (`lib/mcp.js` + `scripts/mcp-server.mjs`)

```bash
node scripts/mcp-server.mjs --root ~/.taichu
# MCP client: {"mcpServers":{"taichu-memory":{"command":"node","args":["<repo>/scripts/mcp-server.mjs","--root","~/.taichu"]}}}
```

All 7 `taichu_*` tools, through the same evidence-gate / clock / lock / candidate channel — going through MCP loosens no governance. The protocol layer is pure functions (JSON-RPC codec + tool-schema translation + routing, unit-testable, zero io); the stdio transport is hand-written (one JSON-RPC message per line) with **the zero-dependency red line held on the surface too** (no MCP SDK). Governance rejections (evidence gate / state machine / overdue) are normal tool results (`isError` reply) — the agent sees the rejection reason, the server never dies. Host hooks (auto-recall / auto-propose) do not exist in the MCP shell: the explicit tool surface is fully open; wire automation on the host side.

### Memory Defense: the write gate (`lib/pii-gate.js`)

`redact.js` guards the exit (display-time masking); `pii-gate` guards the entry (secrets never enter the ledger). Pure rules, zero model: a high-signal pattern table (platform tokens, AWS keys, private/SSH keys, JWT, password assignment, CN national ID, phone, bank card, email) — deterministic, reproducible, zero-token. Tri-state `piiPolicy` (default `off` = byte-identical to 0.15.0): `redact` replaces each hit with `[REDACTED:<pattern>]` before indexing (the verbatim content is gone — no truncation, no masking, masks are reversible); `block` rejects the whole batch. Deliberately conservative: only "dangerous once it is in the ledger" items are flagged — low-entropy common words are not (a high false-positive rate would make nobody dare to switch it on). The gate sits on `taichu_index`, the original-text entry: a key that lands in an index chunk leaks with every evidence that cites it, so the entry is the hard point.

### Standing pages: define a question once, the answer tracks the ledger (`lib/pages.js`)

Hindsight's mental models / pages are "define a standing question, rewrite the answer in the background, boot a session with one DB read of settled knowledge". Taichu does the same with deterministic discipline, and one notch harder: **a page = a standing question + a deterministic recipe** (`facts`/`skills`/`abstractions`/`mixed` kinds, entity/keys/limit allowlist), **the answer is never stored — it is computed at read time**: the ledger changes so the answer changes; there is no background-rewrite job to fall behind, no way for the answer to desync from the ledger (Hindsight's answer can lag its bank; yours is always the same tick as the ledger). Optional LLM drafting (`refreshPage`) rewrites presentation only: the model's material is the deterministic rows themselves, the draft is labelled `refreshedBy:'llm'`, and readers always see the deterministic rows first. Pages enter the briefing labelled "a view as of turn N, not facts" (same posture as abstractions); `forget target=pages` revokes.

### Local ONNX vector source: three retrieval tiers, the local one never leaves the machine (`lib/embedding-local.js`)

Lexical FTS5 (default, always available) / local ONNX (`onnxruntime-node` + local `.onnx` weights, **text never leaves the machine**, opt-in, degrades to lexical when the package is absent) / remote API (`embedding.js`, outbound only when explicitly configured). All three tiers share `syncVectors`/`hybridSearch` (the same RRF fusion) — switching tiers only swaps the embedder. The "local-first yet must phone home" contradiction is gone: semantic recall with zero API configuration.

### Shared sync upgrade: baseline + delta (`lib/sync.js`)

Exchange packs move whole rows — with N members, the same row ships in N packs. One notch up: a **baseline pack** (all rows + all fingerprints) is absorbed once (whole-pack digest into the receipt, idempotent); a **delta pack** carries only post-baseline rows and must carry a `baselineId` — absorb without the baseline is rejected (a delta without its baseline reference loses rows). Merge / dedup / tamper-reject all reuse `applyExchange`: baseline+delta is "how to split the shipment", not a second merge. Combine freely with the file-dir / HTTP adapters (baseline pushed once over HTTP, deltas through the file exchange dir).

### Benchmark credibility engineering: held-out + per-case files + overfit disclosure (`npm run eval:trust`)

Retrieval scores are not "the self-report looks good" — they are reproducible + honest: cases are deterministically split dev/holdout by FNV-1a(id) (each case is always in the same bucket), **tuning sees only dev; the holdout score is on questions it has never seen**; a `limit × minHitRatio` grid selects on dev and reports the same parameters on holdout (`overfitGap` printed explicitly); per-case retrieval + quote hits are written to `benchmarks/results/recall-trust-<ts>.json` — commit it as the reproduction baseline (a re-run with the same parameters must agree case-by-case). Honest bounds are printed with the report: holdout is a small sample (direction trustworthy, magnitude discounted), grading measures "retrieved it or not", not end-to-end QA (that is the `e2e-eval` metric), and there is no third-party reproduction yet — get one before quoting numbers. Grading is fully sourced from `recall-eval` (full-text red line): the credibility work changes "how parameters are chosen and who sees results", never "how it is graded".

## Symbolic Task Canvas, Hot/Cold Tiering, Import Channel & Memory Pyramid (v0.17.0)

Four borrowable points from the competitive scan (OpenViking / Cognee / TencentDB-Agent-Memory), all landed on deterministic discipline: **the canvas is drawn by code, not by an LLM; retention never deletes the ledger; import never endorses someone else's distillation; the pyramid layers only aggregate already-landed content.**

### Symbolic task canvas (`lib/canvas.js`)

What burns tokens in long tasks is not historical memory but mid-task tool output. `renderTaskCanvas({ rootId, pledges, skills, currentTurn, budgetChars })` renders the task DAG + skill history into Mermaid with pure code:

- **node_id = ledger rowId**: every node is an addressable ledger row (P3 / K1) — trace path is canvas → `taichu_recall` / ledger row; no new storage;
- **budget ceiling**: over-budget rendering drops the oldest non-alert nodes, `dropped` count made explicit; **broken / at_risk are never cut** (governance alerts must stay visible, better over-budget than hide a breach);
- `agent-loop` returns the canvas with its at-risk stop-step; `taichu_brief` attaches it when a task graph is active (labelled "a view, not facts").

### Hot/cold tiering (`lib/retention.js`)

TencentDB's `l0l1RetentionDays` answers "how long to keep the raw text before purging"; Taichu's red line is **forgetting never deletes**, so retention here means **demoting to cold**, not removing:

- `retentionTurns` (default 0 = all-hot, old behavior unchanged): chunks farther than the window from the newest corpus anchor go cold;
- auto-recall injects hot only; cold count is made explicit ("N cold memories not injected");
- `taichu_recall includeCold` retrieves cold rows (tail, never lost), `coldExcluded` visible;
- physical deletion still has exactly one channel: `forget` (user-initiated, audited).

### External memory import (`lib/import.js` + `scripts/import-memory.mjs`)

Cognee's COGX import treats "migrate from the old system" as an entry point; Taichu's discipline: **import is not an inspection-free channel**:

```bash
node scripts/import-memory.mjs --from mem0-export.json --provider mem0 [--root DIR]
```

- imported rows land in the **pending candidate pool** (not the fact ledger, not recall, not briefing) — `candidates.mjs accept` lands them (accept still passes the evidence gate verbatim);
- missing entity/key is **not guessed** (goes to `unverifiable`, human completes and re-imports); quotes under 4 chars (including value-placeholder self-quotes) do not enter the pool — a short-quote candidate makes the evidence gate a formality, so it is listed, not silently pooled;
- clock: `turn` defaults to `meta.lastTurn + 1` (backfill a new anchor, never fake "was said at turn N").

### Memory pyramid layers (six `lib/pages.js` recipes)

v0.16.0 standing pages grew to six recipes, mirroring TencentDB's L2 scene / L3 persona layers:

- `scenario`: per-key **current values** of one entity + the turn each value changed (L2 cross-scene consolidation, entity required);
- `persona`: all current facts of an entity + **already-landed** abstractions mentioning it (L3 cross-session profile, aggregate-only, abstraction lines labelled "landed, not invented").

Both stay fully deterministic: material scope is code-executed, the as-of gate holds (turn N cannot see turn N+1 values), and the view labelling holds.

## Origin Channel, Multi-Agent Claims, Dual Retrieval Metrics, Version-Cold & Sleeptime (v0.18.0)

Four route-difference points from the agentmemory / beads / letta-code scan, all landed on deterministic discipline: **a claim is a ledger row field, not a new ledger; version-cold never deletes; the consolidation trigger is only a timer; the doctor only suggests.**

### Origin channel (`lib/facts.js` + candidates / skills / import)

AgentMemory's origin channel makes "whose mouth this memory came in through" an immutable dimension. Taichu previously had only `evidence.source` (where the content came from), missing the "who wrote it" dimension — auto-extraction and human confirmation were indistinguishable in the ledger. Now:

- the four write surfaces (`applyFactUpdates` / `addCandidates` / `recordSkill` / `importFacts`) optionally stamp `origin` (user by default / agent / import / tool, allowlist, dirty values throw);
- auto-extraction (deterministic rules + LLM semantic) marks `origin:'agent'`; the import channel always marks `origin:'import'`; human paths omit the field (old data never drifts, read-side treats "absent = user");
- orthogonal to the evidence gate: the gate answers "where the content came from", origin answers "who wrote it" — two rulers, each measuring its own axis.

### Multi-agent claim primitives (`lib/pledges.js`)

Beads' `bd ready` / `bd claim` lift a task graph from a single-session DAG to concurrent collaboration. Taichu's pledges had a DAG but no claiming — two sessions working the same task at once was invisible to the ledger. Now:

- `claimPledge(rows, id, { by, leaseTurns })`: a claim is a **ledger row field** (competitors must see each other, so it is stored); a lease (`leaseTurns`) expires automatically and the next agent can take over; an active lease by someone else = rejected without touching the ledger (reason made explicit);
- `readyPledges(rows, asOf)`: the claimable-work list = no open blocker + no active lease + parent chain not broken, overdue first (pay old debts first);
- `releasePledge` is owner-only; `settlePledge` auto-clears leases;
- `taichu_remember` gains three actions: `pledge_claim` / `pledge_release` / `pledge_ready` (zero behavior change in single-session use).

### Dual retrieval metrics (`lib/longeval.js`)

AgentMemory's benchmark reports "is it enough" and "is it complete" on two lines. Taichu's longeval previously had one grading axis — on multi-required-source questions, retrieving 1 of N counted as full marks. Now:

- `recall@k` (any-hit: ≥1 required source in top-K) and `allRecall@k` (strict: all required sources in top-K) on separate lines, plus `hitRatio@k` (deduplicated, never > 1);
- the report states the honest bound: "retrieval-layer measure, no summarization/rewriting/reasoning — end-to-end QA is the e2e-eval metric".

### Version-cold (`lib/retention.js`)

AgentMemory's superseded recall hygiene is cold by *version*; Taichu's 0.17.0 retention was cold by *time*. After a key changes value 10 times, the old values are not necessarily cold by time, but by version they must not enter default recall. Both axes now coexist:

- `markSuperseded(facts, upTo)`: rows superseded within their (entity,key) timeline are marked (pure read-side; rows without a rowId are never marked — a wrong mark is worse than a missed one);
- `currentOnly` / `supersededCount`: superseded rows leave the default injection surface, full history stays in the ledger (same red line as the forget channel).

### Sleeptime auto-consolidation (dsh-entry, opt-in, zero model)

Letta's dreaming runs background consolidation on "after N steps / on compaction". Taichu does the same with a deterministic timer and **never touches the network**:

- `sleeptimeEnabled` (default off) + `sleeptimeEvery` (default 4): after every `action=skill` settlement the counter increments; every N settlements run one pass: `consolidationCandidates` (deterministic) → `bindConsolidationEvidence` (zero-model evidence binding) → `applyAbstractions` (full code gate);
- the output goes through exactly the same channel as manual `action=consolidate` (covers must be landed, future premises rejected, quotes verified verbatim) — **the trigger is only a timer; every judgment stays in the gate**;
- the counter lives in `meta.sleeptime` (continuous across sessions); the `sleeptime` section of the return makes it visible (how many consolidated this pass / how many short of the threshold).

### Memory-tree snapshot digest + doctor (`lib/store.js` + `lib/doctor.js`)

- `snapshotDigest(root)`: SHA-256 combined fingerprint over all ledgers + meta (letta git-versions its memory tree; Taichu takes the keepable subset — one fingerprint photo before rollback/migration turns "back to before the change" from a verbal promise into a checkable credential); pure read, zero writes; a corrupted ledger fingerprints as null (never as empty);
- `memoryDoctor({ facts, standingPages, candidates, abstractions })` (mirrors letta's /doctor): standing pages crowding the briefing budget / candidate-pool backlog / fragmented entities (time for a scenario page) / mass stale abstractions — suggestions as `[{type, detail, advice}]` only, no verdicts (same posture as `storageAdvice`).

## Vector Model Binding, Workflow Handoff, Access-Weighted Decay, Cold Compaction, Single-File Capsules & Dual-Column Benchmarks (v0.19.0)

The mechanism-difference points from the Memori / Memvid / ai-memory scan, all landed on deterministic discipline: **no mixing of geometric spaces; a handoff is a typed protocol, not a chat log; access only boosts, never decays; compaction deletes nothing; a fingerprint is a reconciliation credential.**

### Vector model binding (`lib/recall.js`)

Memvid binds the vector index to a specific model (`set_vec_model` + `ModelMismatch`): vectors from different models live in different geometric spaces — cosine numbers still compute across them, the semantics are all wrong, and **nothing reports an error**. Taichu's `vectors` table previously recorded only `dim` — two same-dim models (both 384-d) used in sequence left stale vectors that RRF would mix. Now:

- `syncVectors(db, fn, { model })` stamps the model fingerprint into `vecmeta`; a model switch (including "legacy store has no fingerprint = unknown origin") invalidates and re-embeds the **entire** vector table (`modelSwitched` made explicit; it is a derived artifact, re-embedding is cheap);
- `vecSearch` / `hybridSearch` reconcile with `model`: stored ≠ query model → `degraded` made explicit (lexical fallback still works); default `''` = no check (zero behavior change for old callers).

### Workflow handoff protocol (`lib/handoff.js`)

ai-memory's handoff is a protocol, not a document: each handoff has an owner and is claimed **exactly once** (claim-once); the next baton sees "where you left off, which roads failed". Taichu's `pledge_claim` (v0.18.0) is task-level claiming; the workflow-level handoff was missing. Now:

- `makeHandoff` builds the handoff snapshot **deterministically** from existing ledgers (openPledges / overdue / at-risk / candidate counts — all pre-existing computed states, no invented memory);
- `claimHandoff` is a one-way state machine open → claimed (same discipline as pledges); a second claim throws — whoever took the baton must be sayable;
- `taichu_remember` gains `handoff` / `handoff_claim`; `taichu_brief` pins unclaimed handoffs to the top (view-not-fact labelling unchanged).

### Access-weighted decay (`lib/decay.js`)

ai-memory's directional care: access can only make memories live **longer** (the safe direction — the cost of a miscount is slightly less decay, never accelerated forgetting), so it can stay always-on. Taichu holds the same safe side:

- `accessFactor(n) = 1 + log2(1+n)/4` (n=1 → ×1.25, n=15 → ×2.0 — log-capped, never out-ranks the time-decay main ordering);
- the count comes from that source's `verdict='used'` hits in the feedback ledger (**injected ≠ used**; ignored/wrong do not count);
- `factsDigest` / `assembleBriefing` take `feedbackRows`: genuinely used sources decay slower; the default = byte-identical old behavior (zero-change red line).

### Extractive cold compaction (`lib/compact.js`)

ai-memory's extractive compaction: cold notes are not dropped, they compact into durable facts. Taichu's red line is "forgetting never deletes", so compaction deletes **nothing** either:

- `compactSuggestions`: keys with ≥ `minRuns` value changes (default 3, same threshold as consolidate) yield a durable suggestion (current value + value run + run count) — read-side only, put on the table, decided by a human;
- `compactFactsToCandidates` (`action=compact toPool=true`): the suggestion enters the candidate pool (origin=tool); accept still passes the evidence gate (a value-placeholder quote honestly reports "unverified" — no endorsing an unquoted compaction); default `action=compact` writes nothing.

### Single-file memory capsule (`lib/capsule.js` + `scripts/capsule.mjs`)

Memvid packs "data + index + metadata" into one file: "no database, copy it and it travels". Taichu's root is 12 ledgers + meta + index.db — backups/migrations easily copy it broken (WAL not finalized, meta and ledgers out of sync). Now:

- `packLedger` packs the **truth layer** (12 ledgers + meta) into one file — `index.db` stays out as a derived artifact (same red line as "the index is a derived view"; re-run taichu_index to rebuild);
- a fingerprint is a reconciliation credential: SHA-256 per-ledger + combined; unpack verifies each ledger and rejects the **whole pack** on mismatch (truncation or tampering never unpacks silently);
- unpack is human-initiated and never overwrites live ledgers (merging goes through the sync exchange channel — two semantics, never mixed);
- `npm run capsule`: `node scripts/capsule.mjs pack --root DIR [--out F]` / `unpack --from F --root DIR`.

### Dual-column benchmarks: accuracy + injection cost (`lib/eval-e2e.js`)

Memori's LoCoMo report gives 87% accuracy **and** 721 tokens/query (2.8% of full context) on the same lines — reporting accuracy alone hides "it took 20k tokens of injection to buy that 87%". Now:

- `contextFootprint`: char count + heuristic token estimate (CJK=1, ASCII=0.3, **labelled an estimate, never a billing figure**) + full-context ratio (only when `fullContextChars` is given, else null — never guessed);
- `npm run e2e-eval` ends with the dual columns: pass rate / element hit rate **and** "avg N chars ≈ M tokens per question".

## Five-Dimension Scoped Search, Readable Markdown, Skill Crystallization, Read/Write Grants, Capability Health & NL Correction (v0.20.0)

Six borrowable facets from memU / EverOS / MemOS — all pure-function kernels, all default-off = zero behavior change.

### Five-dimension orthogonal search (`lib/recall.js`)

EverOS splits memory into orthogonal user/agent/app/project/session dimensions. Taichu's isolation was directory-level (space.js: one space = one root), so multi-user/multi-agent agents sharing a root had no in-library slicing. Now:

- write side: `scopeTag({user, agent, app, project, session})` stamps dimensions (fixed order, whitespace in values → `_`) into the chunk `label`;
- read side: `searchChunks(db, q, { scope })` filters after the hit on **whole-token exact match** — `project:alpha` never hits `project:alpha2`, absent dimensions are unrestricted;
- untagged chunks are invisible under a scoped search (prefer fewer than mixed); **omitting `scope` = full scan, zero change**.

### Human-readable Markdown export (`lib/ledger-md.js` + `scripts/export-md.mjs`)

EverOS/memU push a "readable source of truth". Taichu's ledgers are JSON line logs (machine-replayable) that a human cannot grep/diff/git-version. Now:

- `factsToMarkdown` / `skillsToMarkdown` / `pledgesToMarkdown` / `ledgerToMarkdown` render deterministically (byte-stable for the same ledger + params, git-blameable);
- **read-side view, zero writes**: editing the .md never writes back to the ledger (changes go through the fact/forget channels) — same red line as "pages are derived views, answers never stored";
- `npm run export-md`: `node scripts/export-md.mjs [--root DIR] [--out F] [--sections …] [--upto N]`.

### Skill crystallization ladder (`lib/skills.js`)

MemOS layers L1 traces → L2 policies → crystallized skills. Taichu's skills were flat execution history (multiple rows per name) with no "used enough + succeeded enough → should crystallize" tier. Now:

- `crystallizableSkills(skills, { minUses=3, minSuccessRate=0.5 })` — pure read-side scan producing "crystallize this" advice; **suggestions only, never an automatic tier jump** (marking durable / abstracting into world knowledge is a human decision);
- pure counting criteria (uses/successCount from the ledger), zero model — no LLM judging "is this skill worth keeping".

### Read/write permission separation (`lib/sync.js`)

MemOS's writable_cube_ids / readable_cube_ids: Taichu's exchange packets were peer-for-peer moves, missing a "read-only for A, writable for B" permission surface for multi-agent sharing. Now:

- `buildExchange` / `buildBaseline` / `buildDelta` accept optional `grants={readBy, writeBy}` (`'*'` = wildcard);
- receiving side passes `as` (own identity) to `applyExchange` / `absorbBaseline` / `absorbDelta` for **write-side validation** — a managed packet whose `writeBy` excludes the receiver is rejected whole (readable, not writable: write to your own cube, not the peer's);
- `checkGrants` is a pure function; **omitted `grants` (legacy packets) = peer parity, zero change** — existing shared-space semantics untouched.

### Capability health report (`lib/web.js`)

Fail-loud (EverOS/MemOS): when embeddings are misconfigured, hybrid search silently degrades to lexical and callers get "normal-looking" results with no idea the vector side is absent. Now:

- `capabilityHealth({ indexInfo, embeddingModel, embeddingEnabled })` — pure function judging index/lexical/hybrid each for "ready / why not / how to fix" (including model binding: query model ≠ stored model → unavailable, cross-geometry cosine is meaningless);
- `GET /capabilities` always returns 200 with the report (a health report itself must not 4xx — missing capabilities show up inside `caps`);
- `GET /recall?expect=hybrid` explicitly asking for hybrid without it configured / model mismatch → **422 + CAPABILITY_UNAVAILABLE, no silent lexical fallback**; omitting `expect` keeps the old silent degradation, zero change.

### Natural-language correction (`lib/nl-correct.js`)

memU lets a user say "you remembered X wrong, it's actually Y" and have the system locate and supersede the row. Taichu borrows the interaction, keeps the house red line — **NL is the intent, a verbatim quote is the evidence**:

- `nlCorrection({ facts, entity, key, value, evidence })` locates the old row by exact `entity`+`key` lexical match (latest wins); missing quote fails loud ("a paraphrase is not evidence — quote the source line");
- the output is a correction candidate for the pool (`origin=user`, audit note "old value → new value + located row"), ledger changes only on human `accept` (still through the evidence gate); same value = idempotent, not pooled ("you already have it right");
- `taichu_remember` gains a `correct` action (the 24th) with a batch `corrections` parameter.

## ACT-R Activation, Quota Forget Plan, Hard Constraints, Pre-Write Conflict Surfacing, Reflection Channel & Compact Provenance (v0.21.0)

This round's borrowing comes from a close reading of **MemoryBear** (a 5000+ file multi-tenant memory SaaS: FastAPI + Celery + Neo4j + ES) plus **Trail-code / engram** (coding-agent memory layers). Six facets, all landed as pure-function kernels, all default-off = zero behavior change:

### ACT-R unified memory activation (`lib/decay.js`)

MemoryBear's forgetting engine uses the ACT-R cognitive architecture to fuse **recency + full access history + importance** into one activation value, with an offset floor — "old but not forgotten" has a mathematical anchor, not a tuning fudge. Taichu's decay previously had only last-change recency + a usage-count log boost (two separate things). Now:

- `actrActivation(row, accessHistoryTurns, currentTurn, { offset=0.1, decayConstant=0.5, lambda=0.3, pinned })`: `R = offset + (1-offset)·exp(-λt / Σ I·t_k^(-d))` — the longer since last access, the closer to the offset floor (never 0); rows genuinely re-used more often activate higher (safe direction: frequently-used memory survives longer);
- `accessHistoryTurns` pulls real `used` hit turns from the feedback ledger (ignored/wrong don't count as access; multiple hits in the same turn count once) — zero model, turn-number clock, no wall clock;
- **opt-in, default-off**: callers that don't pass it behave exactly as 0.20.x.

### Quota-driven forget plan (`lib/forget-plan.js`)

MemoryBear's forgetting is quota convergence (give the core pool a `memory_limit`, pick over-quota rows for soft-delete + audit). Under Taichu's red line:

- `forgetPlan(facts, { currentTurn, memoryLimit, batchSize, entityProtection, feedbackRows })` produces a **plan, no ledger write** — "if converging to quota, which rows to revoke (weakest ACT-R activation first) and why"; execution goes through the existing `forget` (revoke = soft delete, audited); physical deletion still has that one channel only;
- three protections: **pinned rows never enter the plan**; hub entities (≥ threshold keys) stay whole; when the quota can't be met, `overQuota` is reported honestly ("protected rows hold the slot"), never papered over;
- `action=forget-plan`: default emits an activation ranking only (health check, no action); a convergence plan only when `memoryLimit` is given.

### Hard / pinned constraint flags (`lib/facts.js`)

Trail-code's always-follow ("when asked to violate, the agent must stop, name the learning and its author") + MemoryBear's permanent marking:

- `hard` flag on fact rows: overriding a hard fact across turns **requires a ≥4-char `overrideNote`** (changing the rule is fine, silently routing around it is not); the override is fixed into a `hardOverride={of, note}` audit (who, which turn, why); the same-anchor-change rejection discipline is not exempted by `hard`;
- `pinned` flag: ACT-R activation stays 1 (exempt from decay) + never enters a forget plan;
- stored only when explicitly `true` (no field by default, zero drift for old data); the one exception to same-value idempotent skip = upgrading hard/pinned flags without changing the value (a rule can be back-dated as a rule).

### Pre-write conflict surfacing (`lib/facts.js` + `action=check`)

engram's conflict surfacing (flag related/conflicting rows *at write time* so the agent can judge) + Trail-code's trail check (conflicts cite "who, when, why"):

- `surfaceConflicts(facts, { entity, key, value })` — pure read against the ledger: `conflicts` = the current same-key row this write would supersede (carrying origin/note/turn/hard/pinned/importance); `related` = other keys of the same entity + other entities of the same key ("this entity also knows these");
- `action=facts` gains a `surfaces` return field (additive, zero change by default); `action=check` does a pre-write batch scan (pure read, the ledger is not touched at all, nothing is blocked) — the agent reads the surfaces and decides whether to write, and whether to supply a reason when overriding a hard rule.

### Deterministic reflection channel (`lib/conflicts.js`)

MemoryBear's Layer-2 reflection sweep: upgrade contradiction detection from "read-only alarm" to **actionable candidates**:

- `reflectionCandidates(detectConflicts output)`: alias-split (an alias pointed at multiple canonicals over time) / near-duplicate entities (differ only in whitespace/case — take the clean form as canonical) → deterministic alias candidates for the pool (human confirms before landing, still through the evidence gate); semantic calls (stale derivation / suspected entity merge) come out as `reviews` text and are **not pooled** (semantic adjudication is not the code's job);
- wired into sleeptime via `sleeptimeReflect` (default-off, same opt-in discipline as sleeptime) — the consolidation sweep also runs one contradiction sweep; candidates land in the pool, never auto-into the ledger.

### Compact suggestions with `covers` (`lib/compact.js`)

MemoryBear's low-value-node fusion keeps provenance: `compactSuggestions` gains `covers` = the rowIds of the superseded old rows — compaction output now plugs into the existing abstraction premise-tracking (if a covered row is changed or revoked, code surfaces "the basis for this compaction moved"); old rows lacking a `rowId` are honestly not linked (a wrong link is worse than a missed link); the candidate note records the `covers=N` count.

## Provenance Trust Ceiling, Dual Clock, Refusal Lockout, Cross-Session Mining, Self-Instruction Quarantine & Kind-Aware Lifetimes (v0.22.0)

This round's borrowing comes from a close reading of **sleep** (a zero-dependency memory-lifecycle tool: T0 capture → T1 provisional → T2 permanent, behind an explicit human approval step) plus **Zep / supermemory** (hosted engines — concepts only, no engine to port). Eleven facets, all landed as pure-function kernels, all default-off = zero behavior change:

### Provenance trust ceiling (`lib/trust.js`)

sleep's safety third gate: **a record can never be more trusted than its source**. Taichu had `origin` (who wrote it) but no "trust is capped by provenance" — an agent-extracted row could, in principle, be stamped a high confidence (trust inflation). Now:

- `capTrust(origin, requested)`: user→verified, agent/tool→observed, import→speculative (external black-box distillation is not endorsed); a request above the ceiling is clamped back **and reported as `capped`** (an audit point, never silent); unknown provenance fails closed to the floor;
- `rowTrust` only reads a trust the row **declared** (undeclared = not ranked, zero change); the candidate-pool `trust` field passes through (autoPropose's agent output lands at observed).

### Dual clock + validity interval (`lib/facts.js`)

sleep's ts/event_at + Zep's bi-temporal valid interval:

- optional `eventAt` on fact rows — written **only when the record states an event time** (a back-dated "last week's decision" = turn now, eventAt earlier); `adjudicateByEvent` ranks conflict sides by **event time** (sleep: a back-dated older state is not handed back as the newer claim), missing clocks sort conservatively early, never guessed;
- optional `validUntil` — an explicit expiry turn, **invalidate but never delete** (the row stays in the ledger, as-of replay still sees it; `isExpired` is a pure check for the read side to mark "expired");
- both write fields only when explicit (zero drift for old data); `action=facts` passes them through.

### Candidate-pool refusal lockout (`lib/candidates.js`)

sleep's refused_collision: a refused idea cannot return as a fresh review just by moving its file. `addCandidates` gains `suppressed` — a proposal whose content a human **rejected** (a rejected audit row is in the pool) is not re-pooled by the next auto-extraction; a one-character content change is a new fact and pools normally; unlock by changing content or clearing the audit row; `suppressRejected=false` restores the old behavior; suppressions are reported honestly (who blocked it, which row it matched).

### Zero-model cross-session preference mining (`lib/mine.js`)

The deterministic version of sleep's mine.py: a recurring directive (signal words: always/一律/never/prefer…) appearing in **≥2 unrelated sessions** is the cheapest evidence it's a standing preference, not one-off context — a repeat within a single session is a repeat, not a pattern; cross-session is what makes the signal worth a candidate. Output is the person's **own words** (never a paraphrase), trust=observed (repetition ≠ confirmation; confirmation is the human's promote act); zero model, still runs on a night the network is unreachable. `recurringToProposals` turns the signal into candidates; a human confirms before anything lands.

### Self-instruction quarantine (`lib/mine.js`)

sleep's "a machine-generated prompt cannot claim user provenance": `isSelfInstruction` recognizes **strong markers anchored at the head** (the system's own output prefixes / injection payloads / `<instructions>` shapes); a project note that merely *quotes* a marker in its body does not count (prefer a miss over a false positive on real user directives). `selfIsolation` three states gate the auto-extraction candidate loop: **off (default, zero change) / report (mark, don't block) / quarantine (block + warn)**.

### Kind-aware lifetimes + stalled-queue three questions (`lib/decay.js` + `lib/doctor.js`)

sleep's KIND_LIFETIME: how long quietness is normal depends on kind — fact short (cheap to re-learn), preference long (a statement about a person, and people are slow), warning longest (stays true long after nobody touched it); **the rationale travels with each number** (so the next reader can't "tidy" it back). Taichu's landing, under the "forgetting never deletes" red line:

- `quietWindow` — pure read, names but never drops or demotes;
- `stalledQueueFindings` splits a quiet candidate into **three different facts** — nobody re-learned it / nobody ever served it / served ≥2 times and ignored (each paired with an action: confirm·keep / batch reject / adjudicate, don't wait), all report-only, feeding `memoryDoctor`; a human-kept candidate silences all three (a parking decision must be expressible).

### Small pieces (pure-function kernels + dedicated tests)

- **claim + pointer injection** (`indexedHit` / `headClaim`, sleep's indexed-by-default): a long observation is injected as its opening claim (backing off to a sentence boundary, never a half-sentence) plus a "fetch the full text" pointer; missing full text falls back to snippet (zero change); `showFull` ≈ --full;
- **selective archive** (`selectiveArchive`, sleep's selective-archive): a compaction pass archives **only** the old rows of keys it actually produced a suggestion for; unconsumed keys stay in the buffer — a half pass never drains the buffer, never re-reads what it already archived; the report counts (moved/remaining/unconsumed) reconcile;
- **honest replay + health hygiene** (`replayVerdict` / `healthHygiene`): two arms with the same prompt → reports "measured nothing" instead of faking a no-difference; "last change" ≠ "last check" — a skipped check leaves a reason + consecutive-skip count, so silent non-runs don't get dressed up as a healthy store.

## Entity-Linked Retrieval, Explainable Recall & Temporal Awareness (v0.23.0)

mem0's (April 2026) new algorithm names its third retrieval signal **entity matching** — "entities are extracted, embedded, and linked across memories for retrieval boosting"; the MCP official memory server does the same ("pull observations along entities"); agentdb renders recall results **feature-attributed** (explain_recall); mem0's temporal reasoning picks "the right dated instance" for current/past queries. Taichu's retrieval was a lexical + vector two-lane RRF with **zero** entity/alias reference: "the user's deployment environment" can't reach the ledger's `用户·env` fact (alias `user` resolving to it) if the chunk text never contains the word. All three lanes default off; enabling one changes nothing else:

### P0 entity-linked lane (`entity-lane.js`, pure function, zero-model)

- **match rule** (`queryEntities`): query terms scanned against the alias ledger **both directions** — canonical names and aliases (aliases normalized through `resolveEntity`) both count; `via` records which edge hit (audit); pure lexical, no semantic guessing;
- **candidates** (`entityLane`): matched entities → `latestFactRows` current facts → third-lane candidates (`source:'ledger'`, `anchor:-1`, snippet = the fact itself "entity·key = value (turn N)"). Candidates are **ledger rows + provenance**, not new content — a derived lane never masquerades as fact (same red line as standing pages);
- **fusion** (`hybridSearch` upgraded to three-lane RRF): lexical + vector + entity lists fused in one `fuseRanks`. **Vector-independent** — with embeddings off, or the query vector degraded, the entity lane still ranks ("user reaches 用户·env" holds in pure lexical mode);
- **zero change**: `entityLane=false` (default) → empty `entHits` → `hybridSearch` falls back to the old two-lane path exactly; `upTo` as-of gates the ledger lane too.

### P1 explainable recall (`explain` / `renderHitsExplain`, agentdb explain_recall shape)

- `hybridSearch({ explain: true })` tags each hit with `contrib: ['lexical'|'vector'|'entity']` — which lanes pushed it up; multi-lane resonance ranking becomes pointable, not guessable;
- `renderHitsExplain` renders "…(hit 0.62): snippet [lexical+entity]" — a reader of the ranking no longer has to infer where a row came from;
- pure annotation: no ledger change, no row drop, no re-sort (contrib labels, it doesn't move ranks); off by default → old hits carry no `contrib` field (host JSON validation unchanged);
- DSH shell: `explainRecall: true` routes `taichu_recall` rendered lines through `renderHitsExplain` (redaction / injection budget untouched).

### P2 temporal awareness (`temporalIntent` / `temporalEntityLane`, word-trigger only)

- mem0's temporal reasoning ("give the right dated instance for current/past/upcoming") lands on the zero-model discipline as **lexical triggers, no intent classification**: "turn N / earlier / last week / that time" → `past` (number in the trigger = that turn; no number = caller's recent as-of); "now / currently / at the moment" → `now` (current value);
- unrecognized = `none` → entity lane runs its default (zero change); `temporalLane=false` (default) → the module doesn't run at all;
- why not intent classification: it's model-shaped; word triggers are decidable and auditable — "I recognized this word" beats "the model thinks you're asking about the past."

### Wiring (dsh-entry)

- `doSearch` (the unified retrieval entry) computes entity candidates first when `entityLane` is on and fuses them; `temporalLane` routes through `temporalEntityLane` with the caller's `upTo` as fallback;
- `anchor=-1` is exempted in two places: hot/cold tiering (`isCold` treats negative anchors as hot) and feedback decay (`rerankWithFeedback` applies no recency weight) — a ledger row has no index anchor, decay doesn't apply;
- feedback re-ranking still applies to the ledger lane's source (`source='ledger'` joins the same `sourceScores` table): an entity-lane candidate misused repeatedly gets demoted like any other source — **no special casing**.

### Verification

- `test/entity-lane.test.mjs` (6 cases): queryEntities both-direction match + entityLane current/as-of + temporalIntent triggers + temporalEntityLane three states + three-lane RRF (old calls unchanged + explain tagging) + renderHitsExplain old/new format;
- `test/dsh-v23.test.mjs` (4 cases): DSH shell — three switches default = zero change, on = ledger rows in taichu_recall, cold-tier exemption for anchor=-1.

## Read-Side Reconcile, TopN Usage, Explicit Obsolete & Pure-Rule Noise Gate (v0.24.0)

dsh-prime-memory (a competitor plugin on the same host) reconciles **already-recorded** memories against their source text, and three of its disciplines are worth porting: **missing evidence is always `unverifiable`, never "contradicted"** (they measured 85/391 sessions already archived, 21 logs genuinely gone — treating "unreadable" as "never discussed" batch-misjudges, and a false positive drives someone to "fix" a memory that was right all along); **a verdict's quote must actually appear in the evidence** (the anti-hallucination gate); and **the reconciler never writes**. Its recall statistics are just as clean: entering the topN counts as used (attempts ≠ used), and a human -1 score = an explicit "obsolete" declaration. honcho's organizer is **pure rules, zero model** ("no database and no model calls — the server and the benchmark run the same rules on the same inputs"). Taichu's gaps: the write-side `verifyEvidence` only guards "does the evidence exist at write time" — nothing re-checks after a row lands; usage weighting (v0.18) is per-row access, with no "entered the board = an attempt" counter; and autoPropose is undefended against machine streams (alert/CI/webhook forwarding). All three default off:

### P0 read-side reconcile (`reconcile.js`, pure function, zero-model)

- **three-state verdict** (`reconcileFacts`): per entity·key contest — `supported` (current row + quote re-verified against the corpus; asserted rows count as supported on their word, no guessing), `superseded` (an old value displaced by a later value on the same key: the conflict is lexically visible, displacement is **history, not error** — kept, never deleted), `unverifiable` (quote won't ground / corpus unavailable / evidence too short — always downgrade, **never** judge a conflict the other way);
- **quote grounding gate** (`quoteGrounded`): the quote, whitespace-normalized, must literally appear in the source corpus; <4 characters has no probative value (same normalization as the write-side `normEvidence`, so the two sides are comparable);
- **as-of semantics**: under `upTo`, future rows don't enter the contest (turn-N's world model has no turn-N+1 rows — judging "not yet happened" as "displaced" is a phantom conflict);
- **read-only boundary** (same hard constraint as prime's reconciler): the module never writes or revokes — verdicts go into the report only; deletion goes through the `forget` channel (revoke audit + human confirmation);
- wiring: remember `action=reconcile` (always available, no switch needed — read-only has no behavior surface); corpus auto-aggregated from the index by source (`sourceCorpus`), a source missing from the index = its rows are unverifiable (no corpus guessing).

### P1 topN usage + explicit obsolete declaration (`usage.js`, zero new files, zero new pipes)

- **usage counter** (`usageStats`): one feedback row = one recall-round assessment — **entering the board is an attempt, a `used` verdict is a use**, `rate = used/attempts`; "recalled but unused" is a forgetting premonition, distinct from "never recalled" — two facts kept out of one counter;
- **explicit obsolete** (`verdict=obsolete` + `target:{entity,key}`): a person declares "this memory is stale" and it writes **only to the feedback ledger** — prime's sidecar discipline (an observation *about* a memory is not part of the memory body, which would break snapshot hashes); `makeFeedbackRow` rejects a bare declaration with no target (no execution object);
- **requeue to front**: `forgetPlan({ obsoleteFirst })` puts declared-obsolete keys ahead of the weak-activation order (pinned/hub protection still not exempt) — **with no obsolete rows the sort key is the empty set, bit-for-bit 0.23.x**; the old verdicts (used/ignored/wrong) are untouched by `sourceScores`;
- wiring: remember `action=usage` (read-only; an empty table is reported honestly empty), `action=obsolete` (writes the feedback ledger; a key not in current facts is rejected, not guessed).

### P2 pure-rule noise gate (`noise.js`, honcho organizer shape)

- **templated signal** (`templatedSignal`): ≥70% of messages sharing a **majority common prefix** = machine-stream fingerprint (alerts "Alert:…", CI "Comment on…", webhook fixed openers; numbers/URLs/paths/code are blanked out by `messageSkeleton` before judging — variable slots don't break prefix homogeneity). Prefix length is data-driven (enumerated over 2..16 chars, highest support wins), not preset;
- **schedule signal** (`scheduleSignal`): ≥5 messages whose intervals all fall within ±10% of their mean = machine cadence (no timestamps → honestly undecidable, never guessed);
- **confidence tiers** (`isNoisyStream`, honcho's high/low shape): two signals → high, one → low — **flagging costs more than missing**, so only high blocks (skips autoPropose + warns), low only warns;
- default `noiseGate=false` = autoPropose zero change; the message buffer is pure memory (20 per session) and is cleared with autoPropose on session disposal (no leaks).

### Verification

- `test/reconcile-usage-noise.test.mjs` (11 cases): three-state verdicts + quote gate + as-of + usageStats counter + obsolete targeting + forgetPlan requeue + sourceScores no-perception + noise signal tiers;
- `test/dsh-v24.test.mjs` (3 cases): reconcile read-only (ledger byte-identical) / usage empty table + 50% counter / obsolete real key lands + ghost key rejected + facts history kept.

## Write-Side Near-Duplicate Gate, Heal Action List & Supersedes Version Chain (v0.25.0)

llm-wiki (an engineering implementation of Karpathy's LLM Wiki pattern) makes the claim: **RAG re-reads raw chunks on every query, so knowledge never accumulates; the Wiki pattern distills episodic events into durable facts, and knowledge only grows, never recomputes**. Its "accumulate without rotting" rests on five pillars: events are disposable while quotes ride along (a quote survives its event's prune), an **LLM-free similarity gate blocks duplicates** (each new candidate is cosine-measured against its top-k neighbours — ≥0.89 with matching title Jaccard = NOOP, <0.30 = ADD, only the ambiguous middle band pays one LLM adjudication; thresholds calibrated to 0/36 misclassification on 36 supersession scenarios), a **heal pass** (find contradictions / downgrade stale / flag obsolete — every verdict lands on an action), a draft lifecycle (failed checks degrade to draft rather than reject), and merge provenance (`derived_events` records which events an UPDATE/SUPERSEDE also drew on, so `forget({eventId})` cascades).

Taichu already has analogues: human-approved candidate pool (≈ human-approved), trust ceilings (≈ source_type tiers), v0.24 reconcile (≈ half of heal), compact `covers` (≈ half of merge provenance). Three gaps: no write-side fact-level near-duplicate gate (`用户·env=EKS` vs `用户·部署环境=EKS` is one fact under two keys — the ledger only bloats), reconcile surfaces unverifiable rows but gives no next step, and cross-turn value changes don't record what they displaced (revoke one version and the line breaks). All three land lexically, zero-model, zero change by default:

### P0 write-side near-duplicate gate (`dup-gate.js`, report-only)

- **compares across keys of the same entity**: same-key same-value = idempotent, same-key new-value = a change (that's `surfaceConflicts` territory) — neither is "near-duplicate"; the rot source is one fact written under a second key (`detectConflicts` covers entity-name near-duplicates, not value ones);
- **lexical Jaccard** (the lexical stand-in for llm-wiki's cosine thresholds): normalized char-bigram token sets of values — `≥0.85` near-duplicate, `[0.5, 0.85)` related; lexical-only (embeddings are off by default and vector similarity would cross the zero-model line); thresholds calibrated by replaying against your own ledger (same method llm-wiki uses), never guessed;
- **report-only** (same discipline as `check`): the gate surfaces, it never rejects — blocking a write is the agent's/human's call. Wired into `action=check` (duplicates / nearDup / relatedValues sections) and a `dupPreFilter` pre-screen before autoPropose pools (same fact under another key stays out of the pool; the pool stops rotting).

### P1 heal action list (`heal-report.js`, "found it → what to do")

- **fuses three signals**: open reconcile verdicts (unverifiable/superseded) × quiet windows × usage rates → one **review queue, one action per row**:
  - `reaffirm`: current value won't ground but is still in use → re-confirm (pin + fresh evidence); never drop a value that's being used;
  - `re-revise`: quiet-window exceeded or zero usage, and won't ground → drop and rewrite;
  - `forget`: superseded old value → droppable (when the quota is tight), kept by default (as-of replay still sees it);
- supported rows (all clean) never enter the queue — heal is a to-do list, not a full dump;
- read-only, never writes: the queue is advice; execution stays on the existing channels (forget = revoke audit, pin/re-evidence = remember facts); `action=heal` is read-only and always available (like reconcile, it has no behavior surface, so no switch).

### P2 supersedes version chain (`facts.js` write-side + chain walkers)

- **explicit pointer to the displaced row**: a cross-turn value change carries `supersedes:` = the displaced current row's `rowId` (the write side already computes `latestRow` — zero extra cost; written **only when the displaced row actually has a rowId**, so callers that skip stamping keep zero drift, no guessed ids);
- **`versionChain`**: walks the full version line of an entity·key new→old along explicit `supersedes` links only — legacy rows without the field are *not* inferred from turn order; a missing link is reported as `gaps`, never patched in (as-of genealogy must not fabricate);
- **`chainRowIds` + the `chain` parameter on `forget`**: `{entity,key}` revokes the whole version line at once, one revoke with its own audit entry per row (granularity = row, not "revoked a chain"); the response warns that as-of is irreversible once the old value goes.

### Verification

- `test/dup-gate-heal.test.mjs` (6 cases): dupGate three bands + same-key skip + Jaccard self-consistency + determinism; healReport tiering + count reconciliation; versionChain explicit line / legacy single-row / gap reporting;
- `test/dsh-v25.test.mjs` (3 cases): check surfaces near-duplicates (writes nothing) / cross-turn change lands supersedes + chain revokes row-by-row / heal lists only superseded rows (supported never queued).

## PII Checksum Refinement, Commitment Axis, Reconfirmation Typing & Concept Lexicon (v0.26.0)

Three competitor moves, one theme: stop dressing up guesses. memsearch's sibling project mnemon masks PII with **patterns plus checksums and no model** — a card number only counts if Luhn passes, an IBAN only if mod-97 passes; an order number that fails the check digit is left alone. cairn-memory's CONTEXT.md is a pure lexicon that pins each memory concept down with "Avoid" counterexamples — and two of those concepts are missing from Taichu: a **commitment axis** (is a claim adopted, merely considered, or rejected?) and **reconfirmation** (a premise that *changed* is a challenge to the conclusion, not a verdict that it failed). mem0-ts (the community modular rewrite) contributes little that is new — its ADD/UPDATE/DELETE/NONE op vocabulary and history manager are already covered by the v0.25 supersedes chain and the append-only ledger. All three land as pure functions, zero change by default:

### P0 PII checksum refinement (`pii-refine.js`, lexical + check digits)

- **the pain is measurable**: the `bank_card` pattern (16–19 digits) masks order numbers, long ids and timestamps alike — pii-gate's own header says "prefer over-reporting", but over-reporting until nobody dares to turn the gate on is the same as it never being on;
- **mnemon's fix**: regex produces *candidates*; a check digit confirms them — Luhn for cards (4242 4242 4242 4242 passes, 1234 5678 9012 3456 doesn't), GB 11643 mod-11 for Chinese ID cards; patterns without a check digit (keys, passwords, tokens) stay fully trusted — a missed key costs more than a masked order number;
- **wiring**: `applyPiiGate(text, policy, {refine})` — third arg defaults false, so every existing call site keeps the old hit surface bit-for-bit; DSH config adds `piiRefine` (off by default). Verified: order numbers pass through, real cards still get masked.

### P1 commitment axis (`facts.js`, cairn's claim-qualification commitment enum)

- **three levels, one field**: `adopted` (a current claim, the default for legacy rows — zero drift) / `considered` (weighed, not decided; briefed as "·only considered") / `rejected` (a rejection is still a judgment: kept in the ledger, but pulled out of every injected surface);
- **read-side pull-out** (`filterRejectedClaims`): a `rejected` current value no longer reaches the briefing/recall — it is not deleted (the history stays, as-of replay still sees it); `queryFacts` keeps its full-scan semantics, the filter is the digest's job;
- **auto-extraction stamped `considered`** (`commitmentAxis` off by default): a passing preference the auto-proposer pulled out of conversation is *considered* until a human confirms it — the pool stops treating "mentioned once" as "decided". The stamp travels candidate → accept → fact; a human accept can promote it to `adopted`;
- **the candidate pipeline passes it through** (`normalizeProposal` validates against the whitelist, `addCandidates`/`applyAcceptedCandidate` carry it) — same discipline as `trust` (v0.22): stamped at the source, never invented downstream.

### P2 reconfirmation typing (`facts.js`, cairn's Reconfirmation Suggestion concept)

- **two failure shapes, two words**: a dependency whose value **changed** is a *challenge* — "the premise that supported this conclusion moved; the conclusion may still hold" → the action is to **re-confirm**, not revoke; one that **vanished** is *broken* — the premise is gone, the conclusion lost its support;
- **additive, test-locked**: `stale` rows gain `challenge: true` (old fields untouched — scenario test ④'s `stale[0].current` assertions still pass), the digest wording now says "conclusion needs re-confirmation, not necessarily wrong" instead of lumping everything under "stale";
- **concept lexicon**: README gains a glossary section (borrowing cairn CONTEXT.md's shape: every term carries "Avoid" counterexamples) pinning down Reconciliation / Superseded / Challenge / Broken / Commitment / Reaffirm / Chain / Near-duplicate / Obsolete / Derived view — scattered comments can't hold a concept down, one table can.

### Verification

- `test/pii-refine.test.mjs`: Luhn/GB-11643 check digits on known vectors + refine on/off hit-surface diff;
- `test/commitment.test.mjs`: commitment normalize/commitmentOf/filterRejectedClaims + digest "·only considered" tag + rejected pull-out + autoPropose stamping (on/off);
- `test/reconfirm.test.mjs`: challenge vs broken typing in `dependencyWarnings`/`dependencyDigest` (additive field, old assertions intact).

## Design Red Lines

- **Governance never exceeds data volume**: every facts write must carry `evidence.source`; `quote` kind must hit the source text verbatim.

  > Boundary (spelled out in v0.12.0): the gate proves *this sentence exists verbatim in the source and the fact cites it* — it does **not** prove the `value` is supported by that quote (values may be computed or inferred), and since the index is written by the agent itself, it cannot stop a model that indexes its own fabrication. `taichu_remember` lists such rows under `valueWarnings` without rejecting them; hard constraints belong in the caller.
- **Code enforcement > prompt self-discipline**: conflict rejection, one-way state machines, overdue alarms, inference-chain gaps — all code-judged.
- **Boundary with TME-Agent**: `facts.dependsOn` borrows dependency-propagation but **warns only, never edits** — world knowledge is a semantic event; a human decides how to fix a broken premise.
- **Pure functions never read the clock**: every function takes `{ turn, now }`; timing is injected by the caller.
- **Index is a derived artifact**: the truth is always the ledger + the caller's document chunks.
- **Forgetting never deletes**: the decay curve only changes ranking/attention (importance + half-life); dormant rows are counted, not hidden. Deletion has exactly one channel — `forget`, audited and user-initiated.
- **Abstractions carry premises**: `consolidate` requires `covers` (future premises rejected) and verbatim `evidence`; code marks `stale`/`broken` when a premise is superseded or revoked — induction never masquerades as fact.

## Provenance

The kernel disciplines were ported from dsh-novel-forge (a ledger family validated on ten-thousand-chapter data), generalized into memory for arbitrary agents.

## License

[Apache-2.0](./LICENSE)
