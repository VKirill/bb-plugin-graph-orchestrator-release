# Architecture: Structured Modules (Technical Layers) — v2

## Overview

`bb-plugin-graph-orchestrator` v2 is a three-runtime BB plugin (`server.ts` on the BB hub, `host.ts` on the project machine, `app.tsx` in the browser) organized into **3 Structured Modules (Technical Layers)**: `execution-pool`, `pm-room`, and `core-bridge`. Each domain owns its pure zero-I/O models, Style 1 feature services and handlers, persistence/host repositories, and React UI behind explicit barrel entry points enforced by ESLint (`eslint.config.js`).

## Three Programs & Domain Modules

| Entry File | Runs On | Owns | Never |
|---|---|---|---|
| `server.ts` | BB hub | Thin composition root: frozen 121 + v2 SQLite migrations, service wiring, role policies, events, RPC/tools/CLI | Reads/writes project files or holds inline domain orchestration |
| `host.ts` | Project machine | Host RPC registration for files, git, local checks, processes, `.orchestrator/lessons.md` | Opens SQLite or imports hub `server/index` |
| `app.tsx` | Browser | React screens: nav panel, thread sidebar, composer toggle, `::graph-orch` card, settings section | Imports `node:*` or anything under `server/` |

All cross-runtime calls go strictly through Zod contracts in `src/contracts/rpc.ts` (browser ↔ hub) and `src/contracts/host.ts` (hub ↔ project machine).

| Module | Responsibility |
|---|---|
| `execution-pool` | Lean 4-step coding run: pure zero-I/O `models/v2/` (`v2-state-machine`, `v2-slices`, `v2-prompts`, `v2-result-form`, `v2-owner-gate`), Style 1 `v2-driver`, `v2-lessons`, `run-stage0` services, Style 1 `v2-tools`/`v2-rpc`/`v2-cli`/`v2-lessons` handlers, isolated worktrees (`run-workspace-service`), and Git delivery (`git-delivery-service`, `release-service`) |
| `pm-room` | Tolerant v1→v2 global & per-section settings (`settings-service`, `settings-kv-repo`, `model-choice-service`, `section-service`), composer on/off toggle, `::graph-orch` chat card (with legacy v1.x archive stub), runs/lessons sidebars, and main page |
| `core-bridge` | BB runtime abstraction: thread spawn/continue/inspection, token usage aggregation, session policies (isolating unrelated child threads with `{ tools: [], skills: [] }`), KV storage, and runtime-detected `VKirill/bb` extras with stock BB `0.52.0` fallbacks |

`src/contracts/` holds shared Zod `z.strictObject` schemas (`v2-schemas.ts`, `rpc.ts`, `host.ts`, `pm-schemas.ts`, `run-workspace-schemas.ts`). `src/shared/` holds technical cross-cutting utilities (`earlier-tables.ts` freezing the 121 shipped migrations + v2 tables, `logger.ts`, `redaction.ts`, `model-maker.ts`, `sections.ts`, `replace-file.ts`).

### v2 Run Lifecycle (ADR-038)

```text
request → (1) short plan (1–3 coarse slices, acyclic, no plan_critic)
        → (2) sequential coder in 1 isolated worktree + Stage-0 checks + warm build-fix (budget isolated from review)
        → (3) 1 independent cross-model critic (<= 2 repair rounds: Round 1 sequential warm author repair, Round 2 single fixer-strong pass, then hard awaiting_human)
        → (4) Git delivery + 1 short lesson (v2_lessons SQLite + .orchestrator/lessons.md + PM hindsight_retain notice)
```

## Dependency Rules

1. **Strict downward flow inside every module:** `handlers → services → repositories → models` (enforced by `eslint.config.js`). Upward imports and handler-to-repository skipping are forbidden.
2. **Pure domain models:** `models/` (and `models/v2/`) performs zero filesystem, process, SQLite, network, BB SDK runtime, or logger I/O; decisions return structured `traces` that services emit.
3. **Cross-module isolation via barrels only:** Modules import other modules exclusively through `@/src/modules/<mod>`, `/server`, `/server/host`, or `/ui`.
4. **No lateral feature imports (Style 1):** Sibling `[feature-name]/` folders under `handlers/` or `services/` share internal contracts strictly through `server/_shared/`.
5. **Three-runtime bundle isolation:** `host.ts` never imports SQLite/hub code; `app.tsx`/`ui/` never imports `node:*` or `server/`.
6. **Append-only SQLite migrations:** Statements 1–121 are frozen verbatim in `src/shared/earlier-tables.ts` (SHA-256 verified in `tests/migrations-stay.test.ts`); new v2 statements are appended only at the end of `V2_MIGRATION_STATEMENTS`.
7. **Quarantined archive:** `reference/` is never imported, built, linted, or tested.
