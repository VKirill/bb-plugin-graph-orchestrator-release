---
name: graph-project-setup
description: Connect a project to Graph Orchestrator, check an earlier setup, choose or change the architecture a project strives for, or move old code towards it. Use when the owner presses "Подключить проект", "Проверить настройку" or "Привести код к этой схеме", or asks for one of these in words.
---

# Set up a project for Graph Orchestrator

The steps and rules are those of AI Factory 2.24.0. Its skills lie unchanged in `references/aif/`; this page says only what is different here. Where both speak, this page wins.

## What is different here

- **The owner is no programmer.** Talk Russian, in everyday words. Never ask about languages, branches, frameworks, databases, patterns, variants or file styles: decide those yourself from the code and say what follows from them.
- **At most two questions,** each only when the code and the documents do not answer it: what the project has to achieve, and what must never happen. For an empty folder instead: what should come out of it, and who will use it.
- **The owner answers by pressing, not by typing.** Every question, the last one too, is a card of the question tool: `AskUserQuestion`, or the one BB offers under that name. 2-4 options in everyday words, the one you advise first with "(советую)", each with one line on what follows from it; free text is there by itself. The card stands alone on the screen, so its question names what it is about. Only without such a tool ask in the text, with numbered answers.
- **One summary, one consent.** Write nothing into the project before the owner has agreed to the summary. A closed or unanswered card is no consent. Drafts go into a new folder outside the project.
- **No terminal for the owner, no installs.** Leave out skills.sh, generated skills, MCP servers and the list of further commands. Where a text says "invoke /aif-architecture" or "/aif-rules", read `references/aif/<name>/SKILL.md` and follow it.
- **Languages are settled:** `language.ui` is the language of the owner, usually `ru`; `language.artifacts` is `en` unless the project's documents are in another one.
- **What is there stays.** Add what is missing. Change an existing file only when the summary named it and the change. What AGENTS.md forbids stays in AGENTS.md, also when the notes say it too: agents outside a run read nothing else.
- **A sentence is not a fact.** Write down only what a file shows, and name that file. A rule that the code breaks today is a target: say so beside it.

## Connect a project

1. **Look.** Call `graph_orchestrator_pm_passport`. A folder that only holds several repositories is no project: say so, name them, and let the owner press the button in a chat of the one meant. Take the mode by `references/aif/aif/SKILL.md`: existing project, new project with a description, or empty folder; then follow `SETUP-EXISTING.md`, `SETUP-NEW.md` or `SETUP-EMPTY.md` beside it as far as looking and choosing go. For a new project choose the technology yourself and give the reason in one sentence.
2. **Draft the notes** that are missing, by the templates of AI Factory: `.ai-factory/config.yaml` (with its `update-config.mjs`; base branch from git), `.ai-factory/DESCRIPTION.md`, and `.ai-factory/rules/base.md` from `SETUP-CONFIG.md`. In `base.md` every line names the file that shows it; a topic without evidence and the ready-made paragraph on control flow are left out.
3. **Choose the architecture** with `references/aif/aif-architecture/SKILL.md`, unless `.ai-factory/ARCHITECTURE.md` is there already and true. Before you choose:
   - Read real imports, follow two or three things users do from the screen to the data, and see in the git history what changes together.
   - Areas of the business, writes that have to succeed together and rules mixed with storage decide. The size of a team does not: here one owner works with agents.
   - Take the simplest one that fits. "Keep what is there" is a good answer. Explicit Architecture and services need a concrete reason you can show in this code; layers for their own sake make agents fail more often.
   - Settle pattern, variant, policy and style yourself and run the skill with them as arguments, for example `structured-vertical --policy=adapt --style=unified`. Take `strict` only when the owner wants the old code moved.
4. **Make its rules checkable.** Turn the section "Dependency Rules" into `architecture.rules` of `graph_orchestrator_pm_onboard`: areas with their files, what each may import, packages it must not use, and folders of modules with their entries. Call it with `preview: true`. It writes nothing and answers with the places that break the rules today.
   - None or a few: the rules fit. Many: the rules are wrong for this code. Correct them, not the code.
   - `emptyAreas` is a slip in a pattern or something still to come; say which. A high `uncoveredFiles` means that a part of the code has no rules.
   - A rule no import can show, such as "handlers stay thin", stays in words.
5. **Draft AGENTS.md** as `agentsFile.nextStep` in the answer says.
6. **Show one summary,** at most a screen, in this order:
   - what the project is, its goal and what is forbidden;
   - **the architecture to strive for:** what it means in one example from this very project ("скидки будут лежать в одной папке с заказами, и правка скидок не заденет оплату"), why this one, what it costs, and in one sentence what else was possible;
   - how many old places do not fit yet, and that nobody touches them without the owner's word;
   - what is checked by program after every change and what is not (`passport.readiness`); without any check say plainly that mistakes in the code are seen only by the reviewing agent, and offer checks as the first task. Checks that run in a way no file declares can be named in `.orchestrator/checks.json`: `{"checks":[{"name":"lint","folder":".","command":["selene","src"]}]}`;
   - which files will be written, which of them git keeps and which stay in this folder only (`git check-ignore <files>`; never promise a commit for those), and what would change in AGENTS.md.
   Then the card "Записать это в проект?": the advised architecture, one or two others that fit this code, and "Пока ничего не записывать".
7. **After the consent** write the drafts, call `graph_orchestrator_pm_onboard` with the same arguments without `preview`, with `architecture.decision`, and with `forOwner`: goal, No-Gos and architecture as the owner just read them. Then AGENTS.md. Commit exactly these files when git knows such notes here; leave ignored ones uncommitted. Offer what `notApplied` lists.
8. **Say what works now,** and offer one next step on a card.

## Check an earlier setup

Compare the notes, AGENTS.md and the commands with the code. Run `preview: true` with the rules of `.orchestrator/architecture.json`, or derive them from `.ai-factory/ARCHITECTURE.md` when that file is missing. Show what is out of date, what the rules say today and what is missing, in one list with one card at the end: repair all of it, only a part, or nothing. Pass `forOwner` along when `passport.forOwner` is missing or says something else. An architecture is changed only when the owner asks or the code has clearly gone another way; then the card offers both: correct the document or the code. The old decision stays as a record, the tool marks it as replaced.

## Move old code towards the architecture

Only when the owner asks. Never as one big task: agents carry out an exact move well and find the right one badly.

1. Get the places that break the rules with `preview: true`. Rank the areas by how often they changed in the last months, how many such places they have and how often they were repaired. Leave tangled code that nobody touches alone, and say so.
2. Offer at most three areas in everyday words: what gets easier, what could break, how the first step looks. The owner chooses one on a card.
3. Make small steps from it, each one behaviour or one group of files: old path to new path, who calls it, which rule-breaking imports disappear, and the check that shows it works as before. Where no test holds today's behaviour, the first step writes one, also for behaviour that looks odd. Moving and changing never share a step.
4. Start one run with `graph_orchestrator_handoff_start` and one card per step, with the files, `doneWhen` "the old path is gone and nothing calls it", "these imports no longer break a rule", and the check of the behaviour. Steps that need each other go into later runs.
5. Report progress as "было 30 таких мест, осталось 18, новых не появилось".
