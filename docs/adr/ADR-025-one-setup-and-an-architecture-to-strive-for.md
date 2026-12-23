# ADR-025: One Setup With the Steps of AI Factory, and an Architecture the Program Holds

- **Date:** 2026-12-23
- **Release:** v1.20.0
- **Builds on:** [ADR-014](ADR-014-why-a-line-exists.md), [ADR-020](ADR-020-prevention-at-the-earliest-stage.md)

## Status

Accepted. The owner asked for it on 2026-12-23: take the skills for setup and architecture from AI Factory with their steps and rules, and let every plan start from the pattern the project strives for.

## Context

**What we had.** A form asked the owner, who is no programmer, which of five architectures the code shall have. The setup wrote the name, three general sentences and a decision record "Adopt …" that nobody had decided. An agent of a run got the name and at most 220 characters. In 8 chats of real runs nobody opened the description, and 2 had lost even the name.

**What AI Factory has.** 35 skills, read in full by five readers and checked by five others of another maker. Its setup and its architecture skill, with 256 KB of references, are far better than ours. Its skills for the work itself are texts one agent has to remember; our program holds the order, the independence of reviewers and the delivery.

**What others found** (sources opened twice, `research-architecture.txt` in the notes of the chat):

- Of 184 dependency rules in 3,602 files for agents, 18% were broken by the code on the day they were written, and nearly all stayed so (arXiv 2611.29916).
- Rules compiled into checks were kept in 88% of 300 tasks, rules in words in 67% (arXiv 2603.00822).
- Strict layers cost agents 9 points of passed tests (arXiv 2605.06445).
- An exact move succeeds in 70% of the cases, "find what to refactor" in 8% (arXiv 2603.04177). Whole migrations in one go: 5% (arXiv 2608.23564).
- *Building Evolutionary Architectures* (Ford, Parsons, Kua) puts such rules into automatic checks; Fowler, Feathers and the Mikado method move old code in small steps behind tests of what it does today.

## Decision

- **One skill sets a project up,** `graph-project-setup`. It carries the skills `aif`, `aif-architecture` and `aif-rules` unchanged; a test compares their hashes. Around them stands what differs here: cards in everyday words, one summary, one consent, no installs, nothing written before it.
- **The owner answers by pressing.** Every question, the consent too, is a card with two to four options in everyday words, the advised one first. BB offers such cards to agents of every provider.
- **What the owner agreed to is kept in their words,** in `.orchestrator/for-owner.json`. The project page shows it; the notes for agents stay in English.
- **What somebody wrote is never replaced on the way.** A page that is left to a link, or a rule that changed during the setup, is named, and the owner decides.
- **Nobody fills in a form** *(v1.21.0)*. The first version asked for a goal and for what is forbidden. AI Factory asks neither, and the owner could not answer: the goal is to earn money, and "restrictions" say nothing to somebody who does not program. The agent has read the project, so it says what it understood and has it confirmed, and it names the real places where a mistake is expensive.
- **The owner chooses how the code is laid out, from the four patterns of AI Factory** *(v1.21.0; before, the agent chose and the owner agreed to a summary)*. The skill holds the words for each: what it is like in everyday life, what it is good for and what it costs, and the agent adds an example from the project. The simplest one that fits is advised first. Variant, policy and style, and everything about languages and tools, stay with the agent.
- **`.ai-factory/ARCHITECTURE.md` is the one description.** Our page only leads there. The decision with its reason, cost, rejected choices and the event that reopens it is a record of its own, because the description is written over.
- **Every stage that says, writes or judges where code goes gets the rules, the folders and the policy for old code,** with room of their own. The text is read from the owner's folder and laid into the copy of the run: 47 of 59 projects keep it out of git.
- **The program holds the rules.** `.orchestrator/architecture.json` names areas, what each may import, forbidden packages and the entries of modules. Stage-0 reads the imports of the start and of the result with `git grep` and compares them. Only what is new holds the run, so the start is the list of exceptions and nobody has to keep one. The rules come from the start commit or the owner's folder, never from the change.
- **A preview shows how many places break the rules today** before anything is agreed. Many mean that the rules are wrong for this code.
- **Old code moves only when the owner asks,** in small steps that do not mix moving and changing.
- **BB hands the skill to an agent, and only in chats with the orchestrator** *(v1.23.3)*. The plugin names it for each chat in `agents.configure`, and the buttons write it as a pill of BB, which every program behind BB loads in its own way: Claude as a command, Codex as a file of the skill, the others by its name. Until then the plugin told agents to follow a skill it hid from them. They searched the disk and found the sources of this plugin, which only the owner's machine has.

## Rejected

- **Installing the skill into every project, as AI Factory does.** Looked at on the owner's question, 2026-12-23. The setup begins before anything lies in the project, a copy of 450 KB would stand in every repository and grow old with each release, and it would be offered in chats without the orchestrator as well. AI Factory needs it because its skills are all there is; here the plugin is always present. What remains: BB's own menu lists the skill for people in every project.
- **Taking the whole `/aif`.** About ten technical questions, third-party skills and MCP servers, which are managed centrally here.
- **Copying single rules out of the skills instead of the skills.** They would drift from the source, and the owner wanted the steps as they are.
- **dependency-cruiser, import-linter, Deptrac in every project.** Good tools, but one per language, a dependency and a list of old violations in each project, and they do not read Astro. A project that has one keeps it; it runs as one of its checks.
- **A list of known violations in a file.** An agent could write itself into it.

## Known limits

- Imports are read as text: what a framework imports on its own (Nuxt components), names put together at run time and languages other than TypeScript, JavaScript, Vue, Svelte, Astro and Python are not seen.
- Rules that no import shows, such as "handlers stay thin", stay with the reviewers.
- That better architecture leads to better code here is not measured yet.
