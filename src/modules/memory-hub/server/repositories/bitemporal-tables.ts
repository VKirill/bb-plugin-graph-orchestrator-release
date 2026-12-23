/**
 * Tombstones of wiki pages, the dead ends of runs and the times of edges. They come after the tables of core-bridge,
 * the manual pipeline, the memory and pm-room: BB counts and checks every statement a plugin ever ran, so none of them
 * may change or move.
 */
export const MEMORY_HUB_BITEMPORAL_MIGRATION_STATEMENTS: readonly string[] = [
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
