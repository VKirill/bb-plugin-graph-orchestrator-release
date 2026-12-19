---
title: "M5: Resilient Wave Executor, Zero-Leak Sandbox, 24/7 Quota Watchdog, Airlock & Living Spec Sync"
status: active
owner: VKirill
updated: 2026-12-19
tags: [execution-pool, airlock, zero-leak, watchdog, spec-delta, operations]
---

# M5: Resilient Wave Executor, Zero-Leak Sandbox, 24/7 Quota Watchdog, Airlock & Living Spec Sync

[← M4 Operations Guide](m4-spec-planner-and-product-council.md) · [Back to README](../README.md)

Operational reference for the shipped M5 implementation. Every path, table, migration index, RPC method, host method, tool name, UI label, limit, status, and edge note in this document is checked against the live codebase. For the M4 planning gates that precede execution, see [m4-spec-planner-and-product-council.md](m4-spec-planner-and-product-council.md). For the pattern-level module boundaries, see [.ai-factory/ARCHITECTURE.md](../.ai-factory/ARCHITECTURE.md).

## 1. Overview and Runtime Boundary

M5 adds `src/modules/execution-pool/`, a server-owned execution control plane with pure domain models, SQLite persistence, typed RPC/tool handlers, a pure-JS host process runner, and an `Execution Pool` tab. The runtime split remains unchanged:

```mermaid
flowchart LR
    subgraph UI["app.tsx (BB UI)"]
        TAB[Execution Pool tab]
    end
    subgraph Server["server.ts (hub)"]
        RPC[38-method RPC contract]
        TOOL[10 agent tools]
        SVC[ExecutionPoolService]
        SQL[(plugin data.db)]
    end
    subgraph Host["host.ts (target machine)"]
        ZLW[runZeroLeakWorker]
        PROBE[probeWorkerProcess]
        PROC[argv subprocess, shell:false]
    end
    TAB --> RPC
    TOOL --> SVC
    RPC --> SVC
    SVC --> SQL
    SVC --> ZLW
    SVC --> PROBE
    ZLW --> PROC
```

> [!IMPORTANT] Control-plane boundary
> `execDispatchNode` creates an execution lease row and fencing token. It does **not** call a model provider, implicitly spawn a worker process, authorize a DAG node, submit an artifact receipt, or perform the M6 review/merge verdict. `runZeroLeakWorker` is an explicit host primitive. The watchdog selects a failover provider group, but creating any replacement attempt remains a separate dispatch decision. Resolving a spec delta as `accepted_recompiled` records lifecycle evidence; it does not itself mutate or regenerate the spec.

The execution service trusts caller-supplied `nodeId` and `waveIndex` values beyond checking that `runId` exists. Operators and tools must bind dispatches to nodes emitted by `compileWaveDag`; the M5 ledger does not independently prove compiled-DAG membership.

## 2. Execution Lifecycle at a Glance

```mermaid
sequenceDiagram
    participant Op as Operator / agent tool
    participant RPC as exec* RPC
    participant DB as SQLite execution ledger
    participant Host as Enrolled host
    participant PM as pm_room / human

    Op->>RPC: execDispatchNode(runId,nodeId,...)
    RPC->>DB: insert execution_attempts + fencing token
    Op->>Host: runZeroLeakWorker(argv,workspaceRoot)
    Host-->>Op: bounded process result + exposedEnvKeys
    Op->>RPC: execHeartbeat(attemptId,fencingToken,...)
    RPC->>DB: token-matched compare-and-update
    Op->>RPC: execReportArtifactConsumption(...)
    RPC->>DB: insert node_artifact_consumes edge
    Op->>RPC: execTaintContainment(alertNodeId)
    RPC->>DB: forward BFS + quarantine tainted active attempts
    Op->>RPC: execWatchdogTick(runId)
    RPC->>DB: quarantine provider + mark stalled/failover
    Op->>RPC: execSubmitSpecDelta(...)
    RPC->>DB: insert pending proposal
    PM->>RPC: execResolveSpecDelta(...)
    RPC->>DB: one-shot pending -> accepted_recompiled/rejected
```

## 3. Pilot-First Scheduling, Capacity, and Fencing Tokens

### 3.1 Scheduler limits

Defaults are defined in `src/modules/execution-pool/models/pool-scheduler.ts` and validated by `poolSchedulerLimitsSchema` in `src/contracts/execution-schemas.ts`:

| Field | Default | Schema range | Meaning |
|---|---:|---:|---|
| `maxConcurrentWorkers` | `4` | integer `1..32` | Maximum simultaneous worker seats. |
| `maxActiveReviewSlots` | `2` | integer `1..8` | Maximum completed nodes waiting for verified review evidence. |
| `stallTimeoutMs` | `90000` | integer `1000..600000` | Heartbeat silence required before a running attempt is stalled. |
| `providerQuarantineMs` | `900000` | integer `1000..3600000` | Provider-group quarantine duration: 15 minutes by default. |
| `pilotFirstRequired` | `true` | boolean | Whether non-pilot fanout waits for pilot closure. |

Scheduler limits are server-authoritative. `createExecutionPoolService` accepts constructor-time `defaultLimits` for trusted composition and deterministic tests; `registerPluginServer(bb, { nowFn, defaultLimits })` forwards those composition options. Legacy optional `limits` fields on `execDispatchNode`, `execWatchdogTick`, and `execGetPoolStatus` are schema-tolerated for compatibility but ignored by the service, and both execution agent tools omit override fields from their accepted input schemas.

### 3.2 `seats` vs `busy` review slots

The two capacities are deliberately different measurements:

- `activeSeats` counts `execution_attempts` rows for the run whose status is exactly `running`.
- `activeReviewSlots` considers only the latest attempt per node and counts it when that latest attempt is `completed`, the DAG node is not already `file_closed`, and there is no non-superseded verified file-closing artifact receipt. A superseded verified file-closing receipt created at or after that attempt's completion also proves that the completion belonged to the older contract and must not jam current review capacity.

Thus a worker releases its worker seat when it completes, but the node can continue occupying review capacity until the M1 artifact-receipt chain verifies it. New dispatches are rejected with `review_slots_throttled` once the count reaches `maxActiveReviewSlots = 2`, even when worker seats are open.

### 3.3 Pilot-First wave gating

`evaluateDispatchEligibility` applies checks in this exact order:

1. `node_tainted_quarantined` when the target node has durable Airlock taint evidence.
2. `pilot_first_barrier_held` when Pilot-First is enabled and either no pilot exists for the exact `(runId, waveIndex)` yet while the target is not the first pilot, or the wave pilot is known and unclosed while the target is not that pilot.
3. `worker_seats_exhausted` when `activeSeats >= maxConcurrentWorkers`.
4. `review_slots_throttled` when `activeReviewSlots >= maxActiveReviewSlots`.
5. `dispatch_allowed` otherwise.

Dispatch authority is derived on the server. When compiled `dag_waves`/`dag_nodes` rows exist, the node must belong to the requested wave or dispatch fails closed with `node_not_in_compiled_dag`, and `dag_waves.pilot_node_id` is the only pilot authority. In minimal ledger-only runs without compiled rows, the first pilot attempt for the exact `(runId, waveIndex)` becomes authoritative; a second node claiming `isPilot` fails with `pilot_already_assigned`. Legacy caller-supplied `pilotNodeId`, `pilotClosed`, and `activeReviewSlots` fields are ignored. `pilotClosed` is true only when the latest attempt of that wave's pilot on the same wave is `completed` and the pilot node is not Airlock-tainted. `getPoolSnapshot` reports the pilot state for the highest wave index present in compiled waves or attempts, so a completed Wave-0 pilot never opens Wave-1 fanout.

### 3.4 Cryptographic fencing-token compare-and-update

Every inserted attempt receives `randomBytes(16).toString("hex")`: exactly 32 lowercase hexadecimal characters. `execHeartbeat` never trusts a worker status message without the exact token:

- `verifyFencingTokenMatch` first enforces the 32-lowercase-hex shape and then compares characters without early exit.
- Inserting a replacement attempt atomically marks any active older attempt for the same `(runId, nodeId)` as `failover` with termination reason `superseded_by_new_attempt` inside the same immediate transaction.
- The SQLite transaction re-reads the row, rejects terminal attempts, requires the attempt to be the highest `attempt_number` for its node, accepts heartbeat renewal only from `running`, and permits worker-selected terminal transition only to `completed` or `failed`.
- A wrong or malformed token returns `fencing_token_mismatch` and leaves status, heartbeat, and termination fields unchanged.
- A correct token on an already terminal attempt returns `attempt_already_terminal`; a token behind the newest attempt returns `fencing_token_superseded` when the row is not already terminal.
- `nextStatus: "queued"` and privileged statuses such as `stalled`, `failover`, or `quarantined_taint` are rejected fail-closed as `invalid_status_transition`.
- Successful renewal returns `heartbeat_renewed`; successful terminal mutation returns `status_updated`.

Attempt statuses are `queued`, `running`, `stalled`, `failover`, `completed`, `failed`, `moot`, and `quarantined_taint`. New dispatches currently start as `running`; `queued` remains part of the contract and Airlock update set. The repository treats `completed`, `failed`, `moot`, `quarantined_taint`, `stalled`, and `failover` as terminal for heartbeat mutation.

## 4. Pure-JS Host Isolation and the Zero-Leak Sandbox

### 4.1 Host bundle boundary

`host.ts` composes five host-safe barrels, including `src/modules/execution-pool/server/host.ts`. That barrel exports only host handlers and pure process repositories; SQLite access remains behind `src/modules/execution-pool/server/index.ts`. The M5 end-to-end test asserts that `dist/host.js` contains zero occurrences of `better-sqlite3` when the bundle exists.

### 4.2 Exact clean-environment projection

`runZeroLeakWorker` does not inherit the host ambient environment. `projectZeroLeakEnv` copies only these 12 base variables when they exist:

```text
PATH
HOME
USER
SHELL
LANG
LC_ALL
TZ
TMPDIR
TERM
NODE_ENV
CI
GIT_TERMINAL_PROMPT
```

All other ambient variables, including `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GITHUB_TOKEN`, `AWS_SECRET_ACCESS_KEY`, cookies, private keys, and unknown custom values, are stripped by omission.

`extraSafeEnv` is the controlled exception channel:

- Every explicit key must use conventional environment-key characters (`[A-Za-z_][A-Za-z0-9_]*`) and contain no `=` or NUL.
- Only keys beginning with `ORCH_WORKER_GATEWAY_` are admitted as the scoped worker-gateway configuration channel, including names such as `ORCH_WORKER_GATEWAY_URL` or `ORCH_WORKER_GATEWAY_API_KEY`.
- Non-gateway override keys are always rejected, including `PATH`, `NODE_OPTIONS`, `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`, custom secret-looking keys, and apparently harmless custom keys.
- Explicit extras therefore cannot replace any inherited base allowlist value; the base `PATH` visible to the child always comes from the projected host allowlist, never from `extraSafeEnv`.
- Rejected explicit keys and non-allowlisted ambient keys are tracked internally as stripped keys; the host response exposes only `exposedEnvKeys`, never secret values.

The returned `exposedEnvKeys` list is sorted and contains key names only. It is audit evidence for what the child could see, not a dump of the child environment.

### 4.3 Process execution and probing

`runZeroLeakWorker` behavior is implemented in `src/modules/execution-pool/server/repositories/execution-host-repo.ts`:

- `workspaceRoot` must exist, be a directory, and survive `realpathSync.native` canonicalization; otherwise the call throws a scope-violation error before spawning.
- The first `argv` element is the executable and the remaining elements are argv; execution uses `execFile(..., { shell: false, windowsHide: true })`.
- There is no shell interpolation, no shell command string, and no implicit shell metacharacter expansion.
- `timeoutMs` defaults to `30000` and is schema-bounded to `100..120000` ms.
- `maxBuffer` is 256 KiB; `stdoutSnippet` and `stderrSnippet` are bounded to 2 000 characters each.
- The output contract is `launched`, `exitCode`, `timedOut`, `durationMs`, `exposedEnvKeys`, `stdoutSnippet`, and `stderrSnippet`.

`probeWorkerProcess` accepts a positive integer `pid` and uses `process.kill(pid, 0)`. `EPERM` is treated as alive because the process exists but the caller lacks permission; `ESRCH` and unexpected errors return `alive: false` after logging the unexpected category. No termination signal is sent.

These are explicit host primitives. M5 does not expose `runZeroLeakWorker` or `probeWorkerProcess` as separate `exec*` server RPC methods; the server service wraps them for host-client callers, while the public server RPC surface remains the eight methods listed in Section 9.1.

Zero-Leak execution is not an operating-system filesystem sandbox. Canonicalizing `workspaceRoot` and setting it as `cwd` does not prevent a malicious argv program from reading or writing elsewhere with the host process's OS permissions. The M5 boundary removes shell interpolation and ambient-secret inheritance; enrolled-host trust, argv review, and ordinary OS/workspace permissions remain necessary.

## 5. 24/7 Quota Watchdog, Provider Quarantine, and `AsymmetricUCB` Failover

### 5.1 Tick-driven operation

`execWatchdogTick` evaluates the current ledger when called through RPC, through the `graph_orchestrator_exec_watchdog` agent tool, or from the `Watchdog Tick` button in the UI. The tick always uses authoritative server time from `nowFn()` and constructor-configured server limits. Legacy caller-supplied `nowMs` and `limits` fields are ignored by the service and omitted from the agent-tool schema, so callers cannot release quarantine early or shorten stall/quarantine windows. M5 does not register an autonomous background schedule for this loop in `server.ts`; the shipped primitive is the deterministic tick. Operators that want continuous 24/7 coverage must invoke the tool/RPC from their orchestration loop.

Only attempts still in `running` status are evaluated. An attempt is quarantined when either:

- `nowMs - lastHeartbeatAt >= stallTimeoutMs` (90 seconds by default), or
- the caller supplies a matching entry in `reportedFailures` with reason `quota_429`, `auth_error`, `endpoint_down`, or `stall_90s`.

Healthy running attempts receive action `renew_lease` with probe state `alive_progressing`; the tick does not mutate their heartbeat timestamp.

### 5.2 Quarantine and attempt transition

A failing attempt receives action `quarantine_and_failover`:

| Failure source | `probeState` | Attempt status after persistence | Provider effect |
|---|---|---|---|
| heartbeat silence | `stalled_90s` | `stalled` | provider group quarantined for 15 minutes by default |
| reported `quota_429` | `quota_exhausted` | `failover` | provider group quarantined for 15 minutes by default |
| reported `auth_error` or `endpoint_down` | `process_gone` | `failover` | provider group quarantined for 15 minutes by default |
| reported `stall_90s` | `process_gone` | `failover` | provider group quarantined for 15 minutes by default |

Only an inferred heartbeat stall uses probe state `stalled_90s`; an explicitly reported `stall_90s` follows the same `process_gone` mapping as the other non-quota reports because the evaluator distinguishes explicit reports only for `quota_429`.

Each watchdog evaluation uses two passes: first it classifies every running attempt and collects the complete set of provider groups failing in that tick, then it selects each failover target while excluding that complete set. If `alpha` and `beta` fail simultaneously, neither can be selected as the other's failover target. Expired-quarantine promotions and every `quarantine_and_failover` attempt/provider update are persisted in one immediate SQLite transaction by `applyWatchdogTickAtomically`. Each quarantined provider row records `state = 'quarantined'`, the failure reason, an incremented `recent_failed` count, `quarantined_until`, and `updated_at`.

Provider reliability is also updated by terminal heartbeats:

- `completed` increments `recent_delivered`. If the provider is not actively quarantined, it also clears quarantine metadata and marks the provider `healthy`; if `quarantined_until` is still in the future, the completion preserves `state = 'quarantined'`, `failure_reason`, and `quarantined_until` instead of releasing the quarantine early.
- `failed` increments `recent_failed` but does not by itself impose the 15-minute quarantine; watchdog evidence does that.
- Other terminal statuses do not increment either reliability counter.

### 5.3 `ShinkaEvolve`-style `AsymmetricUCB` selection

Provider selection is implemented by `selectAsymmetricUcbProvider` in `src/modules/execution-pool/models/watchdog-failover.ts`. For each candidate:

```text
total             = recentDelivered + recentFailed
empiricalRate     = (recentDelivered + 1) / (total + 2)
asymmetricPenalty = -0.25 * (recentFailed / (total + 1))
explorationBonus  = 0.5 * sqrt(log(totalPoolTrials + 2) / (total + 1))
score             = empiricalRate + asymmetricPenalty + explorationBonus
```

`totalPoolTrials` is the sum of delivered and failed evidence across all candidates. Actively quarantined or explicitly excluded groups are ineligible. Higher score wins; exact score ties sort by provider-group name for determinism.

An explicit dispatch `providerGroup` bypasses UCB scoring but not the active-quarantine check. When `providerGroup` is omitted, `candidateProviders` restricts the scored pool; when both are omitted, every provider row is a candidate. Because a fresh database starts with no provider rows, the first successful automatic selection needs seeded `candidateProviders` or an explicit `providerGroup`; otherwise dispatch returns `no_healthy_provider`.

When a quarantine deadline has passed, the next dispatch or watchdog tick transitions that group from `quarantined` to `probing` and clears `quarantined_until`; time alone does not mutate SQLite in the background. A probing group is eligible again, so a small amount of new traffic can test recovery. If it fails again, a later watchdog tick can quarantine it again. The failover choice returned in `failoverProviderGroup` is evidence for the next dispatch decision; the watchdog does not automatically insert a replacement attempt.

## 6. `Airlock` Selective Forward Taint Containment

`Airlock` (`arXiv:2611.06727`) containment is implemented over the `node_artifact_consumes` provenance table. `execReportArtifactConsumption` records a caller-reported edge:

```text
producerNodeId --artifactSha--> consumerNodeId
```

`execTaintContainment` then:

1. Loads every recorded consumption edge for the run.
2. Builds a producer→consumer adjacency map.
3. Runs forward breadth-first search from `alertNodeId`, including the alert node itself.
4. Returns deterministic sorted `quarantinedNodeIds`, `preservedHealthyNodeIds`, and `taintedEdges`.
5. Updates active (`queued` or `running`) attempts belonging to quarantined nodes to `quarantined_taint` and, inside the same immediate transaction, inserts durable node-level sentinel rows keyed by producer `__airlock_taint__` for every quarantined node.
6. Publishes `exec.airlock.contained` on channel `graph-orchestrator`.

Airlock leaves disjoint nodes outside the forward closure untouched; they remain subject to their own attempt status, capacity, Pilot-First, and provider gates. In the composed end-to-end proof, `node-pilot -> node-B` taints `node-pilot` and `node-B` while disjoint `node-C` stays `running`.

Operational consequences:

- The alert node is included in quarantine even if it has no outgoing edge.
- When `waveNodeIds` is omitted, the service uses the sorted union of nodes that have execution attempts plus the alert node. `preservedHealthyNodeIds` means "outside the forward taint closure"; the pure containment function does not inspect whether those nodes currently have healthy attempt statuses.
- Cycles are safe because each node is visited once.
- Completed, failed, moot, stalled, failover, and already quarantined attempts are not rewritten by the Airlock SQL update, but the durable sentinel row still taints their node. A never-dispatched forward consumer is therefore also blocked fail-closed when dispatch is first attempted.
- Sentinel rows are internal taint evidence, not provenance UI edges: `listArtifactConsumptions` filters producer `__airlock_taint__`, so BFS input, the UI, and `artifactEdges` remain clean.
- The artifact SHA is provenance evidence supplied by the reporter. M5 does not independently re-hash the artifact inside `execReportArtifactConsumption`; artifact byte verification remains the M1 receipt/host boundary.
- Tainted nodes fail later dispatch closed with `node_tainted_quarantined` before Pilot-First, seat, or review-slot checks.

## 7. `SPEC_DELTA_PROPOSAL` Living-Spec Lifecycle

### 7.1 Kinds and validation

Workers file proposals through `execSubmitSpecDelta`. `validateSpecDeltaProposal` in `src/modules/execution-pool/models/airlock-taint.ts` validates the exact patch shape before SQLite insertion:

| `deltaKind` | Required patch shape | Additional validation |
|---|---|---|
| `path_expansion` | `addedPaths`: non-empty array of strings | Every path must be relative and must not contain NUL, an absolute prefix, a Windows drive prefix, `..`, or a `.git` segment. |
| `promise_clarification` | `updatedPromises`: non-empty array of non-empty strings | None beyond shape validation. |
| `moot_evidence` | `checkCommand`: non-empty string or non-empty array of non-empty strings; `verifiedExitCode: 0` | Evidence must already have passed with exit code zero. |
| `dependency_discovered` | `addedDependencies`: non-empty array of non-empty strings | None beyond shape validation. |

The rationale must contain at least 10 characters after removing all whitespace, matching the error text exactly; interior spaces do not count toward the threshold. Invalid submissions return `ok: false` with all validation errors and do not create a database row. Before validation, the service also requires `sourceAttemptId` to exist and belong to the exact submitted `(runId, nodeId)`; cross-run or cross-node bindings return `sourceAttemptId does not belong to the specified runId and nodeId.` and insert nothing.

### 7.2 States and resolver guard

```mermaid
stateDiagram-v2
    [*] --> pending: valid execSubmitSpecDelta
    pending --> accepted_recompiled: pm_room or human resolution
    pending --> rejected: pm_room or human resolution
    accepted_recompiled --> [*]
    rejected --> [*]
```

`execResolveSpecDelta` accepts only resolver role `pm_room` or `human`, and the RPC handler now passes the trusted BB caller context into the service. A BB `client` caller may resolve as either `pm_room` or `human`; a role-aware caller with role `pm_room` or `human` must match the claimed resolver role exactly. Agent, worker, plugin, unknown, or role-less non-client callers are rejected with `resolver_role_forbidden` even when the payload claims `resolverRole: "pm_room"`. Resolution is one-shot and race-safe because the SQL update includes `WHERE proposal_id = ? AND status = 'pending'`; a second resolution returns `proposal_already_resolved` with the current row.

The `Execution Pool` tab resolves inbox entries as `resolverRole: "pm_room"` and `resolvedBy: "pm-ui"` when the operator presses `Accept (PM)` or `Reject (PM)`. `accepted_recompiled` is a lifecycle state meaning the PM accepted the delta for recompilation; M5 does not invoke `specGenerateDoc`, mutate `02-spec.md`, or recompile the wave DAG inside `execResolveSpecDelta`.

The contracts export `specDeltaResolverRoleSchema` with `pm_room`, `human`, and `worker`, but the RPC input itself accepts any non-empty string and the service guard makes the decision together with the trusted caller context. The supplied role value alone is not authority and can never promote an untrusted worker or agent into a resolver.

## 8. SQLite Schema: Migration Indexes `48..54`

`server.ts` appends `EXECUTION_POOL_MIGRATION_STATEMENTS` after the untouched M1-M4 statements. The composed `_bb_migrations` layout is 55 statements at indexes `0..54`. Never edit or reorder shipped statements; BB hashes each statement.

| Shared index | Object | Type | Purpose |
|---:|---|---|---|
| `48` | `execution_attempts` | table | Execution lease ledger, fencing tokens, provider routing, heartbeat and termination state. |
| `49` | `provider_quarantine` | table | Provider health, delivered/failed evidence, failure reason, quarantine deadline. |
| `50` | `spec_delta_proposals` | table | Living-spec proposal inbox and one-shot resolution lifecycle. |
| `51` | `node_artifact_consumes` | table | Producer→consumer artifact provenance edges used by Airlock. |
| `52` | `idx_exec_attempts_run_status` | index | `(run_id, status)` lookups for active attempts and snapshots. |
| `53` | `idx_spec_delta_run_status` | index | `(run_id, status)` lookups for the proposal inbox. |
| `54` | `idx_node_artifact_consumes_run` | index | `(run_id, producer_node_id)` lookups for forward taint traversal. |

### 8.1 `execution_attempts`

Columns: `attempt_id` primary key, `run_id` foreign key to `dag_runs(run_id)` with cascade delete, `node_id`, `wave_index`, `attempt_number`, `fencing_token`, `is_pilot`, `provider_group`, `model_id`, `worktree_path`, `branch_name`, `base_sha`, `status`, `last_heartbeat_at`, `started_at`, `ended_at`, and `termination_reason`. `UNIQUE(run_id, node_id, attempt_number)` makes retry sequence numbers race-safe inside the insertion transaction.

### 8.2 `provider_quarantine`

Columns: `provider_group` primary key, `state`, `failure_reason`, `recent_delivered`, `recent_failed`, `quarantined_until`, and `updated_at`. States are `healthy`, `quarantined`, and `probing`; failure reasons are `quota_429`, `stall_90s`, `auth_error`, and `endpoint_down`.

### 8.3 `spec_delta_proposals`

Columns: `proposal_id` primary key, `run_id` foreign key with cascade delete, `source_attempt_id` foreign key to `execution_attempts(attempt_id)` with cascade delete, `node_id`, `base_contract_sha`, `delta_kind`, `rationale`, `patch_json`, `status`, `resolved_by`, `created_at`, and `resolved_at`. Statuses are `pending`, `accepted_recompiled`, and `rejected`.

### 8.4 `node_artifact_consumes`

Columns: `edge_id` primary key, `run_id` foreign key with cascade delete, `consumer_node_id`, `producer_node_id`, `artifact_sha`, and `recorded_at`. `UNIQUE(run_id, consumer_node_id, producer_node_id, artifact_sha)` makes repeated reports idempotent through `INSERT OR IGNORE` followed by row re-read.

## 9. RPC, Host, Tool, UI, and Realtime Inventory

### 9.1 Execution server RPC methods (8)

| Method | Input essentials | Output / important reason codes |
|---|---|---|
| `execDispatchNode` | `runId`, `nodeId`, `waveIndex`, `isPilot`, provider selection, worktree/branch/base SHA, candidates; legacy pilot/review/limit overrides are ignored | Creates one running attempt. Success: `dispatched`; failures include `run_not_found`, `node_not_in_compiled_dag`, `pilot_already_assigned`, `node_tainted_quarantined`, `pilot_first_barrier_held`, `worker_seats_exhausted`, `review_slots_throttled`, `provider_quarantined`, `no_healthy_provider`. |
| `execHeartbeat` | `attemptId`, `fencingToken`, optional worker terminal `nextStatus` (`completed`/`failed`), optional `terminationReason` | Renews heartbeat or mutates status. Success: `heartbeat_renewed`, `status_updated`; failures include `attempt_not_found`, `fencing_token_mismatch`, `attempt_already_terminal`, `fencing_token_superseded`, `invalid_status_transition`. |
| `execWatchdogTick` | `runId`, optional `reportedFailures`; legacy `nowMs` and `limits` are ignored | Uses server clock/limits and returns evaluated count, quarantined providers, promoted probing groups, and per-attempt actions. |
| `execReportArtifactConsumption` | `runId`, `consumerNodeId`, `producerNodeId`, `artifactSha` | Idempotently records and returns a provenance edge. |
| `execTaintContainment` | `runId`, `alertNodeId`, optional `waveNodeIds`, optional `reason` | Returns forward-closure containment plus quarantined attempt ids. |
| `execSubmitSpecDelta` | `runId`, `sourceAttemptId`, `nodeId`, `baseContractSha`, `deltaKind`, `rationale`, `patch` | Validates and inserts a pending proposal; invalid input returns `ok: false` with errors. |
| `execResolveSpecDelta` | `proposalId`, `status`, `resolverRole`, `resolvedBy` | One-shot resolution. Success: `resolved`; failures: `resolver_role_forbidden`, `proposal_not_found`, `proposal_already_resolved`. |
| `execGetPoolStatus` | `runId`; optional caller limits are ignored | Returns server limits, active seats/review slots, latest-wave pilot state, attempts, providers, artifact edges, and spec deltas. |

`providers` is the global `provider_quarantine` table rather than a run-scoped list: provider reliability and quarantine deliberately carry across runs. Attempts, artifact edges, and spec deltas are filtered to the requested `runId`.

### 9.2 Execution host methods (2)

| Method | Input | Output |
|---|---|---|
| `runZeroLeakWorker` | `workspaceRoot`, `argv`, optional `timeoutMs`, optional `extraSafeEnv` | `launched`, `exitCode`, `timedOut`, `durationMs`, `exposedEnvKeys`, `stdoutSnippet`, `stderrSnippet` |
| `probeWorkerProcess` | `pid` | `pid`, `alive` |

### 9.3 Execution agent tools (2)

| Tool | Purpose |
|---|---|
| `graph_orchestrator_exec_dispatch` | JSON-string wrapper around `execDispatchNode` whose strict Zod schema omits pilot-state, review-capacity, and scheduler-limit overrides. |
| `graph_orchestrator_exec_watchdog` | JSON-string wrapper around `execWatchdogTick` whose strict Zod schema omits caller time and scheduler-limit overrides. |

### 9.4 `Execution Pool` UI tab

`OrchestratorPage` now has five internal tabs: `runs`, `pm-room`, `spec-planner`, `execution-pool`, and `memory`. The `execution-pool` tab label is `Execution Pool`; the component is `src/modules/execution-pool/ui/execution-pool-tab.tsx`.

It loads `execGetPoolStatus` for the selected run and renders:

1. `Pool Capacity & Pilot-First` — worker seats, active review slots, pilot state, watchdog limits, and a manual `Watchdog Tick` button.
2. `Execution Attempts` — node, wave, attempt number, first 8 characters of the fencing token, provider/model, status, heartbeat age, and termination evidence.
3. `Provider Quarantine & AsymmetricUCB Health` — state, delivered/failed counters, failure reason, and quarantine countdown.
4. `Airlock Provenance & Selective Containment` — `node_artifact_consumes` edges, quarantined taint, and preserved healthy active slices.
5. `SPEC_DELTA_PROPOSAL Inbox` — pending-first proposal list with `Accept (PM)` and `Reject (PM)` actions.

The tab refreshes silently when a realtime payload on channel `graph-orchestrator` has a matching `runId` and an event kind beginning with `exec.`.

### 9.5 Execution realtime event kinds

| Event kind | Trigger |
|---|---|
| `exec.attempt.dispatched` | A new execution attempt was inserted. |
| `exec.attempt.updated` | A heartbeat reached a terminal realtime-relevant status. |
| `exec.watchdog.quarantined` | A watchdog tick quarantined at least one provider group. |
| `exec.airlock.contained` | Airlock containment was computed and active tainted attempts were quarantined. |
| `exec.spec_delta.proposed` | A valid spec-delta proposal was inserted. |
| `exec.spec_delta.resolved` | A spec-delta proposal was accepted or rejected. |

## 10. Environment, Secrets, and Local-Host Boundary

| Variable | Exact M5 behavior |
|---|---|
| `GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST` | Primary local-host override. `1`/`true` allows in-process `hostId: "local"`; `0`/`false` forbids it. |
| `GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST_FALLBACK` | Secondary override consulted by the execution-pool, review-gate, and distiller host clients when the primary variable is absent or unrecognized. Pre-M5 module host clients do not read it. |
| `NODE_ENV` | When neither override is recognized, `production` makes the execution-pool default fail-closed; outside production, `test` enables local fallback. |
| `VITEST` | When neither override is recognized, a non-empty value enables execution-pool local fallback outside production. |
| `ORCH_WORKER_GATEWAY_*` | Controlled `extraSafeEnv` namespace admitted into Zero-Leak worker child processes. Store actual credentials in approved secret storage and pass only the intended scoped values to the child. |

The production-safe posture is an enrolled BB host id. `hostId: "local"` is a test/development fallback unless explicitly enabled. Credential values must never be written into this repository, docs, logs, SQLite state, or artifacts; env-catalog and BB plugin secrets are the storage boundary.

## 11. Operational Invariants and Edge Notes

| Invariant / edge | Operational consequence |
|---|---|
| Append-only migrations | Indexes `0..47` remain M1-M4 evidence; indexes `48..54` are execution-pool objects. Never edit a shipped statement. |
| Dispatch is a lease, not a worker launch | Call `runZeroLeakWorker` explicitly through the host boundary when a subprocess is required. |
| Compiled DAG membership is enforced | When compiled DAG rows exist, a node missing from that exact wave fails with `node_not_in_compiled_dag`; ledger-only minimal runs use exact-wave attempt state as the fallback authority. |
| Dispatch control inputs are server-authoritative | Caller-supplied pilot state, review capacity, and scheduler-limit overrides are ignored, and agent tools do not expose those override fields. |
| Pilot barrier precedes capacity only after taint | Tainted nodes are rejected first; Pilot-First is then evaluated before worker seats and review slots. |
| Review capacity is receipt-driven | Only the latest completed attempt per node can hold a review slot; file-closed nodes, verified file-closing live receipts, and receipts already superseded by a newer contract do not jam capacity. |
| A completed heartbeat is ledger evidence, not artifact proof | `completed` updates provider-delivered bookkeeping, but correctness still depends on the separate verified non-superseded artifact-receipt chain. |
| Fencing is fail-closed | Wrong tokens, terminal replays, superseded attempt tokens, and non-worker status transitions do not mutate the attempt ledger. |
| Zero-Leak strips by omission | Ambient secrets are absent because they are not copied, not because they are masked after inheritance. |
| Watchdog is tick-driven and server-timed in M5 | Continuous 24/7 operation requires an external orchestration loop invoking the RPC/tool; `server.ts` does not register a schedule, and callers cannot spoof tick time or weaken watchdog limits. |
| Failover is a selection, not a retry | Use the returned healthy/probing provider group in a subsequent explicit dispatch decision. |
| Airlock is forward-only and durable | Upstream producers and disjoint sibling slices are preserved; only the alert closure is quarantined, but node-level sentinel taint survives completion and blocks never-dispatched consumers later. |
| Spec-delta acceptance is evidence, not mutation | A PM/human must still perform any spec regeneration or DAG recompilation through the appropriate M4/M1 operations. |

## Verification

The composed M5 end-to-end suite verifies the migration count/indexes, tool/RPC/host counts, pure-JS host bundle, Pilot-First barrier, fencing rejection, review-slot throttling, Airlock selective preservation, watchdog quarantine/recovery, both agent tools, Zero-Leak env projection, and spec-delta resolver guard.

```bash
npm run typecheck
npm test
npm run build
```

## See Also

- [M4: Spec Planner and Product Council](m4-spec-planner-and-product-council.md)
- [M1: DAG Engine and VK Bridge](m1-dag-engine-and-vk-bridge.md)
- [Architecture manifest](../.ai-factory/ARCHITECTURE.md)
