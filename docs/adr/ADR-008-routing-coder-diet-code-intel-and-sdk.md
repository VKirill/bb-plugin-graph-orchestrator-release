# ADR-008: Three-Tier Routing, Coder Diet, Code-Intelligence Prompts & BB SDK Lifecycle Hooks

- **Status:** Accepted (implemented in `v1.7.0`)
- **Date:** 2026-12-22
- **Empirical Evidence & Sources:**
  - Live BB stage thread audit (2026-12-21 / 2026-12-22):
    - `pokecut-open-folder-toggle-v2`: 10 stages, 13.6 min for a 6-file toggle; `w1:integration-verify` duplicated deterministic Stage-0.
    - `fix-greeting-llm-reliability-20261221`: 22 stages, 50.5 min; `w0-greeting-provider` (`thr_rumv6rcvvz`) took 902s (39 shell commands, 12 sequential `sed` dumps, 0 RepoWise/GitNexus/`ast-grep` calls) because `wave_exec` did not receive upstream research file maps; `w2-verify-smoke-push` wasted 411s duplicating Stage-0.
    - `graph-orch-stage-thread-format-20261221`: `w1:t2-stage-message-enhancer` (`thr_nbweagef6a`) took 483s (45 shell commands: skill-folder browsing, 7 `ego-browser` probes, unrelated integration tests).
    - `bb plugin logs graph-orchestrator`: `astGrepAvailable: false` on Mac mini despite `/opt/homebrew/bin/ast-grep` existing because `server.ts` defaulted `disableAstGrep` to `true`.
  - `@get-bb/plugin-sdk@0.6.255` capability audit: `thread.deleted`, `experimental_hooks.on("thread.delete_finalize")`, `experimental_threadHeaderRow`, and `experimental_FileLink` were unused.
  - Talk inspirations: Anthropic Machine Trust (progressive autonomy ladder `_uyN-ie7L9g`), Kent C. Dodds two-way-door fast loops (`Zo4hSRXD1Ww`), IBM harness simplicity (`hUCn9ZnXujQ`).

## Context

Even after `v1.5.0` and `v1.6.0` hardened review filtering and resilience, live runs revealed four major latency and ergonomics bottlenecks:
1. Small localized low-risk features still triggered 3-ray research when `defaultParallelResearchEnabled` was on, `spec_architect` invented redundant verification-only final waves that duplicated Stage-0, and earned low-risk fixes still ran review + merge judge even at high clean streaks.
2. Wave coders started blind to `research_fanout` outputs, received heavy UI skill hints even on tiny `fix` tasks, and ran 12–45 redundant shell/browser/test commands.
3. `handoff-prompts.ts` never instructed agents to use `repowise`, `gitnexus`, or `ast-grep outline`, and `server.ts` hardcoded `disableAstGrep: true` on repo grounding.
4. Deleting a pipeline's parent thread left orphan managed worktrees behind, recurring `friction_log` items were not yet fed into the nightly distiller, and users lacked a compact thread-header status strip or clickable changed-file links in chat cards.

## Decision

1. **Three-Tier Routing & Anti-Redundant-Verify:**
   - Skip 3-ray `research_fanout` automatically for localized low-risk features with known files (`1–3` files, `1` module, known cause, non-redesign) unless explicitly requested.
   - Extend the progressive trust ladder (`evaluateAutonomyTrackRecord`): `cleanStreak >= 3` earns 1-critic quick-loop; `cleanStreak >= 5` with `0` reverts on low-risk fixes earns `directStage0DeliveryEligible` (`1 coder → Stage-0 → done`, zero review/judge ceremony).
   - Forbid standalone verification-only final wave nodes in `spec_architect` and `plan_critic` prompts.
2. **Coder Diet & Research Map Handoff:**
   - Forward compact completed `research_fanout` summaries (700-char cap per ray) into `wave_exec` so coders inherit the exact `file:line` map.
   - Gate `modern-web-guidance` / `ui-review` skill hints to `feature` UI work (omitting them on small `fix` tasks).
   - Require one narrow slice-scoped verification command per worker and forbid unrequested `ego-browser` probes or skill-folder scans.
3. **Code Intelligence First & Host `ast-grep` Fix:**
   - Add role-specific `repowise`, `gitnexus`, and `ast-grep outline` instructions across `research_fanout`, `spec_architect`, `wave_exec`, `fixer`, and `review_fanout`.
   - Flip `disableAstGrep` default in `server.ts` repo grounding from `true` to `false` and add `~/.cargo/bin/ast-grep` + `~/.local/bin/ast-grep` fallbacks in `resolveAstGrepBinary`.
4. **BB Plugin SDK Lifecycle & UI Integrations:**
   - Listen to `bb.events.on("thread.deleted")` and `bb.experimental_hooks.on("thread.delete_finalize")` (always returning `{ action: "proceed" }`) to stop active pipelines and clean up managed worktrees when a parent thread is deleted.
   - Synthesize recurring 24h `friction_log` entries (`count >= 2`) into `distillerService.recordEvent` inside `sleep-distiller-nightly`.
   - Register `app.slots.experimental_threadHeaderRow` (`GraphThreadHeaderRow`) for a compact 1-line active pipeline strip with 1-click sidebar jump, and render up to 5 clickable `experimental_FileLink` chips parsed from Stage-0 manifests inside `GraphOrchDirectiveCard`.

## Consequences

- Localized low-risk features drop 3 research threads immediately, earned low-risk fixes drop review + judge threads, and plans stop wasting 1–7 minutes on redundant verification waves.
- Coders and critics start with RepoWise/GitNexus/`ast-grep` maps instead of blind `sed` loops.
- Deleted parent threads no longer leak managed git worktrees, and users can preview changed files or jump to the pipeline sidebar in one click.

## Amendment (`v1.7.1`, 2026-12-22)

Full end-to-end prompt audit & Stage-0 completeness fixes:
- Added automatic `npm run build` execution to deterministic Stage-0 (`stage0-checks.ts`) alongside `typecheck`, `lint`, and `test`.
- Added optional `HANDOFF_FRICTION:` instruction to `structuredOutputLines()` so `friction_log` is actually populated by stage agents.
- Split `ego-browser` (ego-lite) policy: forbids exploratory DOM hunting before reading code, requires one batched `ego-browser` verification pass on `feature` + `frontend-design` tasks, and aligns `visual-critic` on `fix` tasks so it does not falsely block for missing screenshots.
- Clarified `merge_judge` Green Bar so passing Stage-0 + passing critics with only `[advisory]` prose advance cleanly to `green` instead of false `yellow` pauses.
- Changed `spec_architect` task count floor from `2-5` to `1-5` so small features are not artificially split, added explicit `git push`/branch-switch guardrails in `wave_exec`/`fixer`, removed shell advice from Bash-disabled `research_fanout`, and synced parent PM `buildDialogModeInstructions` with 3-tier routing.
