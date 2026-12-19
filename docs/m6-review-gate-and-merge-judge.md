---
title: "M6: Parallel 4-Ray Cross-Model Review, Verify-the-Finder & 3-Lane Merge Judge"
status: active
owner: VKirill
updated: 2026-12-19
tags: [review-gate, merge-judge, stage0, model-inversion, verify-the-finder, operations]
---

# M6: Parallel 4-Ray Cross-Model Review, Verify-the-Finder & 3-Lane Merge Judge

[← M5 Operations Guide](m5-execution-pool-and-airlock.md) · [Back to README](../README.md)

Operational reference for the shipped M6 implementation. Every path, table, migration index, RPC method, host method, tool name, UI label, lane rule, and edge note here is checked against the live codebase. For execution leases and worker isolation before review, see [m5-execution-pool-and-airlock.md](m5-execution-pool-and-airlock.md). For module boundaries, see [.ai-factory/ARCHITECTURE.md](../.ai-factory/ARCHITECTURE.md).

## 1. Overview and Runtime Boundary

M6 adds `src/modules/review-gate/`: pure review models, SQLite persistence, typed RPC/tool handlers, a pure-JS host scratch-merge/evidence verifier, and the `Review & Merge` tab. The composed runtime surface is now 45 server RPC methods, 14 host methods, 12 agent tools, 59 migration statements at indexes `0..58`, and 5 BB UI surfaces.

```mermaid
flowchart LR
    subgraph UI["app.tsx (BB UI)"]
        TAB[Review and Merge tab]
    end
    subgraph Server["server.ts (hub)"]
        RPC[7 review RPC methods]
        TOOL[2 review agent tools]
        SVC[ReviewGateService]
        SQL[(review_cycles + review_findings)]
    end
    subgraph Host["host.ts (target machine)"]
        SM[runStage0ScratchMerge]
        VF[verifyFindingEvidence]
        GIT[scratch Git worktree]
        FS[confined candidate files]
    end
    TAB --> RPC
    TOOL --> SVC
    RPC --> SVC
    SVC --> SQL
    SVC --> SM
    SVC --> VF
    SM --> GIT
    VF --> FS
```

> [!IMPORTANT] Evidence-plane boundary
> M6 does not invoke external model providers, launch replacement workers, close DAG nodes, mutate specs, recompile DAGs, merge into trunk, or push branches. External orchestration runs the critics and supplies their findings. The plugin plans model inversion, verifies evidence bytes on the host, persists review state, computes lanes, and records trusted human decisions.

## 2. Review Lifecycle at a Glance

```mermaid
flowchart TD
    A[reviewRunStage0] --> B[reviewPlanModelInversion]
    B --> C[reviewSubmitFindings]
    C --> D[reviewVerifyFindings]
    D --> E[reviewComputeVerdict]
    E --> F[reviewSubmitHumanDecision]
```

A passing Stage-0 row starts as `merge_lane = "pending"`; a failed one starts as `red_hard_escalation`. Operators must call `reviewComputeVerdict` after finding verification to resolve the final lane and acceptance key. The UI reads persisted cycles; it does not compute verdicts itself.

## 3. Stage-0 Zero-LLM Scratch-Merge

`runStage0ScratchMerge` is implemented in `src/modules/review-gate/server/repositories/review-host-repo.ts` and exposed as host method `runStage0ScratchMerge`.

| Step | Exact behavior |
|---|---|
| Workspace and Git refs | `workspaceRoot` must be a canonical real directory. `trunkRef` and `candidateRef` must be non-empty, must not start with `-`, and must not contain whitespace, NUL, or `..`. |
| Scratch merge | Resolves both refs with `git rev-parse --verify <ref>^{commit}`, creates an OS-temporary `go-m6-stage0-*` parent, adds `<parent>/wt` with `git worktree add --detach <wt> <trunkSha>`, then runs `git merge --no-ff --no-commit <candidateSha>` with deterministic Git author/committer values. |
| Conflict or merged tree | A conflicted merge returns `mergeClean: false`, conflicting paths, empty `mergedTreeSha`, unlaunched checks, and zero blast-radius counts; a non-conflict Git failure throws. A clean merge records `git write-tree` as `mergedTreeSha` without creating a merge commit. |
| Blast radius | Parses `git diff --cached --numstat` into touched paths, added lines, and deleted lines. Paths outside `ownsPaths` become `outOfScopePaths`; when `ownsPaths` is empty, every touched path is treated as owned. |
| Optional checks | Runs caller-supplied `buildArgv`, `testArgv`, `lintArgv`, and `gitleaksArgv` through `execFile(..., { shell: false, env })`, where `env` is the Stage-0 Zero-Leak environment projection. |
| Cleanup | A `finally` block best-effort runs `git worktree remove --force` and removes the scratch parent. The receipt path is evidence, not a durable workspace. |

All optional check output is bounded by a 256 KiB process buffer and a 2 000-character receipt snippet. `timeoutMs` defaults to `30000` and is schema-bounded to `1000..120000` milliseconds. Stage-0 does not use a shell command string. Every Stage-0 child process — Git plumbing, build, tests, lint, gitleaks, and scratch cleanup — starts from the Zero-Leak allowlist environment (`PATH`, `HOME`, `USER`, `SHELL`, `LANG`, `LC_ALL`, `TZ`, `TMPDIR`, `TERM`, `NODE_ENV`, `CI`, and `GIT_TERMINAL_PROMPT` when present). On Windows the projection also preserves `PATH` case-insensitively plus the fixed non-secret runtime variables `SystemRoot`, `ComSpec`, `PATHEXT`, `WINDIR`, `TEMP`, and `TMP` when present. The merge step adds only deterministic non-secret Git author/committer values. API keys, worker tokens, and other parent-process secrets are not inherited.

> [!WARNING] Optional checks are evidence only when supplied
> An omitted build/test/lint/gitleaks argv is reported as `launched: false` and does not fail Stage-0. Operators that expect the full gate must supply all four argv arrays explicitly. Stage-0 also is not an operating-system sandbox: check executables run with the enrolled host process's OS permissions. Zero-Leak environment projection removes inherited secrets; it does not confine filesystem, network, or process capabilities.

### 3.2 Anti-self-serving-test detection

The host scans the cached diff only for test-like paths matching `.test.`, `.spec.`, a root `tests/` prefix, or a `/__tests__/` segment case-insensitively. `detectSelfServingTestPatterns` reports a violation for added `it`/`test`/`describe` `.skip` or `.todo` calls, added `xit`/`xtest`/`xdescribe` calls, tautological assertions such as `expect(true).toBe(true)`, added `eslint-disable` lines, or removed assertion lines without replacements. Details are stored verbatim in `checks.tests.selfServingDetails`; the boolean is `checks.tests.selfServingTestViolation`.

### 3.3 Stage-0 pass/fail evaluation

`evaluateStage0Receipt` is pure model logic. It returns these blocking reasons:

| Blocking reason | Trigger |
|---|---|
| `merge_conflict` | `mergeClean` is false or `conflictingPaths` is non-empty. |
| `build_failed` | Build launched and exit code is non-zero. |
| `tests_failed` | Tests launched and exit code is non-zero. |
| `self_serving_test_violation` | The anti-self-serving-test boolean is true. |
| `lint_failed` | Lint launched and exit code is non-zero. |
| `gitleaks_secrets_detected` | `gitleaks.findingsCount` is greater than zero. |
| `out_of_scope_paths` | Blast-radius output contains any out-of-scope path. |

For a non-zero gitleaks exit, the host uses a JSON-array stdout length clamped to at least `1` when parseable; unparseable stdout conservatively records `1`. A zero exit records `0`.

## 4. Model-Inversion 4-Ray Review

`reviewPlanModelInversion` builds an assignment plan from pure model logic. It does not call critics. Model families are inferred from lowercase model and provider-group text:

| Family | Matching text |
|---|---|
| `anthropic` | `claude` or `anthropic` |
| `openai` | `gpt`, boundary-delimited `o1`/`o3`/`o4`, `codex`, or `openai` |
| `google` | `gemini`, `google`, or `gemma` |
| `other` | none of the above |

The `o1`/`o3`/`o4` aliases must appear at a model/provider text boundary or beside `-`, `_`, `/`, `.`, `:`, or whitespace. This prevents boundary-less names such as `pro1-model` from being misclassified as OpenAI. The default critic pool is `claude-opus-5-5` (`anthropic`), `gpt-6.3-astra` (`openai`), and `gemini-3.1-pro` (`google`); callers may supply `availableCritics`. Planning filters out the author family before assignment. If no critic remains, the RPC returns `no_inverted_critic_available`.

| Ray | Enabled when | Assignment behavior |
|---|---|---|
| `code` | always | Round-robin across inverted critics. |
| `security` | always | Round-robin across inverted critics. |
| `spec_adr` | always | Round-robin across inverted critics. |
| `visual_e2e` | only for UI/web paths | Present in the plan with `enabled: false` otherwise. |

`visual_e2e` activates for lowercase normalized paths ending in `.tsx`, `.jsx`, `.css`, `.scss`, `.html`, `.vue`, or `.svelte`, and for paths in or under `ui/` or `components/`. Every enabled assignment has `criticFamily !== authorFamily` (`arXiv:2606.27409` model-inversion rule). The verifier assignment prefers a different inverted family, then a different inverted model; with a single available inverted critic it can equal the critic. This is planning metadata only: `reviewVerifyFindings` independently checks the caller-selected verifier family.

Enforcement continues after planning: `reviewSubmitFindings` rejects the entire batch with `model_inversion_violation` when any finder model belongs to the persisted author family, and `reviewVerifyFindings` rejects the pass when the verifier model belongs to that family. Family inference is deterministic string matching, so operators should pass accurate model ids and provider groups rather than relying on ambiguous names.

## 5. Verify-the-Finder and Noise Suppression

`reviewSubmitFindings` stores critic findings as `pending` and, in the same SQLite transaction, resets the cycle to `merge_lane = "pending"`, rotates `acceptance_key` for the new finding batch, clears trunk-carry state, and clears any prior human decision. Input shape permits imperfect critic output so the verifier can classify it; submission is not proof. `verifyFindingEvidence` on the host then resolves each confined relative file path under the caller-supplied `workspaceRoot`, treats absolute paths, dot-dot traversal, and symlink escapes as missing evidence, reads the file, and creates a bounded snippet around the claimed line range. The service does not prove that this root is the candidate or merged tree; operators must supply the intended reviewed checkout. A quote matches only when `lineStart` is present, the trimmed quote is non-empty, and the exact quote occurs in that snippet.

`verifyFinderFindings` assigns these statuses:

| Status | Exact rule |
|---|---|
| `suppressed_noise` | Severity is `nit`, or severity is `minor` and the claim contains `nit`, `nitpick`, `formatting`, `whitespace`, `naming preference`, `style preference`, `optional rename`, or `cosmetic` as a word. |
| `unverifiable` | File path, line start, or evidence quote is missing; host evidence is absent; the file does not exist; or the exact quote is not found. |
| `confirmed` | The finding is not pure style noise and the host verifies the exact quote in the supplied workspace. |

Findings that remain `pending` are not neutral input to the merge judge. `reviewComputeVerdict` fails closed before verdict compilation with `ok: false`, `reasonCode: "pending_findings_unverified"`, `verdict: null`, and without mutating the persisted cycle whenever any attached finding is still pending. As defense in depth, the pure verdict compiler also routes any pending finding to `red_hard_escalation` with `unverified_pending_findings_present`; it can never produce `green_auto` or `yellow_60s_card` from unverified findings. Operators must run `reviewVerifyFindings` until every submitted finding is `confirmed`, `suppressed_noise`, or `unverifiable` before requesting a verdict.

The noise ratio is:

```text
noiseSuppressionRatio = (suppressed_noise + unverifiable) / total findings
```

An empty finding set reports ratio `1.0`. The UI target is strictly `> 90%`; exactly 90% does not meet it. This ratio measures both deliberate nitpick suppression and unverifiable-grounding rejection. Confirmed minor findings remain visible but do not by themselves force a Yellow or Red lane.

`MAX_FIX_LOOPS` is exported as `2`. `evaluateFixLoopEligibility` treats index `>= 2` as exhausted when actionable confirmed blockers or majors exist. The schema permits `fixLoopIndex` up to `5` so already-exhausted loops can be represented; it is not an automatic retry mechanism. The merge judge implements the hard cap by escalating to Red when `fixLoopIndex >= 2` and confirmed majors remain. M6 never creates a fix-loop worker or dispatch by itself.

## 6. 3-Lane Merge Judge

### 6.1 Lane resolution

`compileMergeJudgeVerdict` computes the lane from the persisted Stage-0 receipt, verified findings, risk level, and fix-loop index:

| Lane | Exact conditions |
|---|---|
| `red_hard_escalation` | Stage-0 failed, any finding is still `pending` (defense-in-depth compiler guard), any confirmed blocker exists, any confirmed security blocker/major exists, or `fixLoopIndex >= 2` with confirmed majors. |
| `yellow_60s_card` | No Red condition, and either `riskLevel = "high_risk"` or at least one confirmed major exists. |
| `green_auto` | No Red or Yellow condition. |

`escalationReasons` include `stage0_failed` plus the Stage-0 blocking reasons, `unverified_pending_findings_present`, `confirmed_blockers_present`, `confirmed_security_findings_present`, and `max_fix_loops_exhausted` when applicable. Confirmed minors do not affect the lane.

### 6.2 Cryptographic `acceptanceKey`

The verdict hash is SHA-256 over canonical JSON with sorted keys for lane, Stage-0 state, fix-loop index, risk level, escalation reasons, confirmed finding ids, noise counts, and trunk-carry state. The final compare-and-set key is exactly:

```text
acceptanceKey = sha256(
  "v1|" + contractVersion + "|" + contractSha + "|" + trunkSha + "|" + candidateTreeSha + "|" + verdictSha
)
```

It is always 64 lowercase hexadecimal characters in a validated cycle. A passing Stage-0 row initially uses a provisional `stage0:pass` verdict input; a failed Stage-0 row immediately uses the canonical Red verdict-derived key. `reviewComputeVerdict` replaces the passing provisional key with the canonical verdict-derived key. Human decisions must pin the current computed key shown by `reviewGetRunCycles` or the UI. When a verdict update changes the key, the repository clears any prior human consent because that consent applied to different evidence. When a late finding batch is submitted after any verdict, the finding insert transaction derives a fresh key from `pending_findings:<reviewId>:<totalFindingCount>:<insertedFindingIds>`, resets the lane to `pending`, and clears trunk-carry plus human-decision state atomically; the old verdict and old key are therefore invalidated rather than bypassable.

### 6.3 Trusted human decision CAS

`reviewSubmitHumanDecision` accepts exactly `approved`, `returned`, or `closed_in_words`. The RPC passes trusted caller metadata into the service. A caller is trusted when `caller.kind === "client"` or its role is `human` or `pm_room`; agents, workers, plugins, unknown callers, and mismatched roles fail closed with `human_decision_caller_forbidden`. The repository independently enforces the evidence gate: only `yellow_60s_card` and `red_hard_escalation` cycles are decidable, any still-`pending` finding fails closed, and the exact current acceptance key is required. Green and pending lanes never accept human consent, even with an exact key.

The SQLite update is one-shot and race-safe:

```sql
UPDATE review_cycles
SET human_decision = ?, human_decided_at = ?,
    trunk_carry_eligible = 0,
    trunk_carry_reason = 'human_consent_never_carries'
WHERE review_id = ?
  AND acceptance_key = ?
  AND human_decision IS NULL
  AND merge_lane IN ('yellow_60s_card', 'red_hard_escalation')
```

Failures are `review_not_found`, `human_decision_not_applicable_for_lane`, `pending_findings_unverified`, `acceptance_key_mismatch`, or `already_decided`. A stale key never mutates the row. Replaying even the same decision after success returns `already_decided`.

### 6.4 `trunk-carry`

`evaluateTrunkCarry` decides whether existing mechanical Stage-0/review evidence remains eligible after intervening trunk commits. It compares normalized paths prefix-aware: exact matches and parent/child overlaps count, while an empty or `.` path overlaps everything.

| Result | Reason | Trigger |
|---|---|---|
| eligible | `disjoint_trunk_carry_valid` | No intervening trunk path overlaps `ownsPaths` or `checkPaths`, and no human decision exists. |
| ineligible | `trunk_overlap_invalidates_carry` | At least one intervening trunk path overlaps protected paths. |
| ineligible | `human_consent_never_carries` | Any human decision exists, regardless of path disjointness. |

This is an eligibility bit in the verdict, not a merge operation. Human consent never carries, even for disjoint paths. Stage-0/review evidence can be considered carry-eligible only for disjoint mechanical paths; overlapping trunk drift requires fresh evidence.

The state is persisted on `review_cycles` as nullable `trunk_carry_eligible` and `trunk_carry_reason` columns. A newly inserted Stage-0 cycle stores `NULL`/`NULL` (`pending`); `reviewComputeVerdict` atomically stores the computed boolean and reason together with lane and `acceptanceKey`; a successful human-decision CAS atomically stores `0` and `human_consent_never_carries` so the UI immediately shows that consent does not carry. The `3-Lane Merge Verdict` banner renders this persisted state as an explicit `trunk-carry: eligible`, `trunk-carry: blocked`, or `trunk-carry: pending` badge, with the persisted reason exposed as badge detail.

## 7. SQLite Schema: Migration Indexes `55..58`

`server.ts` appends `REVIEW_GATE_MIGRATION_STATEMENTS` after the untouched M1-M5 statements. The composed `_bb_migrations` layout is 59 statements at indexes `0..58`. Never edit or reorder shipped statements; BB hashes each statement.

| Shared index | Object | Type | Purpose |
|---:|---|---|---|
| `55` | `review_cycles` | table | One Stage-0/review cycle per reviewed node attempt, contract/trunk/candidate pins, lane, acceptance key, and optional human decision. |
| `56` | `review_findings` | table | Critic findings and verifier status attached to a review cycle. |
| `57` | `idx_review_cycles_run_node` | index | `(run_id, node_id, created_at)` lookup for run/node cycle inspection. |
| `58` | `idx_review_findings_review` | index | `(review_id, verifier_status)` lookup for verification and verdict aggregation. |

### 7.1 `review_cycles`

Columns: `review_id` primary key, `run_id` foreign key to `dag_runs(run_id)` with cascade delete, `node_id`, `attempt_id` foreign key to `execution_attempts(attempt_id)` with cascade delete, `fix_loop_index`, `contract_version`, `contract_sha`, `trunk_sha`, `candidate_tree_sha`, `stage0_passed`, `stage0_receipt_json`, `author_model_family`, `merge_lane`, `acceptance_key`, `trunk_carry_eligible`, `trunk_carry_reason`, `human_decision`, `human_decided_at`, and `created_at`. `merge_lane` values are `pending`, `green_auto`, `yellow_60s_card`, and `red_hard_escalation`; `trunk_carry_eligible` is `NULL` before verdict computation, then `1` or `0`; `trunk_carry_reason` is `NULL` before verdict computation, then a non-empty machine reason; `human_decision` values are `approved`, `returned`, and `closed_in_words`. The service stores the scratch merged tree SHA as `candidate_tree_sha` after a clean merge and falls back to the candidate commit SHA when conflict leaves `mergedTreeSha` empty. When the DAG run has no compiled contract SHA, `contract_version` is the caller override or the run's stored version, and `contract_sha` is the caller override or the literal fallback `uncompiled`.

### 7.2 `review_findings`

Columns: `finding_id` primary key, `review_id` foreign key to `review_cycles(review_id)` with cascade delete, `ray`, `finder_model`, `severity`, `file_path`, `line_start`, `line_end`, `claim`, `evidence_quote`, `verifier_status`, `verifier_model`, `verifier_reason`, and `created_at`. Rays are `code`, `security`, `spec_adr`, and `visual_e2e`; severities are `blocker`, `major`, `minor`, and `nit`; verifier statuses are `pending`, `confirmed`, `suppressed_noise`, and `unverifiable`. `finderProviderGroup` is accepted in the RPC input for family inference but is not a database column.

## 8. RPC, Host, Tool, UI, and Realtime Inventory

### 8.1 Review server RPC methods (7)

| Method | Input essentials | Output / important reason codes |
|---|---|---|
| `reviewRunStage0` | Run/node/attempt binding, host, workspace, trunk/candidate refs, `ownsPaths`, author model, fix-loop/contract pins, optional check argv and timeout | Success: `stage0_passed` or `stage0_failed` with cycle and receipt. Pre-host validation failures: `run_not_found`, `attempt_binding_mismatch`. Host/Git/process errors throw. |
| `reviewPlanModelInversion` | Author model/provider, touched paths, optional critic pool | Success: `planned`; failure: `no_inverted_critic_available`. |
| `reviewSubmitFindings` | `reviewId`, at least one finding with ray/finder/severity/path/lines/claim/quote | Success: `findings_submitted`; failures: `review_not_found`, `model_inversion_violation` with per-finder rejection details. |
| `reviewVerifyFindings` | `reviewId`, host, `workspaceRoot`, verifier model/provider | Success: `findings_verified` with updated rows, counts, and ratio; failures: `review_not_found`, `model_inversion_violation`. Host filesystem errors throw. |
| `reviewComputeVerdict` | `reviewId`, optional `riskLevel`, intervening trunk paths, `ownsPaths`, `checkPaths` | Success: `verdict_computed` with evidence-card verdict and updated cycle; failures: `review_not_found`, `pending_findings_unverified` with no verdict or lane mutation. |
| `reviewSubmitHumanDecision` | `reviewId`, exact `expectedAcceptanceKey`, decision | Success: `decision_recorded`; failures: `human_decision_caller_forbidden`, `review_not_found`, `human_decision_not_applicable_for_lane`, `pending_findings_unverified`, `acceptance_key_mismatch`, `already_decided`. |
| `reviewGetRunCycles` | `runId` | Returns every persisted cycle with its findings in creation order. A run with no cycles returns an empty array. |

### 8.2 Review host methods (2)

| Method | Input | Output |
|---|---|---|
| `runStage0ScratchMerge` | Workspace root, trunk/candidate refs, owned paths, optional argv checks, optional timeout | Stage-0 scratch-merge receipt |
| `verifyFindingEvidence` | Workspace root and finding id/path/line/quote items | Per-finding `existsOnDisk`, `quoteMatched`, and bounded `actualSnippet` |

Both methods are pure-JS host operations and never open SQLite. The composed M6 end-to-end test also asserts that `dist/host.js` contains zero `better-sqlite3` references when the bundle exists.

### 8.3 Review agent tools (2)

| Tool | Purpose |
|---|---|
| `graph_orchestrator_review_stage0` | JSON-string wrapper around `reviewRunStage0`; it uses the same strict input schema and persists the review cycle. |
| `graph_orchestrator_review_verdict` | JSON-string wrapper around `reviewComputeVerdict`; it returns the lane verdict and acceptance key. |

There are intentionally no agent tools for submitting human decisions. Human consent remains a trusted-caller RPC/UI operation rather than worker authority.

### 8.4 `Review & Merge` UI tab

`OrchestratorPage` now has six internal tabs: `runs`, `pm-room`, `spec-planner`, `execution-pool`, `review-gate`, and `memory`. The `review-gate` tab label is `Review & Merge`; its component is `src/modules/review-gate/ui/merge-judge-tab.tsx`.

The tab calls `reviewGetRunCycles` for the selected run and renders:

1. **3-Lane Merge Verdict** — lane banner, explicit `trunk-carry: eligible|blocked|pending` badge with its persisted reason as detail, short acceptance key, fix loop `n / 2`, author family, contract/trunk/candidate pins, and pinned human consent state.
2. **Stage-0 Zero-LLM Receipt** — scratch merge status and conflicts, build/tests/lint/gitleaks tiles, anti-self-serving-test badge/details, touched files, line delta, and out-of-scope paths.
3. **4-Ray Verified Findings & Verify-the-Finder Noise Filter** — confirmed blocker/major/minor counts, noise ratio with the strict `>90%` target badge, verbatim evidence cards, and a collapsible suppressed/unverifiable list.
4. **Yellow / Red Human Decision Controls** — `Approve`, `Return for Fix`, and `Close in Words` buttons armed only for Yellow or Red lanes and disabled after a recorded decision. Each click sends the exact current `acceptanceKey`; an `acceptance_key_mismatch` displays an explicit drift/conflict error and requires refresh.

The tab silently reloads when a realtime payload on channel `graph-orchestrator` has the selected `runId` and an event kind beginning with `review.`. The emitted kinds are `review.stage0.completed`, `review.findings.verified`, `review.verdict.computed`, and `review.human_decision.recorded`.

## 9. Environment and Host Trust Boundary

| Variable | Exact M6 behavior |
|---|---|
| `GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST` | Primary local-host override for review host calls. `1`/`true` allows in-process `hostId: "local"`; `0`/`false` forbids it. |
| `GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST_FALLBACK` | Secondary review-gate override consulted when the primary variable is absent or unrecognized. |
| `NODE_ENV` | When neither override is recognized, `production` is fail-closed; `test` enables local fallback outside production. |
| `VITEST` | When neither override is recognized, a non-empty value enables local fallback outside production. |

The production-safe posture is an enrolled BB host id. Stage-0 checks execute caller-supplied argv with host OS permissions; review those commands and host placement as part of the trust boundary. Every Stage-0 child process receives the Zero-Leak allowlist projection rather than the parent environment, so ordinary provider keys and tokens are stripped before command execution. On Windows the projection also preserves `PATH` case-insensitively plus the fixed non-secret runtime variables `SystemRoot`, `ComSpec`, `PATHEXT`, `WINDIR`, `TEMP`, and `TMP` when present, without admitting credentials. Credentials remain outside this repository, docs, logs, SQLite rows, and artifacts.

## 10. Operational Invariants and Edge Notes

| Invariant / edge | Operational consequence |
|---|---|
| Append-only migrations | Indexes `0..54` remain M1-M5 evidence; `55..58` are review-gate objects. Never edit a shipped statement. |
| Review inputs are caller-attached evidence | `reviewRunStage0` checks input shape and the run/node/attempt binding; it does not prove terminal attempt status or that workspace/refs/ownership are the authoritative contract checkout. |
| Stage-0 is evidence, not a merge | The scratch merge uses `--no-commit`, and no trunk branch is moved. |
| Scratch paths are temporary | The host removes the worktree/parent best-effort in `finally`; use embedded SHAs and check output as durable evidence. |
| Optional checks can be absent | A missing argv means `launched: false`, not failure; full gates require explicit commands. Supplied checks run under the Zero-Leak environment allowlist. |
| Ownership and critic inputs are caller-controlled | Empty Stage-0 `ownsPaths` marks nothing out of scope; empty trunk-carry `ownsPaths`/`checkPaths` protect nothing, and verdict inputs are not compared with the Stage-0 ownership input. External orchestration must run critics, and finder provider groups affect family inference but are not persisted. |
| Verbatim grounding is strict | An inexact quote, missing line, wrong file, or confinement violation is `unverifiable`; both style noise and ungrounded findings count in the noise ratio. |
| Fix-loop cap is a verdict cap | Inputs up to index `5` can be represented, but index `>= 2` with remaining confirmed majors escalates Red; M6 does not spawn retries. |
| Pending findings block verdict issuance | `reviewComputeVerdict` and `graph_orchestrator_review_verdict` return `pending_findings_unverified` without mutating lane or acceptance state until every finding leaves `pending`; the pure compiler separately forces Red if a pending row ever reaches it. Submitting a new finding batch has already reset the lane to `pending` and rotated the acceptance key in the same transaction. |
| Acceptance keys are evidence pins | Contract, trunk, candidate tree, verdict drift, or a late finding batch invalidates stale clicks fail-closed. |
| Human consent never carries | Even disjoint trunk changes cannot carry a prior human decision. Recomputing after consent changes trunk-carry state/reason and `acceptanceKey`, which clears that consent; a fresh decision is required after recompute. |

## Verification

The composed M6 end-to-end suite verifies migration count/indexes, RPC/host/tool counts, pure-JS host-bundle isolation, real Git scratch-merge and cleanup, Zero-Leak Stage-0 child environments with secret stripping and `PATH` retention, UI-conditioned `visual_e2e`, same-family rejection, boundary-aware `o1`/`o3`/`o4` family inference, 10 suppressed nitpicks plus 1 fabricated unverifiable finding against 1 confirmed grounded finding, strict `>90%` noise suppression, fail-closed `pending_findings_unverified` verdict refusal, late-pending-finding invalidation of a prior Green verdict, human-decision rejection on Pending and Green lanes, Yellow verdict computation, persisted trunk-carry state before/after verdicts and human consent, stale-key rejection, untrusted-caller rejection, trusted decision CAS, non-carrying human consent, and both review agent tools.

```bash
npm run typecheck
npm test
npm run build
```

## See Also

- [M5: Execution Pool and Airlock](m5-execution-pool-and-airlock.md) · [M4: Spec Planner and Product Council](m4-spec-planner-and-product-council.md) · [Architecture manifest](../.ai-factory/ARCHITECTURE.md)
