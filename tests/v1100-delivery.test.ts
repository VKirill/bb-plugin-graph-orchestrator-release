import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  handoffPipelineRecordSchema,
  type HandoffPipelineRecord,
  type HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import type { GitDeliverySettings } from "@/src/contracts/pm-schemas";
import { buildPrBody, buildPrReviewComment } from "@/src/modules/execution-pool";
import { redactSecrets } from "@/src/shared/redaction";
import { createExecutionHostClientRepo, createGitDeliveryService } from "@/src/modules/execution-pool/server";
import {
  createRunWorkspaceOnHost,
  removeRunWorkspaceOnHost,
  restoreReviewedFilesOnHost,
  writeReviewChangeOnHost,
} from "@/src/modules/execution-pool/server/host";
import { DEFAULT_GIT_DELIVERY_SETTINGS } from "@/src/modules/pm-room/server";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function tempFolder(name: string): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "go-v1100-" + name + "-")));
  cleanups.push(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
  return folder;
}

function gitIn(root: string): (...args: string[]) => string {
  return (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString().trim();
}

/** A project with a server, the owner's folder on `feat/owner`, and a run that started from there. */
async function makeRun(options: { startBranch?: string } = {}) {
  const root = tempFolder("owner");
  const origin = tempFolder("origin");
  const git = gitIn(root);
  const remote = gitIn(origin);
  remote("init", "-q", "--bare", "-b", "main");
  git("init", "-q", "-b", "main");
  git("config", "user.email", "invented@example.invalid");
  git("config", "user.name", "Invented");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(root, ".gitignore"), "private.txt\n");
  writeFileSync(join(root, "a.txt"), "one\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "main");
  const startBranch = options.startBranch ?? "feat/owner";
  if (startBranch !== "main") {
    git("checkout", "-q", "-b", startBranch);
    writeFileSync(join(root, "unfinished.txt"), "owner's earlier work\n");
    git("add", "-A");
    git("commit", "-q", "-m", "unfinished");
  }
  const copy = await createRunWorkspaceOnHost(
    { sourcePath: root, slug: "run-one", branchName: "feat/run-one", uncommittedChanges: "leave" },
    { worktreesRoot: tempFolder("trees") },
  );
  if (!copy.ok) throw new Error("no copy: " + JSON.stringify(copy));
  const workspace = copy.workspacePath!;
  const inCopy = gitIn(workspace);

  const dataDir = tempFolder("bb");
  const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir });
  cleanups.push(() => host.harness.lifecycle.dispose());
  const caller = createExecutionHostClientRepo(host.bb, { allowLocalHostFallback: true });

  const pipeline = (overrides: Partial<HandoffPipelineRecord> = {}): HandoffPipelineRecord => handoffPipelineRecordSchema.parse({
    pipelineId: "hp-delivery", runId: "run-delivery", projectId: "proj-invented", environmentId: null,
    workspaceRoot: workspace, hostId: "local", parentThreadId: null, routeKind: "feature", workType: "backend",
    title: "Invented delivery", goal: "Deliver invented work.", qualityLoopMode: "blockers-only", maxFixRounds: 1,
    autoEscalateFailures: 1, maxParallelWorkers: 1, pilotFirstRequired: false, allowGreenAutoAdvance: true,
    stage: "merge_judge", status: "running", fixRound: 0, currentWaveIndex: 0, waveTasks: [], error: null,
    createdAt: 1, updatedAt: 1, completedAt: null,
    runWorkspace: {
      mode: "own", sourcePath: root, repoRoot: root, worktreePath: copy.worktreePath, branchName: copy.branchName,
      startBranch, baseCommit: copy.baseCommit,
    },
    ...overrides,
  });

  return {
    root, git, workspace, inCopy, remote, copy, pipeline,
    /** What Stage-0 records: the exact files that were checked. */
    async check(): Promise<Partial<HandoffPipelineRecord>> {
      const { change, error } = await writeReviewChangeOnHost({ workspacePath: workspace, baseCommit: copy.baseCommit!, round: "r0" });
      if (change === null) throw new Error(String(error));
      return { reviewChange: change };
    },
    deliver(
      settings: Partial<GitDeliverySettings>,
      overrides: Partial<HandoffPipelineRecord> = {},
      onCommand?: (argv: readonly string[]) => { exitCode: number; stderr: string } | undefined,
    ) {
      return createGitDeliveryService({
        coreBridgeService: {},
        hostCaller: {
          scanAddedSecrets: caller.scanAddedSecrets, inspectRunSource: caller.inspectRunSource,
          runZeroLeakWorker: async (input, route) => {
            const scripted = onCommand?.(input.argv);
            return scripted === undefined ? caller.runZeroLeakWorker(input, route) : {
              launched: true, exitCode: scripted.exitCode, timedOut: false, durationMs: 1, exposedEnvKeys: [],
              stdoutSnippet: "", stderrSnippet: scripted.stderr,
            };
          },
        },
        getGitDeliverySettings: () => ({ ...DEFAULT_GIT_DELIVERY_SETTINGS, deliveryTarget: "push-branch", ...settings }),
        releaseRunWorkspace: async () => {
          const { removed, reason } = await removeRunWorkspaceOnHost({ repoRoot: root, worktreePath: copy.worktreePath! });
          return { released: removed, reason };
        },
      }).deliverAndCleanup({ pipeline: pipeline(overrides), stageThreads: [CHECKED], checkCommitted: () => Promise.resolve({ kind: "passed" }) });
    },
  };
}

type Run = Awaited<ReturnType<typeof makeRun>>;

const CHECKED: HandoffStageThreadRecord = {
  stageThreadId: "st-checks", pipelineId: "hp-delivery", stage: "stage0_verify", stageKey: "stage0_verify:r0",
  threadId: "host-checks", role: "host", modelRole: "stage0-zero-llm", providerId: null, model: null, waveIndex: 0,
  nodeId: null, status: "completed", verdict: "pass", mergeLane: null, waveTasks: [], summary: "STAGE0 invented",
  blockers: [], error: null, createdAt: 2, updatedAt: 2, completedAt: 2,
};

describe("work of a run that started from a feature branch", () => {
  it("goes into that branch and to the server, and the copy is removed", async () => {
    const run = await makeRun();
    writeFileSync(join(run.workspace, "b.txt"), "work\n");

    const receipt = await run.deliver({}, await run.check());

    expect(receipt).toMatchObject({ ok: true, pushed: true, branchName: "feat/owner", worktreeCleaned: true, branchDeleted: true });
    expect(run.git("show", "feat/owner:b.txt")).toBe("work");
    expect(run.remote("rev-parse", "feat/owner")).toBe(run.git("rev-parse", "feat/owner"));
    expect(readFileSync(join(run.root, "b.txt"), "utf8")).toBe("work\n");
    expect(existsSync(run.workspace)).toBe(false);
  });

  it("does not overwrite a file of the owner that git ignores", async () => {
    const run = await makeRun();
    writeFileSync(join(run.root, "private.txt"), "unique notes\n");
    writeFileSync(join(run.workspace, "private.txt"), "default template\n");
    run.inCopy("add", "-f", "private.txt");
    run.inCopy("commit", "-q", "-m", "template");

    const receipt = await run.deliver({ deliveryTarget: "commit-only" }, await run.check());

    expect(readFileSync(join(run.root, "private.txt"), "utf8")).toBe("unique notes\n");
    expect(receipt).toMatchObject({ ok: true, branchName: "feat/run-one" });
    expect(receipt.summary).toContain("kept on its own branch");
  });

  it("leaves no conflict in the owner's folder, whatever their git settings", async () => {
    const run = await makeRun();
    run.git("config", "merge.autoStash", "true");
    run.git("config", "branch.feat/owner.mergeOptions", "--squash");
    writeFileSync(join(run.root, "a.txt"), "owner edits\n");
    writeFileSync(join(run.workspace, "a.txt"), "run edits\n");

    const receipt = await run.deliver({}, await run.check());

    expect(run.git("status", "--porcelain")).toBe("M a.txt");
    expect(readFileSync(join(run.root, "a.txt"), "utf8")).toBe("owner edits\n");
    expect(run.git("stash", "list")).toBe("");
    expect(receipt).toMatchObject({ ok: true, branchName: "feat/run-one" });
    expect(run.remote("show", "feat/run-one:a.txt")).toBe("run edits");
  });

  it("sends only its own commit when the owner committed between two attempts", async () => {
    const run = await makeRun();
    writeFileSync(join(run.workspace, "b.txt"), "work\n");
    const checked = await run.check();
    let refusals = 1;
    const push = (argv: readonly string[]) =>
      argv[1] === "push" && refusals-- > 0 ? { exitCode: 1, stderr: "server hung up" } : undefined;

    expect((await run.deliver({}, checked, push)).ok).toBe(false);
    const delivered = run.git("rev-parse", "feat/owner");
    writeFileSync(join(run.root, "not-ready.txt"), "private draft\n");
    run.git("add", "-A");
    run.git("commit", "-q", "-m", "not for the server yet");

    expect(await run.deliver({}, checked, push)).toMatchObject({ ok: true, pushed: true, branchName: "feat/owner" });
    expect(run.remote("rev-parse", "feat/owner")).toBe(delivered);
    // A third attempt finds the work on the server, even after the owner sent theirs on top of it.
    run.git("push", "-q", "origin", "feat/owner");
    expect(await run.deliver({ autoCleanupWorktree: false }, { ...checked, workspaceRoot: run.root })).toMatchObject({ ok: true });
    expect(run.remote("rev-parse", "feat/owner")).toBe(run.git("rev-parse", "feat/owner"));
  });

  it("is not merged into the base branch together with the owner's unfinished work", async () => {
    const run = await makeRun();
    writeFileSync(join(run.workspace, "b.txt"), "work\n");
    const mainBefore = run.remote("rev-parse", "main");

    const receipt = await run.deliver({ deliveryTarget: "merge-to-main-and-push" }, await run.check());

    expect(receipt).toMatchObject({ ok: true, pushed: true, mergedToBase: false, branchName: "feat/owner" });
    expect(receipt.summary).toContain("not merged into main, because the run started from feat/owner");
    expect(run.remote("rev-parse", "main")).toBe(mainBefore);
    expect(run.git("symbolic-ref", "--short", "HEAD")).toBe("feat/owner");
  });
});

describe("what is committed", () => {
  it("is exactly what was checked, whatever lies in the copy by now", async () => {
    const run = await makeRun({ startBranch: "main" });
    writeFileSync(join(run.workspace, "b.txt"), "checked\n");
    const checked = await run.check();
    writeFileSync(join(run.workspace, "late.txt"), "nobody looked at this\n");

    const receipt = await run.deliver({}, checked);

    expect(receipt).toMatchObject({ ok: true, pushed: true, branchName: "feat/run-one", worktreeCleaned: false });
    expect(run.remote("rev-parse", "feat/run-one^{tree}")).toBe(checked.reviewChange!.tree);
    expect(readFileSync(join(run.workspace, "late.txt"), "utf8")).toBe("nobody looked at this\n");
  });

  it("names files that the project's commit hook changed", async () => {
    const run = await makeRun({ startBranch: "main" });
    const hook = join(run.root, ".git", "hooks", "pre-commit");
    mkdirSync(join(run.root, ".git", "hooks"), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\necho generated > extra.txt\ngit add extra.txt\n");
    chmodSync(hook, 0o755);
    writeFileSync(join(run.workspace, "b.txt"), "checked\n");

    const receipt = await run.deliver({}, await run.check());

    expect(receipt.ok).toBe(true);
    expect(receipt.summary).toContain("commit hooks changed extra.txt after the checks");
  });

  it("waits in the copy when automatic commits are off, and nothing counts as sent", async () => {
    const run = await makeRun();
    writeFileSync(join(run.workspace, "b.txt"), "checked\n");

    const receipt = await run.deliver({ autoCommit: false }, await run.check());

    expect(receipt).toMatchObject({ ok: true, pushed: false, worktreeCleaned: false });
    expect(receipt.summary).toContain("The checked work waits in " + run.workspace);
    expect(run.remote("branch", "--list", "feat/owner")).toBe("");
  });

  it("is sent by the second attempt although a commit hook formatted it", async () => {
    const run = await makeRun({ startBranch: "main" });
    const hook = join(run.root, ".git", "hooks", "pre-commit");
    mkdirSync(join(run.root, ".git", "hooks"), { recursive: true });
    // Like lint-staged: formats what is staged and refuses a commit that would then be empty.
    writeFileSync(hook, "#!/bin/sh\necho formatted > b.txt\ngit add b.txt\n! git diff --cached --quiet HEAD\n");
    chmodSync(hook, 0o755);
    writeFileSync(join(run.workspace, "b.txt"), "checked\n");
    const checked = await run.check();
    const tree = checked.reviewChange!.tree;
    let faults = 1;
    const reset = (argv: readonly string[]) =>
      argv[1] === "push" && faults-- > 0 ? { exitCode: 1, stderr: "Connection reset by peer" } : undefined;

    expect((await run.deliver({}, checked, reset)).ok).toBe(false);
    // The formatted files are the delivered ones: neither unchecked edits nor something to undo.
    expect(await restoreReviewedFilesOnHost({ workspacePath: run.workspace, tree })).toMatchObject({ ok: true, files: [] });
    expect(await run.deliver({}, checked, reset)).toMatchObject({ ok: true, pushed: true, worktreeCleaned: true });
    expect(run.remote("show", "feat/run-one:b.txt")).toBe("formatted");
    expect(run.remote("rev-list", "--count", "main..feat/run-one")).toBe("1");
  });

  it.each([
    ["on the run's own branch", (run: Run) => run.inCopy("status")],
    ["on another branch", (run: Run) => { run.git("branch", "private"); run.inCopy("checkout", "-q", "private"); }],
    ["on no branch", (run: Run) => run.inCopy("checkout", "-q", "--detach")],
  ])("never brings along what was committed after the checks %s", async (_name, move) => {
    const run = await makeRun();
    writeFileSync(join(run.workspace, "b.txt"), "work\n");
    const checked = await run.check();
    move(run);
    writeFileSync(join(run.workspace, "notes.txt"), "a reviewer's notes\n");
    run.inCopy("add", "notes.txt");
    run.inCopy("commit", "-q", "-m", "notes");
    const notes = run.inCopy("rev-parse", "HEAD");
    await restoreReviewedFilesOnHost({ workspacePath: run.workspace, tree: checked.reviewChange!.tree });

    const receipt = await run.deliver({}, checked);

    expect(receipt).toMatchObject({ ok: true, pushed: true, branchName: "feat/owner", worktreeCleaned: true });
    expect(run.remote("show", "feat/owner:b.txt")).toBe("work");
    expect(run.remote("log", "--format=%s", "feat/owner")).not.toContain("notes");
    const holder = run.git("branch", "--contains", notes, "--format=%(refname:short)");
    expect(holder).not.toBe("");
    expect(receipt.summary).toContain("not checked stay here on " + holder);
  });

  it("stays on the run's own branch while nobody can say whether the start branch is the main one", async () => {
    const run = await makeRun({ startBranch: "trunk" });
    run.git("remote", "set-url", "origin", join(run.root, "gone"));
    writeFileSync(join(run.workspace, "b.txt"), "work\n");
    const before = run.git("rev-parse", "trunk");
    const receipt = await run.deliver({ deliveryTarget: "commit-only" }, await run.check());
    expect(receipt).toMatchObject({ ok: true, branchName: "feat/run-one" });
    expect(receipt.summary).toContain("nobody could say whether trunk is the main branch");
    expect(run.git("rev-parse", "trunk")).toBe(before);
  });

  it("is not lost on a branch without commits", async () => {
    const run = await makeRun();
    writeFileSync(join(run.workspace, "b.txt"), "work\n");
    const checked = await run.check();
    run.inCopy("checkout", "-q", "--orphan", "unborn");
    expect(await run.deliver({}, checked)).toMatchObject({ ok: true, pushed: true, branchName: "feat/owner" });
    expect(run.remote("show", "feat/owner:b.txt")).toBe("work");
  });

  it("never lands on a branch the run did not make", async () => {
    const run = await makeRun({ startBranch: "main" });
    run.git("branch", "owner/other");
    run.inCopy("checkout", "-q", "owner/other");
    writeFileSync(join(run.workspace, "b.txt"), "work\n");
    const other = run.git("rev-parse", "owner/other");

    const receipt = await run.deliver({}, await run.check());

    expect(receipt).toMatchObject({ ok: true, branchName: "feat/run-one" });
    expect(run.git("rev-parse", "owner/other")).toBe(other);
    expect(run.remote("show", "feat/run-one:b.txt")).toBe("work");
  });

  it("counts as delivered when only the cleanup afterwards fails", async () => {
    const run = await makeRun();
    writeFileSync(join(run.workspace, "b.txt"), "work\n");
    const receipt = await run.deliver({}, await run.check(), (argv) => {
      if (argv[1] === "branch" && argv[2] === "-d") throw new Error("connection reset");
      return undefined;
    });
    expect(receipt).toMatchObject({ ok: true, pushed: true, worktreeCleaned: true, branchDeleted: false });
  });
});

describe("a merge into the base branch", () => {
  const merge = { deliveryTarget: "merge-to-main-and-push" } as const;

  it("moves the owner's folder forward and removes the copy and its branch", async () => {
    const run = await makeRun({ startBranch: "main" });
    run.git("config", "branch.main.mergeOptions", "--no-commit");
    writeFileSync(join(run.workspace, "b.txt"), "work\n");
    writeFileSync(join(run.root, "c.txt"), "the owner went on\n");
    run.git("add", "-A");
    run.git("commit", "-q", "-m", "owner");

    expect(await run.deliver(merge, await run.check()))
      .toMatchObject({ ok: true, pushed: true, mergedToBase: true, worktreeCleaned: true, branchDeleted: true });
    expect(run.git("status", "--porcelain")).toBe("");
    expect(readFileSync(join(run.root, "b.txt"), "utf8")).toBe("work\n");
    expect(run.remote("rev-parse", "main")).toBe(run.git("rev-parse", "main"));
    expect(run.git("log", "-1", "--format=%s")).toBe("merge: Invented delivery (run-delivery)");
  });

  it.each([
    ["edits", "a.txt", "one\nowner edits\n"], ["ignored files", "private.txt", "unique notes\n"],
  ])("keeps the owner's %s and leaves the work on its branch", async (_name, file, content) => {
    const run = await makeRun({ startBranch: "main" });
    run.git("config", "merge.autoStash", "true");
    writeFileSync(join(run.root, file), content);
    writeFileSync(join(run.workspace, file), "from the run\n");
    run.inCopy("add", "-f", file);

    const receipt = await run.deliver(merge, await run.check());

    expect(readFileSync(join(run.root, file), "utf8")).toBe(content);
    expect(run.git("stash", "list")).toBe("");
    expect(receipt).toMatchObject({ ok: true, pushed: true, mergedToBase: false, branchName: "feat/run-one" });
    expect(receipt.summary).toContain("not merged into main: main in " + run.git("rev-parse", "--show-toplevel"));
    expect(run.remote("show", "feat/run-one:" + file)).toBe("from the run");
  });

  it("sends only the merge when the owner committed between two attempts", async () => {
    const run = await makeRun({ startBranch: "main" });
    writeFileSync(join(run.workspace, "b.txt"), "work\n");
    const checked = await run.check();
    let faults = 1;
    const push = (argv: readonly string[]) => argv[1] === "push" && faults-- > 0 ? { exitCode: 1, stderr: "timed out" } : undefined;
    expect(await run.deliver(merge, checked, push)).toMatchObject({ ok: false, mergedToBase: true });
    const merged = run.git("rev-parse", "main");
    writeFileSync(join(run.root, "draft.txt"), "private\n");
    run.git("add", "-A");
    run.git("commit", "-q", "-m", "not for the server yet");

    expect(await run.deliver(merge, checked, push)).toMatchObject({ ok: true, pushed: true, mergedToBase: true });
    expect(run.remote("rev-parse", "main")).toBe(merged);
  });

  it("names the files of a conflict and changes nothing", async () => {
    const run = await makeRun({ startBranch: "main" });
    writeFileSync(join(run.workspace, "a.txt"), "from the run\n");
    writeFileSync(join(run.root, "a.txt"), "from the owner\n");
    run.git("commit", "-q", "-am", "owner");
    const before = run.git("rev-parse", "main");
    const receipt = await run.deliver(merge, await run.check());
    expect(receipt).toMatchObject({ ok: false, mergedToBase: false, error: "merge conflict with main in a.txt" });
    expect(run.git("rev-parse", "main")).toBe(before);
    expect(run.git("status", "--porcelain")).toBe("");
  });

  it("does not take a tag for the base branch", async () => {
    const run = await makeRun({ startBranch: "main" });
    run.git("tag", "release");
    writeFileSync(join(run.workspace, "b.txt"), "work\n");
    const receipt = await run.deliver({ ...merge, baseBranch: "release" },
      { ...await run.check(), runWorkspace: { ...run.pipeline().runWorkspace!, startBranch: null } });
    expect(receipt).toMatchObject({ ok: false, error: "the base branch release does not exist", worktreeCleaned: false });
  });

  it("does not take a file of the same name for the branch", async () => {
    const run = await makeRun({ startBranch: "main" });
    run.git("checkout", "-q", "-b", "elsewhere");
    writeFileSync(join(run.root, "release"), "tracked\n");
    run.git("add", "-A");
    run.git("commit", "-q", "-m", "a file named like the base branch");
    writeFileSync(join(run.root, "release"), "owner edits\n");
    writeFileSync(join(run.workspace, "b.txt"), "work\n");

    // The configured base branch does not exist at all, and the merge happens in the owner's folder.
    const receipt = await run.deliver(
      { deliveryTarget: "merge-to-main-and-push", baseBranch: "release" },
      { ...await run.check(), runWorkspace: { ...run.pipeline().runWorkspace!, startBranch: null } },
    );

    expect(receipt).toMatchObject({ ok: false, mergedToBase: false });
    expect(readFileSync(join(run.root, "release"), "utf8")).toBe("owner edits\n");
  });

  it("happens in the folder that has the base branch open, also for a run stored by an older version", async () => {
    const run = await makeRun({ startBranch: "main" });
    writeFileSync(join(run.workspace, "b.txt"), "work\n");

    const receipt = await run.deliver({ deliveryTarget: "merge-to-main-and-push" }, { runWorkspace: undefined });

    expect(receipt).toMatchObject({ ok: true, pushed: true, mergedToBase: true });
    expect(run.git("symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(run.remote("show", "main:b.txt")).toBe("work");
  });
});

describe("removing a copy", () => {
  it("first gives a branch to a commit that has none", async () => {
    const run = await makeRun({ startBranch: "main" });
    run.inCopy("checkout", "-q", "--detach");
    writeFileSync(join(run.workspace, "b.txt"), "work without a branch\n");
    run.inCopy("add", "-A");
    run.inCopy("commit", "-q", "-m", "lonely");
    const lonely = run.inCopy("rev-parse", "HEAD");
    // A stash also points at the commit, but only until somebody drops it.
    writeFileSync(join(run.workspace, "b.txt"), "edited\n");
    run.inCopy("stash");

    expect(await removeRunWorkspaceOnHost({ repoRoot: run.root, worktreePath: run.copy.worktreePath! })).toEqual({ removed: true, reason: null });
    expect(run.git("branch", "--contains", lonely, "--format=%(refname:short)")).toBe("feat/run-one-detached-" + lonely.slice(0, 12));
  });
});

describe("text that goes into a pull request", () => {
  // Invented values assembled at runtime so the repository never holds a literal secret.
  const token = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4";

  it("carries no secret, not even a shortened one", async () => {
    const summary = "x".repeat(120) + " " + token;
    const input = {
      pipeline: { runId: "run-" + token, routeKind: "feature", workType: "backend", goal: "Use " + token } as HandoffPipelineRecord,
      stageThreads: [{ ...CHECKED, summary }],
    };
    expect(buildPrReviewComment(input)).not.toContain("ghp_");
    const body = buildPrBody({ ...input, branchName: "a", baseBranch: "b" });
    expect(body).toContain("Use [redacted]");
    expect(body).not.toContain("ghp_");
  });

  it.each([
    ["a private key", "-----BEGIN RSA " + "PRIVATE KEY-----\nabc\n-----END RSA " + "PRIVATE KEY-----"],
    ["a cut private key", "-----BEGIN " + "PRIVATE KEY-----\nabc"],
    ["a header", "Bearer " + "abcdefghijklmnop.qrst"],
    ["a basic header", "Authorization: Basic " + "aW52ZW50ZWQ6c2VjcmV0"],
    ["a password in an address", "https://user:" + "invented@"],
    ["a fine-grained token", "github_pat_" + "11ABCDEFG0abcdefghijkl"],
  ])("hides %s and leaves ordinary words", (_name, secret) => {
    expect(redactSecrets("before " + secret)).toBe("before [redacted]");
    expect(redactSecrets("The bearer of this token opens the task list.")).toBe("The bearer of this token opens the task list.");
  });
});
