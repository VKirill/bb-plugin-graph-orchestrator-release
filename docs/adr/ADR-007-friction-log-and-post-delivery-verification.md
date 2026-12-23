# ADR-007: Structured Friction Log & Post-Delivery Outcome Verification

- **Status:** Accepted; point 2 replaced by [ADR-020](ADR-020-prevention-at-the-earliest-stage.md) in v1.17.0, the hook was never connected
- **Date:** 2026-12-21 (`v1.6.0`)
- **Sources:** Cognition *Do it All with Devin* (`G5HSZdJKzCQ`), Kent C. Dodds *Closing the Agentic Loop* (`Zo4hSRXD1Ww`), Google DeepMind *AFK Engineering Part 1* (`GURwzKssTnk`).

## Context
1. Pipelines previously terminated at `git push` / PR open, leaving post-deploy runtime verification (`/health`, live plugin activation check) unverified.
2. Recurring execution friction (missing env tools, flaky fixtures, slow commands, unclear workspace rules) disappeared into closed thread transcripts instead of turning into fast deterministic checks.

## Decision
1. **Structured Friction Log (`HANDOFF_FRICTION:` + `friction_log` SQLite table):** Parse optional `HANDOFF_FRICTION:` JSON arrays (or single-line entries) from stage thread outputs, persist them in SQLite keyed by `(projectId, runId, stageKey, category)`, and expose them for weekly/nightly distillation into fast `<50 ms` Stage-0 checks or workspace rules.
2. **Post-Delivery Outcome Verification (`verifyPostDelivery`):** Support an optional deterministic post-delivery verification callback/policy (HTTP `/health` endpoint check or zero-LLM verification command) executed right after `deliverAndCleanup` succeeds; record the verification receipt alongside delivery status and downgrade to `awaiting_human` if live post-delivery health fails.

## Consequences
- Closes the feedback loop beyond `git push` to real runtime verification.
- Turns recurring agent execution pain into durable, low-cost deterministic guardrails over time.
