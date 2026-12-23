import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { handoffPipelineRecordSchema, type HandoffPipelineRecord, type HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { createExecutionHostClientRepo, createGitDeliveryService } from "@/src/modules/execution-pool/server";
import { createRunWorkspaceOnHost, inspectRunSourceOnHost, writeReviewChangeOnHost } from "@/src/modules/execution-pool/server/host";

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
const put = (root: string, file: string, content: string): void => {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
};

const CHECKED: HandoffStageThreadRecord = {
  stageThreadId: "st-checks", pipelineId: "hp-commits", stage: "stage0_verify", stageKey: "stage0_verify:r0",
  threadId: "host-checks", role: "host", modelRole: "stage0-zero-llm", providerId: null, model: null, waveIndex: 0,
  nodeId: null, status: "completed", verdict: "pass", mergeLane: null, waveTasks: [], summary: "STAGE0 invented",
  blockers: [], error: null, createdAt: 2, updatedAt: 2, completedAt: 2,
};

const SETTINGS = {
  autoCommit: true, branchStrategy: "feature-branch", branchPrefix: "feat/", baseBranch: "main", worktreeIsolation: "managed-worktree",
  deliveryTarget: "merge-to-main-and-push", prAutoComment: false, prDraft: false, autoCleanupWorktree: false, deleteBranchAfterMerge: false,
};

function project() {
  const origin = temp("origin");
  gitIn(origin)("init", "-q", "--bare", "-b", "main");
  const root = temp("project");
  const git = gitIn(root);
  git("init", "-q", "-b", "main");
  for (const [key, value] of [["user.email", "invented@example.invalid"], ["user.name", "Invented"], ["core.autocrlf", "false"], ["commit.gpgsign", "false"]] as const) git("config", key, value);
  put(root, "a.txt", "one\n");
  put(root, ".gitignore", "notes.txt\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "main");
  const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir: temp("bb") });
  cleanups.push(() => host.harness.lifecycle.dispose());
  const caller = createExecutionHostClientRepo(host.bb, { allowLocalHostFallback: true });
  const commands: string[][] = [];
  const deliver = async (
    place: Partial<Record<keyof HandoffPipelineRecord, unknown>>,
    settings: Partial<Record<keyof typeof SETTINGS, unknown>> = {},
    onCommand: (argv: readonly string[]) => object | undefined = () => undefined,
  ) => createGitDeliveryService({
    coreBridgeService: {} as never,
    hostCaller: {
      ...caller,
      runZeroLeakWorker: async (input, options) => {
        commands.push([...input.argv]);
        return onCommand(input.argv) as never ?? caller.runZeroLeakWorker(input, options);
      },
    },
    getGitDeliverySettings: () => ({ ...SETTINGS, ...settings }) as never,
  }).deliverAndCleanup({
    stageThreads: place.reviewChange ? [CHECKED] : [],
    pipeline: handoffPipelineRecordSchema.parse({
      pipelineId: "hp", runId: "run-one", projectId: "proj", environmentId: null, workspaceRoot: root, hostId: "local", parentThreadId: null, routeKind: "feature", workType: "backend",
      title: "Invented delivery", goal: "Do it.", qualityLoopMode: "blockers-only", maxFixRounds: 1, autoEscalateFailures: 1, maxParallelWorkers: 1, pilotFirstRequired: false,
      allowGreenAutoAdvance: true, stage: "done", status: "running", fixRound: 0, currentWaveIndex: 0, waveTasks: [], error: null, createdAt: 1, updatedAt: 1, completedAt: null, ...place,
    }),
  });
  const ownCopy = async () => {
    const copy = await createRunWorkspaceOnHost(
      { sourcePath: root, slug: "run-one", branchName: "feat/run-one", uncommittedChanges: "leave" }, { worktreesRoot: temp("trees") },
    );
    const place = async () => ({
      workspaceRoot: copy.workspacePath,
      reviewChange: (await writeReviewChangeOnHost({ workspacePath: copy.workspacePath!, baseCommit: copy.baseCommit!, round: "r0" })).change,
      runWorkspace: { mode: "own", sourcePath: root, repoRoot: copy.repoRoot, worktreePath: copy.worktreePath, branchName: copy.branchName, startBranch: copy.startBranch, baseCommit: copy.baseCommit },
    });
    return { folder: copy.workspacePath!, place };
  };
  const onServer = (): string => gitIn(origin)("rev-parse", "main");
  return { root, git, origin, deliver, commands, ownCopy, onServer };
}

describe("a delivery that is tried again", () => {
  it("sends the run's own commit, not the next one the owner made on the same branch", async () => {
    const env = project();
    const { folder, place } = await env.ownCopy();
    put(folder, "a.txt", "the run\n");
    const pipeline = await place();
    // The first attempt commits and does not get further; the owner takes the branch over without a merge and works on.
    expect(await env.deliver(pipeline, { deliveryTarget: "commit-only" })).toMatchObject({ ok: true });
    const runCommit = gitIn(folder)("rev-parse", "HEAD");
    env.git("merge", "-q", "--ff-only", "feat/run-one");
    put(env.root, "mine.txt", "not ready\n");
    env.git("add", "-A");
    env.git("commit", "-q", "-m", "the owner's own work");
    expect(await env.deliver(pipeline)).toMatchObject({ ok: true, pushed: true });
    expect(env.onServer()).toBe(runCommit);
  });

  it("leaves a branch alone that somebody moved meanwhile", async () => {
    const env = project();
    const { folder, place } = await env.ownCopy();
    put(folder, "a.txt", "the run\n");
    const pipeline = await place();
    const inCopy = gitIn(folder);
    inCopy("add", "-A");
    inCopy("commit", "-q", "-m", "an agent commits after the checks");
    let late = "";
    const receipt = await env.deliver(pipeline, {}, (argv) => {
      // Between the look at the branch and its move another commit arrives.
      if (late === "" && argv[1] === "update-ref" && argv[2] === "refs/heads/feat/run-one") {
        put(folder, "late.txt", "late\n");
        inCopy("add", "-A");
        inCopy("commit", "-q", "-m", "late work");
        late = inCopy("rev-parse", "HEAD");
      }
      return undefined;
    });
    expect(receipt).toMatchObject({ ok: false, pushed: false });
    expect(receipt.error).toContain("moved by somebody else");
    expect(inCopy("rev-parse", "refs/heads/feat/run-one")).toBe(late);
  });
});

describe("a delivery in the folder of the owner", () => {
  const shared = { runWorkspace: { mode: "shared", sourcePath: null } };

  it("never writes over a file git ignores, and keeps the work on its branch", async () => {
    const env = project();
    env.git("checkout", "-q", "-b", "feat/work");
    put(env.root, "notes.txt", "from the run\n");
    env.git("add", "-f", "notes.txt");
    env.git("commit", "-q", "-m", "adds a file main ignores");
    // The base branch lies open in another folder of the owner, with notes there that git does not watch.
    const other = join(temp("other"), "main");
    env.git("worktree", "add", "-q", other, "main");
    put(other, "notes.txt", "the owner's notes\n");
    const receipt = await env.deliver(shared);
    expect(readFileSync(join(other, "notes.txt"), "utf8")).toBe("the owner's notes\n");
    expect(receipt).toMatchObject({ ok: true, mergedToBase: false, pushed: true });
    expect(receipt.summary).toContain("not merged into main");
  });

  it("does not end a merge the owner is in the middle of", async () => {
    const env = project();
    env.git("checkout", "-q", "-b", "owner");
    put(env.root, "a.txt", "owner\n");
    env.git("commit", "-qam", "owner");
    env.git("checkout", "-q", "main");
    put(env.root, "a.txt", "main\n");
    env.git("commit", "-qam", "main");
    const work = join(temp("work"), "copy");
    env.git("worktree", "add", "-q", "-b", "feat/work", work, "HEAD~1");
    put(work, "b.txt", "run\n");
    gitIn(work)("add", "-A");
    gitIn(work)("commit", "-q", "-m", "the run");
    expect(() => env.git("merge", "-q", "owner")).toThrow();
    expect(existsSync(join(env.root, ".git/MERGE_HEAD"))).toBe(true);
    const receipt = await env.deliver({ ...shared, workspaceRoot: work });
    expect(existsSync(join(env.root, ".git/MERGE_HEAD"))).toBe(true);
    expect(receipt).toMatchObject({ ok: true, mergedToBase: false });
  });

  it("merges, sends and goes back to the usual branch", async () => {
    const env = project();
    put(env.root, "a.txt", "the run\n");
    const receipt = await env.deliver(shared, { deleteBranchAfterMerge: true });
    expect(receipt).toMatchObject({ ok: true, pushed: true, mergedToBase: true, branchDeleted: true });
    expect(env.git("symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(env.git("status", "--porcelain")).toBe("");
    expect(env.git("show", "main:a.txt")).toBe("the run");
    expect(env.onServer()).toBe(env.git("rev-parse", "main"));
  });

  it("sends nothing while work is not committed and automatic commits are off", async () => {
    const env = project();
    env.git("checkout", "-q", "-b", "feat/work");
    put(env.root, "b.txt", "committed\n");
    env.git("add", "-A");
    env.git("commit", "-q", "-m", "older work");
    put(env.root, "a.txt", "not committed\n");
    const before = env.onServer();
    const receipt = await env.deliver(shared, { autoCommit: false });
    expect(receipt).toMatchObject({ ok: true, pushed: false, mergedToBase: false });
    expect(receipt.summary).toContain("nothing was committed or sent");
    expect(env.onServer()).toBe(before);
    expect(env.commands.some((argv) => argv[1] === "push")).toBe(false);
  });

  it("takes only git's own word that there is no repository", async () => {
    const env = project();
    const unread = await env.deliver(shared, {}, (argv) => argv.includes("--is-inside-work-tree")
      ? { exitCode: null, stdout: "", stderr: "spawn git ENOENT", timedOut: false } : undefined);
    expect(unread).toMatchObject({ ok: false, skipped: false });
    const plain = temp("plain");
    expect(await env.deliver({ ...shared, workspaceRoot: plain })).toMatchObject({ ok: true, skipped: true });
    writeFileSync(join(env.root, ".git/config"), "broken line without a section\n");
    expect(await env.deliver(shared)).toMatchObject({ ok: false, skipped: false });
  });

  it.each([["the branch", "--abbrev-ref"], ["the server", "get-url"]])("sends nothing and calls nothing done when a question about %s was broken off", async (_what, word) => {
    const env = project();
    env.git("checkout", "-q", "-b", "topic");
    put(env.root, "a.txt", "two\n");
    const before = env.onServer();
    const outcome = await env.deliver(shared, { branchStrategy: "current-branch", deliveryTarget: "push-branch" }, (argv) => argv.includes(word)
      ? { launched: true, exitCode: null, stdoutSnippet: "", stderrSnippet: "", stdoutTruncated: false, stderrTruncated: false, timedOut: false, durationMs: 1, exposedEnvKeys: [] } : undefined);
    expect(outcome).toMatchObject({ ok: false, pushed: false });
    expect(env.commands.filter((argv) => argv.includes("push"))).toEqual([]);
    expect(env.onServer()).toBe(before);
  });
});

it("a repository that git cannot read is not taken for a folder without one", async () => {
  const plain = temp("plain");
  expect(await inspectRunSourceOnHost({ sourcePath: plain })).toMatchObject({ kind: "not-a-repository" });
  // The main repository of a second checkout has moved.
  const moved = temp("moved");
  put(moved, ".git", "gitdir: " + join(plain, "gone", ".git", "worktrees", "moved") + "\n");
  await expect(inspectRunSourceOnHost({ sourcePath: moved })).rejects.toThrow("git could not read");
  const broken = temp("broken");
  mkdirSync(join(broken, ".git"));
  await expect(inspectRunSourceOnHost({ sourcePath: broken })).rejects.toThrow("git could not read");
});
