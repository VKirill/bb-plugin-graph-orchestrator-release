# Graph Orchestrator v2 for BB (`bb-plugin-graph-orchestrator`)

A lean BB plugin focused strictly on stable, fast programming. It takes an owner's request to delivered code through **4 direct steps**, running across Linux, macOS, and Windows on stock BB `0.52.0` (with optional `VKirill/bb` enhancements).

## 4-Step Coding Flow

1. **Short Plan (`plan_slices`):** Decomposes the task into `1–3` coarse cohesive slices (default 1 slice; 2–3 only for multi-layer apps). Validated strictly by Zod (acyclic, repo-relative paths, no `plan_critic`, no waves).
2. **Sequential Coder + Stage-0 (`code_slices` + `stage0_verify`):** Runs `1–3` slices strictly sequentially (1 writer at a time) inside the run's isolated Git worktree. `Stage-0` runs declared build/test/lint checks and secret scanning after each slice; build failures are repaired warmly in the same coder chat (`buildFixAttempts`, default 2) without consuming review rounds.
3. **1 Independent Cross-Model Reviewer (`review_change`, `<= 2` rounds):** A reviewer from a different model maker checks only the owner's stated requirements and real defects.
   - **Round 1:** Sequential warm repair in affected slice author chats → `Stage-0` → re-review of the latest changes, or the whole run when no incremental patch is available.
   - **Round 2:** Single `fixer-strong` pass across remaining blockers → `Stage-0` → final re-review.
   - **Hard stop:** If real defects remain, the run stops at `awaiting_human` and refuses autonomous `continue` or replacement runs until the owner replies or clicks a UI button (`ADR-038`).
4. **Git Delivery + 1 Short Lesson (`deliver_run`):** Commits, pushes, opens a PR, or merges per project settings. On confirmed non-skipped delivery after repaired defects, saves 1 secret-redacted lesson to hub `v2_lessons` SQLite, mirrors it to `.orchestrator/lessons.md`, and includes it in the PM delivery notice for optional `hindsight_retain`.

## Where the Owner Sees It

| Place | What it shows |
|---|---|
| Main page | Active and recent v2 runs grouped by status («Ждут вас», «Осталось выложить», «Идут сейчас», «Законченные») |
| Side panel of a chat | Three tabs: «Работы», «Уроки», «Настройки» |
| Card in chat | `::graph-orch{run="…"}`: 4-step progress, elapsed time, controls, saved lesson; legacy v1.x cards render a read-only archive stub («Запуск прошлой версии — архив») |
| Composer button | Simple on/off switch for Graph Orchestrator in this chat |
| Settings | 4 model roles (План / Кодер / Проверяющий / Сильный ремонт), separate repair budgets, languages, and Git delivery policy (global or per-section) |

## For Agents & CLI

**4 PM Tools:**
- `graph_orchestrator_run_start` — start a 4-step coding run
- `graph_orchestrator_run_status` — inspect a run and its stages
- `graph_orchestrator_run_control` — `pause`, `resume`, `continue` (owner-gated), or `close`
- `graph_orchestrator_lessons` — list saved 1-line project lessons

**9 CLI Commands (`bb graph-orchestrator <cmd>`):**
`status`, `list`, `inspect`, `pause`, `resume`, `continue` (requires a new owner message unless BB verifies the caller as `owner-cli` and `--owner-confirmed` is set), `close`, `lessons`, `cleanup-worktrees`.

## Environment Variables

| Name | Values | Effect |
|---|---|---|
| `GRAPH_ORCHESTRATOR_LOG_LEVEL` | `debug`, `info`, `warn`, `error` | Overrides `LOG_LEVEL` (default `info`) |
| `GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST` | `1` or `0` | Allows `hostId: "local"` in-process (tests only by default) |

## Documents

- [ADR-038](docs/adr/ADR-038-v2-lean-programming-orchestrator.md) & [Decisions Index](docs/adr/README.md)
- [CHANGELOG.md](CHANGELOG.md)
- [AGENTS.md](AGENTS.md) & [Architecture](.ai-factory/ARCHITECTURE.md)
