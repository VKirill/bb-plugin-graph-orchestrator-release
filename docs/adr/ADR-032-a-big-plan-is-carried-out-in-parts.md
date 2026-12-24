# ADR-032: A Big Plan Is Carried Out in Parts, Without a Person in Between

> [!NOTE]
> **Superseded in part by [ADR-037](ADR-037-deep-overhaul-model-inversion-and-lean-loop.md).** Up to three build parts run at once; `dependsOn` and overlapping `ownsPaths` keep them apart, and a moved plan branch is merged again. This replaces "one build part at a time" and the rejection of parallel parts. Runs of parts get no closing rounds and leave no cards out. The check of the whole product goes to one coder without planning.

- **Date:** 2026-12-23
- **Release:** v1.22.0
- **Builds on:** [ADR-011](ADR-011-own-working-copy-and-reviewed-change.md), [ADR-010](ADR-010-autonomous-closing-rounds.md)

## Status

Accepted. The owner described on 2026-12-23 what the plugin is for: a person who does not program talks with one agent, says "I want an app", and what they agreed on is carried out from beginning to end, for 12 or 20 hours, with everything around the code, until the product can be advertised.

## Context

A run is one task: up to 60 cards, one review of the whole change, one delivery. Nothing started the next run. Everything between two runs was a person: noticing the end, merging, choosing what comes next, answering, handing over again. A product needs some forty runs.

One giant run was no way out. Its architect would plan files that do not exist yet, its reviewers would read a change of a hundred thousand lines, and one stuck task would hold all of it.

## Decision

- **A plan has 2 to 100 parts, each as large as one run.** What a part needs in detail is planned by the architect of its run, when the code of the earlier parts is there.
- **Three kinds.** `build` is a run. `outside` is work around the code (a server, a domain, a channel) and belongs to the agent of the chat, which has the tools and knows what was agreed on. `owner` is what only a person can do.
- **The parts are built on one branch, `plan/<id>`.** Each run starts there and is merged back; nothing is sent to a server and the main branch does not change until the end. The last run delivers everything the way the settings of the project say.
- **The last part is always the whole product** against the words of the owner. It cannot be left out.
- **One build part at a time.** A run has several coders of its own, and a part that starts from finished ground needs no merge of two halves.
- **What comes next is a pure function** over plan and runs. The service carries it out after every change of a run, after every report and once a minute. Every step is written down before it is done, so a hub that stops in the middle repeats a step and never does it twice.
- **Who decides when a run stops:** the run itself with its closing rounds, then the agent of the chat, then the owner. The agent hears a question first, because most of them were answered in the talk. Without an answer it is told again after an hour, and after three times the owner is asked.
- **What waits holds only what depends on it.**

A look by two other models before the release found 35 ways in which a plan could stop for good, or call something finished that was not. They had four causes, and each is now closed by how the thing is built:

- **Done means that the code is in the branch of the plan.** A build part is done when its run says so, never by a report: "the machine is back" once finished a part that had no run. A run of a plan always commits, and when git cannot put its work into the branch, its delivery has failed. Cards that a run left out are asked about before anything builds on it.
- **Who has to be told is read from the plan,** not sent along with a change of state. `toldAt` is written only when BB took the message, so a lost one goes out with the next look.
- **A run belongs to a plan by its branch,** not by its name. Another run of that name is left alone, and an earlier attempt somebody sets going again is closed.
- **What the check of the whole has not seen never goes out with it.** New parts, or a part taken up again, put it back to the start; when it has delivered already, the plan has ended. It runs the checks of every folder, because an earlier part may have broken one it does not touch.

A plan also writes down the main branch it began at and refuses to begin when nobody can name one: it once started from the unfinished branch the owner had open. `add` with a `partId` puts parts in the place of another one and moves whatever depended on it, because "add these and drop that" let the next part begin between the two.

A second look at the whole release found 15 more ways, most of them after a restart or between two steps. What follows from them:

- **The yes of the owner is a button.** Where the settings ask for one before delivery, the plan waits for the owner at once. The tool of the agent has no such action, and a report on that part is refused: any words set the delivery going before, also "no".
- **A paused plan holds its runs itself,** with every look at it. Written down as one step at the moment of the press, the pause got lost with a restart, and the last run delivered beside a paused plan. A run in the middle of a step hears of a pause minutes later, so it is asked for once more right before a delivery.
- **Everything goes to the branch the plan was made from, or stays on its own branch.** When the main branch has another name by the end, it would get what only the first one holds. No plan begins at a branch that merely has the usual name while the server is silent.
- **A plan writes down the commit it was made from, and the last run is compared with that.** Compared with its own start, a check that an earlier part broke counted as broken before.
- **A run of a plan is repeated by the plan only.** Repeated from its own card, it worked beside a part that was begun anew, left out or closed.
- **A chat that takes nothing for an hour is taken for gone,** and the screens turn to the owner.
- **What was reported reaches the parts that need it whole,** before anything else that orients them.
- **What the runs say at their end is told by the plan,** because a run of a plan has no chat: where the work went, and which new settings the product needs. Its agents stand under the chat of the plan in the list of BB. When that chat is deleted, the plan goes on and asks on the screens.

The whole way was tried on stock BB 0.52 before the release, with a scripted agent in place of a model: five plans to their end, with a repair after a finding, a pause over a restart of the hub, a refused and a given yes, and the chat deleted in the middle. Four of the points above come from there.

### Rejected

- **Parallel build parts.** Two of them meet in the same files sooner or later, and the merge is work nobody reviewed. It can come later where parts own different folders.
- **Sending the branch to the server after every part.** It would show unfinished states and set off the project's own pipelines.
- **An agent that conducts.** Over twenty hours it forgets, and each of its decisions costs a turn. It is asked only where judgement is needed.

## Known limits

- With the server away a plan may begin at the main branch the clone remembers. When that is no longer the main one, the result stays on its own branch and the plan says so.
- When the machine of the project is away, the plan waits for it and begins by itself when it is back. After an hour it says so.
- The reviewers of the last run read its own change, not that of all parts again. The checks of the program and the walk through the product cover the rest.
- An `outside` part is as good as the report of the agent that did it; the check of the whole product comes after it.
- Keys go through the catalog of keys of BB. Without it the agent has to agree with the owner on another safe way.
