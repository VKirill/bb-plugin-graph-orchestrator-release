# ADR-029: A Run Nobody Needs Is Closed

- **Date:** 2026-12-23
- **Release:** v1.21.1
- **Extends:** [ADR-010](ADR-010-autonomous-closing-rounds.md) (what a stopped run offers)

## Status

Accepted. The owner asked for it on 2026-12-23.

## Context

The owner sent three screenshots of the side panel and asked what this was and why it wanted something from him. They showed runs of the day before whose work had been finished in another way and released since. Each offered two buttons: accept the result, which would have delivered old work, or repair it, which would have paid for repairs of what was repaired already. There was no third way.

On the live hub 22 runs were open like this, 14 waiting and 8 paused, none touched for a day or longer. The remarks beside the buttons were eight sentences in English about files and lines, and the first button was the one that leaves them as they are.

## Decision

- **A run can be closed.** `closed` is a state of its own beside `completed` and `failed`: nobody needs the run, so it says nothing about the quality of agents. It earns and costs no trust and is not read by the night review.
- **Closing delivers nothing and deletes nothing.** Agents at work are stopped, files stay where they are. A copy of its own goes with the next cleanup only when every change in it has a commit.
- **Closed is final.** The database refuses every later change of state, so an answer or a step that was under way cannot bring the run back. The screens ask once more before they send it.
- **Old runs step back.** One that waits or is paused and did not change for three days is folded away on every list. A run at work never is.
- **The buttons advise.** While remarks are left and repairing still helps, repairing comes first and says so. The remarks stay folded, with a sentence that the owner need not read them.
- **Sorting out old runs is the work of the agent,** through `bb graph-orchestrator close <run> …`. Its instructions say so.

### Rejected

- **Closing old runs by themselves.** A run may wait for an answer the owner gives next week.
- **Ending them as failed.** That would lower the trust in agents that did nothing wrong, and offer a retry.
