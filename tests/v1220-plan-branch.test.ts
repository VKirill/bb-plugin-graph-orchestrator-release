import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { sectionAt } from "./fixtures/sections";
import { type HandoffPipelineRecord, handoffPipelineRecordSchema } from "@/src/contracts/handoff-schemas";
import { openPlanBranch, type PlanBranchHost } from "@/src/modules/big-plan/server";
import { classifyDeliveryFailure, onlyDeliveryIsLeft, PLAN_BRANCH_BLOCKED_MARKER } from "@/src/modules/execution-pool";
import { createExecutionHostClientRepo, createGitDeliveryService, createRunWorkspaceService } from "@/src/modules/execution-pool/server";
import { createRunWorkspaceOnHost, writeReviewChangeOnHost } from "@/src/modules/execution-pool/server/host";
import { emptyRepository, projectWithServer } from "./support/projects";
import { copyReady } from "./support/ready-copy";

const folders: string[] = [];
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true, maxRetries: 5 })));
});
const temp = (name: string): string => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "go-" + name + "-")));
  folders.push(folder);
  return folder;
};
const gitIn = (root: string) => (...args: string[]): string => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString().trim();
const BRANCH = "plan/shop";

function project(settings: Record<string, unknown> = {}) {
  const both = temp("plan");
  copyReady(both, projectWithServer, { "a.txt": "one\n" });
  const [root, origin] = [join(both, "owner"), join(both, "origin")];
  const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir: temp("bb") });
  cleanups.push(() => host.harness.lifecycle.dispose());
  const caller = createExecutionHostClientRepo(host.bb, { allowLocalHostFallback: true });
  const trees = temp("trees");
  const policy = {
    autoCommit: true, branchStrategy: "feature-branch", branchPrefix: "feat/", baseBranch: "main", worktreeIsolation: "shared-checkout", deliveryTarget: "open-pr",
    prAutoComment: false, prDraft: false, autoCleanupWorktree: false, deleteBranchAfterMerge: false, ...settings,
  };
  const branchHost: PlanBranchHost = {
    inspectRunSource: (input, call) => caller.inspectRunSource(input, call), runCommand: (command, call) => caller.runZeroLeakWorker(command, call),
  };
  const pullRequests: string[][] = [];
  const workspaces = createRunWorkspaceService({
    hostCaller: { ...caller, createRunWorkspace: (input: Parameters<typeof createRunWorkspaceOnHost>[0]) => createRunWorkspaceOnHost(input, { worktreesRoot: trees }) },
    coreBridgeService: { connectWorkingCopy: async () => ({ ok: true, environmentId: "env", unsupported: false, error: null }) },
    getGitDeliverySettings: async () => policy,
  } as never);
  /** One run of the plan: a copy of its own from the branch, some work, and the delivery. */
  let startCommit = "";
  const begin = async (runId: string, isWhole = false, baseBranch = "main", removed?: string[]) => {
    const prepared = await workspaces.prepare({
      runId, section: sectionAt(root, "p", "local"), routeKind: "feature", workType: "backend", title: runId, taskText: "Do it.", sourcePath: root, hostId: "local",
      uncommittedChanges: "leave", startRef: BRANCH, ofPlan: { branch: BRANCH, isWhole, baseBranch, startCommit },
    });
    if (prepared.kind !== "ready") throw new Error(prepared.message);
    const folder = prepared.own!.workspacePath;
    const deliver = async () => {
      const { change } = await writeReviewChangeOnHost({ workspacePath: folder, baseCommit: prepared.runWorkspace.baseCommit!, round: "r0" });
      const pipeline: HandoffPipelineRecord = handoffPipelineRecordSchema.parse({
        pipelineId: "hp-" + runId, runId, projectId: "p", environmentId: null, workspaceRoot: folder, hostId: "local", parentThreadId: null, routeKind: "feature", workType: "backend",
        title: runId, goal: "Do it.", qualityLoopMode: "blockers-only", maxFixRounds: 1, autoEscalateFailures: 1, maxParallelWorkers: 1, pilotFirstRequired: false,
        allowGreenAutoAdvance: true, stage: "done", status: "running", fixRound: 0, currentWaveIndex: 0, waveTasks: [], error: null, createdAt: 1, updatedAt: 1, completedAt: null,
        runWorkspace: prepared.runWorkspace, reviewChange: change,
      });
      return createGitDeliveryService({
        coreBridgeService: {} as never, getGitDeliverySettings: () => policy as never,
        ...(removed === undefined ? {} : { releaseRunWorkspace: async () => {
          gitIn(root)("worktree", "remove", "--force", folder);
          removed.push(folder);
          return { released: true, reason: null };
        } }),
        hostCaller: {
          ...caller,
          runZeroLeakWorker: async (input, options) => {
            if (input.argv[0] !== "gh") return caller.runZeroLeakWorker(input, options);
            pullRequests.push([...input.argv]);
            return { exitCode: 0, stdoutSnippet: "https://github.com/x/y/pull/1\n", stderrSnippet: "", timedOut: false, stdoutTruncated: false } as never;
          },
        },
      }).deliverAndCleanup({
        pipeline, stageThreads: [{
          stageThreadId: "st", pipelineId: "hp", stage: "stage0_verify", stageKey: "stage0_verify:r0", threadId: "host-" + runId, role: "host", modelRole: "stage0-zero-llm",
          providerId: null, model: null, waveIndex: 0, nodeId: null, status: "completed", verdict: "pass", mergeLane: null, waveTasks: [], summary: "ok", blockers: [], error: null,
          createdAt: 2, updatedAt: 2, completedAt: 2,
        }],
      });
    };
    return { folder, deliver, runWorkspace: prepared.runWorkspace };
  };
  const startOf = (runWorkspace: unknown) => workspaces.openStartingCode({ runId: "run-x", hostId: "local", runWorkspace } as never).commit;
  const open = async (leaves = false, ofProject: string | null = null) => {
    const answer = await openPlanBranch(branchHost, { workspaceRoot: root, hostId: "local" }, BRANCH, leaves, { ofProject, common: policy.baseBranch });
    if ("problem" in answer) return answer;
    startCommit = answer.startCommit;
    expect(startCommit).toBe(gitIn(root)("rev-parse", BRANCH));
    return { baseBranch: answer.baseBranch };
  };
  return { root, origin, git: gitIn(root), server: gitIn(origin), open, begin, startOf, pullRequests, branchHost };
}
const problemOf = (answer: { problem: string } | { baseBranch: string }): string | null => ("problem" in answer ? answer.problem : null);
const filesOf = (git: (...args: string[]) => string, ref: string): string[] => git("ls-tree", "-r", "--name-only", ref).split("\n");

describe("the branch of a big plan", () => {
  it("takes one part after another, and neither the main branch nor the server sees any of it", async () => {
    const env = project();
    expect(await env.open()).toEqual({ baseBranch: "main" });
    const first = await env.begin("run-a");
    writeFileSync(join(first.folder, "cart.txt"), "cart\n");
    expect(await first.deliver()).toMatchObject({ ok: true, mergedToBase: true, pushed: false, prUrl: null });
    const second = await env.begin("run-b");
    expect(readFileSync(join(second.folder, "cart.txt"), "utf8")).toBe("cart\n");
    writeFileSync(join(second.folder, "pay.txt"), "pay\n");
    expect(await second.deliver()).toMatchObject({ ok: true });
    expect(filesOf(env.git, BRANCH)).toEqual(["a.txt", "cart.txt", "pay.txt"]);
    expect(filesOf(env.git, "main")).toEqual(["a.txt"]);
    expect(env.server("branch", "--format=%(refname:short)")).toBe("main");
    expect(env.pullRequests).toEqual([]);
  });

  it("also takes a part that had to wait while another one was built", async () => {
    const env = project();
    await env.open();
    const waited = await env.begin("run-a");
    const other = await env.begin("run-b");
    writeFileSync(join(other.folder, "pay.txt"), "pay\n");
    await other.deliver();
    writeFileSync(join(waited.folder, "cart.txt"), "cart\n");
    expect(await waited.deliver()).toMatchObject({ ok: true });
    expect(filesOf(env.git, BRANCH)).toEqual(["a.txt", "cart.txt", "pay.txt"]);
  });

  it("says so when both changed the same lines, and keeps both", async () => {
    const env = project();
    await env.open();
    const [one, two] = [await env.begin("run-a"), await env.begin("run-b")];
    writeFileSync(join(one.folder, "a.txt"), "first\n");
    writeFileSync(join(two.folder, "a.txt"), "second\n");
    expect(await one.deliver()).toMatchObject({ ok: true });
    expect(await two.deliver()).toMatchObject({ ok: false, error: expect.stringContaining("merge conflict with " + BRANCH + " in a.txt") });
    expect(env.git("show", BRANCH + ":a.txt")).toBe("first");
  });

  it("takes the work also when automatic commits are switched off, and leaves no branch of a part behind", async () => {
    const env = project({ autoCommit: false });
    await env.open();
    const part = await env.begin("run-a");
    writeFileSync(join(part.folder, "cart.txt"), "cart\n");
    expect(await part.deliver()).toMatchObject({ ok: true, mergedToBase: true });
    expect(filesOf(env.git, BRANCH)).toEqual(["a.txt", "cart.txt"]);
    const whole = await env.begin("run-whole", true);
    writeFileSync(join(whole.folder, "README.txt"), "how to start\n");
    expect(await whole.deliver()).toMatchObject({ ok: true, commitSha: expect.any(String) });
  });

  it("does not call a part delivered that git could not put into it, and names what is in the way", async () => {
    const env = project();
    await env.open();
    const part = await env.begin("run-a");
    writeFileSync(join(part.folder, "a.txt"), "two\n");
    env.git("checkout", "-q", BRANCH);
    writeFileSync(join(env.root, "a.txt"), "mine\n");
    const answer = await part.deliver();
    expect(answer).toMatchObject({ ok: false, mergedToBase: false, error: expect.stringContaining(PLAN_BRANCH_BLOCKED_MARKER) });
    const { kind, ownerNeed } = classifyDeliveryFailure(answer.error!);
    // No agent may move the owner's files, and repairing the code would change nothing.
    expect([kind, onlyDeliveryIsLeft({ status: "awaiting_human", ownerNeed, error: answer.error! })]).toEqual(["owner-only", true]);
    env.git("checkout", "-q", "--", "a.txt");
    env.git("checkout", "-q", "main");
    expect(await part.deliver()).toMatchObject({ ok: true, mergedToBase: true });
    expect(env.git("show", BRANCH + ":a.txt")).toBe("two");
  });

  it("removes the branches of its parts, although the owner's folder never had their work", async () => {
    const env = project();
    await env.open();
    const removed: string[] = [];
    const part = await env.begin("run-a", false, "main", removed);
    writeFileSync(join(part.folder, "cart.txt"), "cart\n");
    expect(await part.deliver()).toMatchObject({ ok: true, worktreeCleaned: true, branchDeleted: true });
    expect(env.git("branch", "--format=%(refname:short)").split("\n").sort()).toEqual(["main", BRANCH]);
  });

  it.each([["with repairs", true], ["also when the last look changes nothing", false]])("goes out as one pull request at the end, %s", async (_name, repairs) => {
    const env = project();
    await env.open();
    const part = await env.begin("run-a");
    writeFileSync(join(part.folder, "cart.txt"), "cart\n");
    await part.deliver();
    const whole = await env.begin("run-whole", true);
    if (repairs) writeFileSync(join(whole.folder, "README.txt"), "how to start\n");
    expect(await whole.deliver()).toMatchObject({ ok: true, pushed: true, prUrl: "https://github.com/x/y/pull/1" });
    const [asked] = env.pullRequests;
    const head = asked![asked!.indexOf("--head") + 1]!;
    expect(asked![asked!.indexOf("--base") + 1]).toBe("main");
    expect(filesOf(env.server, head)).toEqual(repairs ? ["README.txt", "a.txt", "cart.txt"] : ["a.txt", "cart.txt"]);
    expect(filesOf(env.server, "main")).toEqual(["a.txt"]);
  });

  it("reaches the main branch also when nothing but the plan knows its name", async () => {
    const env = project({ deliveryTarget: "merge-to-main-and-push" });
    env.git("branch", "-m", "main", "trunk");
    env.git("remote", "remove", "origin");
    expect(await env.open()).toEqual({ baseBranch: "trunk" });
    const part = await env.begin("run-a", false, "trunk");
    writeFileSync(join(part.folder, "cart.txt"), "cart\n");
    await part.deliver();
    expect(await (await env.begin("run-whole", true, "trunk")).deliver()).toMatchObject({ ok: true, mergedToBase: true, baseBranch: "trunk" });
    expect(filesOf(env.git, "trunk")).toEqual(["a.txt", "cart.txt"]);
  });

  it("compares its last run with the code before the plan: what a part broke was not broken before", async () => {
    const env = project();
    await env.open();
    const before = env.git("rev-parse", "main");
    const part = await env.begin("run-a");
    writeFileSync(join(part.folder, "cart.txt"), "cart\n");
    await part.deliver();
    writeFileSync(join(env.root, "b.txt"), "somebody else\n");
    env.git("add", "-A");
    env.git("commit", "-q", "-m", "other work");
    // Not even its name has to be there any more.
    env.git("branch", "-m", "main", "trunk");
    env.git("branch", "-r", "-d", "origin/main");
    expect(env.startOf((await env.begin("run-whole", true)).runWorkspace)).toBe(before);
    const next = await env.begin("run-b");
    expect(env.startOf(next.runWorkspace)).toBe(env.git("rev-parse", BRANCH));
  });

  it.each(["merge-to-main-and-push", "open-pr"])("goes to no other main branch than the one it was made from, with %s", async (deliveryTarget) => {
    const env = project({ deliveryTarget });
    writeFileSync(join(env.root, "half.txt"), "not ready\n");
    env.git("add", "-A");
    env.git("commit", "-q", "-m", "only here");
    expect(await env.open()).toEqual({ baseBranch: "main" });
    env.server("branch", "-m", "main", "trunk");
    env.git("remote", "set-head", "origin", "--delete");
    const whole = await env.begin("run-whole", true);
    writeFileSync(join(whole.folder, "README.txt"), "how to start\n");
    expect(await whole.deliver()).toMatchObject({ ok: true, mergedToBase: false, prUrl: null, summary: expect.stringContaining("the plan was made from main") });
    expect(filesOf(env.server, "trunk")).toEqual(["a.txt"]);
    expect(env.pullRequests).toEqual([]);
  });

  it("names the branch it goes into when the server does not say its own", async () => {
    const env = project();
    await env.open();
    const whole = await env.begin("run-whole", true);
    env.git("remote", "set-head", "origin", "--delete");
    env.server("symbolic-ref", "HEAD", "refs/heads/nowhere");
    writeFileSync(join(whole.folder, "README.txt"), "how to start\n");
    expect(await whole.deliver()).toMatchObject({ ok: true, prUrl: expect.any(String) });
    expect(env.pullRequests[0]!.slice(env.pullRequests[0]!.indexOf("--base"), env.pullRequests[0]!.indexOf("--base") + 2)).toEqual(["--base", "main"]);
  });

  it("goes into the main branch at the end when the owner has chosen that", async () => {
    const env = project({ deliveryTarget: "merge-to-main-and-push" });
    await env.open();
    const part = await env.begin("run-a");
    writeFileSync(join(part.folder, "cart.txt"), "cart\n");
    await part.deliver();
    expect(filesOf(env.server, "main")).toEqual(["a.txt"]);
    const whole = await env.begin("run-whole", true);
    expect(await whole.deliver()).toMatchObject({ ok: true, pushed: true, mergedToBase: true });
    expect(filesOf(env.server, "main")).toEqual(["a.txt", "cart.txt"]);
  });
});

describe("the start of a plan", () => {
  it("begins at the main branch, whatever is open in the folder, and twice is as good as once", async () => {
    const env = project();
    env.git("checkout", "-q", "-b", "mine");
    writeFileSync(join(env.root, "mine.txt"), "mine\n");
    env.git("add", "-A");
    env.git("commit", "-q", "-m", "mine");
    expect(await env.open()).toEqual({ baseBranch: "main" });
    const tip = env.git("rev-parse", BRANCH);
    expect(tip).toBe(env.git("rev-parse", "main"));
    expect(await env.open()).toEqual({ baseBranch: "main" });
    expect(env.git("branch", "--show-current")).toBe("mine");
  });

  it("never begins at unfinished work of the owner: without a main branch anybody can name it does not begin", async () => {
    const env = project();
    env.git("checkout", "-q", "-b", "mine");
    env.git("branch", "-m", "main", "trunk");
    env.git("branch", "-r", "-d", "origin/main");
    env.git("remote", "set-url", "origin", join(env.root, "gone"));
    expect(problemOf(await env.open())).toContain("its server did not answer");
    expect(env.git("branch", "--list", BRANCH)).toBe("");
    expect(await env.open(false, "trunk")).toEqual({ baseBranch: "trunk" });
  });

  it.each([
    ["the server is silent, and a branch with the usual name says nothing", "its server did not answer", (git: (...args: string[]) => string) => {
      git("remote", "set-head", "origin", "--delete");
      git("remote", "set-url", "origin", "/nowhere/gone");
    }],
    ["there is no server and no usual name, but more than one branch", "which branch is the main one", (git: (...args: string[]) => string) => {
      git("remote", "remove", "origin");
      git("branch", "-m", "main", "trunk");
      git("checkout", "-q", "-b", "mine");
    }],
  ])("asks for the main branch when nobody can name it: %s", async (_name, words, change) => {
    const env = project();
    change(env.git);
    expect(problemOf(await env.open())).toContain(words);
    expect(env.git("branch", "--list", BRANCH)).toBe("");
  });

  it("is made anew where a start broke off, from what the main branch holds by now", async () => {
    const env = project();
    await env.open();
    writeFileSync(join(env.root, "api.txt"), "api\n");
    env.git("add", "-A");
    env.git("commit", "-q", "-m", "api");
    writeFileSync(join(env.root, "half.txt"), "half\n");
    expect(problemOf(await env.open())).toContain("half.txt");
    expect(await env.open(true)).toEqual({ baseBranch: "main" });
    expect(env.git("rev-parse", BRANCH)).toBe(env.git("rev-parse", "main"));
  });

  it("does not build on the main branch itself, whatever that is called", async () => {
    const env = project();
    env.git("checkout", "-q", "-b", BRANCH);
    expect(problemOf(await env.open(false, BRANCH))).toContain("Call again with another planId");
  });

  it("takes no branch that holds other work already", async () => {
    const env = project();
    env.git("checkout", "-q", "-b", BRANCH);
    writeFileSync(join(env.root, "mine.txt"), "mine\n");
    env.git("add", "-A");
    env.git("commit", "-q", "-m", "mine");
    expect(problemOf(await env.open())).toContain("holds other work");
  });

  it("names files of the owner also behind a crowd of notes", async () => {
    const env = project();
    mkdirSync(join(env.root, ".orchestrator"));
    for (let index = 0; index < 45; index += 1) writeFileSync(join(env.root, ".orchestrator", "note-" + String(index) + ".md"), "x\n");
    writeFileSync(join(env.root, "z.txt"), "half\n");
    expect(problemOf(await env.open())).toContain("the plan would not see them");
  });

  it("names files that no commit holds, but not the notes of agents", async () => {
    const env = project();
    mkdirSync(join(env.root, ".orchestrator"));
    writeFileSync(join(env.root, ".orchestrator", "note.md"), "x\n");
    writeFileSync(join(env.root, "half.txt"), "half\n");
    expect(problemOf(await env.open())).toMatch(/the plan would not see them: half\.txt\. Nothing was started/);
    expect(env.git("branch", "--list", BRANCH)).toBe("");
    expect(await env.open(true)).toEqual({ baseBranch: "main" });
  });

  it("asks for a repository and a first commit instead of building on nothing", async () => {
    const env = project();
    const bare = temp("bare");
    expect(problemOf(await openPlanBranch(env.branchHost, { workspaceRoot: bare, hostId: "local" }, BRANCH, false, { ofProject: null, common: "main" }))).toContain("is no git repository yet");
    expect(existsSync(join(bare, ".git"))).toBe(false);
    const empty = temp("empty");
    copyReady(empty, emptyRepository);
    expect(problemOf(await openPlanBranch(env.branchHost, { workspaceRoot: empty, hostId: "local" }, BRANCH, false, { ofProject: null, common: "main" }))).toContain("has no commit yet");
  });
});
