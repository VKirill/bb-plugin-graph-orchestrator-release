import { describe, expect, it } from "vitest";
import { driverWithAgents } from "./fixtures/driver";

describe("v2 running-pipeline pending_spawn recovery", () => {
  it("replays a journaled pending_spawn stage on reconcileRunningRuns without double-spawning", async () => {
    const env = driverWithAgents({
      bridge: {
        inspectThreadCompletion: async ({ threadId }) => ({
          threadId,
          state: "running",
          output: null,
          error: null,
          lastActivityAt: Date.now(),
        }),
      },
    });
    try {
      env.runs.createRun({
        runId: "run-spawn-rec",
        projectId: "proj",
        parentThreadId: "thr-owner",
        environmentId: "env-copy",
        hostId: "host",
        workspaceRoot: "/work/copy",
        title: "Spawn recovery",
        goal: "Recover pending spawn",
        status: "running",
        stage: "plan_slices",
      });
      env.runs.journalStage({
        runId: "run-spawn-rec",
        stageKey: "plan:p-1",
        stage: "plan",
        role: "planner",
        status: "pending_spawn",
        pendingSpawn: {
          way: "spawn",
          requestedAt: 1_700_000_000_000,
          spec: {
            threadKey: "go2:run-spawn-rec:plan:p-1",
            role: "research-readonly",
            title: "Plan: Spawn recovery",
            prompt: "Plan the work.",
            projectId: "proj",
            environmentId: "env-copy",
            parentThreadId: "thr-owner",
            access: "explore",
            extraMetadata: { v2RunId: "run-spawn-rec", v2StageKey: "plan:p-1", v2Stage: "plan" },
          },
        },
      });

      await env.driver.reconcileRunningRuns();
      await env.driver.settled();

      expect(env.spawned).toHaveLength(1);
      const stage = env.runs.getStage("run-spawn-rec", "plan:p-1");
      expect(stage?.status).toBe("running");
      expect(stage?.pendingSpawn).toBeNull();
      expect(stage?.threadId).toBe("thr-1");

      // Second reconcile while still active does NOT spawn again
      const prevSpawnCount = env.spawned.length;
      await env.driver.reconcileRunningRuns();
      await env.driver.settled();
      expect(env.spawned.length).toBe(prevSpawnCount);
    } finally {
      env.close();
    }
  });
});
