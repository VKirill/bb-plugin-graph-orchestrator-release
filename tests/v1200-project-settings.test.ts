import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type HandoffPipelineRecord, handoffPipelineRecordSchema } from "@/src/contracts/handoff-schemas";
import type { GitDeliverySettings } from "@/src/contracts/pm-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createExecutionHostClientRepo, createGitDeliveryService, createRunWorkspaceService } from "@/src/modules/execution-pool/server";
import { createRunWorkspaceOnHost, inspectRunSourceOnHost, writeReviewChangeOnHost } from "@/src/modules/execution-pool/server/host";
import { createSettingsKvRepo, createSettingsService, DEFAULT_GIT_DELIVERY_SETTINGS } from "@/src/modules/pm-room/server";
import { emptyRepository } from "./support/projects";
import { copyReady } from "./support/ready-copy";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const temp = (): string => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "go-")));
  cleanups.push(() => rm(folder, { recursive: true, force: true, maxRetries: 5 }));
  return folder;
};
const gitIn = (root: string) => (...args: string[]): string => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString().trim();

function makeProjectOn(folder: string, branch: string, extra: string[]): void {
  const [root, server] = [join(folder, "owner"), join(folder, "server")];
  for (const each of [root, server]) mkdirSync(each);
  const git = gitIn(root);
  gitIn(server)("init", "-q", "--bare", "-b", branch);
  copyReady(root, emptyRepository);
  if (branch !== "main") git("symbolic-ref", "HEAD", "refs/heads/" + branch);
  writeFileSync(join(root, "a.txt"), "one\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  git("remote", "add", "origin", server);
  for (const other of extra) git("branch", other);
  git("push", "-q", "origin", branch, ...extra);
}

/** A project whose main branch is called `branch`, with a server of its own. The clone never noted what the server calls it. */
function projectOn(branch: string, extra: string[] = []) {
  const folder = temp();
  copyReady(folder, makeProjectOn, branch, extra);
  const root = join(folder, "owner");
  return { root, git: gitIn(root), server: gitIn(join(folder, "server")) };
}

function workspaces(settings: Partial<GitDeliverySettings> = {}, ofProject: string | null = null) {
  const trees = temp();
  return createRunWorkspaceService({
    getGitDeliverySettings: () => ({ ...DEFAULT_GIT_DELIVERY_SETTINGS, ...settings }),
    baseBranchOfProject: async () => ofProject,
    hostCaller: {
      inspectRunSource: (input: Parameters<typeof inspectRunSourceOnHost>[0]) => inspectRunSourceOnHost(input),
      createRunWorkspace: (input: Parameters<typeof createRunWorkspaceOnHost>[0]) => createRunWorkspaceOnHost(input, { worktreesRoot: trees }),
    },
    coreBridgeService: { connectWorkingCopy: async () => ({ ok: true, environmentId: "env", unsupported: false }) },
  } as unknown as Parameters<typeof createRunWorkspaceService>[0]);
}
const START = { runId: "run-one", projectId: "P", routeKind: "feature", workType: "backend", title: "Work", taskText: "t", hostId: "h" } as const;

describe("the main branch finished work goes to", () => {
  it.each(["open-pr", "push-branch", "commit-only", "merge-to-main-and-push"] as const)("is the one of the project, whatever it is called: %s", async (deliveryTarget) => {
    const { root, git, server } = projectOn("master", ["topic"]);
    const before = git("rev-parse", "master");
    // Half of the runs begin without the server and with another branch open. Delivery asks again, so that changes nothing.
    const isAway = deliveryTarget === "open-pr" || deliveryTarget === "merge-to-main-and-push";
    const address = git("remote", "get-url", "origin");
    if (isAway) { git("remote", "set-url", "origin", join(root, "gone")); git("checkout", "-q", "topic"); }
    const prepared = await workspaces({ deliveryTarget }).prepare({ ...START, sourcePath: root, ...(isAway ? { startRef: "master" } : {}) });
    git("remote", "set-url", "origin", address);
    if (prepared.kind !== "ready") throw new Error(prepared.message);
    const copy = prepared.runWorkspace;
    expect(copy.delivery).toMatchObject({ settings: { baseBranch: "master", deliveryTarget }, isBaseNamed: false, defaultBranch: isAway ? null : "master" });

    const place = prepared.own!.workspacePath;
    writeFileSync(join(place, "a.txt"), "two\n");
    const { change } = await writeReviewChangeOnHost({ workspacePath: place, baseCommit: copy.baseCommit!, round: "r0" });
    const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir: temp() });
    cleanups.push(() => host.harness.lifecycle.dispose());
    const caller = createExecutionHostClientRepo(host.bb, { allowLocalHostFallback: true });
    const asked: string[][] = [];
    const receipt = await createGitDeliveryService({
      coreBridgeService: {},
      // The settings were changed while the run was at work. They are for the next one.
      getGitDeliverySettings: () => ({ ...DEFAULT_GIT_DELIVERY_SETTINGS, deliveryTarget: "commit-only", baseBranch: "elsewhere" }),
      hostCaller: {
        scanAddedSecrets: caller.scanAddedSecrets, inspectRunSource: caller.inspectRunSource,
        runZeroLeakWorker: async (input: Parameters<typeof caller.runZeroLeakWorker>[0], route: Parameters<typeof caller.runZeroLeakWorker>[1]) => {
          if (input.argv[0] !== "gh") return caller.runZeroLeakWorker(input, route);
          asked.push([...input.argv]);
          return { launched: true, exitCode: 0, timedOut: false, durationMs: 1, exposedEnvKeys: [], stdoutSnippet: "https://example.invalid/pull/1", stderrSnippet: "" };
        },
      },
    } as unknown as Parameters<typeof createGitDeliveryService>[0]).deliverAndCleanup({
      stageThreads: [],
      pipeline: handoffPipelineRecordSchema.parse({
        pipelineId: "hp", runId: "run-one", projectId: "P", environmentId: null, workspaceRoot: place, hostId: "local", parentThreadId: null,
        routeKind: "feature", workType: "backend", title: "Work", goal: "g", qualityLoopMode: "blockers-only", maxFixRounds: 1, autoEscalateFailures: 1,
        maxParallelWorkers: 1, pilotFirstRequired: false, allowGreenAutoAdvance: true, stage: "merge_judge", status: "running", fixRound: 0,
        currentWaveIndex: 0, waveTasks: [], error: null, createdAt: 1, updatedAt: 1, completedAt: null, runWorkspace: copy, reviewChange: change,
      }) as HandoffPipelineRecord,
    });
    expect(receipt).toMatchObject({ ok: true, baseBranch: "master" });
    const merged = deliveryTarget === "merge-to-main-and-push";
    // Without the owner's word for a merge nothing reaches the main branch, neither here nor on the server.
    expect(git("rev-parse", "master") === before).toBe(!merged);
    expect(server("rev-parse", "master") === before).toBe(!merged);
    expect(git("rev-parse", "topic")).toBe(before);
    if (deliveryTarget === "open-pr") expect(asked.find((argv) => argv[2] === "create")).toEqual(expect.arrayContaining(["--base", "master", "--head", copy.branchName]));
  });

  it("is looked up again nowhere when the owner named it, and a wrong name stops the run before it costs anything", async () => {
    const { root, git } = projectOn("main", ["develop"]);
    const own = await workspaces({}, "develop").prepare({ ...START, sourcePath: root });
    expect(own).toMatchObject({ kind: "ready", runWorkspace: { delivery: { settings: { baseBranch: "develop" }, defaultBranch: "main" } } });
    const wrong = await workspaces({}, "gone").prepare({ ...START, runId: "run-two", sourcePath: root });
    expect(wrong).toMatchObject({ kind: "refused", reasonCode: "base_branch_missing" });
    expect((wrong as { message: string }).message).toContain("gone, which the repository does not have. Its main branch is main.");
    expect(git("worktree", "list").split("\n")).toHaveLength(2);
    // Somebody who changed the common setting meant it, wherever that branch exists.
    expect(await workspaces({ baseBranch: "develop" }).prepare({ ...START, runId: "run-three", sourcePath: root }))
      .toMatchObject({ runWorkspace: { delivery: { settings: { baseBranch: "develop" } } } });
  });

  it("is what the server calls it today, not what the clone once noted", async () => {
    const { root, git, server } = projectOn("master", ["main"]);
    git("fetch", "-q");
    git("remote", "set-head", "origin", "master");
    server("symbolic-ref", "HEAD", "refs/heads/main");
    git("checkout", "-q", "main");
    expect(await workspaces().prepare({ ...START, sourcePath: root })).toMatchObject({ runWorkspace: { startBranch: "main", delivery: { settings: { baseBranch: "main" }, defaultBranch: "main" } } });
  });

  it("is not guessed when the server is silent and the clone never noted it: the work then stays on its own branch", async () => {
    const { root, git } = projectOn("main");
    git("remote", "set-url", "origin", join(root, "gone"));
    const prepared = await workspaces().prepare({ ...START, sourcePath: root });
    expect(prepared).toMatchObject({ runWorkspace: { startBranch: "main", delivery: { defaultBranch: null } } });
  });

  it("is the only usual one when the server points at a branch it does not have", async () => {
    const { root, git, server } = projectOn("main");
    server("symbolic-ref", "HEAD", "refs/heads/never-made");
    const look = () => inspectRunSourceOnHost({ sourcePath: root, branches: ["main"] });
    expect(await look()).toMatchObject({ defaultBranch: "main", isDefaultBranchCertain: true });
    git("branch", "master");
    expect(await look()).toMatchObject({ defaultBranch: null, isDefaultBranchCertain: false });
  });

  it("does not hold up a start when the server takes the call and stays silent", async () => {
    const { root, git } = projectOn("main");
    const calls = new Set<Socket>();
    const silent = createServer((socket) => { calls.add(socket); socket.on("error", () => undefined); });
    await new Promise<void>((done) => { silent.listen(0, "127.0.0.1", done); });
    cleanups.push(() => { calls.forEach((socket) => socket.destroy()); silent.close(); });
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git("remote", "set-url", "origin", "git://127.0.0.1:" + String((silent.address() as AddressInfo).port) + "/work.git");
    expect(await inspectRunSourceOnHost({ sourcePath: root, branches: ["main"] }, { serverAnswerMs: 300 }))
      .toMatchObject({ kind: "repository", defaultBranch: "main", isDefaultBranchCertain: false });
    expect(calls.size).toBe(1);
  });

  it("is written down for a run in the folder of the owner too, whatever keeps it there", async () => {
    const { root } = projectOn("master");
    const docs = { routeKind: "docs", workType: "research-docs", sourcePath: root } as const;
    expect(await workspaces().prepare({ ...START, ...docs }))
      .toMatchObject({ kind: "ready", runWorkspace: { mode: "shared", delivery: { settings: { baseBranch: "master" }, isBaseNamed: false, defaultBranch: "master" } } });
    // Nothing of research is delivered, so a wrong branch in the settings is no reason to refuse it.
    expect(await workspaces({}, "gone").prepare({ ...START, routeKind: "research", sourcePath: root }))
      .toMatchObject({ kind: "ready", runWorkspace: { mode: "shared", delivery: { settings: { deliveryTarget: DEFAULT_GIT_DELIVERY_SETTINGS.deliveryTarget } } } });
  });

  it("is known for a run in the shared folder too, and for a project without a server", async () => {
    const { root } = projectOn("master");
    expect(await workspaces({ worktreeIsolation: "shared-checkout" }).prepare({ ...START, sourcePath: root }))
      .toMatchObject({ kind: "ready", runWorkspace: { mode: "shared", delivery: { settings: { baseBranch: "master" } } } });
    const alone = projectOn("trunk");
    alone.git("remote", "remove", "origin");
    expect(await workspaces().prepare({ ...START, sourcePath: alone.root })).toMatchObject({ runWorkspace: { delivery: { settings: { baseBranch: "trunk" }, defaultBranch: null } } });
  });
});

describe("settings of one project", () => {
  function hub() {
    const kv = new Map<string, unknown>();
    const publishRealtime = vi.fn();
    const coreBridgeService = { kvGet: async (key: string) => structuredClone(kv.get(key)), kvSet: async (key: string, value: unknown) => { kv.set(key, structuredClone(value)); }, publishRealtime } as unknown as CoreBridgeService;
    return { kv, publishRealtime, settings: createSettingsService({ settingsKvRepo: createSettingsKvRepo({ coreBridgeService }), coreBridgeService }) };
  }

  it("hold only there and only while they are switched on; everything it left alone follows the common ones", async () => {
    const { settings, publishRealtime } = hub();
    const coder = { providerId: "codex", model: "m", reasoningLevel: "high" };
    await settings.updateProjectSettings({ projectId: "P", isOwn: true, changes: { gitDelivery: { deliveryTarget: "commit-only" }, roleModels: { "code-worker": coder } } });
    await settings.updateProjectSettings({ projectId: "P", changes: { gitDelivery: { baseBranch: "develop" } } });
    await settings.updateSettings({ maxParallelWorkers: 7, gitDelivery: { branchPrefix: "go/" } });
    const own = await settings.getSettings("P");
    expect(own).toMatchObject({ maxParallelWorkers: 7, gitDelivery: { deliveryTarget: "commit-only", baseBranch: "develop", branchPrefix: "go/" } });
    expect(own.roleModels["code-worker"]).toEqual(coder);
    expect(own.roleModels["fixer"]).toBeNull();
    for (const other of [undefined, "Q"]) expect((await settings.getSettings(other)).gitDelivery).toMatchObject({ deliveryTarget: "open-pr", baseBranch: "main" });
    // What is in memory for chats stays the common set.
    expect(settings.getCachedSettings().gitDelivery?.deliveryTarget).toBe("open-pr");
    expect(publishRealtime).toHaveBeenCalledWith("graph-orchestrator", expect.objectContaining({ type: "settings.updated", projectId: "P" }));

    const off = await settings.updateProjectSettings({ projectId: "P", isOwn: false });
    expect(off.settings.gitDelivery?.deliveryTarget).toBe("open-pr");
    expect((await settings.updateProjectSettings({ projectId: "P", isOwn: true })).settings.gitDelivery?.deliveryTarget).toBe("commit-only");
    expect(await settings.updateProjectSettings({ projectId: "P", reset: true })).toMatchObject({ isOwn: true, changes: {} });
  });

  it("do not take what belongs to the owner or the machine, and one unreadable value costs only itself", async () => {
    const { settings, kv } = hub();
    await expect(settings.updateProjectSettings({ projectId: "P", changes: { chatLanguage: "en" } as never })).rejects.toThrow();
    kv.set("settings:project:v1:P", { isOwn: true, changes: { maxParallelWorkers: "many", docsLanguage: "ru", fromTomorrow: 1 } });
    expect(await settings.getProjectSettings("P")).toEqual({ isOwn: true, changes: { docsLanguage: "ru" } });
  });
});
