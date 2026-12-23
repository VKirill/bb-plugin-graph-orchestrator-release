import Database from "better-sqlite3";
import { expect, it } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createHandoffSqliteRepo } from "@/src/modules/execution-pool/server";

it("a list of ended runs is cut by when they ended, not by when they began", () => {
  const db = new Database(":memory:");
  let now = 0;
  const repo = createHandoffSqliteRepo({
    storage: { database: () => db, migrate: (target: Database.Database, statements: readonly string[]) => { for (const statement of statements) target.exec(statement); } },
  } as unknown as BbPluginApi, { nowFn: () => now });
  repo.migrate();
  const begin = (runId: string): string => {
    now += 1;
    return repo.createPipeline({
      runId, projectId: "P", environmentId: null, workspaceRoot: null, hostId: null, parentThreadId: null, routeKind: "feature",
      title: runId, goal: runId, qualityLoopMode: "blockers-only", maxFixRounds: 2, autoEscalateFailures: 2, maxParallelWorkers: 1,
      pilotFirstRequired: false, allowGreenAutoAdvance: true, stage: "wave_exec", waveTasks: [],
    }).pipelineId;
  };
  const end = (pipelineId: string): void => {
    now += 1;
    repo.updatePipelineState({ pipelineId, stage: "done", status: "completed", completedAt: now });
  };
  const waitsLong = begin("waits-long");
  for (const runId of ["b", "c", "d"]) end(begin(runId));
  end(waitsLong);
  expect(repo.listPipelines({ status: "completed", limit: 2 }).map(({ runId }) => runId)).toEqual(["waits-long", "d"]);
  // Every other list still goes by when a run began.
  expect(repo.listPipelines({ limit: 2 }).map(({ runId }) => runId)).toEqual(["d", "c"]);
});
