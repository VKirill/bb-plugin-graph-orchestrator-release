---
title: "M4: Stratified Product Council, Bitemporal Memory Hardening, Executable Spec/ADR, SMART Fork-and-Diff, Agentproof DFA & TDD Fail-First Lock"
status: active
owner: VKirill
updated: 2026-12-19
tags: [spec-planner, product-council, bitemporal-memory, agentproof-dfa, tdd-fail-first, operations]
---

# M4: Stratified Product Council, Bitemporal Memory Hardening, Executable Spec/ADR, SMART Fork-and-Diff, Agentproof DFA & TDD Fail-First Lock

Operational reference for the shipped M4 implementation. Every path, table, migration index, RPC method, host method, tool name, UI surface, gate status, violation code, cache behavior, and edge note in this document is verified against the live codebase. For the M1 DAG/receipt substrate, see [m1-dag-engine-and-vk-bridge.md](m1-dag-engine-and-vk-bridge.md). For M2/M3 memory and G1 discovery, see [m2-m3-memory-hub-and-pm-room.md](m2-m3-memory-hub-and-pm-room.md). For the pattern-level view, see [.ai-factory/ARCHITECTURE.md](../.ai-factory/ARCHITECTURE.md).

## 1. Overview and Runtime Boundary

M4 keeps the established runtime split: `server.ts` owns authoritative SQLite state and deterministic orchestration; `host.ts` owns target-machine filesystem truth and process execution; `app.tsx` renders typed-RPC evidence only. The planning evidence chain is:

```text
G1 owner-approved Discovery Brief
  -> Stratified Product Council evidence
  -> G2 executable spec + ADRs
  -> G3 SMART Fork-and-Diff + Agentproof DFA
  -> G4 model-inverted Plan Critic
  -> host-side TDD Fail-First lock
  -> execution eligibility
```

```mermaid
flowchart LR
    subgraph UI["app.tsx (BB UI)"]
        TAB[Spec & Council tab]
        CARD[GraphOrchDirectiveCard]
    end
    subgraph Server["server.ts (hub)"]
        RPC[30-method RPC contract]
        SVC[SpecPlannerService]
        MEM[MemoryHubService]
        SQL[(plugin data.db)]
    end
    subgraph Host["host.ts (target machine)"]
        WRITE[writeSpecArtifacts]
        TDD[runTddFailFirst]
        FS[Confined workspace filesystem]
        PROC[argv subprocesses, shell:false]
    end
    UI --> RPC
    RPC --> SVC
    RPC --> MEM
    SVC --> SQL
    MEM --> SQL
    SVC -->|02-spec.md + ADR markdown| WRITE
    SVC -->|promise/regression checks| TDD
    WRITE --> FS
    TDD --> PROC
```

Three zero-drift boundaries are important before using the system:

1. `specRunCouncil` does **not** call external model providers. It validates, anonymizes, aggregates, caches, and persists proposer/critique payloads supplied by the caller. The conceptual proposer → blind critic → rank aggregation → Weaver → Chairman pipeline is deterministic post-processing in this milestone.
2. `specSubmitCritic` does **not** call the named critic model. It deterministically evaluates the caller-supplied critic metadata, node/promise map, LOC estimate, and optional findings.
3. M4 returns execution eligibility evidence; it does not ship the M5 wave executor. `canUnlockFeatureExecution` is a predicate, not a worker dispatch side effect.

Two server-side trust consequences are part of the hardened runtime:

- `specGetRunArtifacts.gateStatus` is computed from SQLite evidence and is the authoritative G2/G3/G4/TDD/execution state consumed by the UI. Client-supplied compatibility fields do not override it.
- In the full `server.ts` composition, `authorizeNode` and implicit receipt authorization for `feature` runs call the M4 feature gate before authorization. There is no legacy `feature` bypass: a feature run must have G2 spec evidence, graph-bound passing G3 evidence, approved G4 evidence bound to the active compiled contract, and a `red_confirmed` TDD receipt before node authorization or receipt-driven implicit authorization succeeds.

`GraphOrchDirectiveCard` renders the same chain as six stages: Discovery G1, Spec & Council G2, SMART/DFA G3, Plan Critic G4, TDD Lock, and Execution.

## 2. Shared `_bb_migrations` Layout (`0..47`)

`server.ts` applies 48 append-only statements in this exact order: core bridge (`1`), DAG engine (`13`), memory hub (`7`), PM room (`4`), memory-hub bitemporal hardening (`16`), and spec planner (`7`). Module repositories compose the same prefixes when migrated independently, so their shared indexes do not move.

| Shared index | Owner | Artifact |
|---:|---|---|
| `0` | `core-bridge` | `CREATE TABLE core_bridge_thread_keys` |
| `1` | `dag-engine` | `CREATE TABLE dag_runs` |
| `2` | `dag-engine` | `CREATE TABLE dag_route_events` |
| `3` | `dag-engine` | `CREATE TABLE dag_waves` |
| `4` | `dag-engine` | `CREATE TABLE dag_nodes` |
| `5` | `dag-engine` | `CREATE TABLE artifact_receipts` |
| `6` | `dag-engine` | `CREATE TABLE claim_ledger_entries` |
| `7` | `dag-engine` | `CREATE INDEX idx_dag_runs_project_status` |
| `8` | `dag-engine` | `CREATE INDEX idx_dag_nodes_run_wave` |
| `9` | `dag-engine` | `CREATE INDEX idx_artifact_receipts_run_node_sup` |
| `10` | `dag-engine` | `CREATE INDEX idx_dag_route_events_run` |
| `11` | `dag-engine` | `CREATE INDEX idx_claim_ledger_receipt` |
| `12` | `dag-engine` | `ALTER TABLE dag_runs ADD COLUMN workspace_root TEXT` |
| `13` | `dag-engine` | `ALTER TABLE dag_runs ADD COLUMN host_id TEXT` |
| `14` | `memory-hub` | `CREATE TABLE memory_entities` |
| `15` | `memory-hub` | `CREATE TABLE memory_entity_aliases` |
| `16` | `memory-hub` | `CREATE TABLE memory_edges` |
| `17` | `memory-hub` | `CREATE TABLE memory_episodes` |
| `18` | `memory-hub` | `CREATE VIRTUAL TABLE memory_episodes_fts USING fts5(episode_id UNINDEXED, project_id, task_archetype, stack_tags, failure_signature, summary, dead_ends)` |
| `19` | `memory-hub` | `CREATE TABLE memory_wiki_nodes` |
| `20` | `memory-hub` | `CREATE INDEX idx_memory_episodes_project_created` |
| `21` | `pm-room` | `CREATE TABLE pm_discovery_briefs` |
| `22` | `pm-room` | `CREATE TABLE pm_in_flight_locks` |
| `23` | `pm-room` | `CREATE INDEX idx_pm_briefs_project_status` |
| `24` | `pm-room` | `CREATE INDEX idx_pm_in_flight_project_status` |
| `25` | `memory-hub` bitemporal | `ALTER TABLE memory_edges ADD COLUMN valid_at INTEGER NOT NULL DEFAULT 0` |
| `26` | `memory-hub` bitemporal | `ALTER TABLE memory_edges ADD COLUMN invalidated_at INTEGER` |
| `27` | `memory-hub` bitemporal | `ALTER TABLE memory_edges ADD COLUMN expired_at INTEGER` |
| `28` | `memory-hub` bitemporal | `ALTER TABLE memory_edges ADD COLUMN reference_time INTEGER` |
| `29` | `memory-hub` bitemporal | `ALTER TABLE memory_edges ADD COLUMN superseded_by_edge_id TEXT` |
| `30` | `memory-hub` bitemporal | `ALTER TABLE memory_edges ADD COLUMN invalidation_reason TEXT` |
| `31` | `memory-hub` bitemporal | `ALTER TABLE memory_edges ADD COLUMN confidence REAL NOT NULL DEFAULT 1.0` |
| `32` | `memory-hub` bitemporal | `ALTER TABLE memory_edges ADD COLUMN episode_ids_json TEXT NOT NULL DEFAULT '[]'` |
| `33` | `memory-hub` bitemporal | `CREATE TABLE memory_edge_relations` |
| `34` | `memory-hub` bitemporal | `ALTER TABLE memory_wiki_nodes ADD COLUMN valid_at INTEGER NOT NULL DEFAULT 0` |
| `35` | `memory-hub` bitemporal | `ALTER TABLE memory_wiki_nodes ADD COLUMN invalidated_at INTEGER` |
| `36` | `memory-hub` bitemporal | `ALTER TABLE memory_wiki_nodes ADD COLUMN expired_at INTEGER` |
| `37` | `memory-hub` bitemporal | `ALTER TABLE memory_wiki_nodes ADD COLUMN retracted_at INTEGER` |
| `38` | `memory-hub` bitemporal | `ALTER TABLE memory_wiki_nodes ADD COLUMN invalidation_version_stamp TEXT` |
| `39` | `memory-hub` bitemporal | `CREATE TABLE memory_dead_ends` |
| `40` | `memory-hub` bitemporal | `CREATE VIRTUAL TABLE memory_dead_ends_fts USING fts5(dead_end_id UNINDEXED, project_id, task_archetype, failure_signature, hypothesis)` |
| `41` | `spec-planner` | `CREATE TABLE council_sessions` |
| `42` | `spec-planner` | `CREATE TABLE council_entries` |
| `43` | `spec-planner` | `CREATE TABLE spec_documents` with `UNIQUE(run_id, version)` |
| `44` | `spec-planner` | `CREATE TABLE spec_forks` |
| `45` | `spec-planner` | `CREATE TABLE llm_prefix_cache` with `prompt_hash` primary key |
| `46` | `spec-planner` | `CREATE INDEX idx_council_entries_session` |
| `47` | `spec-planner` | `CREATE INDEX idx_spec_forks_run` |

Never reorder or edit shipped statements. BB stores statement hashes in `_bb_migrations` and rejects changed or reused indexes.

## 3. Append-Only Bitemporal Memory Hardening

### 3.1 Schema objects and time model

M4 adds bitemporal columns and tables to the M2 memory hub:

| SQLite object | Added/changed fields | Purpose |
|---|---|---|
| `memory_edges` | `valid_at`, `invalidated_at`, `expired_at`, `reference_time`, `superseded_by_edge_id`, `invalidation_reason`, `confidence`, `episode_ids_json` | Append-only world-time/system-time edge truth and closure provenance. |
| `memory_edge_relations` | `id`, `from_edge_id`, `to_edge_id`, `relation_type`, `probability`, `judge_id`, `created_at` | Evidence links between edges. `relation_type` is constrained to `SUPERSEDED_BY`, `CONTRADICTS`, `RESTATES`, or `REFINES`. |
| `memory_wiki_nodes` | `valid_at`, `invalidated_at`, `expired_at`, `retracted_at`, `invalidation_version_stamp` | Tombstones and point-in-time filtering for project wiki rows. |
| `memory_dead_ends` | `dead_end_id`, `episode_id`, `project_id`, `task_archetype`, `failure_signature`, `hypothesis`, `failure_evidence_ptr`, `version_stamp_json`, `valid_at`, `invalidated_at`, `expired_at`, `superseded_by_skill_id`, `created_at` | Append-only dead-end facts extracted from episodes or inserted by the bitemporal repository. |
| `memory_dead_ends_fts` | `dead_end_id UNINDEXED`, `project_id`, `task_archetype`, `failure_signature`, `hypothesis` | FTS5 search index over dead-end facts. |

The bitemporal point-in-time predicate is closed-open in both dimensions:

- world validity: `validAt <= asOfValidMs` and (`invalidatedAt` is null or `invalidatedAt > asOfValidMs`);
- system belief: `createdAt <= asOfTxMs` and (`expiredAt` is null or `expiredAt > asOfTxMs`).

`reference_time` is stored on edges but is not part of the point-in-time predicate. For rows migrated before M4, edge `valid_at = 0` is interpreted as `created_at` by repository reads and SQL pushdown expressions.

### 3.2 Graphiti/NAMS edge invalidation evaluator

`src/modules/memory-hub/models/bitemporal.ts` implements `evaluateBitemporalInvalidation` with two NAMS thresholds:

| Contradiction probability | Stored evidence? | Can close the older edge? |
|---:|---|---|
| `< 0.30` | no | no |
| `>= 0.30` and `< 0.80` | yes, with `closesSourceEdge: false` | no |
| `>= 0.80` | yes | yes only for `SUPERSEDED_BY` or `CONTRADICTS`, subject to standing-rule protection |

Exact rules:

- `RESTATES` and `REFINES` relations can be stored as evidence but never close an edge in the shipped evaluator.
- A candidate whose `validAt` is not newer than the incoming edge and is still valid at the incoming edge's `validAt` is closed at the incoming edge's `validAt`; its `expiredAt` is the candidate's existing `expiredAt` or the current system time.
- If a contradicting candidate is newer than the incoming edge, the incoming edge is backfill: it is invalidated at the earliest newer candidate `validAt` and expired at the current system time instead of overwriting newer truth.
- If the incoming edge already has `invalidatedAt` but no `expiredAt`, the evaluator sets `expiredAt` to current system time and reason `superseded`.
- Closure reason is `superseded` for `SUPERSEDED_BY` and `contradicted` for `CONTRADICTS`. The schema/model also define `retracted`, `source_drift`, and `ttl_expired`, but this evaluator does not emit those three reasons.
- Standing-rule protection applies only when the candidate input is marked `isStandingRule: true`, the new edge is marked `isProgressEpisode: true`, and `explicitSupersession` is not true. `isStandingRule` is caller-supplied evidence metadata, not a column on `memory_edges`.

`recordBitemporalEdge` inserts the new edge, closes selected candidate edges, and writes all evidence rows in one immediate SQLite transaction. Evidence rows point from the candidate edge id to the new edge id and preserve `judge_id`.

> [!IMPORTANT]
> In the shipped M4 composition, `recordBitemporalEdge` is a repository primitive and is not exposed as its own RPC/tool method. `memoryRecordEpisode` still uses the M2 deterministic graph-edge upsert, which writes only the original edge columns and therefore leaves M4 edge fields at their defaults. The invalidation evaluator is shipped, exported, and unit-tested, but episode ingestion does not automatically populate contradiction evidence or close edges.

### 3.3 Wiki tombstones and GPM non-revival admission

When the M4 tombstone columns exist, `memorySyncWiki` no longer hard-deletes rows whose Markdown file disappeared. The production sync path in `memory-sqlite-repo.ts` updates missing rows to:

- `drift_status = 'retracted'`;
- `needs_reverification = 1`;
- `invalidated_at = COALESCE(invalidated_at, <tombstone time>)` when the bitemporal column exists;
- `expired_at = COALESCE(expired_at, <tombstone time>)`;
- `retracted_at = COALESCE(retracted_at, <tombstone time>)`.

The tombstone time is the maximum `syncedAt` across the snapshot's pages, falling back to current wall-clock time when the snapshot is empty. `COALESCE` preserves an earlier invalidation/expiry/retraction timestamp when one already exists.

Missing-path removal is guarded by scan completeness. `memorySyncWiki` computes `scanComplete` only when the host scan has no skipped/unreadable entries **and** no page parse errors; it passes `removeMissingPaths` to the snapshot upsert only in that case. An incomplete scan or a parse-error snapshot can upsert/admit the pages it read, but cannot mass-tombstone rows merely because their files were absent from incomplete evidence.

Wiki updates are append-only at the database level. Before replacing a changed active page, the snapshot upsert copies the previous row to a sibling history row whose internal canonical id is `<canonicalId>\u001fhist:<validAt>:<syncedAt>:<newSyncedAt>`; `\u001f` is the ASCII Unit Separator control character, and a collision receives a numeric `:2`, `:3`, ... suffix. The control-prefixed marker is reserved for repository-owned history rows, so a user-authored canonical id containing ordinary `#hist:` text remains intact rather than being mistaken for internal history. The historical copy preserves the old content and provenance, uses the old effective `valid_at` (`valid_at`, or `synced_at` when zero), and sets both `invalidated_at` and `expired_at` to the new snapshot time. The active row then receives the new content, `valid_at = syncedAt`, and cleared tombstone columns. History rows are excluded from ordinary active reads but remain queryable through bitemporal/as-of surfaces; legacy archived rows that already use the old numeric `#hist:` shape remain readable as history.

Retracted rows receive the same protection before revival. When non-revival admission accepts a page whose active row is retracted, the snapshot upsert first archives that retracted row as another `<canonicalId>\u001fhist:...` version with its original content and tombstone timestamps, and only then upserts the revived active row and clears the tombstone. Revival therefore never destroys the evidence of what was retracted.

Default wiki reads exclude rows with non-null `retracted_at`, `expired_at`, or `invalidated_at`. Callers can intentionally include inactive rows with `includeExpired`/`includeStale` in the lower-level/API surfaces that expose those flags. Context-pack compilation explicitly enumerates expired/retracted ids, removes those nodes from prompt candidates, and reports them in `excludedExpiredIds` as well as merged `excludedStaleWikiIds`.

Non-revival admission uses `evaluateNonRevivalAdmission`:

| Reason code | Result | Exact condition |
|---|---|---|
| `admitted_new` | admitted | No row/tombstone exists, or after the higher-version and blocking checks the incoming fact is treated as new. |
| `admitted_operator_override` | admitted | `operatorReadmit` is true in the pure/low-level evaluator. |
| `admitted_higher_version` | admitted | `incomingVersion` is greater than the retracted provenance version. |
| `blocked_retracted_non_revival` | blocked | The incoming content SHA-256 is identical to the retracted content, or the incoming version is less than/equal to the retracted version. |

The higher-version check runs before the blocking check, so even identical content is readmitted when the version increases. The production wiki snapshot path does not expose an operator override; it admits a tombstoned page only through the rules above and then clears `retracted_at`, `expired_at`, and `invalidated_at` after upserting.

The low-level `BitemporalMemoryRepo.retractMissingWikiNodes` method has a slightly different status label from the production sync path: it sets `drift_status = 'superseded'` while setting the same tombstone timestamp columns. Do not treat that repository convenience method as the exact `memorySyncWiki` status writer.

### 3.4 Append-only `memory_dead_ends` and FTS5

When the M4 tables exist, `memoryRecordEpisode` extracts each `deadEnds` string into `memory_dead_ends` inside the episode transaction:

- deterministic id: `<episodeId>:<zero-based index>`;
- `failure_evidence_ptr`: `sourceRunId` when supplied, otherwise the episode id;
- `version_stamp_json`: `{ projectId, stackTags: "<comma-joined tags>" }`;
- `valid_at` and `created_at`: episode creation time;
- `invalidated_at`, `expired_at`, and `superseded_by_skill_id`: null.

The row insert is `INSERT OR IGNORE`; the FTS row is inserted only when the dead-end row was newly inserted. Re-recording the same episode id can update the mutable `memory_episodes` row, but it does not rewrite an existing append-only dead-end hypothesis.

Do not confuse this deterministic episode-ingestion id scheme with direct `BitemporalMemoryRepo.recordDeadEnd` calls: that low-level repository method generates random `dead_<uuid>` ids and uses a plain `INSERT` (plus an unconditional FTS row) inside its own transaction. The deterministic `<episodeId>:<index>` ids exist only on the `memoryRecordEpisode` path.

`memory_dead_ends` has no RPC delete path. `resolveDeadEndWithSkill` is a low-level repository method that marks `superseded_by_skill_id`; when `invalidateAtMs` is supplied it also sets `invalidated_at` to that world time and `expired_at` to current system time. This method is not exposed as a server RPC/tool in M4.

### 3.5 SQL pushdown before `LIMIT`

Dead-end and edge time filters are applied in SQL before `LIMIT`, preventing post-filter dilution:

- `listActiveDeadEnds` filters `valid_at`/`invalidated_at` for `asOfValidMs`, `created_at`/`expired_at` for `asOfTxMs`, or current active nulls when no as-of timestamp is supplied, then applies `LIMIT` in the same query.
- `queryEdgesAsOf` uses the same closed-open edge predicate in SQL before `LIMIT` and uses the `valid_at = 0 -> created_at` fallback expression.
- Wiki listing pushes as-of predicates into SQL, although it does not use `LIMIT` in the shipped implementation.
- `includeExpired: true` on dead-end listing bypasses active-time filtering entirely; it is an audit/expired-view flag, not an as-of query by itself.

FTS5 dead-end search first tokenizes free text with the source regex `[A-Za-z0-9_\u0400-\u04FF-]+` (ASCII alphanumerics, underscore, the Cyrillic block U+0400–U+04FF, hyphen), quotes each token as a prefix term, and joins terms with `OR`. The joined SQL query applies project/time filters before BM25 ordering and `LIMIT`.

`memoryListDeadEnds` sanitizes `failureSignature` and `hypothesis` at read time through the same injection scanner used for memory search. Stored rows are not rewritten; a hostile line can appear as `[QUARANTINED_UNTRUSTED_PATTERN:instruction_override]` in API output.

### 3.6 Fuzzy entity matching helpers

The pure bitemporal model also exports entropy-gated fuzzy entity helpers:

| Band | Exact predicate |
|---|---|
| `skipped_low_entropy` | either string has fewer than 6 characters or minimum Shannon entropy `< 1.5` |
| `auto_merge` | character-trigram Jaccard `>= 0.9` |
| `pending_same_as` | character-trigram Jaccard `>= 0.8` and `< 0.9` |
| `distinct` | character-trigram Jaccard `< 0.8` |

These helpers are exported from the memory model barrel and unit-tested, but the shipped `upsertEntityWithAliases` path does not call them; entity resolution remains the M2 deterministic alias/canonical normalization logic.

## 4. Stratified Product Council and `llm_prefix_cache`

### 4.1 Input shape and validation

`specRunCouncil` accepts `runId`, `gateStage` (`G2_spec`, `G3_dag`, or `G4_critic`), `promptContext`, `config`, `proposals`, `critiques`, and optional `chairmanSynthesis`.

The configuration schema requires:

| Field | Exact constraint |
|---|---|
| `proposerCount` | integer `5..20` |
| `layers` | at least one non-empty layer of council components |
| `weaverTopK` | integer `1..10`, default `5` |
| `chairmanModel` | non-empty string |
| `anonymizeStage2` | literal `true` |

Component roles admitted by the schema are `proposer`, `blind_critic`, `ranker`, `weaver`, `chairman`, `plan_critic`, `unit_test_generator`, and `unit_test_evaluator`. In the shipped service, only configured `proposer` and `blind_critic` components produce council entries; ranker/weaver/chairman behavior is deterministic aggregation/synthesis rather than separate model invocation. Components are discovered in every configured layer and retain their original `layerIndex` in `council_entries` (the standard fixture places blind critics in `layers[1]`). `validateStratifiedCouncilConfig` additionally requires configured proposer components to span at least two distinct non-empty `providerGroup` values.

The service accepts bounded partial proposer turn-out: `proposals.length` must be at least `5` and no greater than configured `proposerCount`, but it does not have to equal `proposerCount`. Matching is strict, however: every supplied proposal must exactly match a configured proposer component by both `providerGroup` and `model`, and every supplied critique must exactly match a configured blind critic by both `criticProviderGroup` and `criticModelId`. There is no positional or first-available fallback. `samples` caps how many outputs one configured component can carry.

`validateCouncilParticipants` reports machine-readable roster errors: `undeclared_proposer_model:<providerGroup>/<model>`, `proposer_capacity_exceeded:<providerGroup>/<model>`, `undeclared_critic_model:<providerGroup>/<model>`, `critic_capacity_exceeded:<providerGroup>/<model>`, `missing_required_critic:<providerGroup>/<model>`, `unknown_ranking_label:<critic>:<label>`, and `duplicate_ranking_label:<critic>:<label>`. Every configured blind critic must supply at least one critique.

Config validation error strings are `proposer_count_out_of_range`, `stage2_anonymization_required`, `weaver_topk_out_of_range`, and `insufficient_provider_stratification`. Schema parsing usually rejects impossible shapes before these pure-model strings surface.

### 4.2 Stage-2 `Response A..T` anonymization

`anonymizeCouncilProposals` assigns labels by proposal array index: `Response A` through at most `Response T` for 20 proposals. The blinded proposal object contains only:

- `anonLabel`;
- `summary`;
- `proposedPromises`;
- `proposedNoGos`;
- `proposedAdrs`;
- `estimatedLocDelta`.

It omits `modelId` and `providerGroup`. The server retains `labelMap` as `Response X -> providerGroup/modelId` for audit and aggregate output. Because the service does not itself send prompts to external critics, it cannot prove what an external critic actually saw; callers must supply rankings over the anonymous labels. The implementation does canonicalize a blinded-proposal summary into the blind-critic prompt hash input.

### 4.3 Borda/average-rank aggregation and Weaver Top-K

`aggregateBlindRankings` processes every supplied critique ranking directly:

- unknown labels and repeated labels inside one critique are ignored;
- the first accepted label receives rank position `1`, the next `2`, and so on;
- Borda score for a label at zero-based rank position `r` among `N` labels is `N - r`;
- labels with zero votes receive `averageRank = N + 1`;
- sorting is `averageRank` ascending, then `bordaScore` descending, then `anonLabel` lexicographically ascending.

`selectWeaverTopK` slices that sorted list to `min(weaverTopK, ranked.length)`. It does not filter by score quality or require unanimity.

### 4.4 Chairman synthesis and scope ladder

If `chairmanSynthesis` is supplied, it is schema-validated and returned unchanged as the synthesis override. No G2 ladder-subset validation is applied inside `specRunCouncil`; G2 validation happens later in `specGenerateDoc`.

Without an override, `synthesizeChairmanContract` merges the Weaver-selected proposals in ranked order:

- validation promises deduplicated by `promiseId`;
- No-Gos trimmed and deduplicated by exact text;
- ADRs deduplicated by `adrId`;
- all merged promise ids form `S3 Full DoD`;
- `S1 MVP` is the first `ceil(40%)` of merged promise ids, minimum one when the contract is non-empty;
- `S2 V1` is the first `ceil(75%)`, clamped to at least the S1 count;
- `appetiteTurns` for each tier is `max(1, promiseIds.length)`.

This generated ladder is structurally `S1 ⊆ S2 ⊆ S3`. An override can violate that invariant until `specGenerateDoc` rejects it.

### 4.5 Content-addressed `llm_prefix_cache`

Every persisted proposer/blind-critic entry computes `promptHash` as canonical-json SHA-256 over exactly:

```json
{
  "modelId": "<configured component model>",
  "role": "proposer|blind_critic",
  "systemPrompt": "gateStage:<G2_spec|G3_dag|G4_critic>|provider:<providerGroup>|comp:<zero-based flattened layer-component position>|sample:<zero-based sample index>",
  "userPrompt": "<operation-dependent prompt text>",
  "temperature": <configured temperature as a number>
}
```

Proposer user prompts are `promptContext`. Blind-critic user prompts are canonical JSON containing `promptContext` and the canonical blinded-proposal summary. Token counts are estimates: `max(1, ceil(characterCount / 4))`, where input tokens count `systemPrompt + "\n" + userPrompt` characters and output tokens count the canonical payload JSON characters.

The `comp` component index makes two otherwise identical proposer or blind-critic components in different configuration positions produce distinct prompt hashes and distinct `council_entries` rows. The cache row key is global `llm_prefix_cache.prompt_hash`, not run-scoped. A cached row is a hit only when its stored `response_json` is byte-identical to the canonical payload JSON for the current entry; hash equality alone is not enough. This strict payload comparison prevents a stale same-prefix response from being replayed after the proposal or critique payload changes. On a miss, the current payload is written with `INSERT OR REPLACE` inside the same immediate SQLite transaction as the council session and entries, so cache/session writes cannot be half-persisted by that operation. Cache hits reuse cached token counts; because the payload is identical, the semantic payload is unchanged. A new council session and fresh `council_entries` rows are still written on every run even when all entries hit the cache. An identical repeated input therefore reaches 100% hits for the same deterministic entries, while `cacheHits` and `cacheMisses` remain per-session counts. `specGetRunArtifacts.prefixCacheStats` is global across all runs, not filtered by `runId`.

The cache is used only by the council path. G2 document rendering, SMART mutations, G4 evaluation, and TDD execution do not use `llm_prefix_cache`.

## 5. G2 Executable Spec and ADR Generation

### 5.1 Validation contract and gate errors

`specGenerateDoc` first validates the Chairman synthesis with `validateSpecGateG2`. Validation promises have `promiseId`, `earsOrGwt`, `checkCommand`, `checkArgv`, `mustFailBeforeWork`, and `riskTag` (`standard`, `high_risk`, `auth`, `billing`, or `schema`).

Gate error strings are emitted with suffixes where applicable:

| Error prefix | Meaning |
|---|---|
| `empty_run_id` | Run id is blank. |
| `empty_validation_contract` | No validation promises exist. |
| `empty_no_gos` | No No-Gos exist. |
| `empty_promise_id:<index>` | Promise id is blank. |
| `empty_ears_or_gwt:<promiseRef>` | EARS/GWT text is blank. |
| `empty_check_command:<promiseRef>` | Check command is blank. |
| `empty_check_argv:<promiseRef>` | `checkArgv` is empty or contains a blank argument. |
| `duplicate_promise_id:<promiseId>` | Promise id repeats in the contract. |
| `unknown_tier_promise_id:<tier>:<promiseId>` | A scope tier references a promise absent from the contract. |
| `scope_ladder_subset_violation:s1Mvp_not_subset_s2V1` | S1 is not a subset of S2. |
| `scope_ladder_subset_violation:s2V1_not_subset_s3FullDod` | S2 is not a subset of S3. |
| `scope_ladder_missing_contract_promise:s3FullDod:<promiseId>` | A contract promise is absent from S3. |
| `empty_selected_scope_tier:<tierField>` | The selected `S1_MVP`/`S2_V1`/`S3_FULL` tier has no promises. |

The scope tier enum values are `S1_MVP`, `S2_V1`, and `S3_FULL`; the corresponding synthesis fields are `s1Mvp`, `s2V1`, and `s3FullDod`.

### 5.2 Rendered artifact paths and Markdown

For every generated version the host writes an immutable versioned executable spec and updates the current-version pointer:

```text
.orchestrator/specs/<runId>/v<N>/02-spec.md   # immutable snapshot for spec version N
.orchestrator/specs/<runId>/02-spec.md       # current-version pointer
```

The database column `spec_documents.spec_markdown_path` stores the current-version pointer `.orchestrator/specs/<runId>/02-spec.md`; the host response separately reports `versionedSpecPath` when a version was supplied.

ADR markdown files are written under:

```text
.orchestrator/wiki/DECISIONS/ADR-*.md
```

The spec Markdown has these sections in order:

1. `# Executable Specification` metadata (run id, title, selected tier, generated timestamp);
2. `## Scope Ladder (S1 MVP / S2 V1 / S3 Full DoD)` with summary, appetite, promise ids, and a `(selected)` marker;
3. `## Non-Goals (No-Gos)`;
4. `## Validation Contract (EARS / GWT)`;
5. `## Architecture Decision References`.

Validation promises are grouped by id prefix in domain order `data -> api -> behavior -> ui -> general`. Prefix recognition is lowercase regex-based: data/db/database/schema/migration, api/rpc/endpoint/contract, behavior/behaviour/workflow/user, ui/ux/visual/screen/frontend, otherwise general.

Each generated ADR starts with Memory Hub-compatible YAML frontmatter (`canonical_id`, `title`, `entity_type: "adr"`, `scope_paths`, `supersedes`, provenance fields, `version`, and `invalidation_rule`) before the body. The body contains `# <adrId>: <title>`, `## Status` with `accepted`, `## Context`, `## Decision`, and `## Rejected Alternatives`. The host currently writes the files under `.orchestrator/wiki/DECISIONS/`; their frontmatter declares the logical ADR scope `.orchestrator/wiki/adrs`. Because `memorySyncWiki` recursively scans Markdown under `.orchestrator/wiki`, the generated files are ingested from their shipped `DECISIONS` location, and the composed end-to-end test verifies that they parse with zero errors.

ADR filenames are derived server-side: a leading uppercase `ADR-` prefix is stripped, slashes/backslashes and invalid characters become hyphens, repeated hyphens collapse, edge hyphens trim, empty ids become `untitled`, and the final shape is `ADR-<sanitized>.md`. The host independently rejects filenames that do not match `^ADR-[A-Za-z0-9._-]+\.md$` or contain `..`.

### 5.3 Canonical `spec_sha256`

`computeCanonicalSpecSha256` is SHA-256 over:

1. canonical-json `{ adrRefs, validationContract }` with sorted object keys;
2. one `\n` byte;
3. LF-normalized spec Markdown.

It is stable across object key order and CRLF/CR versus LF input. This is the authoritative `spec_documents.spec_sha256` exposed by RPC/UI.

The host method's own `writeSpecArtifacts` output also has a field named `specSha256`, but that transport value is only the raw SHA-256 of the written Markdown bytes. The service does not copy it into `spec_documents`; do not confuse the two hashes.

### 5.4 Host write confinement, versioning, and atomicity

`writeSpecArtifacts` canonicalizes the workspace root with `realpathSync.native` and rejects invalid roots. Run ids must match `^[A-Za-z0-9._-]+$` and must not be `.`, contain `..`, or contain either slash type. Existing artifact ancestors and targets are inspected before creation/writing; symlinked or non-directory ancestors and symlinked targets fail closed with `scope_violation`.

The versioned spec snapshot `.orchestrator/specs/<runId>/v<N>/02-spec.md` is immutable. Rewriting identical bytes is a no-op, but attempting to overwrite it with different bytes throws `scope_violation`; this prevents silent mutation of already published evidence. The current spec pointer and ADR files may be replaced by a newer generation.

The versioned spec, current spec pointer, and ADR files are staged as one bundle before publication. Every file is first written to a random `.spec-artifact-stage-<uuid>.tmp` file in its target directory. Only after all staged bytes exist does the host publish the bundle in order. Publication never unlinks a target first: an existing target is renamed aside to a random `.spec-artifact-bak-<uuid>` sibling, the staged file is renamed into place, and backups are deleted only after the complete bundle succeeds. If any publish step fails, already published files are rolled back in reverse order and backups are restored best-effort, so a failing ADR write cannot leave a half-published v2 spec or corrupt the prior current spec. Immutable versioned snapshots are also compared before staging and reject differing-byte overwrites.

`spec_documents.version` is `MAX(version) + 1` per run inside the insert transaction, and the table enforces `UNIQUE(run_id, version)`.

### 5.5 Server-side generation safety, trusted binding, and rollback

`generateSpecAndAdr` hardens the write path before artifacts reach the host:

- The run must exist in `dag_runs`; an unknown run throws `run_not_found:<runId>` before rendering or host writes.
- Trusted run binding is resolved from persisted state first. If the run was previously bound to a canonical workspace or host, supplied values must match that binding (`workspace_binding_mismatch` or `host_binding_mismatch`). When the run is already bound to a non-local host and the caller omits `hostId`, the persisted host is used rather than resetting the operation to the `"local"` default. Remote workspace paths are canonicalized lexically in the remote host's path syntax rather than through the server filesystem: `C:\repo\project` and `C:/repo/project` normalize to the same remote key (stored with a lowercase drive letter as `c:/repo/project`) and are never prefixed with the server's POSIX `process.cwd()`. Once that binding exists, both slash spellings are accepted by spec generation, `compileWaveDag`, and `verifyTddFailFirst` with zero `workspace_binding_mismatch`. When no binding exists, the first supplied workspace/host pair is canonicalized and persisted by `bindRunWorkspaceIfUnset` only after the host write succeeds; a failed first generation therefore does not pin `"local"` or an unreachable host onto the run, and a retry on the real host can succeed. A post-write verification read rejects any mismatch.
- Generation is serialized per run inside the server process with an async in-flight lock. Concurrent calls therefore produce monotonically increasing versions rather than interleaving `MAX(version)+1` reads. The SQLite `UNIQUE(run_id, version)` constraint remains the database backstop; the in-memory lock is not a cross-process cluster lock.
- ADR filenames are deduplicated case-insensitively after sanitization. Collisions such as `ADR-001` and `ADR 001` throw `duplicate_adr_filename_collision` before any host write.
- Publication is database-before-host with an explicit visibility gate: `insertSpecDocument` assigns and persists the new `spec_documents` row before `writeSpecArtifacts` is invoked, and its publication metadata starts as `published: false`. If the insert fails, the host write is never called and prior versions on disk are untouched. While the host write is still in flight, `specSubmitCritic`, `specVerifyTddLock`, and the feature gate used by `authorizeNode` reject the row with `spec_publication_incomplete`. Only after artifact write, raw hash verification, workspace binding, and baseline metadata persistence succeed does `markSpecPublished` flip the metadata to `published: true`. Schema validation, duplicate ADR filename, and inline-secret failures happen before insert and therefore leave no new row. A confirmed pre-write host rejection (notably a scope violation before artifact bytes are staged) performs a compensating `deleteSpecDocument` rollback because the host provably did not publish artifact bytes. A transport failure, `host_spec_sha256_mismatch`, or post-write verification failure is ambiguous: the new row is retained as `published: false`, `spec.doc.failed` is emitted, and downstream gates remain closed even if the host already wrote the new `v<N>` bundle. Retrying generation allocates the next version (`v<N+1>`), so immutable versioned snapshots cannot collide and a stale earlier version cannot authorize execution.
- Artifact writes are staged and committed as a bundle with backup/rollback as described in Section 5.4. If a later ADR target write fails inside the host, the host unpublishes and rolls back the partial bundle best-effort and preserves prior v1 bytes. The server still treats an I/O or transport failure as ambiguous unless it is a confirmed pre-write scope/validation rejection: the database row remains `published: false` rather than being optimistically removed, and the clean retry receives a fresh version number.
- After a successful host write/hash verification, a valid host-reported `baseCommitSha` is stored in the publication metadata together with the canonical workspace and host binding. The pin is conflict-immutable: a different pre-existing pin for the same spec id raises `baseline_commit_mismatch`. This pinned baseline, not a later caller-supplied value, is the server authority used by TDD verification. If the host omits `baseCommitSha` or reports `no-git-head`, publication metadata becomes `published: true` with `baselineCommitSha: null`; for a `feature` run this is not an unlock path. `verifyTddFailFirst` rejects before registering an attempt or calling the host with `spec_baseline_commit_missing`, and `authorizeNode`/`gateStatus` report the same blocker rather than accepting an arbitrary unpinned commit.

A successful generation therefore writes `.orchestrator/specs/<runId>/v<N>/02-spec.md`, updates `.orchestrator/specs/<runId>/02-spec.md`, writes the ADR files, and leaves exactly one readable published database row for version `N`. An interrupted generation can additionally retain an earlier unpublished row by design; that row is evidence of incomplete publication, not usable spec authority.

## 6. G3 SMART Fork-and-Diff and Agentproof DFA

### 6.1 SMART mutation operations

`specForkDag` applies exactly one mutation op to a caller-supplied parent node list:

| Op | Shipped semantics |
|---|---|
| `split` | Replace one target with at least two replacement nodes. Replacements inherit the target dependencies and, unless overridden, tracer flag/risk tags/required gates. Nodes that depended on the target are rewritten to depend on all replacement ids. |
| `select` | Remove `dropNodeIds`. `keepNodeIds` are a validation constraint, not a filter that deletes all unlisted nodes: at least one requested keep id must survive, and surviving nodes must not depend on dropped nodes. |
| `merge` | Replace at least two source nodes with one merged node at the first source position. Dependencies are the union of external source dependencies; owns paths/risk tags/required gates are unions; tracer is true when any source was tracer. Downstream dependencies on sources are rewritten to the merged id. |
| `add` | Append one new node with explicit dependencies/owns paths and default `tracer: false`, empty risk tags, and empty required gates unless supplied. |

All ops require a non-empty final graph, unique node ids, at least one `ownsPaths` entry per node, known dependencies, acyclicity by Kahn residue, and at least one tracer root node with no dependencies. Parent graphs are validated when non-empty; the public input schema requires at least one parent node.

The resulting contract SHA is canonical-json SHA-256 over the complete mutated node array, including dependencies, owns paths, tracer flags, risk tags, and required gates.

### 6.2 ActiveGraph-style Fork-and-Diff

`computeForkDiff` canonical-hashes each node independently and reports:

- `sharedNodeIds`: same id and identical canonical node hash;
- `modifiedNodeIds`: same id but changed node content;
- `addedNodeIds`: child-only ids;
- `removedNodeIds`: parent-only ids;
- `reusablePrefixRatio`: `sharedNodeIds.length / childNodes.length`, rounded to four decimal places and clamped to `[0, 1]`.

Despite the name, this ratio is whole-node reuse, not token-prefix reuse. The persisted `diffSummary` is broader than the pure diff object: it also contains `compiledContractSha` (the compiled wave contract SHA, or `null` when no wave compilation occurred) and `snapshotNodes` (the complete SMART node snapshot used for later graph-bound DFA re-evaluation).

`spec_forks.forked_at_seq` is assigned in the insert transaction as `MAX(forked_at_seq) + 1` per run. Fork insertion occurs only after the planning-phase DFA passes and, when requested, after wave compilation succeeds. With `compileWave: true`, compilation runs **before** `insertSpecFork`; a compiler failure throws `compile_wave_failed: ...` and no fork row is persisted. Compilation requires the DAG run service and a workspace root, passes the latest spec's validation-promise ids as `specPromises` when a spec exists, and forwards each node's optional `specPromiseIds`. When those promise ids are supplied, `compileWaveDag` rejects any promise that has no owning DAG node (`uncovered_spec_promise`), so the intended G2-first flow cannot turn a fork with inadequate promise ownership into positive G3 evidence.

Parent-chain integrity is enforced before mutation when `parentForkId` is non-null: the parent fork must exist (`parent_fork_not_found`), belong to the same run (`parent_fork_run_mismatch`), and the canonical SHA of the supplied `parentNodes` must equal the parent's persisted `resultingContractSha` (`parent_dag_sha_mismatch`). The same checks are repeated inside the fork insert transaction.

### 6.3 Agentproof static `DAG × policy-DFA`

`verifyDagPolicyDfa` runs structural and policy checks over the mutated nodes. The complete violation code set is:

| Code | Exact trigger |
|---|---|
| `structural_dead_end` | Empty DAG; duplicate node ids; a node owns no paths; a dependency target is unknown; Kahn residue indicates a cycle/cycle-blocked suffix; or a node is unreachable from every root. |
| `unguarded_high_risk_node` | A node has any risk tag in `high_risk`, `auth`, `billing`, or `schema` and lacks a required high-risk gate. Base gates are `G4_critic`, `Stage0_checks`, `Review_gate`, `Merge_judge`; `feature` additionally requires `TDD_fail_first`. |
| `missing_review_gate` | Route is `feature`, `fix`, or `docs` and a node lacks `Review_gate`. `research` is exempt from this specific check. |
| `missing_g4_critic` | Phase is `dispatch`, route is `feature`, and `criticVerdict` is not `approved`. |
| `missing_tdd_lock` | Phase is `dispatch`, route is `feature`, and `tddLockStatus` is not `red_confirmed`. |

The default phase is `planning`. In planning phase, dispatch-only G4/TDD statuses do not block a fork; structural, high-risk, and review-gate violations still block. High-risk gate requirements apply to every route, including `research`, although the extra `TDD_fail_first` high-risk gate is added only for `feature`. The implementation does not invent missing policy gates: for example, an `auth` risk node without `Review_gate` fails DFA both before and after persistence.

When DFA fails, `specForkDag` throws before inserting `spec_forks`. The error includes unique violation codes plus node-targeted detail strings.

A persisted fork is not blanket evidence for every future graph. Graph-bound evaluation reloads the active run contract and searches forks from newest to oldest for one whose `diffSummary.compiledContractSha` exactly equals `dag_runs.contract_sha` and whose non-empty `diffSummary.snapshotNodes` exists. The snapshot node-id set must also exactly equal the active persisted `dag_nodes` id set. If no such snapshot exists or the ids differ, the graph reason is `g3_fork_contract_mismatch`; if the snapshot exists but the planning DFA fails, the reason is `g3_dfa_not_passed`.

The matching snapshot is then re-evaluated server-side in two phases using the persisted route kind and the latest spec's persisted critic/TDD statuses. `hasPassingDfaEvidence(runId)` means the planning-phase bound-graph DFA passed. Feature execution additionally requires the dispatch-phase bound-graph DFA to pass after G4 and TDD evidence is present. This prevents critic or TDD evidence approved for one compiled graph from carrying over to a different compiled graph.

## 7. G4 Model-Inverted Plan Critic

### 7.1 Model-family inversion

`inferModelFamily` uses the model id only, trims and lowercases it, strips a provider-style prefix before the final slash, and applies first-match prefix rules in this exact order:

| Family | Matching model-id prefix |
|---|---|
| `openai` | `gpt-`, `chatgpt-`, `o1`, `o3`, `o4`, or `codex` |
| `anthropic` | `claude` |
| `google` | `gemini` |
| `deepseek` | `deepseek` |
| `qwen` | `qwen` |
| `meta` | `llama` or `meta-llama` |
| `mistral` | `mistral`, `mixtral`, or `codestral` |
| `cognition` | `devin` or `swe-` |
| `xai` | `grok` |
| fallback | leading alphanumeric model-id token, or the normalized id when no such token exists |

Provider-group metadata is still validated and persisted, but it cannot relabel a model family. For example, chairman `gpt-5` with provider group `openai` and critic `gpt-5` with a spoofed provider group `anthropic` are both inferred as OpenAI-family models. `modelFamilyInverted` is true only when the exact model ids differ, the exact provider groups differ, **and** the inferred families differ. Any collision produces finding/blocking reason `model_family_collision` and a rejected verdict.

### 7.2 Server trust anchors before evaluation

`specSubmitCritic` validates evidence against server state before calling the pure evaluator:

- `assertValidationContractMatches` canonicalizes the persisted spec contract and the candidate contract, including legacy `category`/`statement` aliases, exact argv ordering, `mustFailBeforeWork`, risk/category data, and `cwdRelative` (`undefined` canonicalizes to `null`). Changing a promise's `cwdRelative` or any other contract field rejects the verdict with `critic_contract_mismatch: validation_contract_mismatch`.
- If the run has a council session, `chairmanModel` must exactly match the persisted council chairman model; otherwise the RPC throws `critic_chairman_mismatch`.
- If compiled DAG nodes exist in `dag_nodes`, the supplied `dagNodeIds` must be the same set as the persisted node ids (`critic_dag_nodes_mismatch`). The service then discards the caller's `nodePromiseMap` and uses the persisted per-node `specPromiseIds` instead. When no compiled nodes exist, the caller-supplied ids/map are evaluated as provided evidence.

These checks mean a compiled production plan cannot be approved by remapping promises client-side. The critic still does not recompute the SMART fork diff or compare node ids directly with `spec_forks`; its trusted structural anchor is the compiled `dag_nodes` table when compilation has occurred.

Before persistence, the verdict is decorated with graph-binding metadata: `boundContractSha` is the active `dag_runs.contract_sha` (or `null` before compilation); when a contract exists, `boundDagNodeIds` is the sorted persisted compiled-node id set and `boundSpecVersion` is the reviewed spec version. The feature gate accepts an approval only when the persisted verdict is `approved`, `boundContractSha` exactly equals the currently active contract SHA, and `boundSpecVersion` is absent only as a compatibility case or equals the latest spec version. Recompiling a different graph therefore invalidates prior G4 approval.

### 7.3 Anti-Bloat and Karpathy Simplicity rules

Every id in `dagNodeIds` must map through `nodePromiseMap` to at least one promise id present in the validation contract. Missing keys, empty arrays, and arrays containing only unknown promise ids all produce `unmapped_node` with slightly different detail text for no mapped promises versus outside-contract references. The evaluator also rejects `nodePromiseMap` entries for unknown DAG nodes (`unknown_dag_nodes: <ids>`) and validation promises with no DAG owner (`unmapped_spec_promises: <ids>`). An empty `dagNodeIds` list adds `empty_dag`.

Caller-supplied `criticNotes` are copied into findings and blocking reasons. The schema admits finding codes `spec_goldplating`, `unmapped_node`, `excessive_abstraction`, and `model_family_collision`.

Simplicity evaluation computes:

```text
locPerPromise = estimatedLocDelta / validationContract.length
```

rounded to two decimals when at least one promise exists. With zero promises, `locPerPromise` is the raw `estimatedLocDelta`, simplicity fails, and blocking reason `simplicity_missing_validation_contract` is added. The default budget is `DEFAULT_MAX_LOC_PER_PROMISE = 250`; `locPerPromise > maxLocPerPromise` fails simplicity and adds `simplicity_loc_budget_exceeded`. Suggestions are deterministic strings about splitting broad nodes and moving nonessential behavior out of S1.

The verdict is `approved` only when there are no blocking reasons, model inversion is true, and simplicity passes. Otherwise it is `rejected`. The complete verdict is persisted into `spec_documents.critic_verdict` and `critic_report_json` for either the explicit `specId` or the latest spec of the run. A same-family chairman/critic pair is a deterministic rejection (`model_family_collision`), not an approval override.

## 8. Host-Side TDD Fail-First Lock

### 8.1 Server trust anchors, contract-derived checks, and baseline pinning

`specVerifyTddLock` resolves the persisted run and spec before any host execution. Unknown runs throw `run_not_found:<runId>`; a spec id belonging to another run is rejected. Trusted workspace/host resolution is the same as spec generation: mismatches throw `workspace_binding_mismatch` or `host_binding_mismatch`, and an omitted host resolves to the already bound host rather than implicitly becoming `"local"`.

Promise checks are contract-derived authority:

- When `promiseChecks` is omitted, the server derives one check for every persisted validation promise with `mustFailBeforeWork: true`, using exactly `[checkCommand, ...checkArgv]`, label/promise id equal to `promiseId`, the contract-owned optional `cwdRelative`, and a 15-second per-check timeout.
- When `promiseChecks` is supplied, it must cover every required promise exactly once. Unknown, duplicate, or missing promise ids fail with `unknown_tdd_promise_ids:<ids>`, `duplicate_tdd_promise_ids:<ids>`, or `missing_tdd_promise_ids:<ids>`. A command override must byte-match the persisted contract argv; divergence fails with `tdd_command_contract_mismatch:<promiseId>`. A supplied `cwdRelative` must exactly match the contract-owned value; divergence fails with `cwd_relative_mismatch:<promiseId>`. All failures surface as `tdd_contract_mismatch: <reason>`.
- Regression checks are optional but every regression argv is validated server-side before the host call. Rejection uses `invalid_regression_tdd_command:<label>:<reason>`.

The server-pinned spec baseline is authoritative. If publication metadata stored a pin during G2 generation and the caller supplies a different `expectedBaseCommitSha`, verification is rejected before host execution with `baseline_commit_mismatch`. Otherwise the pinned SHA is sent to the host. For a `feature` run a usable pin is mandatory: `null`, empty, or `no-git-head` publication metadata rejects verification with `spec_baseline_commit_missing` before attempt registration or host execution, and the feature gate reports the same reason. The caller's expected SHA is a compatibility input only for non-feature routes without a pin; it can never substitute for a missing feature pin. Even a host `red_confirmed` result is accepted as persistent red evidence only when it has a usable commit SHA matching the pin, `baseCommitVerified === true`, `workingTreeClean === true`, and `postRunClean === true`; otherwise the stored lock status is `error` and execution remains locked.

The schema still carries `routeKind` and `dfaPassed` compatibility fields, but the unlock decision does not trust them. After the receipt is persisted, the service rereads the route from `dag_runs`, derives graph-bound DFA evidence, and uses the fresh persisted critic verdict and TDD status.

### 8.2 Approved command allowlist

Both server-side validation and the host runner enforce `validateApprovedTddCommand`; the host rechecks every argv immediately before launch. Validation normalizes executable basenames and common Windows suffixes (`.exe`, `.cmd`, `.bat`).

Approved executable families are `npm`, `npx`, `pnpm`, `yarn`, `bun`, `vitest`, `jest`, `mocha`, `pytest`, `go`, `cargo`, `ctest`, `dotnet`, `mvn`, `gradle`, and `node`. Shells and unsafe/network/system wrappers are explicitly forbidden, including `sh`, `bash`, `zsh`, `dash`, `fish`, `cmd`, `powershell`, `pwsh`, `env`, `sudo`, `su`, `curl`, `wget`, `rm`, `dd`, `chmod`, `chown`, `python`, `python3`, `perl`, and `ruby`.

Additional argv rules:

- An executable containing a slash or backslash is rejected as `executable_path_not_allowed` unless it exactly matches a trusted executable path. Server-side validation supplies no trust list, so RPC/contract commands must use bare approved executable names; direct host execution trusts only the current `process.execPath`. Consequently `custom/pytest`, `./vitest`, and `/tmp/evil/pytest` are rejected before launch on both server and host paths.
- No argv element may contain a `..` path traversal segment.
- `node` must run either `--test` with workspace-confined paths or a workspace-confined `.js`/`.mjs`/`.cjs`/`.ts`/`.mts`/`.cts` script. Node options are an explicit allowlist rather than a pass-through: approved boolean options are `--test`, `--test-only`, `--test-force-exit`, `--experimental-test-coverage`, `--no-warnings`, `--enable-source-maps`, and `--trace-uncaught`; approved value options are `--test-name-pattern`, `--test-skip-pattern`, `--test-reporter`, `--test-concurrency`, `--test-timeout`, `--test-shard`, and `--test-isolation`. Inline/code-loading flags such as `-e`, `--eval`, `-p`, `--print`, `-r`, `--require`, `--import`, `--loader`, `--experimental-loader`, `-c`, `--check`, `--env-file`, and `--env-file-if-exists` (including `--flag=value` and separate-value forms) are forbidden; any other Node option is rejected as `node_flag_not_allowed`.
- Package managers must use an approved test invocation (`test`, `vitest`, `jest`, or `mocha`), `run` a script whose name contains `test`, `check`, `lint`, or `typecheck`, or use `exec`/`dlx` with `vitest`, `jest`, or `mocha`. Package-manager shell/eval flags `--script-shell`, `--shell`, `--eval`, and `-e` are forbidden in both separate and `--flag=value` forms.
- `npx` must resolve to `vitest`, `jest`, or `mocha` as the first non-flag nested runner. Nested runner escape hatches such as `npx tsx -e ...` are rejected, as are `-c`/`--call`, `--package`, `--node-options`, inline eval, code-loading flags, and unsupported nested-runner options. The exact regression forms `npx vitest --node-options=--version` and `npx jest --package fixture` are rejected before launch.
- `pytest` rejects config/Python-loading flags `-o`, `--override-ini`, `--confcutdir`, `--rootdir`, `-c`, `--import-mode`, `-p`, and `--pyargs`.
- Invoked JavaScript runners (`vitest`, `jest`, and `mocha`, including package-manager/npx indirection) reject `--require`/`-r`; their `--config`, `-c`, and `--setupFiles` path values must be workspace-relative and must not contain traversal.
- `go`, `cargo`, and `dotnet` require `test` as the subcommand. `mvn` is limited to `test`, `verify`, `surefire:test`, or `failsafe:integration-test` and rejects `exec:java`, `-Dexec...`, and build-file/settings overrides; `gradle` is limited to `test`, `check`, `jvmTest`, or `connectedCheck` and rejects `run`, init-script, build-file, settings-file, and project-directory overrides. The exact form `gradle test -p=project` is fail-closed (also conservatively matching the sensitive `-p` argv rule), and `npm run latest` is rejected because `latest` is not a test/check/lint/typecheck script. Arbitrary build-tool execution therefore cannot masquerade as a test command.
- No argv element may contain a NUL byte.

For direct `node` script execution, the host also requires the target script to exist inside the canonical workspace after realpath inspection. For `node --test`, every non-glob target is resolved before launch and must exist inside the workspace. A missing or escaping target is recorded as `test_target_not_found` and does not launch. If a target slips past preflight and the runner prints `Could not find`, `Cannot find file`, `does not exist`, or `No such file or directory`, output classification also marks the check `test_target_not_found`; in both paths the receipt is `runner_error`, never `red_confirmed`.

An unapproved command does not execute. Through `specVerifyTddLock`, invalid persisted/override promise commands and regression commands are rejected before the host call. Direct host invocation is also fail-closed: the check is recorded as runner evidence with `launched: false` and a `rejected_unapproved_command` snippet.

### 8.3 Inline-secret rejection, Zero-Leak child environment, and output scrubbing

G2 validation rejects a validation contract containing inline secrets before rendering Markdown, inserting `spec_documents.validation_contract_json`, or calling the host. Separate sensitive flags and values such as `--token SECRET`, assignments such as `password=DUMMY`, and provider-shaped tokens such as `sk-...` therefore never land in `02-spec.md`, SQLite contract JSON, or `specGetRunArtifacts`. This is deliberate fail-closed validation rather than reliance on later scrubbing.

The host does not inherit `process.env` wholesale. `buildSanitizedChildEnv` copies only this allowlist when present:

```text
PATH HOME TMPDIR TEMP TMP NODE_ENV CI TERM LANG LC_ALL TZ
SYSTEMROOT SystemRoot COMSPEC ComSpec PATHEXT USERPROFILE APPDATA LOCALAPPDATA
NVM_DIR VOLTA_HOME
```

`CI` defaults to `1` when absent and `NO_COLOR` is always set to `1`. API keys, tokens, cloud credentials, and arbitrary parent-process secrets therefore are not visible inside TDD child processes.

Before storage, combined stdout+stderr passes through `scrubSensitiveOutput`; rendered argv command strings pass through `scrubArgvForDisplay`, which redacts both `--token value` and `--token=value` forms before joining argv. Exact log forms such as `log: password=DUMMY` and `Warning: api_key=DUMMY` are persisted as `log: password=[REDACTED]` and `Warning: api_key=[REDACTED]`. The output scrubber first parses complete balanced JSON objects/arrays recursively, so a nested value such as `{"nested":{"password":"..."}}` becomes `{"nested":{"password":"[REDACTED]"}}` without exposing the leaf secret. It then handles these classes before truncation:

- PEM private-key blocks become `[REDACTED_PRIVATE_KEY]`;
- `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`, and `X-Api-Key` header values become `[REDACTED]` while preserving the header prefix;
- Bearer/Basic token values become `<scheme> [REDACTED]`;
- OpenAI-style `sk-...`, GitHub `ghp_...`/`github_pat_...`, AWS `AKIA...`, and URL userinfo credentials become `[REDACTED]`;
- structured key/value forms (JSON-like quoted keys, bare keys, `:` or `=`) for sensitive names such as `password`, `passwd`, `pwd`, `secret`, `token`, `api_key`, `apikey`, `access_key`, `private_key`, `client_secret`, `authorization`, `auth`, `credential`, `cookie`, `session_id`, `jwt`, `bearer`, and `x-api-key` have only the value replaced with `[REDACTED]`, preserving surrounding quotes when present. Legacy uppercase suffixes such as `API_KEY`, `SECRET`, `TOKEN`, `PASSWORD`, `PASSWD`, `PRIVATE_KEY`, `ACCESS_KEY`, and `AUTH_TOKEN` are covered as well. Sensitive CLI flag names cover the same families plus `pwd`, access/private/client keys, session ids, and JWTs.

Only after scrubbing is the evidence snippet truncated to the first 1200 characters. Redaction is a safety net for recognized secret shapes, not proof that every possible secret encoding will be recognized.

### 8.4 Git baseline, cwd confinement, process execution, and aborts

`runTddFailFirst` canonicalizes the workspace with realpath inspection and fails closed outside a valid root. Before running checks it collects two baseline facts:

- `baseCommitSha`: `git rev-parse HEAD` with up to five seconds of the total budget. Failure or empty output becomes `no-git-head`. `baseCommitVerified` is true only when a HEAD exists and either no `expectedBaseCommitSha` was supplied or the HEAD exactly matches it.
- `workingTreeClean`: `git status --porcelain --untracked-files=normal` with up to five seconds of the total budget. Any dirty or untracked path outside `.orchestrator/` makes it false; planning artifacts under `.orchestrator/` are ignored so spec/ADR generation does not invalidate the baseline. Git errors and missing HEAD also make it false.

`requireCleanGit` defaults to true. With the default, commands launch only when the baseline is verified and the tree is clean apart from `.orchestrator/`; a direct host caller that explicitly sets the compatibility flag to false may launch despite bad baseline metadata, but the M4 service never forwards caller control of that flag and always sends `requireCleanGit: true`. False baseline facts still classify as `runner_error`, so the flag is not a security bypass in the composed service.

After the checks, `postRunClean` reruns the HEAD and porcelain checks against the original `baseCommitSha`. It is true only when the commit did not advance and no non-orchestrator working-tree dirt appeared during execution. A test command that edits a source file outside `.orchestrator/` therefore invalidates red evidence even if every process exit code otherwise matched the fail-first shape.

`cwdRelative` is optional and must remain inside the canonical workspace after lexical normalization and realpath inspection. Absolute paths, drive-letter paths, root escapes, and symlink escapes produce `launched: false` rather than executing. Commands run sequentially through `execFile` with `shell: false`, a 256 KiB max buffer, and no shell interpolation. The whole receipt has a default 120-second total budget (`totalTimeoutMs` can be 1–600 seconds); each check's configured timeout is clamped to the remaining budget.

An already-aborted `AbortSignal` is handled without launching child processes: checks are represented as non-launched timed-out runner evidence and the result classifies as `runner_error` rather than throwing an uncontrolled abort exception.

### 8.5 Receipt classification

The host receipt status is one of `red_confirmed`, `green_violation`, or `runner_error`:

| Receipt status | Exact classification rule |
|---|---|
| `runner_error` | Baseline verification/pre-run cleanliness/post-run cleanliness failed, no promise checks were provided, any promise check did not launch/timed out/has no exit code, any regression check did not launch/timed out/has non-zero/null exit code, or any check carries an explicit `runnerFailureReason`. |
| `green_violation` | Runner infrastructure succeeded, but at least one promise check exited `0` on pre-change code. |
| `red_confirmed` | Every promise check launched and exited non-zero, while every configured regression check launched and exited `0`. |

Any non-zero promise exit code counts as red only when it is a real test failure without runner-error evidence. The output classifier checks structural runner failures before generic test-failure/no-test fallback: `MODULE_NOT_FOUND`/`Cannot find module` or package shapes win as `module_not_found`; a `SyntaxError:` wins as `syntax_error` even when TAP output also contains `not ok`; configuration-loader shapes such as a Vitest `failed to load config` win as `runner_configuration_error`; and uncaught bootstrap/runtime shapes such as a top-level `TypeError: Cannot read properties of undefined` before tests execute win as `runner_runtime_error`. It also recognizes `runner_no_tests_executed` for `node --test` bootstrap output without test-execution evidence, `test_target_not_found`, `no_tests_found`, `invalid_runner_invocation`, and `io_error`. A missing module, syntax error, configuration failure, or invalid runtime argument can still exit with code `1`; because it carries an explicit runner failure reason, the receipt is `runner_error`, never `red_confirmed`, and feature authorization remains denied.

Environmental failures are machine-readable in `failureReasons`. `base_commit_unverified` is refined to `missing_git_head` when no HEAD exists or `base_commit_mismatch` when an expected SHA was supplied and differs; `working_tree_dirty` is reported for pre-run non-orchestrator dirt and `post_run_working_tree_dirty` for dirt or commit drift detected after execution. The receipt also exposes `baseCommitVerified`, `workingTreeClean`, and `postRunClean`.

The service maps receipt status to persistent/RPC lock status as:

| Host receipt | Stored/RPC `tddLockStatus` |
|---|---|
| `red_confirmed` with valid pinned pre/post-run git evidence | `red_confirmed` |
| `green_violation` | `green_violation` |
| `runner_error`, or `red_confirmed` with invalid/mismatched git evidence | `error` |

The full original receipt, including `runner_error` or the host's rejected red claim, is preserved in `tdd_receipt_json`.

### 8.6 Race-safe persistence, unlock, and `authorizeNode`

Every TDD verification registers an attempt before host execution. `registerTddAttempt` stores a monotonically increasing `attemptSeq` per spec id in a dedicated metadata row and immediately resets the visible lock to `pending`, so starting a new attempt revokes reliance on an older `red_confirmed` result while the new attempt is in flight. Registration publishes `spec.tdd.started` with `status: "pending"` and the attempt sequence. If the host call then fails at transport level, the service persists a compare-and-set `runner_error` receipt with `failureReasons: ["host_transport_error"]`, publishes `spec.tdd.verified` with `status: "error"` for that same attempt, and leaves `tdd_lock_status = 'error'` rather than resurrecting the earlier red evidence. Receipt persistence uses compare-and-set validation: the target spec row must still belong to the run, still be the latest version, still have the expected version, and still have the expected canonical spec SHA. A concurrent newer spec or changed row rejects the write with `stale_spec_version`; a disappeared row throws the service-level missing-spec error.

Attempt ordering is also monotonic. An incoming attempt is rejected with `stale_tdd_attempt` when its sequence is behind the latest registered sequence, when it is not newer than the already persisted attempt, or when its `startedAt` is older than the persisted attempt. Therefore a slower newer attempt can complete first, and an older attempt finishing later cannot overwrite its `green_violation` or other fresher state.

Persisted receipts are decorated with `attemptSeq`, `startedAt`, `boundContractSha`, `boundSpecSha256`, `boundWorkspaceRoot`, and, when present, `pinnedBaselineCommitSha`. These fields make the evidence auditable, while the feature gate independently re-evaluates current graph/spec state rather than trusting the receipt as a standalone unlock token.

The composed feature gate evaluates these fresh conditions:

1. G2: a latest spec exists and its publication metadata is `published: true`;
2. G3: the bound compiled-graph planning DFA passes;
3. G4: the latest spec verdict is `approved` and bound to the active compiled contract/spec version;
4. TDD: the latest spec lock is `red_confirmed`, its receipt is bound to the current canonical spec SHA, and baseline/pre-run/post-run cleanliness facts are valid;
5. dispatch: the same graph snapshot passes dispatch-phase DFA with current critic/TDD statuses.

Feature blocking reasons are emitted in this order when applicable: `spec_publication_incomplete`; `spec_baseline_commit_missing`; `g2_spec_missing`; one graph reason among `dag_not_compiled`, `g3_fork_contract_mismatch`, or `g3_dfa_not_passed`; `g4_critic_not_approved`; the current TDD status reason (`host_transport_error`, `test_target_not_found`, `runner_runtime_error`, another first `failureReasons` entry, `tdd_green_violation`, or `tdd_lock_not_confirmed`); `tdd_contract_mismatch`; `tdd_baseline_commit_mismatch` for a red receipt whose commit differs from the pin; and finally `agentproof_dfa_failed` for dispatch-only failure. All applicable reasons are available through `gateStatus.blockingReasons`, while `authorizeNode.reasonCode` returns the first blocker. In particular, a host transport failure reports `host_transport_error`, not the misleading `tdd_baseline_commit_mismatch`.

In the full `server.ts` composition the same SQLite feature gate is wired into `authorizeNode` and into implicit authorization during receipt submission. Receipt commit additionally performs a post-await transactional re-check: after the host verification promise resolves, `recordReceiptAndTransition` rereads the live route and node inside the immediate SQLite transaction. If a reroute to `feature` reset the node while host verification was in flight, the receipt is stored as `rejected` with `m4_gate_locked` and/or `node_not_authorized`, and it cannot close the node or complete the run. The gate allows non-feature routes as `non_feature_route`; for feature routes there is no legacy bypass. A dag-engine-only embedding that does not supply the optional `featureExecutionGate` callback does not perform this M4 check; production plugin composition does. The `canUnlockFeatureExecution` value returned by `specVerifyTddLock` is derived from the same fresh gate for feature runs, with detailed graph reasons mapped to the legacy `agentproof_dfa_failed` category for compatibility.

## 9. RPC, Host, Tool, UI, and Realtime Inventory

### 9.1 Server RPC methods (30)

- DAG engine (8): `status`, `createRun`, `listRuns`, `getRun`, `rerouteRun`, `compileWaveDag`, `authorizeNode`, `submitArtifactReceipt`.
- Memory hub (6): `memorySyncWiki`, `memoryListWiki`, `memoryRecordEpisode`, `memorySearch`, `memoryCompileContextPack`, `memoryListDeadEnds`.
- PM room/settings (10): `pmGetWorldModel`, `pmGroundProject`, `pmSaveDiscoveryDraft`, `pmRequestAbcChoice`, `pmApproveDiscoveryBrief`, `pmListDiscoveryBriefs`, `pmGetComposerPrefs`, `pmSetComposerPrefs`, `settingsGet`, `settingsUpdate`.
- Spec planner (6): `specRunCouncil`, `specGenerateDoc`, `specForkDag`, `specSubmitCritic`, `specVerifyTddLock`, `specGetRunArtifacts`.

### 9.2 Host methods (10)

`probe`, `canonicalizePaths`, `verifyArtifactReceipt`, `readWikiDirectory`, `computeGitBlobShas`, `writeWikiPage`, `inspectRepoGrounding`, `writePmPlanningArtifacts`, `writeSpecArtifacts`, `runTddFailFirst`.

`host.ts` composes exactly four pure host-safe barrels: `dag-engine`, `memory-hub`, `pm-room`, and `spec-planner`. These barrels must not export SQLite repositories or `better-sqlite3` transitively.

### 9.3 Agent tools (8)

| Tool | Operations / purpose |
|---|---|
| `graph_orchestrator_dag_status` | Inspect one DAG run, or list runs with the active run count. |
| `graph_orchestrator_submit_receipt` | Submit an artifact receipt for server-side authority stripping and host/disk verification. |
| `graph_orchestrator_memory_context` | Compile a bounded, injection-fenced memory context pack. |
| `graph_orchestrator_memory_search` | Search memory episodes, wiki pages, and canonical entities. |
| `graph_orchestrator_pm_ground` | Ground a project repository through the M3 waterfall. |
| `graph_orchestrator_pm_propose_brief` | Create/update a discovery brief draft; never self-approves G1. |
| `graph_orchestrator_spec_council` | `operation: "council"` runs/persists a council; `operation: "generate_doc"` generates G2 spec/ADR artifacts. |
| `graph_orchestrator_spec_verify` | `operation: "fork_dag"`, `"critic"`, `"tdd_lock"`, or `"get_artifacts"` for G3/G4/TDD/artifact evidence. |

Both spec tools return JSON strings. They use the same strict Zod schemas as the corresponding RPC methods.

The spec mutation boundary uses the unified `ROLE_POLICY_PROFILES` matrix plus project-scope checks at both agent tools and non-operator RPC callers. Recognized orchestrator roles are `pm-readonly`, `research-readonly`, `docs-writer`, `code-worker`, and `critic`, resolved either from explicit caller metadata or from the calling thread registration in the core bridge. A caller whose metadata resolves to no recognized role—including a stock-BB context with no explicit orchestrator role or registered writer thread—is denied with `authorization_denied: caller thread lacks an authorized writer role`. `pm-readonly` and `research-readonly` are denied for every mutating evidence operation (`council`, `generate_doc`, `fork_dag`, `critic`, and `tdd_lock`); `docs-writer` is additionally denied for `tdd_lock`. The `critic` profile is read-only for spec/code mutations: it is rejected on `council`, `generate_doc`, `fork_dag`, and `tdd_lock`, but it is the only agent role authorized for `operation: "critic"`; conversely `code-worker` cannot submit the critic verdict. The read-only `get_artifacts` operation is not writer-role-gated, but it still enforces project scope. When the caller context carries `projectId`, it must match the target run project or the operation fails with `authorization_denied: project_scope_mismatch`. A stock operator RPC client with no agent identity remains the trusted operator path; agent-identified RPC callers receive the same role checks as tool callers.

### 9.4 BB UI surfaces and internal tabs

There are still five registered BB surfaces:

| Surface | Id / component | M4 notes |
|---|---|---|
| `navPanel` | `graph-orchestrator` / `OrchestratorPage` | Four internal tabs: `runs` (Runs & Routes), `pm-room` (PM Room & Inbox), `spec-planner` (Spec & Council), `memory` (Wiki-Graph & Memory). |
| `composer.customize` | `graph-orchestrator-composer`, action `pm-controls` / `PmComposerControls` | Unchanged composer controls. |
| `messageDirective` | `graph-orch` / `GraphOrchDirectiveCard` | Six-stage live pipeline whose badges prefer server `gateStatus`; for feature runs, missing/unavailable verification is fail-closed and never falls back to compiled-DAG execution evidence. |
| `pendingInteraction` | `pm-discovery-choice` / `PmAbcInteractionForm` | Owner A/B/C interaction before G1. |
| `settingsSection` | `graph-orchestrator-settings` / `OrchestratorSettingsSection` | Settings editor; no separate M4 surface count was added. |

`SpecPlannerTab` renders these evidence sections for the selected run: Stratified Product Council, Scope Maturity Ladder, Executable Spec (G2) & ADRs, SMART Fork-and-Diff & Agentproof DFA (G3), and Plan Critic (G4) & TDD Fail-First Lock. It uses `specGetRunArtifacts` and refreshes on matching realtime events. When `gateStatus` is present, the tab labels it as the server-authoritative gate row and derives section badges from the same object, including execution lock state and blocking reasons. Older responses without `gateStatus` use locally inferred artifact evidence only as degraded compatibility display, never as proof that server authorization passed.

`GraphOrchDirectiveCard` is stricter for feature execution. If loading `specGetRunArtifacts` fails, or if a feature response lacks server `gateStatus`, the Execution stage renders `Verification unavailable` and remains blocked/pending instead of inferring executability from a compiled DAG. Compatibility fallback based on local run compilation evidence is limited to non-feature routes; it cannot unlock a feature run.

### 9.5 Realtime event kinds on channel `graph-orchestrator`

M4 publishes:

| Event kind | Trigger |
|---|---|
| `spec.council.completed` | Council session/entries persisted. |
| `spec.doc.generated` | G2 publication metadata reaches `published: true` after artifact write, hash verification, binding, and baseline persistence. |
| `spec.dag.forked` | SMART fork persisted after DFA pass. |
| `spec.critic.submitted` | G4 verdict persisted. |
| `spec.doc.failed` | A new spec generation failed after its database row was inserted. Confirmed pre-write rejections remove the row; ambiguous post-write/transport failures keep it unpublished and fail closed. |
| `spec.tdd.started` | TDD attempt registered; `status` is `pending` and carries the attempt sequence. |
| `spec.tdd.verified` | TDD lock receipt persisted, including a transport-error receipt with `status: "error"`. |

Existing memory/PM events such as `memory-episode-recorded`, `brief-updated`, and `g1-approved` remain on the same channel.

## 10. Environment, Secrets, and Logging

M4 adds no new environment variable or secret name. Existing behavior still applies:

| Variable | Exact behavior |
|---|---|
| `GRAPH_ORCHESTRATOR_LOG_LEVEL` | Highest-precedence log level override: `debug`, `info`, `warn`, `error`. |
| `LOG_LEVEL` | Fallback log-level override. |
| `GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST` | `1`/`true` allows in-process `hostId: "local"`; `0`/`false` forbids it. If unset or unrecognized, local fallback is enabled only under `NODE_ENV=test` or a non-empty `VITEST`. This applies to spec artifact writes and TDD execution too. |
| `NODE_ENV` | `production` makes default logging `info`; `test` enables test fallback behavior. |
| `VITEST` | A non-empty value enables local host fallback in tests. |

Default env-catalog binding names remain `MCP_MESH_TOKEN`, `NVIDIA_NIM_API_KEY`, and `OPENROUTER_API_KEY`. They are names only; no secret values belong in docs, logs, settings, plugin state, or artifacts.

The structured logger recursively redacts keys matching `/token|key|secret|password|authorization/i`, except the documented non-sensitive key allowlist (`threadKey`, `collisionKey`, `primaryKey`, `cacheKey`, `sortKey`, `groupKey`, `idempotencyKey`, `entityKey`, `projectKey`, `pageKey`, `aliasKey`, `settingKey`, `composerKey`). TDD receipt command/output snippets are additionally scrubbed by the host secret redactor before storage as described in Section 8.3. Neither control is a license to print secrets intentionally: redaction is a safety net for known token shapes, not proof that every possible secret format will be recognized.

## 11. Operational Invariants and Edge Notes

### 11.1 Round-2 hardening invariants

| Regression | Operational invariant |
|---|---|
| R01 | Mutating spec operations require a recognized writer-capable caller role and matching project scope at agent tools and agent-identified RPC callers. Unknown/unregistered callers are denied; `pm-readonly` and `research-readonly` cannot run `council`, `generate_doc`, `fork_dag`, `critic`, or `tdd_lock`; `critic` can submit critic verdicts but not spec/code mutations; cross-project calls fail `project_scope_mismatch`. |
| R02 | TDD executables are bare approved test-runner names on the server path. Slash/backslash executable paths are rejected except for the host's own trusted `process.execPath`; forbidden shells, network tools, system wrappers, inline code flags, NUL bytes, path traversal, nested-runner escapes, and non-test Maven/Gradle executions never launch. |
| R03 | TDD command/output evidence is scrubbed before persistence, including recursively nested JSON password/api-key values, sensitive argv flag values, secret headers, Bearer/Basic tokens, PEM private keys, common cloud/provider token shapes, and URL credentials. |
| R04 | Once a run is bound to a canonical workspace/host, later compile/spec/fork/TDD operations must use the same binding (`workspace_binding_mismatch` / `host_binding_mismatch`). Remote paths are canonicalized in remote-host syntax rather than server-local syntax; omitting the host on a bound run reuses the bound host rather than silently resetting to local execution. |
| R05 | Promise-check working directories are contract-owned. Caller divergence fails `cwd_relative_mismatch`; host cwd resolution is confined by lexical normalization and realpath checks. `node --test` targets must exist inside the workspace; missing modules/targets, syntax errors, no-test discovery, invalid invocations, and process I/O failures classify as `runner_error`, never as red test evidence. |
| R06 | G2 generation pins the host-observed `baseCommitSha` for the spec. TDD uses that server pin over caller input, requires a clean pre-run tree outside `.orchestrator/`, and rechecks the same commit/tree after execution; commit drift or test-created source dirt invalidates red evidence and keeps execution locked. For `feature` runs a missing/unusable pin is itself a hard blocker (`spec_baseline_commit_missing`). |
| R07 | TDD attempts have monotonic per-spec sequence numbers. Compare-and-set persistence rejects stale attempts (`stale_tdd_attempt`) and stale spec versions (`stale_spec_version`), so an older finishing attempt cannot overwrite a newer result. |
| R08 | Rerouting a run to `feature` resets previously `authorized` nodes to `prepared`. Feature execution remains locked and `authorizeNode` is denied until the complete graph-bound M4 gate chain passes. |
| R09 | G3 evidence is bound to the active compiled contract through `diffSummary.compiledContractSha`, `diffSummary.snapshotNodes`, and exact active node-id equality. G4 approval is persisted with `boundContractSha`/node/spec-version metadata, and TDD receipts carry contract/spec/workspace/baseline binding metadata. Recompiling an unreviewed graph invalidates the chain instead of inheriting prior approvals. |
| R10 | `compileWave: true` compiles before fork insertion and forwards spec-promise ownership. Compilation failure throws before `insertSpecFork`, so no positive G3 fork is persisted for an uncoverable or uncompilable graph. |
| R11 | Wiki page updates archive the prior row as `<canonicalId>\u001fhist:<validAt>:<syncedAt>:<newSyncedAt>` before updating the active row, and a retracted row is likewise archived before an admitted revival clears its tombstone. Bitemporal history is preserved instead of overwriting the only copy. |
| R12 | Wiki mass tombstoning is scan-complete-gated. Skipped/unreadable entries or parse errors make the scan incomplete and prevent absence-in-scan from becoming deletion/tombstone evidence. |
| R13 | Spec publication is database-before-host with fail-closed recovery: SQLite insert failure prevents host writes; confirmed pre-write validation/scope rejection deletes the new row; ambiguous transport/hash/post-write failure retains it unpublished; artifact bundles use staged files plus backup/rollback publication, and immutable `v<N>` snapshots reject differing-byte overwrites. |

Supporting fixture-hardening details: council prompt hashes include the positional `comp` index so identical components in different positions remain distinct cache entries (S01); an already-aborted TDD signal cannot launch checks (S02); and `specGetRunArtifacts` supports deterministic `limit`/`offset` pagination for `sessions`, `specs`, and `forks` while `latestSpec`, `latestCouncilSessions`, `latestFork`, exact `totals`, and global prefix-cache statistics remain unpaginated (S05).

### 11.2 Wave-B exact blocker invariants

| Blocker | Hardened behavior |
|---|---|
| B01 | The unified `ROLE_POLICY_PROFILES` policy makes `critic` read-only for spec/code writes: it is denied on `council`, `generate_doc`, `fork_dag`, and `tdd_lock`, while it remains authorized for `operation: "critic"` and for read-only `get_artifacts`. `code-worker` cannot submit critic verdicts. Agent-identified RPC callers receive the same decision as agent-tool callers; only the stock operator client remains trusted. |
| B02 | Node argv is parsed in order: `--test` selects Node test-runner mode only when it appears before the first positional script. `node src/app.js --test` is therefore an application-script invocation, not Node test mode, and is rejected even when `src/app.js` exists. Nested runner and build-tool escape hatches are also rejected before launch: `npx tsx -e "process.exit(1)"`, `mvn exec:java`, and `gradle run` never count as test evidence. The exact round-4 forms `gradle test -p=project`, `npx vitest --node-options=--version`, `npx jest --package fixture`, and `npm run latest` remain rejected; dangerous wrapper flags, nested-runner escapes, non-test scripts, and build-tool project/config overrides are fail-closed. |
| B03 | Council inputs are recursively scanned before validation or persistence: `runProductCouncil` rejects secrets in `config`, prompt context, proposals, critiques, or chairman synthesis before any `council_sessions`, `council_entries`, or `llm_prefix_cache` row is written. The scanner recognizes quoted JSON keys such as `{"password":"DUMMY"}` as well as scalar key/value forms. G2 validation scans the spec title and synthesis and likewise rejects inline secrets such as `--token SECRET`, `--api_key SECRET`, `--access-token SECRET`, `--auth-token SECRET`, `password=DUMMY`, and `sk-...` before spec rendering, SQLite persistence, or host artifact writes. TDD evidence scrubbing remains recursive and argv-aware: nested JSON secrets are redacted, and exact output lines `log: password=DUMMY` / `Warning: api_key=DUMMY` persist only as `log: password=[REDACTED]` / `Warning: api_key=[REDACTED]`. |
| B04 | Remote workspace paths are canonicalized in the remote host's syntax rather than through the server's local filesystem rules, so `C:\repo\project` is not prefixed with a POSIX `process.cwd()`. Binding comparison normalizes slashes, duplicate separators, trailing separators, and Windows drive-letter case lexically; this normalization does not depend on the in-memory host canonicalization cache. After both `DagRunService` and `SpecPlannerService` are recreated against the same SQLite database, `C:/repo/project`, `C:\repo\project`, and `c:/repo/project` all pass `compileWaveDag` and `verifyTddFailFirst` with zero `workspace_binding_mismatch`. Failed first generation does not pin a host binding; a retry on the enrolled host can bind it. Once bound, omitted-host compile/spec operations inherit the persisted non-local host instead of defaulting to local execution. |
| B05 | Structured runner classification distinguishes test failures from runner and configuration failures. A Cargo invocation that exits `101` with `error: failed to parse manifest ...` and no executed tests is `runner_error` with `runner_configuration_error`, never `red_confirmed`. Equivalent no-test, module-resolution, build/configuration, bootstrap, and invalid-invocation evidence across Node, Vitest/Jest/Mocha, package-manager wrappers, Go, pytest, .NET/Maven/Gradle/CTest, and nested approved runners is also classified as runner failure rather than red test evidence. `node --test` targets are preflighted inside the workspace; a missing file produces `runner_error`/`test_target_not_found`, and `authorizeNode` stays denied. |
| B06 | Baseline authority is strict and server-side. A usable Git baseline must be a 40- or 64-character hexadecimal commit SHA; malformed observations such as `not-a-commit` are rejected during publication and fail closed during TDD receipt validation/persistence. The server recomputes TDD status from promise/regression evidence instead of trusting a host-declared status: a spoofed `red_confirmed` receipt with empty `promiseChecks` becomes `runner_error`/stored `error`, all-passing promise evidence becomes `green_violation`, and neither can authorize execution. `evaluateFeatureGateFromSqlite` repeats the same evidence verification for persisted rows, so direct database tampering cannot make an empty or inconsistent receipt authoritative. G2 rows remain invisible until publication metadata reaches `published: true`; `compileWave` and dispatch-phase forks reject an unpublished latest spec with `spec_publication_incomplete` before compilation, and explicit verification of an older spec version rejects with `stale_spec_version` before registering an attempt or calling the host. After publication, baseline mismatch, missing pins, dirty trees, and unverified commits remain hard blockers. |
| B07 | Starting a newer TDD attempt revokes reliance on older red evidence by resetting the visible lock and publishing `spec.tdd.started` (`status: "pending"`). If that attempt then fails at host transport level, a persisted `host_transport_error` receipt and `spec.tdd.verified` (`status: "error"`) leave `tdd_lock_status = 'error'`; `authorizeNode` remains denied rather than resurrecting the earlier `red_confirmed` state. |
| B08 | `submitArtifactReceipt` revalidates live state after host verification completes. If `rerouteRun` moves the run to `feature` and resets the node while verification is in flight, commit-time validation rejects the receipt as `m4_gate_locked`/`node_not_authorized`; the node cannot close and the run cannot complete from stale authorization. |
| B09 | TDD receipts carry `boundContractSha` in addition to spec/workspace/baseline binding. Forking and compiling a different graph invalidates earlier TDD evidence for feature authorization with `tdd_contract_mismatch` until TDD is verified again for the new graph contract. |
| B10 | Wiki revival is append-only. Before a retracted row can be revived, the retracted version is archived as a control-separator `\u001fhist:` sibling with its original content and tombstone timestamps; only then is the active row revived and cleared. |
| B11 | Spec bundles are staged before publication and rolled back in reverse order on host failure. If output-schema validation or transport fails after the host already wrote v2, SQLite retains v2 as `published: false`; stale v1 cannot authorize because the latest row blocks gates with `spec_publication_incomplete`. A retry allocates v3, writes `v3/02-spec.md` plus the current `02-spec.md` without immutable-file collision, and recovers cleanly. |
| B12 | G4 model-family inference is model-id-based, so spoofing the critic provider group cannot invert two same-family models; `gpt-5`/`openai` versus `gpt-5`/`anthropic` is rejected with `model_family_collision`. Validation-contract equality includes `cwdRelative`, so changing a promise working directory is rejected with `critic_contract_mismatch`. |
| Rec 1 | `specGetRunArtifacts` applies SQL-level `LIMIT`/`OFFSET` independently to `sessions`, `specs`, and `forks` while also returning unpaginated `latestCouncilSessions` (latest per gate stage), `latestFork`, `latestSpec`, exact `totals`, `gateStatus`, and global prefix-cache statistics. With 51 sessions/forks, page one can omit `s51` and fork sequence 51 from the paginated arrays while the UI still renders both from the latest summaries; page two (`offset: 50, limit: 50`) returns them in the paginated arrays. |
| Rec 2 | A TDD host transport error is surfaced as `host_transport_error` in `gateStatus.blockingReasons` and `authorizeNode.reasonCode` when it is the first blocker; it is never misreported as `tdd_baseline_commit_mismatch`. |
| Rec 3 | Controlled host fixtures that model a successful feature-unlocking publication must return a realistic 40- or 64-character hexadecimal `baseCommitSha` and complete promise-check evidence. Fixtures that intentionally omit those fields exercise fail-closed paths rather than accidentally modeling an unpinned or unverified unlock. |

The final Round-5 invariant is fail-closed server authority: caller-supplied versions, host-declared statuses, persisted receipt rows, and in-memory path canonicalization caches are inputs to verification, not proof. SQLite publication metadata, exact baseline SHA validation, ordered command parsing, structured runner classification, recursive secret rejection, fresh service restart behavior, publication/stale-version preflights, and unpaginated latest-history summaries must agree before feature execution can unlock.

### 11.3 Round-6 hardening guarantees

| Finding | Final guarantee |
|---|---|
| R6-01 | Persisted TDD receipt evidence is matched exactly against the approved validation contract. There must be one check for every required must-fail promise, no missing/duplicate/unknown promise ids, no extra check rows, and every promise-check `command` must exactly equal the contract command formed from `[checkCommand, ...checkArgv]`. A host-declared `red_confirmed` with a substituted command such as `node tests/other.js` or an injected extra promise is recomputed as invalid evidence, stored as `error`, and cannot authorize execution. Expected regression evidence is likewise matched exactly when regression expectations are part of the verification input. |
| R6-02 | Structural runner failures have priority over ordinary red-test evidence. A real top-level `TypeError: Cannot read properties of undefined` before tests execute is `runner_runtime_error`; `node --test` TAP output containing both `SyntaxError:` and `not ok` is `syntax_error`; a Vitest configuration-load failure is `runner_configuration_error`. In all three cases the receipt is `runner_error`, never `red_confirmed`, and `authorizeNode` remains denied. |
| R6-03 | Publication state is fail-closed and type-strict. Only the boolean JSON value `published: true` publishes a spec; a corrupted payload such as `{"published":"false"}` or a missing `__spec_baseline__` row both yield `published: false` with no baseline authority. Verification and feature authorization then reject with `spec_publication_incomplete`. |
| R6-04 | Council secret scanning covers the complete council input, including `config`, prompt context, proposals, critiques, and chairman synthesis. Quoted JSON key/value forms such as `{"password":"DUMMY"}` are scanned as strictly as plain `password=DUMMY`. Rejection happens before validation or persistence, so a rejected council writes zero rows to `council_sessions`, `council_entries`, and `llm_prefix_cache`. |
| R6-05 | G2 secret scanning includes the spec `title` in addition to the synthesis. A title such as `password=DUMMY` rejects generation before a spec row is inserted and before any current or versioned spec artifact is written on the host. |
| R6-06 | Node arguments use an explicit safe-option allowlist. `--env-file=.env`, `--env-file .env`, `--env-file-if-exists=.env`, and `--env-file-if-exists .env` are forbidden as environment-loading flags at G2 generation, `specVerifyTddLock` contract validation, and the host's immediate pre-launch validation. Unknown Node options outside the documented allowlist fail closed as `node_flag_not_allowed`; no such command is executed as test evidence. |
| R6-07 | Supersede handling is bitemporal even during partial wiki syncs. Before an active target is marked `superseded`, its pre-supersede row is archived with valid/invalidated and transaction/expiry timestamps. Supersedes links already present on active rows are honored when `removeMissingPaths` is false, so a partial resync of the target cannot silently erase the superseded state; the active target remains `superseded`/`needs_reverification`, while an as-of read before the supersede time still returns the pre-supersede fresh version. |
| R6-08 | Repository-owned wiki history rows use the ASCII Unit Separator marker `\u001fhist:` rather than ordinary visible text. User canonical ids and `supersedes` values may contain `#hist:` without being truncated or hidden, while ASCII control characters are rejected in user-supplied identifiers. Legacy numeric `#hist:` archive rows remain readable as historical rows, but new archives use the internal control-separator form with numeric collision suffixes. |
| R6-09 | `specGetRunArtifacts.gateStatus` recomputes persisted TDD evidence instead of copying a stale status flag. For non-feature routes it does not invent the feature-only missing-baseline blocker: a valid red receipt remains `tddRedConfirmed: true` whether publication metadata carries a matching baseline pin or legitimately has no saved pin. If a pin exists, exact baseline/evidence validation still applies. The UI consumes this server gate state, so a valid non-feature red lock is not falsely displayed as reset to `false`. |
| Rec 1 | Artifact history pagination is complete across all three collections. `sessions`, `specs`, and `forks` each receive SQL-level `LIMIT`/`OFFSET`; exact `totals`, `latestCouncilSessions`, `latestSpec`, `latestFork`, gate status, and global prefix-cache statistics remain available on every page. `SpecPlannerTab` shows pagination whenever any collection total exceeds the page size, including `totals.specs === 51` with only one session and one fork, and renders the paginated council/spec/fork history sections without dropping the pinned latest summaries. |

The Round-6 invariant is exact evidence rather than nominal success: host labels, visible status strings, user-looking identifiers, partial snapshots, and single-collection totals are never sufficient on their own. Server-side validation must reproduce the command contract, runner classification, publication type, secret scan, Node option policy, bitemporal history, route-aware TDD gate, and three-collection pagination before accepting the result.

### 11.4 Round-7 hardening guarantees

| Finding | Final guarantee |
|---|---|
| B01 | Persisted TDD receipt evidence is `argv`-exact. Host execution stores the original argument vector beside the display command, and the server compares both promise and regression evidence with the approved contract rather than relying on whitespace-joined command text. Regression expectations are registered with each TDD attempt; dropping a required regression row, duplicating it, or rewriting one argument containing a space such as `tests/a b.mjs` into split arguments such as `tests/a` plus `b.mjs` makes the persisted receipt invalid and keeps `authorizeNode` denied. |
| B02 | Node failure classification distinguishes runner bootstrap failures from real test failures. A plain script that throws a bare `Error` before any test executes is `runner_runtime_error`, never `red_confirmed`. In contrast, a real `node --test --test-reporter=tap` assertion failure may contain both `ERR_ASSERTION` and the suite-level `ERR_TEST_FAILURE`; those two codes are treated as test-failure evidence rather than runner runtime corruption, so otherwise valid fail-first evidence can be `red_confirmed`. |
| B03 | Council and G2 secret scanning covers structured sensitive keys and URL query assignments. Values keyed as `jwt`, `db_password`, `x-api-key`, or `session_id`, and URLs such as `https://example.invalid/path?token=DUMMY`, reject `runProductCouncil` and `generateSpecAndAdr` before council rows, spec rows, cache rows, or host artifact writes are persisted. |
| B04 | Node `--test-reporter` is built-in-only. The allowlist is `spec`, `tap`, `dot`, `junit`, and `lcov` in either `--test-reporter=tap` or `--test-reporter tap` form. Absolute reporter paths, workspace-relative custom reporters, package-specifier reporters, and empty reporter values are rejected at G2 generation, TDD contract verification, and the host's final pre-launch validation; the built-in `tap` reporter remains valid test evidence. |
| B05 | HTTP Basic secret detection is credential-specific. `Authorization: Basic <token>` is rejected. Without an `Authorization:` prefix, `Basic <base64>` is rejected only when `<base64>` decodes to `user:password`; arbitrary unprefixed Base64-looking strings are not rejected merely because they are Base64. Ordinary English phrases such as `Basic setup`, `Basic architecture`, and `Basic auth design` remain valid proposal and spec-title text. |
| B06 | Wiki history isolation uses only the ASCII Unit Separator marker `\u001fhist:`. User canonical ids containing visible `#hist:` text, including legacy-looking numeric suffixes, are not truncated, hidden, or confused with repository-owned history rows. Internal archives use the control-marker form, user-supplied ASCII control characters remain forbidden, and retraction/non-revival behavior applies equally to those user-visible ids. |
| B07 | Non-feature TDD verification uses the same public service path and route-aware baseline rules as the gate. A `fix` route spec whose publication metadata legitimately has `baselineCommitSha: null` can complete `specPlannerService.verifyTddFailFirst` as `red_confirmed`; `specGetRunArtifacts.gateStatus.tddRedConfirmed` then remains `true` without inventing `spec_baseline_commit_missing`. Feature routes still require a valid pinned Git baseline. |
| B08 | `getRunSpecArtifacts` uses CTE-scoped page and latest-session subqueries instead of dynamically expanding session ids into `IN (?, ...)`. An unpaginated read over more than 1,000 council sessions therefore succeeds without depending on SQLite's variable-count budget, while exact totals and latest summaries remain available. |
| Rec 1 / W1 | `SpecPlannerTab` keeps the pinned latest-fork summary separate from history and renders the paginated SMART fork history in exactly one list, with no duplicate fork rows. The composed server/host/RPC path also preserves a real `green_violation`: a promise passing on pre-change code stores and returns `green_violation`, keeps the gate closed, and denies feature authorization with `tdd_green_violation`. |

The Round-7 invariant is reproduction fidelity: exact argument boundaries, real Node runner output, structured secret shapes, reporter invocation forms, wiki identifier boundaries, route-specific baseline rules, large artifact reads, UI history structure, and composed RPC outcomes must all match the production behavior they protect.

### 11.5 Round-8 hardening guarantees

| Finding | Final guarantee |
|---|---|
| R8-01 | Real Node subprocesses that execute `throw new Error()` or `throw new TypeError()` without a message are classified as `runner_error` with `runner_runtime_error`. They never become `red_confirmed`, and `authorizeNode` remains denied. |
| R8-02 | Persisted TDD evidence is rebound on every authorization read. Stripping `argv` from promise or regression receipt rows, stripping `expectedRegressionChecks` from the latest `__tdd_attempt__` metadata, or restoring an older receipt after a newer attempt keeps `authorizeNode` denied (`tdd_receipt_evidence_invalid` for malformed evidence, `stale_tdd_attempt` for an old attempt). |
| R8-03 | Session and token secrets fail closed before side effects: council input containing `--session-id DUMMY` writes zero council/cache rows, G2 rejects `--session_id=DUMMY` before spec rows or host writes, and a regression label such as `token=DUMMY` rejects verification before `registerTddAttempt` or any host call. A direct host call with a rejected command containing `--token DUMMY` or `--session-id DUMMY` returns scrubbed receipt `argv` and never echoes the raw secret value. |
| R8-04 | Node built-in test reporters are exact lowercase values only. `--test-reporter=TAP` and `--test-reporter Tap` are rejected at G2 generation, `specVerifyTddLock` validation, and the host's final pre-launch validation, while lowercase built-ins remain valid. |
| R8-05 | The server owns the clean-git policy. Even if caller input supplies `requireCleanGit: false`, the host receives `requireCleanGit: true`; on a dirty tracked workspace outside `.orchestrator/` zero checks launch, the receipt is `runner_error`, and `authorizeNode` remains denied. |
| R8-06 | Benign test names are not over-redacted. A real failing `node --test --test-name-pattern=Basic setup tests/tap-basic-setup.test.mjs` check preserves the exact `argv` containing `Basic setup`, can be accepted as `red_confirmed`, and can authorize execution after the rest of the M4 gate chain passes. |

The Round-8 invariant is adversarial reproduction fidelity: runner crashes, persisted SQLite tampering, secret-bearing flags, reporter casing, dirty workspaces, and benign `Basic` phrases must behave exactly as the production guard chain behaves, with server-side recomputation rather than trust in host labels or caller input.

### 11.6 Additional operational notes

- `server.ts` composes all 48 migrations at startup before wiring services. Module-level migration methods use the same shared prefixes.
- `host.ts` imports only the four host-safe barrels. Keep `spec-host-repo.ts` filesystem/process code out of UI and server services; host handlers are the only composition path.
- The council is deterministic evidence composition over caller-supplied model outputs in M4. Do not describe it as live provider fanout until a future milestone implements provider invocation.
- Blind-critic entries are collected from configured `blind_critic` components in whichever layers declare them; aggregation uses the supplied rankings after strict label validation. Other schema-permitted roles do not invoke separate logic in the shipped service. Proposer/critic matching is exact and has no positional fallback; undeclared models, capacity overflow, missing required critics, or invalid ranking labels reject the council before persistence.
- `chairmanSynthesis` overrides bypass ladder-subset checking during `specRunCouncil`; generate the document through `specGenerateDoc` to enforce G2.
- Artifact writes are staged as a bundle with backup/rollback, while SQLite publication uses fail-closed compensating recovery rather than a single cross-system transaction. Generation is serialized per run in the server process, unknown runs are rejected before writes, ADR filename collisions are rejected before writes, and the host's raw spec hash must match the bytes the server sent. Confirmed pre-write rejections remove the new row; ambiguous transport/post-write failures retain it unpublished so a partial host write cannot become authority.
- Parent forks must belong to the same run and match the canonical SHA of their claimed parent nodes.
- G4 is deterministic metadata validation, not an external critic-model call. Supplying `criticNotes` can reject a plan even when inversion and LOC simplicity pass. Persisted contract/chairman/node evidence is authoritative; compiled node promise mappings cannot be replaced by the caller.
- The TDD lock enforces a verified clean git baseline: a missing HEAD, mismatched pinned base SHA, dirty/untracked source outside `.orchestrator/`, or post-run source drift yields `runner_error`/stored `error` and keeps execution locked. Operators should still run it before implementation because the check proves the state at execution time, not that no later edit occurred.
- `memoryRecordEpisode` can update the mutable episode row on repeat ids, but deterministic dead-end rows are insert-ignore and keep the first hypothesis. Read `memory_dead_ends` as historical facts, not as a mirror of the latest episode JSON.
- Production wiki sync tombstones missing rows as `drift_status = 'retracted'`; the lower-level `BitemporalMemoryRepo.retractMissingWikiNodes` marks `drift_status = 'superseded'`. Both preserve the row rather than hard-deleting it.
- `includeExpired` is an audit bypass, not a point-in-time query. Use `asOfValidMs` and `asOfTxMs` for bitemporal reads.
- Expired/retracted wiki rows are excluded from generated context packs and reported in `excludedExpiredIds`; read-time sanitization does not mutate stored memory rows.
- `recordBitemporalEdge`, `resolveDeadEndWithSkill`, `queryEdgesAsOf`, and entropy-gated fuzzy entity matching are shipped low-level primitives, not direct M4 RPC/tool operations.
- `specGetRunArtifacts.prefixCacheStats` is global cache usage, while per-session `entryCount`/`cacheHitCount` are scoped to that council session. Cache hits require exact canonical payload equality; cache writes are transactional with council session persistence. Internal spec-baseline and TDD-attempt metadata rows are excluded from those global cache statistics.
- TDD child processes receive only the Zero-Leak environment allowlist, and recognized secret shapes in command/output evidence are scrubbed before persistence.
- `specGetRunArtifacts.gateStatus` is the UI/server contract for M4 gate display. It is optional in the wire schema only for backward compatibility with older composed servers; feature UI execution remains fail-closed when it is unavailable.
