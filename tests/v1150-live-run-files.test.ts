import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import registerPluginServer from "@/server";
import type { HandoffPipelineRecord, HandoffPipelineStatus, HandoffWaveTask } from "@/src/contracts/handoff-schemas";
import { liveRunFiles } from "@/src/modules/execution-pool";
import {
  DEFAULT_ORCHESTRATOR_SETTINGS,
  createPmRoomService,
  type PmRoomServiceOptions,
} from "@/src/modules/pm-room/server";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW_MS = 100 * DAY_MS;
const SHARED_PATH = "src/checkout/cart.ts";

function task(nodeId: string): HandoffWaveTask {
  return { nodeId, title: nodeId, prompt: "Do it.", waveIndex: 0, ownsPaths: ["src/" + nodeId + ".ts"], dependsOn: [] };
}

function pipeline(
  status: HandoffPipelineStatus,
  updatedAt: number,
  rest: Partial<HandoffPipelineRecord> = {},
): HandoffPipelineRecord {
  return { runId: "run-" + status, status, updatedAt, waveTasks: [task("K1")], ...rest } as HandoffPipelineRecord;
}

const listed = (record: HandoffPipelineRecord) => liveRunFiles([record], NOW_MS).map(entry => entry.nodeId);

describe("liveRunFiles", () => {
  it("lists the tasks of a running run however long ago it changed", () => {
    expect(liveRunFiles([pipeline("running", 0, { waveTasks: [task("K1"), task("K2")] })], NOW_MS)).toEqual([
      { runId: "run-running", nodeId: "K1", ownsPaths: ["src/k1.ts"] },
      { runId: "run-running", nodeId: "K2", ownsPaths: ["src/k2.ts"] },
    ]);
  });

  it("names the folder of a pattern, because the comparison knows no patterns", () => {
    const folder = { ...task("K1"), ownsPaths: ["src/jobs/**", "**/*.md"] };
    expect(liveRunFiles([pipeline("running", 0, { waveTasks: [folder] })], NOW_MS)[0]?.ownsPaths).toEqual(["src/jobs"]);
  });

  it.each(["paused", "awaiting_human"] as const)("lists a %s run for 3 days", (status) => {
    expect(listed(pipeline(status, NOW_MS - 3 * DAY_MS))).toEqual(["K1"]);
    expect(listed(pipeline(status, NOW_MS - 3 * DAY_MS - 1))).toEqual([]);
  });

  it.each(["completed", "failed"] as const)("does not list a %s run", (status) => {
    expect(listed(pipeline(status, NOW_MS))).toEqual([]);
  });

  it("does not list a task that was set aside", () => {
    const record = pipeline("running", NOW_MS, {
      waveTasks: [task("K1"), task("K2")],
      setAside: [{ tasks: [task("K2")], stuck: ["K2"], findings: [], branchName: null, files: [] }],
    });
    expect(listed(record)).toEqual(["K1"]);
  });
});

const INSPECTION = {
  canonicalWorkspaceRoot: "/workspace", section: { folder: "/workspace", top: null }, above: null, aiFactoryRules: [], aiFactoryConfig: null,
  hasSourceFiles: true,
  hasPackageOrBuildManifest: true,
  detectedStacks: [],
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

function groundingInput(projectId: string) {
  return {
    projectId,
    workspaceRoot: "/workspace",
    hostId: "host_test",
    candidateTitle: "Cart change",
    candidateKeywords: [],
    candidatePaths: [SHARED_PATH],
  };
}

describe("grounding and live handoff runs", () => {
  afterEach(() => vi.unstubAllGlobals());

  function service(extra: Partial<PmRoomServiceOptions>) {
    // Only the collaborators that groundProject reads are stubbed.
    return createPmRoomService({
      settingsService: { getSettings: async () => DEFAULT_ORCHESTRATOR_SETTINGS, getCommonSettings: async () => DEFAULT_ORCHESTRATOR_SETTINGS },
      coreBridgeService: { getEnvCatalogSecret: async () => null },
      codeIntelRepo: { probeCodeIntel: async () => ({ repowiseAvailable: false, gitnexusAvailable: false }) },
      callHost: { inspectRepoGrounding: async () => INSPECTION },
      pmSqliteRepo: { listBriefs: () => [] },
      ...extra,
    } as unknown as PmRoomServiceOptions);
  }

  it("adds the files of the given live runs of the project", async () => {
    const asked: string[] = [];
    const report = await service({
      listLiveRunFiles: ({ projectId, folder }) => {
        asked.push(projectId, folder!);
        return [{ runId: "run-live", nodeId: "K1", ownsPaths: [SHARED_PATH] }];
      },
    }).groundProject(groundingInput("proj-live"));

    expect(asked).toEqual(["proj-live", "/workspace"]);
    expect(report.inFlightCollisions).toEqual([{ runId: "run-live", nodeId: "K1", collidingPath: SHARED_PATH }]);
  });

  it("works as before without the function", async () => {
    const report = await service({}).groundProject(groundingInput("proj-live"));
    expect(report.inFlightCollisions).toEqual([]);
  });

  it("is wired to the stored handoff runs by the plugin server", async () => {
    vi.stubGlobal("fetch", async () => { throw new Error("offline"); });
    const dataDir = mkdtempSync(join(tmpdir(), "go-v1150-live-run-files-"));
    const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir });
    let spawnCounter = 0;
    const bb = {
      ...host.bb,
      events: { on() {} },
      hosts: {
        ...host.bb.hosts,
        experimental_client: () => ({
          call: async (method: string, input: unknown) => {
            if (method === "locateSections") return { sections: (input as { folders: string[] }).folders.map((folder) => ({ folder, top: null })) };
            if (method === "inspectRunSource") {
              return {
                kind: "not-a-repository", repoRoot: null, branch: null, headCommit: null,
                changedFiles: [], changedFileCount: 0, unfinishedOperation: null,
              };
            }
            if (method === "inspectRepoGrounding") {
              const { workspaceRoot } = input as { workspaceRoot: string };
              return { ...INSPECTION, canonicalWorkspaceRoot: workspaceRoot, section: { folder: workspaceRoot, top: null } };
            }
            throw new Error("Unexpected host method: " + method);
          },
        }),
      },
      sdk: {
        ...host.bb.sdk,
        threads: {
          ...host.bb.sdk.threads,
          spawn: async () => ({ thread: { id: "thr_v1150_live_" + String(++spawnCounter) } }),
        },
      },
    };

    try {
      registerPluginServer(bb as unknown as typeof host.bb);
      const callRpc = async <T>(method: string, input: unknown): Promise<T> =>
        await host.harness.behavior.callRpc(method, input) as T;
      const started = await callRpc<{ ok: boolean }>("handoffStartPipeline", {
        runId: "run_v1150_live",
        projectId: "proj_v1150",
        workspaceRoot: "/workspace",
        hostId: "host_test",
        routeKind: "fix",
        workType: "backend",
        title: "Change the cart",
        goal: "Change the cart.",
        waveTasks: [{ ...task("K1"), ownsPaths: [SHARED_PATH] }],
      });
      expect(started.ok).toBe(true);

      const own = await callRpc<{ inFlightCollisions: unknown[] }>("pmGroundProject", groundingInput("proj_v1150"));
      expect(own.inFlightCollisions).toEqual([{ runId: "run_v1150_live", nodeId: "K1", collidingPath: SHARED_PATH }]);
      // In another repository of the same project the file only has the same name.
      const section = await callRpc<{ inFlightCollisions: unknown[] }>("pmGroundProject", { ...groundingInput("proj_v1150"), workspaceRoot: "/another" });
      expect(section.inFlightCollisions).toEqual([]);
      const other = await callRpc<{ inFlightCollisions: unknown[] }>("pmGroundProject", groundingInput("proj_other"));
      expect(other.inFlightCollisions).toEqual([]);
    } finally {
      await host.harness.lifecycle.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
