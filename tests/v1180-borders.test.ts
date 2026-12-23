import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handoffTaskCardSchema } from "@/src/contracts/handoff-schemas";
import { MOST_PARALLEL_WORKERS } from "@/src/contracts/limits";
import { orchestratorSettingsSchema } from "@/src/contracts/pm-schemas";
import { createRunWorkspaceHostInputSchema, livePageSchema } from "@/src/contracts/run-workspace-schemas";
import { createBbRuntimeRepo, createCoreBridgeService } from "@/src/modules/core-bridge/server";
import { pathsCardsRelyOn } from "@/src/modules/execution-pool";
import { createHandoffDriverService } from "@/src/modules/execution-pool/server";
import { parseResilientOrchestratorSettings } from "@/src/modules/pm-room/server";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length > 0) cleanups.pop()?.(); });

/** BB as everybody has it, without the extras of the VK build. */
function stockBb(threads: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const db = new Database(":memory:");
  cleanups.push(() => db.close());
  const kv = new Map<string, unknown>();
  return {
    pluginId: "graph-orchestrator",
    storage: {
      database: () => db,
      migrate: (target: Database.Database, statements: readonly string[]) => { for (const statement of statements) target.exec(statement); },
      kv: { get: async (key: string) => kv.get(key), set: async (key: string, value: unknown) => { kv.set(key, value); }, delete: async (key: string) => { kv.delete(key); } },
    },
    sdk: { threads },
    ...extra,
  } as unknown as BbPluginApi;
}

describe("a chat that is started under a key", () => {
  const ask = { threadKey: "work-1", role: "critic" as const, projectId: "proj-a", title: "Read", prompt: "Read." };
  function setUp(extra: Record<string, unknown> = {}) {
    let count = 0;
    const spawn = vi.fn(async (_args: Record<string, unknown>) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { threadId: "thr-" + String(count += 1) };
    });
    const service = createCoreBridgeService(stockBb({ spawn, get: async ({ threadId }: { threadId: string }) => ({ id: threadId, projectId: "proj-a" }), ...extra }));
    return { spawn, start: (change: Partial<typeof ask> & { access?: "review"; environmentId?: string } = {}) => service.spawnRoleThread({ ...ask, ...change } as never) };
  }

  it("is started once, however many ask for it at the same moment", async () => {
    const { spawn, start } = setUp();
    const chats = await Promise.all([start(), start(), start()]);
    expect(chats.map(({ threadId }) => threadId)).toEqual(["thr-1", "thr-1", "thr-1"]);
    expect(chats.map(({ reused }) => reused)).toEqual([false, true, true]);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("is never handed to other work", async () => {
    const { spawn, start } = setUp();
    await start();
    await expect(start({ projectId: "proj-b" })).rejects.toThrow("other work");
    await expect(start({ role: "code-worker" as never })).rejects.toThrow("other work");
    // Two copies of a project at the same moment.
    const both = await Promise.allSettled([start({ threadKey: "work-2", environmentId: "env-mac" }), start({ threadKey: "work-2", environmentId: "env-linux" })]);
    expect(both.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
    spawn.mockClear();
    expect(await start()).toMatchObject({ threadId: "thr-1", reused: true });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("is not handed to another role either when the answer to its start was lost", async () => {
    const begun: Array<Record<string, unknown>> = [];
    const { start } = setUp({
      spawn: async (args: Record<string, unknown>) => { begun.push(args); throw new Error("lost"); },
      list: async () => [{ id: "thr-lost" }],
      experimental_listPluginMetadata: async () => ({ threads: [{ threadId: "thr-lost", metadata: begun[0]?.pluginMetadata }] }),
    });
    await expect(start({ role: "code-worker" as never })).rejects.toThrow("lost");
    await expect(start()).rejects.toThrow("other work");
    expect(await start({ role: "code-worker" as never })).toMatchObject({ threadId: "thr-lost", reused: true });
    expect(begun).toHaveLength(1);
  });

  it("is as gone as an archived one when somebody has deleted it, and an outage says nothing about it", async () => {
    const failing = (error: Error) => createCoreBridgeService(stockBb({ get: async () => { throw error; } })).inspectThreadCompletion({ threadId: "thr-1" });
    expect(await failing(Object.assign(new Error("HTTP 404: Thread not found"), { status: 404, code: "thread_not_found" }))).toMatchObject({ state: "archived" });
    expect(await failing(new Error("fetch failed"))).toMatchObject({ state: "unknown" });
  });

  it("is not called limited when BB was given no limits", async () => {
    // Half of the VK build: it knows the limits, but not the start that carries them.
    const { spawn, start } = setUp({ experimental_vkRequiredSessionPolicy: () => undefined });
    expect(await start({ access: "review" })).toMatchObject({ policyEnforcement: "stock-advisory" });
    expect(spawn.mock.calls[0]![0]).toMatchObject({ pluginMetadata: { access: "review", policyEnforcement: "stock-advisory" } });
  });

  it("gets no tool of the orchestrator when it is limited and belongs to no run", () => {
    let configure: ((ctx: unknown) => { tools: unknown[] }) | undefined;
    const bb = stockBb({}, { agents: { configure: (fn: typeof configure) => { configure = fn; } } });
    createBbRuntimeRepo(bb).registerSessionPolicies([], { pluginToolNames: ["start"], stageToolsFor: () => null });
    const toolsOf = (pluginMetadata: object) => configure!({ thread: { id: "thr" }, pluginMetadata }).tools;
    expect(toolsOf({ role: "critic", access: "review" })).toEqual([]);
    expect(toolsOf({ role: "critic" })).toEqual(["start"]);
  });
});

describe("the place of a project", () => {
  const environment = (id: string, hostId: string, path: string) => ({ id, hostId, path, status: "ready" });
  const repoWith = (rows: object[]) => createBbRuntimeRepo({
    sdk: { environments: { list: async ({ limit, offset = 0 }: { limit: number; offset?: number }) => rows.slice(offset, offset + limit) } },
  } as never);

  it("is certain only after every environment was read", async () => {
    const rows = [environment("e0", "one", "/shop"), ...Array.from({ length: 199 }, (_, index) => environment("x" + String(index), "one", "/other/" + String(index)))];
    const locate = (list: object[], named: string | null = null) => repoWith(list).locateProjectFolder({ projectId: "proj", folder: "/shop", hostId: null, environmentId: named });
    expect(await locate(rows)).toMatchObject({ hostId: "one", workspacePath: "/shop" });
    expect(await locate([...rows, environment("late", "two", "/shop")])).toBeNull();
    // Whoever names an environment means that one.
    expect(await locate(rows, "gone")).toBeNull();
  });

  it("is the folder the owner named in BB, also before the first chat and beside the copy of one", async () => {
    const project = { sources: [{ hostId: "a", path: "/own", isDefault: true }, { hostId: "b", path: "/on-b", isDefault: false }] };
    const found = (rows: unknown[], hostId?: string) => createBbRuntimeRepo(
      { sdk: { environments: { list: async () => rows }, projects: { get: async () => project } } } as never,
    ).resolveProjectWorkspace({ projectId: "proj", ...(hostId === undefined ? {} : { hostId }) });
    expect(await found([])).toMatchObject({ workspacePath: "/own", hostId: "a", environmentId: null });
    expect(await found([{ ...environment("copy", "a", "/worktrees/thr_1"), isWorktree: true }])).toMatchObject({ workspacePath: "/own", hostId: "a" });
    expect(await found([environment("e", "a", "/own")])).toMatchObject({ workspacePath: "/own", environmentId: "e" });
    expect(await found([], "b")).toMatchObject({ workspacePath: "/on-b", hostId: "b" });
    expect(await found([], "c")).toMatchObject({ workspacePath: null, hostId: null });
  });

  it("is on the machine that was asked for, or nowhere", async () => {
    const repo = repoWith([environment("e", "b", "/other")]);
    expect(await repo.resolveProjectWorkspace({ projectId: "proj", hostId: "a" })).toMatchObject({ workspacePath: null, hostId: null, environmentId: null });
    expect(await repo.resolveProjectWorkspace({ projectId: "proj", hostId: "b" })).toMatchObject({ workspacePath: "/other", hostId: "b" });
  });
});

it("a job on the clock is over for BB only when it is over, and a failure stays one", async () => {
  const jobs = new Map<string, () => unknown>();
  const service = createCoreBridgeService(stockBb({}, { background: { schedule: (name: string, _cron: string, fn: () => unknown) => { jobs.set(name, fn); } } }));
  let ended = false;
  service.scheduleIsolatedJob({ name: "long", cron: "* * * * *", run: async () => { await new Promise((resolve) => setTimeout(resolve, 10)); ended = true; } });
  service.scheduleIsolatedJob({ name: "broken", cron: "* * * * *", run: async () => { throw new Error("no room"); } });
  await jobs.get("long")!();
  expect(ended).toBe(true);
  await expect(jobs.get("broken")!()).rejects.toThrow("no room");
});

describe("a limit that two contracts share", () => {
  it("lets every card through that the machine then has to check", () => {
    const cards = Array.from({ length: 24 }, (_, card) => handoffTaskCardSchema.parse({
      id: "K" + String(card), result: "It works.", doneWhen: [{ text: "It works" }], files: ["src/" + String(card) + ".ts"],
      readFirst: Array.from({ length: 20 }, (_unused, file) => "docs/" + String(card) + "-" + String(file) + ".md"),
    }));
    const expectedPaths = pathsCardsRelyOn(cards);
    expect(expectedPaths).toHaveLength(504);
    expect(createRunWorkspaceHostInputSchema.safeParse({ sourcePath: "/p", slug: "run", branchName: "feat/run", uncommittedChanges: "leave", expectedPaths }).success).toBe(true);
  });

  it("holds the number of coders in the settings too, also for what an older version stored", () => {
    expect(orchestratorSettingsSchema.shape.maxParallelWorkers.safeParse(MOST_PARALLEL_WORKERS + 1).success).toBe(false);
    expect(parseResilientOrchestratorSettings({ maxParallelWorkers: 500 }).maxParallelWorkers).toBe(MOST_PARALLEL_WORKERS);
    expect(parseResilientOrchestratorSettings({ maxParallelWorkers: 5 }).maxParallelWorkers).toBe(5);
  });
});

it("an address is read by the parser that opens it", () => {
  const accepts = (url: string) => livePageSchema.safeParse({ url, expect: "990" }).success;
  expect(["https://shop.invalid/?mail=a@b.invalid", "https://shop.invalid/@user"].map(accepts)).toEqual([true, true]);
  expect(["https:///user:word@shop.invalid/", "https://user@shop.invalid/", "no address"].map(accepts)).toEqual([false, false, false]);
});

it("the quality loop of the settings reaches a run that names none", async () => {
  const createPipeline = vi.fn((_input: { qualityLoopMode: string }) => { throw new Error("far enough"); });
  const driver = createHandoffDriverService({
    handoffRepo: { getPipelineByRunId: () => null, createPipeline } as never, executionPoolService: {} as never, coreBridgeService: {} as never,
    getSettings: () => ({ slopFreeZones: [], defaultQualityLoopMode: "zero-bug-hunt" }),
  });
  const start = (extra: object) => driver.startPipeline({ runId: "run", projectId: "proj", routeKind: "fix", title: "Fix", goal: "Fix src/a.ts.", ...extra } as never).catch(() => undefined);
  await start({});
  await start({ qualityLoopMode: "blockers-only" });
  expect(createPipeline.mock.calls.map(([input]) => input.qualityLoopMode)).toEqual(["zero-bug-hunt", "blockers-only"]);
});
