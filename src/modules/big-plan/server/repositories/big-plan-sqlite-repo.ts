import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { type BigPlan, bigPlanSchema } from "@/src/contracts/big-plan-schemas";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";

/** Appended to the statements every installation has run: never change or reorder one. */
export const BIG_PLAN_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS big_plans (plan_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, plan_json TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_big_plans_status ON big_plans (status, created_at)",
];

export interface BigPlanSqliteRepo {
  get(planId: string): BigPlan | null;
  /** The latest first. `isOpen`: running or paused. */
  list(of?: { projectId?: string | undefined; isOpen?: boolean | undefined }): BigPlan[];
  /** Open ones, and those that ended without the chat having heard of it. */
  listUnfinished(): BigPlan[];
  /** Refuses a planId that is taken. */
  add(plan: BigPlan): void;
  save(plan: BigPlan): void;
  /**
   * Another value whenever anything in the database of this plugin has been written, by whatever part of it. The plugin
   * has one connection, and SQLite counts what was changed over it.
   */
  stateOfStore(): string;
}

interface Row { plan_id: string; plan_json: string }

export function createBigPlanSqliteRepo(bb: Pick<BbPluginApi, "storage">, logger: Pick<StructuredLogger, "warn"> = createLogger("BigPlanRepo")): BigPlanSqliteRepo {
  const db = (): Database.Database => bb.storage.database() as Database.Database;
  /** A connection that was opened anew counts from the beginning. */
  const opened = { connection: null as Database.Database | null, times: 0 };
  const planOf = ({ plan_json }: Row): BigPlan => bigPlanSchema.parse(JSON.parse(plan_json));
  /** One that cannot be read holds no other: every start, every screen and every sweep reads the list. */
  const readable = (rows: Row[]): BigPlan[] => rows.flatMap((row) => {
    try {
      return [planOf(row)];
    } catch (error) {
      logger.warn("list", "A stored plan cannot be read", { planId: row.plan_id, error: error instanceof Error ? error.message.slice(0, 500) : String(error) });
      return [];
    }
  });
  return {
    get(planId) {
      const row = db().prepare("SELECT plan_id, plan_json FROM big_plans WHERE plan_id = ?").get(planId) as Row | undefined;
      return row === undefined ? null : planOf(row);
    },
    stateOfStore() {
      const connection = db();
      if (opened.connection !== connection) Object.assign(opened, { connection, times: opened.times + 1 });
      const { written } = connection.prepare("SELECT total_changes() AS written").get() as { written: number };
      return [opened.times, written, connection.pragma("data_version", { simple: true })].join(":");
    },
    list({ projectId, isOpen } = {}) {
      const conditions = [
        ...(projectId === undefined ? [] : ["project_id = ?"]),
        ...(isOpen === undefined ? [] : [(isOpen ? "" : "NOT ") + "status IN ('running', 'paused')"]),
      ];
      const rows = db().prepare("SELECT plan_id, plan_json FROM big_plans" + (conditions.length === 0 ? "" : " WHERE " + conditions.join(" AND ")) + " ORDER BY created_at DESC, plan_id")
        .all(...(projectId === undefined ? [] : [projectId])) as Row[];
      return readable(rows);
    },
    listUnfinished: () => readable(db().prepare("SELECT plan_id, plan_json FROM big_plans WHERE status IN ('running', 'paused') OR " +
      "(status = 'completed' AND json_extract(plan_json, '$.endToldAt') IS NULL) ORDER BY created_at, plan_id").all() as Row[]),
    add(plan) {
      const { planId, projectId, status, createdAt } = bigPlanSchema.parse(plan);
      db().prepare("INSERT INTO big_plans (plan_id, project_id, status, created_at, plan_json) VALUES (?, ?, ?, ?, ?)")
        .run(planId, projectId, status, createdAt, JSON.stringify(plan));
    },
    save(plan) {
      const { planId, status } = bigPlanSchema.parse(plan);
      db().prepare("UPDATE big_plans SET status = ?, plan_json = ? WHERE plan_id = ?").run(status, JSON.stringify(plan), planId);
    },
  };
}
