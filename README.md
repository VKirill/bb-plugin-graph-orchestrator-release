# Graph Orchestrator for BB (`bb-plugin-graph-orchestrator`)

A BB plugin that takes an owner's request to delivered code. An architect plans, coders work in the run's own copy of the project, a program checks, an independent reviewer reads, and the plugin commits, pushes or merges. It serves any project on Linux, macOS and Windows, on stock BB `0.52.0` and, with more limits for agents, on the `VKirill/bb` build.

## What happens with a request

| Kind (`routeKind`) | When | Way |
|---|---|---|
| `fix` | The cause is known and the files are one cohesive slice: one module with up to 20 source files, or two with up to 8 | coder → checks → one reviewer → delivery |
| `feature`, cohesive | A feature of that size with no risky file, redesign or open question | coder → checks → one reviewer → delivery |
| `feature` | Everything else that changes code | research when needed → architect → critic of a risky or long plan → coders in waves → checks and one reviewer → delivery |
| `docs` | Posts, copy, documentation | writer → editor → check for the style of a machine → delivery |
| `research` | The owner wants an answer, not a change | several researchers side by side → one report; nothing is written |

The program chooses by the files a request names and by the risk, and measures the real change after coding ([ADR-012](docs/adr/ADR-012-task-cards-and-route-by-files.md)).

- **Something bigger than one run is a big plan.** The owner talks an app through with one agent and says yes once. Its parts are then built on a branch of their own, for hours, up to three independent ones at once (`dependsOn` or overlapping `ownsPaths` keep two apart); the agent does the work around the code; the last part is the whole product against the owner's words ([ADR-032](docs/adr/ADR-032-a-big-plan-is-carried-out-in-parts.md), [ADR-037](docs/adr/ADR-037-deep-overhaul-model-inversion-and-lean-loop.md)).
- **A run has its own working copy.** The owner's folder is only read, and changes that no commit holds are asked about first ([ADR-011](docs/adr/ADR-011-own-working-copy-and-reviewed-change.md)).
- **Work comes in cards** of up to 20 files. Cards without common files are coded and repaired side by side, each with its own commit ([ADR-015](docs/adr/ADR-015-accepted-cards-do-not-wait.md), [ADR-019](docs/adr/ADR-019-each-card-has-its-own-repairs.md)).
- **Checks are a program.** Build, tests, lint, a search for keys and the size of the change, compared with the state before the run. Independent checks run side by side.
- **The architecture is held by the program too.** Plans and new code start from the one the project strives for, and an import that newly breaks its rules goes back to the coder ([ADR-025](docs/adr/ADR-025-one-setup-and-an-architecture-to-strive-for.md)).
- **Code is read by one model of another company** than the one that wrote it, in a folder of its own, against the owner's words ([ADR-022](docs/adr/ADR-022-independence-is-held-by-the-program.md), [ADR-037](docs/adr/ADR-037-deep-overhaul-model-inversion-and-lean-loop.md)).
- **The author repairs first,** in the chat it wrote in; what that does not solve goes to a strong model of another company. By default after these two repairs the run stops and shows what is open (on a multi-card run, a stuck card repeating the same blocker after its two repairs may get one fresh-context recovery look within the run's round cap before stopping).
- **Agents answer in a form** the program checks ([ADR-013](docs/adr/ADR-013-stage-results-as-a-form.md)). What an open finding does decides whether it holds the run ([ADR-016](docs/adr/ADR-016-the-effect-decides.md)).
- **A repair removes the cause,** and the repair of a reported fault says how the mistake is prevented from now on ([ADR-018](docs/adr/ADR-018-a-repair-removes-the-condition.md), [ADR-020](docs/adr/ADR-020-prevention-at-the-earliest-stage.md)).
- **The owner is asked only what an agent cannot decide,** in the chat, with the whole question and what each button does. After five clean runs small work may go on without a review.
- **After delivery** the program looks for an hour whether the change is live, and later whether somebody undid it.

## What it knows and learns

- **Project setup** is the skill `graph-project-setup`: the agent studies the project with the steps of AI Factory, asks on cards anybody can answer, recommends one architecture in plain words and writes after one consent. A project with code is connected only when a check of it can run. The owner answers by pressing on cards. Pages of people are never written over.
- **The card of a project** says what it is, where it is found and what is allowed, each rule with who said it. What an agent made up holds nobody ([ADR-034](docs/adr/ADR-034-the-card-says-who-a-rule-comes-from.md)).
- **Settings** are common to all projects or those of one section, which is a folder on a machine ([ADR-030](docs/adr/ADR-030-a-section-stands-on-its-own.md)). Models nobody chose are picked from the providers somebody is signed in to ([ADR-033](docs/adr/ADR-033-models-nobody-chose.md)): code is written and read at medium effort, a fast model is preferred for writing where a provider recommends one, and the stronger repair comes from a second company ([ADR-037](docs/adr/ADR-037-deep-overhaul-model-inversion-and-lean-loop.md)).
- **Proposals:** for larger work the agent shows up to three variants with a time limit; the owner approves one, and the run gets exactly that.
- **Memory** keeps project notes, episodes and dead ends across projects and gives an agent a small part of them, marked as data, without passwords.
- **The night review** reads finished runs and offers lessons with the earliest stage that prevents the mistake ([ADR-009](docs/adr/ADR-009-night-reviewer-lessons.md)). Nothing changes without the owner.

## Where the owner sees it

| Place | What it shows |
|---|---|
| Main page | Big plans above «Работы», «Проект и предложения», «Память», «Ночной разбор» |
| Side panel of a chat | «Сейчас»: what is needed, what is going on and how much is ahead. «Проект»: its card, how far it is set up and what is still to be done. «Настройки» |
| Card in the chat | `::graph-orch{run="…"}`: stages, agents and buttons of one run. `::graph-plan{id="…"}`: a big plan |
| Message field | On or off for this chat, questions before the work, ideas |
| Settings | Models by role, quality, delivery, memory, BB |

## For agents

| Tool | Purpose |
|---|---|
| `graph_orchestrator_handoff_start` | Start a run: result, "done when" points, files, limits, or cards |
| `graph_orchestrator_handoff_status` | A run, its agents and its rounds |
| `graph_orchestrator_plan_start`, `…_plan_change` | Carry out a big plan; look at it, report or repeat a part, add, pause, close |
| `graph_orchestrator_pm_passport`, `…_pm_ground`, `…_pm_onboard` | What is known about a project, a look at it, its setup |
| `graph_orchestrator_pm_card` | Write a link or a rule on the card of the project. A rule holds only with the owner's words, which the program looks up |
| `graph_orchestrator_pm_propose_brief`, `…_pm_save_idea` | A proposal with variants; an idea or a milestone for later |
| `graph_orchestrator_memory_context`, `…_memory_search` | Project notes and earlier runs |
| `graph_orchestrator_playbook_list`, `…_dreamer_digest` | Repeatable workflows; what the owner has corrected in chats |
| `graph_orchestrator_distiller_record_event`, `…_distiller_run_cycle` | Lessons for the skills of the project |

`bb graph-orchestrator --help` lists the commands: `status`, `list`, `inspect`, `pause`, `resume`, `continue`, `noted`, `accepted`, `lessons`, `night-review`, `shadow`, `cleanup-worktrees` and others. The calls between browser, hub and project machine are in `src/contracts/rpc.ts` and `src/contracts/host.ts`.

## Settings outside the screens

| Name | Values | Effect |
|---|---|---|
| `GRAPH_ORCHESTRATOR_LOG_LEVEL` | `debug`, `info`, `warn`, `error` | Overrides `LOG_LEVEL`. In production the default is `info` |
| `GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST` | `1` or `0` | Whether `hostId: "local"` may work inside the server process. On by default in tests only |

Settings hold only names of `bb env-catalog` entries, never keys. The log hides passwords by the name of a field and by their form.

## Other people's work in it

`skills/graph-project-setup/references/aif/` holds three skills of [AI Factory](https://github.com/lee-to/ai-factory) (MIT) unchanged.

## Documents

- [Decisions](docs/adr/README.md): why it is built this way. [Changelog](CHANGELOG.md): what a release changed and which incident led to it.
- [AGENTS.md](AGENTS.md): the map for people and agents who change this code. [Architecture](.ai-factory/ARCHITECTURE.md): the borders between its parts.
- [Memory and PM room](docs/m2-m3-memory-hub-and-pm-room.md), [night review of skills](docs/m7-sleep-distiller.md): the plans of these modules, not today's state in every detail.
- Research behind the first design, in Russian: [blueprint](docs/pm-orchestrator-architecture.md), [vision](docs/vision.md), [talks](docs/ai-engineer-20-talks-research.md). `reference/` holds other people's code, only for reading.

## Check

```bash
npm run typecheck && npm test && npm run build   # npm test also runs the linter
test-bench .                                     # before a release: the pushed commit on a clean Mac (`.test-bench.json`); add "--targets linux,macos,windows" for all three
```
