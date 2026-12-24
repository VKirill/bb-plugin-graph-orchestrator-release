# Architecture: Structured Modules (Technical Layers)

## Overview

`bb-plugin-graph-orchestrator` is a three-runtime BB plugin (`server.ts` on the BB hub, `host.ts` on the project machine, `app.tsx` in the browser) organized as **Structured Modules (Technical Layers)**. Each business domain owns its pure domain models, application services, persistence/host repositories, and UI screens behind explicit barrel entry points enforced by ESLint (`eslint.config.js`).

This architecture gives strong module isolation, pure deterministic state-machine testing (`Vitest` + `fast-check`), and safe bundle separation across hub/host/browser without the heavy port/adapter boilerplate of full Explicit/Hexagonal Architecture. For new work, use cases follow **Style 1 — Feature Subfolders** under **Strict alignment policy** with logical quarantine of pre-existing non-conforming files (no files moved or renamed automatically).

## Decision Rationale

- **Pattern/variant:** Structured Modules (Technical Layers)
- **Codebase classification:** Existing (discrepancies)
- **Project type:** BB `0.52.0+` autonomous coding orchestrator plugin supporting multi-agent runs, parallel big plans, project setup, federated memory, and nightly learning across Linux, macOS, and Windows (from `.ai-factory/DESCRIPTION.md`)
- **Tech stack:** TypeScript (strict), Node.js, BB Plugin SDK (`@get-bb/plugin-sdk`), Zod, SQLite (`better-sqlite3` via BB on hub), React with BB UI components, ESLint, Vitest, `fast-check`
- **Key factor:** Six cohesive business domains (`execution-pool`, `big-plan`, `pm-room`, `memory-hub`, `night-reviewer`, `core-bridge`) split across three runtime bundles with strict Zod contracts and linter-enforced module boundaries
- **Action organization:** Style 1 — Feature Subfolders (each new use case lives in its own `[feature-name]/` folder across handlers and services, with `_shared/` for module-local shared schemas/DTOs; existing Style 2 multi-action files stay logically quarantined until touched)
- **Alignment policy:** Strict (logical legacy quarantine)

## Three Programs & Domain Modules

Three thin entry points wire the repository into separate runtime bundles:

| Entry File | Runs On | Owns | Never |
|---|---|---|---|
| `server.ts` | BB hub | Composition root: SQLite wiring, agents, schedules, hub RPC/tools/CLI registration | Reads/writes project files or holds inline domain orchestration |
| `host.ts` | Project machine | Host RPC registration for files, git, local checks, processes | Opens SQLite or imports hub `server/index` |
| `app.tsx` | Browser | React screens, chat cards, sidebar panels, settings tabs | Imports `node:*` or anything under `server/` |

All cross-runtime calls go strictly through Zod contracts in `src/contracts/rpc.ts` (browser ↔ hub) and `src/contracts/host.ts` (hub ↔ project machine).

| Module | Responsibility |
|---|---|
| `execution-pool` | End-to-end coding run: auto-triage, route plan, pure state machine (`models/handoff-state-machine.ts`, `models/handoff/*`), driver execution (`server/services/handoff-driver/*`), fast coder self-check (`fast-self-check-service.ts`), parallel Stage-0 checks, worktree isolation, and git delivery |
| `big-plan` | Multi-part product execution: up to 3 independent build parts concurrently with `ownsPaths` overlap guard, CAS merge retries on a plan branch, owner/outside parts, and direct whole-product verification |
| `pm-room` | Owner dialogue and project management: setup (`graph-project-setup`), project passport/card, discovery proposals, approvals, section/global settings, model-choice defaults, main page, side panel, and chat cards |
| `memory-hub` | Federated SQLite + FTS5 episodes/dead-ends, project `.orchestrator/` notes, skill distillation, and owner correction digests |
| `night-reviewer` | Nightly review of finished runs producing stage-earliest prevention lessons for owner approval |
| `core-bridge` | BB runtime abstraction: thread spawn/inspection/continuation, token usage aggregation, session policies, KV storage, and runtime-detected `VKirill/bb` extras with stock BB `0.52.0` fallbacks |

`src/contracts/` holds shared Zod schemas and limits; `src/shared/` holds strictly technical cross-cutting utilities (structured logger, secret redaction, atomic file replace, project path containment, model-maker detection).

### Current Run Lifecycle (ADR-037)

```text
request → auto-triage & route plan → [research] → [architect → (risky/long) plan critic]
        → coders in waves (with fast host self-check before pass)
        → parallel Stage-0 checks ─┬→ single cross-model reviewer (in own reading copy) ─┬→ delivery → live check
                                   │                                                     └→ bounded repair (warm author → cross-model fixer-strong → [multi-card recovery architect]) → incremental diff re-review
                                   └→ earned quick-loop direct delivery (low-risk fix)
```

- New runs use **one independent cross-model reviewer** (`code-critic`), with no `merge_judge`, no `c1..c4` closing rounds, and no `setAside` file-stripping cascades (historical SQLite/Zod rows remain readable).
- Owner stops record the stage, question, and continuation semantics in `models/handoff/owner-goes-on.ts`, kept in strict lockstep with UI buttons in `pm-room/ui/run-controls.ts`.

## Folder Structure

Canonical target layout for **Structured Modules (Technical Layers)** with **Style 1 — Feature Subfolders** (TypeScript `kebab-case` conventions):

```text
bb-plugin-graph-orchestrator/
├── server.ts                                           # Hub composition root (wiring only)
├── host.ts                                             # Project-machine composition root (wiring only)
├── app.tsx                                             # Browser composition root (wiring only)
├── src/
│   ├── contracts/                                      # Shared Zod wire & domain contracts (rpc.ts, host.ts, *-schemas.ts)
│   ├── shared/                                         # Pure technical cross-cutting utilities (logger, redaction, model-maker)
│   └── modules/
│       └── <module-name>/                              # e.g., execution-pool, big-plan, pm-room, memory-hub, night-reviewer, core-bridge
│           ├── index.ts                                # Public barrel for models & pure helpers
│           ├── models/                                 # Pure domain logic, state machines, invariants (zero I/O)
│           │   └── <domain-concept>.ts
│           ├── server/
│           │   ├── index.ts                            # Public barrel for hub services, handlers, migrations
│           │   ├── host.ts                             # Public barrel for project-machine handlers/repos (SQLite-free)
│           │   ├── _shared/                            # Module-local shared DTOs/schemas preventing lateral feature imports
│           │   ├── handlers/                           # Inbound delivery (RPC, tools, CLI, host RPC) — Style 1 Feature Subfolders
│           │   │   └── <feature-name>/
│           │   │       ├── <feature-name>.handler.ts   # Transport validation & delegation to service
│           │   │       └── <feature-name>.dto.ts
│           │   ├── services/                           # Application services (orchestration) — Style 1 Feature Subfolders
│           │   │   └── <feature-name>/
│           │   │       ├── <feature-name>.service.ts   # Coordinates models, repositories, and side effects/logging
│           │   │       └── <feature-name>.dto.ts
│           │   └── repositories/                       # Persistence (SQLite) & host/external I/O adapters
│           │       ├── <entity>-sqlite-repo.ts
│           │       └── <capability>-host-repo.ts
│           └── ui/
│               ├── index.ts                            # Public barrel for React UI surfaces
│               ├── _shared/                            # Cross-panel UI components for this module
│               └── <feature-name>/
│                   └── <feature-name>.view.tsx
└── reference/                                          # Quarantined read-only archive (never imported, built, linted, or tested)
```

> **Frozen Legacy Paths (Logical Quarantine Only — Not Moved):** Existing Style 2 unified files (`src/modules/*/server/handlers/*-{rpc,tools,cli,host}.ts`, `src/modules/*/server/services/*-service.ts`, `src/modules/execution-pool/server/services/handoff-driver/*.ts`), inline Stage-0 wiring in `server.ts`, and `createLogger` calls in `src/modules/execution-pool/models/handoff/*.ts` remain frozen in place; see **Legacy vs New Code Policy** below.

## Dependency Rules

1. **Strict downward flow inside every module:** `handlers → services → repositories → models` (enforced by `eslint.config.js`). Upward imports are forbidden.
2. **No layer skipping:** Handlers (RPC, tools, CLI, host RPC) must delegate to `services/` and never import `repositories/` directly.
3. **Pure domain models:** `models/` decides and performs zero filesystem, process, SQLite, network, BB SDK runtime, or logging I/O. Models return structured decision/diagnostic data so calling services emit logs and side effects.
4. **Cross-module isolation via barrels only:** Modules may import other modules exclusively through `@/src/modules/<mod>`, `/server`, `/server/host`, or `/ui` (enforced by `eslint.config.js`). Deep imports into another module's internals are forbidden.
5. **No lateral feature imports (Style 1):** Sibling `[feature-name]/` folders under `handlers/` or `services/` must never import from one another; place shared module-internal DTOs or schemas in `server/_shared/` (or `ui/_shared/`).
6. **Three-runtime bundle isolation:**
   - `host.ts` and `src/modules/*/server/host.ts` must never import hub `server/index`, `better-sqlite3`, or `*-sqlite-repo.ts`.
   - `app.tsx` and `src/modules/*/ui/**` must never import `node:*`, `fs`, `child_process`, `better-sqlite3`, or `**/server/**`.
7. **Database table & migration ownership:** Each module strictly owns its SQLite tables. Cross-module SQL `JOIN`s are forbidden; correlate across modules by ID through public service APIs. Shipped SQL statements are append-only (fingerprinted in `tests/migrations-stay.test.ts`; run/stage column additions live in `ensureDb()` of `handoff-sqlite-repo.ts`).
8. **Quarantined archive:** `reference/` must never be imported anywhere (`eslint.config.js`).

## Layer/Module Communication

- **Browser ↔ Hub:** Typed Zod RPC contracts (`src/contracts/rpc.ts`) dispatched via `bb.rpc`; UI receives compact realtime updates without full-payload polling.
- **Hub ↔ Project Machine:** Typed Zod host contracts (`src/contracts/host.ts`) called through `*-host-client-repo.ts`; expected machine failures return typed values with actionable messages rather than raw exceptions.
- **Pure Planner ↔ Stateful Driver:** `models/handoff-state-machine.ts` receives immutable pipeline + thread snapshots and returns `HandoffPlannerAction[]`; `server/services/handoff-driver/*` journals pending spawns before calling BB and replays safely after restarts.
- **Hub Cross-Module Wiring:** `server.ts` wires module services together via explicit constructor/factory dependency interfaces (`ConnectedHandoffDriverDeps`, `BigPlanServiceDeps`, etc.), never through global mutable singletons.

## Key Principles

1. **Validate once at every trust boundary:** Check all RPC inputs, host payloads, SQLite rows, disk files, and agent result forms with `z.strictObject` schemas in `src/contracts/`; trust TypeScript types internally afterward.
2. **Single source of truth for decisions:** Each question (stage access, owner-stop controls, model independence, check discovery) is answered in one module (`ADR-023`).
3. **Stock BB `0.52.0` compatibility:** Feature-detect `VKirill/bb` extras strictly inside `core-bridge` and always keep a working stock BB path.
4. **Shell-free, contained host execution:** Run project commands with explicit `argv` arrays (never a shell), process-group timeouts, bounded output, and allowlisted environment variables (`models/worker-env.ts`). Write only inside the run's own working copy or `.orchestrator/`.
5. **Fast empirical tests:** Test pure decision logic via table-driven unit tests and `fast-check` invariants; spawn real `git` only in isolated `mkdtempSync(path.join(os.tmpdir(), "go-"))` directories.

## Legacy vs New Code Policy

### Target Architecture
All new modules, features, and refactored use cases must strictly follow **Structured Modules (Technical Layers)** with **Style 1 — Feature Subfolders**, pure zero-I/O `models/`, zero handler-to-repository skipping, and thin wiring-only entry points (`server.ts`, `host.ts`, `app.tsx`).

### New Features
- Create dedicated `[feature-name]/` folders inside `server/handlers/` and `server/services/` (and `ui/` when adding screens) for every new use case, placing feature-specific DTOs beside the handler/service and shared schemas in `_shared/`.
- Never add new inline orchestration logic to `server.ts`, never import a repository directly inside a handler, and never import `createLogger` inside `models/`.

### Logical Legacy Quarantine
The following existing paths do not yet conform to the strict canonical rules or Style 1 layout and are **logically quarantined in place** (frozen as legacy boundaries — **no files are moved or renamed automatically**):

| Quarantined Path / Area | Discrepancy |
|---|---|
| `server.ts` (inline `runStage0Check` orchestration, ~lines 500–678) | Non-wiring Stage-0 check orchestration and review-change patching live inside the hub entry point instead of an `execution-pool` service |
| `src/modules/execution-pool/server/handlers/handoff-cli.ts` | CLI handler imports `AutonomyLedgerSqliteRepo` directly (layer skipping: `handlers → repositories`) |
| `src/modules/execution-pool/server/handlers/execution-host.ts`, `src/modules/pm-room/server/handlers/pm-host.ts`, `src/modules/memory-hub/server/handlers/memory-host.ts` | Host RPC handlers invoke `*-host-repo.ts` directly without an intermediate host service layer |
| `src/modules/execution-pool/models/handoff/{card-repairs,infrastructure,owner-goes-on,owner-stops,planning-stages,repairs,review-stage,reviewers}.ts` | 8 domain model files call `createLogger` (`src/shared/logger`), introducing stderr side effects into `models/` |
| Existing Style 2 unified files across `src/modules/*/server/{handlers,services}/` (`*-rpc.ts`, `*-tools.ts`, `*-cli.ts`, `*-service.ts`, `handoff-driver/*.ts`) | Multiple use cases grouped in single files (Style 2) rather than per-use-case `[feature-name]/` subfolders (Style 1) |

### Legacy Isolation & Interoperability
- When new Style 1 feature services must call frozen legacy code, depend on a minimal typed port/facade interface (e.g., `AutonomyLedgerPort`, `RunWorkspacePort`) injected from the composition root or exported via the owning module's `server/index.ts` barrel.
- Never let frozen repository row shapes, raw SQLite handles, or legacy closing-round concepts leak into new feature DTOs or `models/`.

### Migration Instructions

| Existing Path (Quarantined) | Target Canonical Path | Required Wiring / Config Updates |
|---|---|---|
| `server.ts` (`runStage0Check` closure) | `src/modules/execution-pool/server/services/run-stage0/run-stage0.service.ts` | Export factory from `src/modules/execution-pool/server/index.ts`; wire dependencies in `server.ts` (mirroring `createFastCoderSelfCheck`) |
| `src/modules/execution-pool/server/handlers/handoff-cli.ts` (`autonomyLedgerRepo` direct call) | `src/modules/execution-pool/server/services/accepted-findings/accepted-findings.service.ts` + `server/handlers/accepted-findings/accepted-findings-cli.handler.ts` | Replace `autonomyLedgerRepo` dep in `HandoffCliDeps` with service facade; wire in `server.ts` |
| `src/modules/<mod>/server/handlers/*-host.ts` (direct repo calls) | `src/modules/<mod>/server/services/<capability>/<capability>-host.service.ts` + `server/handlers/<capability>/<capability>-host.handler.ts` | Keep host barrel `src/modules/<mod>/server/host.ts` SQLite-free; register handlers in `host.ts` |
| `src/modules/execution-pool/models/handoff/*.ts` (`createLogger` calls) | Return optional `traces?: PlannerTrace[]` alongside `HandoffPlannerAction[]` from pure models; emit logs in `src/modules/execution-pool/server/services/handoff-driver/planner-actions.ts` | Add `@/src/shared/logger` to `no-restricted-imports` for `src/modules/*/models/**/*.ts` in `eslint.config.js` once all 8 files are clean |
| `src/modules/<mod>/server/{handlers,services}/*-{rpc,tools,service}.ts` | `src/modules/<mod>/server/{handlers,services}/<feature-name>/` with module-level `server/_shared/` | Re-export public factories through `src/modules/<mod>/server/index.ts` without breaking RPC/tool/CLI contracts |

### Immediate Alignment Path & Opportunistic Migration

**Immediate alignment checklist (if aligning right away):**
1. Extract the inline `runStage0Check` orchestration out of `server.ts` into `src/modules/execution-pool/server/services/run-stage0/run-stage0.service.ts` and re-export it via `execution-pool/server/index.ts`.
2. Wrap `AutonomyLedgerSqliteRepo` calls used by `handoff-cli.ts` in a dedicated application service so handlers never import repositories.
3. Move `createLogger` diagnostics out of the 8 `models/handoff/*.ts` files into `handoff-driver` services (returning structured trace items from the pure planner) and tighten `eslint.config.js` to block logger imports in `models/`.
4. Verify `npm run typecheck && npm test && npm run build` stays green after each step; remove empty legacy directories only after verification.

**Opportunistic migration (default during feature delivery):**
- Leave frozen legacy files untouched during unrelated tasks. When a planned feature modifies a quarantined handler or service, extract the touched use case into its own `[feature-name]/` folder and isolate any remaining legacy calls behind a facade.

## Code Examples

### Example 1: Style 1 Feature Subfolder (`handlers → services → repositories → models`)

```ts
// src/modules/execution-pool/server/services/run-stage0/run-stage0.dto.ts
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import type { ReviewChange } from "@/src/contracts/run-workspace-schemas";

export interface RunStage0Input {
  pipeline: HandoffPipelineRecord;
  stageKey: string;
  round: number;
  committed?: boolean;
  onChangeReady?: (change: ReviewChange) => void;
}
```

```ts
// src/modules/execution-pool/server/services/run-stage0/run-stage0.service.ts
import { runStage0DeterministicChecks } from "../../../models/stage0-checks";
import type { StructuredLogger } from "@/src/shared/logger";
import type { RunStage0Input } from "./run-stage0.dto";

export interface RunStage0HostPort {
  inspectProjectChecks: (workspaceRoot: string, hostId: string) => Promise<{ checks: unknown[]; problem: string | null }>;
}

export function createRunStage0Service(deps: { host: RunStage0HostPort; logger: StructuredLogger }) {
  return async function executeRunStage0(input: RunStage0Input) {
    deps.logger.debug("stage0", "Starting Stage-0 checks", { pipelineId: input.pipeline.pipelineId, stageKey: input.stageKey });
    // Coordinates host repository calls and pure models/stage0-checks.ts; zero direct fs/SQLite imports here.
    void runStage0DeterministicChecks;
    return deps.host.inspectProjectChecks(input.pipeline.workspaceRoot ?? "", input.pipeline.hostId ?? "");
  };
}
```

### Example 2: Isolating a Frozen Legacy Repository Behind a Service Facade

```ts
// src/modules/execution-pool/server/services/accepted-findings/accepted-findings.service.ts
import type { FindingDecisionRecord } from "../../repositories/autonomy-ledger-sqlite-repo";

export interface AcceptedFindingsStorePort {
  listAcceptedFindings: (section: string) => readonly FindingDecisionRecord[];
  forgetAcceptedFinding: (section: string, number: string) => boolean;
}

export function createAcceptedFindingsService(store: AcceptedFindingsStorePort) {
  return {
    listForSection: (section: string): readonly FindingDecisionRecord[] => store.listAcceptedFindings(section),
    forgetForSection: (section: string, findingId: string): boolean => store.forgetAcceptedFinding(section, findingId),
  };
}
```

```ts
// src/modules/execution-pool/server/handlers/accepted-findings/accepted-findings-cli.handler.ts
import type { createAcceptedFindingsService } from "../../services/accepted-findings/accepted-findings.service";

export function createAcceptedFindingsCliHandler(service: ReturnType<typeof createAcceptedFindingsService>) {
  return {
    list: (section: string) => service.listForSection(section),
    forget: (section: string, findingId: string) => service.forgetForSection(section, findingId),
  };
}
```

## Anti-Patterns

- **Inline orchestration in entry points:** Putting multi-step Stage-0, delivery, or check-retry logic directly into `server.ts`, `host.ts`, or `app.tsx` instead of a module service.
- **Layer skipping (`handlers → repositories`):** Calling a `*-sqlite-repo.ts` or `*-host-repo.ts` directly from an RPC, tool, or CLI handler without a service boundary.
- **Side effects in `models/`:** Importing `fs`, `child_process`, SQLite, BB SDK runtime, or `createLogger` inside `src/modules/*/models/**`.
- **Cross-module deep imports or SQL backdoors:** Importing internal paths of another module (`@/src/modules/pm-room/server/services/...`) or joining tables owned by another module instead of using barrel exports and ID references.
- **Lateral imports between sibling feature folders:** Importing from `services/feature-a/` inside `services/feature-b/`; shared module-internal types belong in `server/_shared/`.
- **Bundle contamination:** Importing SQLite/hub code into `host.ts` (`server/host.ts`), importing `node:*` or `server/` into `app.tsx`/`ui/`, or importing anything from `reference/`.
- **Editing shipped migrations:** Modifying or reordering existing statements in `ALL_MIGRATION_STATEMENTS` instead of appending new ones or adding columns in `handoff-sqlite-repo.ts:ensureDb()`.
