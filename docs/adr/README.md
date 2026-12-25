# Architecture Decision Records (ADRs)

Every architectural decision in `bb-plugin-graph-orchestrator` is recorded here with **context**, **external talks / empirical evidence**, **decision**, and **consequences**.

> [!IMPORTANT]
> **Maintenance Rule:** Any change that alters pipeline routing, state-machine transitions, review/verification gates, memory/storage schemas, or autonomy policies MUST add or update an ADR here and record an entry in [CHANGELOG.md](../../CHANGELOG.md).

## Index

| ADR | Status | Title | Key Sources / Talks |
|---|---|---|---|
| [ADR-001](ADR-001-server-driven-handoff-and-model-inversion.md) | Accepted | Server-Driven Handoff State Machine & Cross-Family Model Inversion | Factory (`PEkRWqhBbl4`), PostHog (`bQp756z71R0`), Qodo (`u97zh6Rx8to`), Rexmore (`dYh7TQkuYFE`) |
| [ADR-002](ADR-002-managed-worktrees-and-git-delivery.md) | Accepted | Native BB Managed Worktrees & Configurable Git Delivery | Sonar (`c3Zw3I_aowU`), Factory (`PEkRWqhBbl4`), DeepMind (`GURwzKssTnk`) |
| [ADR-003](ADR-003-stage-thread-ui-formatting.md) | Accepted | Non-Destructive Content Script Formatting for Stage Threads | Live BB operator UX audit (2026-12-21) |
| [ADR-004](ADR-004-typed-review-triage-and-resilient-planner.md) | Accepted | Typed Review Triage, Safety Override, Transient Retries & Opus 5.6 | Anthropic (`_uyN-ie7L9g`), Databricks (`TqWEJhxcWzk`), Kiro (`dhlpFrzDyoU`), 3-model live planner audit |
| [ADR-005](ADR-005-autonomy-envelope-and-finding-ledger.md) | Accepted | Finding Decision Ledger & Earned Autonomy Track Record | Aviator (`Hs6nyeN5-bw`), Anthropic (`_uyN-ie7L9g`), Qodo (`u97zh6Rx8to`) |
| [ADR-006](ADR-006-two-way-door-quick-loop-and-ci-classifier.md) | Accepted | Two-Way Door Quick-Loop, CI Failure Classifier & Hung-Thread Watchdog | Kent C. Dodds (`Zo4hSRXD1Ww`), Sonar Gitar (`d9EXwn1Eshs`), DeepMind (`AnUH-wLTizU`), UiPath (`L7hEflQAQeg`), Kiro (`dhlpFrzDyoU`) |
| [ADR-007](ADR-007-friction-log-and-post-delivery-verification.md) | Accepted | Structured Friction Log & Post-Delivery Outcome Verification | Cognition/Devin (`G5HSZdJKzCQ`), Kent C. Dodds (`Zo4hSRXD1Ww`), DeepMind (`GURwzKssTnk`) |
| [ADR-008](ADR-008-routing-coder-diet-code-intel-and-sdk.md) | Accepted | Three-Tier Routing, Coder Diet, Code-Intelligence Prompts & BB SDK Lifecycle Hooks | Live Thread Audit, Anthropic (`_uyN-ie7L9g`), Kent C. Dodds (`Zo4hSRXD1Ww`), `@get-bb/plugin-sdk@0.6.255` |
| [ADR-009](ADR-009-night-reviewer-lessons.md) | Accepted | Night Reviewer Lessons, Atomic Evidence Hashes & Enrolled-Host Haiku Isolation | 17-run local prototype audit, `collectResolvedFixEpisodes` gap analysis |
| [ADR-010](ADR-010-autonomous-closing-rounds.md) | Partially superseded by ADR-037 | Autonomous Closing Rounds, Delivery Recovery, Stall Evidence & Guaranteed Parent Notices | 33-run live hub audit, 8 `merge_judge` human stops, duplicate-worker incident |
| [ADR-011](ADR-011-own-working-copy-and-reviewed-change.md) | Accepted | Own Working Copy per Run, One Change File for Reviewers & Real Agent Limits | 21-run timing audit, 87-review prompt audit, live tool-limit probes, Sonar (`c3Zw3I_aowU`), Factory (`PEkRWqhBbl4`) |
| [ADR-012](ADR-012-task-cards-and-route-by-files.md) | Partially superseded by ADR-037 | Task Cards, a Route Chosen by Files & Findings That Keep Their Number | 21-run timing audit, 87-review prompt audit, first live run on v1.10, BMAD, SMA, Nick and hive orchestrators |
| [ADR-013](ADR-013-stage-results-as-a-form.md) | Accepted | Stage Results Come in a Form, Text Is the Way Out | First live run with cards, owner review of v1.11, Nick, SMA, lee-to and hive orchestrators |
| [ADR-014](ADR-014-why-a-line-exists.md) | Accepted | A Line of Code Leads to Its Reason, and AGENTS.md Stays Small | Owner questions of 2026-12-22, 16 public AGENTS.md histories, writing rules of nine systems, 59 own projects compared with git |
| [ADR-015](ADR-015-accepted-cards-do-not-wait.md) | Partially superseded by ADR-037 | Accepted Cards Do Not Wait for a Stuck One | Timings of the first three live runs with cards |
| [ADR-016](ADR-016-the-effect-decides.md) | Accepted | The Effect of a Finding Decides What Holds a Run | 49 repeated review rounds and 15 judge calls on the live hub, first run with four cards |
| [ADR-017](ADR-017-collisions-from-live-runs.md) | Accepted | Collision Warnings Come From the Runs That Are at Work | Run `live-collisions-and-reports-20261222` |
| [ADR-018](ADR-018-a-repair-removes-the-condition.md) | Accepted | A Repair Removes the Condition That Failed | Run `notes-roadmap-english-20261222`, 149 findings of later review rounds, a trial with nine fixers |
| [ADR-019](ADR-019-each-card-has-its-own-repairs.md) | Partially superseded by ADR-037 | Each Card Has Its Own Repairs and Its Own Commit | Timings of 25 rounds with checks, first four live runs with cards |
| [ADR-020](ADR-020-prevention-at-the-earliest-stage.md) | Accepted | A Mistake Is Prevented at the Earliest Stage, and What Happens After Delivery Counts | Shift-left rule of the owner, 2026-12-23 |
| [ADR-021](ADR-021-a-fast-model-in-the-shadow.md) | Accepted as a trial | A Fast Model Is Tried in the Shadow First | Trial with 24 invented requests and 14 findings |
| [ADR-022](ADR-022-independence-is-held-by-the-program.md) | Partially superseded by ADR-037 | Independence, Accepted Findings and the Reviewers' Folder Are Held by the Program | Comparison with other conveyors, 2026-12-22 |
| [ADR-023](ADR-023-one-source-for-what-belongs-together.md) | Accepted | What Belongs Together Has One Source | Review of the whole plugin by eight reviewers, 2026-12-23 |
| [ADR-024](ADR-024-the-manual-pipeline-is-removed.md) | Accepted | The Manual Pipeline Is Removed | Usage on the live hub, review of the whole plugin, decision of the owner, 2026-12-23 |
| [ADR-025](ADR-025-one-setup-and-an-architecture-to-strive-for.md) | Accepted | One Setup With the Steps of AI Factory, and an Architecture the Program Holds | 35 skills of AI Factory read and checked, 72 sources on architecture, 8 chats of real runs, wish of the owner, 2026-12-23 |
| [ADR-026](ADR-026-settings-of-one-project.md) | Accepted | What Differs From Project to Project Is Kept by the Hub or Asked of the Project | Delivery reproduced on real repositories, wish of the owner, 2026-12-23 |
| [ADR-027](ADR-027-the-checks-of-any-project.md) | Partially superseded by ADR-037 | The Checks of Any Project | Survey of the owner's 96 repositories, comparison with AI Factory, 2026-12-23 |
| [ADR-028](ADR-028-a-result-is-proven-in-the-form.md) | Accepted | A Result Is Proven in the Form, and Measured by the Owner's Words | Comparison with AI Factory by two models, 2026-12-23 |
| [ADR-029](ADR-029-a-run-nobody-needs-is-closed.md) | Accepted | A Run Nobody Needs Is Closed | Screenshots and wish of the owner, 22 open runs on the live hub, 2026-12-23 |
| [ADR-030](ADR-030-a-section-stands-on-its-own.md) | Accepted | A Section Stands on Its Own | Sections of the owner and the live hub counted, 2026-12-23 |
| [ADR-031](ADR-031-the-word-of-the-owner-is-carried-out-by-the-program.md) | Accepted | The Word of the Owner Is Carried Out by the Program | Wish of the owner, answers of GitHub's command line, workflows of the owner's projects, 2026-12-23 |
| [ADR-032](ADR-032-a-big-plan-is-carried-out-in-parts.md) | Partially superseded by ADR-037 | A Big Plan Is Carried Out in Parts, Without a Person in Between | What the owner wants the plugin to be, 2026-12-23 |
| [ADR-033](ADR-033-models-nobody-chose.md) | Partially superseded by ADR-037 | Models Nobody Chose Are Picked by the Program | Wish of the owner, a clean BB 0.52.0 without a signed-in provider, 2026-12-23 |
| [ADR-034](ADR-034-the-card-says-who-a-rule-comes-from.md) | Accepted | The Card of a Project Says Who a Rule Comes From | A ban nobody had asked for in six files of SelfyStudio, wish of the owner, 2026-12-23 |
| [ADR-035](ADR-035-a-switch-reaches-the-agent.md) | Accepted | A Switch in a Chat Reaches Its Agent With the Next Message | Trial of the setup by a real agent, code of stock BB 0.52.0, 2026-12-23 |
| [ADR-036](ADR-036-screens-ask-for-little-and-keep-what-they-know.md) | Accepted | Screens Ask for Little and Keep What They Know | Picture of the owner's phone, measurements in a real browser on a copy of the live data, 2026-12-23 |
| [ADR-037](ADR-037-deep-overhaul-model-inversion-and-lean-loop.md) | Superseded by ADR-038 | One Reviewer, a Warm Author and Less Waiting | Live run `peintik-20261224` against one coder with one review, audit of 194 first messages, 2026-12-24 |
| [ADR-038](ADR-038-v2-lean-programming-orchestrator.md) | Accepted | Graph Orchestrator v2 — Lean 4-Step Programming Orchestrator | Live `v1.24.1` Peintik benchmark (`84 min`, `53` threads, `77.15M` tokens) vs solo Opus (`21.7 min`, `4.43M`), 2026-12-24 |
