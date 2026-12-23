# Changelog — Graph Orchestrator (`bb-plugin-graph-orchestrator`)

All notable changes to `bb-plugin-graph-orchestrator` are documented here with **what changed**, **why / what incident triggered it**, and **which engineering talks or ADRs informed the design**.

Format: `[version] — YYYY-MM-DD` · Every release MUST update this file and reference any new or updated ADR in [docs/adr/](docs/adr/README.md).

---

## [Unreleased]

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
