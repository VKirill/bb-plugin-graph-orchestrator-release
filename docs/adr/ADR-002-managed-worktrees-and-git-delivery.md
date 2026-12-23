# ADR-002: Native BB Managed Worktrees & Configurable Git Delivery

- **Status:** Accepted; provisioning superseded by [ADR-011](ADR-011-own-working-copy-and-reviewed-change.md) in `v1.10.0`, the main branch and the settings of a project by [ADR-026](ADR-026-settings-of-one-project.md)
- **Date:** 2026-12-19 (updated 2026-12-21)
- **Sources:** Sonar *Building a Safe Software Factory* (`c3Zw3I_aowU`), Factory *Missions to Workstreams* (`PEkRWqhBbl4`), Google DeepMind *AFK Engineering Parts 1 & 2* (`GURwzKssTnk`, `8y9S9nh60zQ`).

## Context
Running autonomous workers directly on the owner's active `main` checkout risks colliding with uncommitted work and leaves half-finished edits in the working tree if a pipeline stalls.

## Decision
1. Provision an isolated native BB `git worktree` per pipeline (`git-delivery-service.ts`) with branch strategy (`feature-branch`), auto-commit, PR creation/merge policy, and post-completion cleanup.
2. **Cross-project safety invariant (v1.5.0):** When a pipeline is launched from a Personal PM thread targeting a different BB project, `startPipeline` MUST check `ws.projectId === parsed.projectId` before inheriting parent workspace fields so the target project always provisions its own worktree rather than polluting or inheriting the Personal folder.

## Consequences
- Workers never clobber the owner's active checkout on `main`.
- Delivery policy (`open-pr` default vs. `auto-merge`) stays explicit and configurable per safety posture.
