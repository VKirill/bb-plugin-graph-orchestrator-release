# ADR-016: The Effect of a Finding Decides What Holds a Run

- **Date:** 2026-12-22
- **Release:** v1.15.0
- **Builds on:** [ADR-012](ADR-012-task-cards-and-route-by-files.md), [ADR-013](ADR-013-stage-results-as-a-form.md), [ADR-015](ADR-015-accepted-cards-do-not-wait.md)

## Status

Accepted

## Context

With cards the coders are done within two minutes. What takes the time are the rounds after them: repair, checks and review need 4 to 5 minutes together. Measured on the stored runs of the live hub:

- The code reviewer sent the work back in **42 of 49** repeated rounds. In the runs with cards most of its findings were true, but many described a spelling or an order of events that nobody meets, such as a tab before a list. The rule "rare cases do not hold the run" stood in its instructions as text and did not help.
- The merge judge ran **15 times** on a run whose checks and reviewers had all passed. It agreed 12 times; 3 times it asked to run or save something once more. It never found a defect.
- In `live-collisions-and-reports-20261222` card K4 needed only K1, which was done after 1.2 minutes. It started after 4.7 minutes, because K2 of the same wave was still at work.

## Decision

**The reviewer says what a finding does to whom, and the program decides from that whether the run waits for it.**

- **One entry per finding** in the form: `problem`, `scenario` (who does what, and what happens then), `effect`, the number of an earlier finding it continues, and in a plan of several tasks its `task`. This replaces `blockers` and `openTasks` for reviewers.
- **These effects hold the run:** `ordinary_use`, `breaks_existing`, `goal_point_missing`, `data_loss`, `secret_or_access`. **These do not:** `rare_case`, `outside_change`. The status of the form does not matter for this.
- **A finding that holds nothing is not lost.** The fixer sees it as a note when a repair is due anyway, the reviewer sees its own notes in the next round, both only as far as the goal, the findings and the change leave room, and the passport of the run lists it under "Noted, did not hold the run". It never causes a round.
- **A run ends without a judge** when the checks passed completely and no reviewer has an open finding. The judge stays when payments, access, data or deployment are touched, when a check could not run, when the project names no check at all, when a reviewer gave no answer or answered in text instead of the form, for documents, and after the last repair. Whether payments, access, data or deployment are touched is read from the changed files, also in runs without a route plan.
- **A task starts when the tasks it names in `dependsOn` are done** and nobody works on its files, also while the wave before it is still at work. A task that names nothing keeps the order of the plan.

### Rejected

- **Fewer repeated reviews or only the last repair for a reviewer that had passed.** It would have saved 13 minutes over 49 rounds, because the others wait for the code reviewer anyway.
- **A second model that judges how serious a finding is.** One more call per finding, and it knows less than the reviewer who read the code.
- **Reviewers together with the checks in repeated rounds.** Checks passed in 53 of 56 of them, so about a minute per round could be saved. The change file, the restored tree and a stop of three reviewers would have to be rebuilt for it. It stays open until this release is measured.

## Known limits

- The reviewer chooses the effect. One that calls a serious defect rare lets it through; the scenario next to it and the passport make that visible.
- An agent without the form answers in text lines. There it leaves rare cases out itself, and the judge stays.
- How much time this saves is not measured yet. The run to compare with is `live-collisions-and-reports-20261222` on v1.14.0: 4 cards, 2 repairs, 16.2 minutes.
