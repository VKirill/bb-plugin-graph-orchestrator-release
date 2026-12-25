import Database from "better-sqlite3";
import { expect, it } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createV2RunsSqliteRepo } from "@/src/modules/execution-pool/server";
import { ALL_MIGRATION_STATEMENTS } from "@/src/shared/earlier-tables";

it("a list of ended runs is cut by when they ended, not by when they began", () => {
  const db = new Database(":memory:");
  for (const statement of ALL_MIGRATION_STATEMENTS) db.exec(statement);
  let now = 0;
  const repo = createV2RunsSqliteRepo(
    { storage: { database: () => db } } as unknown as BbPluginApi,
    { db, nowFn: () => now },
  );
  const begin = (runId: string): string => {
    now += 1;
    return repo.createRun({
      runId,
      projectId: "P",
      title: runId,
      goal: runId,
      status: "running",
      stage: "code_slices",
    }).run.runId;
  };
  const end = (runId: string): void => {
    now += 1;
    repo.updateRun(runId, { stage: "deliver_run", status: "completed", completedAt: now });
  };
  const waitsLong = begin("waits-long");
  for (const runId of ["b", "c", "d"]) end(begin(runId));
  end(waitsLong);
  expect(repo.listRuns({ status: "completed", limit: 2 }).map(({ runId }) => runId)).toEqual(["waits-long", "d"]);
  // Every other list still goes by when a run began.
  expect(repo.listRuns({ limit: 2 }).map(({ runId }) => runId)).toEqual(["d", "c"]);
  db.close();
});
