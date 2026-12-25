# ADR-037: One Reviewer, a Warm Author and Less Waiting

- **Date:** 2026-12-24
- **Release:** v1.24.1
- **Builds on:** [ADR-011](ADR-011-own-working-copy-and-reviewed-change.md), [ADR-013](ADR-013-stage-results-as-a-form.md), [ADR-016](ADR-016-the-effect-decides.md)
- **Supersedes in part:** [ADR-010](ADR-010-autonomous-closing-rounds.md), [ADR-012](ADR-012-task-cards-and-route-by-files.md), [ADR-015](ADR-015-accepted-cards-do-not-wait.md), [ADR-019](ADR-019-each-card-has-its-own-repairs.md), [ADR-022](ADR-022-independence-is-held-by-the-program.md), [ADR-027](ADR-027-the-checks-of-any-project.md), [ADR-032](ADR-032-a-big-plan-is-carried-out-in-parts.md), [ADR-033](ADR-033-models-nobody-chose.md)

## Status

Superseded by [ADR-038](ADR-038-v2-lean-programming-orchestrator.md). The owner asked to rethink the orchestrator from first principles, on real runs and real files: more effect without more resources, and to say which stages are not needed at all.

### Post-Release Empirical Benchmark (`v1.24.1` on Peintik)

Running `v1.24.1` on the same Peintik `docs/SPEC.md` cut wall time from `489.2 min` to **`84 min`**, threads from `193` to **`53`**, and tokens from `83.35M+` to **`77.15M`** (including **`27.66M`** Opus+Astra tokens and `19,838` Swift LOC), but still looped 5 rounds on `CopyWriter.swift` and finished slower and far more expensive than solo Opus (`21.7 min`, `2` threads, `4.43M` tokens). That measurement motivated the full v2 architectural simplification in [ADR-038](ADR-038-v2-lean-programming-orchestrator.md).

## Context

The same specification of a paint program for the Mac was built twice and both results were measured.

**Through the orchestrator, v1.24.0** (run `peintik-20261224`, 8 coding pipelines):

| Measured | Value |
|---|---|
| Wall time | 489.2 min (8 h 09 min) |
| LLM threads | 193 |
| Recorded tokens | 83.35M+ (74.48M in pipelines, 8.87M in the chat of the PM) |
| Critic and judge threads (`gpt-6.3-astra`) | 120 threads, 57.41M tokens, 77.1% of the pipeline tokens |
| Fixer on the critical path | 207.2 min (42.4% of the wall time) |
| Coder waves on the critical path | 168.4 min (34.4%) |
| Both together, in the slow `subq-savant-1.5` | 375.6 min (76.8%), 60–98 small steps per card, 32 invented tool names |
| Review fanout | 59.1 min (12.1%) |
| Checks by program | 2.1 min (0.4%); all 41 runs were empty (`project-checks=none`), Swift was not supported yet |
| Swift code | 25,253 lines (14,011 product, 11,242 tests); 11,514 lines of defensive bloat in 3 files |
| First messages to agents (194 threads) | 3.73M characters, median 15.5–25.2 KB |
| Result forms refused | 31 of 245: 26 by a 600-character limit nobody was told, 4 for the same thing in `points` and `findings`, 1 for undocumented fields of `reproduction` |
| `missing_structured_handoff_status` | 2 failures, 19 min lost |
| Blocking findings | 202: 87 (43.1%) exact duplicates between critics of one round, 136 (67.3%) raised in re-reviews and closing rounds (`r1`–`r4`, `c1`–`c4`) |

After 5 pipelines and more than 55 critic threads the toolbar buttons the specification names («Скопировать всё», «Отменить», zoom) were still missing in commit `3534bfb`: the critics checked pieces of a plan, not the owner's `SPEC.md`.

**The control: one coder, one review**, on the same `docs/SPEC.md`:

| Measured | `claude-opus-5-6` alone | One review by `gpt-6.3-astra medium` |
|---|---|---|
| Wall time | 20.25 min | 87.1 s (1.45 min) |
| Tokens | 3.81M | 624,238 |
| Result | 3,884 Swift lines (6.5× smaller), `swift build` 0.85 s, 47/47 tests in 1.19 s, 14/14 tools and 15/15 checks of the specification on the first try (independent black-box check) | 3 real privacy and correctness bugs reproduced (`Picture.swift:254`, `:129`, `:203`) and 2 remarks on the interface, from a 1 KB prompt |

One review cost 92 times fewer tokens than the 120 threads. The two numbers do not cover the same work (one finished build against eight pipelines), and the control is not a run of the code this record describes. They show where the cost was, not what a run costs now.

## Decision

### 1. Measure first, and prove that a run ends

- **The tokens of a chat are read from its stored events** and summed over its sessions, so a reload or a compaction no longer loses what came before. A provider that reports less often than it works is marked `underReportedLikely`; the missing tokens are not recovered. Wall time of every completed stage is logged as `stageTiming` (and hub reconcile attaches event token counts).
- **Generated runs test the state machine** (`fast-check`, 1,000 runs with failures, lost forms, timeouts, reconnects and restarts): every run ends, repairs stay bounded (at most `maxFixRounds` per wave task and whole-change repairs, at most `maxFixRounds * 2` post-review rounds on multi-card runs, at most one `recovery_architect`, zero closing rounds), nothing is delivered without a passing check and review after the last edit (except earned quick-loop), and running work is never started twice.
- **A host that drops again and again no longer gets a new agent every time.** A stage gets at most three replacements, also across reconnects.

### 2. One reviewer, then delivery

- **A new run has one reviewer of another company.** For code it is `code-critic`: it reads the change against the owner's words, the goal and its points, looks for bugs, and checks security and the screen when the change touches them. Texts keep one editor or one reader.
- **No new run gets a merge judge, closing rounds or a card set aside.** Passed checks and a review with nothing open lead to delivery. Open findings are repaired, by default twice at most (the coder, then the stronger model; the settings can change both numbers). On a multi-card run, a stuck card that still repeats the same blocker after its two card repairs may trigger at most one additional fresh-context `recovery_architect` look within the `totalBudget * 2` round cap before the run stops and shows the owner what is open.
- **A reviewer who gives no answer is asked again,** and after a transient fault of the provider started again. Without an answer the run stops; nobody reads the change in their place.
- **One finding is one finding.** Entries with the same place and the same words are joined. `rare_case` and `outside_change` are only written down, also when a reviewer says it in text.
- **From the first repair on the patch holds only what changed** since the files reviewed last (`incrementalFromTree`). Counts and names still cover the whole run.
- **Going on is one ordinary repair round,** after a stop, after "continue" and after a failed delivery.
- **Older rows read as before.** `merge_judge`, `closingRound`, `closingHistory` and `setAside` stay in the schemas; a run of an earlier version keeps its reviewers. No database migration is added.

### 3. A usual model writes, the author repairs, the strong one comes second

- **Open roles that write or read code ask for `medium` effort.** Planning, the plan critic, talk and texts keep `high`. A model whose name marks it as fast is preferred for writing. The owner's choices stay as they are.
- **The stronger repair goes to a strong model of the second company** (`xhigh` or `high`), and the company of the first writer reads that repair. With one company it is the same model with more thought.
- **The author repairs first, in the chat it wrote in:** one card, the whole request, a failed check, or several cards at once. A new chat takes over for the stronger model, after a broken attempt, or when the chat does not take the task.
- **An agent that ends without its form is asked once.** The program waits 5 seconds for a late form, then asks in the same chat.

### 4. A short first message and a form that does not bounce

- **First messages shrank from 15.5–25.2 KB to 4.5–7.4 KB:** about 4.5 KB for a coder or a fixer, 6.2 KB for the first review, 5.9–6.3 KB for a later one, 7.4 KB for the architect.
- **A stage is told only what applies to it:** the desktop rule for Codex only; browser and CSS rules for web changes only; the whole project context only for planning and texts, about 800 characters otherwise, with the No-Gos whole; in a re-review only the points that the previous findings name, except for the one who answers for all of them. The `HANDOFF_STATUS:` lines are left out, because the tool is there.
- **Too long a text is cut at a sentence instead of refused.** `proof`, `why`, `how` and the fields of `reproduction` hold 2,000 characters instead of 600, `whyNotEarlier` 1,000 instead of 400, and the tool names the limits and the fields.
- **A point answered with `missing` becomes its finding by itself** (`goal_point_missing`).
- **`prevention` is owed only by the repair of a reported fault.** A repair round after a review may hand it in.

### 5. Larger slices, side by side

- **A card holds up to 20 files** instead of 5.
- **A cohesive request goes straight to one coder:** one module with up to 20 source files, or two with up to 8, with a known cause, no redesign, no risky file and at most 2,500 characters. A `fix` of that size stays a `fix`.
- **A plan is reviewed only when a wrong one costs much:** high risk, risky files or three and more waves, or when its reviewer has objected before.
- **A big plan builds up to three parts at once.** Parts wait for each other through `dependsOn` or when their `ownsPaths` overlap. A branch that moved meanwhile is merged again, five attempts at most. The check of the whole product goes to one coder without planning.
- **Checks run side by side,** up to four. Checks that share a build output, and a build beside tests or a linter of the same folder, take turns. A linter that the tests surely run first is not run twice. The check of the architecture runs beside them, and the patch is written again only when a check has changed files.
- **In the first rounds of a part of a big plan** a declared `test:changed` replaces the whole tests. The last run of the plan checks everything.
- **A coder hears of a type or lint error before its form is taken,** in its warm chat, unless another coder works in the same copy.
- **Checks are part of the start of the setup.** A project with code is not connected while no check of it can run; checks that no file declares are written to `.orchestrator/checks.json`.

### Rejected

- **Three adapters to the HTTP APIs of providers, and new SQLite columns for them.** One short BB thread of another company gives the same order of saving. It can open the real callers and run a look of its own, needs no new API key, leaves every migration untouched (`tests/migrations-stay.test.ts`) and works on stock BB 0.52.0.
- **Keeping several critics and merging their findings better.** 43.1% of the findings were the same thing twice; the cost was in the reading, not in the merging.
- **Keeping the judge as a safety net.** A reviewer and passed checks already decide: in 15 measured calls after passed checks and reviews the judge never found a defect ([ADR-016](ADR-016-the-effect-decides.md)).

## What earlier records no longer describe

| Record | No longer true for new runs |
|---|---|
| [ADR-010](ADR-010-autonomous-closing-rounds.md) | Closing rounds and the judge that starts them. Activity, evidence, notices, delivery classes and infrastructure waits stay |
| [ADR-012](ADR-012-task-cards-and-route-by-files.md) | 5 files per card, the route table, reviewers added by risk or size, the judge who reads for a silent reviewer |
| [ADR-015](ADR-015-accepted-cards-do-not-wait.md) | A stuck card leaving the run |
| [ADR-019](ADR-019-each-card-has-its-own-repairs.md) | What a judge decides, and a new agent for a repair of several cards. Repairs and commits per card stay |
| [ADR-022](ADR-022-independence-is-held-by-the-program.md) | Which repairs the author does, and where the other reader is taken from. Independence stays |
| [ADR-027](ADR-027-the-checks-of-any-project.md) | A project without checks being connected, and checks one after another |
| [ADR-032](ADR-032-a-big-plan-is-carried-out-in-parts.md) | One build part at a time, closing rounds of a part, cards left out |
| [ADR-033](ADR-033-models-nobody-chose.md) | `high` for every role, the stronger repair staying with the writer's company |

Smaller changes without a note in the record itself: [ADR-001](ADR-001-server-driven-handoff-and-model-inversion.md), [ADR-004](ADR-004-typed-review-triage-and-resilient-planner.md), [ADR-016](ADR-016-the-effect-decides.md) and [ADR-028](ADR-028-a-result-is-proven-in-the-form.md) still count on a merge judge, also for risky runs; [ADR-013](ADR-013-stage-results-as-a-form.md) kept text lines in every prompt as the way out, and [ADR-020](ADR-020-prevention-at-the-earliest-stage.md) with [ADR-018](ADR-018-a-repair-removes-the-condition.md) asked every repair for its prevention.

## Known limits

- **The new loop has not been measured on a live run.** The gates below are still to be passed.
- **One reviewer is one pair of eyes.** What it misses only the checks can catch.
- **No reviewer starts the product any more.** The screen is read in the code; only the coder of a new web screen proves it in a browser.
- **A fast coder does not come by itself** with Claude Code and Codex signed in: only the model each provider recommends is read, and no further provider is asked. Choose it in the settings.
- **An agent started without the tool of the plugin is no longer told the text lines in Turn 1** (to keep first messages short). If it finishes without calling the tool, the 5-second warm reminder (`MISSING_STATUS_NUDGE`) and the early-stage refusal include the exact `HANDOFF_STATUS:` / `HANDOFF_SUMMARY:` / `HANDOFF_BLOCKERS:` lines so it can still submit its verdict in plain text.
- **Event token counts on `stageTiming`** are attached on the hub reconcile sweep; stages finished via live `thread.idle` log `wallMs` without fetching event pages.
- **`ownsPaths` of a part is optional.** Two parts that name none are ordered by `dependsOn` alone, and a merge conflict fails the delivery of the second.
- **Coders that work side by side get no quick self-check,** only the checks after the wave.

## Consequences

- A small run is coder, checks, one reviewer, delivery.
- A run stops for the owner sooner: two repairs, no judge and no closing rounds after them.
- A stuck card holds the others again. The stop shows what is open, and the owner decides.
- The setup asks more of a project before it is connected.

## Proof gates

Passed on this code before release: `npm run typecheck` and `npm run lint` without findings, `npm test` with 223 of 223 files (3,408 tests passed, 1 skipped), `npm run build`. The first-message sizes above were measured on it.

The goal for a live run: less use of the expensive model than one strong coder alone, at most 1.5–2 times its wall time, and real bugs found that it misses.

- [x] **`fast-check`:** the generated runs are part of `npm test`.
- [ ] **Peintik replay** with a fast coder and one strong reviewer of another company, graded by `/tmp/peintik_oracle.py` (copy it out of `/tmp` first), compared with 489.2 min orchestrated and 20.25 min alone.
- [ ] **Regression check:** the reviewer reports the missing toolbar buttons of `3534bfb` (repository `mac-paint-trial`), and holds nothing on 10 clean historical commits.
- [ ] **`test-bench .`** on the pushed commit; add `--targets linux,macos,windows` for all three.
- [ ] **One holdout task** that was not used to design this change.
