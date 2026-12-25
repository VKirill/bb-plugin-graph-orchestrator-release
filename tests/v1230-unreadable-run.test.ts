import type { BbPluginApi } from "@get-bb/plugin-sdk";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { createV2RunsSqliteRepo } from "@/src/modules/execution-pool/server";
import { ALL_MIGRATION_STATEMENTS } from "@/src/shared/earlier-tables";

it("a stored v2 run that cannot be read hides no other from the lists, and is named once", () => {
  const db = new Database(":memory:");
  for (const sql of ALL_MIGRATION_STATEMENTS) db.exec(sql);
  const bb = { storage: { database: () => db } } as unknown as BbPluginApi;
  const warn = vi.fn();
  const repo = createV2RunsSqliteRepo(bb, {
    db,
    logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() } as never,
  });
  for (const runId of ["old", "broken", "new"]) {
    repo.createRun({
      runId,
      projectId: "P",
      workspaceRoot: "/w",
      title: runId,
      goal: "g",
      status: "running",
      stage: "code_slices",
    });
  }
  db.prepare("UPDATE v2_runs SET run_workspace_json = '{\"mode\":\"own\",\"made\":\"by a later version\"}' WHERE run_id = 'broken'").run();
  const names = (runs: { runId: string }[]) => runs.map(({ runId }) => runId).sort();
  expect(names(repo.listRuns({ projectId: "P" }))).toEqual(["new", "old"]);
  expect(names(repo.listRunsByStatus("running"))).toEqual(["new", "old"]);
  expect(warn.mock.calls.map(([, , context]) => (context as { runId: string }).runId)).toEqual(["broken"]);
  // Asked for by its id, it says what is wrong with it instead of pretending it is a legacy v1 run.
  expect(() => repo.getRun("broken")).toThrow();
  db.close();
});
