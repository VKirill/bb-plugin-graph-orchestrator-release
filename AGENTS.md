<!-- Verified 2026-12-23 against v1.20.0. -->
# AGENTS.md

> Map of this project for AI agents. When it and the code disagree, the code is right: say so in your report. Change this file only with the owner's consent.

## Project Overview

Graph Orchestrator is a BB plugin that takes an owner's request to delivered code: plan, coders in the run's own copy of the project, checks by program, independent reviewers, delivery. It serves any project on Linux, macOS and Windows.

The owner is not a programmer. Chat replies and new screen texts are in Russian; code, comments, commits and documents are in English.

## Tech Stack

- **Language:** TypeScript, strict
- **Platform:** BB plugin SDK. Stock BB 0.52.0 must keep working; extras of the VK build are optional
- **Data checks:** Zod
- **Database:** SQLite through BB
- **Screens:** React with BB components
- **Tests:** Vitest, ESLint. Versions are in `package.json`

## Project Structure

```text
bb-plugin-graph-orchestrator/
├── src/
│   ├── contracts/             # calls between hub, project machine and browser, as Zod schemas
│   ├── shared/                # what every layer uses: hiding secrets, the logger, reading notes of AI Factory
│   └── modules/
│       ├── execution-pool/    # a run from start to delivery: stages, cards, own copy, checks, git
│       ├── pm-room/           # talk with the owner, project setup, settings, cards in chat
│       ├── memory-hub/        # project notes, lessons and their search
│       ├── night-reviewer/    # nightly choice of lessons from finished runs
│       └── core-bridge/       # what the VK build of BB can do beyond stock BB
├── tests/                     # Vitest, one flat folder
├── docs/adr/                  # why it is built this way
├── skills/                    # graph-project-setup, the setup of a project; references/aif is AI Factory's and stays unchanged
├── reference/                 # other people's code, only for reading: never import it
└── .orchestrator/             # what the plugin keeps about this project: notes and run records
```

Inside a module calls only go down: `handlers -> services -> repositories -> models`. `models/` decides and does no input or output of its own; `repositories/` reads and writes; `ui/` runs in the browser. Other modules are imported only through their `index.ts`, on the project machine through `server/host.ts`.

## Key Entry Points

| File | Purpose |
|---|---|
| `server.ts` | On the BB hub: the database and agents; reaches a project only through host clients |
| `host.ts` | On the machine that holds the project: files, git, processes; never the database |
| `app.tsx` | In the browser: the BB SDK and the typed calls |
| `src/contracts/rpc.ts`, `src/contracts/host.ts` | Every call browser → hub and hub → machine |
| `src/modules/execution-pool/models/handoff-state-machine.ts` | What a run does next |
| `src/modules/execution-pool/models/route-plan.ts` | Which stages a request needs |
| `src/modules/execution-pool/models/stage-instructions.ts` | What every stage is told |
| `src/modules/execution-pool/models/handoff-prompts.ts` | How the task of an agent is put together |
| `src/contracts/stage-result-schemas.ts` | The form in which agents hand in results |
| `src/modules/execution-pool/server/services/handoff-driver-service.ts` | Carries the decisions out |
| `src/modules/execution-pool/server/services/run-workspace-service.ts` | The run's own copy of the project |
| `src/modules/execution-pool/server/services/git-delivery-service.ts` | Delivery |

The three files at the top only wire things together; new logic goes into a module.

## Commands

```bash
npx vitest run tests/<file>.test.ts              # while working
npm run test:changed                             # after an edit: only the tests it can touch; with "-- <whole commit hash>" everything since it
npm run typecheck && npm test && npm run build   # before a commit; npm test also runs the linter
test-bench .                                     # before a release: the pushed commit on clean Linux, macOS, Windows
```

## Documentation

| Document | Path | Open it when |
|---|---|---|
| Decisions | `docs/adr/README.md` | You ask why it is built this way, or change routes, stages, checks or storage |
| Changelog | `CHANGELOG.md` | You look for the release or incident behind a change |
| README | `README.md` | You need the list of features |
| Screens | `../docs/DESIGN.md` | You change anything the owner sees |
| Rules of all BB plugins | `../AGENTS.md` | You release, install or add a plugin |

`docs/m2-m3-…` and `docs/m7-…` are the plans of the first modules, not today's state.

## AI Context Files

| File | Purpose |
|---|---|
| `.orchestrator/wiki/PRODUCT-MAP.md` | The goal and what the product will not do |
| `.orchestrator/runs/` | One record per delivered run: the request, the findings, why it was built this way |
| `.ai-factory/ARCHITECTURE.md` | Borders between modules in detail |

## Agent Rules

**Where a change goes**

- **A new action on the project's machine:** contract in `src/contracts/host.ts`, code in the module's `*-host-repo.ts`, its handler, its client. Test it through the client too: local tests can skip the real path.
- **A new database field:** for runs and their stages, the column check in `ensureDb()` of `handoff-sqlite-repo.ts`; elsewhere a new statement at the very end of `ALL_MIGRATION_STATEMENTS` in `server.ts`. Never edit or reorder the old ones.
- **A new setting:** also the code that reads it.
- **Something only a newer BB or the VK build has:** detect it, in `core-bridge` for the VK build, and keep the stock path working.

**How code is written here**

- Check data with Zod where it enters: call, database, file, agent's answer. Our own shapes are `z.strictObject`. After that, trust the types.
- Expected trouble on a machine comes back as a value with a sentence that says what to do, not as an exception.
- An agent's result comes through the form. Its text is read only when there is no form; do not add patterns to that reading.
- Cut a long text at a whole sentence, and never cut what the reader must act on.

**Mistakes made here more than once**

- **Wrong folder or machine.** A run works on its own host and in its own copy. If either cannot be found, wait or refuse; never take the shared folder or whichever machine is connected.
- **Undoing git.** Index, HEAD and tracking refs are shared with the owner and other runs. Check before a git step, never undo one afterwards.
- **No answer taken for an answer.** A step that timed out, was cut short or said nothing is neither a pass nor a defect in the code. Give it its own result.
- **A limit that exists only in words.** It counts when BB applies it. Claude Code, Codex and others have different tools, so try a changed limit or prompt on each of them.
- **A wait nobody ends.** A stored wait, retry or owner stop needs the place that clears it. Test what follows `continue`, `advance` and a restart.
- **Tests that wait for a time.** Wait for the event. A test that fails only under load may show a real defect: find the cause before raising a limit.

**Never**

- Write keys or passwords anywhere in the repository. Name the entry of `bb env-catalog`.
- Touch `.bb/chats`, or files another person or agent left uncommitted.
- Install the live plugin from a local folder. Live BB takes releases from GitHub only.

**Tests, commits and records**

- A fixed bug gets a test that fails without the fix. A decision is tested as a pure function with a table; git costs 5 ms a call on macOS and 30 on Windows, so a test starts it only when git itself is the question. Tests that need git use real git in a folder from `mkdtempSync(path.join(os.tmpdir(), "go-"))`.
- Commit as `type(module): what is different now`. One change, one commit; do not squash a release into one.
- The same commit adds the entry in `CHANGELOG.md` with the reason behind it. A change of routes, stages, checks, storage or independence of agents also needs a record in `docs/adr/`; when a fix makes an existing record wrong, correct the record too.
- Why a line is as it is: `git blame`, then the run or `ADR-…` the commit names; if it names none, search `docs/adr/` and `CHANGELOG.md`.
