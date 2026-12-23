# Graph Orchestrator for BB (`bb-plugin-graph-orchestrator`)

Native BB `0.52.0+` plugin (`@get-bb/plugin-sdk@0.6.255`) for cross-project AI Product Management (`Read-Only` world model), federated Wiki-Graph memory (`<= 4 500` tokens per compiled context pack), four right-sized execution routes (`feature | fix | docs | research`), gated wave DAG orchestration, the resilient execution-pool control plane, the M6 review gate with a 3-lane merge judge, the M7 sleep-time skill distiller, and the night reviewer that turns finished runs into checked lessons.

## Shipped Capabilities (M1-M9)

### M1: Deterministic DAG Engine & VK Core Bridge

- Four execution routes (`feature`, `fix`, `docs`, `research`) with dynamic escalation to `feature` and immutable reroute audit events.
- Static Wave DAG compiler with canonical path ownership, mechanical-file exemptions, Wave-0/1 tracer invariants, Pilot-First fanout holds, and fail-closed compile errors.
- Cryptographic artifact receipts and a claim ledger: workers declare files/checks/claims, the enrolled host re-reads bytes on disk, and the server computes verdicts after stripping worker authority fields.
- Optional `VKirill/bb` (`vk/experimental`) hooks are feature-detected; stock BB `0.52.0` keeps deterministic fallbacks.

| Route | Stages | Code edits | Repo writes | Spec+TDD lock | Can escalate |
|---|---|---|---|---|---|
| `feature` | discovery → spec_adr → wave_dag → plan_critic → tdd_lock → wave_exec → review_fanout → merge_judge | yes | yes | yes | no (terminal route) |
| `fix` | code → stage0_gates → review_fanout → merge_judge | yes | yes | no | yes → `feature` |
| `docs` | markdown_edit → path_verify → review_fanout → merge_judge | no | docs paths only | no | yes → `feature` |
| `research` | grounding → synthesis | no | none | no | yes → `feature` |

### M2: Federated Memory Hub & Project Wiki-Graph

- SQLite memory graph with canonical entities, aliases, edges, episodes, and an FTS5 episode index.
- Git-blob-grounded project wiki pages under `.orchestrator/wiki/**/*.md` with restricted YAML frontmatter, 7-field provenance, git blob SHA grounding, TTL invalidation, supersession, and drift states.
- Deterministic context-pack compiler bounded to `4 500` conservative tokens and `16 384` UTF-8 bytes, with per-slice byte budgets and disclosure tiers `L0`, `L1`, and `L2`.
- Read-time prompt-injection scanning, PII/credential redaction, quarantine of hostile memory entries, and SHA-salted untrusted-memory fences.
- Confined host-side wiki reads/writes: only `.orchestrator/wiki/**/*.md`, maximum 250 files and 262 144 bytes per file, symlink/scope-violation rejection, and atomic temporary-file-plus-rename writes.

### M3: Read-Only AI-PM Room & G1 Discovery Gate

- Read-only product world model backed by `.orchestrator/wiki/PRODUCT-MAP.md`, `ARCHITECTURE.md`, `IN-FLIGHT.md`, and `DECISIONS/*.md`; PM planning writes are confined to `.orchestrator/wiki/` and `.orchestrator/discovery/` artifacts, never arbitrary source files.
- Grounding waterfall: optional RepoWise/GitNexus MCP probe → host-detected `ast-grep` availability → deterministic filesystem fallback; `no-workspace` is reported when no target workspace can be resolved.
- Brownfield analysis reports overlapping product-map features, active DAG/in-flight path collisions, and slop-free-zone hits; greenfield mode can seed the initial world model and requires a Wave-0 walking skeleton.
- A/B/C discovery briefs carry appetite, No-Gos, rollback strategy, trade-offs, optional HTML screen sketches, authority-field stripping, deterministic brief SHAs, and owner-only G1 approval.
- Successful G1 approval creates the DAG handoff run, records an in-flight lock, updates `.orchestrator/wiki/IN-FLIGHT.md` when a workspace is bound, emits a `::graph-orch{...}` directive, and publishes realtime refresh events on channel `graph-orchestrator`.
- Resilient settings and composer preferences use per-field validation so one corrupt KV field falls back without discarding valid sibling fields.

### M4: Stratified Product Council, Bitemporal Memory Hardening, Executable Spec/ADR, SMART Fork-and-Diff, Agentproof DFA & TDD Fail-First Lock

- Append-only bitemporal memory hardening: edge/wiki validity and transaction-time columns, evidence relations, tombstoned wiki retractions with non-revival admission, append-only `memory_dead_ends` plus FTS5, and SQL-pushed `asOfValidMs`/`asOfTxMs` filters before `LIMIT`.
- Stratified Product Council persistence for 5–20 supplied proposer outputs with configured proposer components spanning at least two provider families, Stage-2 `Response A..T` anonymization, Borda/average-rank aggregation, Weaver Top-K selection, a generated Chairman `S1 ⊆ S2 ⊆ S3` ladder (G2 validates ladder subsets), and content-addressed `llm_prefix_cache` reuse.
- G2 executable spec generation writes `.orchestrator/specs/<runId>/02-spec.md` plus confined ADR Markdown under `.orchestrator/wiki/DECISIONS/`, validates the scope ladder, and stores the canonical contract+document `spec_sha256`.
- G3 SMART DAG mutations (`split`, `select`, `merge`, `add`) produce ActiveGraph-style fork diffs and must pass the Agentproof static `DAG × policy-DFA` before persistence.
- G4 rejects same-model-family criticism, unmapped DAG nodes, excessive estimated LOC per validation promise, and caller-supplied critic findings; the host-side TDD Fail-First lock requires `red_confirmed` before feature execution can unlock.
- The `Spec & Council` tab inspects council, spec, fork, critic, cache, and TDD evidence for the selected run; `GraphOrchDirectiveCard` renders the six-stage handoff pipeline.

### M5: Resilient Wave Executor, Zero-Leak Sandbox, 24/7 Quota Watchdog, Airlock & Living Spec Sync

- `src/modules/execution-pool/` adds the execution control plane: `execDispatchNode` creates server-owned execution leases in `execution_attempts`; worker process launch remains a separate explicit host operation rather than an implicit dispatch side effect.
- M5 owns migration indexes `48..54` for `execution_attempts`, `provider_quarantine`, `spec_delta_proposals`, `node_artifact_consumes`, and their three lookup indexes.
- Pilot-First wave gating blocks non-pilot fanout with `pilot_first_barrier_held` until pilot closure is recorded in the pool snapshot; tainted nodes fail closed before capacity checks.
- Capacity is split between worker `seats` and review slots: `activeSeats` counts running attempts (default cap `maxConcurrentWorkers = 4`), while `activeReviewSlots` counts distinct completed nodes that still lack a verified non-superseded artifact receipt (default cap `maxActiveReviewSlots = 2`).
- Every attempt receives a cryptographically random 32-lowercase-hex fencing token. Heartbeats and completion updates compare the exact token and use a token-matched SQL update; malformed, mismatched, or stale terminal-token writes are rejected without mutation.
- The pure-JS host adds `runZeroLeakWorker` and `probeWorkerProcess`. `runZeroLeakWorker` uses `execFile(..., { shell: false })`, canonical workspace-root validation, and a clean environment projected from exactly 12 base variables; scoped `ORCH_WORKER_GATEWAY_*` extras are the supported worker-gateway configuration channel.
- The 24/7 watchdog evaluates 90-second heartbeat stalls plus reported `quota_429`, `auth_error`, and `endpoint_down` failures, quarantines the provider group for 15 minutes, records reliability evidence, selects an `AsymmetricUCB` failover candidate, and promotes expired quarantines to `probing` recovery on a subsequent dispatch or watchdog tick.
- `Airlock` (`arXiv:2611.06727`) uses `node_artifact_consumes` producer→consumer provenance edges to quarantine only the alert node and transitive forward consumers, preserving disjoint healthy wave slices.
- Workers can submit `SPEC_DELTA_PROPOSAL` records (`path_expansion`, `promise_clarification`, `moot_evidence`, `dependency_discovered`). The service accepts only `pm_room` or `human` resolver roles and rejects the literal `worker` role.
- The `Execution Pool` tab in `OrchestratorPage` exposes pool capacity, attempts, provider health, Airlock containment, and the spec-delta inbox with realtime refresh.

### M6: Parallel 4-Ray Cross-Model Review, Verify-the-Finder & 3-Lane Merge Judge

- `src/modules/review-gate/` adds the post-execution review control plane. M6 owns migration indexes `55..58` for `review_cycles`, `review_findings`, `idx_review_cycles_run_node`, and `idx_review_findings_review` within the final append-only `0..63` layout.
- Stage-0 is zero-LLM host evidence: the enrolled host resolves trunk and candidate commits, creates a detached scratch worktree, runs `git merge --no-ff --no-commit`, records conflicts or a merged tree SHA, optionally runs argv-bound build/test/lint/`gitleaks` checks, measures blast radius, detects self-serving test edits, and always attempts scratch-worktree cleanup in `finally`.
- Model-Inversion planning never invokes external model providers. It derives the author model family, assigns critics only from different families across `code`, `security`, `spec_adr`, and conditional `visual_e2e` rays, and rejects submitted findings or verifier metadata when the finder/verifier family matches the author family.
- `Verify-the-Finder` re-reads files in the caller-supplied confined workspace root through the host and requires verbatim evidence near the claimed `file:line`. Pure nits and style-only minors become `suppressed_noise`; missing, fabricated, or mismatched evidence becomes `unverifiable`. The exported fix-loop cap is `MAX_FIX_LOOPS = 2`.
- The merge judge resolves `green_auto`, `yellow_60s_card`, or `red_hard_escalation` from Stage-0, confirmed findings, security severity, risk level, and fix-loop state. It computes a 64-hex `acceptanceKey` over the contract, trunk, candidate tree, and canonical verdict hash.
- Human decisions (`approved`, `returned`, `closed_in_words`) are recorded only for trusted BB client/human/PM callers through a compare-and-set pinned to the exact `acceptanceKey`; stale keys, replayed decisions, agents, and workers fail closed. `trunk-carry` is eligible only for disjoint trunk changes, and human consent never carries.
- The `Review & Merge` tab in `OrchestratorPage` renders the lane banner, Stage-0 receipt, verified findings and noise ratio, and pinned Yellow/Red decision controls with realtime refresh.

### M7: Sleep-Time Skill Distiller, EVOLVE-BLOCK Promotion & Identity-Manifest Pinning

- `src/modules/memory-hub/` now also contains the sleep-time skill-distiller evidence plane. M7 owns migration indexes `59..63` for `distiller_training_events`, `skill_evolution_candidates`, `distiller_regime_runs`, and two lookup/dedupe indexes; the composed database now has 64 append-only migration statements at indexes `0..63`.
- Pass/Fail capture records `run_pass`, `run_fail`, `owner_pushback`, `editorial_correction`, and `review_return` training events. Owner/editorial corrections can preserve a concrete bad/why/good triple; six-hour dedupe buckets prevent duplicate correction rows.
- The deterministic Regimes classifier classifies `skill_gap`, `prompt_ambiguity`, `context_crowding`, `judge_wrong`, `rubric_wrong`, and `env_wall`; the derived `REGIME_TO_SEAMS` router maps only reachable regimes to allowed optimization seams and stops on non-reachable environment walls with `named_wall` evidence instead of inventing a repair.
- Candidate evaluation applies a static secret/injection scan, an Intel-style `2×2` FActScore prune that keeps only novel and holdout-useful claims, the hard `<= 8 000`-character EVOLVE-BLOCK cap, the NAMS grounding/coverage/step gate, and the PlateauOverPromotionGuard noise floor and promotion caps.
- Promotion is splice-only: the host reads and rewrites `.orchestrator/skills/**/*.md` inside exact `<!-- EVOLVE-BLOCK-START -->` / `<!-- EVOLVE-BLOCK-END -->` markers, preserves bytes outside the markers byte-for-byte, rejects symlink/workspace escapes, and verifies supplied identity-manifest SHA-256 pins before mutation.
- The `Sleep Distiller` tab in `OrchestratorPage` renders regime reachability, Pass/Fail and owner-pushback events, bad/why/good editorial triples, candidate promotion/rejection evidence, character budgets, and the latest regime-run wall.

### Unlimited Playbooks, Nocturnal Dreamer & Native BB UX (`v0.4.0–v0.5.0`)

- Autonomous Handoff Driver (`handoffStartPipeline`, `handoffGetStatus`, `handoffListPipelines`, `handoffPauseOrResume`, `handoffSidebarThreadStatuses`) with 5 core work-type graphs (`backend`, `frontend-design`, `content-post` with `AI-Detect`, `marketing-ads`, `research-docs`), live interactive `::graph-orch{run="..."}` chat cards, thread-row badges, and native `bb graph-orchestrator` CLI (`status`, `list`, `inspect`, `pause`, `resume`, `playbooks`, `dream`, `digest`, `lessons`, `night-review`, `m8`, `growth`, `cleanup-worktrees`).
- Native BB Right Sidebar (Project, Work, Models, and Plan tabs) with global `experimental_ProviderModelPicker` across all 14 roles, Pokecut-safe mobile/desktop layout, Morning Digest owner-approval card, and Playbooks Registry card.
- Unlimited Playbooks Registry (7 starter playbooks + YAML export/import + unlimited owner/dreamer playbooks) and Nocturnal Dreamer (`03:00` cron + manual run) scanning live BB threads for pushbacks/golden turns with a bounded `15 approved / 15 rejected` editorial taste window and morning owner-approval digest.

### M8: Open-Ended Creative Portfolio, PROCTOR/QD-Rec Judge, Harness Gene Bank & Delayed-KPI Engine (`v0.6.0`)

- `src/modules/creative-portfolio/` owns migration indexes `77..82` (`m8_goal_contracts`, `m8_portfolio_variants`, `m8_harness_genes`, `m8_kpi_observations` + indexes).
- Pre-flight `Goal Contract & Kill Gates` (wall-clock, A/B sample floor, adoption rate, and token-ROI budget checks), heterogeneous `UCB1` model-subgroup selection, Jacobi-eigensolver `Vendi Score`, `cos > 0.95` clone rejection, Novelty-First k-NN + Chebyshev `MOEA/D` `QD-Rec` ranking.
- `PROCTOR` 5-layer deterministic pre-apply veto (structural bounds, secret scan, No-Go/budget cap, canary checks, `fork-without-merge` sandbox isolation) + 3-band Decision Model confidence routing (`auto_pass | escalate_review | auto_reject`), `Harness Gene Bank` gated by `paired-2σ` (`z >= 1.96`), and `Impatient Bandits` (`6h -> 24h -> 72h -> 30d`) with `P1` Spearman arm-rank surrogate guard (`rho_arm > 0`).

### M9: Controlled Skill/MCP Forge, Human Unblock Cards & 3 Domain Growth Packs (`v0.7.0`)

- `src/modules/growth-packs/` owns migration indexes `83..88` (`m9_forge_artifacts`, `m9_human_unblock_cards`, `m9_growth_evaluations`, `m9_social_topics` + indexes), with the composed append-only database now at `107` migrations (`0..106`), `85` typed RPC endpoints, `26` agent tools, and `13` `bb graph-orchestrator` CLI subcommands.
- Capability Resolver across `MCPHub`, logged-in `browser-automation`, and playbooks; 2-step sandboxed `Skill & MCP Forge` (static secret/gitleaks + anti-bypass scan + automated test verification + explicit 1-click owner activation) and `Human Unblock Cards` (`login_required | captcha | antibot | spend_approval | external_oauth`) surfaced directly in the BB Right Sidebar.
- Three domain Growth Packs: **Website & Landing-Page Pack** (fork-without-merge + mandatory desktop `1440px` & mobile `390px` overflow/error gates + outer-loop A/B winner), **Organic Social Pack** (`Threads`/`Instagram`/`Facebook`, 5–7d reader-reply question graph, 14-day topic dedupe, `15/15` taste readiness, fail-closed `PRODUCT-MAP.md` fact-check), and **Paid Acquisition Pack** (`Yandex Direct`/`Meta Ads`/`Telegram Ads`, epistemic missing-column refusal, `5×` bid/spend circuit breaker auto-opening a Human Unblock Card, guaranteed exploration impression floor, and offline CRM vs bot form-fill detection).

### Night Reviewer Lessons (`v1.8.0`)

- `src/modules/night-reviewer/` owns migration indexes `98..106` (`night_review_nights`, lessons, distinct lesson/run links, merge variants, and per-run evidence hashes). Migration order is append-only; each run's lesson writes and evidence hash commit in one transaction.
- The `night-reviewer-nightly` isolated job runs at `03:30` after the `03:00` dreamer, is gated by `nightlyDistillerEnabled`, uses a 600 second timeout, passes the abort signal into the service, and allows only one running night. A normal night stops starting new runs after 10 new lessons; `--backfill` is the explicit exception.
- Terminal `completed`, `failed`, and `awaiting_human` runs are reviewed only when their evidence hash changes. Runs without real remarks or errors are marked reviewed without a model call; running and paused runs wait.
- `claude-haiku-5-5` (configurable through `nightReviewerModel`) runs through the Claude Code CLI on a connected enrolled host with no tools, strict MCP config, no setting sources, and an empty working directory. If no host passes the login probe, the night is skipped visibly instead of using another provider.
- Lessons are owner-visible evidence summaries only: rejection hides a lesson while keeping it in repeat detection, `relatedTo` groups unconfirmed near-duplicates, and lessons are intentionally not fed into prompts, skills, `RULES.md`, or memory-hub episodes. Each names the earliest stage that prevents the mistake (structure, check or rule) and has a button that opens a ready request in a new chat.
- CLI: `bb graph-orchestrator lessons [--json]` and `bb graph-orchestrator night-review [--run <runId>] [--backfill] [--dry-run]`; RPC: `nightReviewerListLessons`, `nightReviewerGetLastNight`, `nightReviewerHideLesson`, `nightReviewerTakeLesson`, and `nightReviewerRunNight`.

## Runtime Surface

### Typed server RPC (`src/contracts/rpc.ts`, 86 methods)

| Area | Methods |
|---|---|
| DAG engine (8) | `status`, `createRun`, `listRuns`, `getRun`, `rerouteRun`, `compileWaveDag`, `authorizeNode`, `submitArtifactReceipt` |
| Memory hub (6) | `memorySyncWiki`, `memoryListWiki`, `memoryRecordEpisode`, `memorySearch`, `memoryCompileContextPack`, `memoryListDeadEnds` |
| PM room and settings (13) | `pmGetWorldModel`, `pmGroundProject`, `pmSaveDiscoveryDraft`, `pmRequestAbcChoice`, `pmApproveDiscoveryBrief`, `pmListDiscoveryBriefs`, `pmGetComposerPrefs`, `pmSetComposerPrefs`, `settingsGet`, `settingsUpdate`, `pmGetProjectPassport`, `pmOnboardProject`, `pmSaveIdeaOrMilestone` |
| Spec planner (6) | `specRunCouncil`, `specGenerateDoc`, `specForkDag`, `specSubmitCritic`, `specVerifyTddLock`, `specGetRunArtifacts` |
| Execution pool (9) | `execDispatchNode`, `execHeartbeat`, `execWatchdogTick`, `execReportArtifactConsumption`, `execTaintContainment`, `execSubmitSpecDelta`, `execResolveSpecDelta`, `execGetPoolStatus`, `execSpawnRoleThread` |
| Review gate (7) | `reviewRunStage0`, `reviewPlanModelInversion`, `reviewSubmitFindings`, `reviewVerifyFindings`, `reviewComputeVerdict`, `reviewSubmitHumanDecision`, `reviewGetRunCycles` |
| Sleep distiller (5) | `distillerRecordEvent`, `distillerEvaluateCandidate`, `distillerRunCycle`, `distillerVerifyIdentityManifest`, `distillerGetOverview` |
| Handoff driver (5) | `handoffStartPipeline`, `handoffGetStatus`, `handoffListPipelines`, `handoffPauseOrResume`, `handoffSidebarThreadStatuses` |
| Playbooks and dreamer (7) | `playbookList`, `playbookUpsert`, `playbookSetStatus`, `dreamerRunNow`, `dreamerGetDigest`, `dreamerDecideProposal`, `dreamerListTaste` |
| Night reviewer (4) | `nightReviewerListLessons`, `nightReviewerGetLastNight`, `nightReviewerHideLesson`, `nightReviewerRunNight` |
| M8 portfolio (6) | `m8CreateGoalContract`, `m8EvaluatePortfolio`, `m8RunProctorAndJudge`, `m8RegisterHarnessGene`, `m8RecordDelayedKpi`, `m8GetOverview` |
| M9 growth packs (9) | `m9ResolveCapability`, `m9ProposeForgeArtifact`, `m9DecideForgeArtifact`, `m9CreateUnblockCard`, `m9ResolveUnblockCard`, `m9EvaluateWebsitePack`, `m9EvaluateSocialPack`, `m9EvaluatePaidAdsPack`, `m9GetOverview` |

### Typed host contract (`src/contracts/host.ts`, 19 methods)

`probe`, `canonicalizePaths`, `verifyArtifactReceipt`, `readWikiDirectory`, `computeGitBlobShas`, `writeWikiPage`, `inspectRepoGrounding`, `writePmPlanningArtifacts`, `writeSpecArtifacts`, `runTddFailFirst`, `runZeroLeakWorker`, `probeWorkerProcess`, `runStage0ScratchMerge`, `verifyFindingEvidence`, `readEvolveBlockSkill`, `writeEvolveBlockSkill`, `computeIdentityManifestSha`, `runNightReviewModel`, `probeNightReviewModel`.

The host bundle is pure JavaScript/TypeScript and imports no `better-sqlite3` code. `host.ts` composes the seven narrow `src/modules/*/server/host.ts` barrels rather than the server-only barrels, preventing native SQLite dependencies from entering `dist/host.js`.

### Registered agent tools (26)

| Tool | Purpose |
|---|---|
| `graph_orchestrator_dag_status` | Inspect one DAG run, or list runs with the active run count. |
| `graph_orchestrator_submit_receipt` | Submit an artifact receipt for server-side authority stripping and host/disk verification. |
| `graph_orchestrator_memory_context` | Compile a bounded, injection-fenced memory context pack for an orchestrator node. |
| `graph_orchestrator_memory_search` | Search memory episodes, wiki pages, and canonical entities. |
| `graph_orchestrator_pm_ground` | Ground a project repository through the M3 grounding waterfall. |
| `graph_orchestrator_pm_propose_brief` | Create/update a discovery brief draft; optional `promptOwner` requests the owner A/B/C interaction but never self-approves G1. |
| `graph_orchestrator_pm_passport` | Inspect the persisted project passport, onboarding state, and product-map grounding summary. |
| `graph_orchestrator_pm_onboard` | Create or update the project passport during guided owner onboarding. |
| `graph_orchestrator_pm_save_idea` | Save a promising unselected idea or milestone into the confined orchestrator wiki. |
| `graph_orchestrator_spec_council` | Run/persist a stratified product council or generate the G2 executable spec and ADR artifacts. |
| `graph_orchestrator_spec_verify` | Fork a SMART wave DAG, submit the G4 plan critic, verify the TDD fail-first lock, or inspect run artifacts. |
| `graph_orchestrator_exec_dispatch` | Dispatch one wave DAG node into the execution pool with Pilot-First gating, fencing-token issuance, and provider selection. |
| `graph_orchestrator_exec_watchdog` | Run one execution watchdog tick for stalled or quota-failed workers and provider quarantine failover. |
| `graph_orchestrator_spawn_role` | Spawn one specialist role thread through the execution-pool control plane. |
| `graph_orchestrator_handoff_start` | Start a handoff pipeline for a feature, fix, docs, research, content, or marketing work type. |
| `graph_orchestrator_handoff_status` | Inspect one handoff pipeline or list current pipeline states and stage progress. |
| `graph_orchestrator_review_stage0` | Run zero-LLM Stage-0 scratch-merge verification for one executed wave DAG node and persist its review cycle. |
| `graph_orchestrator_review_verdict` | Compile the 3-Lane Merge Judge verdict and cryptographic acceptance key for a persisted review cycle. |
| `graph_orchestrator_distiller_record_event` | Capture one Pass/Fail, owner-pushback, editorial-correction, or review-return training event with six-hour dedupe. |
| `graph_orchestrator_distiller_run_cycle` | Aggregate the failure-regime histogram, select the next reachable regime/seam, and persist one regime-run record. |
| `graph_orchestrator_playbook_list` | List owner, starter, and dreamer playbooks with their activation state. |
| `graph_orchestrator_dreamer_digest` | Inspect the latest nocturnal-dreamer digest and bounded editorial taste exemplars. |
| `graph_orchestrator_m8_portfolio` | Create or evaluate creative-portfolio variants, harness genes, and PROCTOR/QD-Rec decisions. |
| `graph_orchestrator_m8_kpi` | Record delayed KPI observations used by the impatient-bandit evaluation loop. |
| `graph_orchestrator_m9_resolve_capability` | Resolve whether a needed capability is available through MCPHub, browser automation, or a playbook. |
| `graph_orchestrator_m9_unblock_card` | Create or resolve a Human Unblock Card for login, CAPTCHA, anti-bot, OAuth, or spend approval. |

### BB UI surfaces (`app.tsx`, 5 surfaces)

| BB surface | Id / component | What it renders |
|---|---|---|
| `navPanel` | `graph-orchestrator` / `OrchestratorPage` | Main Graph Orchestrator page with seven tabs: `runs` (Runs & Routes), `pm-room` (PM Room & Inbox), `spec-planner` (Spec & Council), `execution-pool` (Execution Pool), `review-gate` (Review & Merge), `memory` (Wiki-Graph & Memory), and `distiller` (Sleep Distiller). `usePendingDecisionsBadge` shows pending G1 decisions. |
| `composer.customize` | `graph-orchestrator-composer`, action `pm-controls` / `PmComposerControls` | Thread and new-thread composer controls for PM participation, route override, quality loop, and appetite preset. |
| `messageDirective` | `graph-orch` / `GraphOrchDirectiveCard` | Six-stage live handoff card for `::graph-orch{run="..." brief="..." quality="..."}` messages: Discovery G1, Spec & Council G2, SMART/DFA G3, Plan Critic G4, TDD Lock, Execution. |
| `pendingInteraction` | `pm-discovery-choice` / `PmAbcInteractionForm` | Owner A/B/C discovery-choice interaction used before G1 approval. |
| `settingsSection` | `graph-orchestrator-settings` / `OrchestratorSettingsSection` | Settings editor with `roles`, `quality`, `memory`, and `bb-core` tabs. |

## Configuration, Secrets, and Logging

| Name | Values / default | Effect |
|---|---|---|
| `GRAPH_ORCHESTRATOR_LOG_LEVEL` | `debug`, `info`, `warn`, `error` | Overrides `LOG_LEVEL`; without either variable, `NODE_ENV=production` defaults to `info`, otherwise `debug`. |
| `GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST` | `1`/`true` or `0`/`false` | Allows or forbids in-process `hostId: "local"` host fallback. Outside production, an unset or unrecognized value enables fallback under `NODE_ENV=test` or a non-empty `VITEST`; the execution-pool, review-gate, and distiller host clients are fail-closed in `NODE_ENV=production` before those test fallbacks. Live deployments must use an enrolled BB host unless explicitly opted in. |
| `GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST_FALLBACK` | `1`/`true` or `0`/`false` | Secondary fallback consulted by the execution-pool, review-gate, and distiller host clients when `GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST` is unset or unrecognized. Pre-M5 module host clients do not read this variable. |

The structured logger recursively redacts values whose keys match `/token|key|secret|password|authorization/i`, except these exact non-sensitive identifier keys (matched case-insensitively): `threadKey`, `collisionKey`, `primaryKey`, `cacheKey`, `sortKey`, `groupKey`, `idempotencyKey`, `entityKey`, `projectKey`, `pageKey`, `aliasKey`, `settingKey`, and `composerKey`.

Default env-catalog binding **names** configured in settings are `MCP_MESH_TOKEN`, `NVIDIA_NIM_API_KEY`, and `OPENROUTER_API_KEY`. Only names are stored in settings; no credential values belong in this repository, docs, logs, or plugin state.

Settings use these `bb.storage.kv` keys: `settings:v1`, `composer:default:v1`, and `composer:thread:<threadId>`. Thread-scoped composer preference writes are also mirrored into thread plugin metadata as `{ composerPrefs: prefs }`. The `settings:v1` field `nightReviewerModel` defaults to `claude-haiku-5-5`; the existing `nightlyDistillerEnabled` switch also gates the night reviewer.

## Architecture & Operations Guides

- **AI Factory Project Manifests:** [`.ai-factory/DESCRIPTION.md`](.ai-factory/DESCRIPTION.md), [`.ai-factory/ARCHITECTURE.md`](.ai-factory/ARCHITECTURE.md), [`.ai-factory/ROADMAP.md`](.ai-factory/ROADMAP.md), and [`.ai-factory/rules/base.md`](.ai-factory/rules/base.md).
- **M1 Operations Guide:** [`docs/m1-dag-engine-and-vk-bridge.md`](docs/m1-dag-engine-and-vk-bridge.md) (SQLite ownership vs host filesystem truth, route matrix, Wave DAG error taxonomy, receipt/claim verification, VK fallback matrix, logging).
- **M2/M3 Operations Guide:** [`docs/m2-m3-memory-hub-and-pm-room.md`](docs/m2-m3-memory-hub-and-pm-room.md) (wiki provenance and drift, memory schema and context budgets, injection fences, grounding waterfall, G1 codes, artifact confinement, settings/KV keys).
- **M4 Operations Guide:** [`docs/m4-spec-planner-and-product-council.md`](docs/m4-spec-planner-and-product-council.md) (bitemporal memory hardening, Product Council, executable spec/ADR generation, SMART fork diffs, Agentproof DFA, G4 critic, TDD fail-first lock, and M4 runtime inventory).
- **M5 Operations Guide:** [`docs/m5-execution-pool-and-airlock.md`](docs/m5-execution-pool-and-airlock.md) (Pilot-First scheduling, fencing tokens, Zero-Leak host isolation, watchdog failover, Airlock selective taint containment, spec-delta lifecycle, schema, RPC/host/tool/UI reference).
- **M6 Operations Guide:** [`docs/m6-review-gate-and-merge-judge.md`](docs/m6-review-gate-and-merge-judge.md) (Stage-0 scratch-merge, Model-Inversion 4-Ray review, Verify-the-Finder noise suppression, 3-Lane Merge Judge, acceptance-key CAS, trunk-carry, schema, RPC/host/tool/UI reference).
- **M7 Operations Guide:** [`docs/m7-sleep-distiller.md`](docs/m7-sleep-distiller.md) (Pass/Fail capture, owner editorial triples, six-hour dedupe, Regimes routing, NAMS withheld, plateau guard, Intel `2×2` FActScore pruning, EVOLVE-BLOCK splicing, identity-manifest SHA pinning, schema, RPC/host/tool/UI reference).
- **Target System Blueprint (RU):** [`docs/pm-orchestrator-architecture.md`](docs/pm-orchestrator-architecture.md)
- **Industry Research Dossiers (RU):** [`docs/ai-engineer-20-talks-research.md`](docs/ai-engineer-20-talks-research.md), [`docs/youtube-specialists-landscape.md`](docs/youtube-specialists-landscape.md), and [`docs/vision.md`](docs/vision.md)
- **Quarantined Reference Archive:** [`reference/README.md`](reference/README.md) (`reference/sma/` and `reference/sma-analysis/` are read-only architectural references excluded from TypeScript compilation, ESLint, Vitest, and `bb plugin build`).

## Local Verification

```bash
npm run typecheck
npm test
npm run build
```

Before releasing to the live BB hub, push to GitHub and run `test-bench .` across clean-slate Linux (`ovh-ci`), macOS (`mini-ci`), and Windows (`win-ci`) benches.
