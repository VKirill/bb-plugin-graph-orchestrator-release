# ADR-023: What Belongs Together Has One Source

- **Date:** 2026-12-23
- **Release:** v1.20.0
- **Builds on:** [ADR-020](ADR-020-prevention-at-the-earliest-stage.md)

## Status

Accepted

## Context

Eight reviewers read the whole plugin, part by part. They reported about 150 findings, and most of them had one of a few causes: things that belong together were stored, guessed or checked one by one.

- A folder came from the caller and the machine from the chat, and the same path held something else there.
- The id of a card and the number of an attempt shared one grammar. A card called `retry1` was repaired without end.
- Who may write followed the name of the stage, so whoever repaired a research answer could write in the owner's folder.
- A page that was closed or cut off, a reviewer that broke off and a list read to its limit all counted as an answer.
- Six modules had patterns for passwords, and none knew one in JSON.
- A screen showed one variant and sent another, and three screens had their own words for the same button.

## Decision

One place answers each question. The code asks it; it does not put the answer together again.

| Question | Answered by |
|---|---|
| Where does a run work? | `placeOfRun`, `project-place.ts`: folder and machine from one source, or a reason why there is none |
| Which work and which attempt is this? | `src/contracts/stage-keys.ts` |
| Who may write? | `stageAgentAccess`, by the kind of the run |
| How does a stopped wave go on? | `goOnWithWave`: nothing starts on top of unfinished work |
| What did an agent answer? | `outcomeOfAnswer`: no answer is asked for again, a contradiction counts as its stricter half |
| May a branch move? | `moveBranch`: only from where it was seen |
| Is a chat for this work running? | `spawnKeyedThread`: one start per key, never for other work |
| Which work has a chat ended? | The one it did when somebody looked at it: whoever looks names the stage |
| Which state does a button answer? | The one it was shown for: every press sends `updatedAt` of the run it saw |
| Where does an approved proposal run? | The place stored with the approval, for every screen and every new attempt |
| Which settings change? | `settings-changes.ts`: only what was changed is sent, and the hub puts it on top |
| What may be stored, logged, published or asked? | `src/shared/redaction.ts`, from mild to strict |
| How is a file replaced? | `src/shared/replace-file.ts`: the old one stays until the new one is there |
| What do two contracts limit? | `src/contracts/limits.ts` |
| What does a screen show, and what do its buttons do? | One `ScreenTarget`, `useTargetData`, `useAction` and `run-controls.ts` |

- **"Nobody knows" is an answer of its own.** It is neither a pass nor a defect. Lists that decide something are asked from the database as such, never looked for among the newest rows.
- **An approval is one version of everything the owner saw.** The decision and the completion of its files are two facts, and an unfinished approval stays with the owner.
- **The program adds to pages of people and creates missing files.** It never writes such a page anew from what its parser understands.
- **Text that will be carried out as instructions is refused, not repaired,** when it holds a password. The process of the night model gets only the environment variables on a list.
- **Checks keep it that way.** The linter refuses git commands that throw work away. Tests fail when another file brings patterns for passwords or its own way to replace a file, when a refusal has no Russian words, and when a button does something else than the planner.

### Rejected

- **Repairing each finding where it was found.** The next one of its kind would come in another module.
- **A new status for unfinished approvals.** The decision of the owner is final already.
- **Comparing the content of a sketch before an approval.** It would block sketches edited by hand.

## Known limits

- The earlier manual pipeline was read too. Its findings were not repaired: it was removed in v1.20.0 ([ADR-024](ADR-024-the-manual-pipeline-is-removed.md)).
- Approvals that failed before this release are not recognised, and a project whose folder moved stays unread until its new place is named.
