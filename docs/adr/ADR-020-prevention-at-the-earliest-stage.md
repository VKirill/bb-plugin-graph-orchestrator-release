# ADR-020: A Mistake Is Prevented at the Earliest Stage, and What Happens After Delivery Counts

- **Date:** 2026-12-23
- **Release:** v1.17.0

## Status

Accepted. Replaces the post-delivery hook of [ADR-007](ADR-007-friction-log-and-post-delivery-verification.md) and point 8 of [ADR-009](ADR-009-night-reviewer-lessons.md), and completes the reverts of [ADR-005](ADR-005-autonomy-envelope-and-finding-ledger.md).

## Context

The owner set a rule for every agent (Shift Left): do not stop at the repair, move its prevention to an earlier stage. First make the mistake impossible by architecture, data structures and types; then catch it by tests, static checks and validation up front; only then write it into `AGENTS.md` or a skill.

The orchestrator did the opposite. A lesson was put together from the first finding and the summary of the repair, and went straight into `RULES.md`. One of them ended in the middle of a word and was given to every agent. Nothing recorded a revert, and nobody looked whether a delivered change had reached the people it was for.

## Decision

- **The rule stands once, sentence by sentence,** as `SHIFT_LEFT_RULE`. The architect, the fixer, the recovery architect and the night reviewer get it unshortened.
- **A repair has to say how its type of mistake is prevented:** `structure`, `check` or `rule`, and for a later stage why no earlier one works. Without it the form is not taken. The lesson of the repair is this field.
- **The program writes no rules.** A night lesson names the earliest stage too. Structure and checks are offered as a ready request in a new chat, a rule only after a second run made the mistake. The owner sends it or does not. When the mistake comes back, it is offered again.
- **Git says which work was undone.** When a run starts, commits of the last 90 days that say `This reverts commit X` are followed to the trailer of the run behind X. A revert that was taken back does not count, a run counts once, and only in its own project: a copy of a project has the same history.
- **Trust can be earned again.** One revert, or one failed run of medium risk, used to block it for ever. Now each asks for three more clean runs in a row, for at most three of them.
- **A card may say how to see its result live:** a sentence for the owner and, for a public page, its address and a text it shows only after the change. The program looks for an hour. It does not look where that proves nothing: the work is not on the base branch, or it could not read before the delivery that the text was missing, for example because the site was out of order. Only what a reader sees counts; a page nobody can open, or one that has the text only in its data, is no verdict. The run counts for trust when the look is over, not at delivery. Since v1.20.0 merged work whose page nobody could judge counts neither for trust nor against it; a pull request, which nobody can see live yet, counts by its checks alone.
- **A run that was undone or never showed up live is read again at night.**

### Rejected

- **A repair after delivery,** as the earlier unconnected hook planned it. The run's own copy is gone by then, and a missing rollout is mostly not a fault of the code.
- **Writing an agreed rule into the project directly.** It would be an uncommitted change in the folder of the owner, in the way of the next run.
- **Finding reverts by comparing texts of commits.** The trailer is exact.

## Known limits

- A revert is found when the next run of the project starts, not at once, and only when its commit keeps the sentence git writes.
- A squashed pull request keeps the trailer only if its message does.
- A revert that was counted stays counted when it is taken back later. Three more clean runs make up for it.
