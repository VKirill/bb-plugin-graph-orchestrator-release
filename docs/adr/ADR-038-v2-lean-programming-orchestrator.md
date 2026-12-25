# ADR-038: Graph Orchestrator v2 — Lean 4-Step Programming Orchestrator

- **Date:** 2026-12-24
- **Release:** v2.0.0
- **Supersedes:** [ADR-037](ADR-037-deep-overhaul-model-inversion-and-lean-loop.md) (and retires the non-coding, big-plan, memory-hub, and night-reviewer subsystems)
- **Builds on:** [ADR-002](ADR-002-managed-worktrees-and-git-delivery.md), [ADR-011](ADR-011-own-working-copy-and-reviewed-change.md), [ADR-013](ADR-013-stage-results-as-a-form.md), [ADR-022](ADR-022-independence-is-held-by-the-program.md), [ADR-027](ADR-027-the-checks-of-any-project.md)

## Status

Accepted. Implemented in `v2.0.0` and ready for clean-slate 3-OS `test-bench` and the live Peintik acceptance gate.

## Context

Two consecutive live benchmarks on the same macOS paint app specification (`docs/SPEC.md`) showed that incremental pruning of v1 could not close the gap against a single strong coder:

| Run | Wall time | Agent threads | Total tokens | Expensive tokens (Opus + Astra) | Result |
|---|---:|---:|---:|---:|---|
| `v1.24.0` (`peintik-20261224`) | 489.2 min | 193 | 83.35M+ | 57.41M+ | 25,253 Swift LOC; missing toolbar buttons after 5 pipelines |
| `v1.24.1` (ADR-037 overhaul) | 84 min (unfinished) | 53 | 77.15M | 27.66M | 19,838 Swift LOC; 5-round repair loop on `CopyWriter.swift` |
| Baseline 0 (Solo Opus + 1 Astra review) | 21.7 min | 2 | 4.43M | 4.43M | 3,884 Swift LOC; 14/14 tools, 15/15 oracle checks on first try |

The root cause was architectural scope bloat (~75k LOC across 6 modules): wave DAGs, `plan_critic`, `merge_judge`, closing rounds, big-plan orchestration, federated memory-hub, nightly dreamers/reviewers, onboarding/ABC/world-model/project-cards, and unguarded agent `continue` loops.

## Decision

Narrow Graph Orchestrator strictly to **stable, fast programming** while preserving the battle-tested 3-OS plumbing:

### 1. Keep vs Cut Inventory
- **Kept foundation (~18.6k LOC):** `core-bridge` (stock BB `0.52.0` + runtime-detected VK extras), `shared` (redaction, logger, model-maker, sections, atomic writes), isolated `worktree` management (`run-workspace-service`), `Stage-0` deterministic checks + secret scan (extracted to Style 1 `run-stage0` service), `git-delivery` + PR release, tolerant per-section settings, and the composer on/off toggle.
- **Deleted (~53.2k LOC):** `memory-hub`, `night-reviewer`, `big-plan`, `skills/graph-project-setup`, multi-wave DAG, `plan_critic`, `merge_judge`, closing rounds, `setAside`, content/marketing routes, onboarding/world-model/ABC/project-card/ideas, `shadowDecisions`, redundant `fast-self-check-service`, and 26+ retired UI screens.
- **New v2 brains (~3k LOC):** pure zero-I/O `models/v2/` (`v2-state-machine`, `v2-slices`, `v2-prompts`, `v2-result-form`, `v2-owner-gate`), Style 1 `v2-driver` & `v2-lessons` services, 4 PM tools, 9 CLI commands, and slim v2 UI cards/settings.

### 2. Exactly 4 Direct Steps
1. **Short Plan (`plan_slices`):** 1–3 coarse cohesive slices (default 1; 2–3 only for multi-layer apps), validated strictly by `v2SlicePlanSchema` (acyclic, repo-relative paths, no `plan_critic`, no waves).
2. **Sequential Fast Coder + Stage-0 (`code_slices` + `stage0_verify`):** 1 active coder at a time inside the single isolated `worktree` (zero concurrent writers or build-lock contention), running `Stage-0` immediately after each slice with warm build-fix in the same coder chat (`buildFixAttempts`, default 2, strictly isolated from review budget).
3. **1 Independent Cross-Model Reviewer (`review_change`, strictly `<= 2` repair rounds):**
   - The selected provider and model are provisional. An empty response after a stop does not erase the last observed provider or model. If a readiness or pre-send check changes an identity, discard the proposed step and decide again before counting or sending a repair. A provider change without a model clears the old name. Recheck every writer, including failed writers and previously confirmed authors of other slices, before acting on the first verdict. Repeat this on recovery before resending a repair known not to have started. A reused chat describes its latest turn only. Before either delivery or repair, the planner checks the actual reviewer against the writers under review. If independence cannot be proven, both `pass` and `fail` count as `unavailable` and stop the run without spending a repair round.
   - When BB confirms that a warm turn never began, save late identity evidence on the preceding turn before replacing the chat. Before each repair, compare the reviewer with the authors of the patch it judged, not the repairs made since. If later evidence invalidates that verdict, stop and obtain a fresh review rather than resuming its remaining defects.
   - Round 1: sequential warm repair in each affected slice's author chat (shared/unassigned blockers routed to the last slice's warm chat), followed by `Stage-0` and re-review.
   - Only a patch based on the last reviewed tree limits independence checks to subsequent writers. A full patch or direct workspace review includes all writers, even if the latest repair changed nothing. Name the scope and carry the last rejected review's blockers into every replacement review chat.
   - Record the actual patch base on each review. Before using a narrower patch or attempting delivery (including automatic retries and restart recovery), recheck each verdict back to the full review against its own writers. Revoking a base also revokes the verdicts that relied on it. On continuation, request a full patch explicitly; the last checked tree alone is not proof of review. A confirmed delivery only needs cleanup, never another send.
   - Round 2: single `fixer-strong` pass across all remaining blockers, followed by `Stage-0` and final re-review.
   - Still failing after Round 2: hard `awaiting_human` stop.
4. **Git Delivery + 1 Short Lesson (`deliver_run`):** Preserve `allowGreenAutoAdvance: false` from common and section settings. A passing review then waits for explicit owner approval (a verified owner action or the exact run-specific chat instruction). Bind approval to the delivery stage key, not to subsequent deliveries. Check the veto on recovery too, without resending confirmed deliveries. Parent deletion cancels starts still preparing a copy and closes every open run in that chat, regardless of history length. Check the run and delivery stage after restoration and again after the last asynchronous check, immediately before each push, branch integration or PR creation, including retries. Run `git-delivery-service.deliverAndCleanup`; only on confirmed non-skipped delivery after real repaired defects, record 1 secret-redacted lesson. Persist the confirmation and the cleanup timestamp together: on restart a confirmed retry takes precedence over an earlier failure.

### 3. Program-Enforced Invariants
- **Review integrity:** A rejected form revokes any earlier result for that turn. Only a corrected form can replace it, including on subsequent attempts at the same step after a restart. A completed review must pass the checked-file restoration step before the next action, including after a restart. A failed restoration waits for an owner retry against the checked tree. An unreadable stage invalidates the entire history of its run; stop that run and retain its copy without blocking other runs.
- **Agent context:** Mask owner text and agent results by field before the first database write, including a submitted form whose turn is still running. Mask text before truncation and on read for older runs and pending messages. Reject credentials in slice ids and owned paths rather than redirecting work to a replacement name.
- **Turn and writer ownership:** Before a warm send, journal a fingerprint of the last available answer, not its text. Chat activity is not a reply. For text fallback, match the output (or `thread.idle.lastAssistantText` when output is blank) to a newer top-level assistant message in the latest successfully completed turn. When polling before the idle notice with blank output, recover that same message directly from the turn history. If BB has no event API, require a changed answer against a known baseline. A form submitted for this stage needs no text evidence. After a lost spawn reply or restart, look up the journalled key before retrying or failing the stage. Adopt an existing chat; only confirmed absence permits another spawn. Pause and close resolve pending spawns by key without starting work. If lookup or stop is inconclusive, retain the open stage and retry reconciliation; resume must not introduce a second writer.
- **121-Statement SQLite Migration Freeze:** Statements 1–121 from `v1.24.1` are frozen verbatim in `src/shared/earlier-tables.ts` (SHA-256 verified for 1–112 and 1–121); v2 tables (`v2_runs`, `v2_stages`, `v2_lessons`) begin at statement #122.
- **Anti-Loop Owner Gate (`v2-owner-gate.ts`):** After `awaiting_human`, both `continue` and starting a replacement run from the same chat are refused unless a genuine owner message newer than `stoppedAt` or a verified UI owner click authorizes exactly `+1` round. For CLI `continue` only, `--owner-confirmed` also grants one round when BB identifies the caller as `owner-cli` through the VK bridge. Stock BB and unproven callers still need the new owner message. After the last chat read, recheck the origin, stop and spent replies without yielding before saving the run.
- **Dual Lesson Storage:** Hub `v2_lessons` SQLite (deduped by `runId`, top 5 fed into future coder prompts) + atomic host mirror to `.orchestrator/lessons.md` (mirror failure never fails or retries Git delivery) + 1-line lesson included in the PM delivery notice for optional `hindsight_retain`.
- **Legacy UI & Settings Compatibility:** Pre-v2 `::graph-orch` chat cards return `{ kind: "legacy_v1" }` and render a calm read-only archive stub («Запуск прошлой версии — архив»). Existing v1 KV settings hydrate cleanly into v2 roles and separate repair budgets without failing on retired keys. Unrelated child threads receive `{ tools: [], skills: [] }`.

## Acceptance Gate (Live Peintik Exam)

Before calling v2 production-verified on live runs, a clean Peintik run (`gemini-4-hydrogen medium` coder, `gpt-6.3-astra medium` critic, `claude-opus-5-6 high` planner/fixer-strong) must simultaneously satisfy:
- **Wall time:** `20–30 minutes` to delivered `dist/Пейнтик.app`
- **Total agent threads:** `5–10 threads`
- **Expensive model tokens (Opus + Astra):** `< 4.43M` tokens total
- **Quality oracle:** green `swift build`, green `swift test`, universal signed `dist/Пейнтик.app`, `14/14` Russian tools, `15/15` `peintik_oracle.py` checks

## Live Verification Results

- Local suite: `npm run typecheck`, `npm run lint` (`--max-warnings 0`), `npm test` (47 files, 570 tests including 1,000+ `fast-check` runs), `npm run build` — passed on `2026-12-24`.
- 3-OS `test-bench` and live Peintik exam: pending post-commit release mirror sync.
