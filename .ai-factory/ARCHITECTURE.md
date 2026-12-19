# Architecture (`bb-plugin-graph-orchestrator`)

## Pattern: Structured Modules (Technical Layer)

Per `~/workspace/getbb-service/docs/ARCHITECTURE.md`, this plugin strictly follows **Structured Modules (Technical Layer)** across BB's three runtimes:

- `server.ts` — Thin BB hub server composition root (`BbPluginApi`). It opens the plugin database, applies the composed migration array, wires services and repositories, registers all typed RPC endpoints and agent tools, registers role policies, and exposes the optional VK lifecycle adapter.
- `host.ts` — Thin enrolled host worker composition root (`experimental_defineHostEntry`). It executes confined filesystem inspection, path canonicalization, receipt verification, wiki reads/writes, repository grounding, PM planning-artifact writes, executable-spec/ADR writes, TDD fail-first process checks, Zero-Leak worker process execution, worker process probes, Stage-0 scratch-merge verification, verbatim review-evidence reads, EVOLVE-BLOCK skill reads/writes, and identity-manifest SHA computation on target machines.
- `app.tsx` — Thin BB React UI composition root (`definePluginApp`). It mounts the five shipped BB UI surfaces and communicates with `server.ts` exclusively through the typed RPC contract.

The shipped runtime surface is:

| Surface | Count | Exact names |
|---|---:|---|
| Server RPC methods (`src/contracts/rpc.ts`) | 50 | `status`, `createRun`, `listRuns`, `getRun`, `rerouteRun`, `compileWaveDag`, `authorizeNode`, `submitArtifactReceipt`, `memorySyncWiki`, `memoryListWiki`, `memoryRecordEpisode`, `memorySearch`, `memoryCompileContextPack`, `memoryListDeadEnds`, `pmGetWorldModel`, `pmGroundProject`, `pmSaveDiscoveryDraft`, `pmRequestAbcChoice`, `pmApproveDiscoveryBrief`, `pmListDiscoveryBriefs`, `pmGetComposerPrefs`, `pmSetComposerPrefs`, `settingsGet`, `settingsUpdate`, `specRunCouncil`, `specGenerateDoc`, `specForkDag`, `specSubmitCritic`, `specVerifyTddLock`, `specGetRunArtifacts`, `execDispatchNode`, `execHeartbeat`, `execWatchdogTick`, `execReportArtifactConsumption`, `execTaintContainment`, `execSubmitSpecDelta`, `execResolveSpecDelta`, `execGetPoolStatus`, `reviewRunStage0`, `reviewPlanModelInversion`, `reviewSubmitFindings`, `reviewVerifyFindings`, `reviewComputeVerdict`, `reviewSubmitHumanDecision`, `reviewGetRunCycles`, `distillerRecordEvent`, `distillerEvaluateCandidate`, `distillerRunCycle`, `distillerVerifyIdentityManifest`, `distillerGetOverview` |
| Host methods (`src/contracts/host.ts`) | 17 | `probe`, `canonicalizePaths`, `verifyArtifactReceipt`, `readWikiDirectory`, `computeGitBlobShas`, `writeWikiPage`, `inspectRepoGrounding`, `writePmPlanningArtifacts`, `writeSpecArtifacts`, `runTddFailFirst`, `runZeroLeakWorker`, `probeWorkerProcess`, `runStage0ScratchMerge`, `verifyFindingEvidence`, `readEvolveBlockSkill`, `writeEvolveBlockSkill`, `computeIdentityManifestSha` |
| Agent tools | 14 | `graph_orchestrator_dag_status`, `graph_orchestrator_submit_receipt`, `graph_orchestrator_memory_context`, `graph_orchestrator_memory_search`, `graph_orchestrator_pm_ground`, `graph_orchestrator_pm_propose_brief`, `graph_orchestrator_spec_council`, `graph_orchestrator_spec_verify`, `graph_orchestrator_exec_dispatch`, `graph_orchestrator_exec_watchdog`, `graph_orchestrator_review_stage0`, `graph_orchestrator_review_verdict`, `graph_orchestrator_distiller_record_event`, `graph_orchestrator_distiller_run_cycle` |
| BB UI surfaces (`app.tsx`) | 5 | `navPanel` (`graph-orchestrator` / `OrchestratorPage` with internal tabs `runs`, `pm-room`, `spec-planner`, `execution-pool`, `review-gate`, `memory`, `distiller`), `composer.customize` (`graph-orchestrator-composer` / `pm-controls`), `messageDirective` (`graph-orch`), `pendingInteraction` (`pm-discovery-choice`), `settingsSection` (`graph-orchestrator-settings`) |

## M4 Gate Chain

The shipped planning evidence chain is:

```text
G1 owner-approved Discovery Brief
  -> Stratified Product Council evidence
  -> G2 executable spec + ADRs
  -> G3 SMART Fork-and-Diff + Agentproof DFA
  -> G4 model-inverted Plan Critic
  -> host-side TDD Fail-First lock
  -> execution eligibility
```

The chain is evidence-oriented rather than a self-starting executor in M4. `specRunCouncil` persists supplied proposer and blind-critic outputs; it does not itself call external model providers. `specForkDag` refuses to persist a fork when the Agentproof DFA fails. `specSubmitCritic` persists the deterministic G4 verdict on the selected spec document. `specVerifyTddLock` executes checks on an enrolled host (or an explicitly permitted local fallback), stores the receipt, and returns `canUnlockFeatureExecution`. For `feature`, unlock requires all three conditions: `dfaPassed: true`, `criticVerdict: "approved"`, and `tddLockStatus: "red_confirmed"`. Non-feature routes require only `dfaPassed: true` in that pure unlock predicate.

`GraphOrchDirectiveCard` exposes the same chain as six UI stages: Discovery G1, Spec & Council G2, SMART/DFA G3, Plan Critic G4, TDD Lock, and Execution.

## M5 Execution Control-Plane Boundary

`src/modules/execution-pool/` is the shipped wave-execution control plane. `execDispatchNode` creates server-owned execution leases with fencing tokens and provider selection; it does not call external model providers, implicitly spawn worker processes, authorize DAG nodes, submit artifact receipts, or perform the M6 review/merge verdict. `runZeroLeakWorker` and `probeWorkerProcess` are explicit host primitives available through the host contract. The watchdog marks stalled/failed attempts and selects failover candidates, but creating any replacement attempt remains a separate dispatch decision. `SPEC_DELTA_PROPOSAL` resolution records living-spec synchronization evidence; it does not itself mutate or regenerate the spec document.

## M6 Review Gate Boundary

`src/modules/review-gate/` is the shipped post-execution review evidence plane. `reviewRunStage0` verifies the run/attempt binding, delegates zero-LLM scratch-merge execution to the host, evaluates the returned receipt, and persists a review cycle; it does not launch a worker, close a DAG node, mutate the spec/DAG, or merge the candidate into trunk. Model-Inversion planning and critic finding submission/verification orchestrate evidence but never call external model providers inside the plugin service. `reviewVerifyFindings` uses the host filesystem as ground truth for verbatim `file:line` evidence. `reviewComputeVerdict` deterministically updates the lane and `acceptanceKey`; `reviewSubmitHumanDecision` is a trusted-caller compare-and-set operation, not a merge execution primitive.

## M7 Sleep-Time Skill Distiller Boundary

`src/modules/memory-hub/` is also the shipped sleep-time skill-distillation evidence plane. `distillerRecordEvent` captures caller-supplied Pass/Fail, owner-pushback, editorial-correction, and review-return training events with deterministic failure-regime classification and six-hour dedupe; it does not itself run a model reflection loop. `distillerRunCycle` aggregates the persisted regime histogram, routes only reachable regimes through the derived `REGIME_TO_SEAMS` map, records a regime run, and names non-reachable walls such as `env_wall` instead of inventing a repair seam. `distillerEvaluateCandidate` evaluates supplied candidates through the static secret/injection and `<= 8 000`-character EVOLVE-BLOCK gate, Intel-style `2×2` FActScore pruning, the NAMS grounding gate, and the plateau/over-promotion guard; external orchestration remains responsible for proposing claims and held-out measurements. Only after every gate passes may the service pin the identity manifest through host-side SHA-256 evidence and splice the pruned block into a confined `.orchestrator/skills/**` Markdown file. `distillerVerifyIdentityManifest` and `distillerGetOverview` are read/verification endpoints; none of these endpoints mutate base role prompts, receipt schemas, merge rules, wiki pages, specs, DAGs, or execution/review state.

## Persistence Boundary: Server-Owned SQLite vs Host-Owned Filesystem Truth

The server owns authoritative state in the plugin `data.db`, opened exclusively through `bb.storage.database()` with `PRAGMA foreign_keys = ON` (set by entrypoint/repository code; no plugin code sets journal mode or busy timeout). The host bundle never opens SQLite: it canonicalizes paths, reads bytes, writes confined Markdown/HTML/JSON/spec artifacts, hashes content, runs explicitly supplied fail-first, Zero-Leak worker, or Stage-0 check commands without a shell, probes worker processes, verifies review evidence bytes, reads/writes confined EVOLVE-BLOCK skill bytes, computes identity-manifest SHA-256 evidence, and returns observations. For artifact-receipt and review evidence, the server compares those observations with authoritative state and never trusts worker or critic self-reports as byte truth. M5 `node_artifact_consumes` and `spec_delta_proposals` rows are explicitly caller-reported control evidence: provenance edges drive containment, while spec deltas remain inert proposals until a `pm_room`/`human` resolution and a separate spec/DAG operation. M6 `review_cycles` and `review_findings` rows are server-authoritative review evidence; host receipts and verbatim quote matches remain observations attached to those rows. M7 `distiller_training_events`, `skill_evolution_candidates`, and `distiller_regime_runs` rows are caller-attached/spliced distillation evidence; identity-manifest hashes and skill writes remain host observations rather than worker self-reports.

### Shared `_bb_migrations` layout (64 statements, indexes `0..63`)

`server.ts` applies one concatenated append-only array in this exact order:

`CORE_BRIDGE_MIGRATION_STATEMENTS` + `DAG_SQLITE_MIGRATION_STATEMENTS` + `MEMORY_HUB_MIGRATION_STATEMENTS` + `PM_ROOM_MIGRATION_STATEMENTS` + `MEMORY_HUB_BITEMPORAL_MIGRATION_STATEMENTS` + `SPEC_PLANNER_MIGRATION_STATEMENTS` + `EXECUTION_POOL_MIGRATION_STATEMENTS` + `REVIEW_GATE_MIGRATION_STATEMENTS` + `DISTILLER_MIGRATION_STATEMENTS`

Statements are never reordered or edited after shipping: BB records each statement hash in `_bb_migrations` and rejects changed or reused indexes.

| Shared index | Module-local index | Owner | Statement artifact |
|---:|---:|---|---|
| `0` | core `0` | `core-bridge` | `CREATE TABLE core_bridge_thread_keys` |
| `1` | dag `0` | `dag-engine` | `CREATE TABLE dag_runs` |
| `2` | dag `1` | `dag-engine` | `CREATE TABLE dag_route_events` |
| `3` | dag `2` | `dag-engine` | `CREATE TABLE dag_waves` |
| `4` | dag `3` | `dag-engine` | `CREATE TABLE dag_nodes` |
| `5` | dag `4` | `dag-engine` | `CREATE TABLE artifact_receipts` |
| `6` | dag `5` | `dag-engine` | `CREATE TABLE claim_ledger_entries` |
| `7` | dag `6` | `dag-engine` | `CREATE INDEX idx_dag_runs_project_status` |
| `8` | dag `7` | `dag-engine` | `CREATE INDEX idx_dag_nodes_run_wave` |
| `9` | dag `8` | `dag-engine` | `CREATE INDEX idx_artifact_receipts_run_node_sup` |
| `10` | dag `9` | `dag-engine` | `CREATE INDEX idx_dag_route_events_run` |
| `11` | dag `10` | `dag-engine` | `CREATE INDEX idx_claim_ledger_receipt` |
| `12` | dag `11` | `dag-engine` | `ALTER TABLE dag_runs ADD COLUMN workspace_root TEXT` |
| `13` | dag `12` | `dag-engine` | `ALTER TABLE dag_runs ADD COLUMN host_id TEXT` |
| `14` | memory `0` | `memory-hub` | `CREATE TABLE memory_entities` |
| `15` | memory `1` | `memory-hub` | `CREATE TABLE memory_entity_aliases` |
| `16` | memory `2` | `memory-hub` | `CREATE TABLE memory_edges` |
| `17` | memory `3` | `memory-hub` | `CREATE TABLE memory_episodes` |
| `18` | memory `4` | `memory-hub` | `CREATE VIRTUAL TABLE memory_episodes_fts USING fts5(...)` |
| `19` | memory `5` | `memory-hub` | `CREATE TABLE memory_wiki_nodes` |
| `20` | memory `6` | `memory-hub` | `CREATE INDEX idx_memory_episodes_project_created` |
| `21` | pm `0` | `pm-room` | `CREATE TABLE pm_discovery_briefs` |
| `22` | pm `1` | `pm-room` | `CREATE TABLE pm_in_flight_locks` |
| `23` | pm `2` | `pm-room` | `CREATE INDEX idx_pm_briefs_project_status` |
| `24` | pm `3` | `pm-room` | `CREATE INDEX idx_pm_in_flight_project_status` |
| `25` | bitemporal `0` | `memory-hub` | `ALTER TABLE memory_edges ADD COLUMN valid_at` |
| `26` | bitemporal `1` | `memory-hub` | `ALTER TABLE memory_edges ADD COLUMN invalidated_at` |
| `27` | bitemporal `2` | `memory-hub` | `ALTER TABLE memory_edges ADD COLUMN expired_at` |
| `28` | bitemporal `3` | `memory-hub` | `ALTER TABLE memory_edges ADD COLUMN reference_time` |
| `29` | bitemporal `4` | `memory-hub` | `ALTER TABLE memory_edges ADD COLUMN superseded_by_edge_id` |
| `30` | bitemporal `5` | `memory-hub` | `ALTER TABLE memory_edges ADD COLUMN invalidation_reason` |
| `31` | bitemporal `6` | `memory-hub` | `ALTER TABLE memory_edges ADD COLUMN confidence` |
| `32` | bitemporal `7` | `memory-hub` | `ALTER TABLE memory_edges ADD COLUMN episode_ids_json` |
| `33` | bitemporal `8` | `memory-hub` | `CREATE TABLE memory_edge_relations` |
| `34` | bitemporal `9` | `memory-hub` | `ALTER TABLE memory_wiki_nodes ADD COLUMN valid_at` |
| `35` | bitemporal `10` | `memory-hub` | `ALTER TABLE memory_wiki_nodes ADD COLUMN invalidated_at` |
| `36` | bitemporal `11` | `memory-hub` | `ALTER TABLE memory_wiki_nodes ADD COLUMN expired_at` |
| `37` | bitemporal `12` | `memory-hub` | `ALTER TABLE memory_wiki_nodes ADD COLUMN retracted_at` |
| `38` | bitemporal `13` | `memory-hub` | `ALTER TABLE memory_wiki_nodes ADD COLUMN invalidation_version_stamp` |
| `39` | bitemporal `14` | `memory-hub` | `CREATE TABLE memory_dead_ends` |
| `40` | bitemporal `15` | `memory-hub` | `CREATE VIRTUAL TABLE memory_dead_ends_fts USING fts5(...)` |
| `41` | spec `0` | `spec-planner` | `CREATE TABLE council_sessions` |
| `42` | spec `1` | `spec-planner` | `CREATE TABLE council_entries` |
| `43` | spec `2` | `spec-planner` | `CREATE TABLE spec_documents` with `UNIQUE(run_id, version)` |
| `44` | spec `3` | `spec-planner` | `CREATE TABLE spec_forks` |
| `45` | spec `4` | `spec-planner` | `CREATE TABLE llm_prefix_cache` with `prompt_hash` primary key |
| `46` | spec `5` | `spec-planner` | `CREATE INDEX idx_council_entries_session` |
| `47` | spec `6` | `spec-planner` | `CREATE INDEX idx_spec_forks_run` |
| `48` | execution-pool `0` | `execution-pool` | `CREATE TABLE execution_attempts` |
| `49` | execution-pool `1` | `execution-pool` | `CREATE TABLE provider_quarantine` |
| `50` | execution-pool `2` | `execution-pool` | `CREATE TABLE spec_delta_proposals` |
| `51` | execution-pool `3` | `execution-pool` | `CREATE TABLE node_artifact_consumes` |
| `52` | execution-pool `4` | `execution-pool` | `CREATE INDEX idx_exec_attempts_run_status` |
| `53` | execution-pool `5` | `execution-pool` | `CREATE INDEX idx_spec_delta_run_status` |
| `54` | execution-pool `6` | `execution-pool` | `CREATE INDEX idx_node_artifact_consumes_run` |
| `55` | review-gate `0` | `review-gate` | `CREATE TABLE review_cycles` |
| `56` | review-gate `1` | `review-gate` | `CREATE TABLE review_findings` |
| `57` | review-gate `2` | `review-gate` | `CREATE INDEX idx_review_cycles_run_node` |
| `58` | review-gate `3` | `review-gate` | `CREATE INDEX idx_review_findings_review` |
| `59` | distiller `0` | `memory-hub` sleep-time distiller | `CREATE TABLE distiller_training_events` |
| `60` | distiller `1` | `memory-hub` sleep-time distiller | `CREATE TABLE skill_evolution_candidates` |
| `61` | distiller `2` | `memory-hub` sleep-time distiller | `CREATE TABLE distiller_regime_runs` |
| `62` | distiller `3` | `memory-hub` sleep-time distiller | `CREATE INDEX idx_distiller_events_dedupe` |
| `63` | distiller `4` | `memory-hub` sleep-time distiller | `CREATE INDEX idx_skill_candidates_scope` |

Module repositories also compose the same prefixes when migrated independently, so module-local tests and the composed server see identical shared indexes.

## Pure-JS Host Barrel Convention

`host.ts` deliberately imports only these six host-safe barrels:

- `src/modules/dag-engine/server/host.ts`
- `src/modules/memory-hub/server/host.ts`
- `src/modules/pm-room/server/host.ts`
- `src/modules/spec-planner/server/host.ts`
- `src/modules/execution-pool/server/host.ts`
- `src/modules/review-gate/server/host.ts`

Each barrel re-exports only host handlers and pure filesystem/host/process repositories. It must never re-export `src/modules/*/server/index.ts`: those server barrels include SQLite repositories and `better-sqlite3`. Importing them from `host.ts` would make the BB plugin bundler trace the native SQLite dependency into `dist/host.js`. Cross-module host imports therefore use narrow host-safe surfaces — for example, PM and wiki host repositories import `canonicalizeWorkspacePaths` from `src/modules/dag-engine/server/host`, while the pure Git blob hashing helper comes from `src/modules/memory-hub/index.ts` (the pure model barrel shared by server and host). The execution-pool host barrel exports only `createExecutionHostHandlers`, `runZeroLeakWorkerOnHost`, `probeWorkerProcessOnHost`, and their types; its SQLite repository remains behind `src/modules/execution-pool/server/index.ts`. The review-gate host barrel exports only `createReviewHostHandlers`, `runStage0ScratchMergeOnHost`, `verifyFindingEvidenceOnHost`, and their types; `review-gate-sqlite-repo.ts` remains behind `src/modules/review-gate/server/index.ts`. The memory-hub host barrel additionally exports the M7 EVOLVE-BLOCK and identity-manifest handlers inside `createMemoryHostHandlers`; its SQLite repositories and distiller service remain behind the server-only barrel.

## Directory Structure

```text
bb-plugin-graph-orchestrator/
├── server.ts                         # Thin BB server composition root (64 migrations, services, 50 RPCs, 14 tools)
├── host.ts                           # Thin BB host worker composition root (17-method pure-JS host handler composition)
├── app.tsx                           # Thin BB React UI composition root (5 BB UI surfaces)
├── app.css                           # Plugin styles aligned with BB visual conventions
├── vk-requires.json                  # VK capability manifest ("required": [], 15 optional experimental_vk* hooks)
├── src/
│   ├── contracts/                    # Shared typed RPC & host contracts (Zod schemas, zero node:* imports)
│   │   ├── dag-schemas.ts            # Wave DAG, route, receipt, claim, run, and VK capability schemas
│   │   ├── execution-schemas.ts        # Execution attempts, provider quarantine, Airlock provenance, spec deltas, Zero-Leak host schemas
│   │   ├── host.ts                   # 17-endpoint host contract
│   │   ├── memory-schemas.ts         # Wiki provenance, memory entity/episode/dead-end, search, and context-pack schemas
│   │   ├── pm-schemas.ts             # PM world model, grounding, discovery brief, composer, settings, and host schemas
│   │   ├── review-schemas.ts         # Stage-0, Model-Inversion, finding verification, merge verdict, and human-decision schemas
│   │   ├── rpc.ts                    # 50-endpoint server RPC contract
│   │   └── spec-schemas.ts           # Council, spec/ADR, SMART fork, DFA, critic, TDD, and artifact schemas
│   ├── shared/
│   │   └── logger.ts                 # Zero-dependency structured logger with deep secret redaction
│   └── modules/
│       ├── core-bridge/              # Stock BB 0.52.0 adapter + feature-detected VKirill/bb vk/* hooks
│       │   ├── index.ts
│       │   ├── models/
│       │   │   ├── capabilities.ts         # 11-flag VkCapabilityFlags, detectVkCapabilities, resolveRuntimeMode
│       │   │   └── session-policy.ts       # Role policy profiles plus vk-enforced/stock-advisory builders
│       │   └── server/
│       │       ├── index.ts
│       │       ├── repositories/
│       │       │   └── bb-runtime-repo.ts  # BB SDK probes, KV, keyed threads, realtime, migration index 0
│       │       └── services/
│       │           └── core-bridge-service.ts
│       ├── dag-engine/               # Routes, Wave DAG compiler, Artifact Receipts, Claim Ledger
│       │   ├── index.ts
│       │   ├── models/
│       │   │   ├── artifact-receipt.ts
│       │   │   ├── claim-ledger.ts
│       │   │   ├── mechanical-paths.ts
│       │   │   ├── routes.ts
│       │   │   ├── run-state.ts
│       │   │   └── wave-dag.ts
│       │   ├── server/
│       │   │   ├── handlers/
│       │   │   │   ├── register-host.ts
│       │   │   │   └── register-server.ts
│       │   │   ├── host.ts                 # Host-safe barrel; no SQLite export
│       │   │   ├── index.ts                # Server-only barrel; includes SQLite repository exports
│       │   │   ├── repositories/
│       │   │   │   ├── dag-sqlite-repo.ts
│       │   │   │   ├── host-client-repo.ts
│       │   │   │   ├── host-filesystem-repo.ts
│       │   │   │   └── host-probe-repo.ts
│       │   │   └── services/
│       │   │       ├── dag-run-service.ts
│       │   │       └── orchestrator-status-service.ts
│       │   └── ui/
│       │       ├── index.ts
│       │       └── orchestrator-page.tsx   # Seven-tab nav panel shell: runs, pm-room, spec-planner, execution-pool, review-gate, memory, distiller
│       ├── execution-pool/           # Pilot-First execution pool, Zero-Leak watchdog/failover, Airlock taint, spec deltas
│       │   ├── index.ts                    # Pure model barrel
│       │   ├── models/
│       │   │   ├── airlock-taint.ts        # Forward BFS selective containment and SPEC_DELTA_PROPOSAL validation
│       │   │   ├── pool-scheduler.ts       # Pilot-First barrier, seats-vs-review-slot throttle, fencing tokens
│       │   │   └── watchdog-failover.ts    # Zero-Leak env projection, provider quarantine, AsymmetricUCB
│       │   ├── server/
│       │   │   ├── handlers/
│       │   │   │   ├── execution-host.ts
│       │   │   │   ├── execution-rpc.ts
│       │   │   │   └── execution-tools.ts
│       │   │   ├── host.ts                 # Host-safe barrel; no SQLite export
│       │   │   ├── index.ts                # Server-only barrel; includes SQLite repository exports
│       │   │   ├── repositories/
│       │   │   │   ├── execution-host-client-repo.ts
│       │   │   │   ├── execution-host-repo.ts
│       │   │   │   └── execution-pool-sqlite-repo.ts
│       │   │   └── services/
│       │   │       └── execution-pool-service.ts
│       │   └── ui/
│       │       ├── execution-pool-tab.tsx
│       │       └── index.ts
│       ├── memory-hub/               # Federated memory, bitemporal Wiki-Graph, context packs, injection fence, sleep-time distiller
│       │   ├── index.ts                    # Pure model barrel used by both server and host
│       │   ├── models/
│       │   │   ├── bitemporal.ts           # Graphiti/NAMS/GPM invalidation, non-revival, and fuzzy entity bands
│       │   │   ├── context-pack.ts         # 4,500-token / 16,384-byte deterministic pack compiler
│       │   │   ├── entity-resolution.ts    # Canonical entities, aliases, and federated pitfall ranking
│       │   │   ├── evolve-block-pruner.ts  # Intel 2x2 FActScore pruning, EVOLVE splice validation, static secret scan
│       │   │   ├── injection-fence.ts      # Prompt-injection sanitization and salted untrusted-data fence
│       │   │   ├── provenance.ts           # Restricted YAML frontmatter parser/serializer and drift evaluation
│       │   │   └── sleep-distiller.ts      # Pass/Fail capture, 6-hour dedupe, Regimes router, NAMS withheld, plateau guard
│       │   ├── server/
│       │   │   ├── handlers/
│       │   │   │   ├── distiller-rpc.ts
│       │   │   │   ├── distiller-tools.ts
│       │   │   │   ├── memory-host.ts
│       │   │   │   ├── memory-rpc.ts
│       │   │   │   └── memory-tools.ts
│       │   │   ├── host.ts                 # Host-safe barrel; no SQLite export; includes EVOLVE/identity host handlers
│       │   │   ├── index.ts                # Server-only barrel; includes SQLite repository exports
│       │   │   ├── repositories/
│       │   │   │   ├── bitemporal-memory-repo.ts
│       │   │   │   ├── distiller-host-client-repo.ts
│       │   │   │   ├── distiller-sqlite-repo.ts
│       │   │   │   ├── distiller-host-repo.ts
│       │   │   │   ├── memory-host-client-repo.ts
│       │   │   │   ├── memory-sqlite-repo.ts
│       │   │   │   └── wiki-host-repo.ts
│       │   │   └── services/
│       │   │       ├── distiller-service.ts
│       │   │       └── memory-hub-service.ts
│       │   └── ui/
│       │       ├── index.ts
│       │       ├── sleep-distiller-tab.tsx
│       │       └── wiki-graph-tab.tsx
│       ├── pm-room/                  # Read-only AI-PM world model, grounding waterfall, Discovery Briefs, G1 gate
│       │   ├── index.ts                    # Pure model barrel
│       │   ├── models/
│       │   │   ├── brainstorm-abc.ts       # A/B/C validation, appetite presets, sketch renderer
│       │   │   ├── discovery-gate-g1.ts    # Authority stripping, brief SHA, G1 evaluation, brief Markdown
│       │   │   ├── grounding.ts            # Greenfield/brownfield classification and brownfield overlap analysis
│       │   │   └── world-model.ts          # PRODUCT-MAP, ARCHITECTURE, IN-FLIGHT, ADR parsing/rendering
│       │   ├── server/
│       │   │   ├── handlers/
│       │   │   │   ├── pm-host.ts
│       │   │   │   ├── pm-rpc.ts
│       │   │   │   └── pm-tools.ts
│       │   │   ├── host.ts                 # Host-safe barrel; no SQLite export
│       │   │   ├── index.ts                # Server-only barrel; includes SQLite/KV repository exports
│       │   │   ├── repositories/
│       │   │   │   ├── code-intel-repo.ts
│       │   │   │   ├── pm-host-client-repo.ts
│       │   │   │   ├── pm-sqlite-repo.ts
│       │   │   │   ├── repo-grounding-host-repo.ts
│       │   │   │   └── settings-kv-repo.ts
│       │   │   └── services/
│       │   │       ├── pm-room-service.ts
│       │   │       └── settings-service.ts
│       │   └── ui/
│       │       ├── graph-orch-directive-card.tsx
│       │       ├── index.ts
│       │       ├── orchestrator-settings-section.tsx
│       │       ├── pm-abc-interaction-form.tsx
│       │       ├── pm-composer-controls.tsx
│       │       └── pm-world-model-tab.tsx
│       ├── review-gate/              # Stage-0 scratch-merge, Model-Inversion, Verify-the-Finder, 3-Lane Merge Judge
│       │   ├── index.ts                    # Pure model barrel
│       │   ├── models/
│       │   │   ├── merge-judge.ts          # 3-lane verdicts, canonical verdict SHA, acceptanceKey, trunk-carry
│       │   │   ├── stage0-and-inversion.ts # Stage-0 evaluation, self-serving tests, family inversion
│       │   │   └── verify-finder.ts        # Nitpick/ungrounded suppression and MAX_FIX_LOOPS = 2
│       │   ├── server/
│       │   │   ├── handlers/
│       │   │   │   ├── review-host.ts
│       │   │   │   ├── review-rpc.ts
│       │   │   │   └── review-tools.ts
│       │   │   ├── host.ts                 # Host-safe barrel; no SQLite export
│       │   │   ├── index.ts                # Server-only barrel; includes SQLite repository exports
│       │   │   ├── repositories/
│       │   │   │   ├── review-gate-sqlite-repo.ts
│       │   │   │   ├── review-host-client-repo.ts
│       │   │   │   └── review-host-repo.ts
│       │   │   └── services/
│       │   │       └── review-gate-service.ts
│       │   └── ui/
│       │       ├── index.ts
│       │       └── merge-judge-tab.tsx
│       └── spec-planner/             # Product Council, executable spec/ADR, SMART forks, Agentproof DFA, G4, TDD lock
│           ├── index.ts                    # Pure model barrel
│           ├── models/
│           │   ├── plan-critic.ts          # Model-family inversion, Anti-Bloat, Karpathy Simplicity budget
│           │   ├── product-council.ts      # Anonymization, Borda/average-rank, Weaver Top-K, Chairman ladder
│           │   ├── smart-fork-dfa.ts       # SMART ops, Fork-and-Diff, canonical SHAs, Agentproof policy DFA
│           │   ├── spec-adr-generator.ts   # G2 validation, domain-ordered spec renderer, canonical spec SHA-256
│           │   └── tdd-fail-first.ts       # red/green/runner classification and feature-unlock predicate
│           ├── server/
│           │   ├── handlers/
│           │   │   ├── spec-host.ts
│           │   │   ├── spec-rpc.ts
│           │   │   └── spec-tools.ts
│           │   ├── host.ts                 # Host-safe barrel; no SQLite export
│           │   ├── index.ts                # Server-only barrel; includes SQLite repository exports
│           │   ├── repositories/
│           │   │   ├── spec-host-client-repo.ts
│           │   │   ├── spec-host-repo.ts
│           │   │   └── spec-planner-sqlite-repo.ts
│           │   └── services/
│           │       └── spec-planner-service.ts
│           └── ui/
│               ├── index.ts
│               └── spec-planner-tab.tsx
├── tests/                            # Vitest unit, integration, and end-to-end tests (isolated os.tmpdir() fixtures)
├── docs/                             # Architecture, research dossiers, milestone operations guides, and runbooks
└── reference/                        # Read-only external reference archive (EXCLUDED from build, lint, & tests)
```

All seven planned modules are now shipped in `src/modules/`: `core-bridge`, `dag-engine`, `execution-pool`, `memory-hub`, `pm-room`, `review-gate`, and `spec-planner`.

## Dependency & Isolation Rules

1. **Strict Downward Flow:** `handlers -> services -> repositories -> models`.
2. **Pure `models/`:** Zero `node:fs`, `node:child_process`, `better-sqlite3`, network calls, or `@get-bb/plugin-sdk` runtime imports inside `models/`. Memory provenance, bitemporal invalidation, entity resolution, context budgeting, G1 validation, grounding classification, DAG compilation, receipt rules, council aggregation, SMART/DFA validation, spec rendering, G4 evaluation, TDD classification, Pilot-First scheduling, fencing-token comparison, Zero-Leak environment projection, watchdog failover scoring, Airlock forward-taint closure, spec-delta validation, Stage-0 receipt evaluation, Model-Inversion assignment, Verify-the-Finder suppression, merge-lane compilation, acceptance-key hashing, trunk-carry overlap rules, distiller Pass/Fail capture and dedupe, failure-regime routing, EVOLVE-BLOCK parsing/splicing, Intel `2×2` FActScore pruning, NAMS withheld evaluation, plateau/over-promotion guards, and static secret/injection candidate scanning are unit-testable pure model logic.
3. **UI Boundary:** `ui/` and `app.tsx` never import `node:*`, `better-sqlite3`, or `server/` paths; all data flows through `src/contracts/`.
4. **Module Encapsulation:** Cross-module imports target only `<module>/index.ts`, `<module>/server/index.ts`, `<module>/server/host.ts`, or `<module>/ui/index.ts`. Host code must use `<module>/server/host.ts` rather than the server-only barrel.
5. **Reference Archive Quarantine:** Code in `src/` and `tests/` must NEVER import from `reference/**`. `tsconfig.json`, `eslint.config.js`, `vitest.config.ts`, and `package.json#files` exclude `reference/**`.
6. **VK Fork Compatibility Layer (`core-bridge`):** Optional `VKirill/bb` (`vk/experimental` on `0.52.0`) capabilities are encapsulated inside `src/modules/core-bridge/` with deterministic fallbacks to stock `@get-bb/plugin-sdk@0.6.255`. Runtime modes are `stock-bb-0.52` and `vk-fork-0.52`; the 11 detected capability keys are `sessionPolicy`, `requiredSessionPolicy`, `contextContributions`, `keyedThreadSpawn`, `findByKey`, `findByPluginMetadata`, `systemNotice`, `detachedToolCall`, `isolatedSchedules`, `pluginLifecycle`, and `threadInstructions`.
7. **Services I/O Boundary (`src/modules/*/server/services/**/*.ts`):** Services orchestrate (`load -> model rule -> persist -> emit`) and must never import `better-sqlite3`, `node:fs`/`fs`, `node:child_process`/`child_process`, or `reference/**` — filesystem and process access lives in repositories only (enforced by `eslint.config.js no-restricted-imports`).
8. **Host Confined Writes:** Wiki writes are confined to `.orchestrator/wiki/**/*.md`; PM planning writes are confined to `.orchestrator/wiki/` and `.orchestrator/discovery/` with `.md`, `.html`, or `.json` extensions; spec generation writes only `.orchestrator/specs/<runId>/02-spec.md` and `.orchestrator/wiki/DECISIONS/ADR-*.md`; M7 skill evolution writes are confined to `.orchestrator/skills/**/*.md` and replace only the bytes between exact `EVOLVE-BLOCK` markers. Writers reject absolute paths, dot-dot escapes, symlinked path components, unsafe run ids/filenames, and workspace-root escapes, normalize line endings where applicable, write a temporary file, and atomically rename it into place. Atomicity is per file, not transactional across multi-file batches. `computeIdentityManifestSha` is read-only and hashes caller-supplied confined manifest files under the canonical workspace root.
9. **Host Process Isolation:** `runTddFailFirst`, `runZeroLeakWorker`, and optional Stage-0 check commands invoke `execFile` with `shell: false`, argv arrays, per-command timeouts, a 256 KiB output buffer, canonical workspace-root validation, and no shell interpolation. They never receive or synthesize a shell command string for execution; joined command text in receipts is evidence only. `runZeroLeakWorker` additionally projects a clean child environment rather than inheriting ambient secrets, returns only bounded stdout/stderr snippets plus exposed environment-key names, and `probeWorkerProcess` uses signal-0 process existence checks without sending a termination signal. Zero-Leak process execution is not an operating-system filesystem sandbox: the child runs with the host process's OS permissions, so enrolled-host placement and explicit argv review remain part of the trust boundary.
10. **Local Host Fail-Closed Boundary:** `hostId: "local"` uses in-process pure host implementations only when local fallback is allowed. Across module host clients, an explicit `GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST` value of `1`/`true` or `0`/`false` wins; the pre-M5 module clients otherwise allow local fallback under `NODE_ENV=test` or a non-empty `VITEST`. The execution-pool, review-gate, and M7 distiller host clients first check `GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST`, then recognize `GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST_FALLBACK` as a secondary override when the primary variable is unset or unrecognized; if neither is recognized, `NODE_ENV=production` is fail-closed before the `NODE_ENV=test` / `VITEST` fallback is considered. Pre-M5 module host clients do not read the secondary variable. Production deployments must pass an enrolled BB host id unless they explicitly opt in.
11. **Review Host Scratch/Evidence Isolation:** `runStage0ScratchMerge` canonicalizes the workspace root, validates Git refs against option/whitespace/traversal injection, invokes Git and optional checks through argv without a shell, creates a detached scratch worktree under the OS temporary directory, never commits the merged result, bounds output snippets, and best-effort removes the scratch worktree and parent directory in `finally`. `verifyFindingEvidence` is read-only: it resolves confined relative paths, rejects absolute paths, dot-dot traversal, and symlink escapes, then returns a bounded snippet plus a verbatim quote-match boolean. Neither review host method opens SQLite or writes into the source workspace.
12. **Distiller Skill/Identity Host Isolation:** `readEvolveBlockSkill` and `writeEvolveBlockSkill` are confined to existing canonical `.orchestrator/skills/**/*.md` paths. Reads validate exactly one start/end marker pair; writes re-read the current bytes, require exact marker integrity, recompute the outside-marker byte equality check, replace only the inner block, reject symlink traversal or workspace escapes, and atomically rename the replacement into place. `computeIdentityManifestSha` reads only caller-specified confined manifest files and returns deterministic per-file plus aggregate SHA-256 evidence. None of the three distiller host methods opens SQLite, launches a child process, or writes outside `.orchestrator/skills/**`.
