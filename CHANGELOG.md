# Changelog — Graph Orchestrator (`bb-plugin-graph-orchestrator`)

All notable changes to `bb-plugin-graph-orchestrator` are documented here with **what changed**, **why / what incident triggered it**, and **which engineering talks or ADRs informed the design**.

Format: `[version] — YYYY-MM-DD` · Every release MUST update this file and reference any new or updated ADR in [docs/adr/](docs/adr/README.md).

---

## [1.7.1] — 2026-12-22

### Why this release exists
Owner requested a full end-to-end prompt audit after catching two verification gaps in `v1.7.0`. The audit uncovered six prompt contradictions/omissions plus missing `npm run build` in Stage-0. See [ADR-008](docs/adr/ADR-008-routing-coder-diet-code-intel-and-sdk.md).

### Added
- **Deterministic `npm run build` in Stage-0 (`stage0-checks.ts`):** Stage-0 now runs `npm run build` (90s timeout, skipping watch scripts) automatically after `typecheck`, `lint`, and `test` whenever `package.json` defines a runnable `build` script.
- **`HANDOFF_FRICTION:` Output Contract (`handoff-prompts.ts`):** Added optional `HANDOFF_FRICTION: ["<concise snag>"]` line to `structuredOutputLines()` so workers/critics actually populate the `friction_log` table wired in `v1.6.0`/`v1.7.0`.

### Changed
- **Full Prompt Audit & Contradiction Fixes (`handoff-prompts.ts`, `onboarding.ts`):**
  - Split `ego-browser` policy: forbids exploratory DOM hunting before reading code, while instructing `feature` + `frontend-design` workers to run ONE batched `ego-browser` (ego-lite) verification pass after edits so `visual-critic` has real rendered proof.
  - Aligned `visual-critic` on `fix` routes so it verifies statically instead of blocking for missing browser screenshots when Stage-0 passed.
  - Clarified `merge_judge` Green Bar: when Stage-0 passed and all critics returned `pass` with zero actionable blockers (non-blocking `[advisory]` notes do not disqualify green), choose `HANDOFF_LANE: green` so autonomous handoff completes instead of false-yellowing.
  - Allowed `spec_architect` to emit `1-5` tasks (previously forced `2-5`), preventing artificial splits on small localized features.
  - Added explicit `Git Boundary` in `wave_exec`/`fixer` forbidding premature `git push`, PR creation, or branch switching.
  - Removed misleading shell-command advice (`rg`/`fd`/`sed`) from Bash-disabled `research_fanout` prompts and updated parent PM `buildDialogModeInstructions` to reflect `v1.7.0` 3-tier routing.

---

## [1.7.0] — 2026-12-22

### Why this release exists
Live BB stage thread audits revealed that localized small features still spawned 3-ray research, `spec_architect` invented redundant verification-only final waves duplicating Stage-0, coders ran 12–45 blind shell/browser commands without RepoWise/GitNexus guidance or upstream research file maps, `server.ts` hardcoded `disableAstGrep: true`, and deleting a parent thread left orphan managed worktrees behind. See [ADR-008](docs/adr/ADR-008-routing-coder-diet-code-intel-and-sdk.md).

### Added
- **Earned Direct Stage-0 Quick-Loop (`autonomy-and-feedback.ts`, `handoff-state-machine.ts`, `handoff-driver-service.ts`):** Low-risk fixes on projects with `cleanStreak >= 5` and `0` reverts now deliver directly after deterministic Stage-0 (`1 coder → Stage-0 → done`) with zero review/judge ceremony.
  - *Informed by:* Anthropic — *Machine Trust* (`_uyN-ie7L9g`), Kent C. Dodds — *Closing the Agentic Loop* (`Zo4hSRXD1Ww`).
- **BB SDK Thread Deletion & Worktree Cleanup (`server.ts`, `handoff-driver-service.ts`):** Wired `bb.events.on("thread.deleted")` and `bb.experimental_hooks.on("thread.delete_finalize")` to stop orphaned active pipelines and clean up managed git worktrees when a parent thread is deleted.
- **Nightly `friction_log` Distillation (`server.ts`, `autonomy-ledger-sqlite-repo.ts`):** `sleep-distiller-nightly` aggregates recurring 24h `HANDOFF_FRICTION` entries (`count >= 2`) and feeds them into `distillerService.recordEvent` as rule candidates.
- **BB SDK Thread Header Strip & Clickable File Links (`graph-thread-header-row.tsx`, `app.tsx`, `graph-orch-directive-card.tsx`):** Registered `app.slots.experimental_threadHeaderRow` showing live stage/status with a 1-click sidebar button, and added clickable `experimental_FileLink` chips for up to 5 changed files parsed from Stage-0 manifests.

### Changed
- **Three-Tier Research Routing (`auto-triage.ts`):** Localized small low-risk features with known files (`1–3` files, `1` module, known cause, non-redesign) skip 3-ray research automatically unless explicitly requested.
- **Coder Diet, Research Map Handoff & Code Intelligence First (`handoff-prompts.ts`):** Forwarded compact `research_fanout` file maps into `wave_exec`, forbade redundant verification-only final wave nodes in `spec_architect` / `plan_critic`, restricted `modern-web-guidance` / `ui-review` hints to `feature` UI tasks, required single narrow slice verification, and added explicit `repowise`, `gitnexus`, and `ast-grep outline` instructions across all code, research, and review stages.

### Fixed
- **Host `ast-grep` Detection (`server.ts`, `repo-grounding-host-repo.ts`):** Flipped `disableAstGrep` default from `true` to `false` in `server.ts` repo grounding and added `~/.cargo/bin/ast-grep` and `~/.local/bin/ast-grep` fallbacks in `resolveAstGrepBinary`.

---

## [1.6.0] — 2026-12-21

### Why this release exists
Completed Phases 1 (tail), 2, and 3 from the 14-talk `@aiDotEngineer` research audit ([docs/ai-engineer-14-new-talks-2026-12.md](docs/ai-engineer-14-new-talks-2026-12.md)) so the orchestrator can close reversible low-risk tasks rapidly, suppress repeated accepted findings across runs, auto-recover flaky CI failures and stalled threads, track earned autonomy by project/risk tier, and record recurring execution friction for distillation.

### Added
- **Finding Decision Ledger (`finding_decisions` SQLite table + stable finding IDs):** Persists accepted risks, deferred advisories, and resolved findings across rounds and runs so critics do not endlessly re-trigger repair loops on already-decided items.
  - *Informed by:* Aviator — *Fighting Slop* (`Hs6nyeN5-bw`, Ankit Jain). See [ADR-005](docs/adr/ADR-005-autonomy-envelope-and-finding-ledger.md).
- **Two-Way Door `quick-loop` fast path (`auto-triage.ts` + `handoff-state-machine.ts`):** Small, low-risk, localized reversible fixes (`riskTier = low`, `sizeTier = small`, 1–2 files, 1 module, no high-risk zones, no redesign) run a lean fast path (`1 worker → Stage-0 → single focused critic → delivery`) instead of spawning 8–14 threads.
  - *Informed by:* Kent C. Dodds — *Closing the Agentic Loop* (`Zo4hSRXD1Ww`), Google DeepMind — *I deleted 90% of my harness* (`AnUH-wLTizU`), UiPath — *Your Automation Is Overthinking It* (`L7hEflQAQeg`). See [ADR-006](docs/adr/ADR-006-two-way-door-quick-loop-and-ci-classifier.md).
- **CI Failure Classifier & Flaky Auto-Retry (`classifyStage0Failure`):** Classifies Stage-0 failures into `infra_ci`, `flaky_test`, or `code_regression`; automatically retries `flaky_test` once before spawning a fixer, and tags `infra_ci` explicitly so the fixer repairs runner/buffer config instead of business logic.
  - *Informed by:* Sonar — *Hands-on Gitar: AI Code Verification Agent for Your CI* (`d9EXwn1Eshs`). See [ADR-006](docs/adr/ADR-006-two-way-door-quick-loop-and-ci-classifier.md).
- **Hung-Thread Stall Watchdog (`reconcileRunningPipelines`):** Detects silent/hung stage threads exceeding the staleness threshold and marks/recovers them automatically instead of leaving pipelines stuck in `running` forever.
  - *Informed by:* AWS Kiro — *Ship More as a Team of One* (`dhlpFrzDyoU`).
- **Persisted `riskTier` & Earned Autonomy Track Record (`autonomy_track_record` SQLite table):** Records clean completions vs. failures/reverts keyed by `(projectId, workType, riskTier)` so autonomy decisions can rely on empirical track record inside human-signed ceilings.
  - *Informed by:* Anthropic — *Machine Trust* (`_uyN-ie7L9g`), Qodo — *Should This Merge?* (`u97zh6Rx8to`). See [ADR-005](docs/adr/ADR-005-autonomy-envelope-and-finding-ledger.md).
- **Structured Friction Log (`HANDOFF_FRICTION:` + `friction_log` SQLite table):** Captures execution/harness pain reported by stage workers for weekly distillation into `<50 ms` deterministic Stage-0 lints.
  - *Informed by:* Kent C. Dodds — *Closing the Agentic Loop* (`Zo4hSRXD1Ww`), Google DeepMind — *AFK Engineering Part 1* (`GURwzKssTnk`). See [ADR-007](docs/adr/ADR-007-friction-log-and-post-delivery-verification.md).
- **Post-Delivery Outcome Verification (`verifyPostDelivery` hook):** Supports deterministic post-delivery verification (custom command or HTTP `/health` check) after git delivery so pipelines verify real runtime outcomes, not just `git push`.
  - *Informed by:* Cognition — *Do it All with Devin* (`G5HSZdJKzCQ`), Kent C. Dodds — *Closing the Agentic Loop* (`Zo4hSRXD1Ww`). See [ADR-007](docs/adr/ADR-007-friction-log-and-post-delivery-verification.md).
- **Permanent Changelog & ADR System (`CHANGELOG.md`, `docs/adr/`):** Added mandatory changelog/ADR discipline in `AGENTS.md` and `.ai-factory/rules/base.md`.

---

## [1.5.0] — 2026-12-21

### Why this release exists
Triggered by two live incidents (a CSS toggle run in `pokecut-theme` and the stage-formatter run in `graph-orchestrator`) plus a 3-model empirical audit (`claude-opus-5-6`, `gpt-6.3-astra`, `gemini-4-neon`) of 14 new `@aiDotEngineer` talks that reproduced 7 planner bugs directly on the state-machine code.

### Added & Fixed
- **Typed blocker severity triage (`classifyBlockerSeverity`):** Separated `actionable_blocker`, `advisory`, `missing_evidence`, and `scope_decision`; `pass` critics with only advisory nits no longer burn repair rounds. (*PostHog `bQp756z71R0`, Databricks Omnigent `TqWEJhxcWzk`, AWS Kiro `dhlpFrzDyoU`.*)
- **Merge Judge green-override safety guard:** Blocked `green` auto-advance whenever same-round review critics still have unresolved actionable blockers. (*Anthropic `Machine Trust` `_uyN-ie7L9g`, Qodo `u97zh6Rx8to`.*)
- **Latest-first evidence retention (`handoff-prompts.ts`):** Reordered `merge_judge` and `recovery_architect` upstream evidence so latest `stage0_verify` and latest-round `review_fanout` critics stay at the top and are never dropped by the 14,000-char cap.
- **Transient 429/timeout auto-retry & missing `HANDOFF_STATUS` recovery:** Up to 2 automatic retries on transient provider errors (`spec_architect`, `plan_critic`, `wave_exec`, `merge_judge`) and 1 automatic repair round when a worker omits `HANDOFF_STATUS`.
- **Semantic repeat-blocker detection & raised LLM spawn cap:** Upgraded `detectRepeatedBlockerLoop` with token-overlap Jaccard + file-path matching; raised `MAX_TOTAL_STAGE_SPAWNS` from `24` to `48` excluding zero-LLM `host` checks so L2 fixer escalation is never starved.
- **High-risk 1-file security floor & critic Bash policy fix:** Escalated even 1-file JWT/auth/payment/migration fixes for security review; removed contradictory `git diff` instruction from Bash-denied critic prompts.
- **Cross-project parent workspace isolation fix:** Verified `ws.projectId === parsed.projectId` before inheriting parent `environmentId`/`workspacePath`, fixing worktree skip when launching from a Personal PM thread.
- **Claude Opus 5.6 integration:** Upgraded `DEFAULT_INVERSION_CRITICS` to `claude-opus-5-6` (`anthropic` family) alongside Claude Code `2.1.354` on Mac mini and OVH.
- See [ADR-004](docs/adr/ADR-004-typed-review-triage-and-resilient-planner.md).

---

## [1.4.3] — 2026-12-21

### Why this release exists
Stage threads displayed raw `<role_boundary>`, `<handoff_context>`, `<stage_mission>` XML tags and raw `HANDOFF_*` footers as walls of text in BB chat.

### Added & Fixed
- **Non-destructive stage thread UI formatter (`app.contentScripts.register`):** Transforms stage prompts into Russian-labeled collapsible cards (`Задача`, `Границы роли`, `Контекст и требования`, `Инструкция этапа`, `Исходный промпт`) and trailing `HANDOFF_*` footers into colored verdict badges + collapsible `Задачи волн (N)` lists without altering model prompts or breaking BB React reconciliation.
- Fixed edge cases caught in cold review: image-only body before `<br>HANDOFF_STATUS`, live click delegation + `href` mutation tracking for links in mixed paragraphs, and last-wins parsing on duplicate `HANDOFF_BLOCKERS` lines.
- Added `silent: "passed-only"` to `vitest.config.ts` to prevent Stage-0 `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` (1.3 MB → 8.8 KB stdout) without hiding test failure logs.

---

## [1.4.0 – 1.4.2] — 2026-12-20 .. 2026-12-21
- **v1.4.2 (`f3f6ade`):** Expanded desktop composer popup to full width with 2-column grid.
- **v1.4.1 (`ae2f3a5`):** Polished mobile directive card actions/status/error details and bounded parent notices.
- **v1.4.0 (`06395af`):** Resilient wave blocked/fail recovery, Stage-0 branch-commit manifest, and partial-critic fault tolerance.

## [1.2.0 – 1.3.2] — 2026-12-19 .. 2026-12-20
- **v1.3.0 – 1.3.2 (`a7903c2`, `75a90c6`, `7703a21`):** Clean AIF-style task-plan handoff, scoped context hygiene, Wave 2+ parallel dispatch unlock, clickable stage thread chips with native BB provider logos.
- **v1.2.2 – 1.2.4 (`aa7eddf`, `699eba8`, `b6129e8`):** Plan Diet (preventing architects from dumping full code into wave prompts), SMA Check-Revise-Escalate plan critic loop, tolerant `HANDOFF_WAVE_TASKS` parsing, restart-proof reconciliation watchdog.
- **v1.2.0 – 1.2.1 (`074b921`, `b678748`):** Deterministic server-side auto-triage and tighten-only route escalation; real `architectureSummary` extraction. (*Factory `PEkRWqhBbl4`, PostHog `bQp756z71R0`.*)

## [0.9.0 – 1.1.3] — 2026-12-18 .. 2026-12-19
- **v1.1.0 – 1.1.3:** 3-ray parallel research fan-out (`research-arch`, `research-patterns`, `research-deps`), English-docs / Russian-chat language policy, Turn-1 AI-PM instructions injection.
- **v1.0.0 – 1.0.4:** Recovery Architect loop-breaker, real zero-LLM Stage-0 verification, N-coder → M-fixer two-tier escalation, project-local skills, mobile composer UI polish.
- **v0.9.0 (`2c1a1b2`):** Configurable Git/GitHub delivery policy, native BB managed worktrees, auto-commit/PR/merge delivery. (*Sonar Safe Software Factory `c3Zw3I_aowU`, Factory `PEkRWqhBbl4`.*)
