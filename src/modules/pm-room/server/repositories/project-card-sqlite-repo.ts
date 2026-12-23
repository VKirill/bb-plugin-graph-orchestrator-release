import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { type StoredCardItem, storedCardItemSchema } from "../../models/project-card";

/** Appended to the statements every installation has run: never change or reorder one. */
export const PROJECT_CARD_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS pm_project_card_items (section_key TEXT NOT NULL, item_id TEXT NOT NULL, item_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (section_key, item_id))",
];

export interface ProjectCardSqliteRepo {
  /** In the order in which the lines came onto the card. */
  list(sectionKey: string): StoredCardItem[];
  save(sectionKey: string, item: StoredCardItem, nowMs: number): void;
  drop(sectionKey: string, itemId: string): void;
}

export function createProjectCardSqliteRepo(
  bb: Pick<BbPluginApi, "storage">, logger: Pick<StructuredLogger, "warn"> = createLogger("ProjectCardRepo"),
): ProjectCardSqliteRepo {
  const db = (): Database.Database => bb.storage.database() as Database.Database;
  return {
    list(sectionKey) {
      const rows = db().prepare("SELECT item_id, item_json FROM pm_project_card_items WHERE section_key = ? ORDER BY created_at, rowid").all(sectionKey) as { item_id: string; item_json: string }[];
      // One line a newer version wrote must not hide the rules beside it.
      return rows.flatMap(({ item_id, item_json }) => {
        try {
          return [storedCardItemSchema.parse(JSON.parse(item_json))];
        } catch (error) {
          logger.warn("list", "A line of a project card cannot be read", { sectionKey, itemId: item_id, error: error instanceof Error ? error.message.slice(0, 500) : String(error) });
          return [];
        }
      });
    },
    save(sectionKey, item, nowMs) {
      db().prepare("INSERT INTO pm_project_card_items (section_key, item_id, item_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (section_key, item_id) DO UPDATE SET item_json = excluded.item_json, updated_at = excluded.updated_at")
        .run(sectionKey, item.id, JSON.stringify(storedCardItemSchema.parse(item)), nowMs, nowMs);
    },
    drop(sectionKey, itemId) {
      db().prepare("DELETE FROM pm_project_card_items WHERE section_key = ? AND item_id = ?").run(sectionKey, itemId);
    },
  };
}
