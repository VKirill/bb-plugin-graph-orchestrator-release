/**
 * Every database statement of the plugin, in the order BB runs them. BB numbers a statement by its position, stores a
 * fingerprint of it and never runs a number twice, so one that has shipped is never edited, moved or removed, whatever
 * became of the code that used its tables. A new one goes at the very end of V2_MIGRATION_STATEMENTS.
 *
 * Statements 1–121 are a frozen copy of what v1.24.1 passed to BB. They import nothing from the modules that once
 * made them, so those modules can go. This file imports nothing at all; keep it so.
 */

export const DAG_SQLITE_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS dag_runs (run_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, route_kind TEXT NOT NULL, project_mode TEXT NOT NULL, status TEXT NOT NULL, contract_version INTEGER NOT NULL DEFAULT 0, contract_sha TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS dag_route_events (event_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES dag_runs(run_id) ON DELETE CASCADE, from_route TEXT NOT NULL, to_route TEXT NOT NULL, reason TEXT NOT NULL, prior_contract_sha TEXT, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS dag_waves (run_id TEXT NOT NULL REFERENCES dag_runs(run_id) ON DELETE CASCADE, wave_index INTEGER NOT NULL, status TEXT NOT NULL, pilot_node_id TEXT NOT NULL, fanout_held INTEGER NOT NULL, node_ids_json TEXT NOT NULL, PRIMARY KEY (run_id, wave_index))",
  "CREATE TABLE IF NOT EXISTS dag_nodes (run_id TEXT NOT NULL REFERENCES dag_runs(run_id) ON DELETE CASCADE, node_id TEXT NOT NULL, title TEXT NOT NULL, wave_index INTEGER NOT NULL, tracer INTEGER NOT NULL, status TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0, closed_contract_sha TEXT, depends_on_json TEXT NOT NULL, owns_paths_json TEXT NOT NULL, related_paths_json TEXT NOT NULL, spec_promise_ids_json TEXT NOT NULL, PRIMARY KEY (run_id, node_id))",
  "CREATE TABLE IF NOT EXISTS artifact_receipts (receipt_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES dag_runs(run_id) ON DELETE CASCADE, node_id TEXT NOT NULL, contract_version INTEGER NOT NULL, contract_sha TEXT NOT NULL, status TEXT NOT NULL, can_close_file INTEGER NOT NULL, superseded INTEGER NOT NULL DEFAULT 0, blocking_reasons_json TEXT NOT NULL, missing_paths_json TEXT NOT NULL, mismatched_paths_json TEXT NOT NULL, scope_violating_paths_json TEXT NOT NULL, stripped_authority_keys_json TEXT NOT NULL, declared_files_json TEXT NOT NULL, checks_json TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS claim_ledger_entries (id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL REFERENCES artifact_receipts(receipt_id) ON DELETE CASCADE, claim_id TEXT NOT NULL, statement TEXT NOT NULL, declared_classification TEXT NOT NULL, effective_classification TEXT NOT NULL, required_invariant INTEGER NOT NULL, evidence_ref TEXT, evidence_matched INTEGER NOT NULL, blocking INTEGER NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_dag_runs_project_status ON dag_runs (project_id, status)",
  "CREATE INDEX IF NOT EXISTS idx_dag_nodes_run_wave ON dag_nodes (run_id, wave_index)",
  "CREATE INDEX IF NOT EXISTS idx_artifact_receipts_run_node_sup ON artifact_receipts (run_id, node_id, superseded)",
  "CREATE INDEX IF NOT EXISTS idx_dag_route_events_run ON dag_route_events (run_id, created_at)",
  "CREATE INDEX IF NOT EXISTS idx_claim_ledger_receipt ON claim_ledger_entries (receipt_id)",
  "ALTER TABLE dag_runs ADD COLUMN workspace_root TEXT",
  "ALTER TABLE dag_runs ADD COLUMN host_id TEXT",
];

export const SPEC_PLANNER_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS council_sessions (session_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES dag_runs(run_id) ON DELETE CASCADE, gate_stage TEXT NOT NULL, pipeline_config_json TEXT NOT NULL, chairman_model TEXT NOT NULL, status TEXT NOT NULL, label_map_json TEXT NOT NULL, aggregate_ranks_json TEXT NOT NULL DEFAULT '[]', synthesis_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS council_entries (entry_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES council_sessions(session_id) ON DELETE CASCADE, layer_index INTEGER NOT NULL, role TEXT NOT NULL, anon_label TEXT, model_id TEXT NOT NULL, prompt_hash TEXT NOT NULL, payload_json TEXT NOT NULL, parsed_ranking_json TEXT, token_usage_json TEXT NOT NULL DEFAULT '{}', cache_hit INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS spec_documents (spec_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES dag_runs(run_id) ON DELETE CASCADE, version INTEGER NOT NULL, spec_sha256 TEXT NOT NULL, scope_tier TEXT NOT NULL, spec_markdown_path TEXT NOT NULL, validation_contract_json TEXT NOT NULL, adr_ids_json TEXT NOT NULL DEFAULT '[]', critic_verdict TEXT NOT NULL DEFAULT 'pending', critic_report_json TEXT, tdd_lock_status TEXT NOT NULL DEFAULT 'pending', tdd_receipt_json TEXT, created_at INTEGER NOT NULL, UNIQUE(run_id, version))",
  "CREATE TABLE IF NOT EXISTS spec_forks (fork_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES dag_runs(run_id) ON DELETE CASCADE, parent_fork_id TEXT REFERENCES spec_forks(fork_id), forked_at_seq INTEGER NOT NULL DEFAULT 0, mutation_op TEXT NOT NULL, mutation_payload_json TEXT NOT NULL, resulting_contract_sha TEXT NOT NULL, diff_summary_json TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS llm_prefix_cache (prompt_hash TEXT PRIMARY KEY, model_id TEXT NOT NULL, response_json TEXT NOT NULL, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, origin_run_id TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_council_entries_session ON council_entries (session_id, layer_index)",
  "CREATE INDEX IF NOT EXISTS idx_spec_forks_run ON spec_forks (run_id, created_at)",
];

export const EXECUTION_POOL_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS execution_attempts (attempt_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES dag_runs(run_id) ON DELETE CASCADE, node_id TEXT NOT NULL, wave_index INTEGER NOT NULL, attempt_number INTEGER NOT NULL, fencing_token TEXT NOT NULL, is_pilot INTEGER NOT NULL DEFAULT 0, provider_group TEXT NOT NULL, model_id TEXT NOT NULL, worktree_path TEXT NOT NULL, branch_name TEXT NOT NULL, base_sha TEXT NOT NULL, status TEXT NOT NULL, last_heartbeat_at INTEGER NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, termination_reason TEXT, UNIQUE(run_id, node_id, attempt_number))",
  "CREATE TABLE IF NOT EXISTS provider_quarantine (provider_group TEXT PRIMARY KEY, state TEXT NOT NULL, failure_reason TEXT, recent_delivered REAL NOT NULL DEFAULT 0.0, recent_failed REAL NOT NULL DEFAULT 0.0, quarantined_until INTEGER, updated_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS spec_delta_proposals (proposal_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES dag_runs(run_id) ON DELETE CASCADE, source_attempt_id TEXT NOT NULL REFERENCES execution_attempts(attempt_id) ON DELETE CASCADE, node_id TEXT NOT NULL, base_contract_sha TEXT NOT NULL, delta_kind TEXT NOT NULL, rationale TEXT NOT NULL, patch_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', resolved_by TEXT, created_at INTEGER NOT NULL, resolved_at INTEGER)",
  "CREATE TABLE IF NOT EXISTS node_artifact_consumes (edge_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES dag_runs(run_id) ON DELETE CASCADE, consumer_node_id TEXT NOT NULL, producer_node_id TEXT NOT NULL, artifact_sha TEXT NOT NULL, recorded_at INTEGER NOT NULL, UNIQUE(run_id, consumer_node_id, producer_node_id, artifact_sha))",
  "CREATE INDEX IF NOT EXISTS idx_exec_attempts_run_status ON execution_attempts (run_id, status)",
  "CREATE INDEX IF NOT EXISTS idx_spec_delta_run_status ON spec_delta_proposals (run_id, status)",
  "CREATE INDEX IF NOT EXISTS idx_node_artifact_consumes_run ON node_artifact_consumes (run_id, producer_node_id)",
];

export const REVIEW_GATE_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS review_cycles (review_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES dag_runs(run_id) ON DELETE CASCADE, node_id TEXT NOT NULL, attempt_id TEXT NOT NULL REFERENCES execution_attempts(attempt_id) ON DELETE CASCADE, fix_loop_index INTEGER NOT NULL DEFAULT 0, contract_version INTEGER NOT NULL, contract_sha TEXT NOT NULL, trunk_sha TEXT NOT NULL, candidate_tree_sha TEXT NOT NULL, stage0_passed INTEGER NOT NULL, stage0_receipt_json TEXT NOT NULL, author_model_family TEXT NOT NULL, merge_lane TEXT NOT NULL, acceptance_key TEXT NOT NULL, trunk_carry_eligible INTEGER, trunk_carry_reason TEXT, human_decision TEXT, human_decided_at INTEGER, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS review_findings (finding_id TEXT PRIMARY KEY, review_id TEXT NOT NULL REFERENCES review_cycles(review_id) ON DELETE CASCADE, ray TEXT NOT NULL, finder_model TEXT NOT NULL, severity TEXT NOT NULL, file_path TEXT NOT NULL, line_start INTEGER, line_end INTEGER, claim TEXT NOT NULL, evidence_quote TEXT NOT NULL, verifier_status TEXT NOT NULL DEFAULT 'pending', verifier_model TEXT, verifier_reason TEXT, created_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_review_cycles_run_node ON review_cycles (run_id, node_id, created_at)",
  "CREATE INDEX IF NOT EXISTS idx_review_findings_review ON review_findings (review_id, verifier_status)",
];

export const M8_PORTFOLIO_MIGRATION_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS m8_goal_contracts (
    contract_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    domain TEXT NOT NULL,
    title TEXT NOT NULL,
    baseline_metric_name TEXT NOT NULL,
    baseline_value REAL NOT NULL,
    target_delta_pct REAL NOT NULL,
    max_wall_clock_hours REAL NOT NULL,
    min_sample_size INTEGER NOT NULL,
    min_adoption_rate REAL NOT NULL,
    max_token_budget_usd REAL NOT NULL,
    no_gos_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    kill_reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS m8_portfolio_variants (
    row_id TEXT PRIMARY KEY,
    contract_id TEXT NOT NULL,
    variant_id TEXT NOT NULL,
    model_family TEXT NOT NULL,
    model_id TEXT NOT NULL,
    sandbox_branch TEXT,
    rejected_as_clone_of TEXT,
    max_cosine_to_kept REAL NOT NULL,
    novelty_knn_score REAL NOT NULL,
    moead_chebyshev_loss REAL NOT NULL,
    qd_rec_rank INTEGER,
    vendi_score REAL NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS m8_harness_genes (
    gene_id TEXT PRIMARY KEY,
    component TEXT NOT NULL,
    pathology TEXT NOT NULL,
    activation_beacon TEXT NOT NULL,
    patch_summary TEXT NOT NULL,
    sample_count INTEGER NOT NULL,
    mean_delta REAL NOT NULL,
    z_score REAL NOT NULL,
    promoted INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS m8_kpi_observations (
    obs_id TEXT PRIMARY KEY,
    contract_id TEXT NOT NULL,
    arm_id TEXT NOT NULL,
    kpi_window TEXT NOT NULL,
    impressions INTEGER NOT NULL,
    conversions INTEGER NOT NULL,
    surrogate_score REAL NOT NULL,
    revenue_usd REAL NOT NULL,
    recorded_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_m8_contracts_project ON m8_goal_contracts(project_id, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_m8_kpi_contract_window ON m8_kpi_observations(contract_id, kpi_window, arm_id)`,
] as const;

export const M9_GROWTH_PACKS_MIGRATION_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS m9_forge_artifacts (
    artifact_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    slug TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    source_code TEXT NOT NULL,
    status TEXT NOT NULL,
    gitleaks_clean INTEGER NOT NULL,
    tests_passed INTEGER NOT NULL,
    failure_reasons_json TEXT NOT NULL,
    max_spend_cap_usd REAL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS m9_human_unblock_cards (
    card_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    run_id TEXT,
    kind TEXT NOT NULL,
    platform TEXT NOT NULL,
    title TEXT NOT NULL,
    instructions TEXT NOT NULL,
    target_url TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    resolution_note TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS m9_growth_evaluations (
    eval_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    pack_kind TEXT NOT NULL,
    channel_or_branch TEXT NOT NULL,
    verdict TEXT NOT NULL,
    details_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS m9_social_topics (
    topic_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    platform TEXT NOT NULL,
    topic TEXT NOT NULL,
    published_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_m9_unblock_status ON m9_human_unblock_cards(status, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_m9_social_topics_recent ON m9_social_topics(project_id, platform, published_at DESC)`,
] as const;

const CORE_BRIDGE_MIGRATION_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS core_bridge_thread_keys (
    thread_key TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    role TEXT NOT NULL,
    policy_enforcement TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
];

const MEMORY_HUB_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS memory_entities (entity_id TEXT PRIMARY KEY, entity_kind TEXT NOT NULL, canonical_name TEXT NOT NULL, project_id TEXT, metadata_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS memory_entity_aliases (alias_norm TEXT NOT NULL, entity_kind TEXT NOT NULL, entity_id TEXT NOT NULL REFERENCES memory_entities(entity_id) ON DELETE CASCADE, raw_alias TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (entity_kind, alias_norm))",
  "CREATE TABLE IF NOT EXISTS memory_edges (edge_id TEXT PRIMARY KEY, from_entity_id TEXT NOT NULL REFERENCES memory_entities(entity_id) ON DELETE CASCADE, to_entity_id TEXT NOT NULL REFERENCES memory_entities(entity_id) ON DELETE CASCADE, relation_kind TEXT NOT NULL, weight REAL NOT NULL DEFAULT 1.0, source_run_id TEXT, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS memory_episodes (episode_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, run_id TEXT NOT NULL, route_kind TEXT NOT NULL, outcome TEXT NOT NULL, task_archetype TEXT NOT NULL, stack_tags_json TEXT NOT NULL, failure_signature TEXT, summary TEXT NOT NULL, dead_ends_json TEXT NOT NULL, raw_trace_ptr TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE VIRTUAL TABLE IF NOT EXISTS memory_episodes_fts USING fts5(episode_id UNINDEXED, project_id, task_archetype, stack_tags, failure_signature, summary, dead_ends)",
  "CREATE TABLE IF NOT EXISTS memory_wiki_nodes (project_id TEXT NOT NULL, canonical_id TEXT NOT NULL, rel_path TEXT NOT NULL, title TEXT NOT NULL, entity_type TEXT NOT NULL, scope_paths_json TEXT NOT NULL, supersedes TEXT, provenance_json TEXT NOT NULL, drift_status TEXT NOT NULL, needs_reverification INTEGER NOT NULL, body_markdown TEXT NOT NULL, content_sha256 TEXT NOT NULL, synced_at INTEGER NOT NULL, PRIMARY KEY (project_id, canonical_id))",
  "CREATE INDEX IF NOT EXISTS idx_memory_episodes_project_created ON memory_episodes (project_id, created_at DESC)",
];

const PM_ROOM_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS pm_discovery_briefs (brief_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, thread_id TEXT, title TEXT NOT NULL, mode TEXT NOT NULL, route_kind TEXT NOT NULL, status TEXT NOT NULL, brief_sha TEXT NOT NULL, approved_brief_sha TEXT, handoff_run_id TEXT REFERENCES dag_runs(run_id) ON DELETE SET NULL, workspace_root TEXT, host_id TEXT, brief_json TEXT NOT NULL, sketch_rel_path TEXT, brief_rel_path TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS pm_in_flight_locks (lock_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES dag_runs(run_id) ON DELETE CASCADE, brief_id TEXT REFERENCES pm_discovery_briefs(brief_id) ON DELETE SET NULL, claimed_paths_json TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_pm_briefs_project_status ON pm_discovery_briefs (project_id, status, updated_at DESC)",
  "CREATE INDEX IF NOT EXISTS idx_pm_in_flight_project_status ON pm_in_flight_locks (project_id, status)",
];

const MEMORY_HUB_BITEMPORAL_MIGRATION_STATEMENTS: readonly string[] = [
  "ALTER TABLE memory_edges ADD COLUMN valid_at INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE memory_edges ADD COLUMN invalidated_at INTEGER",
  "ALTER TABLE memory_edges ADD COLUMN expired_at INTEGER",
  "ALTER TABLE memory_edges ADD COLUMN reference_time INTEGER",
  "ALTER TABLE memory_edges ADD COLUMN superseded_by_edge_id TEXT",
  "ALTER TABLE memory_edges ADD COLUMN invalidation_reason TEXT",
  "ALTER TABLE memory_edges ADD COLUMN confidence REAL NOT NULL DEFAULT 1.0",
  "ALTER TABLE memory_edges ADD COLUMN episode_ids_json TEXT NOT NULL DEFAULT '[]'",
  "CREATE TABLE IF NOT EXISTS memory_edge_relations (id TEXT PRIMARY KEY, from_edge_id TEXT NOT NULL REFERENCES memory_edges(edge_id) ON DELETE CASCADE, to_edge_id TEXT NOT NULL REFERENCES memory_edges(edge_id) ON DELETE CASCADE, relation_type TEXT NOT NULL CHECK(relation_type IN ('SUPERSEDED_BY','CONTRADICTS','RESTATES','REFINES')), probability REAL NOT NULL, judge_id TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "ALTER TABLE memory_wiki_nodes ADD COLUMN valid_at INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE memory_wiki_nodes ADD COLUMN invalidated_at INTEGER",
  "ALTER TABLE memory_wiki_nodes ADD COLUMN expired_at INTEGER",
  "ALTER TABLE memory_wiki_nodes ADD COLUMN retracted_at INTEGER",
  "ALTER TABLE memory_wiki_nodes ADD COLUMN invalidation_version_stamp TEXT",
  "CREATE TABLE IF NOT EXISTS memory_dead_ends (dead_end_id TEXT PRIMARY KEY, episode_id TEXT NOT NULL, project_id TEXT NOT NULL, task_archetype TEXT NOT NULL, failure_signature TEXT, hypothesis TEXT NOT NULL, failure_evidence_ptr TEXT NOT NULL, version_stamp_json TEXT NOT NULL DEFAULT '{}', valid_at INTEGER NOT NULL, invalidated_at INTEGER, expired_at INTEGER, superseded_by_skill_id TEXT, created_at INTEGER NOT NULL)",
  "CREATE VIRTUAL TABLE IF NOT EXISTS memory_dead_ends_fts USING fts5(dead_end_id UNINDEXED, project_id, task_archetype, failure_signature, hypothesis)",
];

const DISTILLER_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS distiller_training_events (event_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, run_id TEXT, route_kind TEXT NOT NULL, source_kind TEXT NOT NULL, dedupe_key TEXT NOT NULL, failure_regime TEXT NOT NULL, bad_example TEXT, why_explanation TEXT, good_example TEXT, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS skill_evolution_candidates (candidate_id TEXT PRIMARY KEY, pool_scope TEXT NOT NULL, route_kind TEXT NOT NULL, target_skill_path TEXT NOT NULL, target_regime TEXT NOT NULL, seam_kind TEXT NOT NULL, parent_candidate_id TEXT REFERENCES skill_evolution_candidates(candidate_id), evolve_block_markdown TEXT NOT NULL, char_count INTEGER NOT NULL, factscore_2x2_json TEXT NOT NULL, static_gate_passed INTEGER NOT NULL, optimize_delta REAL, target_regime_delta INTEGER, confirm_delta REAL, confirm_threshold REAL NOT NULL DEFAULT 0.02, status TEXT NOT NULL, rejection_reasons_json TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS distiller_regime_runs (distill_run_id TEXT PRIMARY KEY, route_kind TEXT NOT NULL, baseline_score REAL NOT NULL, final_score REAL NOT NULL, histogram_json TEXT NOT NULL, exhausted_regimes_json TEXT NOT NULL DEFAULT '[]', promotions_count INTEGER NOT NULL DEFAULT 0, max_promotions_cap INTEGER NOT NULL DEFAULT 2, stop_reason TEXT NOT NULL, named_wall TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_distiller_events_dedupe ON distiller_training_events (dedupe_key, created_at)",
  "CREATE INDEX IF NOT EXISTS idx_skill_candidates_scope ON skill_evolution_candidates (pool_scope, route_kind, status)",
];

const HANDOFF_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS handoff_pipelines (pipeline_id TEXT PRIMARY KEY, run_id TEXT NOT NULL UNIQUE, project_id TEXT NOT NULL, environment_id TEXT, workspace_root TEXT, host_id TEXT, parent_thread_id TEXT, route_kind TEXT NOT NULL, title TEXT NOT NULL, goal TEXT NOT NULL, quality_loop_mode TEXT NOT NULL, max_fix_rounds INTEGER NOT NULL, auto_escalate_failures INTEGER NOT NULL, max_parallel_workers INTEGER NOT NULL, pilot_first_required INTEGER NOT NULL, allow_green_auto_advance INTEGER NOT NULL, stage TEXT NOT NULL, status TEXT NOT NULL, fix_round INTEGER NOT NULL, current_wave_index INTEGER NOT NULL, wave_tasks_json TEXT NOT NULL, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER)",
  "CREATE TABLE IF NOT EXISTS handoff_stage_threads (stage_thread_id TEXT PRIMARY KEY, pipeline_id TEXT NOT NULL REFERENCES handoff_pipelines(pipeline_id) ON DELETE CASCADE, stage TEXT NOT NULL, stage_key TEXT NOT NULL, thread_id TEXT NOT NULL UNIQUE, role TEXT NOT NULL, model_role TEXT NOT NULL, provider_id TEXT, model TEXT, wave_index INTEGER, node_id TEXT, status TEXT NOT NULL, verdict TEXT, merge_lane TEXT, summary TEXT, blockers_json TEXT NOT NULL, wave_tasks_json TEXT NOT NULL, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER, UNIQUE(pipeline_id, stage_key))",
  "CREATE INDEX IF NOT EXISTS idx_handoff_pipelines_project_status ON handoff_pipelines (project_id, status, created_at)",
  "CREATE INDEX IF NOT EXISTS idx_handoff_pipelines_run ON handoff_pipelines (run_id)",
  "CREATE INDEX IF NOT EXISTS idx_handoff_stage_threads_pipeline_stage ON handoff_stage_threads (pipeline_id, stage, status)",
  "ALTER TABLE handoff_pipelines ADD COLUMN work_type TEXT NOT NULL DEFAULT 'backend'",
];

const PLAYBOOK_DREAMER_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS orchestrator_playbooks (playbook_id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL, description TEXT NOT NULL, domain TEXT NOT NULL, route_kind TEXT NOT NULL, base_work_type TEXT NOT NULL, stages_json TEXT NOT NULL, trigger_keywords_json TEXT NOT NULL, version INTEGER NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_orchestrator_playbooks_status_domain ON orchestrator_playbooks (status, domain)",
  "CREATE TABLE IF NOT EXISTS taste_exemplars (exemplar_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, domain TEXT NOT NULL, polarity TEXT NOT NULL, excerpt TEXT NOT NULL, reason TEXT NOT NULL, source_thread_id TEXT, created_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_taste_exemplars_domain_polarity ON taste_exemplars (domain, polarity, created_at DESC)",
  "CREATE TABLE IF NOT EXISTS dream_runs (dream_run_id TEXT PRIMARY KEY, trigger_kind TEXT NOT NULL, scanned_thread_count INTEGER NOT NULL, pushback_count INTEGER NOT NULL, golden_count INTEGER NOT NULL, proposals_created INTEGER NOT NULL, taste_added INTEGER NOT NULL, status TEXT NOT NULL, summary TEXT NOT NULL, started_at INTEGER NOT NULL, completed_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS morning_digest_proposals (proposal_id TEXT PRIMARY KEY, dream_run_id TEXT NOT NULL, project_id TEXT NOT NULL, kind TEXT NOT NULL, dedupe_key TEXT NOT NULL UNIQUE, title TEXT NOT NULL, summary TEXT NOT NULL, evidence_thread_ids_json TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, decided_at INTEGER)",
  "CREATE INDEX IF NOT EXISTS idx_morning_digest_status ON morning_digest_proposals (status, created_at DESC)",
];

const HANDOFF_TWO_TIER_MIGRATION_STATEMENTS: readonly string[] = [
  "ALTER TABLE handoff_pipelines ADD COLUMN coder_fix_attempts INTEGER",
  "ALTER TABLE handoff_pipelines ADD COLUMN fixer_escalation_attempts INTEGER",
];

const HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS: readonly string[] = [
  "ALTER TABLE handoff_pipelines ADD COLUMN parallel_research_enabled INTEGER",
];

const HANDOFF_V160_MIGRATION_STATEMENTS: readonly string[] = [
  "ALTER TABLE handoff_pipelines ADD COLUMN risk_tier TEXT",
  "ALTER TABLE handoff_pipelines ADD COLUMN quick_loop_eligible INTEGER",
  "CREATE TABLE IF NOT EXISTS finding_decisions (project_id TEXT NOT NULL, finding_id TEXT NOT NULL, disposition TEXT NOT NULL, sample_text TEXT NOT NULL, reason TEXT, created_at INTEGER NOT NULL, expires_at INTEGER, PRIMARY KEY (project_id, finding_id))",
  "CREATE TABLE IF NOT EXISTS autonomy_track_record (project_id TEXT NOT NULL, work_type TEXT NOT NULL, risk_tier TEXT NOT NULL, clean_streak INTEGER NOT NULL, total_clean INTEGER NOT NULL, total_failures INTEGER NOT NULL, total_reverts INTEGER NOT NULL, last_outcome TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (project_id, work_type, risk_tier))",
  "CREATE TABLE IF NOT EXISTS friction_log (friction_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, run_id TEXT NOT NULL, stage_key TEXT NOT NULL, category TEXT NOT NULL, summary TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_friction_log_project_created ON friction_log (project_id, created_at DESC)",
];

const NIGHT_REVIEWER_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS night_review_nights (night_id TEXT PRIMARY KEY, status TEXT NOT NULL, model TEXT NOT NULL, started_at INTEGER NOT NULL, completed_at INTEGER, runs_read INTEGER NOT NULL DEFAULT 0, new_lessons INTEGER NOT NULL DEFAULT 0, repeats INTEGER NOT NULL DEFAULT 0, skipped INTEGER NOT NULL DEFAULT 0, skipped_runs_json TEXT NOT NULL DEFAULT '[]', skip_reason TEXT, error TEXT, dry_run INTEGER NOT NULL DEFAULT 0)",
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_night_review_one_running ON night_review_nights (status) WHERE status = 'running'",
  "CREATE TABLE IF NOT EXISTS night_review_lessons (lesson_id TEXT PRIMARY KEY, night_id TEXT NOT NULL REFERENCES night_review_nights(night_id), title TEXT NOT NULL, when_text TEXT NOT NULL, cause TEXT NOT NULL, rule TEXT NOT NULL, owner_ru TEXT NOT NULL, target TEXT NOT NULL, scope TEXT NOT NULL, evidence_json TEXT NOT NULL, related_to TEXT REFERENCES night_review_lessons(lesson_id), hidden INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS night_review_lesson_runs (lesson_id TEXT NOT NULL REFERENCES night_review_lessons(lesson_id) ON DELETE CASCADE, run_id TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(lesson_id, run_id))",
  "CREATE TABLE IF NOT EXISTS night_review_lesson_variants (variant_id TEXT PRIMARY KEY, lesson_id TEXT NOT NULL REFERENCES night_review_lessons(lesson_id) ON DELETE CASCADE, run_id TEXT NOT NULL, night_id TEXT NOT NULL REFERENCES night_review_nights(night_id), title TEXT NOT NULL, when_text TEXT NOT NULL, cause TEXT NOT NULL, rule TEXT NOT NULL, owner_ru TEXT NOT NULL, target TEXT NOT NULL, scope TEXT NOT NULL, evidence_json TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS night_review_run_states (run_id TEXT PRIMARY KEY, evidence_hash TEXT NOT NULL, night_id TEXT NOT NULL REFERENCES night_review_nights(night_id), reviewed_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_night_review_lessons_night ON night_review_lessons (night_id, created_at)",
  "CREATE INDEX IF NOT EXISTS idx_night_review_lesson_runs_run ON night_review_lesson_runs (run_id, lesson_id)",
  "CREATE INDEX IF NOT EXISTS idx_night_review_variants_lesson ON night_review_lesson_variants (lesson_id, created_at)",
  "ALTER TABLE night_review_nights ADD COLUMN heartbeat_at INTEGER",
  "ALTER TABLE night_review_lessons ADD COLUMN prevention_json TEXT",
  "ALTER TABLE night_review_lessons ADD COLUMN taken_at INTEGER",
];

const SHADOW_DECISIONS_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS shadow_decisions (run_id TEXT NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL, project_id TEXT NOT NULL, today TEXT NOT NULL, proposed TEXT, answer TEXT, confidence REAL, latency_ms INTEGER NOT NULL, error TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (run_id, kind, subject))",
];

const DISTILLER_SUMMARY_MIGRATION_STATEMENTS: readonly string[] = [
  "ALTER TABLE distiller_training_events ADD COLUMN summary TEXT",
];

const PLAYBOOK_DREAMER_AUTHOR_MIGRATION_STATEMENTS: readonly string[] = [
  "ALTER TABLE taste_exemplars ADD COLUMN from_owner INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE morning_digest_proposals ADD COLUMN from_owner INTEGER NOT NULL DEFAULT 0",
];

const BIG_PLAN_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS big_plans (plan_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, plan_json TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_big_plans_status ON big_plans (status, created_at)",
];

const LEDGER_BY_SECTION_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS accepted_findings (number INTEGER PRIMARY KEY, project_id TEXT NOT NULL, host_id TEXT NOT NULL, folder TEXT NOT NULL, finding_id TEXT NOT NULL, disposition TEXT NOT NULL, sample_text TEXT NOT NULL, reason TEXT, created_at INTEGER NOT NULL, expires_at INTEGER, UNIQUE (project_id, host_id, folder, finding_id))",
  "INSERT OR IGNORE INTO accepted_findings (number, project_id, host_id, folder, finding_id, disposition, sample_text, reason, created_at, expires_at) SELECT rowid, project_id, '', '', finding_id, disposition, sample_text, reason, created_at, expires_at FROM finding_decisions",
  "CREATE TABLE IF NOT EXISTS section_track_record (project_id TEXT NOT NULL, host_id TEXT NOT NULL, folder TEXT NOT NULL, work_type TEXT NOT NULL, risk_tier TEXT NOT NULL, clean_streak INTEGER NOT NULL, total_clean INTEGER NOT NULL, total_failures INTEGER NOT NULL, total_reverts INTEGER NOT NULL, last_outcome TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (project_id, host_id, folder, work_type, risk_tier))",
  "INSERT OR IGNORE INTO section_track_record (project_id, host_id, folder, work_type, risk_tier, clean_streak, total_clean, total_failures, total_reverts, last_outcome, updated_at) SELECT project_id, '', '', work_type, risk_tier, clean_streak, total_clean, total_failures, total_reverts, last_outcome, updated_at FROM autonomy_track_record",
];

const PROJECT_CARD_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS pm_project_card_items (section_key TEXT NOT NULL, item_id TEXT NOT NULL, item_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (section_key, item_id))",
];

/** Statements 1–121, all that v1.24.1 shipped, in the order BB ran them. BB knows each one by its position. */
export const EARLIER_MIGRATION_STATEMENTS: readonly string[] = [
  ...CORE_BRIDGE_MIGRATION_STATEMENTS,
  ...DAG_SQLITE_MIGRATION_STATEMENTS,
  ...MEMORY_HUB_MIGRATION_STATEMENTS,
  ...PM_ROOM_MIGRATION_STATEMENTS,
  ...MEMORY_HUB_BITEMPORAL_MIGRATION_STATEMENTS,
  ...SPEC_PLANNER_MIGRATION_STATEMENTS,
  ...EXECUTION_POOL_MIGRATION_STATEMENTS,
  ...REVIEW_GATE_MIGRATION_STATEMENTS,
  ...DISTILLER_MIGRATION_STATEMENTS,
  ...HANDOFF_MIGRATION_STATEMENTS,
  ...PLAYBOOK_DREAMER_MIGRATION_STATEMENTS,
  ...M8_PORTFOLIO_MIGRATION_STATEMENTS,
  ...M9_GROWTH_PACKS_MIGRATION_STATEMENTS,
  ...HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
  ...HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
  ...HANDOFF_V160_MIGRATION_STATEMENTS,
  ...NIGHT_REVIEWER_MIGRATION_STATEMENTS,
  ...SHADOW_DECISIONS_MIGRATION_STATEMENTS,
  ...DISTILLER_SUMMARY_MIGRATION_STATEMENTS,
  ...PLAYBOOK_DREAMER_AUTHOR_MIGRATION_STATEMENTS,
  ...BIG_PLAN_MIGRATION_STATEMENTS,
  ...LEDGER_BY_SECTION_MIGRATION_STATEMENTS,
  ...PROJECT_CARD_MIGRATION_STATEMENTS,
];

/** Statements from 122 on: the runs of v2, their stages and the lesson each delivered run left. */
export const V2_MIGRATION_STATEMENTS: readonly string[] = [
  // One row per run. section_key is "" for a run about a whole project of BB.
  `CREATE TABLE IF NOT EXISTS v2_runs (
    run_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    section_key TEXT NOT NULL DEFAULT '',
    section_folder TEXT,
    parent_thread_id TEXT,
    environment_id TEXT,
    host_id TEXT,
    workspace_root TEXT,
    run_workspace_json TEXT,
    review_change_json TEXT,
    delivery_json TEXT,
    title TEXT NOT NULL,
    goal TEXT NOT NULL,
    status TEXT NOT NULL,
    stage TEXT NOT NULL,
    slices_json TEXT NOT NULL DEFAULT '[]',
    current_slice_index INTEGER NOT NULL DEFAULT 0,
    plan_attempts INTEGER NOT NULL DEFAULT 0,
    build_fix_count INTEGER NOT NULL DEFAULT 0,
    review_round INTEGER NOT NULL DEFAULT 0,
    review_fix_count INTEGER NOT NULL DEFAULT 0,
    strong_fix_count INTEGER NOT NULL DEFAULT 0,
    owner_grants INTEGER NOT NULL DEFAULT 0,
    stopped_at INTEGER,
    stop_reason TEXT,
    error TEXT,
    data_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER
  )`,
  // One row per stage. A warm repair is a new stage in its author's chat, so thread_id is not unique. It is null while
  // pending_spawn_json holds what BB was asked to start and has not answered. Unknown token counts stay null.
  `CREATE TABLE IF NOT EXISTS v2_stages (
    run_id TEXT NOT NULL REFERENCES v2_runs(run_id) ON DELETE CASCADE,
    stage_key TEXT NOT NULL,
    stage TEXT NOT NULL,
    slice_id TEXT,
    thread_id TEXT,
    role TEXT NOT NULL,
    provider_id TEXT,
    model TEXT,
    status TEXT NOT NULL,
    verdict TEXT,
    summary TEXT,
    pending_spawn_json TEXT,
    result_json TEXT,
    form_refusals INTEGER NOT NULL DEFAULT 0,
    tokens_total INTEGER,
    cache_read_tokens INTEGER,
    output_tokens INTEGER,
    under_reported_likely INTEGER,
    wall_ms INTEGER,
    data_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER,
    PRIMARY KEY (run_id, stage_key)
  )`,
  // No reference to v2_runs: a lesson outlives the record of its run. run_id as the key keeps it to one.
  `CREATE TABLE IF NOT EXISTS v2_lessons (
    run_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    section_key TEXT NOT NULL DEFAULT '',
    lesson TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS idx_v2_runs_project_status ON v2_runs (project_id, status, created_at)",
  "CREATE INDEX IF NOT EXISTS idx_v2_runs_status ON v2_runs (status, updated_at)",
  "CREATE INDEX IF NOT EXISTS idx_v2_runs_section ON v2_runs (section_key, created_at)",
  "CREATE INDEX IF NOT EXISTS idx_v2_runs_parent_thread ON v2_runs (parent_thread_id, created_at)",
  "CREATE INDEX IF NOT EXISTS idx_v2_stages_run ON v2_stages (run_id, created_at)",
  "CREATE INDEX IF NOT EXISTS idx_v2_stages_thread ON v2_stages (thread_id, created_at)",
  "CREATE INDEX IF NOT EXISTS idx_v2_lessons_section ON v2_lessons (project_id, section_key, created_at)",
];

/** What BB is given to run. */
export const ALL_MIGRATION_STATEMENTS: readonly string[] = [...EARLIER_MIGRATION_STATEMENTS, ...V2_MIGRATION_STATEMENTS];

export const EARLIER_STATEMENT_COUNT = 121;

/** The part of the logger used here. The caller hands it in, because this file imports nothing. */
export interface MigrationLog {
  debug(method: string, message: string, context?: unknown): void;
  info(method: string, message: string, context?: unknown): void;
  error(method: string, message: string, context?: unknown): void;
}

/**
 * Call before BB is given the statements. With one earlier statement too many or too few, every later one would take
 * another number, and a database that ran them so could not be put right: so nothing is migrated then.
 */
export function verifyEarlierTables(log: MigrationLog, earlier: readonly string[] = EARLIER_MIGRATION_STATEMENTS): void {
  const counts = { earlierCount: earlier.length, expectedCount: EARLIER_STATEMENT_COUNT, v2Count: V2_MIGRATION_STATEMENTS.length };
  log.debug("verify", "Checking the frozen database statements", counts);
  if (earlier.length !== EARLIER_STATEMENT_COUNT) {
    log.error("verify", "The number of frozen database statements has changed", counts);
    throw new Error("Frozen database statements: expected " + EARLIER_STATEMENT_COUNT + ", found " + earlier.length);
  }
  log.info("verify", "The v2 tables are ready to be migrated", counts);
}
