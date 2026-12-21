# ADR-004: Typed Review Triage, Safety Override, Transient Retries & Opus 5.6

- **Status:** Accepted
- **Date:** 2026-12-21 (`v1.5.0`)
- **Sources:** Anthropic *Machine Trust* (`_uyN-ie7L9g`), Databricks *Agentic Code Review with Omnigent* (`TqWEJhxcWzk`), AWS Kiro *Ship More as a Team of One* (`dhlpFrzDyoU`), PostHog *6,000 PRs* (`bQp756z71R0`), plus live planner probes on commit `3c20ed2`.

## Context
Empirical probing of the v1.4.3 planner by three independent models (`claude-opus-5-6`, `gpt-6.3-astra`, `gemini-4-neon`) reproduced seven live failure modes:
1. Advisory nits on `pass` critics triggered full fixer rounds.
2. A `green` Merge Judge could auto-complete over an unresolved same-round critic blocker.
3. Chronological 14,000-char context truncation dropped the latest critics before `merge_judge` / `recovery_architect`.
4. `MAX_TOTAL_STAGE_SPAWNS = 24` counted zero-LLM host checks, starving L2 fixer escalation.
5. Single transient `429`/timeout errors killed the whole pipeline, and a missing `HANDOFF_STATUS` immediately parked on human intervention.
6. Paraphrased repeat blockers evaded exact-string loop detection.
7. Single-file JWT/auth fixes stayed on `fix` without security review.

## Decision
1. Add `classifyBlockerSeverity` (`actionable_blocker | advisory | missing_evidence | scope_decision`); skip fixer when `pass` critics only emit advisories.
2. Enforce a hard safety override in `progressMergeJudge`: `green` auto-advance is rejected if same-round review critics still have unresolved actionable blockers.
3. Prioritize newest `stage0_verify`, latest-round `review_fanout`, and latest repair records first in `selectUpstreamStageThreads` while keeping older records behind them.
4. Raise `MAX_TOTAL_STAGE_SPAWNS` to `48` and count only LLM threads (`role !== "host"`).
5. Add up to 2 automatic retries on transient errors (`spec_architect`, `plan_critic`, `wave_exec`, `merge_judge`) and 1 automatic recovery round on missing `HANDOFF_STATUS`.
6. Upgrade `detectRepeatedBlockerLoop` with normalized token-overlap Jaccard + file-path matching.
7. Escalate all `highRiskHits.length > 0` fixes (including 1-file auth/JWT/payment edits) and upgrade `DEFAULT_INVERSION_CRITICS` to `claude-opus-5-6`.

## Consequences
- Eliminates false stalls on transient errors, minor review nits, and context truncation while closing a real safety hole on green overrides and 1-file auth fixes.
