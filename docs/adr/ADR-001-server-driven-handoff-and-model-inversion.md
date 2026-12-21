# ADR-001: Server-Driven Handoff State Machine & Cross-Family Model Inversion

- **Status:** Accepted
- **Date:** 2026-12-18 (updated 2026-12-21)
- **Sources:** Factory *Earning Autonomy: From Missions to Workstreams* (`PEkRWqhBbl4`), PostHog *Our Agents Shipped 6,000 PRs* (`bQp756z71R0`), Qodo *Should This Merge?* (`u97zh6Rx8to`), Rexmore *Three Levels of Review* (`dYh7TQkuYFE`), IBM *Coding Agent Harness From an Empty Loop* (`hUCn9ZnXujQ`).

## Context
Single long chat sessions degrade on multi-step engineering tasks (context rot, self-confirmation bias where a model approves its own bugs, and manual human relaying between stages).

## Decision
1. Separate the human-facing **AI-PM thread** from a **deterministic server-side state machine** (`handoff-state-machine.ts` + `handoff-driver-service.ts`) that listens to child-thread completions and advances stages autonomously.
2. Execute work in clean-context stages: `research_fanout → spec_architect ↔ plan_critic → wave_exec → stage0_verify (zero-LLM) → review_fanout → fixer / recovery_architect → merge_judge`.
3. Enforce **cross-family model inversion** (`stage0-and-inversion.ts`) so the author model family never self-certifies its own output, and gate all paid LLM reviews behind zero-LLM deterministic Stage-0 verification (`typecheck`, `lint`, `test`, `git diff --check`).

## Consequences
- Clean context per phase prevents context degradation across long multi-wave runs.
- Every transition is auditable, replayable, and restart-proof via SQLite + watchdog reconciliation.
- Requires disciplined prompt budgets and noise filtering (addressed in ADR-004 and ADR-006) so the state machine does not over-ceremonialize trivial changes.
