import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import { type RunPullRequest, runWorkspaceSchema } from "@/src/contracts/run-workspace-schemas";
import { BIG_PLAN_TOOL_NAMES } from "@/src/modules/big-plan/server";
import { goesLiveOnPush, LIVE_CHECK_WINDOW_MS, mergeMethodOf, type PullRequestChecks, type PullRequestState, repositoryOfPullRequest, verdictOnRelease } from "@/src/modules/execution-pool";
import {
  createGitDeliveryService, createHandoffDriverService, createHandoffRpcHandlers, createHandoffSqliteRepo, createReleaseService, HANDOFF_TOOL_NAMES, type ReleaseOutcome,
} from "@/src/modules/execution-pool/server";
import { DEFAULT_GIT_DELIVERY_SETTINGS } from "@/src/modules/pm-room/server";
import { driverWithAgents } from "./fixtures/driver";
import { cleanUpAfterEach, gitIn, makeRun, type Run } from "./support/delivery-run";

cleanUpAfterEach();

const CHECKED = "a".repeat(40);
const URL = "https://github.com/invented/shop/pull/7";
const wanted = { commit: CHECKED, mainBranch: "main" };
const onGitHub = (change: Partial<PullRequestState> = {}): PullRequestState => ({
  state: "OPEN", isDraft: false, headRefOid: CHECKED, headRefName: "feat/run-one", baseRefName: "main", mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN", mergeCommit: null, ...change,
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
    // This very run brings it, so only its own copy knows.
    writeFileSync(join(run.workspace, ".github", "workflows", "deploy.yml"), "on:\n  push:\n    branches: [main]\njobs:\n  deploy:\n    steps: []\n");
    const { pullRequest, summary } = await run.deliver({ deliveryTarget: "open-pr", prAutoComment: false }, await run.check(), openedAt);
    expect(pullRequest).toEqual({ url: URL, commit: run.remote("rev-parse", "feat/run-one"), baseBranch: "main", goesLive: true, releasedAt: null });
    // The agent of the chat reads this and should not send the owner to GitHub.
    expect(summary).toContain("«Выложить»");
  });

  it("is the whole plan after the last run of a big plan, although that run began on the branch of the plan", async () => {
    const run = await makeRun({ startBranch: "plan/shop" });
    writeFileSync(join(run.workspace, "b.txt"), "last touches\n");
    const { runWorkspace } = run.pipeline();
    const settings = { ...DEFAULT_GIT_DELIVERY_SETTINGS, prAutoComment: false };
    const delivery = { settings, isBaseNamed: false, defaultBranch: "main", ofPlan: "whole" as const };
    const opened: (readonly string[])[] = [];
    const receipt = await run.deliver({}, { ...await run.check(), runWorkspace: { ...runWorkspace!, delivery } }, (argv) => {
      if (argv[0] === "gh") opened.push(argv);
      return openedAt(argv);
    });
    expect(receipt.pullRequest).toMatchObject({ url: URL, baseBranch: "main", releasedAt: null });
    expect(opened[0]).toEqual(expect.arrayContaining(["--base", "main"]));
    // What the owner releases holds the earlier parts as well.
    const files = run.remote("ls-tree", "--name-only", receipt.pullRequest!.commit).split("\n");
    expect(files).toEqual(expect.arrayContaining(["b.txt", "unfinished.txt"]));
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
    // Only a branch was sent, so there is nothing a button could release.
    expect((await run.deliver({ deliveryTarget: "push-branch" }, {})).pullRequest ?? null).toBeNull();
  });
});

/** GitHub as far as this needs it: a merge happens on the bare repository beside the project. */
async function gitHubWith(run: Run, first: Partial<PullRequestState> = {}, stored: Partial<RunPullRequest> = {}, before: (argv: readonly string[]) => void = () => undefined) {
  const commit = run.remote("rev-parse", "feat/run-one");
  const server = {
    seen: onGitHub({ headRefOid: commit, ...first }), calls: [] as string[], checks: [] as PullRequestChecks,
    onMerge: (): { exitCode: number; stderr: string } => {
      const tree = run.remote("rev-parse", "feat/run-one^{tree}");
      const merge = run.remote("-c", "user.name=GitHub", "-c", "user.email=server@example.invalid", "commit-tree", tree, "-p", "main", "-p", commit, "-m", "Merge pull request #7");
      run.remote("update-ref", "refs/heads/main", merge);
      server.seen = { ...server.seen, state: "MERGED", mergeCommit: { oid: merge } };
      return { exitCode: 0, stderr: "" };
    },
  };
  const release = createReleaseService({
    waitFn: async () => { server.calls.push("wait"); server.seen = { ...server.seen, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" }; },
    git: createGitDeliveryService({ coreBridgeService: {}, hostCaller: {
      ...run.caller, runZeroLeakWorker: (input, route) => { before(input.argv); return run.caller.runZeroLeakWorker(input, route); },
    }, getGitDeliverySettings: () => DEFAULT_GIT_DELIVERY_SETTINGS }),
    hostCaller: {
      runZeroLeakWorker: async (input) => {
        const [, area, action, ...rest] = input.argv;
        server.calls.push([area, action].join(" "));
        const answer = action === "view" && area === "repo" ? { stdout: JSON.stringify({ mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: true, defaultBranchRef: { name: "main" } }) }
          : action === "view" ? { stdout: JSON.stringify(server.seen) }
            : action === "checks" ? { stdout: JSON.stringify(server.checks) }
              : action === "ready" ? (server.seen = { ...server.seen, isDraft: false, mergeStateStatus: "CLEAN" }, { stdout: "" })
                : (expect(rest).toEqual([URL, "--merge", "--match-head-commit", commit]), server.onMerge());
        return { launched: true, timedOut: false, durationMs: 1, exposedEnvKeys: [], ...("stdout" in answer ? { exitCode: 0, stdoutSnippet: answer.stdout, stderrSnippet: "" } : { exitCode: answer.exitCode, stdoutSnippet: "", stderrSnippet: answer.stderr }) };
      },
    },
  });
  const pullRequest: RunPullRequest = { url: URL, commit, baseBranch: "main", goesLive: false, releasedAt: null, ...stored };
  const { runWorkspace } = run.pipeline();
  const delivery = { settings: DEFAULT_GIT_DELIVERY_SETTINGS, isBaseNamed: false, defaultBranch: "main", ofPlan: null };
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
    // The branch of the run has done its part.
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
    // The answer was lost on its way, and the merge had gone through.
    server.onMerge = () => ({ ...merge(), exitCode: 1, stderr: "connection reset" });
    expect(await press()).toEqual({ ok: true, behind: null });
    // Pressed again, or merged on GitHub meanwhile.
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
    const sources = readdirSync("src", { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file)).map((file) => readFileSync(join("src", file), "utf8"));
    expect(sources.flatMap((text) => text.match(/"git",\s*"push"[^\]\n]*/g) ?? [])).toEqual(['"git", "push", "--no-follow-tags", ...args']);
  });

  it("a server that does not hold the merge changes nothing here and loses no branch", async () => {
    const run = await waitingRun();
    const { server, press } = await gitHubWith(run);
    // The pull request belongs to one server, and by now "origin" names another one that has gone its own way.
    const fork = join(run.root, "..", "fork");
    execFileSync("git", ["clone", "-q", "--bare", join(run.root, "..", "origin"), fork]);
    const onFork = gitIn(fork);
    onFork("update-ref", "refs/heads/main", onFork("-c", "user.name=Fork", "-c", "user.email=fork@example.invalid", "commit-tree", "main^{tree}", "-p", "main", "-m", "of the fork"));
    const before = run.git("rev-parse", "main");
    const merge = server.onMerge;
    server.onMerge = () => { const done = merge(); run.git("remote", "set-url", "origin", fork); return done; };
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
      // Right before it is deleted here, after the question whether it is merged.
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
    for (const [seen, stored] of [[{ state: "MERGED", baseRefName: "production" }, {}], [{ state: "MERGED", baseRefName: "production" }, { baseBranch: null }]] as const) {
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
  const env: ReturnType<typeof driverWithAgents> = driverWithAgents({
    prepareRunWorkspace: async () => ({
      kind: "ready",
      runWorkspace: runWorkspaceSchema.parse({ mode: "own", sourcePath: "/work/project", branchName: "feat/x", baseCommit: CHECKED, startBranch: "main", delivery: { settings: {}, defaultBranch: "main" } }),
    }),
    deliverAndCleanup: async ({ pipeline, onPullRequest }) => {
      onPullRequest({ url: URL, commit: CHECKED, baseBranch: "main", goesLive: false, releasedAt: null });
      noted.push(env.repo.getPipelineById(pipeline.pipelineId)?.pullRequest?.url);
      env.repo.markRunWorkspaceRemoved(pipeline.pipelineId);
      // Nothing after this is ever reached in this life of the hub.
      return new Promise(() => undefined);
    },
  });
  await env.start();
  await env.handIn("wave_exec:w0:main");
  void env.handIn("review_fanout:r0:code-critic", { findings: [] });
  await vi.waitFor(() => expect(noted).toEqual([URL]));
  const again = createHandoffDriverService({
    handoffRepo: env.repo, executionPoolService: {} as never, coreBridgeService: { notifyThread: async () => ({ delivered: true }), publishRealtime: () => undefined } as never,
    deliverAndCleanup: () => Promise.reject(new Error("it is delivered already")),
  });
  await again.reconcileRunningPipelines();
  expect(env.pipeline().status).toBe("completed");
  expect(again.listPipelines({ waitsForRelease: true }).map(({ pullRequest }) => pullRequest?.url)).toEqual([URL]);
  env.close();
});

describe("the run and its pull request", () => {
  const PAGE = { url: "https://shop.invalid/price", expect: "990" };
  function setUp() {
    const db = new Database(":memory:");
    let now = 1_700_000_000_000;
    const bb = { storage: { database: () => db, migrate: (target: Database.Database, all: readonly string[]) => { for (const one of all) target.exec(one); } } } as unknown as BbPluginApi;
    const repo = createHandoffSqliteRepo(bb, { db, nowFn: () => now });
    repo.migrate();
    const notices: string[] = [];
    const toldIn: string[] = [];
    const state = { chatOfPlan: null as string | null, outcome: { ok: true, behind: null } as ReleaseOutcome, isLive: false, asked: 0 };
    const driver = createHandoffDriverService({
      handoffRepo: repo, nowFn: () => now, executionPoolService: {} as never,
      coreBridgeService: { notifyThread: ({ title, threadId }: { title: string; threadId: string }) => { notices.push(title); toldIn.push(threadId); return Promise.resolve({ delivered: true, via: "vk-system-notice" }); }, publishRealtime: () => undefined } as never,
      chatOfPlan: () => state.chatOfPlan,
      releasePullRequest: () => { state.asked += 1; return Promise.resolve(state.outcome); },
      readLivePage: () => Promise.resolve({ result: state.isLive ? "shown" : "absent", status: 200, detail: "200" }),
    });
    const finished = (runId: string, url = URL, parentThreadId: string | null = "thr"): HandoffPipelineRecord => {
      const { pipelineId } = repo.createPipeline({
        runId, projectId: "P", environmentId: null, workspaceRoot: "/work", hostId: "host", parentThreadId, routeKind: "fix", workType: "backend", title: runId, goal: "Do it.",
        qualityLoopMode: "blockers-only", maxFixRounds: 1, autoEscalateFailures: 1, maxParallelWorkers: 1, pilotFirstRequired: false, allowGreenAutoAdvance: true, stage: "done", status: "running",
        waveTasks: [{ nodeId: "K1", title: "Price", prompt: "Do it", waveIndex: 0, ownsPaths: ["a.ts"], dependsOn: [], live: { look: "Цена 990", page: PAGE } }],
      } as Parameters<typeof repo.createPipeline>[0]);
      repo.updatePipelineState({ pipelineId, status: "completed" });
      repo.savePullRequest(pipelineId, { url, commit: CHECKED, baseBranch: "main", goesLive: false, releasedAt: null });
      return repo.getPipelineById(pipelineId)!;
    };
    const waiting = (projectId?: string) => driver.listPipelines({ waitsForRelease: true, ...(projectId === undefined ? {} : { projectId }) }).map(({ runId }) => runId);
    return { db, repo, driver, state, notices, toldIn, finished, waiting, pass: (ms: number) => { now += ms; } };
  }

  it("waits on the list of its project until it is released, once", async () => {
    const { driver, state, finished, waiting } = setUp();
    finished("one");
    expect([waiting(), waiting("P"), waiting("Q")]).toEqual([["one"], ["one"], []]);
    expect(await driver.releaseRun({ runId: "one" })).toMatchObject({ ok: true, reasonCode: "released", pipeline: { status: "completed", pullRequest: { releasedAt: 1_700_000_000_000 } } });
    expect(waiting()).toEqual([]);
    expect(await driver.releaseRun({ runId: "one" })).toMatchObject({ ok: true, reasonCode: "already_released" });
    expect(state.asked).toBe(1);
    expect(await driver.releaseRun({ runId: "nobody" })).toMatchObject({ ok: false, reasonCode: "pipeline_not_found" });
  });

  it("goes out with a later run that added its work to the same pull request", () => {
    const { finished, waiting, repo } = setUp();
    finished("one");
    finished("two");
    finished("elsewhere", URL + "0");
    expect(waiting().sort()).toEqual(["elsewhere", "two"]);
    expect(repo.getPipelineByRunId("one")!.pullRequest).toBeNull();
  });

  it("stays on the list after a refusal, and leaves it when somebody ended it on GitHub", async () => {
    const { driver, state, finished, waiting } = setUp();
    finished("one");
    state.outcome = { ok: false, reasonCode: "release_checks_failed", details: "tests" };
    expect(await driver.releaseRun({ runId: "one" })).toMatchObject({ ok: false, reasonCode: "release_checks_failed", message: "tests" });
    expect(waiting()).toEqual(["one"]);
    state.outcome = { ok: false, reasonCode: "release_closed", details: "closed" };
    await driver.releaseRun({ runId: "one" });
    expect(waiting()).toEqual([]);
  });

  it("leaves the list as well when it was merged into another branch: this button can never release it", async () => {
    const { driver, state, finished, waiting } = setUp();
    finished("one");
    state.outcome = { ok: false, reasonCode: "release_elsewhere", details: "production" };
    expect(await driver.releaseRun({ runId: "one" })).toMatchObject({ ok: false, reasonCode: "release_elsewhere" });
    expect(waiting()).toEqual([]);
  });

  it("is noted together with the looks that follow, or not at all", async () => {
    const { driver, finished, waiting, repo, db } = setUp();
    finished("one");
    db.exec("CREATE TRIGGER broken BEFORE UPDATE OF live_checks_json ON handoff_pipelines BEGIN SELECT RAISE(ABORT, 'the hub stopped'); END");
    await expect(driver.releaseRun({ runId: "one" })).rejects.toThrow("the hub stopped");
    expect(waiting()).toEqual(["one"]);
    db.exec("DROP TRIGGER broken");
    expect(await driver.releaseRun({ runId: "one" })).toMatchObject({ ok: true, reasonCode: "released" });
    expect(repo.getPipelineByRunId("one")).toMatchObject({ pullRequest: { commit: CHECKED, releasedAt: 1_700_000_000_000 }, liveChecks: [{ state: "waiting" }] });
  });

  it("tells the agent of the chat when the folder could not follow", async () => {
    const { driver, state, finished, notices } = setUp();
    finished("one");
    state.outcome = { ok: true, behind: "main has commits here that the server does not have" };
    await driver.releaseRun({ runId: "one" });
    expect(notices).toEqual(["The project's folder does not have the released work yet"]);
  });

  it.each([["thr-plan", ["thr-plan", "thr-plan"]], [null, []]])("says in the chat of its plan what nobody else would say, when it has none of its own: %s", async (chatOfPlan, expected) => {
    const { driver, state, finished, toldIn, notices, pass } = setUp();
    finished("whole", URL, null);
    state.chatOfPlan = chatOfPlan;
    state.outcome = { ok: true, behind: "main has commits here that the server does not have" };
    await driver.releaseRun({ runId: "whole" });
    // It never shows up on the page either.
    pass(2 * LIVE_CHECK_WINDOW_MS);
    await driver.reconcileRunningPipelines();
    expect(toldIn).toEqual(expected);
    if (chatOfPlan !== null) expect(notices[0]).toBe("The project's folder does not have the released work yet");
  });

  it("is looked for on the running product from the release on, however long it waited", async () => {
    const { driver, state, finished, repo, pass } = setUp();
    finished("one");
    const states = () => repo.getPipelineByRunId("one")!.liveChecks!.map((check) => check.state);
    pass(5 * LIVE_CHECK_WINDOW_MS);
    await driver.releaseRun({ runId: "one" });
    await driver.reconcileRunningPipelines();
    expect(states()).toEqual(["waiting"]);
    state.isLive = true;
    await driver.reconcileRunningPipelines();
    expect(states()).toEqual(["seen"]);
  });

  it("is released by the owner alone", async () => {
    const { driver, state, finished } = setUp();
    finished("one");
    const handlers = createHandoffRpcHandlers({ handoffDriverService: driver, coreBridgeService: { beginOperation: () => () => undefined } as never });
    const as = (kind: string) => handlers.handoffRelease({ runId: "one" }, { experimental_vkCaller: { kind } } as never);
    for (const kind of ["agent", "plugin"]) expect(await as(kind)).toMatchObject({ ok: false, reasonCode: "operator_caller_forbidden" });
    expect(state.asked).toBe(0);
    expect(await as("owner")).toMatchObject({ ok: true });
    expect([...HANDOFF_TOOL_NAMES, ...BIG_PLAN_TOOL_NAMES].filter((name) => /release/.test(name))).toEqual([]);
  });
});
