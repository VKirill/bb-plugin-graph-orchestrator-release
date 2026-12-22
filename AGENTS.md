<!-- bb-project-folders:agents:start -->
# Graph Orchestrator for BB (`bb-plugin-graph-orchestrator`)

Follow the `~/workspace/getbb-service` workspace standards. Keep all system documents (`AGENTS.md`, `README.md`, `.ai-factory/*.md`, code comments) in English and operator chat replies in Russian. Before making edits, read `.ai-factory/DESCRIPTION.md`, `.ai-factory/ARCHITECTURE.md`, `.ai-factory/ROADMAP.md`, and `.ai-factory/rules/base.md`. Drive work through the local `.agents/skills/aif-*` / `.claude/skills/aif-*` AI Factory workflows.

- `server.ts`, `host.ts`, and `app.tsx` are thin composition roots wiring BB `0.52.0+` (`@get-bb/plugin-sdk@0.6.255`) to `src/modules/` (**Structured Modules**: `handlers -> services -> repositories -> models`, plus `ui/`).
- `reference/sma/` and `reference/sma-analysis/` are strictly read-only reference archives. Never import from, modify, or include `reference/**` in `tsconfig.json`, `vitest`, `eslint`, or plugin build artifacts.
- Feature-detect optional `VKirill/bb` (`vk/experimental`) hooks inside `src/modules/core-bridge/` and preserve working stock-BB `0.52.0` fallbacks so clean-slate `test-bench` passes on Linux (`ovh-ci`), macOS (`mini-ci`), and Windows (`win-ci`).
- Store credentials only in `bb env-catalog` or BB plugin secrets (reference only secret names). Run `npm run typecheck`, `npm test`, and `npm run build` before pushing. Live BB installs are GitHub-only.
- **Changelog & ADR Discipline (mandatory):** Every behavioral change, bug fix, or release MUST update `CHANGELOG.md` (recording what changed, why / what incident triggered it, and which talks or sources informed it) and add/update an ADR in `docs/adr/` whenever routing, state-machine, review/verification, storage, or autonomy policy changes.
- BB owns `.bb/chats`; never edit or commit chat history.
<!-- bb-project-folders:agents:end -->

## Project Structure

| Entry / Folder | Responsibility |
|---|---|
| `server.ts` | BB hub server entry (`BbPluginApi`): wires typed RPC, agent tools, schedules, and optional `vk` session/lifecycle hooks. |
| `host.ts` | BB enrolled host worker (`experimental_defineHostEntry`): isolated filesystem, worktree, scratch-merge, and `Zero-Leak` process runner. |
| `app.tsx` | BB React UI (`definePluginApp`): `Graph Orchestrator` panel, route status, and 3-lane `Evidence Card` review UI. |
| `src/contracts/` | Shared Zod RPC and host contracts (`server <-> app`, `server <-> host`). |
| `src/modules/` | `core-bridge`, `dag-engine`, `memory-hub`, `pm-room`, `spec-planner`, `execution-pool`, `review-gate`. |
| `docs/` | Target architecture blueprint and 20-talk `@aiDotEngineer` research dossier. |
| `reference/` | Quarantined read-only `sma-framework/sma` snapshot (`53cc3cb`) and scout analyses. |

## Graph Orchestrator Wiki

Read on demand: `.orchestrator/wiki/RULES.md` (standing rules), `PRODUCT-MAP.md` (goal, No-Gos), `ARCHITECTURE.md` (module map), `ROADMAP.md` (milestones), `IN-FLIGHT.md` (active work). Engineering ADRs stay in `docs/adr/`.
