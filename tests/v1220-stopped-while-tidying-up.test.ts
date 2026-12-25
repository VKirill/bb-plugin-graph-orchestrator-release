import { describe, expect, it, vi } from "vitest";
import { runWorkspaceSchema } from "@/src/contracts/run-workspace-schemas";
import { isDelivered } from "@/src/modules/execution-pool";
import { createV2DriverService } from "@/src/modules/execution-pool/server";
import { driverWithAgents } from "./fixtures/driver";

describe("a v2 run stopped while tidying up its working copy after delivery", () => {
  it("finishes releasing the copy on restart without delivering twice", async () => {
    const delivered = vi.fn(async () => ({
      ok: true,
      skipped: false,
      branchName: "feat/x",
      baseBranch: "main",
      commitSha: "a".repeat(40),
      pushed: true,
      prUrl: null,
      prCommented: false,
      mergedToBase: false,
      branchDeleted: false,
      worktreeCleaned: false,
      summary: "Delivered",
    }));
    const released = vi.fn(async () => ({ released: true, reason: null }));

    const env = driverWithAgents();
    try {
      env.runs.createRun({
        runId: "run-tidy",
        projectId: "proj",
        parentThreadId: "thr-owner",
        environmentId: "env-copy",
        hostId: "host",
        workspaceRoot: "/work/copy",
        runWorkspace: runWorkspaceSchema.parse({
          mode: "own",
          sourcePath: "/work/project",
          repoRoot: "/work/project",
          worktreePath: "/work/copy",
          branchName: "feat/tidy",
          baseCommit: "a".repeat(40),
          startBranch: "main",
          deliveredAt: 1_700_000_000_000,
        }),
        title: "Tidy run",
        goal: "Already delivered before crash",
        status: "running",
        stage: "deliver_run",
      });
      env.runs.journalStage({
        runId: "run-tidy",
        stageKey: "delivery:d-1",
        stage: "delivery",
        role: "program",
        status: "running",
      });
      expect(isDelivered(env.run("run-tidy"))).toBe(true);

      const restarted = createV2DriverService({
        runs: env.runs,
        bridge: {
          notifyThread: async () => ({ delivered: true }),
          publishRealtime: () => undefined,
          beginOperation: () => () => undefined,
        } as never,
        checks: { execute: async () => ({ ok: true }) },
        delivery: { deliverAndCleanup: delivered },
        release: { release: async () => ({ ok: true, behind: null }) },
        workspace: {
          prepare: async () => { throw new Error("unused"); },
          restoreReviewedFiles: async () => ({ files: [], savedAs: null }),
          release: released,
          releaseFinished: async () => ({ scanned: 0, cleaned: 0, keptActive: 0, cleanedEnvironmentIds: [], errors: [] }),
        },
        lessons: env.lessons,
        settings: { getSettings: async () => ({ roleModels: {} }) as never },
        models: { fillOpenRoles: async (m) => m },
        sections: { findSection: async () => { throw new Error("unused"); } },
      });

      await restarted.reconcileRunningRuns();
      await restarted.settled();

      expect(delivered).not.toHaveBeenCalled();
      expect(released).toHaveBeenCalledTimes(1);
      expect(env.run("run-tidy").status).toBe("completed");
    } finally {
      env.close();
    }
  });
});
