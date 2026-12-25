# Changelog — Graph Orchestrator (`bb-plugin-graph-orchestrator`)

All notable changes to `bb-plugin-graph-orchestrator` are documented here with **what changed**, **why / what incident triggered it**, and **which engineering talks or ADRs informed the design**.

Format: `[version] — YYYY-MM-DD` · Every release MUST update this file and reference any new or updated ADR in [docs/adr/](docs/adr/README.md).

---

## [2.0.0] — 2026-12-25

### Why this release exists
On the live Peintik benchmark (`docs/SPEC.md`), `v1.24.1` still took 84 minutes, 53 agent threads, and 77.15M tokens (27.66M Opus+Astra) while looping 5 rounds on `CopyWriter.swift`, compared to 21.7 minutes, 2 threads, and 4.43M tokens for solo Opus + 1 Astra review. Graph Orchestrator v2 removes ~53k LOC of non-coding and over-engineered subsystems and replaces the engine with a strict 4-step programming orchestrator while keeping the proven 3-OS worktree, Stage-0, and Git delivery plumbing. See [ADR-038](docs/adr/ADR-038-v2-lean-programming-orchestrator.md).

### Added
- **Lean 4-step programming engine (`models/v2/`, `v2-driver`, `v2-lessons`):** (1) short plan (`1–3` coarse slices, no `plan_critic`, no waves), (2) strictly sequential coder in one isolated worktree + `Stage-0` auto-checks & warm build-fix (`buildFixAttempts` default 2, isolated from review budget), (3) 1 independent cross-model reviewer (`<= 2` repair rounds: sequential warm author repair in Round 1, single `fixer-strong` escalation in Round 2, then hard `awaiting_human`), (4) Git delivery + 1 short lesson.
- **Program-enforced anti-loop owner gate (`v2-owner-gate.ts`):** after `awaiting_human`, refuses agent `continue` and same-chat replacement runs until a genuine owner message newer than `stoppedAt` or a verified UI click grants `+1` round. CLI `continue` no longer treats the flag alone as proof: `--owner-confirmed` requires a verified `owner-cli` caller (ADR-038).
- **Dual lesson storage:** hub `v2_lessons` SQLite (deduped by `runId`, top 5 injected into future coder prompts) + atomic host mirror to `.orchestrator/lessons.md` + 1-line lesson included in PM delivery notices for optional `hindsight_retain`.
- **Frozen 121-statement SQLite baseline (`src/shared/earlier-tables.ts`):** statements 1–121 preserved verbatim (SHA-256 verified) with v2 tables (`v2_runs`, `v2_stages`, `v2_lessons`) appended starting at #122.
- **Legacy chat card compatibility:** pre-v2 `::graph-orch` cards render a calm read-only archive stub («Запуск прошлой версии — архив») instead of throwing RPC errors.

### Changed
- **Slimmed surface:** 4 PM tools (`graph_orchestrator_run_start`, `graph_orchestrator_run_status`, `graph_orchestrator_run_control`, `graph_orchestrator_lessons`), 9 CLI commands, 4 model roles (`planner`, `coder`, `critic`, `fixer-strong`), and a single orchestrator on/off toggle in the composer.
- **Extracted `run-stage0` Style 1 service** out of `server.ts`, reducing `server.ts` to a thin composition root.
- **Tolerant v1→v2 settings hydration:** ignores retired v1 keys and maps legacy role/budget fields into separate `buildFixAttempts`, `reviewFixAttempts`, and `strongFixAttempts`.

### Fixed
- **Delivery consent (ADR-038):** v2 used to drop the v1 automatic delivery opt-out on upgrade. Preserve it across settings edits and recovery, and require explicit owner approval before sending the reviewed changes.
- **First repair (ADR-038):** BB can correct an already identified author on another slice. Recheck all authors before using the verdict or resending an unstarted repair so a dependent review spends no repair round.
- **Review coverage on retries (ADR-038):** Late model corrections could invalidate an earlier review while the next reviewer saw only repairs, or let a delivery retry reuse a dependent approval. Recheck the chain of verdicts before narrowing review and before every delivery attempt. When a base verdict is lost, regenerate the whole change for an independent reviewer.
- **Review integrity (ADR-038):** A refused chat continuation could lose a late author correction, and later slices trusted the first independence check. Keep the original author’s identity and recheck the verdict before each repair. A rejected form now revokes the earlier answer and disables text fallback for that turn. A failed file restoration blocks further work until a successful retry; unreadable stage history stops only the affected run.
- **Independent re-review (ADR-038):** BB could omit a writer’s identity after stopping a chat or correct it just before repair. Retain the last evidence and recheck independence before spending a round. A full review now includes every writer, and replacement reviewers receive the previous defects and actual patch scope.
- **Concurrent starts and recovery (ADR-038):** two starts could read the same owner reply during preparation. The driver now checks spent replies again after the last chat read. It keeps partial model updates from intermediate polls and checks provisional identities again before review decisions. A confirmed delivery retry replaces the old failure before cleanup, including on recovery from older records.
- **Confirmed pull requests (ADR-038):** a later error, such as a timeout posting a comment, could replace the saved GitHub confirmation and make `continue` deliver twice. The driver now keeps the link, logs the later error and completes the run.
- **Delivery lessons (ADR-038):** the card and notice used the draft even when storage refused it or kept an earlier lesson. Both now use the stored text. A failed write leaves delivery complete without a lesson or a memory prompt.
- **v2 agent context (ADR-038):** owner text and nested agent results could reach SQLite, run details and repair prompts before redaction. Mask them at entry and on read, before shortening text or replaying a queued message.
- **Stage-0 repair lessons (ADR-038):** a first-pass review used to leave no lesson when the build fixer omitted its optional lesson. After delivery, the run now falls back to the repaired check failure, excluding machine faults.
- **One attempt per owner reply (ADR-038):** after `continue` cleared the last stop, a replacement run could reuse the same reply. Starts now check the saved reply timestamp even when no run is waiting and consume each newer reply once.
- **Actual reviewer identity (ADR-038):** the selected model could hide a BB substitution and let a writer's own model family approve delivery. The driver now records nonblank BB model and provider updates before checking independence. The planner now checks both verdicts: an unverified `fail` used to start repairs and consume a round.
- **Closed child-thread tool leak:** unrelated child threads with `null` composer config now receive `{ tools: [], skills: [] }` in `registerSessionPolicies`.
- **Lost spawn replies (ADR-038):** two missing acknowledgements could erase the original stage key and start a second coder in the same copy. The driver now looks up the original chat before retrying or failing the stage, and waits if lookup is unavailable.
- **Deleted chats (ADR-038, cc881b3087ff):** The history window missed older runs and preparation had no stored row yet. Cancel pending starts, release their copies and close all open runs of the deleted chat.
- **Last Git check (7ffdaddb1c12, 6a13b4a3dbb5):** A run could close during the outgoing scan or branch lookup. Recheck the run and stage at command dispatch before sending or merging.
- **Review polling (9f2a369f22ce, 5f5c2e1d84f1):** A poll before the idle notice could lose the review when thread output was blank. Recover the fresh top-level answer from the latest successfully completed turn.
- **Delivery after closure (ADR-038, 7ffdaddb1c12):** Deleting the parent chat could close a run during file restoration or a failed send. Recheck the run and delivery stage immediately before each send, including retries, and release the closed run's copy once the stage stops.
- **Idle-only replies (ADR-038, 9f2a369f22ce):** Empty thread output hid valid reviews. Verify the idle notification text against the latest successful turn before accepting it; mismatched and interrupted replies still do not count.
- **Fresh chat replies (ADR-038, e78845874641):** An interrupted first review could leave a partial `pass` in BB output or the idle notification. Verify text against the completed turn in new chats too, and treat rejected text as no answer rather than authorizing delivery.
- **Warm replies and corrected forms (ADR-038, 1f82fdd18840):** an interrupted retry left the old pass visible, and unrelated chat activity made it look new. Check the assistant message against the latest successfully completed turn, so an identical new answer still counts. A rejected form disables text fallback across correction attempts, including recovery.
- **v2 restart and pause recovery (ADR-038):** an idle chat could repeat its last answer when BB supplied no activity time. Warm steps now compare against the pre-send answer or accept a result submitted for the current stage. Pause and close look up unacknowledged spawns by their original key before cancelling, so resume cannot start another writer while the first is unaccounted for.
- **v2 owner-gate, single-writer, and realtime hardening:** bound `graph_orchestrator_run_start` strictly to the calling chat context so agent-supplied `threadId` cannot bypass `awaiting_human`; required `standingOfCaller(caller) === "owner-app"` in v2 mutating RPC handlers instead of granting `ui_owner_click` to unproven stock `client` callers; blocked starting or falling back to a new writer when an earlier or warm chat reports `state: "unknown"` with unconfirmed stop; aligned `v2-driver` realtime event type to `v2.run.updated` so chat cards, run lists, and lesson views receive live updates.
- **v2 close-run workspace safety, explicit `null` role precedence, and kept-area test ports:** stopped `closeRun` from force-cancelling open agent or in-flight program stages and releasing the active worktree while `stopConfirmed` is not `true`, kept closed runs with open stages out of `releaseFinished` until their stages finish on `reconcileRunningRuns` or thread completion; fixed `hydrateRoles` in `settings-service.ts` to check `own !== undefined` so explicit v2 `null` role overrides take precedence over legacy v1 role bindings (`code-worker`, `spec-architect`, etc.); restored and ported all 42 deleted kept-area test suites (including `tests/v1220-release.test.ts` and `tests/v1220-settings-of-a-section.test.ts`) to v2 contracts.
- **v2 start-run workspace identity (`v2-driver-start.ts`):** tightened `placeOfRun` so missing, throwing, or foreign-project `environmentId` values and unavailable or unanswered chat working copies are refused instead of falling back to the project's default checkout, explicit subfolders under a valid `environmentId` or chat are preserved via `comparableFolder` containment, and mismatched `workspaceRoot`/`hostId` pairs are never mixed across unrelated sources.
- **v2 review-gate rework hardening:** made owner message authorizations single-use and persisted per origin chat (`data.spentOwnerByThread` alongside `data.spentOwnerMessageAt` and `data.spentOwnerThreadId` in `v2_runs`) so continuing or releasing a run in chat B never overwrites an earlier spent grant from chat A and one owner reply cannot authorize multiple runs/continues/releases across chatless, chat-bound, CLI, or concurrent paths; preserved actual observed `providerId` even when `model` is `null` across warm chat continuations (`V2AgentStart.chatModel`) instead of falling back to planned role models; recorded actual BB `providerId`/`model` on failed and cancelled agent stages (`fail`, `check`, `stopAll`) so review independence always accounts for every model that touched the working copy; recognized already-confirmed GitHub PR deliveries (`isDeliveryConfirmed`) during restart recovery so stopping between `onPullRequest` and worktree cleanup finishes cleanup without repeating delivery; queried stopped runs and spent owner grants directly from SQLite without a 200-run window; recorded spent grant timestamps on human `continue` clicks so clearing `stoppedAt` never opens unapproved replacement runs; bound single-use owner messages to `releaseRun` before calling GitHub so concurrent releases cannot share one reply; cleared stale requested `model` when BB reports a changed `providerId` without a model so review independence is verified against the actual provider; tracked background Stage-0 checks, Git delivery, and reconciliation via `bridge.beginOperation` so `drainActiveOperations` waits until actual completion and reload cannot repeat delivery; released duplicate working copies when concurrent starts lose the owner-gate recheck; fixed completed slice counts (`1/1`) and cleared/hid unsaved lessons on `V2RunCardView`; kept `cron-parser` and `hono` in `devDependencies` as required by `@get-bb/plugin-sdk/testing`; refused starting v2 coding runs in shared project checkouts without an isolated working copy (`own_copy_required`); filtered `v2RunCopies.listRunsWithCopy` to `mode === "own"` and `removedAt === null` and made periodic `reconcileRunningRuns` cleanup respect `autoCleanupWorktree` and delivery status (`automatic: true`); accepted `metadata["v2Stage"]` alongside `metadata["stage"]` in `bb-runtime-repo.ts` so VK BB keeps `graph-orchestrator` (`v2_stage_result`) allowed for planner, coder, and critic; handled missing results (`verdict === null`) on coder/fixer stages with a correction turn and `agent_failed` stop instead of advancing to checks; persisted actual `providerId`/`model` reported by BB (`threads.spawn` / `threads.get` / `defaultExecutionOptions`) so BB auto-selected writers never deadlock cross-model review; distinguished skipped or uncommitted local-only deliveries (`verdict: "unavailable"`, `kind: "completed_local"`, no lesson recorded) from delivered runs; switched Stage-0 machine-fault detection to `isMachineFaultBlocker` and fixed `resolveComposerPrefs` so unrelated child threads with cached `null` prefs never inherit default orchestrator tools.

### Removed
- `memory-hub`, `night-reviewer`, `big-plan`, `skills/graph-project-setup`, `fast-self-check-service`, multi-wave DAG, `plan_critic`, `merge_judge`, closing rounds, `setAside`, content/marketing stages, onboarding/world-model/ABC/project-card/ideas, `shadowDecisions`, and retired v1 UI screens.

## [1.24.1] — 2026-12-24

### Why this release exists
The first big plan the owner started by himself was a program for the Mac, written in Swift. The orchestrator said truthfully that the project has no checks, so agents only read the code and no program ever built it.

Building that program took 8 hours, 193 agent threads and more than 83M tokens. One strong coder with one review by another model did the same specification in about 22 minutes. So stages that cost much and added little were removed. See [ADR-037](docs/adr/ADR-037-deep-overhaul-model-inversion-and-lean-loop.md), with all measurements. **The new way of a run has not been measured on a live run yet.**

### Added
- **Projects in Swift are checked by the program:** `swift test` builds everything and runs the tests, `swift build` where there are none. Nothing is written into the project: what a build leaves behind has to be ignored by git, and dependencies have to be pinned.
- **A coder hears of a type or lint error before its result is taken,** while it can still repair it in the same chat.
- **Tokens are counted over every session of a chat,** and stage timing (`stageTiming`) is logged on stage completion (with event token counts attached when the hub's reconcile sweep reads them).
- **1,000 generated runs check** that a run always ends, keeps repairs bounded, delivers only what passed checks and review (unless earned quick-loop), and never starts running work twice.

### Changed
- **One reviewer of another company reads a run,** against the owner's words first, instead of two to four that found the same things. See [ADR-037](docs/adr/ADR-037-deep-overhaul-model-inversion-and-lean-loop.md).
- **A usual model writes and the author repairs.** Models nobody chose work at medium effort on code. The author repairs in the chat it wrote in; what that does not solve goes to a strong model of another company (on a multi-card run, a stuck card repeating the same blocker after its two repairs may get one fresh-context recovery look before stopping).
- **A cohesive task goes straight to one coder,** a card holds up to 20 files instead of 5, and a plan is reviewed only when a wrong one would cost much.
- **A big plan builds up to three independent parts at once.**
- **Checks run side by side,** and after a repair a reviewer reads only what changed.
- **Agents get much shorter first messages,** 4.5–7.4 KB instead of 15.5–25.2 KB.
- **A project with code is connected only when a check of it can run.** The setup writes missing commands into `.orchestrator/checks.json`.

### Fixed
- **A result is no longer refused for a long text.** It is cut at a sentence. 31 of 245 results had been refused, mostly by a limit nobody was told.
- **An agent that ends without its result is asked for it once,** instead of the stage counting as blocked; the reminder also includes the `HANDOFF_STATUS:` fallback lines for providers without the plugin tool.
- **UI, triage, schema and setup copy now match the single unified reviewer** instead of promising a separate security reviewer.
- **A machine that keeps dropping and coming back no longer gets a new agent every time.**

### Removed
- **The merge judge, the closing rounds and setting a stuck card aside,** for new runs. After its repairs a run stops and shows what is open. Older runs are read as before.

---

## [1.24.0] — 2026-12-24

### Why this release exists
The owner opened the panel on his phone and looked at "Узнаём, что сейчас происходит…". He asked for measurements and was sure that more data travels than is needed. It was a hundred times more. See [ADR-036](docs/adr/ADR-036-screens-ask-for-little-and-keep-what-they-know.md), with the measurements before and after.

### Changed
- **The panel and its tabs are there at once.** What is known is shown with the first picture, and the latest is read behind it. On a phone with a slow network the panel opens in 26 ms instead of 799, and coming back takes 12 ms instead of 559.
- **One small answer instead of ten.** Runs, plans and proposals come together and without the texts for agents. When nothing has changed, the answer is 79 bytes instead of 157 KB.
- **A run at work no longer sends all of itself to every open window** with every step: under 400 bytes instead of 39 KB on average.
- **Data is read while nobody waits for it,** when a chat is opened or a finger touches the icon.
- **A release is tested on a clean Mac only** (`.test-bench.json`): for now the owner is the only user. 1.24.0 before its last repairs also passed on clean Linux and Windows.

### Fixed
- **A list that could not be read is named,** and is not taken for an empty one while the others are shown.
- **An open screen no longer stays behind when the phone has slept or the connection was lost.** BB does not repeat what it said meanwhile, so the screens ask when they are seen again. Before, a panel left open could show a finished run as running for hours.
- **A run is not closed over a question the owner has not seen,** and a value changed on the screen of a project does not reach every project when it has got its own settings in another window.
- **A saved idea is in the list at once,** also when an agent has saved it.

A second look by two other models found 16 weak places in what screens keep; 15 were real, all of them are repaired and each has a test.

---

## [1.23.3] — 2026-12-23

### Why this release exists
The owner saw that the buttons only wrote the name of the skill into the chat, and asked for it the way BB does it. Looking into his chat showed more: the agent had searched the whole disk for the skill, because the plugin hid it.

### Fixed
- **The skill of the setup is a real one of BB.** The buttons write it as a pill, every model loads it in its own way, and an agent is offered it only in chats with the orchestrator, so it is in nobody's way elsewhere. Before, agents found it only where the sources of this plugin lie on the same machine. See [ADR-025](docs/adr/ADR-025-one-setup-and-an-architecture-to-strive-for.md).
- **Calling the skill switches the orchestrator on for that chat,** also when the owner picks it from BB's menu and writes the request in their own words.
- **Devin, Gemini and others hear how to work after a switch in the middle of a chat.** They overlooked the field that asks for it, so the first passport now brings it by itself, with the way to the skill.

---

## [1.23.2] — 2026-12-23

### Why this release exists
1.23.1 was tried with real agents on the owner's BB. With Claude the icon worked in the middle of a chat, with Codex it did nothing, and agents such as Devin got the tools but still read that the orchestrator was off.

### Fixed
- **The icon does or says the right thing for every model.** Agents that keep their first instructions are told in words that stay true after a switch, also when BB keeps its tools behind a search, and the passport hands them the instructions that hold now. Codex and Muse learn of the orchestrator only at the start of a chat: there the window says so instead of showing a switch that does nothing, and "Подключить проект" opens a new chat. See [ADR-035](docs/adr/ADR-035-a-switch-reaches-the-agent.md).
- **A chat keeps the orchestrator it began with.** Turning the icon off for new chats also took it from every older chat that had never turned it itself, for instance from the chat of a big plan.

---

## [1.23.1] — 2026-12-23

### Why this release exists
A trial of the setup by a real agent, begun the way the owner would begin it. He has the orchestrator switched off for new chats, so "Подключить проект" ended in a request to press an icon, and pressing it changed nothing.

### Fixed
- **A button that needs the orchestrator switches it on for its chat.** Before, the agent of a new chat had no tools and sent the owner to the icon. What new chats begin with stays as he set it. See [ADR-035](docs/adr/ADR-035-a-switch-reaches-the-agent.md).
- **The icon, "Прожарка" and "Идеи" count from the next message, also in a chat that is already going.** An agent keeps the tools and instructions its session started with, so a press did nothing until BB happened to start the session anew. No answer is interrupted for it: a chat with a turn, a running command or an open card keeps its session until the next message that finds it idle.
- **Answers pressed on the cards of Gemini, Devin and Pi count as words of the owner.** BB draws those cards itself and writes the answers down in another form, which the plugin did not know: a rule the owner had agreed to there would have waited as a proposal of the agent. In the owner's latest 80 chats all nine such answers were missed. A typed answer that only looks like a pressed one is not taken for it.

---

## [1.23.0] — 2026-12-23

### Why this release exists
The owner found a rule in his notes that he had never made: "a trial photo only after a lawyer". An agent had written it in August, others had copied it into six files, and the setup of this plugin had carried it over as his own ban. He asked for one place where he can read what a project is, where it is found and what is allowed in it.

### Added
- **The card of a project,** on the tab «Проект» and on the page of the project: what it is, its site, bot and channels, and the rules, each with who said it and when. Everything can be changed there, and what was taken off can be brought back. A small number on the tab says how many links and proposals nobody has looked at yet. See [ADR-034](docs/adr/ADR-034-the-card-says-who-a-rule-comes-from.md).
- **A rule holds only when the owner is behind it.** An agent quotes the owner's sentence, and the program looks it up among what they wrote and pressed in that chat. What it does not find waits as a proposal with "Оставить" and "Убрать" and stops nobody. The latest decision counts: words from before a press do not bring a rule back.
- **"Убрать" counts at once,** no agent can bring the rule back, and one press asks an agent to clear it out of the files that still say it.
- **At night the chats of the day are read for new addresses and rules,** once for each project. Only what stands in a message word for word gets onto the card, as a proposal. Tried on real chats of three projects.

### Changed
- **Agents of a run get every rule of the owner whole,** also beside a very long task and while the machine of the project is silent, and are told which ones were taken back.
- **The setup hands in each No-Go once, in both wordings,** for the owner and for agents, and says whether a yes of the owner allows it. No agent is held by a rule the owner has not read, and a rule taken off in one wording does not go on in the other.
- **The setup no longer carries a condition of some document over as a ban of the owner.** It goes onto the card as a proposal, with its file and its day.
- **A chat in which the orchestrator is switched off knows where it is switched on.** An agent asked for it there searched for its tools and called them broken.

### Fixed
- **One stored run that cannot be read no longer hides all others** on the screens and from the sweep that keeps runs going.
- **A chat BB does not answer about is not taken for the last project that was set up.**
- **The branch of a run with a Russian title has a name.** Only stray digits were left of the title, such as `feat/25-5-imer-1`, and two parts of one plan could have got the same.

## [1.22.0] — 2026-12-23

### Why this release exists
The owner said what the plugin is for: somebody who does not program talks with one agent, says "I want an app", and what they agreed on is carried out from beginning to end, for 12 or 20 hours, until the product can be advertised. A run was one task, and everything between two runs was a person. He also asked for a side panel that says at once what is going on, for settings anybody can understand, and whether the plugin would work for others.

### Added
- **A big plan is carried out from the first part to the finished product.** Its parts are built one after another on a branch of their own, each on what the earlier ones have left; work around the code goes to the agent of the chat, and what only a person can do is asked once, all together. The last part is always the whole product against the owner's words. See [ADR-032](docs/adr/ADR-032-a-big-plan-is-carried-out-in-parts.md).
- **A plan is a live card in the chat:** how far it is, what is done now, what is needed from the owner with a field and a button, every part in words. The main page lists plans above the runs, and the window under the message field says "План: сделано 3 из 12".
- **"Выложить" on finished work that waits as a pull request,** also after the last run of a big plan. Asked twice; exactly the checked commit goes out, and every refusal says why. The owner had to look for it on GitHub before. See [ADR-031](docs/adr/ADR-031-the-word-of-the-owner-is-carried-out-by-the-program.md).
- **Models nobody chose are picked from the providers somebody is signed in to:** one company writes, another one checks. A new user had one model for everything until now. BB lists the models of providers nobody is signed in to as well, so their state is asked first. When only one of the writing roles is chosen, the others follow it, so the second company still has nothing of its own to read. See [ADR-033](docs/adr/ADR-033-models-nobody-chose.md).
- **How far a project is set up,** in eight steps the program sees itself, each missing one with a sentence and a button. A step a project does without can be put aside.
- **How technical words are said:** in everyday words, both ways, or as they are.
- **The page "Проект и предложения" lets the owner choose among the connected sections of a project,** by the names BB shows.


### Changed
- **The side panel has three tabs and opens at "Сейчас":** what is needed from the owner, what is going on, at which stage, who works on it, what is done and how much is ahead. The chats of all stages are behind "Подробнее". "Проект" says what this is and what is still to be done, "Настройки" what follows from each choice.
- **The settings begin with what most people need:** thoroughness in one word, rounds of repairs, agents at once, four groups of models with the one that really answers, languages, what happens with finished work. All of it may differ for one folder.
- **Settings of its own belong to one section, not to its whole project of BB.** "Клиенты" holds many sites, and a choice for one held for all. What was set for a project holds in each section until that one gets its own. A chat in a working copy of the repository follows them too, also in which language it talks. See [ADR-030](docs/adr/ADR-030-a-section-stands-on-its-own.md).
- **A run learns from its own section only:** dead ends, trust, accepted findings, reviewers' notes and the warning about files at work. Earlier runs are traced once, those of another machine count as elsewhere from the start; what cannot be traced stays readable for the whole project.
- **A folder inside a repository follows the goal, rules and layout at its top;** what it has itself comes first. The setup writes no second set of notes unless the owner wants one.
- **Where a mistake costs most, the program checks harder.** The setup hands over the paths with the owner's words, and a path that covers no file is refused. Until now the answer was only a sentence for agents. A marked place holds whether the settings are common or the folder's own, and one marked at the top of a repository holds in the folders inside it. See [ADR-031](docs/adr/ADR-031-the-word-of-the-owner-is-carried-out-by-the-program.md).
- **Ideas said in passing are kept in every mode,** in the owner's words, and stand with the stages of the plan as one list of things to do, each with "Взять в работу".
- **Where the settings ask for your yes before delivery, the button says what follows from it and is pressed twice.** It can put a product before people at once. The question stood there in English, and one press was enough. The same holds where you accept a result at a question of a reviewer: it goes out just as well. For a finished plan it is a button only: words, also "нет", let the delivery go on in a first version.
- **"Что лучше сделать дальше?" follows `aif-roadmap-next` of AI Factory,** unchanged, and weighs dependencies, size and runs at work. It was one vague sentence. `bb graph-orchestrator claims` tells it every run that holds a step of the plan, however old, and what an open big plan has still ahead: finished work that waits for "Выложить" is named first, and nothing is built on it before that.
- **The agents of a big plan stand under its chat in the list,** not among the chats of the owner. When that chat is deleted, the plan goes on and asks on the screens.
- **What the program tells the agent is one Russian line in the chat** on a BB without a notice of its own. The English instructions stood there as if the owner had written them.

### Fixed
- **"Пауза" also stops a run in its last minutes.** Pressed while the last checks ran, it came after them, and the work was delivered.
- **Finished work asks nothing any more.** The question that was open before the last yes stayed beside a finished run, and an agent read that approval is still missing. What a run says at its end is kept with it, and a plan tells what all of its runs said, such as a new setting the product needs.
- **Two settings for the rounds of repairs changed nothing.** A run counts the attempts of the author and those of another agent. They are gone, and the number in the panel is what a run makes.
- **The language for documents reached only the chat.** The agents that write them are told now.
- **Opening a model in the settings no longer changes it.** The picker of BB reports a model by itself when it is shown with one it does not know.
- **Work that was delivered when BB stopped is finished when BB is back,** also when it had waited for your yes. It was out already, but its folder was gone, so it asked for a second yes that could not be given, or sent for a repair, and "Выложить" never came. See [ADR-031](docs/adr/ADR-031-the-word-of-the-owner-is-carried-out-by-the-program.md).
- **A merged branch is deleted by what it was merged into,** not by what is open in the owner's folder.
- **A proposal says whose folder it is for when that is not the one the screen is about.** One project of BB may hold many clients, and "Одобрить и запустить" starts the work where the proposal was made. An agent that names no folder gets the one of its chat.
- **An idea is kept with the folder it will be saved in,** also while the machine is away, and nothing can be typed before that folder is known.

## [1.21.1] — 2026-12-23

### Why this release exists
The side panel asked the owner to decide about two runs whose work had been released a day before. Both buttons were wrong, and a run could not be closed. 22 runs were open like this.

### Added
- **"Закрыть, больше не нужно" at every run that has not ended,** asked twice, and `bb graph-orchestrator close <run> …` for the agent, whose instructions now say that sorting out old runs is its work. Nothing is delivered, files stay, agents at work are stopped. See [ADR-029](docs/adr/ADR-029-a-run-nobody-needs-is-closed.md).

### Changed
- **A run that waits or is paused and did not change for three days is folded away** on the main page and in the side panel.
- **While repairing still helps, it is the advised button,** and the remarks of reviewers stay folded: they are written for agents, mostly in English.

## [1.21.0] — 2026-12-23

### Why this release exists
The owner read which questions the setup asks and could not answer them: "the goal is to earn money, that is all", and what a restriction is he does not know. They were ours; AI Factory has none like them, and its choice between four layouts of the code, each explained, had been put away into the summary.

### Changed
- **The setup of a project asks what anybody can answer.** The agent reads the project and says what it understood, instead of asking for a goal. It names two or three real places where a mistake would be expensive, instead of asking for restrictions, and "decide yourself" is the first answer.
- **How the code is laid out is chosen on a card of its own,** from the four patterns of AI Factory. Each is explained by something from everyday life, with an example from the project, what it is good for and what it costs. See [ADR-025](docs/adr/ADR-025-one-setup-and-an-architecture-to-strive-for.md).
- **"Советую" stands only where the project gives a reason.** What the owner wants to make is not the agent's to advise. Tried with agents of two makers, on an empty folder and on a large shop: every card named real things of the project, and nothing was written before the consent.
- **At the end the agent says in five lines how work goes from here,** and offers a small first task.
- **The setup stays in the section it was asked for.** One project of BB may hold many repositories, as "Клиенты" does. The buttons knew the section, but the tools of the agent did not know the chat they were called from: an agent that named no folder got that of the whole project, or of the section connected last. All of them had named it so far; now nobody has to. The folder stands on every screen before the button is pressed, and in the text the button writes.
- **Nothing is written above several repositories.** In such a folder the setup and saved ideas would hold for all of them. The machine of the project names what lies inside, the hub refuses, and the screens offer to choose a section where the button was. Looked at in 138 folders of the owner: seven are shelves of this kind, one of them a section, and in three sections the code lies one folder deeper, which the agent is told now.
- **The project page says "Что это за программа", "Где агенты осторожны" and "Как разложен код"** where it said goal, prohibitions and structure.

## [1.20.1] — 2026-12-23

### Why this release exists
The tests took 444 seconds on Windows. Nearly all of it was waiting for programs to start: a delivery asks git some eighty questions, and Windows needs 30 ms to start any program where Linux needs 2. A run of the owner asks the same questions.

### Changed
- **A look at a folder asks git twice instead of five times.** Every run looks several times: before it starts, when its copy is made, and at the delivery.
- **Where git keeps its own files is read from the checkout.** It was the most frequent question of all, and the answer stands in the file `.git`.
- **The tests start git 8,500 times instead of 12,400.** A project, its server and a run's copy are made once in a process and copied for each test, and on Windows the tests call the real git instead of the small program that starts it. Ten errors put into the delivery on purpose are noticed as before. Windows needs 63 seconds now, on a bench with eight threads and without a virus scanner; macOS 26.

## [1.20.0] — 2026-12-23

### Why this release exists
The owner asked three things, and all of them came out as one release.
- **Close what a comparison with other conveyors had left open, and read the whole plugin.** Eight reviewers found about 150 defects with a few common causes. See [ADR-022](docs/adr/ADR-022-independence-is-held-by-the-program.md) and [ADR-023](docs/adr/ADR-023-one-source-for-what-belongs-together.md).
- **Remove the first pipeline, which was driven by hand.** It was last used for trials on 2026-12-20 and since then only cost attention. See [ADR-024](docs/adr/ADR-024-the-manual-pipeline-is-removed.md).
- **Take the setup of AI Factory, with an architecture to strive for, and settings for each project.** Our setup wrote the name of a pattern and three general sentences, and of that only one line reached an agent; in 8 chats of real runs nobody opened the description. The same comparison showed where a run could end green although nobody had shown that the request was met. See [ADR-025](docs/adr/ADR-025-one-setup-and-an-architecture-to-strive-for.md), [ADR-026](docs/adr/ADR-026-settings-of-one-project.md), [ADR-027](docs/adr/ADR-027-the-checks-of-any-project.md) and [ADR-028](docs/adr/ADR-028-a-result-is-proven-in-the-form.md).

Versions 1.18.0 and 1.19.0 were prepared on the way and never released.

### Added
- **The project page speaks the language of the owner.** The goal, the No-Gos and the architecture stood there as agents need them, in English, and the checks by the names of their scripts. The setup keeps the words the owner agreed to in `.orchestrator/for-owner.json`, and the page and the side panel show those. They are kept only while the page the agents read says the same: a second setup that asked for another prohibition showed the new one, which held nowhere, and hid the one that holds.
- **Planners, coders, fixers and reviewers get the layout of the project:** its dependency rules, the folders new code goes into and what is said about old code, taken from the description AI Factory writes, in English or Russian. It has room of its own in the task, so that neither rules nor No-Gos push it out. Tried on the descriptions of 50 projects.
- **One way to set a project up, with the steps of AI Factory.** The skill `graph-project-setup` carries AI Factory's own skills for setup, architecture and rules unchanged and says around them what is different for an owner who is no programmer: at most two questions, one summary in plain words, one consent, all as cards to press. The agent studies the code and recommends one architecture to strive for, with an example from the project, its reason and its cost. Until now the owner chose one of five names in a form. A page or a rule somebody wrote is never replaced on the way. Tried on copies of two real projects and on two empty folders, with Claude Code and with Codex.
- **The architecture is a decision with a reason.** The setup records the choice, why, what it costs, what was rejected and when to think again; a later choice marks the old record as replaced. `preview` shows what would be written, which checks the project has and how many places break the rules today, and writes nothing. It also names the files that come with the consent, such as the record of the decision.
- **The program holds the architecture of a project.** Rules in `.orchestrator/architecture.json` say which part of the code may import which. After every change the imports of the start and of the result are read out of git and compared, and what is new and breaks a rule goes back to the coder with file, line and rule. Old places hold nobody, so no list of exceptions is needed, and a run cannot loosen the rules it started with. It reads TypeScript, JavaScript, Vue, Svelte, Astro and Python and needs nothing installed in the project. What frameworks import on their own, such as the components of Nuxt, it does not see. In trials elsewhere rules in words were kept in 67% of the cases and checked ones in 88%.
- **Settings of one project.** The hub keeps for each project whether it follows the common settings or has its own, and of its own only what differs, so a change of the common ones still reaches the rest. They are not kept in a file of the project: an agent or a pull request could change how work is delivered there.
- **The side panel says whose settings a project follows,** the common ones or its own, and changes them. What a project has of its own is marked, stays when the common ones are chosen again, and is forgotten only after a question. Nothing can be changed there until it is known whose settings are shown, because a common one reaches every project. A change of the common ones reaches everything a project has not set itself, also merge and push, and every screen says so. After a reading that failed nothing can be changed until one succeeds, whichever settings it was about.
- **New settings are named at the end.** When a change reads an environment variable the project did not know, the message about the delivery says that the running product needs it. Names only.
- **"Bring the code to this layout"** stands beside the layout of a project that is described, and writes the request into a new chat. A draft that lies there stays, and the text goes below it. Only a ready text nobody touched makes room for the next one.
- **The plan of a run can be read** on its card, in the side panel and on the page: every task with its state, what it waits for and how it will be proven.
- **A question of a stopped run can be answered in words.** The answer is kept with its question, goes to every agent that starts after it, and stands in the record of the run. An answer the run could not take is not kept, so it can be sent again. `bb graph-orchestrator continue <run> --answer "…"` does the same. The buttons work without it. A text belongs to the question it was typed under: it survives a refusal, another screen and a reload, and is never sent to another question. On a phone the field moves above the keyboard. That holds also when an agent asks the next one in the same words.
- **The main page shows the automatic runs of all projects:** first those that wait for you, then those at work, then the finished ones, the last ended first. Choosing one shows its question, its buttons and its stages. The card in the chat opens its own run there, and "back" and a reload stay at the same place.
- **Code is read by a model of another company than the one that wrote it last.** The program takes the reader from the owner's own judges; the settings warn when there is none.
- **What the owner takes with open findings is remembered,** and later reviewers leave it alone. `bb graph-orchestrator accepted` lists it, `--forget` takes a decision back.
- **A run that waits shows the whole question, the open remarks and what each button does,** the same in the chat card, the side panel and the full panel.
- **An approved proposal whose run did not start stays in the inbox on every screen,** also after a reload. It can be started again or given up.
- **Grounding says what it looked at,** and which code index answers but was not asked.
- **The passport and grounding say why a project could not be read.**
- **The checks of any project.** Only four scripts of the `package.json` in the top folder counted, so 27 of the owner's 96 repositories got no check by the program at all; now it is 10, which hold no code or are games and shell scripts. Found are scripts with other usual names and in subfolders, Python, Rust, Go, PHP and a `Makefile`; for the rest there is `.orchestrator/checks.json`. The list comes from the commit a run started from, an old failure of a newly found check is not blamed on the change, and a declared check that does not run, or that the change weakens, is named. See [ADR-027](docs/adr/ADR-027-the-checks-of-any-project.md).
- **Tests in Python are found without any settings.** What uses only `unittest` runs the standard way from the folder it belongs to; what is written for pytest, with nothing that tells how to run it, is named as not checked. Scripts that are only called like a test are not started, nor tests of the whole product such as `e2e`.
- **The passport says what a run can rely on:** git and its commits, the checks that run by themselves, and what is declared and will not run, with the reason. The agent that sets a project up tells the owner when there are none.
- **Every code task of a plan says when it is finished,** or the form of the architect is not taken. Plans that are stored already stay readable.
- **The plan and the result are measured by the owner's own words.** The chat that starts a run, or writes a proposal, hands over the sentences in which the owner asked for it. The architect, the reviewer of the plan and the reviewer who answers for the goal read them beside the task the chat wrote; coders do not. Secrets are taken out before they are stored.
- **One answer per numbered point.** The coder of a task and the reviewer who answers for the goal say for each point that must be true: met, missing or not shown, with the proof. A pass with a missing, unknown or doubled number is not taken, and what a reviewer misses needs its finding. A point nobody could show holds nothing and is told with the delivery. Agents that were at work during the update are not asked for it.
- **A small request without cards has points too:** the chat names them in the new field `doneWhen`, and without it the whole goal is the one point.
- **A repair shows the fault first.** The coder of a repair hands in the smallest check that shows the reported fault, with its result before the change and after it, and names the cause and what keeps it from coming back. Which tasks repair says the route, a card or the plan; a fault that needs a plan must have a task that repairs it. Where the fault was not shown, or no check can show it, the run goes on, but never without a reviewer and a judge, and it earns no trust.

### Changed
- **The owner answers by pressing.** The questions of a setup, its consent, and every other question of an agent in a chat come as a card with options, the advised one first. Until now agents asked in the text and waited for a typed "yes".
- **One door to the setup of a project.** The page had a form with five architectures nobody explained, a button that looked at the project again, and the button in the chat. All of them claimed to connect the project and did different things. Now every screen has one button, "Подключить проект", later "Проверить настройку", and on the page it opens a chat of the project with the ready text. Above it stands what is known: goal, prohibitions, version control, automatic checks and the layout of the code. Ids, folders and the raw pages of the memory are gone from there.
- **The main branch in the settings is explained.** The project is asked for it, so `main` in the common settings means nothing. In the settings of a project the field is empty until somebody names a branch.
- **Four sentences for agents say more, and others went for them.** The architect carries conditions, exceptions, numbers and units over unchanged. The reviewer of the code compares what a real caller and a saved record get, where it was told to look for "contract mismatches". A coder who opens the page touches nothing outside its own copy, and a check uses the real file where one defines the behaviour.
- **The memory and the night review are in plain Russian.** The memory takes project, folder and machine from BB instead of asking for them, and no longer opens with a red error when no folder is bound.
- **Runs and proposals name their project by its name.**
- **An approval names its run itself.** It used to create a run of the old pipeline that never ended. Until the run is there, its files count as taken only while it is wanted.
- **The card of a run asks first,** and the text of the task is folded below the question.
- **The author of a card repairs it first,** in the chat in which it was written.
- **Reviewers read in a folder of their own** with exactly the checked files. Whatever they write there reaches nothing. Only the visual reviewer still works in the run's copy, because it starts the product.
- **Menus, approvals, settings, the PM room and the full panel are in Russian,** and so are the title and the tabs of the main page. A test fails on untranslated text and on controls without a name. What the tabs of the earlier manual pipeline hold is still English.
- **The side panel lists waiting runs first** and can show all of them. A stage the run skipped is no longer shown as done.
- **The icon under the message field shows whether the orchestrator is on.** On is filled, off is struck out, and as long as the settings of the chat are not here it is pale. It used to show "on" until then, also in chats where it was off, and both looked almost the same.
- **Whether a project is new or has code is decided in one place:** source files first, then the architecture page.
- **An approval covers the screens, the project and the folder.** A change to any of them needs a new approval. The place is decided once, with the approval, and every screen starts the run there; without a known folder none is started.
- **Saving settings sends only what was changed,** so two devices no longer undo each other's changes.
- **In a list of every project, each proposal names its project and folder.**
- **A change starts only the tests it can touch, and a whole run needs a quarter less work.** `npm run test:changed` runs the tests of what is not committed, `npm run test:changed -- <commit>` those of everything since a commit. In tests an import through an `index.ts` leads straight to the file that defines the name; before, a test file loaded 188 of 256 source files, and every change seemed to touch nearly every test. Tests that change nothing around them share a process. Measured on one Mac: 337 seconds of processor time became 239, the wait 54 became 43. `npm test` still runs everything and stays the word before a release.

### Removed
- **The choice of five architectures by name,** the ready-made sentences behind them and the starter record "Adopt Keep Existing", which stood beside the real description of AI Factory and said something else.
- **Three settings nothing read** (`freePoolGateways`, `maxActiveReviews`, `nodeMemoryTokenCap`) and about 20 functions without a caller. A test fails now when a setting has no reader.
- **The graph of facts with times in the memory,** which only tests ever used. Its tables stay, and the dead ends of runs and the marks of removed pages, which do work, stay with them.
- **The ready-made skills.** The setup wrote three general sentences per technology into `.agents/skills/`, with commands the project often does not have. Files that are there stay.
- **The manual pipeline:** graphs of tasks, specifications and councils, leases and receipts, reviews and verdicts by call, creative variants, and the checks of sites and ads. With them went 13 of 26 agent tools, about 23,000 lines, the tabs that belonged to it, and the commands `m8` and `growth`. Its tables stay in the database with what they hold.
- **From the screens:** the preview of context packs, ids, hashes and the scores of the night review.

### Fixed
- **A tool in `node_modules/.bin` is found when PATH names that folder without a beginning.** It was looked for beside the service instead of in the project.
- **The list of new settings after a delivery** goes on behind an address such as `https://…` on the same line, and names nothing Vite gives by itself.
- **The architecture check follows the settings of TypeScript before its own guess,** and names an app inherits begin where that app says. Imports nobody had touched were blamed.
- **A Python package may hand out what is called like its file.** `from shop import price` was taken for a way past the entry although the entry itself gives `price` out, and the coder was told to use the entry it already used.
- **A check that falls silent after a commit hook is told from one in a folder of a similar name.** The name was read only up to its first space.
- **A Makefile is read by the rules of Make.** Commands behind a semicolon were taken for names of targets, so a formatter could run as a check, and a target called `pretest` counted as if Make started it by itself.
- **A check that a change puts another one in the place of is not lost.** `test` beside `test:unit` took its place without a word. The old one runs on while it is there, and is named when it went. One that repairs files by now is not started.
- **A script called `check` hides no other check.** It took the place of a missing type check, for all packages below it too, and `make check` that of the tests of Go or Rust. It is a check of its own now.
- **Tests in Python find what lies beside them.** When a change added a file that is only called like a test, the others lost sight of their own helpers and a harmless change was blamed. They are always started the same way now, by name and with their folder in view. Tests beside the code no longer give way to those in `tests/`.
- **Reload BB in tabs that were open during the update.** The settings of an old tab still send fields that are gone, so it cannot save them.
- **A corrected plan loses no task without a word.** It comes back with the name of the task, unless its reviewer objected to that task or the summary says why it is gone. When it cannot be sent back, the chat is told.
- **Agents that are started again together stay within the limit of a run.** Each of them was held against the limit alone, so with one place left three silent reviewers could all start.
- **A look at the running product that nobody could judge counts for no trust.** Merged work whose page did not open, before the delivery or for an hour after it, counted as a clean run. Now it neither adds to the trust nor takes any away. Pull requests, and results only a person can look at, count as before.
- **What the project's own commit hooks change is checked before it is sent.** A hook that formats or adds files made other content than the checks had seen, and it went out with a remark. The checks run once more on that commit. When they fail, the run repairs it; when the machine cannot say, nothing is sent and the owner hears why. A repeated delivery cannot get past it.
- **A remark of the owner is one the owner wrote.** The nightly look at chats took the messages of automations and other agents for corrections: of 21 suggestions that waited, about four were the owner's, and the rest had become examples of taste that agents read. BB says who sent a message, and what nobody can confirm is no longer shown or used. Quoted lines and the mere words "bug" and "error" are no corrections either. An older suggestion that turns out to be the owner's comes back with the owner's words and chat, and what the owner quoted is not part of them.
- **On Windows the scripts of a project run at last.** npm, pnpm, yarn and composer are `.cmd` files there, which Windows does not start as programs. Every such check failed to begin, so a run on Windows was never checked by them.
- **A project is found before its first chat.** The page looked for its folder in the chats only, so a new project could not be read, and one whose chat works in a copy showed that copy. The folder the owner named in BB comes first now.
- **Two settings say what they do.** "Nothing, I look at the card" still wrote about the end, stops and questions, as ADR-010 wants it, and "three directions at once" starts one researcher when something is unclear.
- **Work never reaches the main branch without a merge the owner asked for.** The name of that branch was one setting for all projects, `main`. In a project whose main branch is called otherwise the work was taken for something the owner has open: it was added to the main branch and sent to the server, also when a pull request was chosen. The server of the project is asked for it now, because a clone keeps the old name after a rename, and asked again at the delivery, because what was only found out at the start may be wrong by then. While nobody can say it, nothing is sent into a branch the owner works on. A wrong name in the settings stops the start before an agent costs money, a server that stays silent does not, and the way of delivery is fixed when a run starts, for documentation runs in the owner's folder too. The rule is one function, and its test walks through every combination.
- **A workflow file called `test.yml` is no test.** It decides what is released, so a change of it gets the security reviewer like every other file of that kind.
- **A run knows the notes that git does not know.** 47 of 59 projects keep `.ai-factory/` out of git, so the copy a run works in did not have it. Notes are read from the folder of the owner now, and the description lies in the copy as `.graph-orchestrator/architecture.md`.
- **A project that exists is no longer taken for a new one.** Only seven endings counted as code, so sites in PHP, HTML or Vue, games in Roblox or Godot and apps in Swift, C# or Kotlin were set up as empty folders. Now everything counts that is no text, picture, table or setting, in any language.
- **A look at a project never writes.** "Изучить проект заново" wrote "Repository grounding" as the goal of an empty project, and the real setup kept it.
- **The rules an owner wrote reach the agents.** `.ai-factory/RULES.md` and `rules/base.md` were never read; the setup wrote a general page beside them. They are in the task now and lie in full in the copy of the run, as `.graph-orchestrator/rules.md`. Long rules no longer push out the goal and the No-Gos, which have room of their own, and what does not fit is named.
- **Keys are recognised by one list, for commits as for texts.** The search before a commit knew four forms and let a Telegram bot token, a new GitHub token and a live Stripe key pass. A newly added `.env` is refused by its name; `.env.example` and its like are not. Tried on the history of 96 repositories: nine places that look like real tokens, five invented ones in tests, three real `.env` files, no example refused. A password somebody types into a request or an answer is taken out also when it has no digit.
- **A finished run ticks no milestone by itself.** It used to tick every milestone whose title was like its own. A start can name the `milestone` it is for; the message about its end then asks the agent to propose the tick to the owner. Steps below a milestone are no longer shown as milestones, two milestones with one number are both shown, and a Russian heading is known.
- **A delivery never touches what it did not make.** A repeated one could send the owner's next commit, a merge in the owner's folder could write over an ignored file or end a merge the owner was in the middle of, and a failed look at git counted as "nothing to deliver".
- **A tap on the icon works on an iPhone while the keyboard is open.** The finger took the focus from the message field, Safari put the keyboard away and moved the page before the finger was up, and the click landed on the text of the chat. The focus now stays until the window opens. The icon also carries the mark by which BB leaves the message field open, and it can be tapped before the settings are read. Tried in Safari of iOS 26.5 with real taps: Chrome in phone mode does not show this mistake.
- **A run never mixes two places.** Machine, folder and environment are taken together from one source. A folder of one machine used to be paired with the machine of the chat, where the same path may hold something else.
- **A start from a named commit is refused where nobody may move the folder,** instead of beginning from whatever is there.
- **A page that is closed, broken or too long to be read to its end proves nothing.** It used to count as "the change is missing" and cost trust. When many runs wait, all of them have their turn, and a check is written down before the run ends.
- **A command that runs out of time ends together with everything it started,** also when it ignores the request. One that did not could hold a run for ever. Where Windows denies an account to end a whole tree ("Access denied" for accounts with few rights), the command itself is ended.
- **Deleting the chat of a run stops its agents before their folder goes,** and finds the run also after 200 newer ones.
- **A failed run whose folder is gone says so** and names the branch with its commits, instead of starting an agent in nothing.
- **The search for keys reads lines of any length in little memory,** and says when the list of new files was too long to be read whole.
- **A card may be called anything, also "retry1".** Its name was read as the number of an attempt, and a repair that had passed was started again without end.
- **Research never writes.** The right to change files hung on the stage, so whoever repaired a research answer could write in the owner's folder. It hangs on the kind of run now, and a request that only sounds like research gets a copy of its own as soon as it may end in code.
- **What stopped is not built upon.** After "Continue" the next card started on top of the unfinished one, and a repair could start beside a coder that was still writing. A failed research or text is repeated by its own agent, not handed to a programmer.
- **A reviewer that broke off or said nothing has said nothing.** The plan went back to the architect and the post back to its writer for it.
- **An answer in words that passes and names a blocker at once holds the run,** and one that was cut off before its list is asked for again. The form refused both already.
- **A post is the post, not a note about it,** and its editor reads it to the last line instead of the first 3,200 characters.
- **The plan of an architect keeps to the project folder like a card does,** its coder gets every "done when" point, and cards with a common file are no longer told both to edit it and to leave it alone.
- **The notes about work in progress keep what the owner wrote.** The end of a run used to remove every line that held its name and everything below the list, and left half of its own block; now exactly what the program wrote about this run goes.
- **A project with a single commit passes the checks,** and a delivery that fails the same way twice is noticed.
- **One piece of work gets one agent.** Two starts at the same moment could begin the same work twice, and a key used in another project handed out a chat of other work.
- **A folder of one machine is no longer offered for another,** and the place of a project counts as certain only after all its environments were read.
- **The quality loop of the settings reaches new runs.** It was saved and shown, but every run began with the other one.
- **An agent with limits keeps them on every BB.** Outside a run, stock BB gave it all tools of the orchestrator, and some agents were called limited although BB had been given no limits.
- **BB hears when a nightly job ends and whether it failed.** A job used to count as done the moment it began.
- **Limits that two places check are written down once:** the number of coders and the number of files that cards may name. The settings took any number, and a large request was refused by the machine after it had been accepted.
- **An address with a login is recognised in every spelling,** and an "@" elsewhere in it is no longer taken for one.
- **Notes no longer land in another project or checkout** when an environment or the folder of a chat is gone, and a folder that does not exist is no longer shown as a connected empty project.
- **Pages and skills of people are not overwritten** by a sketch, a second setup, an approval or a failed replace.
- **A page or a skill is never deleted before its new version is in place,** also in the project notes and in the training of skills.
- **An approved brief is not opened again,** and an approval whose files could not be written can be finished.
- **Setup names every restriction and milestone it did not apply.**
- **Chats without settings of their own follow the default of today.**
- **The words of a milestone title are no longer read as its status,** and names such as `user_id` keep every character.
- **One set of patterns keeps passwords out of everything that is stored, published, logged or sent to a model.** There were six, none of them knew a password in JSON, and the log had none for the text of an error. A number of tokens, a secretary, the tokens of a design and a sentence such as "Owner authorization: …" are no longer taken for one: the stored texts of real runs showed 82 such mistakes, 11 hits are left.
- **A skill is written only where its identity was checked,** and only for a cause it can repair. Refused claims are stored without their text, and the night model gets only the environment variables it needs.
- **Outdated pages of the project notes leave the context on their day,** and two pages with one identifier no longer replace each other. A search by stack no longer comes back empty when something fits.
- **The night review reads short remarks and late live checks,** drops the old prevention of a corrected rule, stops writing once it has lost its place, and counts unchanged runs instead of listing them.
- **The morning digest loses no suggestion** and says when chats could not be read. An event of the training log keeps its text, and an episode cannot be recorded twice.
- **The side panel no longer writes into another chat** or saves into the project viewed before. An idea or a milestone that is being typed stays with the folder it is for, survives a look at another project, and is saved once.
- **An approval sends the variant that is shown,** and the run gets the approved solution and its limits.
- **"Continue" no longer accepts an unfinished text,** and checks are skipped only by a button that says so.
- **Refusals stay on the screen,** and a failed lookup no longer looks like an earlier workflow.
- **Opening the model list, typing a branch name or adding a scenario no longer changes saved settings.** A request counts as sent only once BB took it.
- **Trust is earned only by work that everybody passed.** What the owner took although a finding was open, a reviewer had asked or a judge had hesitated counted as a clean run, and five of those let later work through without a review.
- **A repair becomes a lesson once checks or reviewers have found it good.** Whoever repaired says that it worked; a repair the next review refused was remembered as the cure.
- **An approved brief warns of a collision only while its run is at work.** Its row in the earlier pipeline never ended, so the warning stayed for good. Runs at work are asked for as such, not looked for among the newest ones.
- **A failed run is remembered as a failed run,** not as a remark of a reviewer.
- **Approving a brief or a generated tool is checked to come from the owner,** and a generated tool that is refused for a password in it is stored without its text.
- **A repair reaches the chat of its author once,** also when the server stops at that moment or the answer of BB gets lost. The handover is written down before the task is sent.
- **What the judge found is shown and remembered** like what a reviewer found, checks that could not run earn no trust, and a coder that ended while the server was away is heard.
- **A task whose repair stopped with a question is not begun again by a coder.** The next repair gets the question along, also when the repair belonged to a closing round.
- **A chat that somebody deleted is as gone as an archived one,** so its work starts again elsewhere instead of being waited for without end. What the regular look saw in a chat before it got other work is no answer to that work.
- **A post of two words is a post,** a project with a single commit passes whatever its branch is called, and a failed review of a plan is repeated as a review.
- **BB shows a night review that did not complete as failed.** All suggestions of a night are kept; what did not fit used to be lost. Notes of a project are stored without the passwords in them, also those in a title and those an older version had stored.
- **A button of a stopped run answers the question it was shown for.** The side panel kept the buttons of an earlier stop while a newer one was being read, and there "accept and go on" could mean "skip the checks". Every press names the state it saw, and the server refuses one that comes too late.
- **When the list of files outside git is cut, the screen says how many there really are** before the owner takes them all, and files shown for one machine are never taken from another.
- **"Do not start" keeps its word.** It is refused once the start is under way, and the other screens hear of it.
- **A proposal with screens but no named folder can be approved,** and a refusal says in Russian what is missing and what to ask the agent.
- **A chat card that could not be read again offers to try once more,** and open remarks no longer run into each other. The line above a chat keeps the words "waits for a decision" whole on a phone.
- **A setup that ends late no longer puts its folder under the project opened meanwhile,** and an approval never joins the machine of a proposal with the folder of another one.
- **Approving a card that is out of date no longer starts another variant than the one shown.**
- **The PM room says why a project could not be read** and which requests a setup did not write down.
- **An older reading of the chat settings no longer changes the icon back,** and a milestone keeps a word in brackets such as "(active)", also when another one differs only by it.
- **A typed password is known by its look, and an instruction about a password field stays.** A word behind "password:" is hidden when it has a digit, a capital inside or a sign, or is Latin behind a Russian name, also in the bold labels, tables and blocks of a project's notes. Until now a word that ended its sentence was enough, so "Пароль: скрывать" lost the very decision. A password that is an ordinary word stays visible.
- **A point the asked reviewer could not show is told, whoever reviews later.** A last repair with files of another kind changed who answers for the goal, and the earlier "nobody could show this" was dropped from the message. Whether an answer was asked for is decided when it is handed in.
- **A corrected plan is compared without guessing.** A task counts as kept with its id and title, or with a title that is the only one of its kind in both plans. For everything else one word in the summary is asked for. Two tasks with one title could hide a lost one before.
- **One check the owner went on without excuses no other.** After a commit hook had changed files, a check that fell silent only then was taken as accepted too, and the commit was sent.
- **An answer cut off by a restart is dropped also when another question comes first.** The second question changed the run, and the unfinished answer then stood beside the one given again.
- **The coder of a card reads its card alone, whatever the card is called.** One named `main` was taken for the undivided request and got all words of the owner beside it.
- **A plan stored before this release with a space around the id of a task can be answered.** The number that was asked for held the space, and no form could.

## [1.17.0] — 2026-12-23

### Why this release exists
Coders worked card by card, but after them everything was one queue: reviewers waited for the checks, one fixer got the findings of all cards. And the orchestrator repaired mistakes without keeping their type from coming back. See [ADR-019](docs/adr/ADR-019-each-card-has-its-own-repairs.md), [ADR-020](docs/adr/ADR-020-prevention-at-the-earliest-stage.md) and [ADR-021](docs/adr/ADR-021-a-fast-model-in-the-shadow.md).

### Added
- **The owner's shift-left rule is part of the work.** The architect, the fixer, the recovery architect and the night reviewer get it sentence by sentence. A repair is taken only when it says how its type of mistake is prevented: by structure, by a check, or by a rule when nothing earlier works.
- **A night lesson leads to work.** It names the earliest stage that prevents the mistake and has a button that opens a new chat with a ready request. A rule is offered only after a second run made the mistake. Nothing is sent or changed without the owner.
- **Work that was undone is noticed.** When a run starts, git is asked which earlier runs were reverted. That costs trust, the screen of the run names the commit, and the night review reads the run again.
- **The program looks whether a result is live.** A card may name what to see on the running product and, for a public page, its address and a text that is there only after the change. The program looks for an hour and tells the owner when it does not appear. Until then the run does not count for trust.
- **A set of 30 real past defects** to try a model or an instruction on before it goes live: `node tools/past-defects/run.mjs`.
- **A fast model is tried next to today's rules,** off by default. Its answers are only stored; `bb graph-orchestrator shadow` shows where they differ.

### Changed
- **Reviewers start together with the checks.** Their answers count only when the checks pass and leave the files as they were.
- **Findings are repaired card by card.** Cards that share nothing are repaired side by side, each with its own number of repairs. The limit of agents grows with the cards.
- **Every card has its own commit,** so a line leads to the card it was written for.
- **Trust can be earned again.** One revert, or one failed run of medium risk, used to block it for ever. Now each asks for three more clean runs in a row.
- **The planner and the driver are split into their parts,** each below 500 lines, so cards about the orchestrator itself no longer wait for each other.

### Fixed
- **Lessons no longer go into `RULES.md` by themselves.** One of them ended in the middle of a word and was given to every agent.
- **What the next run is told about earlier lessons is shortened at a whole sentence.**
- **"Continue" no longer finishes a run nobody has looked at.** At any stop it did not know, the button in the side panel ended the run with whatever was in the files: a repair without checks, a review that was still running, research without a plan, a post without its editors. A run is done now only when the last edit was checked and read; otherwise the work goes on where it stopped. Research and texts are repeated as often as the owner asks. A text with nothing but remarks left can be taken as it is. Findings of a reviewer that asked nothing are repaired first, and those beside a question are named with it. A task that had been repaired is not given to a coder again.
- **Work that a lost machine broke off starts again.** After a day without the machine, "Continue" answered that the work goes on, and nothing started. An architect, a reviewer or the judge now goes on itself instead of a repair agent. The buttons in the chat now say what they do at each stop.
- **The owner hears every question.** When several agents needed something different, only the first question was shown and the others counted as answered. One that comes up after the run has stopped is sent at once. A question is no longer cut off after 257 characters.
- **A run no longer guesses where to work.** Started from a chat of another project it took the machine of that chat, and without a folder it worked in the one all chats share, without checks. BB is asked where the project lives; when that is not certain, the run does not start and says what to pass.

### Removed
- **The unconnected hook for a check after delivery.** It would have started a repair when the run's own copy was gone.

## [1.16.0] — 2026-12-23

### Why this release exists
In the last measured run the coders were done in 2.9 minutes and the whole run took 16.9. Repairs took the time: each one refined the check that had failed, and the next review found the next case. The card left the run with its fifth finding. See [ADR-018](docs/adr/ADR-018-a-repair-removes-the-condition.md).

### Added
- **`bb graph-orchestrator noted` lists what reviewers noted in earlier finished runs** without holding them, newest first, with the files of the card.
- **The answer to a start names the notes earlier runs left on the same files,** so they can be taken along.

### Changed
- **`AGENTS.md` is a map of this project in the form of AI Factory.** The old one sent every agent to read 54 KB of other documents before an edit, and part of them was out of date. The owner agreed to the new text on 2026-12-23.
- **A repair sees what the repairs before it closed.** Closed is what a later review by the same reviewer no longer names. What no reviewer has looked at again, for example after a repair that broke off, is listed apart as not confirmed. When a finding has the same cause, the fixer is told to make the outcome independent of the check that failed instead of refining the check.
- **A project with milestones in `.ai-factory/ROADMAP.md` gets a link to them** instead of a second list. The passport shows both files, and a milestone that stands in both only once.
- **What a run keeps in the project is written in English.** Only a question to the owner follows the language of the request.
- **The stage instructions have a file of their own,** `models/stage-instructions.ts`. No instruction changed by the move.

### Fixed
- **A second project setup no longer rewrites the roadmap.** Everything but the checkbox lines was lost. It now names the milestones that are missing in it. The ideas page is kept in the same way.
- **A page that somebody changes while it is being written is no longer replaced.** Setup, saving an idea or a milestone, an approved brief and the notes after a run name the text they started from. If the page is different by then, nothing is written and the work is done again with the new text, at most three times. A page that cannot be read is not replaced either.
- **A repair that broke off no longer hides its findings.** The next one gets them again.
- **The first milestone saved from chat no longer hides the roadmap of AI Factory,** and milestones without a number are no longer lost beside numbered ones.

## [1.15.0] — 2026-12-22

### Why this release exists
The coders of a run with cards are done within two minutes; the rounds after them take the time. The code reviewer sent the work back in 42 of 49 repeated rounds, often for cases nobody meets, and the merge judge never found a defect in a run that was already clean. See [ADR-016](docs/adr/ADR-016-the-effect-decides.md).

### Added
- **Reviewers name the effect of every finding, and the program decides what holds the run.** Rare cases and problems outside the change are noted: a fixer that is needed anyway may take them along, and the passport lists them. They no longer start a repair round.
- **The run panel shows the cards that were left out,** how many findings they had and the branch with their work.

### Changed
- **A clean run ends without the merge judge.** It still judges changes to payments, access, data and deployment, runs with a check that could not run, projects that name no check at all, reviewers that answered in text instead of the form, documents, and what is open after the last repair. The answer to a start says so. The chat card shows the judge only when there is one.
- **A card starts when the cards it needs are done,** not when the whole wave before it is.
- **The report of a research stage reaches the architect whole,** up to 8,000 characters each; one that is longer says where it was cut. Before, 2,800 were kept.
- **Collision warnings come from the runs that are at work,** not from a list nobody clears. See [ADR-017](docs/adr/ADR-017-collisions-from-live-runs.md).
- **The draft of AGENTS.md has the form of AI Factory:** overview, stack, folder tree, entry points, commands, documents, notes for agents, rules. The owner asked for it; 33 of the owner's projects already have it, and an agent finds the same thing in the same place everywhere. For a file that exists, setup offers the missing parts. The limit is now 150 lines and 12 KB. See [ADR-014](docs/adr/ADR-014-why-a-line-exists.md).
- **The program also follows the folder tree:** it reports a module folder that is new or gone, not only top folders, where the file lists that level.

### Fixed
- **A small fix in a project without any check is no longer delivered unreviewed,** also when earlier runs earned that trust.
- **Runs without a route plan (texts, marketing) count as risky when they change payments, access, data or deployment.** Only the tier named at the start counted before.
- **Many long findings no longer push the goal and the place of the change out of what a reviewer reads.**

## [1.14.0] — 2026-12-22

### Why this release exists
In the first live runs with cards the coders were done within two minutes, but one card with open findings held the accepted ones for up to 14 more minutes, and two of three runs were stopped by hand. See [ADR-015](docs/adr/ADR-015-accepted-cards-do-not-wait.md).

### Added
- **A card that still has findings after two repairs leaves the run.** The others are checked once more without it and delivered. Its work stays on a local branch, and the chat that started the run learns at once which card left and why. A second card can leave later.
- **`bb graph-orchestrator inspect` shows the times:** when every stage started, how long it took, the length of the run and the longest stage.

### Changed
- **Reviewers name the card of every finding** in their form.

### Fixed
- **Project setup uses the decision folder the project already has** (`docs/adr`, `docs/adrs`, `docs/decisions`, `doc/adr`) instead of adding a second one with its own first record. A status written as a heading is read correctly.

## [1.13.0] — 2026-12-22

### Why this release exists
The owner asked whether the reason for a function can still be found after half a year, and why AGENTS.md of this project was poor. A commit named its run, but the request and the findings went away with the run's copy. Project setup never looked at AGENTS.md. See [ADR-014](docs/adr/ADR-014-why-a-line-exists.md).

### Added
- **Every delivered run leaves a passport** in `.orchestrator/runs/`: the request, the cards, why it was built this way and how each finding ended. The commit names it and lists the cards. Passwords, keys, mail addresses and home folders are taken out, also from the pull request.
- **Project setup looks at AGENTS.md** and tells the agent what to do: draft it when it is missing, offer a list of corrections when it is there. The file changes only after the owner's yes.
- **A message when a run made AGENTS.md wrong:** it still names a file the run removed, or does not know a top folder the run added.

### Changed
- **The project rules come first in the context of every stage** and end at a whole line. They stood last and were cut twice.
- **Every stage is told that the code is right when a document disagrees with it.**
- **Where AI Factory already describes the structure, setup only leads there** instead of writing a second description. Two of them had drifted apart in this project.

### Fixed
- **A second project setup no longer overwrites** the product map, the architecture note and the first decision record. It names what was asked for and is missing in them.
- **An edit made in the second in which git last read the file is no longer lost.** It was missing from the review and from the delivery.
- **Long findings no longer push the project rules out of the instructions of a repair.**

## [1.12.0] — 2026-12-22

### Why this release exists
Results of agents were searched in their text. An empty list in bold counted as a finding, and a finding that mentioned a login stopped the run for the owner. More patterns did not help, so agents now hand in a form. See [ADR-013](docs/adr/ADR-013-stage-results-as-a-form.md).

### Added
- **Agents of a run hand in their result with a tool.** The plugin answers at once and names what contradicts itself, so the agent corrects it instead of a new agent being started.

### Changed
- **A run waits for the owner only when an agent says so in the field for it.** Words such as "login" or "data loss" in a finding are no longer a reason to stop.
- **Agents of a run see one tool of the orchestrator, the form.** They cannot start other runs.
- **The search for keys skips only the invented key itself,** no longer its whole line, where a real key could hide.

### Fixed
- **One "continue" is enough when two agents wait for the same thing.** The run repaired one task and then stopped again for the other one, without end. "Advance" returned to the old question in the same way.
- **A repeated task starts a new chat.** The ended one came back with its old answer.

## [1.11.1] — 2026-12-22

### Why this release exists
The first live run with cards (`three-small-text-defects-20261222`): three coders worked at once and were done after 1.9 minutes. Two cards were accepted after 11 minutes, the third one went through three more rounds, because every review found a rarer spelling of a path in free text. That card was dropped: cards name their files, so no further pattern is needed.

### Changed
- **Reviewers of code have a bar for blockers.** A finding holds the run when ordinary use meets it, or when it loses data, leaks a secret, opens access or breaks what worked before. Rare input, and the next rare variant of a finding that was just closed, is noted as `[later]`.
- **The answer to a start names the stages that run** and says why research, the architect or the security reviewer are left out.

### Fixed
- **Lessons end at a whole sentence or word.** They were cut in the middle of a word, and the second cut could drop the fix and leave only the quoted problem.
- **The chat shows the result card also for result lines in bold or backticks.** The owner saw raw technical lines instead.

### Removed
- **"Max active reviews" and "Node memory token cap" are gone from the settings screen.** No code reads either value, so changing them did nothing. Both stay stored.

## [1.11.0] — 2026-12-22

### Why this release exists
Batch 2 of the conveyor plan. The first live run on 1.10 gave a three-file fix three research passes, an architect and three reviewers, and then spent two repairs and three closing rounds on one lost review verdict, although the code was right after 77 seconds. Requests still travelled whole through every stage, and reviewers never saw what they had found before a repair. See [ADR-012](docs/adr/ADR-012-task-cards-and-route-by-files.md).

### Added
- **Task cards.** `handoff_start` takes `cards`: one result, up to 5 numbered points with their check, up to 5 files, 2,500 characters. Cards beyond the limits or with files that do not exist are sent back before anything starts, with advice where to split. Good cards go straight to the coders, all independent ones at once.
- **A route for the size of the task.** A small fix runs coder, checks, one reviewer and judge. Larger tasks get an architect; research runs only when the cause or the place is unknown, and then once instead of three times.
- **Numbered points and findings.** Coders and the reviewer of the goal answer for every promised point. Findings keep their number from the reviewer to the fixer and back.

### Changed
- **Risk comes from the changed files,** not from words of the request. It adds a security reviewer instead of a longer route, and the real change is measured again after coding.
- **An oversized or unordered plan goes back to the architect once.** A broken order used to fail the run.
- **Fixers repair every place with the same cause** inside the change.

### Fixed
- **A reviewer that ends without a verdict is asked again** instead of starting a repair. If it stays silent, the judge does that review and gets what this reviewer had found before the repair.
- **Half an answer is no decision.** A bare "pass" without the list of findings, or a judge without a lane, could finish a run. Reviewers, the plan reviewer and the judge are now asked again.
- **A plan is complete or it is none.** One unreadable task used to disappear with its part of the goal. The architect is asked again, and everyone who judges a plan finds it in full in the working copy, because the texts of a prompt are shortened.
- **An empty list of findings is empty in every usual spelling.** `**HANDOFF_BLOCKERS:** []`, "none" in bold or a list in a code fence was read as a finding that nobody could repair, and used up the repair rounds.
- **A finding keeps its number in closing rounds too.** What the judge and the reviewers say about one item stays one item, failed checks have one number for all, and a late answer no longer renumbers the others. The point `F3.1` of a card named F3 is not taken for finding F3.
- **Files named in a request are found in every usual spelling:** route groups such as `(auth)`, absolute paths, bold text, Russian quotes, line suffixes, `Dockerfile`. Versions, web addresses and product names such as `Next.js` are none.
- **Code changed under a work type for texts is checked and reviewed like code,** with a security reviewer when its files call for one. Plain texts and tables (`.txt`, `.csv`) stay with the writers.
- **Risk is also seen behind an acronym:** `JWTVerifier.ts` counted as harmless.
- **A pilot that waits for a task of its own wave no longer stops the run.**
- **A defect found by one reviewer is repaired** even when another reviewer is unavailable; it used to go to the judge.
- **A reviewer added because the change grew stays** when a repair makes the change small again. Its findings used to be dropped.
- **Moved files and very long changes are measured completely,** so a sensitive file cannot leave its folder without a security review.
- **Risk zones work across folders** (`src/**/vault/**`) and for protected documents such as `AGENTS.md`.
- **A stored run can always be read back.** One broken row used to break every list of runs.
- **Trust is earned only by runs without a repair.**
- **The settings screen no longer mentions the memory cap.**

---

## [1.10.1] — 2026-12-22

### Why this release exists
The first real run on 1.10.0 waited five minutes for its code reviewer on a 24-line change. Reviewers were told to run no shell commands, which is right for Claude Code, but a shell is the only way Codex reads files. The Codex reviewer therefore opened the files in TextEdit through its computer-use tool and got stuck in a dialog, on the owner's screen.

### Fixed
- **Every reviewer can read.** Read-only stages use their file tools, or plain reading commands (`cat`, `sed -n`, `rg`, `ls`) when they have none. Builds, tests and anything that writes stay forbidden.
- **No stage may operate desktop apps or the screen.** Codex brings computer use on its own, so BB's limits do not remove it; every stage is told so. ADR-011, section 3, is corrected.

---

## [1.10.0] — 2026-12-22

### Why this release exists
An audit of 21 real runs (1411 minutes) showed why small tasks took hours: tasks waited for each other without a reason, every code run worked in the owner's folder although isolation was switched on, 36 of 87 reviews never saw which files had changed, and coders were sent to repair faults of the machine. This is batch 1 of the conveyor plan: a run gets its own place, and a reviewer gets the real change. See [ADR-011](docs/adr/ADR-011-own-working-copy-and-reviewed-change.md).

### Added
- **Own working copy per run.** The host creates a git worktree and branch outside the repository, with dependencies and ignored `.env` files; BB only connects it. If that fails, the start is refused with a reason instead of silently using the shared folder.
- **Uncommitted changes are asked about.** `handoff_start` lists them and stores nothing until `uncommittedChanges` is `include` or `leave`. `startRef` starts a run from another branch or commit.
- **One change file for reviewers.** Stage-0 writes the complete change as a patch; critics and the judge read it instead of rebuilding it.
- **What is delivered is what was checked.** Files a reviewer changed or left behind are taken out after the review and again before delivery, and kept in a folder beside the copy that outlives it. Delivery commits exactly the checked files and pushes exactly that commit, also when the owner has added commits to the same branch.
- **Edits of the owner are not lost.** Approving a waiting run is refused while its copy holds unchecked edits; the message names them, and "continue" has them checked.
- **Real tool limits.** Reviewers on Claude Code can only read; coders have no code maps; no agent of a run gets the orchestrator's own tools. BB applies the limits, and the prompt of every stage names what its role allows. A short fault of BB no longer starts an agent without its limits.
- **Machine or change?** A check that does not finish is repeated on the starting code. A fault of the machine stops the run with a named need and starts no fixer. A check that is too slow with and without the change does not stop it. The card offers "repeat the checks" and "go on without them".

### Changed
- **Tasks of one wave start together.** The pilot is opt-in, and path patterns are compared by their folder.
- **The strong fixer comes after the first failed repair.** Both attempt limits default to 1.
- **Coders check their own files;** the whole suite runs once, in Stage-0.
- **Required text is never cut.** Only background text is shortened, and the prompt says so.
- **A run from a feature branch delivers into it,** by fast-forward only.
- **`merge-to-main-and-push` applies only to runs that started from the base branch.** Others are pushed on the branch they started from, which may hold unfinished work.
- **`cleanup-worktrees` removes the copies of finished runs** and keeps every copy with uncommitted work.

### Fixed
- **Secrets stay out of pull requests.** Title, text and comment are cleaned before they are sent.
- **A merge delivery never works in the owner's folder.** The merge is built apart, the folder only moves forward to it, and edits or ignored files in the way keep the work on its own branch. Only the merge is sent, not what the owner committed since.
- **Commits made after the checks are not published.** They stay on this machine on a branch the delivery names.
- **A failed push is repeated with the same commit,** also in projects whose commit hook formats files, and a fault during cleanup no longer makes a delivery start again.
- **The judge sees all its evidence** and every item of a closing round, however long the goal is.
- **A stopped environment is not repaired by code.** Continuing a run that stopped at its checks repeats the checks. A failing test that merely mentions a full disk still goes to a fixer.
- **A trusted small fix gets its reviewers** when one of the checks gave no answer.
- **A circular import** between memory-hub and pm-room no longer depends on load order.

### Verification
- Independent review of the first implementation: 35 findings, 31 confirmed and 4 called overstated by a second model, all 35 addressed. A closing review of the fixes brought 29 more; 33 new tests that fail on the earlier code cover the ones that were fixed, and ADR-011 lists the four that were left as known limits. Real-repository tests cover copying, delivery and removal. See [ADR-011](docs/adr/ADR-011-own-working-copy-and-reviewed-change.md).

### Compatibility
- Runs stored before this version have no own copy and finish in the source folder. Nothing is ever put back there.
- Stored settings keep their values: set both fixer limits to 1 in the settings to get the new order.

---

## [1.9.0] — 2026-12-22

### Why this release exists
A live hub audit of 33 runs found 8 runs waiting for the owner at `merge_judge` even though their remaining work was mechanical and agent-fixable: rerun a check, commit already-written fixes, record existing evidence, or repair three precisely located defects. The same audit found active long-running workers misclassified as stalled and duplicated, Stage-0 evidence missing or misread because it ran in the wrong workspace, and a killed command treated as an ordinary failure. This release keeps approved handoffs moving autonomously while preserving explicit stops for owner-only input, No-Go boundaries, and real loss of progress. See [ADR-010](docs/adr/ADR-010-autonomous-closing-rounds.md).

### Fixed
- **Recovery after partial spawns and host outages.** Round-four handoff review found duplicate stock threads, stale wave retries, and a delivery shortcut after an offline timeout. Recovery now checks stock plugin metadata after a lost response, defers retries behind owner and host stops, and preserves backoff after a failed replay. Offline timeouts require a parent notice and explicit continuation. Explicit environments bind connectivity and delivery to the target workspace.
- **Verification coverage.** The same review found missed credentials in NUL-containing files, missing Git history treated as clean, and worker reports clipped before budget allocation. Stage-0 now checks NUL-interleaved tokens and blocks unresolved commit ranges. The judge shares the available budget across full worker reports. See [ADR-010](docs/adr/ADR-010-autonomous-closing-rounds.md).
- **Delivery stops when a git step does not finish.** A failed or timed-out `git add -A` could let `git commit` record older, unscanned staged content; a timed-out status, branch or remote probe could report unsaved or unpushed work as delivered; a failed `git checkout -b` could commit to and push the base branch. Each now stops delivery, and unfinished git steps are retried as transient.
- **The secret scan covers what staging covers.** It now starts at the repository top level, so new files in sibling folders of a subfolder workspace are scanned, and it also reads content that is staged but no longer in the working copy.
- **Stage-0 folder identity includes the host.** Another project's environment is used only when it is the same path on the same known host.
- **Steady timeout test.** The night reviewer SIGTERM-resistance test holds its deadline until the child is ready.
- **Judge evidence names every cut or dropped worker report**, including when the omission list is longer than its reserve.
- **A stored retry survives pause and resume.** Entry points now look at the stored pending spawn and the current stage before planning.
- **The interruption limit holds when the fixer fails to start.** The wait for the old wave worker is no longer restored over the fixer stage.
- **Retry works after the very first spawn used up its attempts.** The stage where the run stopped is kept and started again.
- **A repeated interruption of one worker keeps the others' work.** Past the interruption limit, a stored retry of another agent starts first, and a fixer is not started while another agent of the stage still waits for the host.
- **Shortened report names stay distinct** when they differ in the middle and share their endings.
- **Work on a detached HEAD is not lost.** Delivery creates a `…-detached-<sha>` branch before committing, so the pushed branch holds the commit.
- **Nothing unscanned leaves the machine.** Delivery reads the changed files before staging, scans the exact staged tree and commits with a plain `git commit`, so the index lock, hooks and concurrent commits behave as git defines. Every push then goes through one gate that scans message, file names and content of each commit the destination does not have, including what a merge commit changed itself, and pushes exactly the scanned commit without tags. The destination itself is asked what it has. A merge delivery is checked before the merge, so a refused commit never gets into the local base branch. A finding, a failed or unfinished scan, or an unreadable branch refuses the push, names file, line, rule and commit, and goes to the closing fixer. Three earlier attempts to undo a refused commit each damaged another process's work, so delivery takes nothing back. Runs that deliver from one repository at the same time do not refuse each other: the gate fetches without moving shared tracking refs. Independent reviewers reproduced the bypasses and this refusal with the real service and rechecked every item after the fix. See [ADR-010](docs/adr/ADR-010-autonomous-closing-rounds.md).
- **`bb graph-orchestrator status` shows the installed version.** It was frozen at 1.4.2; a test now compares it with `package.json`.
- **A host wait from a stage the run left is dropped** (including on stage transitions and `manual.advance`, while refused `infrastructure_offline` advances keep stored retries and waits), so stale waits cannot restart old work over the current stage or hold its result.
- **Report ids keep separate names** in the judge evidence even when they differ only in spacing, tabs vs literal `\u0009` escapes, stage prefixes, or redacted boundary tags, because omission deduplication runs on raw `reportKey` values before display formatting.

### Added
- **Autonomous closing rounds:** yellow/red merge verdicts, ordinary wave failures, and mechanical missing evidence now start bounded closing rounds (`fixer → Stage-0 → critics → judge`) instead of going directly to `awaiting_human`. Closing rounds do not consume `maxFixRounds`, run up to 4 rounds while open items shrink or change, and stop after two consecutive rounds without progress. Closing-round critics focus on the assigned items and regressions caused by the fix.
- **Activity-based stall detection and safe retry:** stalled-worker detection uses the newest BB thread event when available, never treats a working thread as stalled merely because it is old, falls back to a conservative 120-minute creation-age limit when BB exposes no activity signal, requires a confirmed stop before any replacement worker starts, and accepts a late result when no newer retry exists.
- **Workspace-correct Stage-0 evidence:** Stage-0 runs in the pipeline workspace, records command exit codes plus checkout/commit evidence for the merge judge, reports killed commands as timeouts, and retries each timed-out command once with a doubled limit instead of mislabeling it as a test failure. An unresolved environment workspace or host is now an infrastructure wait retried by reconciliation for up to 24 hours, never a silent fallback into the shared checkout and never a fixer round.
- **Manual continue command:** `bb graph-orchestrator continue <runId>` deliberately resumes a stored `awaiting_human` run, including rows written before this release, with one closing round. Plugin updates never restart stopped runs by themselves; non-`awaiting_human` runs are refused with structured CLI error codes.
- **Delivery recovery classifier (`delivery-recovery.ts`):** git delivery and post-delivery verification failures are classified as transient (retry once), agent-fixable (closing round), owner-only (immediate `owner_input` stop with `ownerNeed`), or unknown (one closing round, then the normal progress rule). Merge conflicts, rejected pushes, hooks, and failing checks no longer stop unconditionally, while authentication, permission, missing-credential, and protected-branch failures still require the owner.
- **Guaranteed parent notices and retry outbox:** completion, pause, failure, needs-owner, and delivery-failure notices bypass the progress-notice noise mode, retry once immediately, persist in the additive `handoff_notice_outbox` table when undelivered, resend on reconcile even for terminal runs, deduplicate by `(pipeline_id, event_key)`, use growing pauses up to 15 minutes with no attempt-count cap, and stop only after 48 hours with an error log.
- **Infrastructure interruption recovery and spawn-failure liveness:** host-daemon disconnects, offline execution hosts, and BB server restarts are distinguished from work failures, consume no fix/closing round, wait up to 24 hours while the host is offline, restart the same logical stage key with a prompt that says the predecessor was cut off and its partial edits are in the tree, and then bound repeated host-online interruptions. Reconciliation also replans any running pipeline left with no running stage record or active host work, reusing the same keyed thread when a spawn threw after creating it and failing after three bounded attempts with stored `spawn_recovery_exhausted` evidence and a parent notice.

### Changed
- **Host secret scanning (ADR-010 §2)** now checks complete added lines, including lines starting with ++ and files marked binary by Git, plus non-ignored untracked text and committed additions even with local edits. Scanning only a diff prefix missed credentials. The host returns file, line and rule for findings and suppresses raw scan output.
- **Worker output and delivery (ADR-010 §2)** now preserve real exit codes with bounded head and tail output so verbose suites can finish. Signal termination cannot pass. Truncated porcelain output still signals changes for delivery, while incomplete file lists cannot establish a clean tree.
- **Recovery after interrupted work (ADR-010 §§4, 8)** now covers runs beyond the first 50, paused and parallel disconnects, stock host probes, expired waits, and failed starts of wave repairs and judge retries. Owner blockers take priority over outstanding peers.
- **Journaled spawn intents (ADR-010 §8.7):** every planned agent start is recorded before the spawn and replayed exactly (same stage key, thread key and prompt) when the spawn throws, so a plan revision, transient retry or closing fixer is no longer replaced by a stale round, misread as a failure, or duplicated under a second key. A Stage-0 wait whose rerun already passed is no longer restored when the follow-up critic spawn fails.
- **Run-host checks and repair context (ADR-010 §§8.8–8.10):** host connectivity is probed for the run's own host (resolved through its environment when `hostId` is missing), never for any connected host; replacements for interrupted repair agents receive their open items; continue keeps a wave-node fixer's origin; worktree provisioning runs inside the pipeline queue so a reconcile sweep cannot start the first agent in the source checkout.
- **Secret handling around Stage-0 and delivery (ADR-010 §2.7):** the worktree secret scan runs after project checks, `git diff --check` returns only locations, and git delivery rescans the worktree on the host before staging. The notice outbox sweep now pages through every pending notice.
- **Merge-judge evidence contract:** the judge prompt now carries the latest round's Stage-0 command results, critic verdicts, every latest worker/fixer report that can share the evidence budget, and recorded checks so the judge cannot invent missing-evidence blockers when evidence exists. Long report bodies are shortened first under a shared cap, short reports stay intact, and cuts are named; when rounds overlap, the newest Stage-0 verification record is authoritative instead of an older successful round matched to stale critics.
- **Wave-aware closing recovery:** a closing fixer launched for a blocked wave worker records its wave/node origin and, after passing, returns to unfinished wave execution rather than jumping straight to Stage-0 and acceptance; only the repaired node is treated as fixed.
- **Current-round verification guard:** a green closing-round judge cannot auto-complete when the current-round Stage-0 record is missing, running, failed, blocked, or otherwise lacks clean pass evidence; the deterministic gap becomes the next closing-round open item.
- **Structured stop and notice durability:** explicit judge stop reasons and owner needs survive completion while paused and are reused after resume instead of falling back to fragile text heuristics; repeated mandatory lifecycle events reopen their notice-outbox row instead of being swallowed by an older delivered row.
- **Closing-context priority:** closing-round open items are emitted before the goal, project passport, and bounded upstream context so a maximum-size goal cannot push the items the fixer must repair out of the prompt.
- **Remaining human stops are explicit:** ADR-010 inventories every `awaiting_human` transition and its reason. `awaiting_human` remains for owner-only input, No-Go boundaries, explicit owner approval policy, and measured no-progress after the autonomous budget.
- **Loop-breaker fixes for autonomous recovery:** wave-origin fixers keep their node through recovery-architect hand-off and regular-budget exhaustion, so dependent waves still run; a failed closing fixer for a wave node is judged on its own new items (and stops at once for CAPTCHA/login/No-Go) instead of the worker's stale blockers; failed workers and fixers check owner-only items before another fixer is spawned; the four-round closing cap counts every round in the closing ledger (merge judge, wave recovery, and delivery recovery), so a reset `closingRound` can no longer yield `fixer:c5`; a spec architect blocked on agent-fixable items gets another revision under the same progress rule and stops for the owner only on owner-only input, No-Go, or an explicit `HANDOFF_STOP_REASON`.
- **Bounded judge evidence and honest prompt truncation:** critic blocker lists in the merge-judge evidence block are capped per critic (8 items × 300 chars) and the whole block has a 12000-character hard cap with every cut named under `Evidence omissions`; an over-long stage prompt keeps its stage mission and structured-output instructions and names the omitted context instead of silently losing the tail.
- **Stage-0 cannot pass with a skipped check:** the added-line secret scan reruns once on timeout and then reports a timeout blocker, a non-zero scan exit is a blocker (unborn repositories scan index and working tree instead), and an unreadable or unparsable `package.json` is a blocker instead of an empty check list.
- **Delivery target policy is unchanged:** the default remains `open-pr`; automatic merge, release, production deploy, and live plugin installation remain outside this release.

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
