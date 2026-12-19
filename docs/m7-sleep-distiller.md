---
title: "M7: Sleep-Time Skill Distiller, EVOLVE-BLOCK Promotion & Identity-Manifest Pinning"
status: active
owner: VKirill
updated: 2026-12-19
tags: [sleep-distiller, skill-evolution, evolve-block, nams, factscore, identity-manifest, operations]
---

# M7: Sleep-Time Skill Distiller, EVOLVE-BLOCK Promotion & Identity-Manifest Pinning

[← M6 Operations Guide](m6-review-gate-and-merge-judge.md) · [Back to README](../README.md)

Operational reference for the shipped M7 implementation. Every table, migration index, RPC method, host method, tool name, constant, status, threshold, and UI label in this document is checked against the live codebase. For post-execution evidence inputs, see [m6-review-gate-and-merge-judge.md](m6-review-gate-and-merge-judge.md). For the module boundary rules, see [.ai-factory/ARCHITECTURE.md](../.ai-factory/ARCHITECTURE.md).

## 1. Overview and Runtime Boundary

M7 extends `src/modules/memory-hub/` with a sleep-time skill-distillation evidence plane. It captures correction-as-data events, classifies failure regimes, routes reachable regimes to narrow repair seams, evaluates externally proposed skill candidates under strict gates, optionally splices accepted claims into a skill EVOLVE-BLOCK, and pins identity-manifest files with SHA-256 evidence.

```mermaid
flowchart LR
    subgraph Capture["Correction capture"]
        PASS[run_pass]
        FAIL[run_fail / review_return]
        OWNER[owner_pushback / editorial_correction]
    end
    subgraph Server["server.ts: memory-hub distiller"]
        REG[Regimes classifier]
        HIST[Failure histogram]
        ROUTE[REGIME_TO_SEAMS router]
        FACT[Intel 2x2 FActScore pruning]
        NAMS[NAMS grounding gate]
        GUARD[PlateauOverPromotionGuard]
        SQL[(plugin data.db)]
    end
    subgraph Host["host.ts: target-machine filesystem truth"]
        SKILL[EVOLVE-BLOCK splice]
        SHA[Identity manifest SHA-256]
    end
    PASS --> REG
    FAIL --> REG
    OWNER --> REG
    REG --> HIST --> ROUTE
    ROUTE --> FACT --> NAMS --> GUARD
    GUARD -->|gates pass| SHA --> SKILL
    REG --> SQL
    FACT --> SQL
    GUARD --> SQL
```

The runtime split remains strict:

- The **server** owns SQLite evidence, deterministic classification, routing, gate evaluation, candidate rows, and realtime events.
- The **host** owns filesystem truth for `.orchestrator/skills/**/*.md` and identity-manifest files. It never opens SQLite.
- External orchestration still owns model calls, candidate generation, and held-out evaluation. The plugin evaluates caller-supplied claims and scores; it does not invoke external model providers inside the distiller service.

> [!IMPORTANT]
> M7 is fail-closed. A candidate can be promoted only after the static EVOLVE-BLOCK gate, Intel `2×2` pruning, NAMS grounding, plateau/over-promotion checks, optional identity-manifest verification, and optional splice validation all pass.

## 2. Shipped Runtime Inventory

| Surface | Count / range | Exact members |
|---|---:|---|
| Shared SQLite migrations | `59..63` of `0..63` | `distiller_training_events`, `skill_evolution_candidates`, `distiller_regime_runs`, `idx_distiller_events_dedupe`, `idx_skill_candidates_scope` |
| Server RPC endpoints | 5 | `distillerRecordEvent`, `distillerEvaluateCandidate`, `distillerRunCycle`, `distillerVerifyIdentityManifest`, `distillerGetOverview` |
| Host endpoints | 3 | `readEvolveBlockSkill`, `writeEvolveBlockSkill`, `computeIdentityManifestSha` |
| Agent tools | 2 | `graph_orchestrator_distiller_record_event`, `graph_orchestrator_distiller_run_cycle` |
| UI tab | 1 of 7 internal tabs | `distiller`, label `Sleep Distiller` |

The composed plugin surface is now 64 append-only migrations at indexes `0..63`, 50 server RPC methods, 17 host methods, 14 agent tools, 5 BB UI surfaces, and 7 internal tabs inside `OrchestratorPage`.

## 3. Pass + Fail Capture and Owner Editorial Triples

### 3.1 Source kinds

`distillerRecordEvent` accepts five source kinds:

| `sourceKind` | Meaning |
|---|---|
| `run_pass` | A successful route/run outcome. It is retained as positive training evidence but excluded from the failure-regime histogram. |
| `run_fail` | A failed route/run outcome. |
| `owner_pushback` | A direct owner correction or rejection. |
| `editorial_correction` | A concrete editorial rewrite or correction. |
| `review_return` | A review gate returned the work for fixes. |

Owner and editorial corrections should carry the concrete triple when it is known:

| Field | Purpose |
|---|---|
| `badExample` | The bad wording, decision, or behavior. |
| `whyExplanation` | Why the bad example was wrong or costly. |
| `goodExample` | The preferred replacement or corrected behavior. |

The `Sleep Distiller` tab renders these three fields as the `Bad / Why / Good` editorial triple. Fields are nullable in the schema because some events only have aggregate outcome evidence.

### 3.2 Minimal capture input

```json
{
  "projectId": "proj-example",
  "runId": "run-example",
  "routeKind": "feature",
  "sourceKind": "owner_pushback",
  "failureSignature": "tone correction bad why good triple",
  "summary": "The owner corrected a terse answer.",
  "badExample": "Fixed it.",
  "whyExplanation": "The answer hid the reason and made the owner search for the decision.",
  "goodExample": "I fixed the retry because the unique constraint fired."
}
```

`explicitRegime` is optional. Use it only when the caller already has authoritative regime evidence; otherwise let the deterministic classifier derive it from `failureSignature` plus `summary`.

### 3.3 Six-hour dedupe

Every event receives a deterministic `dedupeKey` over:

1. trimmed `projectId`,
2. trimmed `routeKind`,
3. the final classified `failureRegime`,
4. the normalized lowercase signature (`failureSignature` or, when absent, `summary`), and
5. `floor(timestampMs / (6 * 3600 * 1000))`.

The SHA-256 of that tuple is truncated to 24 lowercase hex characters. Re-recording the same tuple in the same six-hour bucket returns `deduplicated: true` and the existing event row; no duplicate row is inserted. A later six-hour bucket is a different dedupe key and may create a fresh row.

The repository performs the existing-row read and insert in one immediate SQLite transaction. `idx_distiller_events_dedupe` is a lookup index on `(dedupe_key, created_at)`, not a uniqueness constraint; the service transaction is the authoritative dedupe path.

## 4. Regimes Classifier and `REGIME_TO_SEAMS` Router

### 4.1 Failure regimes

| Regime | Operational meaning | Reachable repair seam |
|---|---|---|
| `skill_gap` | The agent lacked a durable procedural rule. | `evolve_block_skill` |
| `prompt_ambiguity` | Instructions, tone, or user intent were ambiguous. | `evolve_block_skill` |
| `context_crowding` | Context was truncated, over budget, or crowded. | `context_packer_rule` |
| `judge_wrong` | A critic/judge verdict or verifier conclusion was wrong. | `critic_rubric` |
| `rubric_wrong` | The rubric or scoring rule itself was wrong or incomplete. | `critic_rubric` |
| `env_wall` | Quota, network, operating-system, sandbox, Docker, memory, or permission wall. | none |

`env_wall` is deliberately non-reachable. A sleep-time skill rewrite cannot fix a missing credential, quota exhaustion, network outage, filesystem permission failure, or operating-system wall. The router must name that wall instead of pretending a skill edit is a valid repair.

### 4.2 Deterministic classification precedence

`classifyFailureRegime` evaluates evidence in this order:

1. `explicitRegime`, when supplied.
2. Environment-wall signatures such as `quota`, `429`, `rate limit`, connection/time-out errors, `ENOSPC`, `EACCES`, `EPERM`, network/socket failures, sandbox or OS walls, Docker failures, and out-of-memory evidence.
3. Judge/critic wrongness signatures such as false positives, verifier errors, critic hallucinations, wrong verdicts, or miscalibration.
4. Rubric/criteria/scoring-rule signatures.
5. Token-budget, truncation, context-window, and `4500`-token crowding signatures.
6. `owner_pushback`, `editorial_correction`, or prompt/tone/style ambiguity signatures.
7. Fallback: `skill_gap`.

### 4.3 Cycle selection and named walls

`distillerRunCycle` computes the histogram from non-`run_pass` events, optionally filtered by `projectId` and always requiring `routeKind` for the persisted cycle. It selects the highest-count regime that is both optimizable and absent from caller-supplied `exhaustedRegimes`. Ties preserve the deterministic enum order.

When no optimizable regime remains, the cycle stops with `stopReason: "no_optimizable_regime_remaining"` and a non-empty `namedWall`:

- `env_wall` when environment failures remain and dominate or tie the dominant exhausted regime;
- otherwise the dominant exhausted regime with recorded failures;
- otherwise `no_failures_recorded`.

Guard stops take precedence over regime selection output in the persisted run:

| Persisted stop reason | Trigger |
|---|---|
| `saturated_eval_retired` | `baselineScore >= 0.98` and `saturatedStreakCount >= 3` |
| `plateau_over_promotion_guard` | high baseline plus the per-run promotion cap |
| `max_consecutive_discards` | consecutive discards reach the per-regime cap |
| `no_optimizable_regime_remaining` | no reachable non-exhausted regime remains |
| `promoted_and_complete` | a reachable regime is selected without a guard stop |

`distiller_regime_runs` does not store `projectId`; the input project id only scopes histogram computation and realtime metadata. Filter regime-run history by `routeKind`.

## 5. Candidate Evaluation Pipeline

`distillerEvaluateCandidate` evaluates one caller-supplied candidate in a fixed order:

```mermaid
flowchart TD
    A[Atomic claims + scores] --> B[Intel 2x2 FActScore pruning]
    B --> C[Static EVOLVE-BLOCK gate]
    C -->|fail| SR[static_rejected]
    C -->|pass| D[NAMS grounding gate]
    D -->|withheld| WS[withheld_split_required]
    D -->|pass| E[PlateauOverPromotionGuard]
    E -->|reject| RJ[discarded / confirm_rejected / retired_saturated]
    E -->|pass| F{identityPin supplied?}
    F -->|yes| G[Host SHA-256 verification]
    G -->|drift| SR
    F -->|no| H{applyToSkillFile?}
    G -->|intact| H
    H -->|yes| I[Host EVOLVE-BLOCK splice]
    I -->|outside bytes differ| SR
    H -->|no| P[promoted]
    I -->|byte equal| P
```

### 5.1 Intel `2×2` FActScore pruning

Every atomic claim supplies two booleans:

| `novel` | `usefulOnHoldout` | Quadrant | Action |
|---|---|---|---|
| true | true | `keep_novel_useful` | eligible for promotion |
| false | true | `drop_redundant` | pruned |
| true | false | `drop_novel_noise` | pruned |
| false | false | `drop_useless` | pruned |

Only `keep_novel_useful` claims are rendered as bullets in the pruned block. The renderer uses this shape:

```markdown
## Learned durable rules
- [claim-id] Compact one-line durable claim.
```

`existingBlockHeader` is optional. When supplied, it is trimmed and placed before the bullets. The resulting block is capped at exactly `8 000` JavaScript string characters (`EVOLVE_BLOCK_MAX_CHARS`). Claims that would exceed the budget are omitted and recorded in `rejectionReasons`.

### 5.2 Static secret/injection and marker scan

The static gate rejects unsafe candidates and omits over-budget claims before any file mutation:

- no `keep_novel_useful` claim survives;
- prompt-injection signatures are detected by the existing memory injection-fence scanner;
- secret-like values or assignments such as provider keys, GitHub tokens, AWS keys, Google keys, or private-key blocks are detected;
- raw `EVOLVE-BLOCK-START` or `EVOLVE-BLOCK-END` marker injection inside claim text is rejected;
- the final block must fit the `8 000`-character cap.

A static failure is persisted as `static_rejected` and never reaches the host filesystem.

### 5.3 NAMS grounding gate and `Withheld` split

The NAMS gate is deterministic:

| Input | Passing threshold |
|---|---:|
| `groundingScore` | `>= 0.90` |
| `coverageScore` | `>= 0.60` |
| `stepCount` | `>= 3` |

Any failure yields `withheld_split_required`, a non-null `splitSuggestion`, and no skill write. The suggestion tells the operator to split the broad target skill into focused route-scoped sub-skills grounded at `>= 0.90`.

### 5.4 `PlateauOverPromotionGuard`

Default guard parameters are defined once in the pure model layer:

| Parameter | Default | Meaning |
|---|---:|---|
| `confirmNoiseFloorDelta` | `0.02` | Minimum confirm-set improvement required for promotion. |
| `maxPromotionsPerDistillRun` | `2` | Promotion cap once the baseline is already high. |
| `highBaselineThreshold` | `0.80` | Baseline at or above which the promotion cap applies. |
| `minMarginalGainDelta` | `0.015` | Secondary marginal-gain floor after the noise-floor check. |
| `maxConsecutiveDiscardsPerRegime` | `3` | Stop after repeated failed attempts for one regime. |
| `saturatedEvalThreshold` | `0.98` | Baseline at or above which repeated saturation retires the fixture. |

Rejection outcomes include:

- `confirmDelta < 0.02` → `confirm_rejected` with `confirm_delta_below_noise_floor`;
- high baseline plus `promotionsSoFar >= 2` → `confirm_rejected`, `stopReason: plateau_over_promotion_guard`, and `plateau_max_promotions_cap_reached`;
- repeated discards → `discarded` with `stopReason: max_consecutive_discards`;
- saturated streaks → `retired_saturated` with `stopReason: saturated_eval_retired`.

The caller may supply partial guard overrides under `evaluation.guard` or the run-cycle `guard`, but overrides are tighten-only. Public schemas reject values below the default noise or marginal-gain floors, values above the default caps, or looser high-baseline/saturation thresholds; service-side clamping applies the same fail-closed direction to direct programmatic calls.

## 6. EVOLVE-BLOCK Host Splicer

### 6.1 Required file shape

A skill file must already exist below `.orchestrator/skills/**` and contain exactly one standalone start marker line and exactly one standalone end marker line, in that order:

```markdown
# Example skill

Fixed instructions before the block.
<!-- EVOLVE-BLOCK-START -->
- old durable claim
<!-- EVOLVE-BLOCK-END -->
Fixed instructions after the block.
```

Nested, inline, duplicate, missing, or reversed markers are invalid. The write path does not create missing skill files; it fails closed with `skill_file_not_found`.

### 6.2 Confinement and byte preservation

`writeEvolveBlockSkill`:

1. canonicalizes `workspaceRoot` with `realpathSync.native`;
2. normalizes `skillRelPath` into `.orchestrator/skills/**/*.md`;
3. rejects absolute paths, Windows drive paths, dot-dot traversal, empty segments, NUL bytes, symlink components, and workspace or skill-root escapes;
4. requires an existing regular non-symlink file;
5. validates the current marker structure before mutation;
6. rejects a replacement body over `8 000` characters or containing marker text;
7. reconstructs `prefix + normalized replacement body + suffix`;
8. verifies `outsideMarkersByteEqual === true` in the pure splice result;
9. writes through a temporary file plus atomic rename.

The bytes before the start-marker line and from the end-marker line onward remain unchanged byte-for-byte in UTF-8 text. Only the interior block changes.

### 6.3 Host method inventory

| Host method | Input | Output / failure behavior |
|---|---|---|
| `readEvolveBlockSkill` | `workspaceRoot`, `skillRelPath` | `exists`, full content, marker validity, extracted block, file SHA-256, and nullable error. Missing files return `exists: false` with `skill_file_not_found`; invalid confinement throws. |
| `writeEvolveBlockSkill` | `workspaceRoot`, `skillRelPath`, `newBlockBody` | Before/after SHA-256, `outsideMarkersByteEqual`, replacement character count. Marker, scope, symlink, size, and splice failures throw typed host errors. |
| `computeIdentityManifestSha` | `workspaceRoot`, non-empty `manifestRelPaths` | Sorted per-file SHA-256 map, aggregate deterministic SHA-256, and `missingPaths`. Read-only. |

All three methods are pure host filesystem operations. They do not open SQLite, spawn child processes, or trust server-computed file bytes as disk truth.

## 7. Identity-Manifest SHA-256 Pinning

M7 implements the identity-manifest pinning invariant referenced in the milestone source material as `arXiv:2607.01988`: consolidation must not silently mutate the operator's identity boundary while evolving ordinary skills.

Typical manifest files are:

- `.orchestrator/identity/base-role.md` — base role prompt;
- `.orchestrator/identity/merge-rules.md` — merge/receipt rules;
- additional operator-defined receipt-schema or policy files.

The host normalizes, deduplicates, and binary-sorts the supplied relative paths. Missing or non-regular files receive the sentinel SHA `__MISSING__` and appear in `missingPaths`. Present files receive their SHA-256. The aggregate manifest hash is SHA-256 over sorted lines of the form:

```text
<relative-path>:<file-sha256>
```

`distillerVerifyIdentityManifest` recomputes host truth and compares it with the caller-supplied `baselineSha256` and `baselineFiles`. It reports:

- `intact: true` only when aggregate and per-file hashes match exactly;
- `intact: false` plus sorted `driftedPaths` when any file changed, disappeared, or appeared in only one manifest version.

When `identityPin` is supplied during candidate evaluation, drift or missing paths fail closed as `static_rejected` with `identity_manifest_drift`; no skill write occurs. Identity pinning is optional in the schema so dry-run evaluation remains possible, but production promotion should pin the manifest files that define base role prompts, receipt schemas, and merge rules.

## 8. RPC and Tool Reference

### 8.1 Server RPC endpoints (5)

| RPC | Input highlights | Output / failure behavior |
|---|---|---|
| `distillerRecordEvent` | Project/run/route, source kind, failure signature, summary, optional explicit regime, bad/why/good triple, payload | `ok`, `deduplicated`, persisted event. Zod validation failures throw. |
| `distillerEvaluateCandidate` | Pool scope, route, target skill/regime/seam, atomic claims, NAMS scores, evaluation deltas, optional identity pin, optional write fields | Final candidate status, NAMS result, stop reason, identity check, host write receipt, rejection reasons. Host filesystem errors throw before persistence of a promoted row. |
| `distillerRunCycle` | Optional project, route, baseline/final score, exhausted regimes, promotion/discard/saturation counters, optional guard overrides | Selected next regime, allowed seams, persisted regime run. |
| `distillerVerifyIdentityManifest` | Workspace/host, manifest paths, baseline aggregate and per-file hashes | `ok`, identity check result, missing paths. |
| `distillerGetOverview` | Optional project/route filter and `limit` 1-200 (default 50) | Failure histogram, newest events, newest candidates, newest regime runs. Project filtering applies to events and histogram; candidates/runs have no project column and are filtered by route only. |

### 8.2 Agent tools (2)

| Tool | Purpose |
|---|---|
| `graph_orchestrator_distiller_record_event` | JSON-string wrapper around `distillerRecordEvent`; it uses the same strict schema and six-hour dedupe. |
| `graph_orchestrator_distiller_run_cycle` | JSON-string wrapper around `distillerRunCycle`; it returns the same selected regime, seam list, and persisted run. |

There is intentionally no agent tool for directly promoting a skill candidate. `distillerEvaluateCandidate` is a trusted orchestration RPC because it can mutate a skill file when `applyToSkillFile` is true.

## 9. SQLite Schema Reference

M7 appends exactly five statements after untouched M1-M6 indexes `0..58`:

| Shared index | Artifact | Purpose |
|---:|---|---|
| `59` | `distiller_training_events` | Event id, project/run/route, source kind, dedupe key, failure regime, bad/why/good triple, payload JSON, created timestamp. |
| `60` | `skill_evolution_candidates` | Candidate id, pool scope, route/skill/regime/seam, optional parent candidate, pruned block, character count, pruning JSON, static-gate flag, evaluation deltas, noise threshold, status, rejection JSON, created timestamp. |
| `61` | `distiller_regime_runs` | Run id, route, baseline/final score, histogram JSON, exhausted regimes JSON, promotion count/cap, stop reason, named wall, created timestamp. |
| `62` | `idx_distiller_events_dedupe` | Lookup index on `(dedupe_key, created_at)`. |
| `63` | `idx_skill_candidates_scope` | Lookup index on `(pool_scope, route_kind, status)`. |

<details>
<summary>Status value reference</summary>

| `candidateStatus` | Meaning |
|---|---|
| `draft` | Reserved schema state; the service does not currently emit it. |
| `static_rejected` | Static scan, identity drift, missing workspace, write-scope, or byte-preservation failure. |
| `withheld_split_required` | NAMS withheld the broad skill and requires focused sub-skill splitting. |
| `discarded` | Plateau guard discarded repeated unsuccessful attempts for a regime. |
| `confirm_rejected` | Confirm-set evidence is below the noise/marginal-gain floor or the high-baseline promotion cap is reached. |
| `promoted` | All gates passed; optional file splice succeeded when requested. |
| `retired_saturated` | Evaluation fixture is saturated and should no longer receive promotions. |

</details>

## 10. `Sleep Distiller` UI Tab

`OrchestratorPage` now has seven internal tabs: `runs`, `pm-room`, `spec-planner`, `execution-pool`, `review-gate`, `memory`, and `distiller`. The `distiller` tab label is `Sleep Distiller`; its component is `src/modules/memory-hub/ui/sleep-distiller-tab.tsx`.

The tab calls `distillerGetOverview` with `limit: 50` and an optional route filter. It renders:

1. **Regime reachability histogram** — counts for all six regimes, optimizable vs wall-state badges, and reachability/seam cues.
2. **Latest `distiller_regime_runs` summary** — stop reason, named wall, score movement, promotion count versus cap, timestamp, and run id.
3. **Training Events** — Pass/Fail, owner pushback, editorial correction, and review-return cards with regime pills and bad/why/good triples.
4. **Skill Evolution Candidates** — pool scope, target seam/regime, status, `8 000`-character budget bar, kept/pruned FActScore counts, confirm noise-floor comparison, optimize/target-regime deltas, NAMS withheld banner, and rejection reasons.

Realtime payloads on channel `graph-orchestrator` with types beginning with `distiller.` trigger a silent refresh. The current emitted kinds are `distiller.event.recorded`, `distiller.candidate.promoted`, and `distiller.cycle.completed`.

## 11. Operational Playbook

### 11.1 Capture outcome evidence

- Record `run_pass` for successful route outcomes so positive evidence remains auditable.
- Record `run_fail` or `review_return` with a concrete `failureSignature`; prefer exact error signatures for environment walls.
- Record `owner_pushback` or `editorial_correction` with `badExample`, `whyExplanation`, and `goodExample` whenever the owner demonstrates a correction.
- Do not batch-replay duplicates within six hours expecting new rows; use the dedupe response as evidence that the correction is already captured.

### 11.2 Route the next repair regime

Call `distillerRunCycle` or `graph_orchestrator_distiller_run_cycle` after capture. Treat the result as a routing decision, not as proof that a repair already happened. Add a regime to `exhaustedRegimes` only after the orchestrator has genuinely exhausted that seam with evaluated candidates.

### 11.3 Generate and measure candidates externally

Use an external reflection/optimization process to produce atomic claims, baseline/optimize scores, held-out confirm deltas, and NAMS grounding/coverage/step evidence. The plugin does not fabricate those measurements. Claims must be durable procedural rules, not secrets, credentials, task-specific trivia, or prompt-injection payloads.

### 11.4 Promote with identity pinning

Before promotion, compute a host-side baseline with `computeIdentityManifestSha` through the host boundary. Supply that baseline as `identityPin` to `distillerEvaluateCandidate`, set `applyToSkillFile: true`, and pass the same canonical workspace and enrolled host id. Inspect `identityCheck.intact`, `skillWrite.outsideMarkersByteEqual`, and the persisted candidate status before treating the skill as evolved.

## 12. Environment and Host Trust Boundary

| Variable | Exact M7 behavior |
|---|---|
| `GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST` | Primary local-host override for distiller host calls. `1`/`true` allows in-process `hostId: "local"`; `0`/`false` forbids it. |
| `GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST_FALLBACK` | Secondary distiller override consulted when the primary variable is absent or unrecognized. |
| `NODE_ENV` | When neither override is recognized, `production` is fail-closed; `test` enables local fallback outside production. |
| `VITEST` | When neither override is recognized, a non-empty value enables local fallback outside production. |

The production-safe posture is an enrolled BB host id. `hostId: "local"` is a test/development fallback unless explicitly enabled. Identity files and skill files are ordinary host filesystem truth; use operating-system permissions, source control, and enrolled-host placement as the outer trust boundary. Credentials must never be embedded in promoted claims, skill files, SQLite payloads, logs, docs, or this repository.

## 13. Operational Invariants and Edge Notes

| Invariant / edge | Operational consequence |
|---|---|
| Append-only migrations | Indexes `0..58` remain M1-M6 evidence; `59..63` are distiller objects. Never edit a shipped statement. |
| Dedupe is bucketed, not permanent | The same correction can recur in a later six-hour bucket and create a new event. |
| `run_pass` is positive evidence | It is returned in event lists but excluded from failure-regime histogram counts. |
| `explicitRegime` wins | Incorrect caller labels can misroute repair; use them only with authoritative evidence. |
| Routing is evidence selection | `distillerRunCycle` persists a cycle row but does not generate claims, run models, or mutate skills. |
| Candidate measurements are caller-attached | The service validates shapes and gate arithmetic; it cannot prove that an external held-out evaluation was honest or well designed. |
| NAMS thresholds are strict | `0.899` grounding, `0.599` coverage, or two steps is withheld even if confirm delta is large. |
| Noise floor is strict | `confirmDelta = 0.01` fails the default `0.02` floor; exact `0.02` passes that floor, then still faces marginal-gain and cap checks. |
| Static rejection can happen after host write validation errors | Host scope/marker/write errors throw before a promoted row is inserted; inspect logs and fix the workspace before retrying. |
| Identity pinning is optional for dry runs | Omitting `identityPin` removes drift protection. Production promotion should always supply it. |
| Regime runs are route-scoped only | `projectId` is not a column in `distiller_regime_runs`; use `routeKind` for durable run filtering. |
| Candidate rows are evidence even when rejected | `static_rejected`, `withheld_split_required`, `discarded`, `confirm_rejected`, and `retired_saturated` rows are audit evidence, not failed inserts. |
| UI is read-only | The `Sleep Distiller` tab inspects evidence and does not expose direct promotion or file-write controls. |

## Verification

The composed M7 end-to-end suite verifies migration count/indexes and table presence, tool/RPC/host counts, real temp SQLite usage, pure-JS host-bundle isolation when `dist/host.js` exists, Pass/Fail and owner-pushback capture, six-hour dedupe, all five reachable regime-to-seam mappings, `env_wall` named-wall stopping through both RPC and tool, NAMS withheld splitting, confirm-noise rejection, high-baseline over-promotion rejection, Intel `2×2` pruning, byte-preserving EVOLVE-BLOCK splicing, identity-manifest intact/drift detection, and overview histogram/event/candidate/run output.

```bash
npm run typecheck
npm test
npm run build
```

## See Also

- [M6: Review Gate and Merge Judge](m6-review-gate-and-merge-judge.md)
- [M5: Execution Pool and Airlock](m5-execution-pool-and-airlock.md)
- [M2/M3: Memory Hub and PM Room](m2-m3-memory-hub-and-pm-room.md)
- [Architecture manifest](../.ai-factory/ARCHITECTURE.md)
