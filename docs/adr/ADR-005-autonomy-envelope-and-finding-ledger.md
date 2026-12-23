# ADR-005: Finding Decision Ledger & Earned Autonomy Track Record

- **Status:** Accepted
- **Date:** 2026-12-21 (`v1.6.0`)
- **Sources:** Aviator *Fighting Slop* (`Hs6nyeN5-bw`), Anthropic *Machine Trust* (`_uyN-ie7L9g`), Qodo *Should This Merge?* (`u97zh6Rx8to`).

Since v1.22.0 both ledgers are kept by section and stand in new tables, see [ADR-030](ADR-030-a-section-stands-on-its-own.md).

## Context
Without persistent memory of finding dispositions, critics repeatedly re-flag accepted risks or scope approvals (such as `vitest.config.ts`) across rounds and future runs. Similarly, global boolean `allowGreenAutoAdvance` treats a brand-new high-risk project identically to a low-risk repository with 20 consecutive clean deliveries.

## Decision
1. **Finding Decision Ledger (`finding_decisions` SQLite table):** Compute a deterministic `findingId` hash from normalized finding tokens + file references. Persist dispositions (`accepted_risk`, `deferred`, `resolved`, `suppressed`) scoped to `(projectId, findingId)` with optional expiry and reason. Before spawning a fixer or blocking merge, filter out findings already recorded as `accepted_risk` or `deferred` (still surfacing them transparently as noted items for the judge).
2. **Persisted `riskTier` & Earned Autonomy Track Record (`autonomy_track_record` SQLite table):** Store `riskTier` (`low | medium | high`) on `handoff_pipelines` and record terminal run outcomes (`clean_pass`, `human_override`, `failed`, `reverted`) keyed by `(projectId, workType, riskTier)`. Expose an evidence-based autonomy recommendation (`base`, `granted`, `ceiling`) where clean streaks can widen low/medium autonomy and any revert or failure immediately demotes trust back to base. Since v1.17.0 reverts are recorded and trust can be earned again, see [ADR-020](ADR-020-prevention-at-the-earliest-stage.md).

## Consequences
- Eliminates repetitive argument loops between critics and fixers on previously accepted tradeoffs.
- Grounds auto-advance trust in empirical project track record rather than a blind global flag.

## Corrected in v1.20.0

Nothing wrote accepted findings until this release, and a result the owner took with an open finding counted as a clean run. Both are repaired in [ADR-022](ADR-022-independence-is-held-by-the-program.md).
