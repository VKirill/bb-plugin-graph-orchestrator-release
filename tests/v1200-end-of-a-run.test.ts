import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import type { ReviewChange } from "@/src/contracts/run-workspace-schemas";
import { createHandoffDriverService, createHandoffSqliteRepo } from "@/src/modules/execution-pool/server";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length > 0) cleanups.pop()?.(); });

/** A small run through the driver, from its start to the message about its end. */
async function runToItsEnd(more: { start?: object; change?: Partial<ReviewChange>; delivered?: boolean } = {}): Promise<string> {
  const db = new Database(":memory:");
  cleanups.push(() => db.close());
  let now = 1_700_000_000_000;
  const nowFn = () => (now += 1);
  const repo = createHandoffSqliteRepo({ storage: {
    database: () => db, migrate: (target: Database.Database, statements: readonly string[]) => { for (const statement of statements) target.exec(statement); },
  } } as unknown as BbPluginApi, { nowFn });
  repo.migrate();
  const notices: string[] = [];
  let agents = 0;
  const driver = createHandoffDriverService({
    handoffRepo: repo, nowFn,
    executionPoolService: { spawnRoleThread: async ({ role }) => ({
      ok: true, role, threadId: "thr-" + String(agents += 1), reused: false, policyEnforcement: "stock-advisory", via: "stock-sqlite-key",
    }) },
    coreBridgeService: { publishRealtime: () => undefined, notifyThread: async ({ body }: { body: string }) => { notices.push(body); return { delivered: true, via: "vk-system-notice" }; } } as never,
    runStage0Check: async () => ({ ok: true, summary: "STAGE0 cwd=/copies/run commit=abc1234 source=environment-worktree", reviewChange: {
      patchPath: "p", baseCommit: "a".repeat(40), tree: "b".repeat(40), round: "r0", fileCount: 1, added: 1, deleted: 0, files: [{ path: "src/a.ts", added: 1, deleted: 0 }], ...more.change,
    } }),
    ...(more.delivered === false ? {} : { deliverAndCleanup: async () => ({ ok: true, skipped: false, summary: "Delivered on a branch." }) as never }),
  });
  const started = await driver.startPipeline({
    runId: "run-end", projectId: "proj-invented", workspaceRoot: "/copies/run", hostId: "host-invented", parentThreadId: "thr-owner", routeKind: "fix", title: "Invented", goal: "Repair src/a.ts.",
    waveTasks: [{ nodeId: "K1", title: "Repair", prompt: "Repair it.", waveIndex: 0, ownsPaths: ["src/a.ts"], dependsOn: [] }], ...more.start,
  });
  expect(started.ok).toBe(true);
  for (let step = 0; step < 8 && repo.getPipelineByRunId("run-end")!.status === "running"; step += 1) {
    const running = repo.listStageThreads(started.pipeline!.pipelineId).filter(({ status }) => status === "running");
    for (const { threadId } of running) await driver.handleThreadIdle({ threadId, lastAssistantText: "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: Done.\nHANDOFF_BLOCKERS: []\nHANDOFF_MERGE_LANE: green" });
  }
  expect(repo.getPipelineByRunId("run-end")!.status).toBe("completed");
  return notices.at(-1)!;
}

describe("the message about the end of a run", () => {
  it("names the settings the running product needs", async () => {
    expect(await runToItsEnd({ change: { newSettings: ["SHOP_KEY", "SHOP_URL"] } }))
      .toMatch(/ \| Delivered on a branch\. · the running product needs these new settings: SHOP_KEY, SHOP_URL$/);
    expect(await runToItsEnd()).toMatch(/ \| Delivered on a branch\.$/);
  });

  it("names the milestone the run was started for, also when nothing had to be delivered", async () => {
    const reminder = "this run was to complete the milestone \"Shop\": propose to the owner to tick it in the roadmap";
    expect(await runToItsEnd({ start: { milestone: "Shop" } })).toContain("Delivered on a branch. · " + reminder);
    expect(await runToItsEnd({ start: { milestone: "Shop" }, delivered: false })).toContain(reminder);
  });
});
