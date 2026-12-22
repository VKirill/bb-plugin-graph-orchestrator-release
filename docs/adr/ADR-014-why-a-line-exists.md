# ADR-014: A Line of Code Leads to Its Reason, and AGENTS.md Stays Small

- **Date:** 2026-12-22
- **Release:** v1.13.0
- **Builds on:** [ADR-011](ADR-011-own-working-copy-and-reviewed-change.md), [ADR-013](ADR-013-stage-results-as-a-form.md)

## Status

Accepted

## Context

The owner asked whether one could still find out after half a year why a function or a condition exists, and why AGENTS.md of this project was poor.

- **The trail ended at the commit.** It named the run, but the request, the plan and the findings went away with the run's own copy or stayed in the plugin's database.
- **AGENTS.md was nobody's job.** Project setup wrote seven notes of its own and neither made nor checked the file that every agent reads. In this project it ordered 54 KB of reading, part of it out of date.
- **A second setup undid corrections.** It wrote the product map and the architecture note anew.
- **The rules came last.** They stood at the end of the project context and were cut twice, sometimes inside a rule.

What we looked at:

- 16 public projects: the file changes between 0.4 times (Zed) and 14 times (AI Factory) a month. Its frame lives long, its lines do not.
- The rules by which AI Factory, BMAD, Codex, OpenCode, SMA, Spec Kit, OpenSpec, GSD and Nick's orchestrator write it. OpenSpec used to add a block of its own to the file and now removes it. BMAD asks of every line what goes wrong without it.
- 59 AGENTS.md files of the owner's projects under git: none named a file that was removed after the last edit of AGENTS.md, 11 did not know a newer top folder. Searching the texts for words that look like paths reported 79 missing ones, almost all of them wrong.
- A published trial with 320 runs: agents believed an outdated document over the code in 90% of the cases. One sentence, "the code is right", turned that around.

## Decision

**Line → commit → passport of the run → decision record.**

- **Every delivered run leaves a passport** of at most 3 KB in `.orchestrator/runs/`: the request, the cards, why it was built this way, how each finding ended. The program writes it from the stored forms. A project without `.orchestrator` gets none.
- **What a passport publishes stays in the history,** so keys, values of named passwords, mail addresses and home folders are taken out of it, of the commit message and of the pull request. The agent that starts a run is told to leave them out of the request.
- **A passport never holds up finished work.** It lies in the folder before the project's commit hooks run. A file that has its name already stays, and the passport takes the next free name. When an agent committed the work itself, the passport follows in a commit of its own.
- **One reviewer says whether a decision record is needed.** A missing one is named at delivery.
- **The project rules open the context of every stage** and end at a whole line. Every stage is told that the code is right when a document disagrees.

**AGENTS.md belongs to the owner.**

- **The plugin never writes it.** When it is missing, the agent that sets the project up drafts it by fixed sections and shows it. When it is there, the agent offers corrections as a list. The file changes only after a yes.
- **No block of ours in it.** The plugin hands its notes to the agents itself.
- **It has the form of AI Factory** (changed 2026-12-22 at the owner's wish): overview, stack, folder tree, entry points, commands, documents, notes for agents, and the rules last. 33 projects of the owner already have it. We add the commands, which 18 of the 33 had added themselves, and what goes wrong in this project. We leave out its one ready-made rule, never to join shell commands: it only costs calls where commands run without a question.
- **The tree lists folders, not files.** The file tree in `.ai-factory/ARCHITECTURE.md` was eight releases behind and did not know a whole module.
- **At most 150 lines and 12 KB,** measured by the program. The first limit, 100 lines, was meant for rules alone; 30 of the 33 files fit the new one.
- **Git says what is out of date.** The program asks git which files are gone and which folders are new, and searches the text for exactly those. Below the top it reports a folder only where the text lists most of its neighbours, down to the third level: one folder named in passing is no map. The first line of the file names the commit it was last compared with.
- **After a run only what this run changed is reported,** in a message of its own. Older faults come up at setup and audit, not after every task.
- **A second setup keeps what is there,** and names what was asked for but is not in the kept notes. Where AI Factory already describes the structure, our page only names the mode and leads there.

### Rejected

- **History in AGENTS.md.** It is read at the start of every chat.
- **Correcting the file automatically,** as AI Factory does with its folder tree. A wrong line there misleads every agent, so a person reads it first.
- **A decision record for every run.** The passport holds the small reasons.
- **Line numbers in passports.** They point at other code within weeks.

## Known limits

- One run is one commit. A commit per card needs a stage per card, because the coders share one copy today.
- Names of people and phone numbers in a request are not recognised. Only the rule for the agent keeps them out.
- A folder without git cannot be compared; setup says so.
- An existing folder for decision records, such as `docs/adr/`, is not recognised yet, so setup still adds its own first record.
- Whether the file makes agents better is not shown. In our own two trials the hidden tests passed with the old file and with the new one; the new one only saved the reading of outdated documents.
