# Graph Orchestrator v2 for BB (`bb-plugin-graph-orchestrator`)

## Vision

A lean BB plugin focused strictly on stable, fast programming: turn an owner's request into delivered code through 4 direct steps — short plan (1–3 coarse slices), sequential fast coder in an isolated working copy with automatic checks and warm build-fix, 1 independent cross-model reviewer (strictly up to 2 repair rounds), and Git delivery with 1 short lesson.

## Tech Stack

- **Platform:** BB plugin SDK (`server.ts`, `host.ts`, `app.tsx`), Node.js. Stock BB `0.52.0` works out of the box; `VKirill/bb` extras are feature-detected in `core-bridge`.
- **Language & Checks:** TypeScript strict, Zod (`z.strictObject`), ESLint (`--max-warnings 0`), Vitest, `fast-check`. Versions are in `package.json`.
- **Storage:** SQLite through BB on the hub (frozen 121 v1 statements + `v2_runs`, `v2_stages`, `v2_lessons`); `.orchestrator/lessons.md` atomic mirror in the project folder.
- **Screens:** React with BB components, in Russian.

## Core Capabilities

1. **4-Step Coding Runs:** `1–3` coarse slices executed strictly sequentially in 1 isolated worktree, with `Stage-0` build/test/lint/secret checks and warm build-fix (isolated from review budget).
2. **Independent Review & Anti-Loop Gate:** 1 cross-model reviewer (`<= 2` repair rounds: Round 1 sequential warm author repair, Round 2 single `fixer-strong` pass, then hard `awaiting_human` stop). Program-enforced owner gate prevents autonomous restarts or `continue` loops.
3. **3-OS Plumbing:** Worktree isolation, shell-free `Stage-0` checks, secret scanning, and Git commit/PR/merge delivery across Linux, macOS, and Windows.
4. **Dual Lesson Storage:** After confirmed delivery of a run with repaired defects, records 1 secret-redacted lesson in `v2_lessons` SQLite, mirrors it to `.orchestrator/lessons.md`, and includes it in the PM delivery notice for optional `hindsight_retain`.

## Non-Functional Requirements

- **Nothing foreign is touched:** The owner's working folder, branch, and uncommitted files are never overwritten.
- **No secret leaves the machine:** Redaction applies to logs, lessons, and commits.
- **Cross-OS verified:** Linux, macOS, and Windows pass the same suite via `test-bench`.
- `reference/` is a read-only archive: never import, build, lint, or test it.

## Architecture

See `.ai-factory/ARCHITECTURE.md` and `docs/adr/ADR-038-v2-lean-programming-orchestrator.md`.
