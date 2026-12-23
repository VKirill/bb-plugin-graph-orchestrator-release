import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCoreBridgeService } from "@/src/modules/core-bridge/server";
import {
  createCodeIntelRepo,
  createPmHostClientRepo,
  createPmRoomService,
  createPmSqliteRepo,
  createSettingsKvRepo,
  createSettingsService,
} from "@/src/modules/pm-room/server";
import { cardInMemory } from "./support/project-card";

interface Env { id: string; projectId: string; hostId: string; path: string }

let dataDir: string;
let root: string;
let host: ReturnType<typeof createFakePluginHost>;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "go-place-data-"));
  root = mkdtempSync(join(tmpdir(), "go-place-"));
});

afterEach(async () => {
  await host?.harness.lifecycle.dispose();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

/** BB knows these environments and chats; the default checkout of proj-a is on host_default. */
function pmRoom(environments: Env[], threads: Record<string, { projectId: string; environmentId: string | null }> = {}) {
  host = createFakePluginHost({ dataDir, pluginId: "graph-orchestrator" });
  // BB hands out plain objects here; the harness hands out callable ones, which the bridge does not take for an area.
  const sdk = {
    environments: {
      get: async ({ environmentId }: { environmentId: string }) => {
        const found = environments.find((env) => env.id === environmentId);
        if (found === undefined) throw new Error("not found");
        return { ...found, isGitRepo: true, branchName: null };
      },
      list: async ({ projectId }: { projectId?: string }) =>
        environments.filter((env) => env.projectId === projectId).map((env) => ({ ...env, status: "ready" })),
    },
    threads: { get: async ({ threadId }: { threadId: string }) => threads[threadId] },
  };
  const bb = new Proxy(host.bb, { get: (target, key) => (key === "sdk" ? sdk : Reflect.get(target, key) as unknown) });
  const coreBridgeService = createCoreBridgeService(bb);
  const pmSqliteRepo = createPmSqliteRepo(host.bb);
  pmSqliteRepo.migrate();
  const client = createPmHostClientRepo(host.bb, { allowLocalHostFallback: true });
  const inspect = vi.fn(async (input: Parameters<typeof client.inspectRepoGrounding>[0]) => ({
    ...await client.inspectRepoGrounding({ ...input, workspaceRoot: root }, { hostId: "local" }),
    canonicalWorkspaceRoot: input.workspaceRoot,
  }));
  const write = vi.fn(async (input: { workspaceRoot: string }, _options: { hostId: string }) =>
    ({ ok: true, reasonCode: null, canonicalWorkspaceRoot: input.workspaceRoot, writtenFiles: [] }));
  const make = (callHost: unknown) => createPmRoomService({ projectCardService: cardInMemory(),
    checkArchitecture: () => Promise.reject(new Error("nobody asked for the architecture")),
    inspectCarefulPaths: () => Promise.reject(new Error("nobody named a careful path")),
    pmSqliteRepo,
    settingsService: createSettingsService({ settingsKvRepo: createSettingsKvRepo({ coreBridgeService }), coreBridgeService }),
    codeIntelRepo: createCodeIntelRepo({ timeoutMs: 100 }),
    memoryHubService: { syncProjectWiki: async () => undefined } as never,
    coreBridgeService,
    callHost: callHost as never,
    nowFn: () => 1,
  });
  return {
    service: make({ inspectRepoGrounding: inspect, writePmPlanningArtifacts: write, inspectProjectRules: async () => { throw new Error("unused"); } }),
    real: make(client),
    written: () => write.mock.calls.map(([input, options]) => options.hostId + ":" + input.workspaceRoot),
  };
}

const DEFAULT_A: Env = { id: "env_a", projectId: "proj-a", hostId: "host_default", path: "/work/a" };
const FOREIGN: Env = { id: "env_b", projectId: "proj-b", hostId: "host_other", path: "/work/b" };
const idea = { projectId: "proj-a", kind: "idea", title: "Dark mode" } as const;

describe("project, environment, machine and folder belong together", () => {
  it("refuses an environment of another project before anything is written", async () => {
    const room = pmRoom([DEFAULT_A, FOREIGN]);
    await expect(room.service.saveIdeaOrMilestone({ ...idea, environmentId: "env_b" })).rejects.toThrow("proj-b");
    expect(room.written()).toEqual([]);
  });

  it("does not take the default checkout when the named environment is gone", async () => {
    const room = pmRoom([DEFAULT_A]);
    await expect(room.service.saveIdeaOrMilestone({ ...idea, environmentId: "env_gone" })).rejects.toThrow("env_gone");
    await expect(room.service.onboardProject({ projectId: "proj-a", environmentId: "env_gone", primaryGoal: "g" })).rejects.toThrow("env_gone");
    expect(room.written()).toEqual([]);
    expect((await room.service.getProjectPassport({ projectId: "proj-a", environmentId: "env_gone" })).connected).toBe(false);
  });

  it("refuses a folder or a machine that is not the one of the environment", async () => {
    const room = pmRoom([DEFAULT_A]);
    await expect(room.service.saveIdeaOrMilestone({ ...idea, environmentId: "env_a", workspaceRoot: "/work/other" })).rejects.toThrow("/work/other");
    await expect(room.service.saveIdeaOrMilestone({ ...idea, environmentId: "env_a", hostId: "host_other" })).rejects.toThrow("host_other");
    expect(room.written()).toEqual([]);
    await room.service.saveIdeaOrMilestone({ ...idea, environmentId: "env_a", workspaceRoot: "/work/a/packages/site" });
    expect(room.written()).toEqual(["host_default:/work/a/packages/site"]);
  });

  it("does not write notes of one project into the folder of a chat of another", async () => {
    const room = pmRoom([DEFAULT_A, FOREIGN], { thr_b: { projectId: "proj-b", environmentId: "env_b" } });
    await room.service.saveIdeaOrMilestone({ ...idea, threadId: "thr_b" });
    expect(room.written()).toEqual(["host_default:/work/a"]);
  });

  it("does not take the default checkout when the copy of the chat is gone", async () => {
    const room = pmRoom([DEFAULT_A], { thr_a: { projectId: "proj-a", environmentId: "env_gone" } });
    await expect(room.service.saveIdeaOrMilestone({ ...idea, threadId: "thr_a" })).rejects.toThrow("env_gone");
    expect(room.written()).toEqual([]);
  });

  it("never joins a named folder with the machine of another folder", async () => {
    const copy: Env = { id: "env_copy", projectId: "proj-a", hostId: "host_chat", path: "/copies/a1" };
    const room = pmRoom([DEFAULT_A, copy], { thr_a: { projectId: "proj-a", environmentId: "env_copy" } });
    await room.service.saveIdeaOrMilestone({ ...idea, threadId: "thr_a", workspaceRoot: "/work/a" });
    expect(room.written()).toEqual(["host_default:/work/a"]);
  });

  it("takes the machine of a folder that a draft names alone", async () => {
    const room = pmRoom([DEFAULT_A]);
    const draft = await room.service.saveDiscoveryDraft({
      projectId: "proj-a", workspaceRoot: "/work/a", title: "Pilot", problemStatement: "p", mode: "brownfield", routeKind: "feature",
      appetite: { preset: "small", maxMinutes: 60, maxWaves: 1, tokenBudget: 1000 }, noGos: [], options: [], rollbackStrategy: "r",
      touchesUi: false, walkingSkeletonRequired: false, targetPaths: [],
    });
    expect(draft).toMatchObject({ workspaceRoot: "/work/a", hostId: "host_default" });
  });
});

describe("a folder that is not there", () => {
  const place = () => ({ projectId: "proj-a", workspaceRoot: join(root, "gone"), hostId: "local" });

  it("is not shown as a connected empty project", async () => {
    const passport = await pmRoom([]).real.getProjectPassport(place());
    expect(passport).toMatchObject({ connected: false, mode: "unknown" });
    expect(passport.problem).toContain(join(root, "gone"));
  });

  it("is named by grounding, which then says nothing about the project", async () => {
    const report = await pmRoom([]).real.groundProject({ ...place(), candidateTitle: "Pilot" });
    expect(report).toMatchObject({ groundingTier: "no-workspace", inspectedFileCount: 0 });
    expect(report.problem).toContain(join(root, "gone"));
  });

  it("also covers a file in the place of the folder, and not a folder that is only empty", async () => {
    const room = pmRoom([]);
    writeFileSync(join(root, "file"), "x");
    mkdirSync(join(root, "empty"));
    const at = (name: string) => room.real.getProjectPassport({ ...place(), workspaceRoot: join(root, name) });
    expect((await at("file")).connected).toBe(false);
    expect(await at("empty")).toMatchObject({ connected: true, mode: "greenfield" });
  });
});
