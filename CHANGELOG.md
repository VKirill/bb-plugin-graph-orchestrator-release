# Changelog — Graph Orchestrator (`bb-plugin-graph-orchestrator`)

All notable changes to `bb-plugin-graph-orchestrator` are documented here with **what changed**, **why / what incident triggered it**, and **which engineering talks or ADRs informed the design**.

Format: `[version] — YYYY-MM-DD` · Every release MUST update this file and reference any new or updated ADR in [docs/adr/](docs/adr/README.md).

---

## [1.8.0] — 2026-12-22

### Why this release exists
Finished orchestration runs already persisted remarks and errors, but nothing turned them into owner-readable lessons. `collectResolvedFixEpisodes` covered only remarks closed by a passing fixer, so failed runs left episodes saying little more than “finished with failed”. A local Haiku night-reviewer prototype tuned on 17 real runs showed that a constrained extract → check → judge → confirm flow can produce useful lessons, while the existing 60 second nightly job was too short for a real review batch. See [ADR-009](docs/adr/ADR-009-night-reviewer-lessons.md).

### Added
- **Night Reviewer lesson pipeline (`src/modules/night-reviewer/`):** once a night, terminal handoff runs with changed evidence are converted into bounded redacted evidence, reviewed by `claude-haiku-5-5` through the tool-less Claude Code CLI on a working enrolled host, validated deterministically, corrected by a second model pass, deduplicated against same-target lessons, and stored with Russian owner summaries.
- **Atomic lesson storage:** new `night_review_*` tables persist nights, canonical lessons, distinct run counts, merge variants, related-but-unconfirmed pairs, hidden owner rejections, and per-run evidence hashes; each run's lessons and evidence hash commit in one transaction.
- **Nightly schedule and controls:** `night-reviewer-nightly` runs at `03:30` after the dreamer with a 600 second timeout, is gated by `nightlyDistillerEnabled`, allows only one night at a time, caps a normal night at 10 new lessons, and leaves remaining runs for the next night. Added setting `nightReviewerModel` (default `claude-haiku-5-5`).
- **RPC and CLI inspection:** added `nightReviewerListLessons`, `nightReviewerGetLastNight`, `nightReviewerHideLesson`, and `nightReviewerRunNight`; added `bb graph-orchestrator lessons [--json]` and `bb graph-orchestrator night-review [--run <runId>] [--backfill] [--dry-run]`.

### Fixed
- **Crash-safe night locking and complete scanning:** stale `running` night rows left by a process crash are reclaimed as failed instead of blocking every later night, with heartbeats protecting long active backfills from false reclamation. Pipeline scanning is paginated past already reviewed rows so ordinary later nights still reach older unreviewed runs and `--backfill` really reaches runs beyond the first scan page.
- **Trustworthy review corrections and repeat checks:** checker corrections with invalid non-empty fields are retried rather than silently ignored, any judge answer that invents an unoffered closest lesson leaves the run unreviewed, and reusable-rule validation now catches POSIX and Windows paths, file-line references, textual line references, and long hexadecimal hashes.
- **Inspectable dry-runs and bounded lesson context:** `--dry-run` output now carries and prints the proposed new/repeat lessons without storing them or mutating a stale running-night row. Owner lesson listings prioritize lessons repeated in the latest night, while the extract prompt uses a newest-first host-sized subset of visible known lessons; hidden owner rejections remain authoritative in the repeat pool without inflating extract context.
- **Hardened remark parsing, CLI result parsing, correction schema checks, and evidence sizing:** `isRealRemark` now accepts bracket-tagged reviewer remarks such as `[P1] ...` while still filtering JSON array lines; host result parsing rejects truncated or array-wrapped JSON inside valid CLI envelopes as `malformed`; checker corrections re-validate against the full `nightLessonProposalSchema` and contract field length caps (`when` <= 600, `cause` <= 1200, `ownerRu` <= 800) with retry/drop on failure; and `buildEvidence` plus `formatExtractPromptInput`/`formatCheckPromptInput` bound oversized multi-stage runs well below the 200,000-character host input limit.
- **No lost reviews from labelled prose, long skip lists, or relative paths:** remarks such as `Regression: 500 errors ...` are no longer mistaken for JSON property lines (an unquoted key counts as JSON only when the rest of the line is a JSON value or opening bracket); extract and check answers have no fixed cap on `skipped`, `lessons`, or `results`, so a correct answer for a run with many remarks is not rejected (lessons are still trimmed to 5 per run); and reusable-rule validation also rejects backslash paths, relative paths from source roots or with file-like segments (`src/modules/night-reviewer`), and `file.ts#L42` anchors, while plain word pairs like `agent/orchestrator` stay allowed.

### Fixed after the first real Haiku trial (run `night-reviewer-haiku-20261222`)
The finished module was run against 12 real past runs with real `claude-haiku-5-5`. Ten runs were reviewed and produced 31 good lessons, confirming the prompts and flow; the trial and a cold review also exposed seven defects, all fixed here without changing the four prompts:

- **Parallel run review (defect 1):** one run used to be reviewed fully before the next started, so one run took about 45 seconds and 7 runs did not finish inside the 280 second night budget (the prototype reviewed 12 runs in about 90 seconds). Extract and check of different runs and the forward judge calls of one run's lessons now run in parallel under the existing 6-call limiter, while the repeat decision against lessons stored earlier the same night plus the atomic commit stay serialized in one step that re-judges still-new proposals against anything committed since the parallel snapshot. Two runs reviewed at the same time that surface the same mistake therefore end as one lesson linked to both runs, independent committed-pool re-judges inside that serialized step run in parallel, same-run merge/`relatedTo` references are retargeted when their proposed target is itself folded into an existing lesson, and a failing parallel judge waits for its sibling calls to settle before the night unlocks. Stats and the repeat pool move only after a successful commit, and a new run is not started once stored plus in-progress runs reach the new-lesson cap, so the cap is never overshot by runs that had not started while runs already in progress still finish and store theirs.
- **Lenient `skipped` list (defect 2):** Haiku sometimes returns `skipped[].evidence` as an array of ids instead of a string, which used to reject the whole extract answer and lose every lesson of that run (5 good lessons in one trial run). The schema now accepts a string or an array and never rejects the answer because of anything in the log-only `skipped` list, while malformed `lessons` still leave the run unreviewed.
- **Mostly-Cyrillic language validation (defect 3):** `validateLesson` used to reject English lessons that quote a few Russian words (such as a caller's phrase inside `cause`) because any 4 Cyrillic letters fired "not in English", which cost 2 good lessons. A field is now rejected only when it is mostly Cyrillic.
- **Decimal amounts are not commit hashes (defect 4):** the run-specific-detail pattern treated any plain decimal number of 7 or more digits as a commit hash, so a money rule quoting the amount `80000000000001` was dropped. A hash now must contain at least one letter `a-f`; `deadbeef` and mixed hashes stay rejected.
- **SIGKILL escalation for stuck model children (defect 5):** timeout, abort, and output overflow used to send only SIGTERM and then wait for `close`, so a child that ignores SIGTERM could hang the whole night. The host runner now escalates to SIGKILL after a short grace period and settles the call even if `close` never arrives, keeping Windows behavior intact; an abort or overflow that starts before the deadline keeps its own classification even when the escalation window crosses that deadline.
- **`ok: true` with a real fix counts as a correction (defect 6):** a check result with `ok: true` but a non-empty changing fix used to keep the uncorrected text. Any non-empty fix that changes a field is now treated as a correction and validated like one.
- **Evidence hash covers every remark (defect 7):** only the first 20 remarks per stage used to reach the evidence text and the hash covered the text alone, so a change in remark 21 or later never triggered a new review. The hash now covers all real remarks and errors after redaction independent of what fits in the text, and the evidence text states how many remarks were left out.
- **Empty checker rejection no longer blocks a later approval:** in the real-model trial a good lesson was dropped after round 1 answered `ok:false` with an empty fix and round 2 approved it. A correction is now required only when the checker actually changes a correctable field, so an empty rejection is retried once without poisoning the later approval, while a previously invalid changing correction still cannot be approved away with an empty fix.
- **Deterministic SIGKILL-deadline tests:** the two host-runner tests covering abort or overflow classification during SIGKILL escalation were made deterministic under load.

### Constraints
- Lessons are only stored and shown. They are deliberately not fed into stage prompts, warmup context, `RULES.md`, skills, or memory-hub episodes until the owner validates their quality.
- Tests and fixtures use invented run records only; private prototype `data/` and `results/` material was not copied.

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
