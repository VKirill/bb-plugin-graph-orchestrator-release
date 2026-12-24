# ADR-019: Each Card Has Its Own Repairs and Its Own Commit

> [!NOTE]
> **Superseded in part by [ADR-037](ADR-037-deep-overhaul-model-inversion-and-lean-loop.md).** Repairs and commits per card stay. A repair of several cards now goes to the warm chat of one of their authors, not to a new agent, and there is no judge. A card that has no repair left stops the run.

- **Date:** 2026-12-23
- **Release:** v1.17.0

## Status

Accepted

## Context

Coders worked card by card, everything after them was one queue. After a review one fixer got the findings of all cards, so one hard card held the repair of the easy ones, and all of them shared one number of repairs. The delivery was one commit, so a line led to the run and not to its card.

Reviewers waited for the checks in every round. In 25 rounds with checks since 2026-12-22 the checks passed every time; in the last run on v1.15 that wait was 3.3 of 16.9 minutes.

## Decision

- **Reviewers start together with the checks.** The change file is written first. The answers of the round count only when the checks pass and leave the files as they were. Otherwise the reviewers are stopped and their answers dropped; when files changed, the reviewed state is put back and the checks run again alone. Only runs with their own copy do this.
- **The answers of dropped reviewers cannot come back.** The key of a reviewer chat holds the state of the files it reads, and the run remembers which chat it dropped for which stage. So the next reviewer gets a new one, and a start that a restart interrupted finds its own again.
- **Going on is decided by what was looked at, not by the name of the stage.** The owner may accept a result only when nobody wrote after the last checks and reviews and nobody is still reading. The word of the judge is not enough where a route has checks. Everywhere else "go on" means: go on with the work. A stage whose work the next one needs is repeated, never skipped, also when its automatic attempts are used up. An answer covers the questions the owner was shown, so a question that comes later is sent at once, and other findings are repaired.
- **Findings are repaired card by card.** Cards that share a file or a finding go to one agent, all others side by side. Every card has its own number of repairs, and the limit of agents grows with the number of cards. A finding about the whole change, or one nobody can assign, still gets one fixer for everything. A question to the owner waits until every repair of the round has ended, and holds the questions of all of them.
- **Every card has its own commit** with the trailer `Graph-Orchestrator-Card`. The last commit holds exactly the checked files; the states between them were not checked one by one. A signed commit, a commit whose message a hook changed, messages the project's own hook would not take and cards that share a file stay together.

### Left out on purpose

- **A second copy of the project for the checks.** Its reason was that checks and reviewers could disturb each other. Comparing the files after the checks finds that, and a second copy would need its own installed packages in every round, which takes longer than the wait it saves.
- **Reviewers of their own for every card.** A round lasts as long as its slowest reviewer, so more reviewers do not shorten it. They would cost one reader more per card and nobody would see how the cards work together. A finding names its card already, and that is enough to accept the others.

## Known limits

- When the machine is lost right while the files are put back, the changed files are checked and reviewed as they are instead of being put back later.
- Whether runs get shorter is measured on the first live run of this release.
