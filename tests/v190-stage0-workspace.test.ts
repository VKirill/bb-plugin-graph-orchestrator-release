import { describe, expect, it } from "vitest";
import { resolveStage0EnvironmentWorkspace } from "@/src/modules/execution-pool";
import { createRunStage0Service } from "@/src/modules/execution-pool/server";

describe("v1.9.0 Stage-0 workspace resolution", () => {
  it.each([
    {
      name: "the environment workspace is unresolved",
      environmentId: "env_unresolved_worktree",
      path: null,
      environmentHostId: "host_test",
      environmentProjectId: null,
    },
    {
      name: "another project's environment has the same path on another host",
      environmentId: "env_foreign_host",
      path: "/shared-checkout",
      environmentHostId: "host_other",
      environmentProjectId: "proj_other",
    },
  ])("waits for infrastructure instead of falling back to the shared repository when $name", async (scenario) => {
    const hostCalls: Array<{ workspaceRoot: string; argv: string[] }> = [];
    const stage0 = createRunStage0Service({
      executionHost: {
        inspectProjectChecks: async () => {
          throw new Error("should not inspect checks");
        },
        runZeroLeakWorker: async (input) => {
          hostCalls.push({ workspaceRoot: input.workspaceRoot, argv: [...input.argv] });
          throw new Error("should not run worker");
        },
        scanAddedSecrets: async () => {
          throw new Error("should not scan secrets");
        },
        writeReviewChange: async () => ({ ok: true, change: null, error: null }),
        restoreReviewedFiles: async () => ({ ok: true, files: [], error: null, savedAs: null }),
        checkArchitecture: async () => ({
          state: "none",
          problem: null,
          count: 0,
          countBefore: null,
          added: [],
          addedCount: 0,
          emptyAreas: [],
          uncoveredFiles: 0,
        }),
      },
      openStartingCode: () => ({ commit: null, run: async () => null, close: async () => undefined }),
      resolveEnvironmentWorkspace: async () => ({
        projectId: scenario.environmentProjectId,
        workspacePath: scenario.path,
        hostId: scenario.environmentHostId,
      }),
      resolveHostOfFolder: async () => "host_test",
    });

    const result = await stage0.execute({
      run: {
        pipelineId: "run_v190_stage0_unresolved_workspace",
        runId: "run_v190_stage0_unresolved_workspace",
        projectId: "proj_v190",
        routeKind: "fix",
        title: "Keep Stage-0 in the environment workspace",
        parentThreadId: null,
        environmentId: scenario.environmentId,
        workspaceRoot: "/shared-checkout",
        hostId: "host_test",
        fixRound: 0,
        runWorkspace: null,
        reviewChange: null,
      },
      stageKey: "stage0:r0",
    });

    expect(hostCalls).toEqual([]);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("stage0_infrastructure_wait");
    expect(result.error).toContain(scenario.environmentId);
    expect(result.summary).toContain("source=infrastructure-wait");
    expect(result.summary).not.toContain("/shared-checkout");
  });
});

describe("v1.9.0 Stage-0 environment folder decision", () => {
  const pipeline = { projectId: "proj_invented", workspaceRoot: "C:\\work\\app", hostId: "host_a" };
  const foreign = { projectId: "proj_other", workspacePath: "c:/work/app/", hostId: "host_a" };

  it("accepts another project's environment only for the same folder on the same known host", () => {
    expect(resolveStage0EnvironmentWorkspace(pipeline, foreign))
      .toEqual({ workspaceRoot: "c:/work/app/", hostId: "host_a" });
    expect(resolveStage0EnvironmentWorkspace(pipeline, { ...foreign, hostId: "host_b" })).toBeNull();
    expect(resolveStage0EnvironmentWorkspace(pipeline, { ...foreign, hostId: null })).toBeNull();
    expect(resolveStage0EnvironmentWorkspace({ ...pipeline, hostId: null }, foreign)).toBeNull();
    expect(resolveStage0EnvironmentWorkspace(pipeline, { ...foreign, workspacePath: "c:/work/other" })).toBeNull();
  });

  it("keeps using the project's own environment wherever it is", () => {
    const own = { projectId: "proj_invented", workspacePath: "/trees/app", hostId: "host_b" };
    expect(resolveStage0EnvironmentWorkspace(pipeline, own))
      .toEqual({ workspaceRoot: "/trees/app", hostId: "host_b" });
    expect(resolveStage0EnvironmentWorkspace(pipeline, { ...own, projectId: null, hostId: null }))
      .toEqual({ workspaceRoot: "/trees/app", hostId: "host_a" });
    expect(resolveStage0EnvironmentWorkspace(pipeline, { ...own, workspacePath: null })).toBeNull();
    expect(resolveStage0EnvironmentWorkspace(pipeline, null)).toBeNull();
  });
});
