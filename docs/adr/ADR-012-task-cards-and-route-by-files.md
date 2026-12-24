# ADR-012: Task Cards, a Route Chosen by Files & Findings That Keep Their Number

> [!NOTE]
> **Superseded in part by [ADR-037](ADR-037-deep-overhaul-model-inversion-and-lean-loop.md).** A card holds up to 20 files, a cohesive request goes straight to one coder, the plan is reviewed only when a wrong one costs much, and one reviewer reads every run: neither risk nor size adds another. No judge reads for a silent reviewer. This replaces the size table of §1, the 5-file limit of §2 and the judge of §5.

- **Status:** Accepted
- **Date:** 2026-12-22
- **Release:** v1.11.0
- **Builds on:** [ADR-004](ADR-004-typed-review-triage-and-resilient-planner.md), [ADR-006](ADR-006-two-way-door-quick-loop-and-ci-classifier.md), [ADR-010](ADR-010-autonomous-closing-rounds.md), [ADR-011](ADR-011-own-working-copy-and-reviewed-change.md)

## Context

The audit of 21 real runs and the first live run on v1.10 showed the same causes again and again:

- **Words chose the route.** A three-file fix got three research passes, an architect and three reviewers, because its text had a numbered list and named "settings". 22 of 23 earlier code requests would have taken the full route.
- **The whole request travelled through every stage.** One request held 11 separate jobs. The architect cut it into three tasks with 7–15 paths each; 25 of 59 executed tasks owned more than five paths, and the longest one ran 65 minutes.
- **Reviews did not converge.** Reviewers never saw what had been found before the repair, so every round searched from zero.
- **A reviewer without a verdict was treated as a defect.** In the first live run on v1.10 one lost verdict cost two repairs, a judge and three closing rounds on code that was correct.

## Decision

### 1. Files and the unknown choose the stages, risk only adds a reviewer

`auto-triage.ts` counts source files. Tests, documents and lock files come along with a change and do not count. Lists and single words decide nothing.

| Size | When | Stages before the coder |
|---|---|---|
| tiny | a fix with a known cause, up to 3 source files | none |
| normal | a feature, or up to 5 source files | architect; its plan is reviewed only when it is split, risky or open-ended |
| large | more than 5 source files, or 3 and more tasks | architect and plan reviewer |
| unclear | the cause is unknown, or a feature names no file | one research pass, architect, plan reviewer |

- Risk comes from the names of the changed files and the zones of the settings. It adds the security reviewer and never a longer route. Zones also count for documents, because the owner lists them on purpose; `**` stands for any number of folders.
- A request longer than one card (2,500 characters) goes to the architect, who splits it.
- After the code is written the real change is measured, with the old places of moved files and with files beyond the 300 that are listed one by one. It can add reviewers and raise the risk. Who once reviewed a run stays in it, even when a repair makes the change small again: nobody else can say whether its findings are closed.
- Code written under a work type for texts gets a code work type, by the files of the cards, of the plan or, for documents, of the request. When only the architect finds out that source files change, the run still gets the checks, a code reviewer and, for sensitive files, the security reviewer. Otherwise it would skip them. Plain texts and tables are documents, lists of packages such as `requirements.txt` are code.
- The chosen route is stored with the run (`routePlan`). Runs without it, older ones and texts, keep the fixed stages.

### 2. A card is one result

`handoff_start` accepts `cards`. A card holds one result, 1–5 numbered points with the command that proves each, at most five files, places to read first, limits, and the cards it depends on. At most 2,500 characters.

- The limits are checked by code before anything is stored or started. A refusal names every card to correct, so it costs seconds instead of a run. Files that do not exist at the starting point are named as well; files a card creates belong in `newFiles`.
- A card that uses a file another card creates has to wait for that card, and one file has one creator. Both are checked before the start.
- `sizeException` lets a card through that really cannot be split, with the reason.
- Finished cards go straight to the coders: no research, no architect, no plan review. Cards without open dependencies start together.
- The coder reads its card and the place of the whole request, not the request itself. Several cards bring the spec reviewer, who compares their sum with the request.
- The limits are not part of the stored schema: 29 of 88 stored tasks are larger, and their runs must stay readable.

### 3. The architect works under the same limits

A program checks the size and the order of the plan. The first plan that breaks a limit goes back to the architect once, whole and with the tasks named. An answer without a plan does not use up this chance. A second plan goes on even when it is still large: a slow run is better than none. A broken order used to fail the run at once; now the architect gets one chance to correct it.

- One unreadable task makes the whole plan unreadable, and the architect is asked again. Dropping the task would drop its part of the goal without a word.
- The first review of a plan is always a full one, also after a program had sent an earlier plan back. Only a plan that a reviewer has judged is re-checked against the listed items.
- The texts of a prompt are limited, so a long plan is shortened there. Everyone who judges it finds it complete in `.graph-orchestrator/plan.txt` of the run's copy, written again before each such stage.

### 4. Points and findings keep their number

- Coders answer for every point of their task by its number. The reviewer of the goal answers for every point of the run, and then compares the points with the request itself.
- Findings are numbered F1, F2 through the whole run. An open finding keeps its number in every later round, a new one gets the next free number, and failed checks are numbered C1, C2. The reviewer who made a finding gets it back under that number after the repair, also when the reviewer is asked again or replaced after a lost connection. A number belongs to the reviewer it was given to: whoever counts its own list from F1 means new findings. Closing rounds keep the numbers as well: what the judge and the reviewers say about one item is joined under its number. An answer that arrives after the run has moved on no longer changes them. It first says which are closed. A new finding still holds the run when it lies inside the change and names the place and the failure; anything outside goes to a later list.
- The fixer looks for the same cause in the whole change, so one cause does not come back in three rounds.

Reviewing only the old findings was considered and rejected: in one audited run the second round found 11 new real defects.

### 5. A missing verdict is asked for again, not repaired

A reviewer that ends without the required lines is started again, at most twice, while the others keep working. If it stays silent, defects of the other reviewers are repaired first. Without any, the judge reads the change itself and does that review, also when it was the only reviewer. The missing verdict is no finding: a green verdict of the judge finishes the run. The judge gets what the silent reviewer had found before the repair, because nobody has confirmed that repair.

A decision counts only when it is whole. A pass needs its list of findings, even an empty one, and the judge needs a lane. A bare "pass" from a cut-off answer could finish a run before. Workers are not held to this: the program checks their work itself.

## Known limits

- One stage and one repair counter still belong to the whole run, not to a card. A repair therefore waits for the wave.
- Cards of a later wave wait for the whole earlier wave, also when their own dependencies are done. In the audited runs this cost about 6 minutes in total.
- The existence of files is checked only for runs with their own working copy.
- Whether the commands of a card fail before the work is not checked.
- The gain in time is calculated from old runs. It has to be confirmed by the next real ones.

## Consequences

- A small fix runs coder, checks, one reviewer and judge.
- The chat has to write a task instead of forwarding a discussion. The tool description says how, and a refusal repeats it.
- `HandoffWaveTask` has two optional fields, `doneWhen` and `sizeException`; `HandoffPipelineRecord` has `routePlan`. Older rows read as before.
