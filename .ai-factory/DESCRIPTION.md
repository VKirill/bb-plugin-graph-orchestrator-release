# Graph Orchestrator for BB (`bb-plugin-graph-orchestrator`)

## Vision

A BB plugin that takes an owner's request to delivered code: plan, coders in the run's own copy of the project, checks by program, independent reviewers, delivery. The owner is no programmer. He decides what is wanted and what may be risked; everything else is decided and repaired without him.

## Tech Stack

- **Platform:** BB plugin SDK (`server.ts`, `host.ts`, `app.tsx`), Node.js. Stock BB 0.52.0 must keep working; extras of the `VKirill/bb` build are detected and optional
- **Language and checks:** TypeScript strict, Zod, ESLint, Vitest, `fast-check`. Versions are in `package.json`
- **Storage:** SQLite through BB on the hub; Markdown under `.orchestrator/` in the projects
- **Screens:** React with BB components, in Russian, by `../docs/DESIGN.md`

## Core Capabilities

1. **Runs:** four kinds (`feature`, `fix`, `docs`, `research`) chosen by the files and the risk of a request; cards that are coded, reviewed and repaired side by side; bounded repairs; questions to the owner; delivery by commit, pull request or merge.
2. **Independence:** the reader of code is a model of another company than its writer and works in a folder of its own; what the owner accepted with open findings stays accepted.
3. **PM room:** setup and passport of a project, proposals with variants, approvals, settings, cards in the chat.
4. **Memory:** project notes, episodes and dead ends across projects, given to agents in small parts, as data and without passwords.
5. **Learning:** the night review offers lessons with the earliest stage that prevents a mistake; trust grows with clean runs and is lost by a revert.

## Non-Functional Requirements

- **It goes on by itself.** A lost machine, an overloaded model, a restart or a silent agent is no reason to stop or to ask the owner.
- **Nothing foreign is touched.** The owner's folder, branch, uncommitted files and pages are read or left alone.
- **No secret leaves the machine** in logs, notes, commits or questions to a model.
- **Linux, macOS and Windows** pass the same tests before a release.
- `reference/` is a read-only archive: never import, build, lint or test it.

Until v1.17.0 the plugin also held an earlier pipeline that was driven by hand. See ADR-024.

## Architecture

See `.ai-factory/ARCHITECTURE.md` for detailed architecture guidelines, module boundaries, dependency rules, and migration instructions.

Pattern: Structured Modules (Technical Layers)
