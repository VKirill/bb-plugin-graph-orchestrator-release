import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checksOf } from "@/tests/fixtures/project-checks";
import registerPluginServer from "@/server";
import {
  buildHierarchicalStagePrompt,
  formatStage0ChangeManifest,
} from "@/src/modules/execution-pool";
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";

function buildMockPipeline(overrides?: Partial<HandoffPipelineRecord>): HandoffPipelineRecord {
  return {
    pipelineId: "pipe_v080",
    runId: "run_v080",
    projectId: "proj_v080",
    environmentId: "env_real_checkout",
    workspaceRoot: "/workspace/demo-app",
    hostId: "host_mac",
    parentThreadId: "thr_parent_080",
    routeKind: "fix",
    workType: "backend",
    title: "Fix discount rounding edge case",
    goal: "Fix discount rounding edge case without breaking existing totals",
    status: "running",
    stage: "review_fanout",
    qualityLoopMode: "blockers-only",
    fixRound: 0,
    maxFixRounds: 2,
    autoEscalateFailures: 2,
    maxParallelWorkers: 3,
    pilotFirstRequired: false,
    allowGreenAutoAdvance: true,
    currentWaveIndex: 0,
    waveTasks: [],
    error: null,
    createdAt: 1,
    updatedAt: 1,
    completedAt: null,
    ...overrides,
  };
}

describe("v0.8.0 subthread nesting, shared environment inheritance, Stage-0 manifest, and mobile UI", () => {
  it("keeps Stage-0 change manifest bounded and free of raw diff hunks even for 200+ changed files", () => {
    const numstatLines: string[] = [];
    for (let i = 1; i <= 200; i += 1) {
      numstatLines.push(`${String(i)}\t${String(Math.floor(i / 2))}\tsrc/module-${String(i).padStart(3, "0")}/service.ts`);
    }
    const untrackedLines: string[] = [];
    for (let i = 1; i <= 10; i += 1) {
      untrackedLines.push(`tests/new-case-${String(i)}.test.ts`);
    }
    const manifest = formatStage0ChangeManifest({
      hostId: "host_mac",
      workspaceRoot: "/workspace/big-monorepo",
      headSha: "abcdef1234567890",
      numstatStdout: numstatLines.join("\n"),
      untrackedStdout: untrackedLines.join("\n"),
    });

    expect(manifest.length).toBeLessThanOrEqual(1800);
    expect(manifest).toContain("HEAD abcdef123456");
    expect(manifest).toContain("workspace /workspace/big-monorepo");
    expect(manifest).toContain("Changed files manifest: 210 files");
    expect(manifest).toContain("10 untracked");
    expect(manifest).toContain("src/module-200/service.ts (+200/-100)");
    expect(manifest).toContain("... and 195 more files");
    expect(manifest).not.toContain("@@ -");
    expect(manifest).not.toContain("diff --git");
  });

  it("includes shared workspace pointers and on-demand inspection guidance in critic prompts", () => {
    const pipeline = buildMockPipeline();
    const manifest = formatStage0ChangeManifest({
      hostId: "host_mac",
      workspaceRoot: "/workspace/demo-app",
      headSha: "9a8b7c6",
      numstatStdout: "14\t3\tsrc/pricing.ts\n",
    });
    const prompt = buildHierarchicalStagePrompt("review_fanout", pipeline, {
      criticKind: "code-critic",
      stage0Summary: manifest,
    });

    expect(prompt).toContain("Shared workspace root: /workspace/demo-app");
    expect(prompt).toContain("Shared BB environmentId: env_real_checkout");
    expect(prompt).toContain("Changed files manifest: 1 files (+14/-3)");
    expect(prompt).toContain("src/pricing.ts (+14/-3)");
    expect(prompt).toContain("do not expect raw multi-file diffs inline");
  });

  it("auto-inherits parentThreadId and real environmentId into child subthreads on stock threads.spawn", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "go-v080-stock-"));
    const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir });
    const spawnCalls: Array<Record<string, unknown>> = [];
    const hostWorkerArgvs: string[][] = [];
    const eventHandlers = new Map<string, (payload: unknown) => Promise<void> | void>();
    const registeredTools = new Map<string, { execute: (params: unknown, ctx: unknown) => Promise<unknown> | unknown }>();
    let spawnSeq = 0;

    const patchedBb = {
      ...host.bb,
      events: {
        on(event: string, handler: (payload: unknown) => Promise<void> | void) {
          eventHandlers.set(event, handler);
        },
      },
      agents: {
        ...host.bb.agents,
        registerTool(tool: { name: string; execute: (params: unknown, ctx: unknown) => Promise<unknown> | unknown }) {
          registeredTools.set(tool.name, tool);
          host.bb.agents.registerTool(tool as Parameters<typeof host.bb.agents.registerTool>[0]);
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
              const workerInput = input as { argv: string[]; secretScanMode?: string };
              const argv = workerInput.argv;
              hostWorkerArgvs.push(argv);
              const cmd = argv.join(" ");
              if (workerInput.secretScanMode !== undefined) {
                return {
                  exitCode: 0,
                  timedOut: false,
                  stdoutSnippet: "",
                  stderrSnippet: "",
                  secretScan: {
                    findings: [],
                    findingCount: 0,
                    findingsTruncated: false,
                    scanErrors: [],
                    scanErrorCount: 0,
                    scanErrorsTruncated: false,
                    scannedUntrackedFiles: 0,
                  },
                };
              }
              if (cmd === "git rev-parse --short HEAD" || cmd === "git merge-base HEAD main") {
                return { exitCode: 0, timedOut: false, stdoutSnippet: cmd.includes("merge-base") ? "d4e5f67\n" : "a1b2c3d\n", stderrSnippet: "" };
              }
              if (cmd === "git diff --numstat HEAD") {
                return { exitCode: 0, timedOut: false, stdoutSnippet: "12\t2\tsrc/pricing.ts\n", stderrSnippet: "" };
              }
              if (cmd === "git ls-files --others --exclude-standard") {
                return { exitCode: 0, timedOut: false, stdoutSnippet: "", stderrSnippet: "" };
              }
              return { exitCode: 0, timedOut: false, stdoutSnippet: "", stderrSnippet: "" };
            }
            if (method === "inspectProjectChecks") return { isUnderGit: true, hasCommits: true, ...checksOf(null) };
            if (method === "inspectRepoGrounding") {
              return {
                canonicalWorkspaceRoot: "/workspace/demo-app",
                hasSourceFiles: true,
                hasPackageOrBuildManifest: false,
                detectedStacks: [],
                entryPoints: [],
                symbols: [],
                astGrepAvailable: false,
                inspectedFileCount: 0,
                productMapMarkdown: null,
                architectureMarkdown: null,
                inFlightMarkdown: null,
                adrFiles: [],
                packageJsonRaw: null,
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
          get: async ({ threadId }: { threadId: string }) => ({
            id: threadId,
            projectId: "proj_v080",
            environmentId: "env_real_checkout",
            status: "active",
          }),
          spawn: async (args: Record<string, unknown>) => {
            spawnCalls.push(args);
            spawnSeq += 1;
            return { thread: { id: "thr_child_" + String(spawnSeq) } };
          },
        },
        environments: {
          ...host.bb.sdk.environments,
          get: async ({ environmentId }: { environmentId: string }) => ({
            id: environmentId,
            path: "/workspace/demo-app",
            hostId: "host_mac",
            isGitRepo: true,
            branchName: "main",
          }),
        },
      },
    };

    try {
      registerPluginServer(patchedBb as unknown as Parameters<typeof registerPluginServer>[0]);
      const startTool = registeredTools.get("graph_orchestrator_handoff_start");
      expect(startTool).toBeDefined();

      const rawResult = await startTool!.execute(
        {
          runId: "run_v080_stock",
          projectId: "proj_v080",
          routeKind: "fix",
          workType: "backend",
          title: "Verify subthread inheritance",
          goal: "Fix pricing calculation",
          pilotFirstRequired: false,
        },
        { threadId: "thr_parent_live", projectId: "proj_v080", signal: new AbortController().signal },
      );
      const parsed = JSON.parse(String(rawResult)) as {
        ok: boolean;
        pipeline: HandoffPipelineRecord;
      };

      expect(parsed.ok).toBe(true);
      expect(parsed.pipeline.parentThreadId).toBe("thr_parent_live");
      expect(parsed.pipeline.environmentId).toBe("env_real_checkout");
      expect(parsed.pipeline.workspaceRoot).toBe("/workspace/demo-app");
      expect(parsed.pipeline.hostId).toBe("host_mac");

      expect(spawnCalls.length).toBe(1);
      expect(spawnCalls[0]?.["parentThreadId"]).toBe("thr_parent_live");
      expect(spawnCalls[0]?.["parentNotifications"]).toBe("off");
      expect(spawnCalls[0]?.["environment"]).toEqual({
        type: "reuse",
        environmentId: "env_real_checkout",
      });

      const idleHandler = eventHandlers.get("thread.idle");
      expect(idleHandler).toBeDefined();
      await idleHandler!({
        thread: { id: "thr_child_1" },
        lastAssistantText: "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: Fixed pricing.\nHANDOFF_BLOCKERS: []",
      });

      expect(hostWorkerArgvs.some((argv) => argv.join(" ") === "git diff --check")).toBe(true);
      expect(hostWorkerArgvs.some((argv) => argv.join(" ") === "git diff --numstat HEAD")).toBe(true);
      expect(hostWorkerArgvs.some((argv) => argv.includes("--unified=2"))).toBe(false);

      expect(spawnCalls.length).toBe(2);
      for (const call of spawnCalls.slice(1)) {
        expect(call["parentThreadId"]).toBe("thr_parent_live");
        expect(call["parentNotifications"]).toBe("off");
        expect(call["environment"]).toEqual({
          type: "reuse",
          environmentId: "env_real_checkout",
        });
        expect(String(call["prompt"])).toContain("Changed files manifest: 1 files (+12/-2)");
        expect(String(call["prompt"])).toContain("src/pricing.ts (+12/-2)");
      }
    } finally {
      await host.harness.lifecycle.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("forwards parentThreadId and parentNotifications to experimental_vkSpawnKeyed in VK fork mode", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "go-v080-vk-"));
    const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir });
    const vkCalls: Array<Record<string, unknown>> = [];
    const registeredTools = new Map<string, { execute: (params: unknown, ctx: unknown) => Promise<unknown> | unknown }>();

    const patchedBb = {
      ...host.bb,
      agents: {
        ...host.bb.agents,
        registerTool(tool: { name: string; execute: (params: unknown, ctx: unknown) => Promise<unknown> | unknown }) {
          registeredTools.set(tool.name, tool);
          host.bb.agents.registerTool(tool as Parameters<typeof host.bb.agents.registerTool>[0]);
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
            throw new Error("Unexpected host method: " + method);
          },
        }),
      },
      sdk: {
        ...host.bb.sdk,
        threads: {
          ...host.bb.sdk.threads,
          experimental_vkSpawnKeyed: async (payload: Record<string, unknown>) => {
            vkCalls.push(payload);
            return { threadId: "thr_vk_child_1", reused: false };
          },
          get: async ({ threadId }: { threadId: string }) => ({
            id: threadId,
            projectId: "proj_vk",
            environmentId: "env_vk_checkout",
            status: "active",
          }),
        },
        environments: {
          ...host.bb.sdk.environments,
          get: async ({ environmentId }: { environmentId: string }) => ({
            id: environmentId,
            path: "/workspace/vk-repo",
            hostId: "host_mac",
            isGitRepo: true,
            branchName: "main",
          }),
        },
      },
    };

    try {
      registerPluginServer(patchedBb as unknown as Parameters<typeof registerPluginServer>[0]);
      const startTool = registeredTools.get("graph_orchestrator_handoff_start");
      expect(startTool).toBeDefined();

      await startTool!.execute(
        {
          runId: "run_v080_vk",
          projectId: "proj_vk",
          routeKind: "fix",
          workType: "backend",
          title: "Verify VK subthread nesting",
          goal: "Check VK spawn payload",
          pilotFirstRequired: false,
        },
        { threadId: "thr_vk_parent", projectId: "proj_vk", signal: new AbortController().signal },
      );

      expect(vkCalls.length).toBe(1);
      expect(vkCalls[0]?.["parentThreadId"]).toBe("thr_vk_parent");
      expect(vkCalls[0]?.["parentNotifications"]).toBe("off");
      expect(vkCalls[0]?.["environment"]).toEqual({
        type: "reuse",
        environmentId: "env_vk_checkout",
      });
    } finally {
      await host.harness.lifecycle.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("enforces scrollable full-page panel CSS and compact 28px composer trigger on mobile", () => {
    const css = readFileSync(path.resolve("app.css"), "utf8");
    const rootBlock = css.slice(css.indexOf(".go-root {"), css.indexOf(".go-header {"));
    expect(rootBlock).toContain("min-height: 0;");
    expect(rootBlock).toContain("height: 100%;");
    expect(rootBlock).toContain("overflow-y: auto;");
    expect(rootBlock).toContain(".go-root > *");
    expect(rootBlock).toContain("flex-shrink: 0;");

    const tabsBlock = css.slice(css.indexOf(".go-orchestrator-tabs,"), css.indexOf(".go-seg {"));
    expect(tabsBlock).toContain("touch-action: pan-x;");
    expect(tabsBlock).toContain("flex-shrink: 0;");

    const triggerBlock = css.slice(css.indexOf(".go-composer-trigger {"), css.indexOf(".go-composer-icon {"));
    expect(triggerBlock).toContain("width: 28px;");
    expect(triggerBlock).toContain("max-width: 28px;");
    expect(triggerBlock).toContain("height: 28px;");
  });
});
