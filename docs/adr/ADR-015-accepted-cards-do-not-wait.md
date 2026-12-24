# ADR-015: Accepted Cards Do Not Wait for a Stuck One

> [!NOTE]
> **Superseded in part by [ADR-037](ADR-037-deep-overhaul-model-inversion-and-lean-loop.md).** No new run sets a card aside. A card with findings after its repairs stops the run for the owner, and the accepted cards wait with it. What follows describes runs of earlier versions; naming the card of a finding is still used.

- **Date:** 2026-12-22
- **Release:** v1.14.0
- **Builds on:** [ADR-011](ADR-011-own-working-copy-and-reviewed-change.md), [ADR-012](ADR-012-task-cards-and-route-by-files.md), [ADR-013](ADR-013-stage-results-as-a-form.md)

## Status

Accepted

## Context

A run delivers all its cards together, so one card with open findings held the others.

| Run | Cards | Accepted early | Waited for | Ended |
|---|---|---|---|---|
| `three-small-text-defects-20261222` | 3 | K2 after 5.7 min, K1 after 11.2 min | K3, 14 more minutes and 4 repair agents | stopped by hand at minute 25 |
| `project-context-basics-20261222` | 3 | K2 after 3.9 min, K3 after 18.0 min | K1 | stopped by hand at minute 20 |
| `decision-folder-and-run-times-20261222` | 2 | K2 after 4.0 min | K1, two repairs | completed by itself after 13.6 min |

In all three the coders were done within two minutes. The third run shows that two repairs are often enough; the first two show what the third and fourth repair cost.

## Decision

**A card that still has findings after two repairs leaves the run, and the rest is finished without it.**

- **The reviewer says to which card a finding belongs,** in the field `openTasks` of its form, or `whole_change`. A card it does not name counts as accepted. File names in a finding are not searched for this.
- **Along with a stuck card go the cards that need it or share a file with it.** When nothing would stay, or a card does not say which files are its own, the run goes on whole.
- **A coder's card that nobody can finish leaves in the same way,** after two repairs of its own. One attempt by the recovery architect comes first when the same problem repeats, because later cards may need the result. After a coder's chat broke off, both repairs are made by the strong fixer and no architect follows.
- **Its files go back to the start of the run.** Before that the whole state of the copy is kept in a commit on a local branch, `<branch of the run>-open-<card>`. Nothing is checked, written or delivered until the machine confirmed it. What git does not keep, such as a repository inside the folder or files that only the card's `.gitignore` had hidden, is moved next to the copy.
- **The rest is checked and reviewed once more.** The reviewers see one item: does it work without the card, and does nothing refer to it. This also holds for small runs that otherwise need no reviewer. Repairs are counted anew from here, so a second card can leave later.
- **The chat that started the run is told at once.** The findings and the branch are in `setAside` of the run's status, in the passport under "Not delivered" and in the pull request.
- **No new run starts by itself.** Two repairs did not help, so the card has to be corrected first.

### Rejected

- **Finding the card by the paths in a finding.** That is a search in free text again, see ADR-013.
- **A stage, a copy and a branch per card.** In these three runs it would have saved little: the coders end within seconds of each other, the checks take 50 seconds, and the reviewers read all cards at once. It stays open for plans with many cards.
- **Leaving after the first repair.** The third run needed the second one.
- **Resetting the files without a branch.** The work of the coder would be lost.

## Known limits

- Only runs in a copy of their own can let a card go.
- Failed checks do not name a card. When the checks fail because of one card, the run is still repaired as a whole.
- How much time this saves is not measured yet: no live run has let a card go so far.
