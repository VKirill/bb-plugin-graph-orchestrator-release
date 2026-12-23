import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import type { ShadowDecision, ShadowKind } from "../../models/shadow-decisions";

export const SHADOW_DECISIONS_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS shadow_decisions (run_id TEXT NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL, project_id TEXT NOT NULL, today TEXT NOT NULL, proposed TEXT, answer TEXT, confidence REAL, latency_ms INTEGER NOT NULL, error TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (run_id, kind, subject))",
];

export interface ShadowDecisionsSqliteRepo {
  save(decisions: readonly ShadowDecision[]): void;
  /** Puts the answers about one review in the place of those about its earlier form. */
  replaceFindings(runId: string, threadId: string, decisions: readonly ShadowDecision[]): void;
  /** The latest first. */
  list(limit: number): ShadowDecision[];
}

export function createShadowDecisionsSqliteRepo(bb: BbPluginApi, options: { db?: Database.Database } = {}): ShadowDecisionsSqliteRepo {
  const database = (): Database.Database => options.db ?? (bb.storage.database() as unknown as Database.Database);
  function insertAll(db: Database.Database, decisions: readonly ShadowDecision[]): void {
    const insert = db.prepare(
      "INSERT OR REPLACE INTO shadow_decisions (run_id, kind, subject, project_id, today, proposed, answer, confidence, latency_ms, error, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const d of decisions) {
      insert.run(d.runId, d.kind, d.subject, d.projectId, d.today, d.proposed, d.answer, d.confidence, d.latencyMs, d.error, d.createdAt);
    }
  }
  return {
    save(decisions) {
      const db = database();
      db.transaction(() => insertAll(db, decisions))();
    },
    replaceFindings(runId, threadId, decisions) {
      const db = database();
      const prefix = threadId + "#";
      db.transaction(() => {
        db.prepare("DELETE FROM shadow_decisions WHERE run_id = ? AND kind = 'finding_effect' AND substr(subject, 1, ?) = ?").run(runId, prefix.length, prefix);
        insertAll(db, decisions);
      })();
    },
    list(limit) {
      const rows = database().prepare("SELECT * FROM shadow_decisions ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit) as Array<{
        run_id: string; kind: ShadowKind; subject: string; project_id: string; today: string; proposed: string | null; answer: string | null;
        confidence: number | null; latency_ms: number; error: string | null; created_at: number;
      }>;
      return rows.map((row) => ({
        runId: row.run_id, kind: row.kind, subject: row.subject, projectId: row.project_id, today: row.today, proposed: row.proposed,
        answer: row.answer, confidence: row.confidence, latencyMs: row.latency_ms, error: row.error, createdAt: row.created_at,
      }));
    },
  };
}
