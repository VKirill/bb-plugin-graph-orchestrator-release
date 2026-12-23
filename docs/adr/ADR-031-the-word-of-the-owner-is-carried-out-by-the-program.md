# ADR-031: The Word of the Owner Is Carried Out by the Program

- **Date:** 2026-12-23
- **Release:** v1.22.0
- **Extends:** [ADR-002](ADR-002-managed-worktrees-and-git-delivery.md) (delivery), [ADR-026](ADR-026-settings-of-one-project.md) (settings of one project)

## Status

Accepted.

## Context

The owner does not program. With the usual setting a finished run opens a pull request and waits. The address stood in one message of the chat and was kept nowhere, so the owner had to find it on GitHub, or ask an agent, whose work is not the owner's decision.

The setup of a project asks where a mistake would cost most. The answer became a sentence in the notes. Agents may read such a sentence; no check became stricter because of it, although the program has a list of places that raise the risk of a run and bring the security reviewer.

## Decision: finished work is released with one button

- **The run keeps its pull request:** the address, the commit that was checked and sent, the main branch it goes to, and whether the project puts itself online from there. "Выложить" stands on the card in the chat, on the page of the run and in the side panel, asks once more and says what follows. It is the same for the last run of a big plan, whose pull request holds the whole plan.
- **A delivery is written down before the folder of the run is taken away,** and the question of the owner ends with the same write. Taking a large folder away needs its time. When the hub stopped then, the work was out, but nobody knew: a run the owner had said yes to wanted a second yes that could no longer be given, and one that asks nobody sent for a repair in a folder that was gone. A run with that mark can only end, and the next look at the runs ends it. Writing down only that the folder is gone would leave the time in which it goes. What only the receipt of the delivery knew stays lost: after a merge that was cut off there, the merged branch stays, and the look at the running product is left to a person, because how the page was before nobody knows any more.
- **What comes after the end of a run is told in the chat of its plan** when it has none of its own, as the last run of a big plan: that the folder could not follow, or that the work does not show up on the running product.
- **Released is what was checked.** GitHub gets the commit along and refuses when the branch holds anything else. The program refuses before that, each time with its reason in Russian: something was added, the work was closed or turned towards another branch, it conflicts, checks on GitHub failed or still run, a rule of the repository forbids it.
- **A failed check on GitHub holds it even where the repository does not require that check.** The owner cannot weigh it, and an agent can.
- **Only the pull request says whether it is merged.** A call that was cut off may have gone through, and a queue merges later, so it is read again after every merge. Merged into another branch than the main one is no release: the owner hears so, and the button goes, because it can never release that work.
- **The main branch is settled before anything is merged.** Where nobody could name it at the delivery, the pull request was opened without a target, so GitHub is asked for its default branch when the owner presses. Whatever somebody has turned elsewhere since is refused.
- **The folder of the project follows,** by a fast-forward that writes nothing over. The next run starts there and would not have the released work otherwise. When it cannot follow, the agent of the chat hears of it, not the owner.
- **Nothing here is changed or deleted before the server is seen to hold the merge.** "origin" may name another server by now, for example a fork. A branch is deleted only at the commit that was looked at, by git in one step, so work somebody has just added keeps its branch. Whatever is pushed leaves tags out.
- **A limit that stays:** the folder that has the main branch open is found by one command and moved forward by the next. When another branch is opened there between the two, that branch moves forward, main does not, and the agent of the chat hears of it. Git cannot move a named branch together with its open folder. Asking once more right before would only make the gap smaller, and nothing is lost by a fast-forward.
- **Only the screen of the owner has the call.** It is an endpoint of its own, not an action beside "continue" and "close", which tools and commands use. No tool, command or part of a big plan can name it. Stock BB calls every client by the same name, so there only the missing tool keeps agents out; the VK build also refuses them.
- **"Goes online by itself" is said only when a workflow file says it:** it runs on a push to that branch, and its file, its name, a job or a step is called a deployment. The files are read in the copy of the run, which may have brought them. A project connected to a hosting service in another way gets no such sentence.
- **After the release the program looks at the running product** the way it does after a merge delivery. The run was counted for trust when it finished; afterwards only a result that does not show up counts.

## Decision: where a mistake costs most, the program checks harder

- **The setup hands over words and paths together** (`carefulPlaces`). The section keeps the paths (`carefulPaths`), so a change of a file of the program or a page there counts as risky and gets the security reviewer, also when it was asked for as a text. The same function that a run goes by says which files a path covers. Marked at the top of a repository, they count in the folders inside it as well ([ADR-030](ADR-030-a-section-stands-on-its-own.md)).
- **Pure texts are excepted.** A run that writes only documents is read by those who compare it with the request and the facts. The security reviewer looks for ways around a check or into the data and would have nothing to do in the terms for refunds. A marketing text may go into a page of the site, though, and its goal may name a marked page as the place to write or as the tone to meet. Treating every mention as a change would send a coder to a page that was only read, so such a start is refused with the question; a card or another kind of work answers it. In a description of code a file named in the goal counts as read. One case stays open: a plan for a text that takes in a marked page only later, by its architect, gets the code reviewer and not this one. The zones would have to be kept with every run for it.
- **A path that covers nothing is refused,** in the preview and in the writing: it is a slip that nobody would ever notice. An empty folder names none.
- **A marked place is a fact about the project and no preference.** It is kept beside the own settings and holds whether they are switched on or not. A setup therefore never touches that switch. The first version put the paths into the own list `slopFreeZones` and switched the own settings on for it: an owner who switched them off while the files were written got them back, delivery without a question included. The list was also a copy, so later changes of the common one no longer arrived, and a place every project has could not be told from it. New paths come behind the marked ones; "Вернуть общие" forgets them with everything else the project has of its own, and says so.

## Decision: the steps of a setup are what the program sees

- **Eight steps in three degrees,** decided by one function over the passport. Enough to start: it is known what the program is, the code is in git with a commit, its layout is described. Reliable: checks run by themselves, the program holds the layout, the careful places are named. Complete: agents have their map, the main branch is on a server.
- **Nobody ticks a step.** What the program cannot see is no step, and what could not be looked at is left out instead of being called missing.
- **A step a project does without is put aside by the owner** and can be taken back. The hub keeps that by machine and folder, because one project of BB may hold several with a setup of their own. Agents read it and do not offer the step again.

### Rejected

- **Merging in the local repository and pushing.** It would go around the rules of the repository on GitHub, and the pull request would stay open where the merge was made another way.
- **Deleting the branch with `gh pr merge --delete-branch`.** It also switches and deletes branches in the folder it is called in. Only the branch the run made itself is deleted, when the settings say so and nobody has gone on with it.
- **A button that waits for the checks.** A wait needs an end, a restart and a message; pressing again after some minutes needs none of them.
- **Reading the careful places out of the sentences.** "Payment and balance" names no file, and a guess would be wrong without anybody seeing it.
