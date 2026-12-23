import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BigPlanStartCallInput } from "@/src/contracts/big-plan-schemas";
import { runWorkspaceSchema } from "@/src/contracts/run-workspace-schemas";
import { LIVE_CHECK_WINDOW_MS } from "@/src/modules/execution-pool";
import { inspectProjectChecksOnHost } from "@/src/modules/execution-pool/server/host";
import { driverWithAgents, RECEIPT } from "./fixtures/driver";
import { sectionAt } from "./fixtures/sections";
import { repositoryWith } from "./support/projects";
import { copyReady } from "./support/ready-copy";
import { wholePlugin } from "./support/whole-plugin";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
function projectWith(files: Record<string, string>): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "go-")));
  cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  copyReady(root, repositoryWith, files);
  return root;
}
const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
const OF_PLAN = { branch: "plan/shop", baseBranch: "main", startCommit: "a".repeat(40) };

/** A run whose judge has only to say yes. */
async function almostDone({ ofPlan, greenNeedsYes = false, removedAt = null, isPlanPaused, duringTheLastStep }: {
  ofPlan?: "part" | "whole"; greenNeedsYes?: boolean; removedAt?: number | null; isPlanPaused?: () => boolean; duringTheLastStep?: (driver: ReturnType<typeof driverWithAgents>["driver"]) => void;
}) {
  let deliveries = 0;
  const env = driverWithAgents({
    ...(isPlanPaused === undefined ? {} : { isPlanPaused }),
    getSettings: async () => ({ slopFreeZones: [], allowGreenAutoAdvance: !greenNeedsYes }),
    prepareRunWorkspace: async () => ({
      kind: "ready",
      runWorkspace: runWorkspaceSchema.parse({
        mode: "own", sourcePath: "/work/project", branchName: "feat/x", baseCommit: "a".repeat(40), startBranch: "plan/shop",
        delivery: { settings: {}, defaultBranch: "main", ofPlan: ofPlan ?? null },
      }),
    }),
    deliverAndCleanup: async () => { deliveries += 1; return { ...RECEIPT, mergedToBase: true }; },
    readLivePage: async () => ({ result: "absent", status: 200, detail: "invented" }),
  });
  cleanups.push(env.close);
  await env.driver.startPipeline({
    runId: "run-invented", projectId: "proj", routeKind: "feature", workType: "backend", title: "Invented run", goal: "Build the price page.", workspaceRoot: "/work/project", hostId: "host",
    waveTasks: [{ nodeId: "K1", title: "K1", prompt: "Do it", waveIndex: 0, ownsPaths: ["src/a.ts"], dependsOn: [], live: { look: "Open it.", page: { url: "https://shop.invalid", expect: "990" } } }],
  }, ofPlan === undefined ? undefined : { ...OF_PLAN, isWhole: ofPlan === "whole" });
  const { pipelineId } = env.pipeline();
  env.db.prepare("DELETE FROM handoff_stage_threads WHERE pipeline_id = ?").run(pipelineId);
  env.repo.insertStageThreadSync({ pipelineId, stage: "merge_judge", stageKey: "merge_judge:r0", threadId: "thr-judge", role: "critic", modelRole: "merge-judge" });
  env.repo.insertStageThreadSync({ pipelineId, stage: "stage0_verify", stageKey: "stage0_verify:r0", threadId: "host-checks", role: "host", modelRole: "checks" });
  env.repo.completeStageThread({ threadId: "host-checks", status: "completed", verdict: "pass", summary: "STAGE0 check=test exit=0" });
  env.repo.updatePipelineState({ pipelineId, stage: "merge_judge" });
  if (removedAt !== null) env.db.prepare("UPDATE handoff_pipelines SET run_workspace_json = json_set(run_workspace_json, '$.removedAt', ?)").run(removedAt);
  const lastStep = env.handIn("merge_judge:r0", { lane: "green" });
  duringTheLastStep?.(env.driver);
  await lastStep;
  return { env, deliveries: () => deliveries };
}

describe("a run of a big plan", () => {
  it.each([["part", "completed"], ["whole", "awaiting_human"], [undefined, "awaiting_human"]] as const)(
    "waits for the yes of the owner only when something goes out: %s", async (ofPlan, status) => {
      const { env } = await almostDone({ ...(ofPlan === undefined ? {} : { ofPlan }), greenNeedsYes: true });
      expect(env.pipeline().status).toBe(status);
    });

  it("asks nothing any more once it is delivered, and keeps where the work went", async () => {
    const { env } = await almostDone({ ofPlan: "whole", greenNeedsYes: true });
    expect(env.pipeline().ownerNeed).toContain("approval");
    await env.driver.pauseOrResume({ runId: "run-invented", action: "advance" });
    expect(env.pipeline()).toMatchObject({ status: "completed", ownerNeed: null, humanStopReason: null, outcome: expect.stringContaining(RECEIPT.summary) });
    const { env: part } = await almostDone({ ofPlan: "part" });
    expect(part.pipeline().outcome ?? "").not.toContain(RECEIPT.summary);
  });

  it.each(["the run", "its plan"])("delivers nothing when %s was paused while its last step was under way, and does so once it goes on", async (paused) => {
    let isPaused = paused === "its plan";
    let answer: Promise<unknown> = Promise.resolve();
    const { env, deliveries } = await almostDone({
      ofPlan: "whole", isPlanPaused: () => isPaused,
      ...(isPaused ? {} : { duringTheLastStep: (driver) => { answer = driver.pauseOrResume({ runId: "run-invented", action: "pause" }); } }),
    });
    expect([env.pipeline().status, deliveries()]).toEqual(["paused", 0]);
    expect(await answer).toEqual(isPaused ? undefined : expect.objectContaining({ ok: true }));
    isPaused = false;
    await env.driver.pauseOrResume({ runId: "run-invented", action: "resume" });
    expect([env.pipeline().status, deliveries()]).toEqual(["completed", 1]);
  });

  it("looks for a part on no live page: it goes online with the whole", async () => {
    const { env } = await almostDone({ ofPlan: "part" });
    env.pass(LIVE_CHECK_WINDOW_MS);
    await env.driver.reconcileRunningPipelines();
    expect(env.pipeline().liveChecks ?? []).toEqual([]);
    expect(env.ledger.getTrackRecord(sectionAt("/work/project", "proj"), "backend", env.pipeline().riskTier!)?.cleanStreak).toBe(1);
    const { env: alone } = await almostDone({});
    expect(alone.pipeline().liveChecks).toHaveLength(1);
  });
});

it.each(["part", "whole"] as const)("a run that failed is repeated by its plan, not beside it: %s", async (ofPlan) => {
  const { env } = await almostDone({ ofPlan, greenNeedsYes: true });
  env.repo.updatePipelineState({ pipelineId: env.pipeline().pipelineId, stage: "failed", status: "failed", failedStage: "merge_judge", error: "it broke", humanStopReason: null, ownerNeed: null } as never);
  expect(await env.driver.pauseOrResume({ runId: "run-invented", action: "retry" })).toMatchObject({ ok: false, reasonCode: "belongs_to_plan" });
});

it.each([[undefined, "thr-owner"], ["thr-plan", "thr-plan"], [null, undefined]] as const)("agents stand under one chat, that of the run or of its plan: %s", async (chatOfPlan, above) => {
  const env = driverWithAgents(chatOfPlan === undefined ? {} : { chatOfPlan: () => chatOfPlan });
  cleanups.push(env.close);
  await env.start(chatOfPlan === undefined ? {} : { parentThreadId: undefined });
  expect([...env.chatsAbove]).toEqual([above]);
  // The plan speaks for its runs. What each of them has to say would be told twice.
  if (chatOfPlan !== undefined) expect(env.notices).toEqual([]);
});

it("a run that was delivered just before the hub stopped is not delivered a second time", async () => {
  const { env, deliveries } = await almostDone({ removedAt: 5 });
  expect([env.pipeline().status, deliveries()]).toEqual(["completed", 0]);
});

it("the last run of a plan runs the checks of every folder, also of those it did not touch", async () => {
  const check = (name: string, folder: string) => ({ [folder + "/package.json"]: JSON.stringify({ name, scripts: { test: process.execPath + " -e 0" } }) });
  const root = projectWith({ ...check("app", "app"), ...check("shared", "shared") });
  const startCommit = git(root, "rev-parse", "HEAD");
  writeFileSync(join(root, "shared", "v.js"), "1\n");
  const look = async (everyFolder: boolean) => {
    const { checks, elsewhere, notChecked } = await inspectProjectChecksOnHost({ workspacePath: root, startCommit, everyFolder });
    return { looked: [...checks, ...notChecked].map(({ folder }) => folder).sort(), elsewhere };
  };
  expect(await look(false)).toMatchObject({ looked: ["shared"] });
  expect(await look(true)).toEqual({ looked: ["app", "shared"], elsewhere: [] });
});

it("an agent starts a plan in the hub as it is shipped, and its branch begins at the main one", async () => {
  const root = projectWith({ "a.txt": "one\n" });
  const plugin = wholePlugin({ thr: { projectId: "P", folder: root } });
  cleanups.push(() => plugin.close());
  const build = (partId: string, dependsOn: string[] = []) => ({ partId, title: "Part " + partId, kind: "build" as const, task: "Build " + partId + ".", doneWhen: ["it works"], dependsOn });
  const input: BigPlanStartCallInput = { planId: "shop-20261223", projectId: "P", title: "Магазин", ownerWords: "I want a shop.", parts: [build("cart"), build("pay", ["cart"])] };
  expect(await plugin.tool("graph_orchestrator_plan_start", input, "thr")).toMatchObject({ ok: true, plan: { status: "running", branch: "plan/shop-20261223" } });
  expect(git(root, "rev-parse", "plan/shop-20261223")).toBe(git(root, "rev-parse", "main"));
  // Whoever chooses the next step in another chat hears of all of it, and of nothing once the plan is closed.
  const claimed = async () => (await plugin.cli("claims", "--project", "P")).split("\n").filter((line) => /^(plan|  )/.test(line)).map((line) => line.trim().split(" | ")[0]);
  expect(await claimed()).toEqual(["plan shop-20261223", "cart", "pay", "whole"]);
  await plugin.tool("graph_orchestrator_plan_change", { planId: "shop-20261223", action: "close" }, "thr");
  expect(await claimed()).toEqual([]);
});
