import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import registerPluginServer from "@/server";
import { resolveStage0EnvironmentWorkspace } from "@/src/modules/execution-pool";

describe("v1.9.0 Stage-0 workspace resolution", () => {
  it.each([
    { name: "the environment workspace is unresolved", environmentId: "env_unresolved_worktree",
      path: null, environmentHostId: "host_test", environmentProjectId: undefined },
    { name: "another project's environment has the same path on another host", environmentId: "env_foreign_host",
      path: "/shared-checkout", environmentHostId: "host_other", environmentProjectId: "proj_other" },
  ])("waits for infrastructure instead of falling back to the shared repository when $name", async (scenario) => {
    const dataDir = mkdtempSync(join(tmpdir(), "go-v190-stage0-workspace-"));
    const eventHandlers = new Map<string, (payload: unknown) => Promise<void> | void>();
    const hostCalls: Array<{ workspaceRoot: string; argv: string[] }> = [];
    let spawnCounter = 0;
    const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir });
    const patchedBb = {
      ...host.bb,
      events: {
        on(event: string, handler: (payload: unknown) => Promise<void> | void) {
          eventHandlers.set(event, handler);
        },
      },
      hosts: {
        ...host.bb.hosts,
        experimental_client: () => ({
          call: async (method: string, input: unknown) => {
            if (method === "locateSections") return { sections: (input as { folders: string[] }).folders.map((folder) => ({ folder, top: null })) };
            if (method === "inspectRunSource") {
              // These tests are about the source folder itself, so the run gets no copy of its own.
              return {
                kind: "not-a-repository", repoRoot: null, branch: null, headCommit: null,
                changedFiles: [], changedFileCount: 0, unfinishedOperation: null,
              };
            }
            if (method === "runZeroLeakWorker") {
              const workerInput = input as { workspaceRoot: string; argv: string[] };
              hostCalls.push({
                workspaceRoot: workerInput.workspaceRoot,
                argv: [...workerInput.argv],
              });
              return {
                launched: true,
                exitCode: 0,
                timedOut: false,
                durationMs: 1,
                exposedEnvKeys: [],
                stdoutSnippet: "",
                stderrSnippet: "",
              };
            }
            if (method === "inspectRepoGrounding") {
              return {
                canonicalWorkspaceRoot: "/unresolved",
                hasSourceFiles: true,
                hasPackageOrBuildManifest: true,
                detectedStacks: ["typescript"],
                entryPoints: [],
                symbols: [],
                astGrepAvailable: false,
                inspectedFileCount: 1,
                productMapMarkdown: null,
                architectureMarkdown: null,
                inFlightMarkdown: null,
                adrFiles: [],
                roadmapMarkdown: null,
                ideasMarkdown: null,
                rulesMarkdown: null,
                packageJsonRaw: null,
                aiFactoryDescriptionMarkdown: null,
                aiFactoryArchitectureMarkdown: null,
                aiFactoryRoadmapMarkdown: null,
              };
            }
            throw new Error("Unexpected host method: " + method);
          },
        }),
      },
      sdk: {
        ...host.bb.sdk,
        threads: {
          ...host.bb.sdk.threads,
          spawn: async () => {
            spawnCounter += 1;
            return { thread: { id: "thr_stage0_workspace_worker_" + String(spawnCounter) } };
          },
        },
        environments: {
          ...host.bb.sdk.environments,
          get: async ({ environmentId }: { environmentId: string }) => ({
            id: environmentId,
            projectId: scenario.environmentProjectId,
            path: scenario.path,
            hostId: scenario.environmentHostId,
            isGitRepo: true,
            branchName: "handoff/test-branch",
          }),
        },
      },
    };

    try {
      registerPluginServer(patchedBb as unknown as typeof host.bb);
      const callRpc = async <T>(method: string, input: unknown): Promise<T> =>
        await host.harness.behavior.callRpc(method, input) as T;
      const started = await callRpc<{ ok: boolean }>("handoffStartPipeline", {
        runId: "run_v190_stage0_unresolved_workspace",
        projectId: "proj_v190",
        environmentId: scenario.environmentId,
        workspaceRoot: "/shared-checkout",
        hostId: "host_test",
        routeKind: "fix",
        workType: "backend",
        title: "Keep Stage-0 in the environment workspace",
        goal: "Verify unresolved environment workspace handling.",
        waveTasks: [{
          nodeId: "workspace-node",
          title: "Implement the slice",
          prompt: "Implement the assigned slice.",
          waveIndex: 0,
          ownsPaths: ["src/example.ts"],
          dependsOn: [],
        }],
      });
      expect(started.ok).toBe(true);
      expect(spawnCounter).toBe(1);

      const idleHandler = eventHandlers.get("thread.idle");
      expect(idleHandler).toBeDefined();
      await idleHandler!({
        thread: { id: "thr_stage0_workspace_worker_1" },
        lastAssistantText: "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: Slice complete.\nHANDOFF_BLOCKERS: []",
      });

      expect(hostCalls).toEqual([]);
      const status = await callRpc<{
        stageThreads: Array<{ stage: string; verdict: string | null; summary: string | null; error: string | null }>;
      }>("handoffGetStatus", { runId: "run_v190_stage0_unresolved_workspace" });
      const stage0Row = status.stageThreads.find((row) => row.stage === "stage0_verify");
      expect(stage0Row?.verdict).toBe("fail");
      expect(stage0Row?.error).toContain("stage0_infrastructure_wait");
      expect(stage0Row?.error).toContain(scenario.environmentId);
      expect(stage0Row?.summary).toContain("source=infrastructure-wait");
      expect(stage0Row?.summary).not.toContain("/shared-checkout");
    } finally {
      await host.harness.lifecycle.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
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
