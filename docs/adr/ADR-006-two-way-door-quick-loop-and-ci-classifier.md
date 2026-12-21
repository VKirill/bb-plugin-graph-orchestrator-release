# ADR-006: Two-Way Door Quick-Loop, CI Failure Classifier & Hung-Thread Watchdog

- **Status:** Accepted
- **Date:** 2026-12-21 (`v1.6.0`)
- **Sources:** Kent C. Dodds *Closing the Agentic Loop* (`Zo4hSRXD1Ww`), Sonar *Hands-on Gitar: AI Code Verification Agent for Your CI* (`d9EXwn1Eshs`), Google DeepMind *I deleted 90% of my harness* (`AnUH-wLTizU`), UiPath *Your Automation Is Overthinking It* (`L7hEflQAQeg`), AWS Kiro *Ship More as a Team of One* (`dhlpFrzDyoU`).

## Context
1. Reversible, low-risk, small changes (e.g., 1–2 file UI toggles or localized bug fixes) were paying the full 8–14 thread tax of architectural planning and 3-critic fan-outs.
2. Stage-0 CI failures did not distinguish flaky runner/network tests from true code regressions, wasting LLM fixer rounds on flakes.
3. The 1-minute watchdog recovered missed `idle`/`failed`/`archived` events but never detected threads stuck silently in `running` forever.

## Decision
1. **Two-Way Door `quickLoopEligible` (`auto-triage.ts` + `handoff-state-machine.ts` + `handoff-driver-service.ts`):** Triage marks strictly low-risk, small, single-module, reversible `fix` pipelines (`riskTier === "low"`, `sizeTier === "small"`, `<= 2` files, `highRiskHits.length === 0`, `!designNeeded`, `!rootCauseUncertain`) as `quickLoopEligible = true`. Inside `startPipeline`, quick-loop activates automatically once the project earns low-risk trust (`cleanStreak >= 3`, `totalReverts === 0` in `autonomy_track_record`, Anthropic *Machine Trust*). When active, `review_fanout` runs a single focused critic (`code-critic` or `visual-critic`) instead of multi-critic ceremony, while preserving zero-LLM Stage-0 verification and Merge Judge safety checks.
2. **CI Failure Classifier (`classifyStage0Failure`):** Classify Stage-0 failures into `infra_ci`, `flaky_test`, or `code_regression`. On `flaky_test` (first occurrence in a round), automatically re-run zero-LLM Stage-0 once before spawning an LLM fixer. Tag `infra_ci` failures explicitly so the fixer repairs runner/config limits rather than mutating application code.
3. **Hung-Thread Stall Watchdog (`reconcileRunningPipelines`):** Any running stage thread exceeding the configurable stall threshold (`staleThreadTimeoutMs`, default 25 minutes) without completing is transitioned as a transient timeout failure (`thread.failed` with `stage thread stalled/timed out`), triggering automatic transient retry or clean recovery instead of hanging indefinitely.

## Consequences
- Cuts latency and token cost dramatically on reversible small fixes without weakening verification on medium/high-risk work.
- Prevents flaky CI failures and silent hung threads from stalling autonomous runs.
