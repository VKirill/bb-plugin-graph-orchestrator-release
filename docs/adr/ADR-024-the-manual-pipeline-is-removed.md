# ADR-024: The Manual Pipeline Is Removed

- **Date:** 2026-12-23
- **Release:** v1.20.0
- **Replaces in part:** the planning documents of the first modules (M1, M4, M5, M6, M8, M9)

## Status

Accepted. The owner decided it on 2026-12-23.

## Context

The first releases, from 17 to 20 December, built a pipeline that is driven by hand: an agent compiles a graph of tasks, leases a node, hands in receipts and asks for a verdict, one call after another. On 20 December the automatic runs took its place. The hub shows how it was used since:

| | Manual pipeline | Automatic runs |
|---|---|---|
| Runs | 8, all trials of 19 and 20 December | 49 |
| Review verdicts, specifications, forks | 1, 3, 3 | — |
| Creative variants, growth evaluations | 3, 2, all trials | — |

It still cost something every day:

- **Agents** were offered 13 of its tools in every chat, half of all, and the instructions told them to use five of these.
- **The owner** opened a main page with seven English tabs, of which four belonged to it. The first one listed the eight trials; the automatic runs were not on the page at all.
- **The code** was 23,000 lines, a fifth of the tests and a third of the styles. A review of the whole plugin found 21 serious defects in it that nobody would ever have met.
- **An approval** created a run of the old pipeline that never ended, and warnings about collisions had to be taught to ignore it.

## Decision

- **Removed:** the modules `dag-engine`, `spec-planner`, `review-gate`, `creative-portfolio` and `growth-packs`, and the leases, watchdog, containment and changes of a plan in `execution-pool`, with their calls, tools, commands, tabs, styles, tests and planning documents.
- **Kept, in one place each:** the number of a content, the collision of paths, the paths of a project on its machine (`src/shared/`), and the environment of a command (`models/worker-env.ts`).
- **The tables stay with what they hold.** BB counts and checks every statement a plugin ever ran, so they stand word for word in `src/shared/earlier-tables.ts`. A test holds number, order and wording.
- **An approval names its run itself.** The number is made with the approval and stands in the proposal. The column that points to the old table stays empty.
- **A collision is a run at work, or an approved proposal whose run is wanted and not there yet.**
- **The main page shows the automatic runs** of all projects, the project with its proposals, the memory and the night review, in Russian.

### Rejected

- **Repairing it.** Nobody uses it, and the automatic runs have everything it was built for: a plan and its critic, checks by program, independent readers, a judge, several coders at once.
- **Hiding it.** Agents and reviewers would go on reading, compiling and testing it.
- **Dropping its tables.** Earlier statements must not change, and deleting data of the owner needs a reason of its own.

## Known limits

- A chat of 19 or 20 December shows for its old run only that it no longer exists.
- Creative variants with delayed numbers and checks of sites and ads exist no longer, not even as drafts. When they are wanted, they start from the automatic runs, not from the old code.
