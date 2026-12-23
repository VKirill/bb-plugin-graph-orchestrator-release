import type { BbPluginApi } from "@get-bb/plugin-sdk";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { createHandoffSqliteRepo } from "@/src/modules/execution-pool/server";

it("a stored run that cannot be read hides no other from the lists, and is named once", () => {
  const db = new Database(":memory:");
  const bb = {
    storage: { database: () => db, migrate: (target: Database.Database, statements: readonly string[]) => { for (const sql of statements) target.exec(sql); } },
  } as unknown as BbPluginApi;
  const warn = vi.fn();
  const repo = createHandoffSqliteRepo(bb, { logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() } as never });
  repo.migrate();
  for (const runId of ["old", "broken", "new"]) repo.createPipeline({
    runId, projectId: "P", environmentId: null, workspaceRoot: "/w", hostId: null, parentThreadId: null, routeKind: "fix", workType: "backend", title: runId, goal: "g",
    qualityLoopMode: "blockers-only", maxFixRounds: 2, autoEscalateFailures: 2, maxParallelWorkers: 2, pilotFirstRequired: false, allowGreenAutoAdvance: true, stage: "wave_exec", waveTasks: [],
  });
  db.prepare("UPDATE handoff_pipelines SET run_workspace_json = '{\"mode\":\"own\",\"made\":\"by a later version\"}' WHERE run_id = 'broken'").run();
  const names = (runs: { runId: string }[]) => runs.map(({ runId }) => runId).sort();
  expect(names(repo.listPipelines({ projectId: "P" }))).toEqual(["new", "old"]);
  expect(names(repo.listUnfinishedRuns({ projectId: "P" }))).toEqual(["new", "old"]);
  expect(warn.mock.calls.map(([, , context]) => (context as { runId: string }).runId)).toEqual(["broken"]);
  // Asked for by its name it says what is wrong with it.
  expect(() => repo.getPipelineByRunId("broken")).toThrow();
});
