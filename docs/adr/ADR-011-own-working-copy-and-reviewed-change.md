# ADR-011: Own Working Copy per Run, One Change File for Reviewers & Real Agent Limits

- **Status:** Accepted (implemented in `v1.10.0`)
- **Date:** 2026-12-22
- **Supersedes:** the provisioning part of [ADR-002](ADR-002-managed-worktrees-and-git-delivery.md) (BB-managed worktrees).
- **Empirical Evidence & Sources:**
  - Audit of 21 real runs, 1411 minutes: every code run worked in the owner's folder although `managed-worktree` was the default. BB refuses its `git-worktree` provider when the project folder is not itself the repository, and the driver silently continued in the shared folder.
  - 36 of 87 reviews ran without the list of changed files: required text shared one length limit with background text and was cut.
  - 28 of 87 reviews ran shell commands although their role policy forbade it: the policy was written in code but never sent to BB.
  - 819 code-map calls by reviewers, 697 of them plain file reads. The maps show the registered main checkout, which is the wrong code once a run has its own copy.
  - `fix-pr10-merge-tree-20261222`: tests hung on the machine; four fixers spent 22 of 32 minutes on a fault no code could repair.
  - The first task of a first wave ran alone as a "pilot" in 16 of 18 replayed plans, about 10% of the run time.
  - Live probes on 2026-12-22 (Claude Sonnet 5.6, GPT-6.3 Astra): see "Agent limits".
  - Independent review of the first implementation (four lenses, each finding rechecked by a model of another family): 35 findings, 31 confirmed and 4 overstated. Most were ways to lose an owner's file, publish a commit nobody checked, or stop a run that could go on. Sections 1, 3, 4 and 5 hold the resulting rules.
  - Closing review of those fixes (three lenses, rechecked the same way): 29 findings, 25 confirmed and 4 overstated. The confirmed ones that an ordinary project can meet were a commit hook that formats files, commits made after the checks, and a merge done in the owner's folder. What was left alone is listed under "Known limits".
  - Talks: Sonar (`c3Zw3I_aowU`), Factory (`PEkRWqhBbl4`), DeepMind (`GURwzKssTnk`); Nick's orchestrator (reviewer only after green checks).

## Context

A reviewer can only judge what it sees, and a delivery can only be trusted when it ships what was judged. Three links were weak: the folder was shared with the owner and other runs, the change was described instead of shown, and limits for agents existed only as text in the prompt.

## Decision

### 1. A run works in its own copy, or it does not start

1. `environmentId` names the starting point, not the place of work. The enrolled host creates a git worktree under `~/.graph-orchestrator/worktrees/` with its own branch; BB connects it through the `project-checkout` provider, which never deletes the folder.
2. When the copy cannot be created or connected after one repeat, `handoff_start` answers with a reason code and stores nothing. There is no fallback into the shared folder.
3. Uncommitted files of the source folder are the caller's decision: the start is refused with the file list until `uncommittedChanges` is `include` (snapshot commit on the run's branch) or `leave`. Files that hold secrets, files over 50 MB and nested repositories are never snapshotted; they are reported as left out.
4. `node_modules` and ignored `.env` files are copied, because checks need them, but only where the starting point ignores them too, and never when git in the copy would show one of the packages as new. Links to the project's own folders are turned to the copy; a package linked from outside the repository stays linked. Rule files above the repository are named in the prompt, because agents no longer find them by walking up.
5. A run works in the source folder only for a stated reason: it changes no code, isolation is switched off, the folder is no git repository, or it has no commits.
6. A run that started from a feature branch delivers into that branch, by fast-forward only and without overwriting files git ignores. If that is impossible it keeps its own branch and says so. Only the run's own commit is pushed, even when the owner has added commits since. `merge-to-main-and-push` does not apply to such a run: the branch may hold unfinished work, and the base branch must not get it this way.
7. The run delivers only on the branch it made, standing at the commit the checks saw. Commits made later, on another branch or on none, were never checked: they stay on this machine on a branch the delivery names, `<run branch>-unchecked-<sha>` where they had none.
8. A merge into the base branch is built in git's storage (`git merge-tree`, git 2.38 or newer), not in anybody's folder. The folder that has the base branch open only moves forward to it. When the owner's edits or ignored files are in the way, the work stays on its branch, is pushed there, and the delivery says why. Only the merge itself is sent, also when the owner has added commits since.
9. The copy is removed after its work was delivered, and never while it holds uncommitted work. A commit that no branch holds gets one first. `cleanup-worktrees` does the same for finished runs. A fault during this cleanup is a note, not a failed delivery.

### 2. Reviewers get the change, not a description of it

1. Stage-0 writes everything the run changed since its start into `.graph-orchestrator/change-<round>.patch` inside the copy: committed, uncommitted and new files. Generated, binary and very large files are listed without their lines.
2. Goal, task, change and blockers are required text; background text shares what is left and says when it was shortened. Only when a text would be too long for BB is the list of file names, and then the goal, shortened too, with a note. The judge's evidence and the items of a closing round are always whole.

### 3. What is delivered is what was checked

The change file records the git tree it was made from. After the last reviewer of a stage, and again right before delivery, the host puts the copy back to that tree when it differs. What was taken out is kept beside the copy in `<copy>.leftovers/`, as files and as a patch, outlives it, and is named in a notice. Nothing is put back while a reviewer works, or when an agent was allowed to edit after the last checks. If this fails, delivery is repeated once and then waits for the owner: no change to the code repairs a folder.

Delivery then commits exactly that tree, not whatever lies in the folder. The commit is remembered in a ref of the copy, so a second attempt after a failed push sends it instead of making another one. The project's own commit hooks may change files; since v1.20.0 the checks then run again on the commit before anything is sent ([ADR-028](ADR-028-a-result-is-proven-in-the-form.md)). With automatic commits off the work waits uncommitted and nothing counts as delivered.

While a run waits for its owner, edits in its copy are the owner's. `advance` is refused with their names (`unchecked_edits`); `continue` has them checked. The same holds when the owner wants to go on without checks the machine cannot run.

The title, body and comment of a pull request do not pass the scan of commits, so secrets are taken out of them before they are shortened.

### 4. Agent limits are applied by BB

| Access | Stages | BB plugins | MCP servers | Tools on Claude Code |
|---|---|---|---|---|
| `review` | spec, code and security critic, merge judge | none | none | `Read`, `Grep`, `Glob` |
| `change` | workers, fixers, recovery architect | `bb-guide`, `env-catalog`, `git` | all but `gitnexus`, `repowise` | usual |
| `explore` | research, architect, plan critic, visual critic, content | `bb-guide`, `env-catalog`, `git` | usual | usual |

1. No agent of a run gets the tools of the orchestrator itself, so a stage agent cannot start or steer runs.
2. `review` applies only when the change file exists; without it a reviewer needs git to see the change.
3. Only Claude Code accepts a prepared agent without a shell. Codex reads files through its shell, so section 3 covers it.
4. When BB refuses a start with limits, one limit is given up at a time: first the prepared agent, then the policy. The recorded `policyEnforcement` shows the result. A bare HTTP 500 counts as a refusal only for providers BB cannot limit; for the others it is a fault, and the stored start is repeated with all limits. When BB picks the provider itself, the same limits are asked for once more before one is given up.
5. Every stage is also told in its own text what its role allows. BB drops the instructions of a plugin whose tools are withheld, and not every provider can withhold tools.

Live probe of the exact payloads: the Claude reviewer had `Glob`, `Grep`, `Read` and one BB tool, and could neither run a command nor write a file. The Codex reviewer had no MCP servers of BB and no plugin tools, but could still write. It also keeps the computer-use tool Codex brings itself: in the first live run a reviewer that was told not to use a shell read files through TextEdit. Since `v1.10.1` every read-only stage may read with plain commands, and no stage may operate desktop apps. The coder had no code maps and no orchestrator tools.

Seeded review with the real prompt (one small change with four hidden defects, Opus 5.5, two runs each): reviewers with the new limits found 4 of 4 twice, in about 27 seconds; so did reviewers with the old rights, which had no file search tool.

### 5. A fault of the machine is not a defect of the code

1. A check that runs into its short limit gets a second attempt with a long one (180 to 300 seconds). If it still does not finish, or cannot start, it is repeated on a throwaway copy of the starting code:

   | On the changed code | On the starting code | Result |
   |---|---|---|
   | does not finish | finishes | the change is to blame, a fixer starts |
   | timed out | timed out | too slow to say anything: the run goes on, the judge is told the check gave no answer |
   | cannot start | cannot start in the same way | the machine lacks something: the run stops |
   | does not finish | fails in another way | nothing is proven: one repeat, then a fixer |

2. Every blocker is judged on its own, so a fault of the machine never hides a defect beside it, and a failing test whose name mentions a full disk is still a failing test. Only when nothing else is left does the run stop with `infrastructure_offline` and the named need. `continue` repeats the checks; `advance` goes on without them and tells the reviewers which ones the owner let pass.
3. When git cannot collect the change, for example because of an empty repository inside the copy, that is a blocker for a fixer. Only a machine that does not answer is waited for.
4. A run that may skip its reviewers after a clean record gets them when a check gave no answer.
5. A reachable but failing machine is asked again at once and then ever more rarely, at most every 15 minutes.

### 6. Fewer idle minutes

1. Tasks of one wave start together. Only declared dependencies and overlapping `ownsPaths` hold a task back; patterns such as `src/core/**` count as `src/core`. A pilot is opt-in.
2. A coder checks its own files; the whole suite runs once, in Stage-0.
3. The strong fixer comes after the first failed repair (`coderFixAttempts` and `fixerEscalationAttempts` default to 1).

## Known limits

- A version that is only staged in the run's copy, while the file on disk is the checked one, is not noticed. It survives as an unreferenced git object until git cleans up.
- The secret scan of the first snapshot reads files, not what a project's own git filter makes of them. Every push is scanned commit by commit.
- A package linked from outside the repository is the original: an agent that writes through that link changes it.
- Copies that BB itself managed for runs before `v1.10.0` are no longer removed automatically.

## Consequences

- Runs no longer see, change or commit the owner's open work, and two runs in one repository do not see each other.
- Starting a run costs one worktree and a copy of its dependencies.
- Lessons are not written into the source folder during such runs; they stay in the database.
- Runs stored before `v1.10.0` have no own copy and no change file. They finish in the source folder under the old rules, and nothing is ever put back there.
- Not measured yet: the effect on the length of real runs.

## Corrected in v1.20.0

Reviewers no longer read in the run's own copy but in a folder beside it, see [ADR-022](ADR-022-independence-is-held-by-the-program.md). A delivery in the owner's folder merges like one from a copy: git builds the merge in its storage and the folder only moves forward.
