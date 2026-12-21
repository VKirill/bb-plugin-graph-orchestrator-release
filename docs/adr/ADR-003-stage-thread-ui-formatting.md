# ADR-003: Non-Destructive Content Script Formatting for Stage Threads

- **Status:** Accepted
- **Date:** 2026-12-21
- **Sources:** Live BB operator UX audit (`v1.4.3`).

## Context
Stage threads pass structured XML markers (`<role_boundary>`, `<handoff_context>`, `<stage_mission>`) in the initial prompt and require structured verdict footers (`HANDOFF_STATUS`, `HANDOFF_LANE`, `HANDOFF_SUMMARY`, `HANDOFF_BLOCKERS`, `HANDOFF_WAVE_TASKS`) in replies. BB's built-in `messageDirective` API only renders inside assistant messages, leaving user-seed prompts as raw walls of English XML.

## Decision
Register a non-destructive BB content script (`app.contentScripts.register`, `stage-message-formatter.ts`) paired with a pure parser (`stage-message-format.ts`):
1. Never mutate model prompts (`handoff-prompts.ts`) or server verdict parsers; keep formatting strictly presentation-layer.
2. Never destructively replace React-owned DOM nodes; hide raw containers with `data-go-stage-raw-hidden="1"` and mount sibling `.go-stage-fmt-*` cards with safe DOM APIs (`createElement` + `textContent`, zero `innerHTML`).
3. Delegate clicks on cloned interactive links/buttons back to the hidden live React elements and track `innerHTML` signatures + `href`/`src` attribute mutations.

## Consequences
- Stage threads are immediately scannable in Russian (`Задача`, collapsed disclosures, colored verdict badges, structured wave task lists) while preserving raw prompt inspection and 100% compatibility with BB React reconciliation.
