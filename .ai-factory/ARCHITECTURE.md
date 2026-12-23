# Architecture (`bb-plugin-graph-orchestrator`)

## Pattern: Structured Modules (Technical Layer)

Three programs share this repository. Their entry files only wire things together:

| File | Runs | Owns | Never |
|---|---|---|---|
| `server.ts` | On the BB hub | The database, agents, schedules, all decisions | Reads or writes files of a project |
| `host.ts` | On the machine that holds the project | Files, git, processes | Opens the database |
| `app.tsx` | In the browser | Screens | Imports `node:*` or anything below `server/` |

They talk through Zod contracts only: `src/contracts/rpc.ts` (browser → hub) and `src/contracts/host.ts` (hub → machine).

## Modules

| Module | Responsibility |
|---|---|
| `execution-pool` | A run from start to delivery. `models/` decides what comes next (`handoff-state-machine.ts` and `handoff/*`), `server/services/handoff-driver/*` carries it out |
| `pm-room` | Talk with the owner: setup, passport, proposals, approvals, settings, main page, side panel, cards in the chat |
| `memory-hub` | Project notes, episodes, search, the training of skills, the digest of the owner's corrections |
| `night-reviewer` | Nightly choice of lessons from finished runs |
| `core-bridge` | What BB can do: start and look at chats, roles and limits, settings storage, what only the VK build has |

`src/shared/` holds what every module needs once: the logger, the rules for secrets, replacing a file, paths of a project, the makers of models, and the tables of the removed pipeline.

## Rules

1. **Calls go down:** `handlers → services → repositories → models`. `models/` decides and does no input or output of its own; `repositories/` reads and writes.
2. **Other modules only through their entry files:** `<module>/index.ts`, `server/index.ts`, `server/host.ts`, `ui/index.ts`. Code for the project machine takes `server/host.ts`: the others would pull SQLite into the host bundle. The linter enforces both.
3. **The planner is pure.** It gets a run with its records and returns actions; the driver does them one after another per run and can repeat them after a restart. Every start of an agent is written down before it happens.
4. **Whoever decides asks one place.** ADR-023 lists the questions and where each is answered.
5. **Tables only grow.** BB keeps a fingerprint of every statement, so a shipped one is never edited, moved or removed; `tests/migrations-stay.test.ts` holds them. New columns of runs and stages are added by `ensureDb()` of `handoff-sqlite-repo.ts`.
6. **Extras of the VK build are detected** in `core-bridge` and always have a stock path. What BB does not enforce is called advice, not a limit.
7. **Commands run without a shell,** with a list of arguments, a time limit that ends the whole process group, bounded output, and an environment of only the names in `models/worker-env.ts`.
8. **Files of a project are written only in known places:** the run's own copy, and `.orchestrator/` in the owner's folder. Paths out of the project, through links or with `..` are refused.

## Where a run lives

```text
request → route plan → [research] → [architect → critic] → coders in waves
        → checks by program ─┬→ reviewers (in their own folder) → judge → delivery → live check
                             └→ repair of a card by its author, a stronger model or an architect → checks again
```

A stop for the owner keeps the stage, the question and what "go on" means there (`models/handoff/owner-goes-on.ts`). The same table decides what the buttons say (`pm-room/ui/run-controls.ts`).
