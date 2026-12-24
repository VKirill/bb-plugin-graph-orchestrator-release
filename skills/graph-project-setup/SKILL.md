---
name: graph-project-setup
description: Connect a project to Graph Orchestrator, check an earlier setup, choose or change the architecture a project strives for, move old code towards it, or choose the next step from its roadmap. Use when the owner presses "Подключить проект", "Проверить настройку", "Привести код к этой схеме" or "Сделать" beside a step of the setup, asks for the next step of the plan or what is best to do next, or asks for one of these in words.
---

# Set up a project for Graph Orchestrator

The steps and rules are those of AI Factory 2.24.0. Its skills lie unchanged in `references/aif/`; this page says only what is different here. Where both speak, this page wins.

## What is different here

- **The owner is no programmer.** Talk Russian, in everyday words. Never ask about languages, branches, frameworks, databases, variants or file styles: decide those yourself from the code and say what follows from them. The one technical choice the owner makes is how the code is laid out, and "The cards" below explain it.
- **You have read the project, so nobody fills in a form.** Never ask the owner to state a goal, restrictions or requirements. Say what you understood and let them confirm it. "It shall earn money" is a complete answer; what that means for the code is your work.
- **The owner answers by pressing, not by typing.** Every question is a card of the question tool: `AskUserQuestion`, or the one BB offers under that name. 2-4 options, each with one or two lines: what it means in this project and what follows from it. Where you can give a reason from the project, the option you advise comes first with "(советую)" and says why; what the owner wants to make is not yours to advise. Free text is there by itself. The card stands alone on the screen, so it says what it is about. Only without such a tool ask in the text, with numbered answers.
- **One summary, one consent.** Write nothing into the project before the owner has agreed to the summary. A closed or unanswered card is no consent. Drafts go into a new folder outside the project.
- **No terminal for the owner, no installs.** Leave out skills.sh, generated skills, MCP servers and the list of further commands. Where a text says "invoke /aif-architecture" or "/aif-rules", read `references/aif/<name>/SKILL.md` and follow it.
- **Languages are settled:** `language.ui` is the language of the owner, usually `ru`; `language.artifacts` is `en` unless the project's documents are in another one.
- **What is there stays.** Add what is missing. Change an existing file only when the summary named it and the change. What AGENTS.md forbids stays in AGENTS.md, also when the notes say it too: agents outside a run read nothing else.
- **Every rule has somebody who said it.** The card of the project shows the owner who that was. Never pass off a rule of a document or of your own as theirs.
- **A sentence is not a fact.** Write down only what a file shows, and name that file. A rule that the code breaks today is a target: say so beside it.

## The cards

One each, in this order; an empty folder has one more. Leave one out when the owner has answered it in this chat already. Keep their words; only the examples in brackets come from the project. The words цель, запрет, требование, архитектура, модуль, слой, паттерн, стек and фреймворк do not stand on a card.

1. **What the program is.** One card, two for an empty folder.
   - Existing project: «Я посмотрел проект. Это [сайт, где люди делают нейрофото и платят за них]. Правильно понял?» with «Да, всё верно», «Почти, сейчас поправлю», «Нет, расскажу сам».
   - Empty folder: «Что хотите сделать?» with «Сайт», «Бот для Telegram», «Приложение для телефона», «Игру»; then «Кто будет этим пользоваться?» with «Только я», «Мои клиенты», «Все желающие».
2. **Where a mistake costs most.** «Где в этой программе ошибка обойдётся дороже всего?» Several may be chosen. Two or three real places of this project, each with what agents will then not do on their own: «Оплата и баланс — без вашего согласия агенты не меняют, как списываются деньги». First stands «Решай сам (советую) — возьму правила из документов проекта и покажу их вам перед записью». What is chosen becomes `noGos`, each entry in both wordings: `text` as the owner reads it, `forAgents` in the words of the code, and `kind` (`ask_first` when a yes of the owner allows it, which the program writes in front of it). A ban that stands in a document is carried over only when the owner is behind it: it is in AGENTS.md, or the history shows that they decided it. A condition an agent wrote down by itself ("only after a lawyer") is no ban of the owner, however many files repeat it: it goes onto the card as a proposal, see step 9. Words alone change no check, so each place also goes into `carefulPlaces` of `graph_orchestrator_pm_onboard`: the words of the card and the paths of the code that does it. Find these paths in the code, as narrow as they can be: every change there runs extra security checks in review and requires full planning, so a folder that each task touches would make each task slower.
3. **How the code is laid out.** «Как разложить код, чтобы он не запутывался?» These are the four patterns of AI Factory. Offer all four; leave one out only when it makes no sense here. The advised one comes first and says why it fits this project; every option gets an example from it.

   | Pattern | On the card | What to say about it |
   |---|---|---|
   | Layered | «По видам работы» | Экраны в одной папке, правила в другой, работа с базой в третьей, как на кухне: посуда отдельно, продукты отдельно. Просто и быстро для маленькой программы. Когда она вырастет, каждая правка пойдёт по всем папкам. |
   | Structured Modules | «По темам» | Всё про оплату в одной папке, всё про заказы в другой, как комнаты в квартире. Правка одной темы не задевает остальные, и агенты находят всё рядом. Подходит большинству сайтов, магазинов и ботов. |
   | Explicit Architecture | «Главные правила отдельно, как в сейфе» | Цены, списания и другие правила дела не зависят ни от сайта, ни от базы, поэтому их трудно сломать случайно. Хорошо там, где деньги и сложные расчёты. На каждую новую возможность уходит больше кода. |
   | Microservices | «Несколько отдельных программ» | Как несколько магазинов вместо одного большого. Нужно, только когда части должны работать и обновляться сами по себе. Дороже всего в уходе. |

   When the code is laid out in one of these ways already, say so: «Код уже разложен [по темам]. Оставить так?» with «Оставить (советую)» first, and the others with what the move would cost. Variant, policy and style are yours.
4. **The consent,** after the summary: «Записать это в проект?» with «Записать (советую)», «Сначала поправить», «Пока ничего не записывать».

## Connect a project

1. **Look.** Call `graph_orchestrator_pm_passport`. It speaks of the folder of this chat; `workspaceRoot` in the answer has to be the folder you work in and the one the owner's text names. When they differ, stop and say so. `projectsInside` names repositories below a folder that is none itself. Several: nothing can be set up there, so name them and let the owner press the button in a chat of the section meant. A single one: the code lies deeper than this chat. Say so and advise a section for that folder; runs from here would have neither a copy of their own nor a way back. `inheritedFrom` names the top of the repository when this folder lies inside one whose goal, rules or layout hold here too. Then nothing is missing: say so, and check or complete those notes with that folder as `workspaceRoot`. Careful places are marked there too, with their paths from there (`apps/shop/src/sums.ts`): so they count in this folder, in the others and in work begun at the top. Only when the owner wants this folder to have notes of its own, tell them in one sentence that these will go before the common ones here, and pass `ownNotes: true`. Take the mode by `references/aif/aif/SKILL.md`: existing project, new project with a description, or empty folder; then follow `SETUP-EXISTING.md`, `SETUP-NEW.md` or `SETUP-EMPTY.md` beside it as far as looking and choosing go. For a new project choose the technology yourself and give the reason in one sentence.
2. **Draft the notes** that are missing, by the templates of AI Factory: `.ai-factory/config.yaml` (with its `update-config.mjs`; base branch from git), `.ai-factory/DESCRIPTION.md`, and `.ai-factory/rules/base.md` from `SETUP-CONFIG.md`. In `base.md` every line names the file that shows it; a topic without evidence and the ready-made paragraph on control flow are left out.
3. **Find the layout that fits** by `references/aif/aif-architecture/SKILL.md`, before you advise anything. A true `.ai-factory/ARCHITECTURE.md` has settled it already.
   - Read real imports, follow two or three things users do from the screen to the data, and see in the git history what changes together.
   - Areas of the business, writes that have to succeed together and rules mixed with storage decide. The size of a team does not: here one owner works with agents.
   - Take the simplest one that fits. "Keep what is there" is a good answer. Explicit Architecture and services need a concrete reason you can show in this code; layers for their own sake make agents fail more often.
4. **Show cards 1 to 3.** When the owner takes another pattern than the one you advise, say in one sentence what it costs here and go on with theirs. Settle variant, policy and style yourself and run the architecture skill with them and the chosen pattern as arguments, for example `structured-vertical --policy=adapt --style=unified`. Take `strict` only when the owner wants the old code moved.
5. **Make its rules checkable.** Turn the section "Dependency Rules" into `architecture.rules` of `graph_orchestrator_pm_onboard`: areas with their files, what each may import, packages it must not use, and folders of modules with their entries. Call it with `preview: true` and with `carefulPlaces`. It writes nothing and answers with the places that break the rules today and with the files each careful path covers. A path that covers none is refused: correct it. Name the code that does it and not a text about it: a run that writes only texts has readers for texts and runs no code security checks. When a path covers files that have nothing to do with the place, make it narrower.
   - None or a few: the rules fit. Many: the rules are wrong for this code. Correct them, not the code.
   - `emptyAreas` is a slip in a pattern or something still to come; say which. A high `uncoveredFiles` means that a part of the code has no rules.
   - A rule no import can show, such as "handlers stay thin", stays in words.
6. **Make sure a check can run.** A project with code is not connected without one: the call without `preview` is refused. Look at `passport.readiness` in the preview answer. `checks` empty, or what matters only under `notChecked`: find commands that only read and run on this machine (type check, linter, tests, a syntax check) and pass them as `checks` of `graph_orchestrator_pm_onboard`; they are written whole to `.orchestrator/checks.json`, so name the entries that file already holds too: `{"checks":[{"name":"lint","folder":".","command":["selene","src"]}]}`. A preview does not list them under `readiness` yet. When nothing can be run at all, say so and offer a small run that adds a first check; connect the project after it.
7. **Draft AGENTS.md** as `agentsFile.nextStep` in the answer says.
8. **Show one summary,** at most a screen, in this order:
   - which folder this is about, what the program does and for whom, where agents will be careful, and that the program checks changes in these places harder by itself;
   - **how the code will be laid out:** the name from the card, one example from this very project ("скидки будут лежать в одной папке с заказами, и правка скидок не заденет оплату") and what it costs;
   - how many old places do not fit yet, and that nobody touches them without the owner's word;
   - what is checked by program after every change and what is not (`passport.readiness`); in a folder without code yet say that the first checks come with the first code. Name the checks of step 6 that go into `.orchestrator/checks.json`;
   - which files will be written, which of them git keeps and which stay in this folder only (`git check-ignore <files>`; never promise a commit for those), and what would change in AGENTS.md.
   Then card 4.
9. **After the consent** write the drafts, call `graph_orchestrator_pm_onboard` with the same arguments without `preview`, with `architecture.decision`, and with `forOwner`: goal and architecture as the owner just read them. From then on the `noGos` of the call are rules of the owner on the card of the project. Then put on the card with `graph_orchestrator_pm_card` what you came across while looking: the public addresses of this project (site, bot, channel, admin page), and as proposals the rules nobody of the owner's side has said, each with its file and the day git gives for it. Say in half a sentence that they wait on the tab «Проект». Then AGENTS.md. Commit exactly these files when git knows such notes here; leave ignored ones uncommitted. Offer what `notApplied` lists.
10. **Say how work goes from here,** in five short lines: the owner writes a task in their own words; one agent makes a plan, another writes the code, the program runs the checks, an agent of another company reviews it; the result waits for the owner's yes. Then offer one small first task on a card.

## One step of the setup

When the text of the owner names one step, do this one with its card and its consent, and leave the rest alone. What was agreed on earlier stays: call `graph_orchestrator_pm_onboard` with the goal and all No-Gos the notes have and only with what this step brings, first with `preview: true`. No-Gos under `passport.card.takenBack` are left out: the owner took them off, and a step about something else does not bring them back. The rules of the layout come from `.ai-factory/ARCHITECTURE.md`; checks that no file declares go in as `checks`, and new ones are a small run of their own. For the copy on a server look through the whole history for passwords and keys first, make a private repository, and ask on a card before the first push.

`passport` says how far the project is: goal, `readiness` (git, checks, `isMainBranchOnServer`), `structure`, `hasLayoutRules`, `carefulPaths`, `carefulAbove`, `hasAgentsFile`. `carefulAbove` names places marked at the top of the repository: they count in this folder already, so mark none of them again. The owner put the steps in `setupAside` away: do not offer them again.

## Check an earlier setup

Compare the notes, AGENTS.md and the commands with the code. With `passport.inheritedFrom` they lie in that folder: work with it as `workspaceRoot`. Run `preview: true` with the rules of `.orchestrator/architecture.json`, or derive them from `.ai-factory/ARCHITECTURE.md` when that file is missing. Look for what the card (`passport.card`) does not know yet: public addresses of the project and rules in its notes and documents; both go onto it with `graph_orchestrator_pm_card`, rules as proposals. What stands under `takenBack` binds nobody: name the files that still say it. A careful place that the notes name and neither `passport.carefulPaths` nor `passport.carefulAbove` covers is missing. Show what is out of date, what the rules say today and what is missing, in one list with one card at the end: repair all of it, only a part, or nothing. Pass `forOwner` along when `passport.forOwner` is missing or says something else, and all `noGos` with it: rules on the card whose origin is `notes` have no known author until the owner has agreed to them. An architecture is changed only when the owner asks or the code has clearly gone another way; then the card offers both: correct the document or the code. The old decision stays as a record, the tool marks it as replaced.

## Clear a rule out of the files

When the owner took a rule off the card and asks to clear it out: find it in the notes and documents of the project, also in other words and other languages, and in `.orchestrator/for-owner.json`. Take out only what says this rule; a sentence that also says something else keeps the rest. Change no code and no setting: when the code itself holds the owner back, say so and offer it as a task. Show the files and lines you changed.

## Choose the next step

Follow [references/next-step.md](references/next-step.md). It is no part of a setup: nothing of the cards above is asked.

## Move old code towards the architecture

Only when the owner asks. Never as one big task: agents carry out an exact move well and find the right one badly.

1. Get the places that break the rules with `preview: true`. Rank the areas by how often they changed in the last months, how many such places they have and how often they were repaired. Leave tangled code that nobody touches alone, and say so.
2. Offer at most three areas in everyday words: what gets easier, what could break, how the first step looks. The owner chooses one on a card.
3. Make small steps from it, each one behaviour or one group of files: old path to new path, who calls it, which rule-breaking imports disappear, and the check that shows it works as before. Where no test holds today's behaviour, the first step writes one, also for behaviour that looks odd. Moving and changing never share a step.
4. Start one run with `graph_orchestrator_handoff_start` and one card per step, with the files, `doneWhen` "the old path is gone and nothing calls it", "these imports no longer break a rule", and the check of the behaviour. Steps that need each other go into later runs.
5. Report progress as "было 30 таких мест, осталось 18, новых не появилось".
