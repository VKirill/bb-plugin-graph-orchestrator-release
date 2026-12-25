import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { type RunPullRequest, runWorkspaceSchema } from "@/src/contracts/run-workspace-schemas";
import {
  goesLiveOnPush,
  mergeMethodOf,
  type PullRequestChecks,
  type PullRequestState,
  repositoryOfPullRequest,
  verdictOnRelease,
} from "@/src/modules/execution-pool";
import {
  createGitDeliveryService,
  createReleaseService,
  createV2DriverService,
  createV2RpcHandlers,
  type ReleaseOutcome,
  V2_PM_TOOL_NAMES,
} from "@/src/modules/execution-pool/server";
import { DEFAULT_GIT_DELIVERY_SETTINGS } from "@/src/modules/pm-room/server";
import { driverWithAgents } from "./fixtures/driver";
import { cleanUpAfterEach, gitIn, makeRun, type Run } from "./support/delivery-run";

cleanUpAfterEach();

const CHECKED = "a".repeat(40);
const URL = "https://github.com/invented/shop/pull/7";
const wanted = { commit: CHECKED, mainBranch: "main" };
const onGitHub = (change: Partial<PullRequestState> = {}): PullRequestState => ({
  state: "OPEN",
  isDraft: false,
  headRefOid: CHECKED,
  headRefName: "feat/run-one",
  baseRefName: "main",
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  mergeCommit: null,
  ...change,
});

describe("what the owner's yes may release", () => {
  const checks = (...of: [string, string][]): PullRequestChecks => of.map(([name, bucket]) => ({ name, bucket }));
  it.each([
    ["the checked commit into the main branch", {}, null, "merge"],
    ["merged by somebody on GitHub", { state: "MERGED", headRefOid: "b".repeat(40) }, null, "released"],
    ["merged into another branch by somebody on GitHub", { state: "MERGED", baseRefName: "production" }, null, "release_elsewhere"],
    ["ended on GitHub", { state: "CLOSED" }, null, "release_closed"],
    ["something was added after the check", { headRefOid: "b".repeat(40) }, null, "release_changed"],
    ["added and in conflict: what was added is said first", { headRefOid: "b".repeat(40), mergeable: "CONFLICTING" }, null, "release_changed"],
    ["turned towards another branch", { baseRefName: "develop" }, null, "release_other_branch"],
    ["the main branch changed the same lines", { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }, null, "release_conflict"],
    ["a draft", { isDraft: true, mergeStateStatus: "BLOCKED" }, null, "end_draft"],
    ["a draft in conflict stays one", { isDraft: true, mergeable: "CONFLICTING" }, null, "release_conflict"],
    ["not worked out yet", { mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" }, null, "ask_again"],
    ["behind, where that is not allowed", { mergeStateStatus: "BEHIND" }, null, "release_behind"],
    ["something about the checks", { mergeStateStatus: "UNSTABLE" }, null, "read_checks"],
    ["a check failed that nobody requires", { mergeStateStatus: "UNSTABLE" }, checks(["tests", "fail"], ["lint", "pending"]), "release_checks_failed"],
    ["checks still run", { mergeStateStatus: "BLOCKED" }, checks(["tests", "pending"]), "release_checks_running"],
    ["the list says nothing against it", { mergeStateStatus: "UNSTABLE" }, checks(), "merge"],
    ["a rule of the repository holds it", { mergeStateStatus: "BLOCKED" }, checks(), "release_blocked"],
  ] as [string, Partial<PullRequestState>, PullRequestChecks | null, string][])("%s", (_case, seen, list, expected) => {
    const verdict = verdictOnRelease(wanted, onGitHub(seen), list);
    expect(verdict.kind === "refused" ? verdict.reasonCode : verdict.kind).toBe(expected);
  });

  it("keeps the commits where the repository allows that", () => {
    const allowed = { mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: true };
    expect(mergeMethodOf(allowed)).toBe("--merge");
    expect(mergeMethodOf({ ...allowed, mergeCommitAllowed: false })).toBe("--squash");
    expect(mergeMethodOf({ mergeCommitAllowed: false, squashMergeAllowed: false, rebaseMergeAllowed: true })).toBe("--rebase");
    expect(repositoryOfPullRequest(URL)).toBe("https://github.com/invented/shop");
  });
});

describe("whether a push to the main branch puts the project online", () => {
  const job = "jobs:\n  site:\n    steps:\n      - name: Upload\n        run: ./upload.sh\n";
  it.each([
    [true, "deploy.yml", "name: Site\non:\n  push:\n    branches: [main]\n" + job],
    [true, "site.yml", "name: Deploy to the server\non: push\n" + job],
    [true, "site.yml", "on: [push, pull_request]\njobs:\n  site:\n    steps:\n      - uses: actions/deploy-pages@v4\n"],
    [true, "deploy.yml", "on:\n  push:\n    branches: ['release/**', 'ma*']\n" + job],
    [true, "deploy.yml", "on:\n  push:\n    branches-ignore: [develop]\n" + job],
    [false, "ci.yml", "name: Tests\non: push\njobs:\n  test:\n    steps:\n      - run: npm test # before we deploy\n"],
    [false, "deploy.yml", "on:\n  push:\n    branches: [production]\n" + job],
    [false, "deploy.yml", "on:\n  push:\n    branches: ['**', '!main']\n" + job],
    [false, "deploy.yml", "on:\n  push:\n    branches-ignore: [main]\n" + job],
    [false, "deploy.yml", "on:\n  push:\n    tags: ['v*']\n" + job],
    [false, "deploy.yml", "on: workflow_dispatch\n" + job],
    [false, "deploy.yml", "on: [push\n"],
  ])("%s: %s %j", (expected, file, text) => {
    expect(goesLiveOnPush(file, text, "main")).toBe(expected);
  });
});

describe("a finished run that opened a pull request", () => {
  const openedAt = (argv: readonly string[]) => (argv[0] === "gh" ? { exitCode: 0, stderr: "", stdout: argv[2] === "create" ? URL : "" } : undefined);

  it("keeps what was checked and whether the project goes online from there", async () => {
    const run = await makeRun({ startBranch: "main" });
    mkdirSync(join(run.workspace, ".github", "workflows"), { recursive: true });
    writeFileSync(join(run.workspace, ".github", "workflows", "deploy.yml"), "on:\n  push:\n    branches: [main]\njobs:\n  deploy:\n    steps: []\n");
    const { pullRequest, summary } = await run.deliver({ deliveryTarget: "open-pr", prAutoComment: false }, await run.check(), openedAt);
    expect(pullRequest).toEqual({ url: URL, commit: run.remote("rev-parse", "feat/run-one"), baseBranch: "main", goesLive: true, releasedAt: null });
    expect(summary).toContain("«Выложить»");
  });

  it("is reported before the copy of the run is taken away", async () => {
    const run = await makeRun({ startBranch: "main" });
    writeFileSync(join(run.workspace, "b.txt"), "work\n");
    const order: string[] = [];
    await run.deliver({ deliveryTarget: "open-pr", prAutoComment: false }, await run.check(), openedAt, (step) => order.push(step));
    expect(order).toEqual(["pull request", "copy"]);
  });

  it("says nothing about going online when no file does", async () => {
    const run = await makeRun({ startBranch: "main" });
    writeFileSync(join(run.workspace, "b.txt"), "work\n");
    expect((await run.deliver({ deliveryTarget: "open-pr" }, await run.check(), openedAt)).pullRequest).toMatchObject({ goesLive: false });
    expect((await run.deliver({ deliveryTarget: "push-branch" }, {})).pullRequest ?? null).toBeNull();
  });
});

/** GitHub as far as this needs it: a merge happens on the bare repository beside the project. */
async function gitHubWith(
  run: Run,
  first: Partial<PullRequestState> = {},
  stored: Partial<RunPullRequest> = {},
  before: (argv: readonly string[]) => void = () => undefined,
) {
  const commit = run.remote("rev-parse", "feat/run-one");
  const server = {
    seen: onGitHub({ headRefOid: commit, ...first }),
    calls: [] as string[],
    checks: [] as PullRequestChecks,
    onMerge: (): { exitCode: number; stderr: string } => {
      const tree = run.remote("rev-parse", "feat/run-one^{tree}");
      const merge = run.remote("-c", "user.name=GitHub", "-c", "user.email=server@example.invalid", "commit-tree", tree, "-p", "main", "-p", commit, "-m", "Merge pull request #7");
      run.remote("update-ref", "refs/heads/main", merge);
      server.seen = { ...server.seen, state: "MERGED", mergeCommit: { oid: merge } };
      return { exitCode: 0, stderr: "" };
    },
  };
  const release = createReleaseService({
    waitFn: async () => {
      server.calls.push("wait");
      server.seen = { ...server.seen, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" };
    },
    git: createGitDeliveryService({
      coreBridgeService: {},
      hostCaller: {
        ...run.caller,
        runZeroLeakWorker: (input, route) => {
          before(input.argv);
          return run.caller.runZeroLeakWorker(input, route);
        },
      },
      getGitDeliverySettings: () => DEFAULT_GIT_DELIVERY_SETTINGS,
    }),
    hostCaller: {
      runZeroLeakWorker: async (input) => {
        const [, area, action, ...rest] = input.argv;
        server.calls.push([area, action].join(" "));
        const answer = action === "view" && area === "repo"
          ? { stdout: JSON.stringify({ mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: true, defaultBranchRef: { name: "main" } }) }
          : action === "view"
            ? { stdout: JSON.stringify(server.seen) }
            : action === "checks"
              ? { stdout: JSON.stringify(server.checks) }
              : action === "ready"
                ? (server.seen = { ...server.seen, isDraft: false, mergeStateStatus: "CLEAN" }, { stdout: "" })
                : (expect(rest).toEqual([URL, "--merge", "--match-head-commit", commit]), server.onMerge());
        return {
          launched: true,
          timedOut: false,
          durationMs: 1,
          exposedEnvKeys: [],
          ...("stdout" in answer
            ? { exitCode: 0, stdoutSnippet: answer.stdout, stderrSnippet: "" }
            : { exitCode: answer.exitCode, stdoutSnippet: "", stderrSnippet: answer.stderr }),
        };
      },
    },
  });
  const pullRequest: RunPullRequest = { url: URL, commit, baseBranch: "main", goesLive: false, releasedAt: null, ...stored };
  const { runWorkspace } = run.pipeline();
  const delivery = { settings: DEFAULT_GIT_DELIVERY_SETTINGS, isBaseNamed: false, defaultBranch: "main" };
  const press = (): Promise<ReleaseOutcome> => release.release(run.pipeline({ runWorkspace: { ...runWorkspace!, delivery } }), pullRequest);
  return { server, press, commit };
}

async function waitingRun(): Promise<Run> {
  const run = await makeRun({ startBranch: "main" });
  writeFileSync(join(run.workspace, "b.txt"), "work\n");
  const receipt = await run.deliver({ deliveryTarget: "push-branch" }, await run.check());
  expect(receipt).toMatchObject({ ok: true, pushed: true, worktreeCleaned: true });
  return run;
}

describe("the button", () => {
  it("merges it, and the next run finds the work in the project's folder", async () => {
    const run = await waitingRun();
    const { server, press } = await gitHubWith(run);
    expect(run.git("ls-files")).not.toContain("b.txt");
    expect(await press()).toEqual({ ok: true, behind: null });
    expect(server.calls).toEqual(["repo view", "pr view", "pr merge", "pr view"]);
    expect(run.git("show", "main:b.txt")).toBe("work");
    expect(run.git("status", "--porcelain")).toBe("");
    expect(run.remote("branch", "--list", "feat/run-one")).toBe("");
    expect(run.git("branch", "--list", "feat/run-one")).toBe("");
    expect(run.git("config", "--list", "--local")).not.toContain("branch.feat/run-one");
  });

  it("releases the work and leaves the folder alone when the owner's edits are in the way", async () => {
    const run = await waitingRun();
    writeFileSync(join(run.root, "b.txt"), "the owner's own\n");
    const { press } = await gitHubWith(run);
    const outcome = await press();
    expect(outcome).toMatchObject({ ok: true });
    expect(outcome.ok && outcome.behind).toContain("could not take the work");
    expect(run.git("status", "--porcelain")).toBe("?? b.txt");
  });

  it("waits until GitHub knows, and ends a draft", async () => {
    const run = await waitingRun();
    const { server, press } = await gitHubWith(run, { isDraft: true, mergeStateStatus: "UNKNOWN", mergeable: "UNKNOWN" });
    expect(await press()).toMatchObject({ ok: true });
    expect(server.calls.slice(1, 3)).toEqual(["pr view", "pr ready"]);
  });

  it("merges nothing that was refused, and says which checks failed", async () => {
    const run = await waitingRun();
    const { server, press } = await gitHubWith(run, { mergeStateStatus: "UNSTABLE" });
    server.checks = [{ name: "tests on Windows", bucket: "fail" }];
    expect(await press()).toEqual({ ok: false, reasonCode: "release_checks_failed", details: "tests on Windows" });
    expect(server.calls).not.toContain("pr merge");
  });

  it("asks the pull request, not the command, whether it is in", async () => {
    const run = await waitingRun();
    const { server, press } = await gitHubWith(run);
    const merge = server.onMerge;
    server.onMerge = () => ({ exitCode: 1, stderr: "Head branch was modified" });
    expect(await press()).toEqual({ ok: false, reasonCode: "release_failed", details: "Head branch was modified" });
    server.onMerge = () => ({ exitCode: 0, stderr: "" });
    expect(await press()).toMatchObject({ reasonCode: "release_queued" });
    server.onMerge = () => ({ ...merge(), exitCode: 1, stderr: "connection reset" });
    expect(await press()).toEqual({ ok: true, behind: null });
    server.calls.length = 0;
    expect(await press()).toEqual({ ok: true, behind: null });
    expect(server.calls).toEqual(["repo view", "pr view"]);
  });
});

describe("what goes along with a release", () => {
  it("no tag of the owner is sent, whatever their git settings say", async () => {
    const run = await waitingRun();
    run.git("config", "push.followTags", "true");
    run.git("tag", "-a", "v1", "-m", "not to be seen yet");
    expect(await (await gitHubWith(run)).press()).toMatchObject({ ok: true });
    expect(run.remote("branch", "--list", "feat/run-one")).toBe("");
    expect(run.remote("tag", "--list")).toBe("");
  });

  it("nothing is sent by another way than the one that leaves tags out", () => {
    const sources = readdirSync("src", { recursive: true, encoding: "utf8" })
      .filter((file) => /\.tsx?$/.test(file))
      .map((file) => readFileSync(join("src", file), "utf8"));
    expect(sources.flatMap((text) => text.match(/"git",\s*"push"[^\]\n]*/g) ?? [])).toEqual(['"git", "push", "--no-follow-tags", ...args']);
  });

  it("a server that does not hold the merge changes nothing here and loses no branch", async () => {
    const run = await waitingRun();
    const { server, press } = await gitHubWith(run);
    const fork = join(run.root, "..", "fork");
    execFileSync("git", ["clone", "-q", "--bare", join(run.root, "..", "origin"), fork]);
    const onFork = gitIn(fork);
    onFork("update-ref", "refs/heads/main", onFork("-c", "user.name=Fork", "-c", "user.email=fork@example.invalid", "commit-tree", "main^{tree}", "-p", "main", "-m", "of the fork"));
    const before = run.git("rev-parse", "main");
    const merge = server.onMerge;
    server.onMerge = () => {
      const done = merge();
      run.git("remote", "set-url", "origin", fork);
      return done;
    };
    const outcome = await press();
    expect(outcome.ok && outcome.behind).toContain("does not hold the released work");
    expect(run.git("rev-parse", "main")).toBe(before);
    expect(onFork("branch", "--list", "feat/run-one")).toContain("feat/run-one");
  });

  it("work that somebody added to the branch at the last moment keeps its branch", async () => {
    const run = await waitingRun();
    run.git("branch", "-f", "feat/run-one", "refs/remotes/origin/feat/run-one");
    let added = "";
    const { press } = await gitHubWith(run, {}, {}, (argv) => {
      if (!argv.includes("-D") && !(argv[1] === "push" && argv.includes("."))) return;
      added = run.git("commit-tree", "feat/run-one^{tree}", "-p", "feat/run-one", "-m", "one more thing");
      run.git("update-ref", "refs/heads/feat/run-one", added);
    });
    expect(await press()).toMatchObject({ ok: true });
    expect(added).not.toBe("");
    expect(run.git("rev-parse", "feat/run-one")).toBe(added);
  });

  it("is refused when the work went into another branch on GitHub, and nothing waits for it any more", async () => {
    const run = await waitingRun();
    for (const [seen, stored] of [
      [{ state: "MERGED", baseRefName: "production" }, {}],
      [{ state: "MERGED", baseRefName: "production" }, { baseBranch: null }],
    ] as const) {
      const { server, press } = await gitHubWith(run, seen, stored);
      expect(await press()).toEqual({ ok: false, reasonCode: "release_elsewhere", details: "it was merged into production and not into main" });
      expect(server.calls).not.toContain("pr merge");
      expect(run.remote("branch", "--list", "feat/run-one")).toContain("feat/run-one");
    }
  });

  it("goes to the main branch of the server where nobody could name it at the delivery", async () => {
    const run = await waitingRun();
    const turned = await gitHubWith(run, { baseRefName: "production" }, { baseBranch: null });
    expect(await turned.press()).toMatchObject({ ok: false, reasonCode: "release_other_branch" });
    expect(turned.server.calls).not.toContain("pr merge");
    expect(await (await gitHubWith(run, {}, { baseBranch: null })).press()).toEqual({ ok: true, behind: null });
  });
});

it("a hub that stops while the copy is taken away still has the pull request, and the owner the button", async () => {
  const noted: (string | undefined)[] = [];
  const env = driverWithAgents({
    workspace: {
      prepare: async () => ({
        kind: "ready",
        own: { environmentId: "env-copy", workspacePath: "/work/copy", hostId: "host" },
        runWorkspace: runWorkspaceSchema.parse({
          mode: "own",
          sourcePath: "/work/project",
          repoRoot: "/work/project",
          worktreePath: "/work/copy",
          branchName: "feat/x",
          baseCommit: CHECKED,
          startBranch: "main",
          delivery: { settings: {}, defaultBranch: "main" },
        }),
      }),
      restoreReviewedFiles: async () => ({ files: [], savedAs: null }),
      release: async () => ({ released: true, reason: null }),
      releaseFinished: async () => ({ scanned: 0, cleaned: 0, keptActive: 0, cleanedEnvironmentIds: [], errors: [] }),
    },
    delivery: {
      deliverAndCleanup: async ({ pipeline, onPullRequest, onDelivered }) => {
        onPullRequest?.({ url: URL, commit: CHECKED, baseBranch: "main", goesLive: false, releasedAt: null });
        onDelivered?.();
        noted.push(env.runs.getRun(pipeline.runId)?.delivery?.pullRequest?.url);
        return new Promise(() => undefined);
      },
    },
  });
  try {
    await env.start();
    await env.handIn("plan:", {
      status: "pass",
      summary: "One slice.",
      slices: [{ id: "main", title: "Main", task: "Fix sum", ownsPaths: ["src/sum.ts"], dependsOn: [], doneWhen: ["ok"] }],
    });
    await env.handIn("code:s-main", { status: "pass", summary: "Fixed." });
    void env.handIn("review:r0", { status: "pass", summary: "Looks good.", blockers: [] });
    await vi.waitFor(() => expect(noted).toEqual([URL]));

    const again = createV2DriverService({
      runs: env.runs,
      bridge: {
        notifyThread: async () => ({ delivered: true }),
        publishRealtime: () => undefined,
        beginOperation: () => () => undefined,
      } as never,
      checks: { execute: async () => ({ ok: true }) },
      delivery: { deliverAndCleanup: () => Promise.reject(new Error("it is delivered already")) },
      release: { release: async () => ({ ok: true, behind: null }) },
      workspace: {
        prepare: async () => { throw new Error("unused"); },
        restoreReviewedFiles: async () => ({ files: [], savedAs: null }),
        release: async () => ({ released: true, reason: null }),
        releaseFinished: async () => ({ scanned: 0, cleaned: 0, keptActive: 0, cleanedEnvironmentIds: [], errors: [] }),
      },
      lessons: env.lessons,
      settings: { getSettings: async () => ({ roleModels: {} }) as never },
      models: { fillOpenRoles: async (m) => m },
      sections: { findSection: async () => { throw new Error("unused"); } },
    });
    await again.reconcileRunningRuns();
    await again.settled();
    expect(env.run().status).toBe("completed");
    expect(again.listRuns({ waitsForRelease: true }).map((r) => r.delivery?.pullRequest?.url)).toEqual([URL]);
  } finally {
    env.close();
  }
});

describe("the v2 run and its pull request", () => {
  function setUp() {
    const state = { outcome: { ok: true, behind: null } as ReleaseOutcome, asked: 0 };
    const env = driverWithAgents({
      release: {
        release: async () => {
          state.asked += 1;
          return state.outcome;
        },
      },
    });
    const finished = (runId: string, url = URL, parentThreadId: string | null = "thr") => {
      env.runs.createRun({
        runId,
        projectId: "P",
        environmentId: null,
        workspaceRoot: "/work",
        hostId: "host",
        parentThreadId,
        title: runId,
        goal: "Do it.",
        status: "completed",
        stage: "deliver_run",
        completedAt: env.now(),
        delivery: {
          ok: true,
          skipped: false,
          branchName: "feat/x",
          baseBranch: "main",
          commitSha: CHECKED,
          pushed: true,
          prUrl: url,
          prCommented: false,
          mergedToBase: false,
          branchDeleted: false,
          worktreeCleaned: true,
          summary: "PR opened",
          pullRequest: { url, commit: CHECKED, baseBranch: "main", goesLive: false, releasedAt: null },
        },
      });
    };
    const waiting = (projectId?: string) =>
      env.driver.listRuns({ waitsForRelease: true, ...(projectId === undefined ? {} : { projectId }) }).map(({ runId }) => runId);
    return { env, state, finished, waiting };
  }

  it("waits on the list of its project until it is released, once", async () => {
    const { env, state, finished, waiting } = setUp();
    try {
      finished("one");
      expect([waiting(), waiting("P"), waiting("Q")]).toEqual([["one"], ["one"], []]);
      const released = await env.driver.releaseRun("one", "ui_owner_click");
      expect(released).toMatchObject({ ok: true, reasonCode: "ok", run: { status: "completed" } });
      expect(released.run?.delivery?.pullRequest?.releasedAt).not.toBeNull();
      expect(waiting()).toEqual([]);
      expect(await env.driver.releaseRun("one", "ui_owner_click")).toMatchObject({ ok: false, reasonCode: "already_released" });
      expect(state.asked).toBe(1);
      expect(await env.driver.releaseRun("nobody", "ui_owner_click")).toMatchObject({ ok: false, reasonCode: "nothing_to_release" });
    } finally {
      env.close();
    }
  });

  it("stays on the list after a refusal, and leaves it when ended or merged elsewhere on GitHub", async () => {
    const { env, state, finished, waiting } = setUp();
    try {
      finished("one");
      state.outcome = { ok: false, reasonCode: "release_checks_failed", details: "tests" };
      expect(await env.driver.releaseRun("one", "ui_owner_click")).toMatchObject({ ok: false, reasonCode: "release_checks_failed", message: "tests" });
      expect(waiting()).toEqual(["one"]);
      state.outcome = { ok: false, reasonCode: "release_closed", details: "closed" };
      await env.driver.releaseRun("one", "ui_owner_click");
      expect(waiting()).toEqual([]);

      finished("two");
      state.outcome = { ok: false, reasonCode: "release_elsewhere", details: "production" };
      expect(await env.driver.releaseRun("two", "ui_owner_click")).toMatchObject({ ok: false, reasonCode: "release_elsewhere" });
      expect(waiting()).toEqual([]);
    } finally {
      env.close();
    }
  });

  it("tells the chat when the folder could not follow", async () => {
    const { env, state, finished } = setUp();
    try {
      finished("one");
      state.outcome = { ok: true, behind: "main has commits here that the server does not have" };
      await env.driver.releaseRun("one", "ui_owner_click");
      expect(env.notices.map((n) => n.title)).toEqual(["Graph Orchestrator: выпущено, но папка проекта отстала"]);
    } finally {
      env.close();
    }
  });

  it("is released by the owner alone and never exposed as an agent PM tool", async () => {
    const { env, state, finished } = setUp();
    try {
      finished("one");
      const handlers = createV2RpcHandlers({
        driver: env.driver,
        lessons: env.lessons,
        coreBridgeService: { beginOperation: () => () => undefined } as never,
      });
      const as = (kind: string) => handlers.v2ReleaseRun({ runId: "one" }, { experimental_vkCaller: { kind } } as never);
      for (const kind of ["agent", "plugin"]) expect(await as(kind)).toMatchObject({ ok: false, reasonCode: "operator_caller_forbidden" });
      expect(state.asked).toBe(0);
      expect(await as("owner-ui")).toMatchObject({ ok: true });
      expect(V2_PM_TOOL_NAMES.filter((name) => /release/.test(name))).toEqual([]);
    } finally {
      env.close();
    }
  });
});
