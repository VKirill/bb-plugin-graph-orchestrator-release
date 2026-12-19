# Wave-3 Reference Code Audit, 2026 arXiv Blueprint & M4–M7 Architectural Upgrades

This document records the empirical source-code audit of 8 open-source graph/agent reference repositories, 10 Wave-3 conference/university transcripts (across 12 peer YouTube channels), 7 fresh 2026 arXiv papers, and their exact structural comparison against Matvey's quarantined `reference/sma-analysis/` snapshot and our shipped `M0–M3` baseline.

---

## 1. Structural Comparison: Thick Harness (SMA) vs Thin Event-Sourced References vs `bb-plugin-graph-orchestrator`

| Dimension | Matvey SMA v5.12 (`reference/sma-analysis/`) | Open-Source Reference Repos (`~/workspace/lab/graph-references/`) | `bb-plugin-graph-orchestrator` (`M0–M3` Shipped -> `M4–M7` Target) |
|---|---|---|---|
| **Core Runtime & State** | Monolithic local daemon (`loop.mjs` 1.52 MB), `pg-boss` + JSONL ledgers | `yoheinakajima/activegraph` (`arXiv:2605.21997`): thin append-only event log + single graph projector in SQLite | Structured Modules (`handlers -> services -> repositories -> models`), server SQLite `data.db` (`_bb_migrations`), pure-JS `host.ts` |
| **Multi-Model Deliberation** | Single-model `clarify -> batch -> 7-stage phase`, fixed topology | `ScalingIntelligence/Archon` (`generator -> critic -> ranker -> fuser -> unit_test_*`), `karpathy/llm-council` (Stage 1 fan-out -> Stage 2 blind `Response A..Z` ranking -> Stage 3 Chairman), Stanford `Weaver` (`CS329A Part 3`) | **M4 `spec-planner`:** 5-stage `Stratified 5–20 Model Product Council` -> blind anonymized critique -> `Weaver` Top-5 filter -> Chairman 3-Stage Maturity Ladder (`S1 MVP` / `S2 V1` / `S3 Full DoD`) + `Validation Contract` |
| **Branching & Dynamic Tree** | Linear worktrees per task; static wave topology; no prefix replay cache | `activegraph`: `fork(at_event)` + `prompt_hash` `LLMCache` + `compute_diff`; `Berkeley SMART`: `Planner -> Worker -> Verifier` cells + `Tree Planner` (`split | select | merge | add`); `Agentproof` (`arXiv:2603.20356`): static `DAG × policy-DFA` | **M4 `spec-planner`:** `spec_forks` + `llm_prefix_cache` (`Fork-and-Diff`), `SMART` tree mutation operators, and static `DAG × policy-DFA` check on `High Risk` / `auth` / `billing` nodes before wave launch |
| **Bitemporal Memory** | Flat 12-step write pipeline, no bitemporal edge intervals | `getzep/graphiti` (`valid_at / invalid_at / created_at / expired_at`, zero `DELETE`, out-of-order backfill invalidation); `neo4j-labs/agent-memory` (`NAMS`: `SUPERSEDED_BY / CONTRADICTS`, `0.30/0.80` two-threshold closure); `GPM` (`arXiv:2608.12476`) + `arXiv:2607.26520` (SQL pushdown) | **M4 `memory-hub` hardening:** append-only migrations adding bitemporal columns on `memory_edges`, `memory_edge_relations`, non-revival tombstones on `memory_wiki_nodes` (replacing hard `DELETE`), append-only `memory_dead_ends`, and SQL-pushdown bitemporal filtering |
| **Execution & Containment** | 8 fleet invariants + 6 locks (`fencing_token`, `seats` vs `busy`, `liveness`, `Pilot-First`) | `SakanaAI/ShinkaEvolve` (`AsymmetricUCB` reliability routing + probe recovery); `Airlock` (`arXiv:2611.06727`: artifact-consumption taint provenance DAG preserving `+68–96 pp` healthy parallel work) | **M5 `execution-pool`:** `Pilot-First` wave barrier, `Zero-Leak` 12-var clean env allowlist, 90s stall / 15-min provider quarantine `Watchdog 24/7`, `Airlock` `node_artifact_consumes` taint containment, and `SPEC_DELTA_PROPOSAL` |
| **Verification & Merge** | Scratch-merge `main + branch` -> daemon checks -> single critic -> `trunk-carry` + `work-shape` | `Factory Missions` (pre-code `Validation Contract`, cold cross-provider `User Testing Validator`), `arXiv:2606.27409` (grounded verification eliminates belief oscillations) | **M6 `review-gate`:** Stage-0 zero-LLM scratch-merge (`trunk + candidate`), Model-Inversion 4-Ray Review (`Code`, `Security`, `Spec/ADR`, `Visual/E2E`) requiring `file:line`/test grounding, `Verify-the-Finder` noise filter (`>90%`, max 2 loops), and 3-Lane `Merge Judge` UI with `acceptance_key` + `trunk-carry` |
| **Self-Improvement Loop** | `HARVEST_ENDS`, zero autonomous threshold mutation | `yoheinakajima/regimes` (`arXiv:2606.10241`: pure failure-regime classifier -> derived `REGIME_TO_SEAMS` + plateau stop-rule fixing `seed101` over-promotion), `karpathy/autoresearch` (`Simplicity criterion`), `arXiv:2607.01988` (identity-manifest SHA pinning), `NAMS` `GROUNDED_IN >= 0.9` + `Withheld` split gate | **M7 `Sleep-Time Distiller`:** `Regimes` seam-routed reflection (`judge_wrong`, `rubric_wrong`, `env_wall`), held-out `CONFIRM` noise floor (`+0.02`) + max-promotion cap, identity-manifest SHA check, and `EVOLVE-BLOCK` `<= 8 000`-char Intel `2×2` FActScore pruner |

---

## 2. Verified Open-Source Reference Repositories & 2026 arXiv Corpus

### Verified GitHub Repositories
1. `yoheinakajima/activegraph` (`https://github.com/yoheinakajima/activegraph`) & `yoheinakajima/regimes` (`https://github.com/yoheinakajima/regimes`) & `yoheinakajima/activegraph-packs`
2. `karpathy/autoresearch` (`https://github.com/karpathy/autoresearch`) & `karpathy/llm-council` (`https://github.com/karpathy/llm-council`)
3. `ScalingIntelligence/Archon` (`https://github.com/ScalingIntelligence/Archon`) & `HazyResearch/minions` (`https://github.com/HazyResearch/minions`)
4. `getzep/graphiti` (`https://github.com/getzep/graphiti`) & `neo4j-labs/agent-memory` (`https://github.com/neo4j-labs/agent-memory`)
5. `SakanaAI/ShinkaEvolve` (`https://github.com/SakanaAI/ShinkaEvolve`) & `jennyzzt/dgm` (`https://github.com/jennyzzt/dgm`)
6. `langchain-ai/deepagents` (`https://github.com/langchain-ai/deepagents`), `langchain-ai/open-swe` (`https://github.com/langchain-ai/open-swe`), and `harbor-framework/harbor` (`https://github.com/harbor-framework/harbor`)

### Fresh 2026 arXiv Papers Incorporated
1. **Governed Persistent Memory (`GPM`)** — `arXiv:2608.12476` (non-revival tombstones + fail-closed release over pinned snapshot head)
2. **Invalidation Contracts for Cross-Episode Agent Memory** — `arXiv:2609.00243` (row-level version stamps recovering `29–33%` tokens vs coarse flush collapse)
3. **Graph-Native Bitemporal Memory Store** — `arXiv:2607.26520` (SQL predicate pushdown eliminating post-filter dilution)
4. **Epistemics of Agent Memory Consolidation** — `arXiv:2609.33013` (require downstream holdout replay, never offline rubric score alone)
5. **Episodic-to-Semantic Consolidation Without Identity Drift** — `arXiv:2607.01988` (hash-pin base role manifests separately from evolving memory, `-79.82%` unproductive attempts)
6. **Airlock: Selective Online Containment** — `arXiv:2611.06727` (taint provenance DAG retaining `+68–96 pp` healthy parallel work)
7. **Agentproof (`arXiv:2603.20356`) + Delayed Verification (`arXiv:2606.27409`)** (static `DAG × policy-DFA` verification before wave launch + grounded critic evidence eliminating belief oscillation)

---

## 3. Shared Append-Only `_bb_migrations` Extension Plan (Indexes `25+`)

Shipped M1–M3 indexes `0..24` (`core-bridge` `0`, `dag-engine` `1..13`, `memory-hub` `14..20`, `pm-room` `21..24`) remain immutable. New migrations append strictly in order:
1. **`MEMORY_HUB_BITEMPORAL_MIGRATION_STATEMENTS` (M4):** bitemporal columns on `memory_edges`, `memory_edge_relations`, tombstone columns on `memory_wiki_nodes`, and append-only `memory_dead_ends` + FTS5.
2. **`SPEC_PLANNER_MIGRATION_STATEMENTS` (M4):** `council_sessions`, `council_entries`, `spec_documents`, `spec_forks`, `llm_prefix_cache` + indexes.
3. **`EXECUTION_POOL_MIGRATION_STATEMENTS` (M5):** `execution_attempts`, `provider_quarantine`, `node_artifact_consumes` (`Airlock`), `spec_delta_proposals` + indexes.
4. **`REVIEW_GATE_MIGRATION_STATEMENTS` (M6):** `review_cycles`, `review_findings` + indexes.
5. **`DISTILLER_MIGRATION_STATEMENTS` (M7):** `distiller_training_events`, `skill_evolution_candidates`, `distiller_regime_runs` + indexes.
