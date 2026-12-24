import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type BigPlan, type PlanPart, type PlanPartInput, planPartInputSchema } from "@/src/contracts/big-plan-schemas";
import { type HandoffPipelineRecord, handoffPipelineRecordSchema, type HandoffWaveTask } from "@/src/contracts/handoff-schemas";
import type { PmOnboardProjectOutput } from "@/src/contracts/pm-schemas";
import type { ProjectCheck } from "@/src/contracts/project-checks-schemas";
import { heldByPaths, MOST_AT_WORK, nextSteps, partsOfNewPlan, type RunState, runIdOf } from "@/src/modules/big-plan";
import { openPlanBranch, type PlanBranchHost } from "@/src/modules/big-plan/server";
import { findProjectChecks, runStage0DeterministicChecks, type Stage0CommandExecutionResult } from "@/src/modules/execution-pool";
import {
  createExecutionHostClientRepo, createFastCoderSelfCheck, createGitDeliveryService, createRunWorkspaceService,
  type HandoffDriverServiceDeps, registerHandoffCli,
} from "@/src/modules/execution-pool/server";
import { createRunWorkspaceOnHost, writeReviewChangeOnHost } from "@/src/modules/execution-pool/server/host";
import { setupProgressOf } from "@/src/modules/pm-room";
import { passport } from "./fixtures/app-sdk";
import { driverWithAgents, GOAL_THAT_NEEDS_A_PLAN } from "./fixtures/driver";
import { complete } from "./fixtures/forms";
import { checksOf } from "./fixtures/project-checks";
import { sectionAt } from "./fixtures/sections";
import { projectWithServer, repositoryWith } from "./support/projects";
import { copyReady } from "./support/ready-copy";
import { wholePlugin } from "./support/whole-plugin";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function temp(): string {
  const folder = realpathSync.native(mkdtempSync(path.join(tmpdir(), "go-")));
  cleanups.push(() => rm(folder, { recursive: true, force: true, maxRetries: 5 }));
  return folder;
}
const gitIn = (root: string) => (...args: string[]): string => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString().trim();

function driver(deps: Partial<HandoffDriverServiceDeps> = {}) {
  const env = driverWithAgents(deps);
  cleanups.push(env.close);
  return env;
}

describe("how much one coder takes", () => {
  const card = (files: number, more: Record<string, unknown> = {}) => ({
    id: "K1", result: "The list shows its totals", doneWhen: [{ text: "It does" }],
    files: Array.from({ length: files }, (_, index) => "src/total" + String(index) + ".ts"), ...more,
  });

  it("is a card of 15 files without a word about its size", async () => {
    expect(await driver().start({ routeKind: "feature", cards: [card(15)] })).toMatchObject({ ok: true });
  });

  it("is not a card of 21 files, unless it says why it cannot be split", async () => {
    const refused = await driver().start({ routeKind: "feature", cards: [card(21)] });
    expect(refused).toMatchObject({ ok: false });
    expect(refused.message).toContain("K1 owns 21 files, the limit is 20");
    expect(await driver().start({ routeKind: "feature", cards: [card(21, { sizeException: "One rename through every list page" })] })).toMatchObject({ ok: true });
  });

  it("is a small cohesive feature without research and architect", async () => {
    const env = driver();
    await env.start({ routeKind: "feature", goal: "Add a total to src/sum.ts and src/format.ts." });
    expect(env.keys()).toEqual(["wave_exec:w0:main"]);
  });

  it("is the whole product of a big plan, which has nothing to look up", async () => {
    const env = driver();
    await env.driver.startPipeline({
      runId: "run-invented", projectId: "proj", routeKind: "feature", workType: "backend", title: "The whole shop", goal: GOAL_THAT_NEEDS_A_PLAN,
      workspaceRoot: "/work/project", hostId: "host", parentThreadId: "thr-owner",
    }, { branch: "plan/shop", isWhole: true, baseBranch: "main", startCommit: "a".repeat(40) });
    expect(env.keys()).toEqual(["wave_exec:w0:main"]);
  });
});

describe("who reads a plan before it is built", () => {
  const task = (nodeId: string, extra: Partial<HandoffWaveTask> = {}): HandoffWaveTask => ({
    nodeId, title: "The part " + nodeId, prompt: "Do " + nodeId, waveIndex: 0, ownsPaths: ["src/" + nodeId + ".ts"], dependsOn: [], doneWhen: ["The part works"], ...extra,
  });
  async function planned(tasks: HandoffWaveTask[]) {
    const env = driver();
    await env.start({ routeKind: "feature", goal: GOAL_THAT_NEEDS_A_PLAN, parallelResearchEnabled: false });
    expect(env.keys()).toEqual(["spec_architect"]);
    await env.handIn("spec_architect", { waveTasks: tasks });
    return env.keys().slice(1);
  }

  it("is nobody for a checked plan of two waves", async () => {
    expect(await planned([task("K1"), task("K2", { waveIndex: 1, dependsOn: ["K1"] })])).toEqual(["wave_exec:w0:K1"]);
  });

  it.each<[string, HandoffWaveTask[]]>([
    ["three waves", [task("K1"), task("K2", { waveIndex: 1, dependsOn: ["K1"] }), task("K3", { waveIndex: 2, dependsOn: ["K2"] })]],
    ["a file where a mistake costs much", [task("K1", { ownsPaths: ["src/auth/login.ts"] })]],
  ])("is a reviewer for a plan with %s", async (_name, tasks) => {
    expect(await planned(tasks)).toEqual(["plan_critic"]);
  });
});

describe("parts of a big plan side by side", () => {
  const NOW = 1_700_000_000_000;
  const input = (partId: string, extra: Partial<PlanPartInput> = {}): PlanPartInput =>
    planPartInputSchema.parse({ partId, title: "Part " + partId, kind: "build", task: "Do " + partId, doneWhen: ["it works"], ...extra });
  const planOf = (parts: PlanPartInput[], atWork: string[] = []): BigPlan => ({
    planId: "shop-1", projectId: "p", workspaceRoot: "/w", hostId: "h", parentThreadId: "thr", title: "Shop", ownerWords: "I want a shop.", status: "running",
    branch: "plan/shop-1", baseBranch: "main", startCommit: "a".repeat(40), createdAt: NOW, updatedAt: NOW, endedAt: null, endToldAt: null,
    parts: partsOfNewPlan(parts).map((part): PlanPart => atWork.includes(part.partId)
      ? { ...part, status: "working", runId: runIdOf("shop-1", part.partId, 1), attempts: 1, startedAt: NOW, askedAt: NOW } : part),
  });
  const running: RunState = { status: "running", humanStopReason: null, ownerNeed: null, needsYes: false, updatedAt: NOW, canContinue: true, leftOut: null };
  const begins = (plan: BigPlan): string[] => nextSteps(plan, new Map(plan.parts.flatMap((part) => part.runId === null ? [] : [[part.runId, running] as const])), NOW)
    .flatMap((step) => step.type === "start_run" ? [step.partId] : []);

  it("are up to three that need nothing from each other", () => {
    const parts = ["A", "B", "C", "D"].map((id) => input(id));
    expect(MOST_AT_WORK).toBe(3);
    expect(begins(planOf(parts))).toEqual(["A", "B", "C"]);
    expect(begins(planOf(parts, ["A", "B"]))).toEqual(["C"]);
    expect(begins(planOf(parts, ["A", "B", "C"]))).toEqual([]);
  });

  it("take turns when they write into the same files", () => {
    const parts = [input("cart", { ownsPaths: ["src/cart/**"] }), input("total", { ownsPaths: ["src/cart/total.ts"] }), input("page", { ownsPaths: ["web/**"] })];
    expect(begins(planOf(parts))).toEqual(["cart", "page"]);
    const later = planOf(parts, ["cart"]);
    expect(begins(later)).toEqual(["page"]);
    expect(heldByPaths(later)).toEqual([{ partId: "total", behind: "cart" }]);
  });
});

describe("runs that end at the same time on the branch of a plan", () => {
  const BRANCH = "plan/shop";

  /** A real repository with the branch of a plan, and runs with a copy of their own. `beforeMerge` waits before git merges. */
  async function planProject(beforeMerge: () => Promise<void> = async () => undefined) {
    const both = temp();
    copyReady(both, projectWithServer, { "a.txt": "one\n" });
    const root = path.join(both, "owner");
    const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir: temp() });
    cleanups.push(() => host.harness.lifecycle.dispose());
    const caller = createExecutionHostClientRepo(host.bb, { allowLocalHostFallback: true });
    const trees = temp();
    const policy = {
      autoCommit: true, branchStrategy: "feature-branch", branchPrefix: "feat/", baseBranch: "main", worktreeIsolation: "shared-checkout", deliveryTarget: "open-pr",
      prAutoComment: false, prDraft: false, autoCleanupWorktree: false, deleteBranchAfterMerge: false,
    };
    const branchHost: PlanBranchHost = {
      inspectRunSource: (input, call) => caller.inspectRunSource(input, call), runCommand: (command, call) => caller.runZeroLeakWorker(command, call),
    };
    const opened = await openPlanBranch(branchHost, { workspaceRoot: root, hostId: "local" }, BRANCH, false, { ofProject: null, common: "main" });
    if ("problem" in opened) throw new Error(opened.problem);
    const workspaces = createRunWorkspaceService({
      hostCaller: { ...caller, createRunWorkspace: (input: Parameters<typeof createRunWorkspaceOnHost>[0]) => createRunWorkspaceOnHost(input, { worktreesRoot: trees }) },
      coreBridgeService: { connectWorkingCopy: async () => ({ ok: true, environmentId: "env", unsupported: false, error: null }) },
      getGitDeliverySettings: async () => policy,
    } as never);
    const merges: string[] = [];
    const run = async (runId: string, files: Record<string, string>) => {
      const prepared = await workspaces.prepare({
        runId, section: sectionAt(root, "p", "local"), routeKind: "feature", workType: "backend", title: runId, taskText: "Do it.", sourcePath: root, hostId: "local",
        uncommittedChanges: "leave", startRef: BRANCH, ofPlan: { branch: BRANCH, isWhole: false, baseBranch: "main", startCommit: opened.startCommit },
      });
      if (prepared.kind !== "ready") throw new Error(prepared.message);
      const folder = prepared.own!.workspacePath;
      for (const [file, text] of Object.entries(files)) writeFileSync(path.join(folder, file), text);
      return async () => {
        const { change } = await writeReviewChangeOnHost({ workspacePath: folder, baseCommit: prepared.runWorkspace.baseCommit!, round: "r0" });
        const pipeline: HandoffPipelineRecord = handoffPipelineRecordSchema.parse({
          pipelineId: "hp-" + runId, runId, projectId: "p", environmentId: null, workspaceRoot: folder, hostId: "local", parentThreadId: null, routeKind: "feature", workType: "backend",
          title: runId, goal: "Do it.", qualityLoopMode: "blockers-only", maxFixRounds: 1, autoEscalateFailures: 1, maxParallelWorkers: 1, pilotFirstRequired: false,
          allowGreenAutoAdvance: true, stage: "done", status: "running", fixRound: 0, currentWaveIndex: 0, waveTasks: [], error: null, createdAt: 1, updatedAt: 1, completedAt: null,
          runWorkspace: prepared.runWorkspace, reviewChange: change,
        });
        return createGitDeliveryService({
          coreBridgeService: {} as never, getGitDeliverySettings: () => policy as never,
          hostCaller: {
            ...caller,
            runZeroLeakWorker: async (input, options) => {
              if (input.argv[1] === "merge-tree") {
                merges.push(runId);
                await beforeMerge();
              }
              return caller.runZeroLeakWorker(input, options);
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
    };
    const git = gitIn(root);
    return { git, run, merges, onBranch: () => git("ls-tree", "-r", "--name-only", BRANCH).split("\n") };
  }

  it("both arrive: the one the branch moved under merges again", async () => {
    let arrived = 0;
    let open: () => void = () => undefined;
    const bothLooked = new Promise<void>((resolve) => { open = resolve; });
    // Both have seen the same branch before either of them moves it.
    const env = await planProject(async () => {
      if ((arrived += 1) === 2) open();
      await bothLooked;
    });
    const [cart, pay] = [await env.run("run-a", { "cart.txt": "cart\n" }), await env.run("run-b", { "pay.txt": "pay\n" })];
    for (const delivered of await Promise.all([cart(), pay()])) expect(delivered).toMatchObject({ ok: true, mergedToBase: true });
    expect(env.onBranch()).toEqual(["a.txt", "cart.txt", "pay.txt"]);
    expect(env.merges).toHaveLength(3);
  });

  it("that changed the same lines say so at once", async () => {
    const env = await planProject();
    const [one, two] = [await env.run("run-a", { "a.txt": "first\n" }), await env.run("run-b", { "a.txt": "second\n" })];
    expect(await one()).toMatchObject({ ok: true });
    const answer = await two();
    expect(answer).toMatchObject({ ok: false });
    expect(answer.error).toContain("merge conflict with " + BRANCH + " in a.txt");
    expect(env.merges).toEqual(["run-a", "run-b"]);
  });

  it("stops trying after the branch moved away five times", async () => {
    let env: Awaited<ReturnType<typeof planProject>> | null = null;
    env = await planProject(async () => {
      const at = env!.git("rev-parse", BRANCH);
      const next = env!.git("commit-tree", at + "^{tree}", "-p", at, "-m", "somebody else");
      env!.git("update-ref", "refs/heads/" + BRANCH, next, at);
    });
    const answer = await (await env.run("run-a", { "cart.txt": "cart\n" }))();
    expect(answer).toMatchObject({ ok: false, mergedToBase: false });
    expect(env.merges).toHaveLength(5);
    expect(env.onBranch()).toEqual(["a.txt"]);
  });
});

const answerOf = (exitCode: number, stdoutSnippet = "", more: Partial<Stage0CommandExecutionResult> = {}): Stage0CommandExecutionResult =>
  ({ exitCode, timedOut: false, stdoutSnippet, stderrSnippet: "", ...more });
const answerOfGit = (argv: readonly string[]): Stage0CommandExecutionResult =>
  answerOf(0, argv[1] === "rev-parse" && argv[2] === "--short" ? "abc1234\n" : argv[1] === "merge-base" ? "def5678\n" : "");
const stage0 = (checks: readonly ProjectCheck[], runCommand: (argv: readonly string[]) => Promise<Stage0CommandExecutionResult>) =>
  runStage0DeterministicChecks({
    workspaceRoot: "/work/project", hostId: "host", workspaceSource: "pipeline-workspace-fallback",
    runCommand: ({ argv }) => argv[0] === "git" ? Promise.resolve(answerOfGit(argv)) : runCommand(argv),
    findChecks: async () => ({ checks: [...checks], notChecked: [], elsewhere: [], problem: null }),
  });

/** Commands that run until the test ends them. */
function heldCommands() {
  const running = new Map<string, () => void>();
  return {
    started: () => [...running.keys()],
    end: (name: string) => { running.get(name)!(); },
    run: (argv: readonly string[]) => new Promise<Stage0CommandExecutionResult>((resolve) => {
      running.set(argv.join(" "), () => resolve(answerOf(0)));
    }),
  };
}

describe("the checks of the run", () => {
  const threeChecks = checksOf(JSON.stringify({ scripts: { typecheck: "tsc --noEmit", lint: "eslint .", test: "vitest run" } })).checks;

  it("run side by side, and the evidence keeps the order of the list", async () => {
    const held = heldCommands();
    const done = stage0(threeChecks, held.run);
    await vi.waitFor(() => expect(held.started()).toEqual(["npm run typecheck", "npm run lint", "npm test"]));
    for (const name of ["npm test", "npm run lint", "npm run typecheck"]) held.end(name);
    const { ok, summary } = await done;
    expect(ok).toBe(true);
    expect([...summary.matchAll(/^STAGE0 check=(typecheck|lint|test) /gm)].map((match) => match[1])).toEqual(["typecheck", "lint", "test"]);
  });

  it("take turns where two build into one folder, as the two of Swift do", async () => {
    const [tests] = findProjectChecks({
      files: ["Package.swift"], texts: new Map([["Package.swift", "let package = Package(targets: [.testTarget(name: \"T\")])"]]), environmentOf: () => null,
    }).checks;
    const builds: ProjectCheck = { ...tests!, id: "swift-build", name: "swift-build", kind: "build", argv: ["swift", "build"], command: "swift build" };
    const held = heldCommands();
    const done = stage0([tests!, builds, threeChecks[0]!], held.run);
    await vi.waitFor(() => expect(held.started()).toEqual(["swift test", "npm run typecheck"]));
    held.end("npm run typecheck");
    held.end("swift test");
    await vi.waitFor(() => expect(held.started()).toContain("swift build"));
    held.end("swift build");
    expect((await done).ok).toBe(true);
  });

  const ofThisRepository = checksOf(readFileSync(new URL("../package.json", import.meta.url), "utf8")).checks;

  it("do not lint twice here, where the tests lint first", async () => {
    const ran: string[] = [];
    const { ok, summary } = await stage0(ofThisRepository, async (argv) => { ran.push(argv.join(" ")); return answerOf(0); });
    expect(ok).toBe(true);
    expect(ran).toContain("npm test");
    expect(ran).not.toContain("npm run lint");
    expect(summary).toContain("STAGE0 covered=lint by=test");
  });

  it("lint by itself when the tests could not answer", async () => {
    const ran: string[] = [];
    await stage0(ofThisRepository, async (argv) => {
      ran.push(argv.join(" "));
      return argv.join(" ") === "npm test" ? answerOf(1, "", { launched: false }) : answerOf(0);
    });
    expect(ran.indexOf("npm run lint")).toBeGreaterThan(ran.indexOf("npm test"));
  });
});

describe("how far the tests of a part look", () => {
  const PLAN = "shop-20261223";

  /** A project whose tests can run only for what changed. Its test program is a stand-in that always passes. */
  function connected() {
    const root = temp();
    repositoryWith(root, {
      "package.json": JSON.stringify({ scripts: { test: "vitest run", "test:changed": "vitest run --changed" } }),
      "node_modules/.bin/vitest": "#!/bin/sh\nexit 0\n",
      "node_modules/.bin/vitest.cmd": "@exit /b 0\r\n",
    });
    chmodSync(path.join(root, "node_modules/.bin/vitest"), 0o755);
    gitIn(root)("commit", "-q", "--allow-empty", "-a", "-m", "runnable");
    const plugin = wholePlugin({ thr: { projectId: "P", folder: root } }, [], { connectsCopies: true });
    cleanups.push(plugin.close);
    return plugin;
  }

  /** Lets a run go to its end: the coder always passes and the reviewer always finds something. Says how each check looked. */
  async function looksOf(plugin: ReturnType<typeof connected>, runId: string): Promise<string[]> {
    type Status = { pipeline: { status: string; workspaceRoot: string } | null; stageThreads?: { threadId: string; status: string; role: string; stage: string }[] };
    const handled = new Set<string>();
    for (let step = 0; step < 8; step += 1) {
      let found: { status: Status; next: NonNullable<Status["stageThreads"]>[number] | undefined } | undefined;
      await vi.waitFor(async () => {
        const status = await plugin.tool("graph_orchestrator_handoff_status", { runId }, "thr") as unknown as Status;
        const next = status.stageThreads?.find((thread) => thread.status === "running" && thread.role !== "host" && !handled.has(thread.threadId));
        if (next === undefined && (status.pipeline === null || status.pipeline.status === "running")) throw new Error("the run is still on its way");
        found = { status, next };
      }, { timeout: 20_000, interval: 20 });
      const { status, next } = found!;
      if (next === undefined) break;
      handled.add(next.threadId);
      const points = [{ number: "main.1", answer: "met", proof: "seen" }];
      const isReview = next.stage === "review_fanout";
      if (!isReview) {
        mkdirSync(path.join(status.pipeline!.workspaceRoot, "src"), { recursive: true });
        writeFileSync(path.join(status.pipeline!.workspaceRoot, "src", "sum.ts"), "export const sum = " + String(step) + ";\n");
      }
      const form = isReview
        ? { status: "fail", summary: "Looked.", points, findings: [{ problem: "src/sum.ts:1 wrong sum " + String(step), scenario: "A sum is shown.", effect: "ordinary_use" }] }
        : { status: "pass", summary: "Done.", points, reproduction: { result: "no_check", instead: "Seen." }, prevention: { stage: "structure", how: "Typed." } };
      expect(await plugin.tool("graph_orchestrator_submit_result", form, next.threadId)).toMatchObject({ ok: true });
      await plugin.endChat(next.threadId);
    }
    return plugin.asked.flatMap(({ method, input }) => {
      const look = input as { startCommit: string | null; changedBaseCommit?: string };
      if (method !== "inspectProjectChecks" || look.startCommit === null) return [];
      return [look.changedBaseCommit === undefined ? "whole" : /^[a-f0-9]{40}$/.test(look.changedBaseCommit) ? "changed" : look.changedBaseCommit];
    });
  }

  it("is at what changed in the first two rounds of a part of a plan, and at everything after them", async () => {
    const plugin = connected();
    const build = (partId: string, dependsOn: string[] = []) => ({
      partId, title: "Part " + partId, kind: "build", task: "Repair the sum in src/sum.ts.", doneWhen: ["it works"], dependsOn, routeKind: "fix",
    });
    await plugin.tool("graph_orchestrator_plan_start", { planId: PLAN, projectId: "P", title: "Shop", ownerWords: "I want a shop.", parts: [build("cart"), build("pay", ["cart"])] }, "thr");
    // The first look at the start of the run only asks what the project declares.
    expect(await looksOf(plugin, PLAN + "-cart-1")).toEqual(["whole", "changed", "whole", "changed", "whole", "whole"]);
  }, 60_000);

  it("is at everything in a run that stands by itself", async () => {
    const plugin = connected();
    expect(await plugin.rpc("handoffStartPipeline", {
      runId: "alone", projectId: "P", routeKind: "fix", workType: "backend", title: "Repair", goal: "Repair the sum in src/sum.ts.", parentThreadId: "thr",
    })).toMatchObject({ ok: true });
    const looks = await looksOf(plugin, "alone");
    expect(looks.length).toBeGreaterThanOrEqual(3);
    expect(looks).not.toContain("changed");
  }, 60_000);
});

describe("a coder's form while the quick checks run", () => {
  type Check = NonNullable<HandoffDriverServiceDeps["runFastCoderSelfCheck"]>;
  const PASSES = { ok: true, tree: null, blockers: [] as string[] };
  const BROKEN = { ok: false, tree: null, blockers: ["lint failed (exit 1): unused name"] };
  async function coding(check: Check) {
    const env = driver({ runFastCoderSelfCheck: check });
    await env.start();
    const threadId = env.chat("wave_exec:w0:main");
    return { env, threadId, hand: () => env.driver.submitStageResultAsync(threadId, complete(env.repo, threadId, { status: "pass", summary: "Done." })) };
  }

  it("is taken when they pass", async () => {
    const { env, threadId, hand } = await coding(async () => PASSES);
    expect(await hand()).toMatchObject({ ok: true });
    expect(env.repo.readStageResult(threadId).result).toMatchObject({ status: "pass" });
  });

  it("is refused when one fails, and the form taken before counts no longer", async () => {
    let answer = PASSES;
    const { env, threadId, hand } = await coding(async () => answer);
    expect(await hand()).toMatchObject({ ok: true });
    answer = BROKEN;
    const refused = await hand();
    expect(refused).toMatchObject({ ok: false });
    expect(refused.message).toContain("unused name");
    expect(env.repo.readStageResult(threadId).result).toBeNull();
  });

  it("is not stored for other work the chat got meanwhile", async () => {
    let move: () => void = () => undefined;
    const { env, threadId, hand } = await coding(async () => { move(); return PASSES; });
    move = () => {
      env.repo.completeStageThread({ threadId, status: "completed", verdict: "pass" });
      env.repo.handChatOver(threadId, { pipelineId: env.pipeline().pipelineId, stage: "fixer", stageKey: "fixer:r1", threadId, role: "coder", modelRole: "coder" });
    };
    expect(await hand()).toMatchObject({ ok: false });
    expect(env.repo.findStageThreadByThreadId(threadId)).toMatchObject({ stageKey: "fixer:r1", status: "running" });
    expect(env.repo.readStageResult(threadId).result).toBeNull();
  });

  it("is checked once when it is sent twice at a time", async () => {
    let release: () => void = () => undefined;
    const check = vi.fn<Check>(() => new Promise((resolve) => { release = () => resolve(PASSES); }));
    const { hand } = await coding(check);
    const first = hand();
    const second = await hand();
    expect(second).toMatchObject({ ok: false });
    expect(second.message).toContain("still being checked");
    release();
    expect(await first).toMatchObject({ ok: true });
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("is refused when workspace files change while the quick checks run, and clears any earlier accepted form", async () => {
    let answer: Awaited<ReturnType<Check>> = { ok: true, tree: "a".repeat(40), afterTree: "a".repeat(40), blockers: [] };
    const { env, threadId, hand } = await coding(async () => answer);
    expect(await hand()).toMatchObject({ ok: true });
    expect(env.repo.readStageResult(threadId).result).toMatchObject({ status: "pass" });

    answer = { ok: true, tree: "a".repeat(40), afterTree: "b".repeat(40), blockers: [] };
    const refused = await hand();
    expect(refused).toMatchObject({ ok: false });
    expect(refused.message).toContain("changed while fast self-check ran");
    expect(env.repo.readStageResult(threadId).result).toBeNull();
  });

  it("snapshots the workspace tree before and after fast checks and skips when a sibling coder shares the copy", async () => {
    const warn = vi.fn();
    let changedFiles: string[] = [];
    let siblingRunning = false;
    const inspectProjectChecks = vi.fn(async () => ({
      checks: [{
        id: "lint", name: "lint", kind: "lint", folder: ".", argv: ["npm", "run", "lint"],
        command: "npm run lint", source: "package.json", mayFailBefore: false, startArgv: null,
      }] as ProjectCheck[],
      problem: null,
    }));
    const runZeroLeakWorker = vi.fn(async () => ({ exitCode: 0, stdoutSnippet: "ok", stderrSnippet: "", timedOut: false }));
    const runFast = createFastCoderSelfCheck({
      listStageThreads: () => [
        { threadId: "thr-1", stage: "wave_exec", stageKey: "wave_exec:w0:K1", status: "running" },
        ...(siblingRunning ? [{ threadId: "thr-2", stage: "wave_exec", stageKey: "wave_exec:w0:K2", status: "running" }] : []),
      ] as never,
      openStartingCode: () => ({
        commit: "0".repeat(40),
        run: async () => ({ exitCode: 0, stdoutSnippet: "", stderrSnippet: "", timedOut: false }),
        close: async () => undefined,
      }),
      inspectProjectChecks: inspectProjectChecks as never,
      runZeroLeakWorker: runZeroLeakWorker as never,
      writeReviewChange: async () => ({ ok: true, change: { tree: "a".repeat(40) } }) as never,
      restoreReviewedFiles: async () => ({ ok: true, files: changedFiles }) as never,
      logger: { scope: "Test", level: "debug", debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });
    const pipeline = handoffPipelineRecordSchema.parse({
      pipelineId: "hp-fast", runId: "run-fast", projectId: "P", environmentId: "env", workspaceRoot: "/copy", hostId: "h",
      parentThreadId: "thr-p", routeKind: "fix", workType: "backend", title: "Fast", goal: "Fix it.", qualityLoopMode: "blockers-only",
      maxFixRounds: 2, autoEscalateFailures: 2, maxParallelWorkers: 3, pilotFirstRequired: false, allowGreenAutoAdvance: true,
      stage: "wave_exec", status: "running", fixRound: 0, currentWaveIndex: 0, waveTasks: [], error: null,
      createdAt: 1, updatedAt: 1, completedAt: null,
      runWorkspace: { mode: "own", sourcePath: "/src", repoRoot: "/src", worktreePath: "/copy", branchName: "fix/fast", baseCommit: "0".repeat(40) },
    });
    const record = { threadId: "thr-1", stage: "wave_exec", stageKey: "wave_exec:w0:K1", status: "running" } as never;

    expect(await runFast({ pipeline, record })).toMatchObject({ ok: true, tree: "a".repeat(40), afterTree: "a".repeat(40) });
    expect(runZeroLeakWorker).toHaveBeenCalledTimes(1);
    changedFiles = ["src/a.ts"];
    const mutated = await runFast({ pipeline, record });
    expect(mutated.tree).toBe("a".repeat(40));
    expect(mutated.afterTree).not.toBe(mutated.tree);
    expect(warn).toHaveBeenCalledWith("selfCheck", expect.stringContaining("[FIX] [FastCoderSelfCheck]"), expect.any(Object));

    siblingRunning = true;
    inspectProjectChecks.mockClear();
    expect(await runFast({ pipeline, record })).toMatchObject({ ok: true, tree: null, summary: "not run" });
    expect(inspectProjectChecks).not.toHaveBeenCalled();
  });

  it("describes CLI continue as a repair round instead of a closing round", async () => {
    let cli: { run(argv: string[], ctx: object): Promise<{ exitCode: number; stdout?: string }> } | null = null;
    registerHandoffCli(
      { cli: { register: (spec: unknown) => { cli = spec as typeof cli; } } } as never,
      {
        handoffDriverService: { pauseOrResume: async () => ({ ok: true, reasonCode: "continued", pipeline: null }) } as never,
        listOpenPlans: () => [],
        autonomyLedgerRepo: { listAcceptedFindings: () => [], forgetAcceptedFinding: () => false },
        coreBridgeService: { beginOperation: () => () => undefined } as never,
        getStatusSnapshot: async () => ({ pluginVersion: "1.24.1", runtimeMode: "hub", connectedHosts: 1 }),
        getConfiguredModelCount: async () => 1,
      },
    );
    const help = await cli!.run(["continue", "--help"], {});
    expect((help.stdout ?? "").toLowerCase()).not.toContain("closing round");
    const out = await cli!.run(["continue", "run-1"], {});
    expect(out.exitCode).toBe(0);
    expect((out.stdout ?? "").toLowerCase()).not.toContain("closing round");
  });
});

describe("a project with code at its setup", () => {
  function connected() {
    const root = temp();
    repositoryWith(root, { "src/sum.ts": "export const sum = 1;\n" });
    const plugin = wholePlugin({ thr: { projectId: "P", folder: root } });
    cleanups.push(plugin.close);
    const setUp = (more: Record<string, unknown> = {}) =>
      plugin.tool("graph_orchestrator_pm_onboard", { projectId: "P", primaryGoal: "Add numbers.", ...more }, "thr") as unknown as Promise<PmOnboardProjectOutput>;
    return { root, plugin, setUp };
  }

  it("is not connected while nothing can check a change", async () => {
    await expect(connected().setUp()).rejects.toThrow("Nothing was written: this project holds code and no automatic check of it can run");
  });

  it("is not set up at all without one: nothing later makes up for it", () => {
    const readiness = { isUnderGit: true, hasCommits: true, isMainBranchOnServer: true, checks: [], notChecked: [] };
    const { steps, reached } = setupProgressOf(passport("P", { productSummary: "Add numbers.", readiness }));
    expect(steps.find(({ id }) => id === "checks")).toMatchObject({ state: "missing", degree: "start" });
    expect(reached).toBeNull();
  });

  it("cannot put that step aside", async () => {
    const { root, plugin } = connected();
    await expect(plugin.rpc("pmPutSetupStepAside", { projectId: "P", workspaceRoot: root, hostId: "host", step: "checks", isAside: true }))
      .rejects.toThrow("Cannot put the checks aside");
  });

  it("is connected with a check the setup names, which is written into the project", async () => {
    const { root, setUp } = connected();
    const checks = { checks: [{ name: "node", folder: ".", command: [process.execPath, "-e", "0"] }] };
    expect(await setUp({ checks })).toMatchObject({ writtenFiles: expect.arrayContaining([".orchestrator/checks.json"]) as string[] });
    expect(JSON.parse(readFileSync(path.join(root, ".orchestrator/checks.json"), "utf8"))).toEqual(checks);
  });
});
