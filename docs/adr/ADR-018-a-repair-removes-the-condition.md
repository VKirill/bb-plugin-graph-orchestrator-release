# ADR-018: A Repair Removes the Condition That Failed

- **Date:** 2026-12-22
- **Release:** v1.16.0

## Status

Accepted

## Context

In run `notes-roadmap-english-20261222` the coders were done in 2.9 minutes, the run took 16.9. Card K2 came back in every round with a new way to lose text that people had written in a roadmap: an empty source, then a reworded link. Each repair refined the check that decides whether the page may be rewritten. The stuck cards of two earlier runs had the same pattern: a program that recognises free text, and one more spelling in every round.

Over all runs with later review rounds, 131 of 149 findings of those rounds stood in a file that an earlier round had named already. A fixer saw only the findings of the last round, so it could not know that it met the same cause again.

## Decision

- **A repair gets the findings that earlier repairs of the run closed,** at most ten, without those that are open, accepted by the owner, noted as rare or part of a task that left the run.
- **Only a review closes a finding.** Closed is what a later review by everyone who had named it does not name again. After a repair that broke off or failed its checks nobody has looked, so its findings are given as not confirmed. Otherwise the one repair that could settle them would read that they are done.
- **When one has the same cause, the fixer does not refine the condition.** It says in the words of the task what must never happen to the user, and makes that hold without the program having to recognise the input.

### What the trial showed

Fixers of the same model (`gpt-6.3-astra`, high) got the state in which K2 had left the run. A check they did not see edits the page in ten ways, repeats the setup with four kinds of source and counts how often the text of a person is lost.

| Instruction | Lost, of 40 |
|---|---|
| Before | 24, 24, 15 |
| "Name the common cause, so that every case follows from it" | 15, 15, 15 |
| The one we ship | 0, 0, 0 |

With the first two every fixer still tried to recognise the link better. With the third all of them wrote "a page that exists is not replaced".

### Rejected

- **Only asking for the common cause.** See the table: the fixer takes the check that failed for the cause.

## Known limits

- One card, three fixers for each wording. Whether runs get shorter is measured on the next live runs.
- The first repair of a run gets no such rule, because nothing was closed before it.
