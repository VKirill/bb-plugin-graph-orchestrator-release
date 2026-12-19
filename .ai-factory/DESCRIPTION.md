# Graph Orchestrator for BB (`bb-plugin-graph-orchestrator`)

## Vision

Native BB plugin (`BB >= 0.52.0`, `@get-bb/plugin-sdk@0.6.255`) providing an always-available cross-project AI Product Manager (`Read-Only` world model), a federated episodic/procedural Wiki-Graph memory hub (`<= 4 500` tokens per node), four right-sized execution routes (`feature | fix | docs | research` with `reroute`), and a deterministic wave DAG pipeline with `TDD Fail-First`, `24/7 Quota Watchdog`, cross-model 4-ray verification, noise suppression, and a 3-lane merge verdict.

## Tech Stack

- **Runtime & Platform:** BB `>= 0.52.0`, `@get-bb/plugin-sdk@0.6.255` (`server.ts`, `host.ts`, `app.tsx`), Node.js `>= 22` (`24.15` on `test-bench` across Linux, macOS, Windows)
- **Language & Validation:** TypeScript `5.7+` (`strict: true`), Zod `4.6+`, ESLint `10`
- **Persistence:** `better-sqlite3` (`>= 12`) for DAG state, wave barriers, artifact receipts, quota quarantine, and federated episode/entity edges; Git-versioned Markdown `.orchestrator/wiki/*.md` for project Wiki-Graphs
- **UI:** React `19`, native BB SDK components (`@get-bb/plugin-sdk/app`), styled per `../docs/DESIGN.md` and `../docs/design/pokecut-plugin.css`
- **Code Intelligence & Gates:** Optional HTTP/MCP grounding via `RepoWise (:7339)`, `GitNexus (:7340)`, `ast-grep`, `gitleaks`, and optional `VKirill/bb` (`vk/experimental` on `0.52.0`) core hooks with full stock-BB `0.52.0` fallbacks
- **Testing & CI:** Vitest `4+` (`@get-bb/plugin-sdk/testing`), `bb plugin build .`, and 3-OS clean-slate `test-bench` (`ovh-ci`, `mini-ci`, `win-ci`)

## Core Capabilities

1. **Federated Cross-Project Memory Hub, Project Wiki-Graph & Anti-Bloat Skill Distiller:** Three-tier memory (`Run & Reasoning Ledger` → `Project Wiki-Graph` → `Global Federation Hub`) with `Entity Resolution`, 7-field provenance, `git_blob_sha`/`TTL` staleness tracking, deterministic `<= 4 500`-token node context compilation, `correction-as-data` capture (`pushback` and `bad / why / good` deltas), route-scoped `EVOLVE-BLOCK` `Sleep-Time Skill Distillation` (`Pass + Fail` traces, 7-step `L2` root-cause reflection), and strict `2×2` FActScore `SKILL.md` pruning (`<= 8 000`-char cap).
2. **Always-On AI Product Manager (`Read-Only` World Model):** Maintains `PRODUCT-MAP.md`, `ARCHITECTURE.md`, `DECISIONS/ADR-*.md`, and `IN-FLIGHT.md`; grounds on `RepoWise`/`GitNexus`; conducts `A/B/C` brainstorming with upfront `appetite` and `No-Gos`; supports both greenfield (`0 -> 1` with mandatory Wave-0 `Walking Skeleton`) and brownfield (`N -> N+1`) products.
3. **Right-Sized Routes & Gated Planning Pipeline:** Four execution routes (`feature`, `fix`, `docs`, `research` + dynamic `reroute`); domain-ordered `ADR + Executable Spec (Data -> API -> Behavior -> UI)`; `Wave DAG` planner with canonical `owns_paths`, mechanical-file exemptions, mandatory Wave-1 `Vertical Tracer`, bounded cross-model plan critic (`Anti-Bloat Guard`), and `TDD Fail-First` (`red_confirmed` before code).
4. **Resilient Wave Execution & 4-Ray Cross-Model Review:** `Pilot-First` wave pacing, max-2 active review slot throttling, `SPEC_DELTA_PROPOSAL` feedback to the Living PM, `Zero-Leak` clean environment whitelist for low-cost worker gateways, `24/7 Watchdog` with 15-minute quota quarantine, Stage-0 zero-LLM scratch-merge barrier, parallel cross-model critics (`Code`, `Security`, `Spec/ADR`, conditional `Visual/E2E`), `>90%` nitpick noise suppression, and a 3-lane `Merge Judge` (`Green Auto-Advance`, `Yellow 60s Evidence Card`, `Red Hard Escalation`).
5. **Open-Ended Creative Portfolio, Calibrated Taste/Receipt Judge & Delayed-KPI Growth Packs:** Pre-flight `Goal Contract & Kill Gates`, `NGT` blind parallel divergence across heterogeneous model subgroups (`Vendi Score`, `cos > 0.95` clone rejection, `fork-without-merge` drafts), `PROCTOR` mechanical pre-apply veto + fast `Decision Model` receipt verifier + `rationale-first` cross-family `QD-Rec` (`Novelty-First` archive + Chebyshev `MOEA/D`), `Harness Gene Bank` (`Activation Beacon + paired-2σ`), and `Impatient Bandits` progressive Bayesian KPI filtering (`6h/24h/72h/30d` with `P1` `rho_arm > 0` clickbait guard) powering two-step sandboxed `Skill & MCP Forge` and domain packs for websites (`desktop + mobile` + conversion A/B), `Threads`/`Instagram`/`Facebook` organic loops, and `Yandex Direct`/`Meta Ads` CRM-verified acquisition.

## Non-Functional Requirements & Boundaries

- **Reference Archive Isolation:** `reference/sma/` and `reference/sma-analysis/` are strictly read-only architectural reference materials. They are excluded from `tsconfig.json`, `vitest.config.ts`, `eslint.config.js`, and `package.json` `"files"` so builds and 3-OS `test-bench` runs stay fast and license-clean.
- **Official BB `0.52.0` Baseline + Optional VK Fork Hooks:** Every feature must compile, run, and pass tests on stock BB `0.52.0`. Optional `VKirill/bb` (`vk/experimental`) hooks (`experimental_vkSessionPolicy`, `experimental_vkRequiredSessionPolicy`, `experimental_vkSpawnKeyed`, `experimental_vkQuietChild`, `experimental_vkSchedule`, `experimental_vkLifecycle`) are feature-detected at runtime.
- **Cross-Platform Determinism:** All paths, worktree operations, SQLite stores, and process spawns must pass clean-slate verification across Linux (`ovh-ci`), macOS (`mini-ci`), and Windows (`win-ci`).
