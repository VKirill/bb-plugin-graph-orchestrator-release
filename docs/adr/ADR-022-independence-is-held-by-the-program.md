# ADR-022: Independence, Accepted Findings and the Reviewers' Folder Are Held by the Program

> [!NOTE]
> **Superseded in part by [ADR-037](ADR-037-deep-overhaul-model-inversion-and-lean-loop.md).** Code is still read by another company than its last writer, by one reviewer. The author now repairs in its chat also when several cards or the whole change are concerned. The other reader is taken from the models for judging and then from those for writing. New runs have no visual reviewer that starts the product.

- **Date:** 2026-12-23
- **Release:** v1.20.0
- **Builds on:** [ADR-001](ADR-001-server-driven-handoff-and-model-inversion.md), [ADR-005](ADR-005-autonomy-envelope-and-finding-ledger.md), [ADR-011](ADR-011-own-working-copy-and-reviewed-change.md), [ADR-019](ADR-019-each-card-has-its-own-repairs.md)

## Status

Accepted

## Context

A comparison with other conveyors left four gaps. Each was a rule nobody enforced or data nobody wrote.

- **The author and the reviewer came from two companies only because the settings said so.** After a strong repair the reviewer was the same model as the fixer.
- **What the owner took was forgotten.** The plugin could read accepted findings, but nothing ever wrote one, so the next review raised them again.
- **A repair started with an agent that had never seen why the code is as it is.**
- **Only Claude Code can start without a shell.** A Codex reviewer could write into the run's copy, and the copy was put back afterwards.

## Decision

- **Code is read by a model of another company than the one that wrote it last.** When the reader of the settings has the same maker as the authors since the last review, another judge from the owner's own settings reads instead. The program never picks a model the owner did not choose. The settings warn when there is none, and the record of the run names a round only its own maker has read. One independent reader per round is enough.
- **What the owner takes with open findings is remembered under a number,** `A17`. A reviewer that meets it again names the number, so nothing depends on the same words. Every stop at such a result lists what is open, because the yes covers only what stood in front of the owner. `bb graph-orchestrator accepted --forget A17` takes it back.
- **The author repairs first, in the chat in which the card was written.** Somebody else repairs when several cards are concerned, the first repair did not help, the owner chose another model since, or the chat does not take the task.
- **Reviewers read in a folder of their own** that holds exactly the checked files and is laid out anew for every round. Whatever a reviewer writes there reaches nothing. The visual reviewer is the exception: it starts the product, so it needs the run's copy with its dependencies, and that copy is put back to the checked files afterwards.
- **Trust counts what others found.** A run that the owner took although somebody had not passed it, or although a check could not run, keeps the streak and does not extend it. A repair is a lesson only after a later look, and only for what that look does not name again.

### Rejected

- **Recognising an accepted finding by its words.** Reviewers describe the same thing differently every time.
- **Forbidding Codex to write.** It reads through its shell. The folder solves it for every provider.
- **A second reviewer for every round.** The first one only has to be independent.

## Known limits

- When every judge in the settings has the maker of the coder, the round is read by it all the same, and the record says so.
- A coder that began under v1.17.0 may hold a form without the field for the prevention. Its repair then ends in words, or a new agent takes it.
- The chat of an author that BB no longer opens is replaced by a new agent, which knows only the findings.
- Stock BB calls agents, the app and the command line alike `client`. The decisions of the owner are kept from agents only where the VK build names the caller.
