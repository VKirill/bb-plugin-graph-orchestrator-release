# AI Engineer 14-Talk Research Synthesis & v1.5.0 Upgrades (2026-12-21)

Synthesis of 14 unanalyzed `@aiDotEngineer` talks evaluated independently across three model families (`claude-opus-5-6`, `gpt-6.3-astra`, `gemini-4-neon`) and mapped directly to `bb-plugin-graph-orchestrator`.

## Talks Analyzed

- **Angle A — Autonomy, Trust & Hierarchy (`claude-opus-5-6`):** Anthropic *Machine Trust* (`_uyN-ie7L9g`), Cognition *Do it All with Devin* (`G5HSZdJKzCQ`), AWS Kiro *Ship More as a Team of One* (`dhlpFrzDyoU`), AWS Kiro *Build Your First Kiro Crew App* (`5jxA7FRxFso`).
- **Angle B — Code Review, Anti-Slop & CI Self-Healing (`gpt-6.3-astra`):** Databricks *Agentic Code Review with Omnigent* (`TqWEJhxcWzk`), Sonar *Hands-on Gitar* (`d9EXwn1Eshs`), Aviator *Fighting Slop* (`Hs6nyeN5-bw`), Tracetoon *Warning: This Pull Request Contains Graphic Content* (`8DEN90VhnRo`).
- **Angle C — AFK Engineering, Closed Loops & Harness Simplicity (`gemini-4-neon`):** Databricks *Rise of the Agent Workforce* (`1KedACPCONk`), Google DeepMind *AFK Engineering Parts 1 & 2* (`GURwzKssTnk`, `8y9S9nh60zQ`), Kent C. Dodds *Closing the Agentic Loop* (`Zo4hSRXD1Ww`), IBM *Coding Agent Harness From an Empty Loop* (`hUCn9ZnXujQ`), UiPath *Your Automation Is Overthinking It* (`L7hEflQAQeg`).

## Implemented in v1.5.0

1. **Typed blocker triage (`classifyBlockerSeverity`):** Separates `actionable_blocker`, `advisory`, `missing_evidence`, and `scope_decision`; `pass` critics with only advisory nits no longer burn repair rounds.
2. **Merge Judge safety override:** A `green` judge verdict cannot auto-complete while same-round review critics still report unresolved actionable blockers.
3. **Latest-first evidence retention:** `merge_judge` and `recovery_architect` always keep latest `stage0_verify`, latest-round `review_fanout`, and latest repair evidence inside the 14,000-char context budget.
4. **Resilient transient retries & missing-status recovery:** Transient `429`/timeout errors retry up to 2× per stage instead of aborting the pipeline; a worker that completes cleanly without `HANDOFF_STATUS` triggers one automatic verification recovery before escalating.
5. **Semantic loop detection & realistic LLM spawn cap:** `detectRepeatedBlockerLoop` catches paraphrased repeat blockers via token overlap + file-path matching; `MAX_TOTAL_STAGE_SPAWNS` raised to `48` and counts only LLM-spawned threads (`role !== "host"`).
6. **High-risk security floor & critic policy hygiene:** Even 1-file JWT/auth/payment/migration fixes escalate for security review; critic prompts no longer contradict Bash-denied sandbox policies.
7. **Cross-project worktree isolation & Stage-0 CI tagging:** `startPipeline` verifies `ws.projectId === parsed.projectId` before inheriting parent workspace fields, preventing wrong-project checkout contamination; Stage-0 runner/buffer errors are tagged `[infra-ci]`.
8. **Claude Opus 5.6 integration:** `DEFAULT_INVERSION_CRITICS` upgraded to `claude-opus-5-6` (`anthropic` family).
