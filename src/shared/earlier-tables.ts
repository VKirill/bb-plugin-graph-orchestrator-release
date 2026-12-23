/**
 * Tables of the manual pipeline that v1.20.0 removed. BB counts and checks every statement a plugin ever ran, so they
 * stay as they were, word for word, and so does what they hold. Nothing reads or writes them any more.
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
