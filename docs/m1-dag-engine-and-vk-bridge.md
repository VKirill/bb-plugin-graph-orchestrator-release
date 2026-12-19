# M1: Deterministic SQLite DAG Engine, 4 Routes & VK Core Bridge

Operational reference for the M1 implementation. Every path, table, RPC method, tool name,
error code, environment variable, and VK hook named here is verified against the live codebase.
For the pattern-level view, see [.ai-factory/ARCHITECTURE.md](../.ai-factory/ARCHITECTURE.md).

## 1. Overview and Server-vs-Host Persistence Boundary

M1 splits truth across the two runtimes with zero overlap:
`server.ts` owns authoritative SQLite state, `host.ts` owns target-machine filesystem truth.

```mermaid
flowchart LR
    subgraph Server["server.ts (hub)"]
        RPC[RPC contract - src/contracts/rpc.ts]
        SVC[DagRunService - services/dag-run-service.ts]
        SQL[plugin data.db - bb.storage.database]
    end
    subgraph Host["host.ts (target machine)"]
        HW[hostWorker - handlers/register-host.ts]
        FS[host-filesystem-repo - lstatSync and SHA-256]
    end
    RPC --> SVC
    SVC --> SQL
    SVC -->|probe - canonicalizePaths - verifyArtifactReceipt| HW
    HW --> FS
    FS -->|canonical paths and observed disk digests| SVC
```

### Server-owned SQLite (src/modules/dag-engine/server/repositories/dag-sqlite-repo.ts)

- The database is opened exclusively via `bb.storage.database()` with `PRAGMA foreign_keys = ON`
  (set by repo code on every open and before migrating). Journal mode and busy timeouts are owned
  by the BB storage backend: the SDK test harness uses `journal_mode = WAL` and `busy_timeout = 5000`.
- Schema is applied via `bb.storage.migrate(db, statements)` into the shared append-only
  `_bb_migrations` index. `CORE_BRIDGE_MIGRATION_STATEMENTS` (from
  `src/modules/core-bridge/server/repositories/bb-runtime-repo.ts`) occupies index `0`;
  `DAG_SQLITE_MIGRATION_STATEMENTS` follows. Never reorder or edit shipped statements:
  each statement hash is recorded and changed or reused indexes are rejected.
- Tables and indexes owned by M1:

| Table | Purpose |
|---|---|
| `core_bridge_thread_keys` | Keyed-thread registry (index 0, owned by core-bridge) |
| `dag_runs` | One row per run: route kind, project mode, status, contract version and SHA |
| `dag_route_events` | Immutable reroute audit trail (from and to route plus reason plus prior SHA) |
| `dag_waves` | Per-wave status, pilot node id, fanout flag, member node ids |
| `dag_nodes` | Per-node status, wave index, tracer flag, attempt count, dependency and owns and related paths |
| `artifact_receipts` | One row per submitted receipt, including superseded flag and blocking reasons |
| `claim_ledger_entries` | One row per claim: declared vs effective classification, evidence match, blocking |

- All state transitions run inside synchronous compare-and-set transactions
  (`db.transaction(fn).immediate()`) with zero await and zero host or network I/O
  in the transaction body. Contract SHA changes mark prior receipts `superseded = 1`
  without deleting rows.

### Host-owned filesystem truth (src/modules/dag-engine/server/repositories/host-filesystem-repo.ts)

- The `host.ts` bundle (entry `host.ts` to `src/modules/dag-engine/server/index.ts`
  to `src/modules/dag-engine/server/handlers/register-host.ts`) carries **zero**
  `better-sqlite3` imports. It verifies bytes on disk only.
- `canonicalizeWorkspacePaths` walks each raw path with `lstatSync` (symlink-aware:
  rejects broken links and workspace-root escapes), resolves the real location with
  `realpathSync.native`, normalizes to a repo-relative POSIX path, and attaches a lowercase
  cross-OS collision key (`repoRelPosixPath.toLowerCase()`) so Linux, macOS, and Windows agree.
- `verifyDiskArtifactReceipt` re-reads every declared file from disk and hashes bytes with
  `node:crypto createHash(sha256)`, returning observed digests the server compares against
  declared digests. The server never trusts worker self-reports.

## 2. Four Execution Routes and Dynamic Reroute Matrix

Defined in `src/modules/dag-engine/models/routes.ts` (pure, zero I/O) and surfaced
via `status` as `EXECUTION_ROUTES`. Schemas live in `src/contracts/dag-schemas.ts`.

| Route | Stages | Code edits | Repo writes | Spec and TDD lock | Can escalate |
|---|---|---|---|---|---|
| `feature` | discovery, spec_adr, wave_dag, plan_critic, tdd_lock, wave_exec, review_fanout, merge_judge | yes | yes | yes | no (terminal route) |
| `fix` | code, stage0_gates, review_fanout, merge_judge | yes | yes | no | yes, to `feature` |
| `docs` | markdown_edit, path_verify, review_fanout, merge_judge | no | docs paths only | no | yes, to `feature` |
| `research` | grounding, synthesis | no | none (no-code) | no | yes, to `feature` |

### Path-mutation locks (validateRouteFileMutations)

- `research`: any modified or created repository file fails closed with `research_no_writes`
  and the receipt becomes `scope_violation`.
- `docs`: only documentation paths pass `isDocumentationPath` - basenames ending in `.md` or `.mdx`,
  `README` and `CHANGELOG` prefixes, `docs/**`, `.orchestrator/wiki/**`. Code, config, and manifest
  paths (`package.json`, `package-lock.json`, `tsconfig` JSON files, `.ts`, `.tsx`, `.js`, `.yaml`,
  `.toml`, `.sh` and friends) fail closed with `docs_non_doc_path` and the receipt becomes
  `scope_violation`.
- Malformed paths (backslashes, dot-dot escapes, absolute paths) fail closed with `invalid_path`.

### Dynamic reroute (evaluateReroute)

Only `fix`, `docs`, or `research` to `feature`, with a non-empty trimmed reason on an active
(non-terminal) run, is permitted. The reroute appends an immutable `dag_route_events` row
(reason plus prior `contract_sha`), upgrades `dag_runs.route_kind` to `feature`,
and preserves full audit history.

| Reason code | Meaning |
|---|---|
| `reroute_allowed` | Permitted escalation; reason stored verbatim (trimmed) |
| `run_terminal` | Run is `completed`, `failed`, or `cancelled` |
| `same_route` | Source equals target (including `feature` to `feature`) |
| `feature_cannot_downgrade` | `feature` never reroutes anywhere |
| `target_must_be_feature` | Only `feature` is a valid reroute target |
| `empty_reason` | Reason was empty or whitespace-only |
## 3. Wave DAG Compiler Error Taxonomy and Mechanical-File Exemption Table

Implemented in `src/modules/dag-engine/models/wave-dag.ts` (pure; only `node:crypto` SHA-256
and POSIX string math). Host canonicalization (collision keys, repo-relative POSIX paths) feeds in
via `compileWaveDagInputSchema` (`src/contracts/dag-schemas.ts`); orchestration lives in
`src/modules/dag-engine/server/services/dag-run-service.ts`.

The compiler refuses fail-closed: it never silently reshuffles explicit waves or drops duplicates.

| Error code | Trigger |
|---|---|
| `empty_dag` | Zero nodes declared |
| `duplicate_node_id` | Two nodes share one `nodeId` |
| `unknown_dependency` | `dependsOn` names a node that does not exist |
| `dependency_cycle` | Dependency loop; the issue reports the exact stuck node IDs |
| `invalid_wave_dependency` | Dependency sits in the same or a later wave (no silent reshuffling) |
| `missing_wave_tracer` | A `feature` Wave DAG has no `tracer: true` node in Wave `0` (`greenfield` Walking Skeleton, when Wave 0 is present) or Wave `1` (`brownfield`); single-node fast `fix`, `docs`, `research` runs are exempt |
| `intra_wave_related_conflict` | Two nodes in one wave both list the same `related_paths` entry |
| `intra_wave_path_overlap` | Two nodes in one wave own overlapping paths (non-exempted `ownsPaths` only) |
| `uncovered_spec_promise` | A `specPromises` ID is claimed by no node |

Determinism and flow-control details:

- **Segment-boundary containment:** `src/a` never false-collides with `src/ab`: overlap requires
  an exact match or a `prefix + slash` relationship.
- **Lowercase cross-OS collision keys:** every path comparison also runs on `toLowerCase()` keys
  so case-insensitive volumes cannot smuggle collisions.
- **Brownfield vs greenfield:** `brownfield` expects the tracer in Wave `1`; `greenfield` expects
  a Wave-`0` Walking Skeleton tracer.
- **Pilot-First:** each wave designates a `pilotNodeId`; `fanoutHeld = true` blocks sibling
  authorization until the pilot reaches `file_closed` under the active contract SHA.
- **Non-shifting retries:** returning a node to `rework_required` increments `attemptCount`
  but keeps its original `waveIndex`; dependents stay held.
- **Contract identity:** canonical-JSON SHA-256 over the compiled DAG yields `contractRef`
  (`version` plus `sha`); telemetry (`waveCount`, `nodeCount`, `pilotNodeIds`, `exemptedOverlaps`,
  `contractSha`, `rejectionCodes`) is returned on every compile for `[WaveDagCompiler.compile]` logging.

### Mechanical-file exemption table (src/modules/dag-engine/models/mechanical-paths.ts)

Mechanical files are exempt from intra-wave `ownsPaths` overlap locks **only**: related-path
conflicts, route scope checks, and receipt verification still apply. Matching is case-insensitive.

| Path pattern | Strategy | Effect |
|---|---|---|
| `README.md` (any directory basename) | `union` | Concurrent editors merge; no overlap lock |
| `CHANGELOG.md` (any directory basename) | `union` | Concurrent editors merge; no overlap lock |
| `ROADMAP.md` (any directory basename) | `union` | Concurrent editors merge; no overlap lock |
| `.orchestrator/wiki/INDEX*.md` (exactly 3 path segments) | `regenerate` | Regenerated index; no overlap lock |
| `.orchestrator/stamps/**` (directory and everything under it) | `regenerate` | Generated stamps; no overlap lock |

## 4. Artifact Receipt and Claim Ledger Verification Matrix

Implemented in `src/modules/dag-engine/models/artifact-receipt.ts` and
`src/modules/dag-engine/models/claim-ledger.ts`; persisted by
`src/modules/dag-engine/server/repositories/dag-sqlite-repo.ts`; RPC entry point
`submitArtifactReceipt` in `src/modules/dag-engine/server/handlers/register-server.ts`.

### Authority-field stripping

`stripReceiptAuthorityFields` removes all five worker-assertable keys on ingress (`status`,
`verified`, `acceptedBy`, `verdict`, `superseded`) and records them in `strippedAuthorityKeys`.
Verdicts are computed by the server, never accepted from workers.

### Receipt status by epistemic outcome matrix

Node lifecycle: `prepared` to `authorized` to `landed` to `file_closed`
(plus `rework_required` and `blocked`). Only `file_closed` under the active `contract_sha`
lifts downstream dependencies and releases Pilot-First `fanoutHeld`.
Only `verified` closes the file (`canCloseFile` is true for `verified` alone).

| Receipt status | Condition |
|---|---|
| `verified` | All declared files exist on disk with matching SHA-256, modified paths satisfy route plus owns-paths and mechanical exemptions, and every required check reports `measured_zero` with exit code 0 |
| `partial` | Files check out but a valid external-only check could not run in the sandbox (`externalOnly` plus `not_run`); holds `file_closed` |
| `missing` | A declared file is absent on disk |
| `hash_mismatch` | Disk SHA-256 differs from the declared digest |
| `scope_violation` | An unauthorized file was mutated (route violation, or outside `owns_paths` and not mechanically exempt) |

Epistemic check outcomes (`ExecutedCheckRecord.outcome`): `measured_zero` (ran clean), `absent`
(no signal), `not_run` (skipped), `failed` (ran red). Any required `not_run` or `absent`,
or any non-zero exit, blocks `verified` with `required_check_not_run:<id>`,
`required_check_failed:<id>`, or `external_check_not_run:<id>`.

### Claim ledger classifications

| Classification | Meaning | Required invariant left here blocks file close? |
|---|---|---|
| `measured` | Backed by a matched evidence ref (verified check or file) | no |
| `checked` | Verification recorded with matched evidence | no |
| `inferred` | No matched evidence (downgraded automatically when evidence is missing) | **yes: `claim_unproven`** |
| `assumed` | Declared without evidence | **yes: `claim_unproven`** |

The ledger runs last and never clears a deterministic block: receipt-level blocking reasons are
inherited, and any required invariant left `inferred` or `assumed` adds `claim_unproven`
and `claim_unproven:<claimId>`. Contract SHA rotation marks prior receipts `superseded = 1`
without deleting rows.
## 5. VK Core Bridge (0.52.0-vk) vs Stock BB (0.52.0) Fallback Matrix

Capability detection lives in `src/modules/core-bridge/models/capabilities.ts`
(`detectVkCapabilities`, `resolveRuntimeMode`); role policies in
`src/modules/core-bridge/models/session-policy.ts`; runtime adapters in
`src/modules/core-bridge/server/repositories/bb-runtime-repo.ts` and
`src/modules/core-bridge/server/services/core-bridge-service.ts`.
All `bb.sdk` access is bind-safe (wrapped in try and catch so probing never throws
before SDK binding). Any single detected flag flips the runtime mode to `vk-fork-0.52`;
otherwise the plugin runs as `stock-bb-0.52`.

Manifest truth (`vk-requires.json`): `required` is empty, so stock BB `0.52.0` passes hub
inventory checks. 15 optional hooks: the 11 flags below plus per-call
`experimental_vkCaller` and `experimental_vkLastTurn` and spawn metadata
`experimental_vkQuietChild` and `experimental_vkLaunchTuning`.

| Capability flag | vk-fork-0.52 behavior (vk-enforced) | stock-bb-0.52 fallback (stock-advisory) |
|---|---|---|
| `sessionPolicy` | Passes `experimental_vkRequiredSessionPolicy` with the role policy | Omits VK-only keys (avoids silent strict-Zod stripping); stock spawn options with fallback instruction payload |
| `requiredSessionPolicy` | Enforces the session policy, `policyEnforcement: vk-enforced` | Records `policyEnforcement: stock-advisory`, backed by deterministic host receipt path locks |
| `contextContributions` | Contributes role context natively | Falls back to `bb.agents.configure` and `contributeInstructions` |
| `keyedThreadSpawn` | Spawns via `experimental_vkSpawnKeyed` (`via: vk-spawn-keyed`) | Idempotent spawn via SQLite `core_bridge_thread_keys` plus `bb.sdk.threads.spawn` and `get` (`via: stock-sqlite-key`) |
| `findByKey` | Looks up threads via `experimental_vkFindByKey` (`via: vk-find-by-key`) | Resolves via the `core_bridge_thread_keys` table (`via: stock-sqlite-key`) |
| `findByPluginMetadata` | Queries by plugin metadata natively | Shallow metadata match over listed threads (`via: stock-sqlite-key`) |
| `systemNotice` | Sends via `experimental_vkSystemNotice` (`via: vk-system-notice`) | Prefixed `bb.sdk.threads.send`, or `stock-send-unavailable` when the SDK is unbound |
| `detachedToolCall` | Detaches via `experimental_vkDetachToolCall` (`via: vk`) | No-op (`via: stock-noop`) |
| `isolatedSchedules` | Registers via `experimental_vkSchedule` (`via: vk-schedule`) | `bb.background.schedule` with AbortController timeout plus overlap mutex (`via: stock-schedule`) |
| `pluginLifecycle` | Named export `experimental_vkLifecycle` (`drain` and `onDrain`, 10 s timeout per `package.json` vk lifecycle drain) | `bb.onDispose` drain hook with the same timeout |
| `threadInstructions` | Threads receive role instructions natively | Fallback instruction plus tool-filter payloads in stock spawn options |

Five role profiles (`ORCHESTRATOR_ROLES` in `core-bridge-service.ts`, builders in
`models/session-policy.ts`): `pm-readonly`, `research-readonly`, `docs-writer`, `code-worker`,
`critic`. Per-call narrowing uses `extractVkCaller` (VK `experimental_vkCaller`, else stock
`experimental_caller`) and `extractVkLastTurn`; every RPC handler and agent tool logs caller kind
at debug and error level.

## 6. Structured Logging and Secret Redaction Configuration

Single implementation: `src/shared/logger.ts` (`createLogger(scope)`, zero dependencies,
shared by server, host, and UI contexts).

- **Level precedence:** `GRAPH_ORCHESTRATOR_LOG_LEVEL` beats `LOG_LEVEL`, which beats
  `NODE_ENV=production` (forces `info`), which beats the default `debug`. Set either variable
  to `debug`, `info`, `warn`, or `error` to change verbosity without code edits.
- **Line format:** `[Scope.method] message plus context` - for example
  `[DagSqliteRepo.migrate] DAG SQLite migrations applied` or
  `[RegisterServer.rpc] RPC submitArtifactReceipt called`.
- **Automatic deep redaction:** any context key matching `/token|key|secret|password|authorization/i`
  (except safe non-credential identifiers such as `threadKey` and `collisionKey`)
  is replaced with `[REDACTED]` recursively (including inside errors, arrays, and nested objects;
  circular references render as `[Circular]`). Never log real credentials;
  reference secret names only.
- **Local host fallback opt-in:** `GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST` (`1`/`true` to enable,
  `0`/`false` to disable). By default, `hostId: "local"` is disabled on live hub servers
  (fail-closed) and enabled only in automated test runtimes (`NODE_ENV=test` or `VITEST`)
  or when explicitly opted in for single-machine deployments.
