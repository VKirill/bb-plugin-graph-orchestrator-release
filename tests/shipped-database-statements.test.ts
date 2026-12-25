import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { ALL_MIGRATION_STATEMENTS } from "@/server";
import { EARLIER_MIGRATION_STATEMENTS, V2_MIGRATION_STATEMENTS, verifyEarlierTables } from "@/src/shared/earlier-tables";
import { createLogger, type LogEntry } from "@/src/shared/logger";

/**
 * BB numbers database statements by position and never runs a number twice.
 * One statement edited, moved or added in the middle breaks every installed copy.
 * After a release with new statements at the end, raise both values together.
 */
const SHIPPED_COUNT = 108;
const SHIPPED_FINGERPRINT = "0764c495b64a8f402823759a7c1fc3b4a8c68ab9fd27030f07c224bcb3662d59";

describe("shipped database statements", () => {
  it("stay as they were released; new ones come after them", () => {
    const shipped = ALL_MIGRATION_STATEMENTS.slice(0, SHIPPED_COUNT);
    expect(shipped).toHaveLength(SHIPPED_COUNT);
    expect(createHash("sha256").update(shipped.join("\n;\n")).digest("hex")).toBe(SHIPPED_FINGERPRINT);
  });
});

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.shift()?.();
});

/** The runner of the test host records and checks every statement by position, as BB does. */
function migratedBy(): { db: Database.Database; migrate: (statements: readonly string[]) => void } {
  const dataDir = mkdtempSync(join(tmpdir(), "go-"));
  const { bb, harness } = createFakePluginHost({ dataDir, pluginId: "graph-orchestrator" });
  // The database is closed before its folder goes: Windows refuses to remove an open file.
  cleanups.push(() => harness.lifecycle.dispose(), () => rmSync(dataDir, { recursive: true, force: true }));
  const db = bb.storage.database();
  db.pragma("foreign_keys = ON");
  return { db, migrate: (statements) => bb.storage.migrate(db, [...statements]) };
}

const namesOf = (db: Database.Database, type: "table" | "index"): string[] =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = ? AND name LIKE ? ORDER BY name").all(type, type === "table" ? "v2_%" : "idx_v2_%") as Array<{ name: string }>)
    .map((row) => row.name);

const recorded = (db: Database.Database): number[] =>
  (db.prepare("SELECT id FROM _bb_migrations ORDER BY id").all() as Array<{ id: number }>).map((row) => row.id);

const addRun = (db: Database.Database): void => {
  db.prepare("INSERT INTO v2_runs (run_id, project_id, title, goal, status, stage, created_at, updated_at) VALUES ('r1', 'p1', 't', 'g', 'running', 'plan', 1, 1)").run();
  db.prepare("INSERT INTO v2_stages (run_id, stage_key, stage, role, status, created_at, updated_at) VALUES ('r1', 'plan', 'plan', 'planner', 'running', 1, 1)").run();
  db.prepare("INSERT INTO v2_lessons (run_id, project_id, lesson, created_at) VALUES ('r1', 'p1', 'l', 1)").run();
};

describe("the v2 tables", () => {
  it("are made in an empty database", () => {
    const { db, migrate } = migratedBy();
    migrate(ALL_MIGRATION_STATEMENTS);
    expect(namesOf(db, "table")).toEqual(["v2_lessons", "v2_runs", "v2_stages"]);
    expect(namesOf(db, "index")).toHaveLength(7);
    expect(recorded(db)).toEqual(ALL_MIGRATION_STATEMENTS.map((_, position) => position));
    addRun(db);
    expect(db.prepare("SELECT section_key, build_fix_count, slices_json, stopped_at FROM v2_runs").get())
      .toEqual({ section_key: "", build_fix_count: 0, slices_json: "[]", stopped_at: null });
    expect(db.prepare("SELECT thread_id, tokens_total FROM v2_stages").get()).toEqual({ thread_id: null, tokens_total: null });
  });

  it("are added to a database of v1.24.1, which keeps what it held", () => {
    const { db, migrate } = migratedBy();
    migrate(EARLIER_MIGRATION_STATEMENTS);
    db.prepare("INSERT INTO pm_project_card_items (section_key, item_id, item_json, created_at, updated_at) VALUES ('s', 'i', '{}', 1, 1)").run();
    migrate(ALL_MIGRATION_STATEMENTS);
    expect(db.prepare("SELECT item_id FROM pm_project_card_items").all()).toEqual([{ item_id: "i" }]);
    expect(recorded(db)).toEqual(ALL_MIGRATION_STATEMENTS.map((_, position) => position));
  });

  it("drop the stages of a removed run and keep its lesson", () => {
    const { db, migrate } = migratedBy();
    migrate(ALL_MIGRATION_STATEMENTS);
    addRun(db);
    db.prepare("DELETE FROM v2_runs").run();
    expect(db.prepare("SELECT COUNT(*) AS count FROM v2_stages").get()).toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM v2_lessons").get()).toEqual({ count: 1 });
  });
});

describe("the check before the statements go to BB", () => {
  const checked = (level: "debug" | "warn", earlier?: readonly string[]): { entries: LogEntry[]; check: () => void } => {
    const entries: LogEntry[] = [];
    const log = createLogger("EarlierTables", { level, sink: (entry) => entries.push(entry) });
    return { entries, check: () => verifyEarlierTables(log, earlier) };
  };
  const counts = { earlierCount: 121, expectedCount: 121, v2Count: V2_MIGRATION_STATEMENTS.length };

  it("says how many there are", () => {
    const { entries, check } = checked("debug");
    check();
    expect(entries.map((entry) => [entry.level, entry.scope + "." + entry.method, entry.context]))
      .toEqual([["debug", "EarlierTables.verify", counts], ["info", "EarlierTables.verify", counts]]);
  });

  it("says nothing at a higher log level", () => {
    const { entries, check } = checked("warn");
    check();
    expect(entries).toEqual([]);
  });

  it("stops when an earlier statement is missing, so that no later one takes its number", () => {
    const { entries, check } = checked("warn", EARLIER_MIGRATION_STATEMENTS.slice(1));
    expect(check).toThrow("expected 121, found 120");
    expect(entries.map((entry) => entry.level)).toEqual(["error"]);
  });
});
