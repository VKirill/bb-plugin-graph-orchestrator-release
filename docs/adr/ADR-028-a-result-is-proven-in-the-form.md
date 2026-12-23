# ADR-028: A Result Is Proven in the Form, and Measured by the Owner's Words

- **Date:** 2026-12-23
- **Release:** v1.20.0
- **Builds on:** [ADR-013](ADR-013-stage-results-as-a-form.md), [ADR-016](ADR-016-the-effect-decides.md), [ADR-020](ADR-020-prevention-at-the-earliest-stage.md)

## Status

Accepted

## Context

A comparison with AI Factory, read by two models, showed where a run could end green without anybody having shown that the request was met.

- **The most ordinary request is "this does not work, repair it".** Its coder was asked neither to reproduce the fault nor for the cause. The checks of the project could be green before and after without touching what was reported.
- **Points that must be true were asked for in words.** A coder or a reviewer that left one out was not noticed.
- **A run knew only the goal the chat had written.** What the chat left out was missing for everybody after it.
- **An answer of the owner was a button.** Whatever they had to add never reached the agent that had asked.
- **A commit hook could change checked files,** and the result was sent with a remark.

## Decision

- **A repair shows the fault first.** Its coder hands in the same check before and after the change, or says why there is none and what was seen instead, and the cause with its prevention. Two equal results are refused. The route, a card or the plan (`repairs`) says which tasks owe it. A run that was asked for as a repair keeps that when it gets a plan, and its plan needs a task that repairs.
- **A fault nobody showed is no stop.** It becomes a `not-checked=fault-…` line of the checks. So the run has a reviewer and a judge, and earns no trust. The judge is told that this alone is no blocker: no repair can go back in time.
- **One answer per numbered point,** met, missing or not shown, with its proof: from the coder for its task, from the one reviewer who answers for the goal for all of them. The program compares the numbers. A missing point needs a finding. One nobody could show holds nothing and is told with the delivery. Closing rounds and runs that lost a task are left out.
- **Every code task has a point,** also the one task of a small request. A document that is asked for with points answers them too. The chat hands points over in `doneWhen`; without them the goal is the point.
- **A corrected plan loses no task without a word.** The program compares it with the plan before.
- **The owner's words travel with the run** and with a proposal, without secrets. Whoever plans or measures reads them. Coders do not: their task is the plan's. The one who takes the whole request does, and so does whoever repairs it, because no plan and maybe no reviewer comes between.
- **Answers are stored with their question** before the next step is planned, and every later agent reads them. An answer the run could not take is taken back.
- **A commit whose content a hook changed is checked again before anything is sent.** A ref in the copy says that nobody has checked it yet, so a repeated delivery cannot send it either. Failed checks go to a repair, a machine that cannot say goes to the owner.
- **The row of an agent stores the version of its form.** BB shows a chat the form it began with, so an agent at work during an update is not asked for a field it cannot see.

### Rejected

- **Stopping for the owner when the fault does not show.** A named cause and a safe change are worth more than a waiting run.
- **Copying the changed tests onto the starting code and running them there.** A failure may come from a missing helper or fixture, which says little about the fault.
- **Reading the points out of the goal.** That would be another pattern over free text.
- **Another review after a hook.** Mostly it formats; the checks see what it breaks.

## Known limits

- The program checks that the evidence is complete, not that it is true. The reviewer reads it.
- A coder that hands in lines of text instead of the form gives no evidence, so its repair counts as not shown.
- A form with a lost task or without a repairing task is sent back twice, then it is taken; the chat is told about the lost task, and a plan that repairs nothing goes to the judge and earns no trust.
- What a hook changed was read by no reviewer, only by the checks.
- Only a run with its own copy is checked again after a hook. In a shared folder a delivery takes what lies there, as it always did.
- A chat of an older version whose start was lost and then cleared by a stop for the owner is asked for evidence its form has no field for. After a few refusals another agent repairs the task. The other way round a new coder could get by without evidence.
- What the owner lets a run go on without is one yes to all faults of the machine at that stop. A tool that breaks down only in the checks after a commit hook is excused with them; a check that falls silent is not.
- An ordinary word that is used as a password is not hidden, because no program can tell it from a sentence.
