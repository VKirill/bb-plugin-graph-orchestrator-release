import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RunZeroLeakWorkerHostOutput } from "@/src/contracts/execution-schemas";
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import type { GitDeliverySettings } from "@/src/contracts/pm-schemas";
import { classifyDeliveryFailure } from "@/src/modules/execution-pool";
import {
  createExecutionHostClientRepo,
  createGitDeliveryService,
  type ExecutionHostCaller,
} from "@/src/modules/execution-pool/server";
import { DEFAULT_GIT_DELIVERY_SETTINGS } from "@/src/modules/pm-room/server";

// Invented token assembled at runtime so the repository never holds a literal secret.
const INVENTED_SECRET = "AKIA" + "ABCDEFGHIJKLMNOP";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function makeRepo(): { root: string; git: (...args: string[]) => string } {
  const root = mkdtempSync(join(tmpdir(), "go-v190-safe-staging-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "invented@example.invalid");
  git("config", "user.name", "Invented");
  // The SDK test setup hides the user's git config from this process, but the worker reads the real
  // one. A repository setting makes both sides agree on line endings on Windows.
  git("config", "core.autocrlf", "false");
  return { root, git };
}

function makeLocalCaller(): ExecutionHostCaller {
  const dataDir = mkdtempSync(join(tmpdir(), "go-v190-safe-staging-bb-"));
  const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir });
  cleanups.push(async () => {
    await host.harness.lifecycle.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return createExecutionHostClientRepo(host.bb, { allowLocalHostFallback: true });
}

function makePipeline(workspaceRoot: string): HandoffPipelineRecord {
  return {
    pipelineId: "hp-staging-invented",
    runId: "run-staging-invented",
    projectId: "proj-invented",
    environmentId: null,
    workspaceRoot,
    hostId: "local",
    parentThreadId: null,
    routeKind: "feature",
    workType: "backend",
    title: "Invented staging pipeline",
    goal: "Deliver invented work.",
    qualityLoopMode: "blockers-only",
    maxFixRounds: 1,
    autoEscalateFailures: 1,
    maxParallelWorkers: 1,
    pilotFirstRequired: false,
    allowGreenAutoAdvance: true,
    stage: "merge_judge",
    status: "running",
    fixRound: 0,
    currentWaveIndex: 0,
    waveTasks: [],
    error: null,
    createdAt: 1,
    updatedAt: 1,
    completedAt: null,
  };
}

const kv = {
  createManagedWorktree: async () => ({
    ok: false, environmentId: null, workspacePath: null, hostId: null, branchName: null,
  }),
  cleanupManagedWorktree: async () => ({ ok: true, archivedThreads: 0, deleted: true }),
  listManagedWorktrees: async () => [],
  kvGet: async () => undefined,
  kvSet: async () => undefined,
};

type ScriptedResult = Partial<RunZeroLeakWorkerHostOutput>;

async function deliverScripted(
  script: (command: string) => ScriptedResult | undefined,
  settings: Partial<GitDeliverySettings> = {},
) {
  const commands: string[] = [];
  const service = createGitDeliveryService({
    coreBridgeService: kv,
    hostCaller: {
      runZeroLeakWorker: async ({ argv }) => {
        const command = argv.join(" ");
        commands.push(command);
        const defaults: Record<string, string> = {
          "git rev-parse --is-inside-work-tree": "true",
          "git rev-parse --abbrev-ref HEAD": "feature/invented",
          "git status --porcelain": " M src/invented.ts",
          "git rev-parse --short HEAD": "abc1234",
          "git remote get-url origin": "https://example.invalid/invented.git",
        };
        return {
          launched: true,
          exitCode: 0,
          timedOut: false,
          durationMs: 1,
          exposedEnvKeys: [],
          stdoutSnippet: defaults[command] ?? "",
          stderrSnippet: "",
          ...script(command),
        };
      },
    },
    getGitDeliverySettings: () => ({
      ...DEFAULT_GIT_DELIVERY_SETTINGS,
      autoCommit: true,
      deliveryTarget: "commit-only",
      ...settings,
    }),
  });
  const receipt = await service.deliverAndCleanup({ pipeline: makePipeline("/invented/workspace"), stageThreads: [] });
  return { receipt, commands };
}

const TIMED_OUT: ScriptedResult = { exitCode: null, timedOut: true, stdoutSnippet: "" };

describe("v1.9.0 safe staging", () => {
  it.each([
    ["index.lock", { exitCode: 128, stderrSnippet: "fatal: Unable to create '/invented/.git/index.lock': File exists." }],
    ["timeout", TIMED_OUT],
    ["locked file", { exitCode: 128, stderrSnippet: "error: open(\"invented.db\"): Permission denied" }],
  ] satisfies Array<[string, ScriptedResult]>)("stops the commit when git add -A fails (%s)", async (_name, failure) => {
    const { receipt, commands } = await deliverScripted((command) => command === "git add -A" ? failure : undefined);

    expect(receipt.ok).toBe(false);
    expect(receipt.error).toContain("git add -A");
    expect(commands.some((command) => command.startsWith("git commit "))).toBe(false);
    expect(classifyDeliveryFailure({ operation: "git_delivery", message: receipt.error! }).kind).toBe("transient");
  });

  it.each([
    ["git rev-parse --is-inside-work-tree", "commit-only"],
    ["git rev-parse --abbrev-ref HEAD", "merge-to-main-and-push"],
    ["git status --porcelain", "push-branch"],
    ["git remote get-url origin", "push-branch"],
  ] as const)("does not report delivery when %s times out", async (failing, deliveryTarget) => {
    const { receipt, commands } = await deliverScripted(
      (command) => command === failing ? TIMED_OUT : undefined,
      { deliveryTarget },
    );

    expect(receipt.ok).toBe(false);
    expect(receipt.skipped).toBe(false);
    expect(commands.some((command) => command.startsWith("git push"))).toBe(false);
    expect(classifyDeliveryFailure({ operation: "git_delivery", message: receipt.error! }).kind).toBe("transient");
  });

  it.each(["commit-only", "push-branch", "open-pr"] as const)(
    "does not commit or push the base branch when the feature branch cannot be created (%s)",
    async (deliveryTarget) => {
      const { receipt, commands } = await deliverScripted(
        (command) => {
          if (command === "git rev-parse --abbrev-ref HEAD") return { stdoutSnippet: "main" };
          if (command.startsWith("git checkout -b ")) return { exitCode: 128, stderrSnippet: "fatal: cannot lock ref" };
          return undefined;
        },
        { deliveryTarget, branchStrategy: "feature-branch", baseBranch: "main" },
      );

      expect(receipt.ok).toBe(false);
      expect(receipt.error).toContain("git checkout -b");
      expect(commands.some((command) => /^git (add|commit|push)/.test(command))).toBe(false);
    },
  );

  it("still delivers a merge to the base branch when the feature branch already exists", async () => {
    const { receipt } = await deliverScripted(
      (command) => {
        if (command === "git rev-parse --abbrev-ref HEAD") return { stdoutSnippet: "main" };
        if (command === "git status --porcelain") return { stdoutSnippet: "" };
        if (command.startsWith("git checkout -b ")) return { exitCode: 128, stderrSnippet: "fatal: already exists" };
        return undefined;
      },
      { deliveryTarget: "merge-to-main-and-push", branchStrategy: "feature-branch", baseBranch: "main" },
    );

    expect(receipt.ok).toBe(true);
    expect(receipt.pushed).toBe(true);
  });

  it("scans content that is staged but no longer in the working copy", async () => {
    const { root, git } = makeRepo();
    writeFileSync(join(root, "config.txt"), "clean\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    writeFileSync(join(root, "config.txt"), "token = " + INVENTED_SECRET + "\n");
    git("add", "config.txt");
    writeFileSync(join(root, "config.txt"), "clean\n");

    const scan = await makeLocalCaller().scanAddedSecrets(
      { workspaceRoot: root, target: "worktree", hasHead: true, timeoutMs: 20000 },
      { hostId: "local" },
    );

    expect(scan.scanErrorCount).toBe(0);
    expect(scan.findings).toEqual([{ file: "config.txt", line: 1, rule: "AWS access key" }]);
  });

  it("refuses to commit a secret in a sibling folder of a subfolder workspace", async () => {
    const { root, git } = makeRepo();
    const workspaceRoot = join(root, "packages", "app");
    mkdirSync(workspaceRoot, { recursive: true });
    mkdirSync(join(root, "packages", "other"), { recursive: true });
    writeFileSync(join(workspaceRoot, "index.ts"), "export const a = 1;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    writeFileSync(join(workspaceRoot, "index.ts"), "export const a = 2;\n");
    writeFileSync(join(root, "packages", "other", "secret.txt"), "token = " + INVENTED_SECRET + "\n");
    // A repository that limits diffs to the current folder must not narrow the scan either.
    git("config", "diff.relative", "true");
    const caller = makeLocalCaller();
    const service = createGitDeliveryService({
      coreBridgeService: kv,
      hostCaller: caller,
      getGitDeliverySettings: () => ({
        ...DEFAULT_GIT_DELIVERY_SETTINGS,
        autoCommit: true,
        deliveryTarget: "commit-only",
        branchStrategy: "current-branch",
      }),
    });

    const receipt = await service.deliverAndCleanup({ pipeline: makePipeline(workspaceRoot), stageThreads: [] });

    expect(receipt.ok).toBe(false);
    expect(receipt.error).toContain("packages/other/secret.txt:1");
    expect(receipt.error).not.toContain(INVENTED_SECRET);
    expect(git("rev-list", "--count", "HEAD").trim()).toBe("1");
  });

  it("puts work done on a detached HEAD on a branch that is pushed", async () => {
    const { root, git } = makeRepo();
    const origin = mkdtempSync(join(tmpdir(), "go-v190-safe-staging-origin-"));
    cleanups.push(() => rmSync(origin, { recursive: true, force: true }));
    execFileSync("git", ["init", "-q", "--bare", origin], { stdio: "pipe" });
    writeFileSync(join(root, "index.ts"), "export const a = 1;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    git("remote", "add", "origin", origin);
    git("checkout", "-q", "--detach");
    writeFileSync(join(root, "index.ts"), "export const a = 2;\n");
    const service = createGitDeliveryService({
      coreBridgeService: kv,
      hostCaller: makeLocalCaller(),
      getGitDeliverySettings: () => ({
        ...DEFAULT_GIT_DELIVERY_SETTINGS,
        autoCommit: true,
        deliveryTarget: "push-branch",
        branchStrategy: "current-branch",
      }),
    });

    const receipt = await service.deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });

    expect(receipt.ok).toBe(true);
    expect(receipt.pushed).toBe(true);
    const head = git("rev-parse", "HEAD").trim();
    expect(git("ls-remote", "origin", "refs/heads/" + receipt.branchName!)).toContain(head);
  });

  it("commits nothing when a detached HEAD cannot be given a branch", async () => {
    const { receipt, commands } = await deliverScripted((command) => {
      if (command === "git rev-parse --abbrev-ref HEAD") return { stdoutSnippet: "HEAD" };
      if (command.startsWith("git checkout -b ")) return { exitCode: 128, stderrSnippet: "fatal: cannot lock ref" };
      return undefined;
    }, { deliveryTarget: "push-branch" });

    expect(receipt.ok).toBe(false);
    expect(receipt.error).toContain("git checkout -b");
    expect(commands.some((command) => /^git (add|commit|push)/.test(command))).toBe(false);
  });

  it.each(["late.txt", "ключ.txt"])(
    "rescans the index, so a secret written after the scan is not committed (%s)",
    async (lateName) => {
      const { root, git } = makeRepo();
      const workspaceRoot = join(root, "packages", "app");
      mkdirSync(workspaceRoot, { recursive: true });
      writeFileSync(join(workspaceRoot, "index.ts"), "export const a = 1;\n");
      git("add", "-A");
      git("commit", "-q", "-m", "init");
      writeFileSync(join(workspaceRoot, "index.ts"), "export const a = 2;\n");
      const lateFile = join(root, "packages", lateName);
      const local = makeLocalCaller();
      let writeLateSecret = true;
      const service = createGitDeliveryService({
        coreBridgeService: kv,
        hostCaller: {
          ...local,
          runZeroLeakWorker: async (input, options) => {
            if (writeLateSecret && input.argv.join(" ") === "git add -A") {
              writeFileSync(lateFile, "token = " + INVENTED_SECRET + "\n");
            }
            return local.runZeroLeakWorker(input, options);
          },
        },
        getGitDeliverySettings: () => ({
          ...DEFAULT_GIT_DELIVERY_SETTINGS,
          autoCommit: true,
          deliveryTarget: "commit-only",
          branchStrategy: "current-branch",
        }),
      });
      const deliver = () => service.deliverAndCleanup({ pipeline: makePipeline(workspaceRoot), stageThreads: [] });

      const refused = await deliver();

      expect(refused.ok).toBe(false);
      expect(refused.error).toContain("(AWS access key)");
      expect(refused.error).not.toContain(INVENTED_SECRET);
      expect(git("rev-list", "--count", "HEAD").trim()).toBe("1");
      // The finding stays staged, and removing the file is enough: the next `git add -A` drops it.
      writeLateSecret = false;
      rmSync(lateFile);
      expect((await deliver()).ok).toBe(true);
      expect(git("rev-list", "--count", "HEAD").trim()).toBe("2");
    },
  );

  function realService(
    root: string,
    wrap?: (input: { argv: string[] }) => void,
    settings: Partial<GitDeliverySettings> = {},
    after?: (input: { argv: string[] }, result: RunZeroLeakWorkerHostOutput) => RunZeroLeakWorkerHostOutput,
  ): ReturnType<typeof createGitDeliveryService> {
    const local = makeLocalCaller();
    return createGitDeliveryService({
      coreBridgeService: kv,
      hostCaller: {
        ...local,
        runZeroLeakWorker: async (input, options) => {
          wrap?.(input);
          const result = await local.runZeroLeakWorker(input, options);
          return after?.(input, result) ?? result;
        },
        scanAddedSecrets: async (input, options) => {
          if (input.target === "commit-range") wrap?.({ argv: ["<scan>", input.commitRange ?? ""] });
          if (input.target === "unpushed-commits") wrap?.({ argv: ["<push-scan>", input.commit ?? ""] });
          return local.scanAddedSecrets(input, options);
        },
      },
      getGitDeliverySettings: () => ({
        ...DEFAULT_GIT_DELIVERY_SETTINGS,
        autoCommit: true,
        deliveryTarget: "commit-only",
        branchStrategy: "current-branch",
        ...settings,
      }),
    });
  }

  function writeHook(root: string, name: string, body: string): void {
    const hookPath = join(root, ".git", "hooks", name);
    writeFileSync(hookPath, "#!/bin/sh\n" + body + "\n");
    chmodSync(hookPath, 0o755);
  }

  const PUSH: Partial<GitDeliverySettings> = { deliveryTarget: "push-branch" };

  /** A repository on branch `feature/invented` whose first commit is already on a bare origin. */
  function makeRepoWithOrigin(): ReturnType<typeof makeRepo> & { remoteCommits: () => string } {
    const repo = makeRepo();
    const origin = mkdtempSync(join(tmpdir(), "go-v190-safe-staging-origin-"));
    cleanups.push(() => rmSync(origin, { recursive: true, force: true }));
    execFileSync("git", ["init", "-q", "--bare", origin], { stdio: "pipe" });
    writeFileSync(join(repo.root, "index.ts"), "export const a = 1;\n");
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "init");
    repo.git("remote", "add", "origin", origin);
    repo.git("push", "-q", "origin", "main");
    repo.git("checkout", "-q", "-b", "feature/invented");
    return {
      ...repo,
      remoteCommits: () => execFileSync(
        "git", ["for-each-ref", "--format=%(refname:short) %(objectname)"], { cwd: origin, stdio: "pipe" },
      ).toString().trim(),
    };
  }

  function expectRefusedPush(receipt: { ok: boolean; pushed: boolean; error?: string }, location: string): void {
    expect(receipt.ok).toBe(false);
    expect(receipt.pushed).toBe(false);
    expect(receipt.error).toContain(location);
    expect(receipt.error).toContain("nothing was pushed");
    expect(receipt.error).not.toContain(INVENTED_SECRET);
  }

  it("pushes a clean branch, exactly the scanned commit", async () => {
    const { root, git, remoteCommits } = makeRepoWithOrigin();
    writeFileSync(join(root, "index.ts"), "export const a = 2;\n");
    let scanned = "";
    const service = realService(root, ({ argv }) => {
      if (argv[0] !== "<push-scan>") return;
      scanned = argv[1] ?? "";
      // A commit made by another process after the scan must not leave the machine unscanned.
      writeFileSync(join(root, "later.txt"), "token = " + INVENTED_SECRET + "\n");
      git("add", "later.txt");
      git("commit", "-q", "-m", "theirs");
    }, PUSH);

    const receipt = await service.deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });

    expect(receipt.error).toBeUndefined();
    expect(receipt.pushed).toBe(true);
    expect(git("rev-parse", "HEAD~1").trim()).toBe(scanned);
    expect(remoteCommits()).toContain("feature/invented " + scanned);
    expect(git("rev-parse", "--abbrev-ref", "feature/invented@{upstream}").trim()).toBe("origin/feature/invented");
  });

  it("does not push content another process staged between the scan and the commit", async () => {
    const { root, git, remoteCommits } = makeRepoWithOrigin();
    writeFileSync(join(root, "index.ts"), "export const a = 2;\n");
    let injected = false;
    const service = realService(root, ({ argv }) => {
      if (!injected && argv[0] === "git" && argv[1] === "commit") {
        injected = true;
        writeFileSync(join(root, "concurrent-secret.txt"), "token = " + INVENTED_SECRET + "\n");
        git("add", "concurrent-secret.txt");
      }
    }, PUSH);

    const receipt = await service.deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });

    expect(injected).toBe(true);
    expectRefusedPush(receipt, "concurrent-secret.txt:1 (AWS access key, commit ");
    // Nothing is undone: the commit and the files stay where they are.
    expect(git("rev-list", "--count", "HEAD").trim()).toBe("2");
    expect(remoteCommits()).not.toContain("feature/invented");
  });

  it("finds a secret that an older local commit added and a later one removed", async () => {
    const { root, git, remoteCommits } = makeRepoWithOrigin();
    writeFileSync(join(root, "old.txt"), "token = " + INVENTED_SECRET + "\n");
    git("add", "-A");
    git("commit", "-q", "-m", "adds");
    const adding = git("rev-parse", "--short=12", "HEAD").trim();
    rmSync(join(root, "old.txt"));
    git("add", "-A");
    git("commit", "-q", "-m", "removes");

    const receipt = await realService(root, undefined, PUSH)
      .deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });

    expectRefusedPush(receipt, "old.txt:1 (AWS access key, commit " + adding + ")");
    expect(remoteCommits()).not.toContain("feature/invented");
  });

  it("finds a secret that only a merge commit introduced, and ignores what origin already has", async () => {
    const { root, git, remoteCommits } = makeRepoWithOrigin();
    // Already public on origin/main: not a reason to refuse this branch.
    git("checkout", "-q", "main");
    writeFileSync(join(root, "public.txt"), "token = " + INVENTED_SECRET + "\n");
    git("add", "-A");
    git("commit", "-q", "-m", "public");
    git("push", "-q", "origin", "main");
    git("checkout", "-q", "feature/invented");
    writeFileSync(join(root, "index.ts"), "export const a = 2;\n");
    git("commit", "-q", "-am", "ours");
    git("merge", "-q", "--no-ff", "-m", "merge", "main");
    const service = realService(root, undefined, PUSH);

    const clean = await service.deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });
    expect(clean.error).toBeUndefined();
    expect(clean.pushed).toBe(true);

    git("checkout", "-q", "-b", "side", "HEAD~1");
    writeFileSync(join(root, "side.txt"), "side\n");
    git("add", "-A");
    git("commit", "-q", "-m", "side");
    git("checkout", "-q", "feature/invented");
    git("merge", "-q", "--no-ff", "--no-commit", "side");
    writeFileSync(join(root, "side.txt"), "side\ntoken = " + INVENTED_SECRET + "\n");
    git("add", "-A");
    git("commit", "-q", "-m", "evil merge");
    const before = remoteCommits();

    const refused = await service.deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });

    expectRefusedPush(refused, "side.txt:2 (AWS access key");
    expect(remoteCommits()).toBe(before);
  });

  /** Commits on the feature branch that a clean-looking working copy no longer shows. */
  const HIDDEN_LEAKS: Array<{ name: string; location: string; posixOnly?: boolean; leak: (root: string, git: (...args: string[]) => string) => void }> = [
    {
      name: "in a commit message",
      location: "(commit message):3 (AWS access key",
      leak: (root, git) => {
        writeFileSync(join(root, "index.ts"), "export const a = 2;\n");
        git("commit", "-q", "-am", "rotate token\n\nold value " + INVENTED_SECRET);
      },
    },
    {
      name: "in a file name",
      location: "(file name):1 (AWS access key",
      leak: (root, git) => {
        writeFileSync(join(root, INVENTED_SECRET + ".csv"), "clean\n");
        git("add", "-A");
        git("commit", "-q", "-m", "export");
      },
    },
    {
      name: "in a file named with one space",
      location: " :1 (AWS access key",
      posixOnly: true,
      leak: (root, git) => {
        writeFileSync(join(root, " "), INVENTED_SECRET + "\n");
        git("add", "-A");
        git("commit", "-q", "-m", "redirect by mistake");
      },
    },
    {
      name: "behind a replacement ref",
      location: "old.txt:1 (AWS access key",
      leak: (root, git) => {
        writeFileSync(join(root, "old.txt"), INVENTED_SECRET + "\n");
        git("add", "-A");
        git("commit", "-q", "-m", "adds");
        rmSync(join(root, "old.txt"));
        writeFileSync(join(root, "index.ts"), "export const a = 2;\n");
        git("add", "-A");
        git("commit", "-q", "-m", "removes");
        git("replace", "--graft", "HEAD", "main");
      },
    },
    {
      name: "in a conflict resolved in a file git treats as binary",
      location: "lock.json:1 (AWS access key",
      leak: (root, git) => {
        git("checkout", "-q", "main");
        writeFileSync(join(root, ".gitattributes"), "lock.json -diff\n");
        writeFileSync(join(root, "lock.json"), "base\n");
        git("add", "-A");
        git("commit", "-q", "-m", "lock");
        git("checkout", "-q", "feature/invented");
        git("merge", "-q", "--ff-only", "main");
        writeFileSync(join(root, "lock.json"), "ours\n");
        git("commit", "-q", "-am", "ours");
        git("checkout", "-q", "main");
        writeFileSync(join(root, "lock.json"), "theirs\n");
        git("commit", "-q", "-am", "theirs");
        git("push", "-q", "origin", "main");
        git("checkout", "-q", "feature/invented");
        expect(() => git("merge", "main")).toThrow();
        writeFileSync(join(root, "lock.json"), INVENTED_SECRET + "\n");
        git("add", "-A");
        git("commit", "-q", "-m", "merge");
      },
    },
  ];

  for (const { name, location, posixOnly, leak } of HIDDEN_LEAKS) {
    it.skipIf(posixOnly === true && process.platform === "win32")("refuses to push a secret " + name, async () => {
      const { root, git, remoteCommits } = makeRepoWithOrigin();
      leak(root, git);
      const before = remoteCommits();

      const receipt = await realService(root, undefined, PUSH)
        .deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });

      expectRefusedPush(receipt, location);
      expect(remoteCommits()).toBe(before);
    });
  }

  function makeBareRemote(): string {
    const remote = mkdtempSync(join(tmpdir(), "go-v190-safe-staging-other-"));
    cleanups.push(() => rmSync(remote, { recursive: true, force: true }));
    execFileSync("git", ["init", "-q", "--bare", remote], { stdio: "pipe" });
    return remote;
  }

  /** origin/main holds a commit with a secret, and the feature branch adds a clean one on top. */
  function publishSecretOnMain(root: string, git: (...args: string[]) => string): void {
    git("checkout", "-q", "main");
    writeFileSync(join(root, "public.txt"), INVENTED_SECRET + "\n");
    git("add", "-A");
    git("commit", "-q", "-m", "public");
    git("push", "-q", "origin", "main");
    git("checkout", "-q", "feature/invented");
    git("merge", "-q", "--ff-only", "main");
    writeFileSync(join(root, "index.ts"), "export const a = 2;\n");
    git("commit", "-q", "-am", "clean");
  }

  it.each(["set-url", "set-url --push"])(
    "asks the real push destination what it has, not the local tracking refs (%s)",
    async (change) => {
      const { root, git } = makeRepoWithOrigin();
      publishSecretOnMain(root, git);
      const other = makeBareRemote();
      git("remote", ...change.split(" "), "origin", other);

      const receipt = await realService(root, undefined, PUSH)
        .deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });

      expectRefusedPush(receipt, "public.txt:1 (AWS access key");
      expect(execFileSync("git", ["for-each-ref"], { cwd: other, stdio: "pipe" }).toString()).toBe("");
    },
  );

  it("does not send a secret back after its branch was deleted on origin", async () => {
    const { root, git, remoteCommits } = makeRepoWithOrigin();
    writeFileSync(join(root, "old.txt"), INVENTED_SECRET + "\n");
    git("add", "-A");
    git("commit", "-q", "-m", "adds");
    git("push", "-q", "origin", "feature/invented");
    git("push", "-q", "origin", ":refs/heads/feature/invented");
    git("update-ref", "refs/remotes/origin/feature/invented", "HEAD");
    git("rm", "-q", "old.txt");
    git("commit", "-q", "-m", "removes");

    const receipt = await realService(root, undefined, PUSH)
      .deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });

    expectRefusedPush(receipt, "old.txt:1 (AWS access key");
    expect(remoteCommits()).not.toContain("feature/invented");
  });

  it("does not blame a clean branch for old commits when origin moved on or no tracking refs exist", async () => {
    const { root, git, remoteCommits } = makeRepoWithOrigin();
    publishSecretOnMain(root, git);
    const other = mkdtempSync(join(tmpdir(), "go-v190-safe-staging-peer-"));
    cleanups.push(() => rmSync(other, { recursive: true, force: true }));
    const peer = (...args: string[]): void => {
      execFileSync("git", ["-c", "user.email=peer@example.invalid", "-c", "user.name=Peer", ...args], { cwd: other, stdio: "pipe" });
    };
    peer("clone", "-q", "-b", "main", git("remote", "get-url", "origin").trim(), ".");
    writeFileSync(join(other, "peer.txt"), "peer\n");
    peer("add", "-A");
    peer("commit", "-q", "-m", "peer");
    peer("push", "-q", "origin", "main");
    git("update-ref", "-d", "refs/remotes/origin/main");

    const receipt = await realService(root, undefined, PUSH)
      .deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });

    expect(receipt.error).toBeUndefined();
    expect(remoteCommits()).toContain("feature/invented " + git("rev-parse", "HEAD").trim());
    expect(() => git("rev-parse", "--verify", "--quiet", "refs/remotes/origin/main")).toThrow();
  });

  it("pushes while another run holds the shared tracking ref, also with a git that lacks --no-write-fetch-head", async () => {
    const { root, git, remoteCommits } = makeRepoWithOrigin();
    const other = mkdtempSync(join(tmpdir(), "go-v190-safe-staging-peer-"));
    cleanups.push(() => rmSync(other, { recursive: true, force: true }));
    const peer = (...args: string[]): void => {
      execFileSync("git", ["-c", "user.email=peer@example.invalid", "-c", "user.name=Peer", ...args], { cwd: other, stdio: "pipe" });
    };
    peer("clone", "-q", "-b", "main", git("remote", "get-url", "origin").trim(), ".");
    peer("commit", "-q", "--allow-empty", "-m", "peer");
    peer("push", "-q", "origin", "main");
    writeFileSync(join(root, "index.ts"), "export const a = 2;\n");
    // What a parallel fetch looks like to git at the moment it moves the ref.
    writeFileSync(join(root, ".git", "refs", "remotes", "origin", "main.lock"), "");
    const fetches: string[][] = [];

    const receipt = await realService(root, undefined, PUSH, ({ argv }, result) => {
      if (argv[1] !== "fetch") return result;
      fetches.push(argv);
      return argv.includes("--no-write-fetch-head") ? { ...result, exitCode: 129 } : result;
    }).deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });

    expect(receipt.error).toBeUndefined();
    expect(fetches).toHaveLength(2);
    expect(remoteCommits()).toContain("feature/invented " + git("rev-parse", "HEAD").trim());
  });

  it("finds a key glued to a Cyrillic letter in a file name", async () => {
    const { root, git, remoteCommits } = makeRepoWithOrigin();
    writeFileSync(join(root, "ключ" + INVENTED_SECRET + ".csv"), "a\n");
    git("add", "-A");
    git("commit", "-q", "-m", "adds");

    const receipt = await realService(root, undefined, PUSH)
      .deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });

    expectRefusedPush(receipt, "(file name)");
    expect(remoteCommits()).not.toContain("feature/invented");
  });

  it("refuses a merge delivery before the local base branch takes the commit, and recovers after a rewrite", async () => {
    const { root, git, remoteCommits } = makeRepoWithOrigin();
    writeFileSync(join(root, "a.txt"), INVENTED_SECRET + "\n");
    git("add", "-A");
    git("commit", "-q", "-m", "adds");
    writeFileSync(join(root, "a.txt"), "clean\n");
    git("commit", "-q", "-am", "cleans");
    const mainBefore = git("rev-parse", "main").trim();
    const service = realService(root, undefined, { deliveryTarget: "merge-to-main-and-push", baseBranch: "main" });

    const refused = await service.deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });
    expectRefusedPush(refused, "a.txt:1 (AWS access key");
    expect(refused.mergedToBase).toBe(false);
    expect(git("rev-parse", "main").trim()).toBe(mainBefore);

    git("reset", "-q", "--soft", "main");
    git("commit", "-q", "-m", "rewritten");
    const delivered = await service.deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });
    expect(delivered.error).toBeUndefined();
    expect(remoteCommits()).toContain("main " + git("rev-parse", "main").trim());
  });

  it("refuses an ordinary secret before staging, so a version the owner staged survives", async () => {
    const { root, git } = makeRepoWithOrigin();
    writeFileSync(join(root, "index.ts"), "owner staged version\n");
    git("add", "index.ts");
    writeFileSync(join(root, "index.ts"), "working copy version\n");
    writeFileSync(join(root, "notes.env"), INVENTED_SECRET + "\n");

    const receipt = await realService(root).deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });

    expect(receipt.error).toContain("notes.env:1 (AWS access key)");
    expect(receipt.error).toContain("nothing was staged or committed");
    expect(git("show", ":index.ts")).toBe("owner staged version\n");
    expect(git("diff", "--cached", "--name-only").trim()).toBe("index.ts");
  });

  it("reads a new file as it is on disk, before a filter such as Git LFS replaces it", async () => {
    const { root, git } = makeRepoWithOrigin();
    git("config", "filter.invented.clean", "sed s/AKIA.*/pointer/");
    writeFileSync(join(root, ".gitattributes"), "*.dat filter=invented\n");
    git("add", "-A");
    git("commit", "-q", "-m", "filter");
    writeFileSync(join(root, "dump.dat"), INVENTED_SECRET + "\n");

    const receipt = await realService(root, undefined, PUSH)
      .deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });

    expect(receipt.ok).toBe(false);
    expect(receipt.error).toContain("dump.dat:1 (AWS access key)");
  });

  it("delivers a branch that shares its name with a tag, and sends no tags", async () => {
    const { root, git, remoteCommits } = makeRepoWithOrigin();
    git("config", "push.followTags", "true");
    writeFileSync(join(root, "index.ts"), "export const a = 2;\n");
    git("commit", "-q", "-am", "clean");
    git("tag", "feature/invented");
    git("tag", "-a", "v1", "-m", "release " + INVENTED_SECRET);

    const receipt = await realService(root, undefined, PUSH)
      .deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });

    expect(receipt.error).toBeUndefined();
    expect(receipt.branchName).toBe("feature/invented");
    expect(remoteCommits()).toContain("feature/invented " + git("rev-parse", "HEAD").trim());
    expect(remoteCommits()).not.toContain("v1");
  });

  it.skipIf(process.platform === "win32")("still scans, or refuses, with a git that has no remerge diff", async () => {
    const { root, git } = makeRepoWithOrigin();
    const bin = mkdtempSync(join(tmpdir(), "go-v190-old-git-"));
    const realPath = process.env.PATH ?? "";
    const realGit = execFileSync("sh", ["-c", "command -v git"], { stdio: "pipe" }).toString().trim();
    writeFileSync(join(bin, "git"), "#!/bin/sh\nfor a in \"$@\"; do [ \"$a\" = --remerge-diff ] && { echo 'fatal: unrecognized argument: --remerge-diff' >&2; exit 128; }; done\nexec '" + realGit + "' \"$@\"\n");
    chmodSync(join(bin, "git"), 0o755);
    process.env.PATH = bin + ":" + realPath;
    cleanups.push(() => {
      process.env.PATH = realPath;
      rmSync(bin, { recursive: true, force: true });
    });
    const service = realService(root, undefined, PUSH);
    writeFileSync(join(root, "index.ts"), "export const a = 2;\n");
    git("commit", "-q", "-am", "clean");
    expect((await service.deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] })).error).toBeUndefined();

    git("checkout", "-q", "-b", "side", "HEAD~1");
    writeFileSync(join(root, "side.txt"), "side\n");
    git("add", "-A");
    git("commit", "-q", "-m", "side");
    git("checkout", "-q", "feature/invented");
    git("merge", "-q", "--no-ff", "--no-commit", "side");
    writeFileSync(join(root, "image.bin"), Buffer.from([0, 1, 2, 0, 255]));
    git("add", "-A");
    git("commit", "-q", "-m", "merge with a binary file");

    const receipt = await service.deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });
    expect(receipt.ok).toBe(false);
    expect(receipt.error).toContain("binary file that this git version cannot show");
    expect(receipt.error).not.toContain("Remove each value");
  });

  it("scans the base branch before a merge delivery pushes it", async () => {
    const { root, git, remoteCommits } = makeRepoWithOrigin();
    git("checkout", "-q", "main");
    writeFileSync(join(root, "local-only.txt"), "token = " + INVENTED_SECRET + "\n");
    git("add", "-A");
    git("commit", "-q", "-m", "forgotten local commit");
    git("checkout", "-q", "feature/invented");
    writeFileSync(join(root, "index.ts"), "export const a = 2;\n");
    const before = remoteCommits();

    const receipt = await realService(root, undefined, { deliveryTarget: "merge-to-main-and-push", baseBranch: "main" })
      .deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });

    expectRefusedPush(receipt, "local-only.txt:1 (AWS access key");
    expect(remoteCommits()).toBe(before);
  });

  it("refuses the push when the scan cannot finish", async () => {
    const { root, remoteCommits } = makeRepoWithOrigin();
    writeFileSync(join(root, "index.ts"), "export const a = 2;\n");
    const service = realService(root, ({ argv }) => {
      if (argv[0] === "<push-scan>") throw new Error("invented scan timeout");
    }, PUSH);

    const receipt = await service.deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });

    expect(receipt.ok).toBe(false);
    expect(receipt.error).toContain("nothing was pushed");
    expect(remoteCommits()).not.toContain("feature/invented");
  });

  it("treats a git add cut off by its time limit as failed even with exit code 0", async () => {
    const { root, git } = makeRepoWithOrigin();
    writeFileSync(join(root, "index.ts"), "export const a = 2;\n");
    const service = realService(root, undefined, PUSH, ({ argv }, result) =>
      argv.join(" ") === "git add -A" ? { ...result, exitCode: 0, timedOut: true } : result);

    const receipt = await service.deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });

    expect(receipt.ok).toBe(false);
    expect(receipt.error).toContain("git add -A timed out");
    expect(git("rev-list", "--count", "HEAD").trim()).toBe("1");
  });

  it("leaves a version that only another process staged untouched while refusing", async () => {
    const { root, git } = makeRepo();
    writeFileSync(join(root, "index.ts"), "export const a = 1;\n");
    writeFileSync(join(root, "shared.txt"), "base\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    writeFileSync(join(root, "shared.txt"), "our edit\n");
    const service = realService(root, ({ argv }) => {
      if (argv.join(" ") === "git add -A") {
        writeFileSync(join(root, "late-secret.txt"), "token = " + INVENTED_SECRET + "\n");
      }
      if (argv[0] === "<scan>") {
        // This version exists only in the index: any undo of ours would destroy it.
        writeFileSync(join(root, "shared.txt"), "their staged version\n");
        git("add", "shared.txt");
        rmSync(join(root, "shared.txt"));
      }
    });

    const refused = await service.deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });

    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("late-secret.txt:1 (AWS access key)");
    expect(refused.error).toContain("the changes stay staged");
    expect(git("rev-list", "--count", "HEAD").trim()).toBe("1");
    expect(git("show", ":shared.txt")).toBe("their staged version\n");
  });

  it.skipIf(process.platform === "win32")("runs the pre-commit and commit-msg hooks and respects their refusal", async () => {
    const { root, git } = makeRepo();
    writeFileSync(join(root, "index.ts"), "export const a = 1;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    writeFileSync(join(root, "index.ts"), "export const a = 2;\n");
    const service = realService(root);

    writeHook(root, "pre-commit", "echo 'invented pre-commit refusal' >&2; exit 1");
    const preCommit = await service.deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });
    expect(preCommit.ok).toBe(false);
    expect(preCommit.error).toContain("invented pre-commit refusal");
    expect(git("rev-list", "--count", "HEAD").trim()).toBe("1");

    writeHook(root, "pre-commit", "exit 0");
    writeHook(root, "commit-msg", "echo 'invented commit-msg refusal' >&2; exit 1");
    const commitMsg = await service.deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });
    expect(commitMsg.ok).toBe(false);
    expect(commitMsg.error).toContain("invented commit-msg refusal");
    expect(git("rev-list", "--count", "HEAD").trim()).toBe("1");
    expect(classifyDeliveryFailure({ operation: "git_delivery", message: commitMsg.error! }).kind)
      .not.toBe("owner-only");
  });

  it.skipIf(process.platform === "win32")(
    "does not push what a pre-commit hook added, also when the retry finds a clean tree",
    async () => {
      const { root, git, remoteCommits } = makeRepoWithOrigin();
      writeFileSync(join(root, "index.ts"), "export const a = 2;\n");
      writeHook(root, "pre-commit", "printf 'token = " + INVENTED_SECRET + "\\n' > generated.txt && git add generated.txt");
      let commitTimesOut = true;
      const service = realService(root, undefined, PUSH, ({ argv }, result) =>
        commitTimesOut && argv[1] === "commit" ? { ...result, exitCode: null, timedOut: true } : result);
      const deliver = () => service.deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });

      const cutOff = await deliver();
      expect(cutOff.ok).toBe(false);
      expect(classifyDeliveryFailure({ operation: "git_delivery", message: cutOff.error! }).kind).toBe("transient");
      commitTimesOut = false;
      expect(git("status", "--porcelain").trim()).toBe("");

      expectRefusedPush(await deliver(), "generated.txt:1 (AWS access key, commit ");
      expect(remoteCommits()).not.toContain("feature/invented");
    },
  );

  it("stops at a real index.lock without touching the index or committing", async () => {
    const { root, git } = makeRepo();
    writeFileSync(join(root, "index.ts"), "export const a = 1;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    writeFileSync(join(root, "index.ts"), "export const a = 2;\n");
    const lockPath = join(root, ".git", "index.lock");
    writeFileSync(lockPath, "");
    const service = realService(root);

    const receipt = await service.deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });

    expect(receipt.ok).toBe(false);
    expect(classifyDeliveryFailure({ operation: "git_delivery", message: receipt.error! }).kind).toBe("transient");
    expect(existsSync(lockPath)).toBe(true);
    expect(git("rev-list", "--count", "HEAD").trim()).toBe("1");
    rmSync(lockPath);
    expect(git("diff", "--cached", "--name-only").trim()).toBe("");
    expect((await service.deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] })).ok).toBe(true);
    expect(git("rev-list", "--count", "HEAD").trim()).toBe("2");
  });

  it("keeps a commit another process made between staging and committing", async () => {
    const { root, git } = makeRepo();
    writeFileSync(join(root, "index.ts"), "export const a = 1;\n");
    writeFileSync(join(root, "theirs.txt"), "base\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    writeFileSync(join(root, "index.ts"), "export const a = 2;\n");
    let injected = false;
    const service = realService(root, ({ argv }) => {
      if (!injected && argv[0] === "<scan>") {
        injected = true;
        writeFileSync(join(root, "theirs.txt"), "their commit\n");
        git("add", "theirs.txt");
        git("commit", "-q", "-m", "theirs", "--", "theirs.txt");
      }
    });

    const receipt = await service.deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });

    expect(injected).toBe(true);
    expect(receipt.ok).toBe(true);
    expect(git("rev-list", "--count", "HEAD").trim()).toBe("3");
    expect(git("show", "HEAD:theirs.txt")).toBe("their commit\n");
    expect(git("show", "HEAD:index.ts")).toBe("export const a = 2;\n");
  });

  it("commits clean work and refuses secrets on an unborn repository", async () => {
    const { root, git } = makeRepo();
    const service = createGitDeliveryService({
      coreBridgeService: kv,
      hostCaller: makeLocalCaller(),
      getGitDeliverySettings: () => ({
        ...DEFAULT_GIT_DELIVERY_SETTINGS,
        autoCommit: true,
        deliveryTarget: "commit-only",
        branchStrategy: "current-branch",
      }),
    });
    writeFileSync(join(root, "secret.txt"), "token = " + INVENTED_SECRET + "\n");
    const refused = await service.deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("(AWS access key)");

    rmSync(join(root, "secret.txt"));
    writeFileSync(join(root, "clean.txt"), "export const ok = true;\n");
    const delivered = await service.deliverAndCleanup({ pipeline: makePipeline(root), stageThreads: [] });
    expect(delivered.ok).toBe(true);
    expect(git("rev-list", "--count", "HEAD").trim()).toBe("1");
    expect(git("status", "--porcelain").trim()).toBe("");
  });
});
