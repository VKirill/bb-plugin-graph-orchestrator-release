---
id: graph-orchestrator-rules
type: rules
owner: VKirill
status: active
---
# Implementation Rules

- Follow **Structured Modules (Technical Layer)**: `handlers -> services -> repositories -> models`. Keep `server.ts`, `host.ts`, and `app.tsx` as thin composition roots.
- Keep `models/` pure (zero filesystem, child_process, SQLite, network, or BB SDK runtime calls). Keep `ui/` free of `node:*` and `server/` imports.
- Never import from, modify, or execute files under `reference/**` during build, lint, or tests. `reference/sma/` is a read-only architectural archive under its own license.
- Target clean BB `>= 0.52.0` and `@get-bb/plugin-sdk@0.6.255`. Gate any `VKirill/bb` (`vk/experimental`) hook behind runtime feature detection in `src/modules/core-bridge/` with a working stock-BB fallback.
- Store credentials exclusively in `bb env-catalog` or BB plugin secrets; reference only secret names in code and docs. Enforce `Zero-Leak` environment filtering when spawning worker processes.
- Use isolated temporary directories (`fs.mkdtempSync(path.join(os.tmpdir(), ...))`) in all tests. Never hardcode `/tmp/<fixed>` or `/Users/...` paths.
- Before every commit/push, run `npm run typecheck`, `npm test` (includes `eslint --max-warnings 0`), and `npm run build` (`bb plugin build .`). Before any release, run `test-bench .` across Linux (`ovh-ci`), macOS (`mini-ci`), and Windows (`win-ci`). Live BB installs are GitHub-only.
- Update `CHANGELOG.md` on every release/feature/fix (documenting what, why, root cause, and referenced engineering talks/ADRs) and add or update an ADR in `docs/adr/` for every architectural or policy change.
