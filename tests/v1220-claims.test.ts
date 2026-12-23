import { readFileSync } from "node:fs";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import type { BigPlan, PlanPart } from "@/src/contracts/big-plan-schemas";
import type { RunPullRequest } from "@/src/contracts/run-workspace-schemas";
import { type HandoffCliDeps, registerHandoffCli } from "@/src/modules/execution-pool/server";
import { driverWithAgents } from "./fixtures/driver";

let close = (): void => undefined;
afterEach(() => close());

const PULL_REQUEST: RunPullRequest = { url: "https://github.com/invented/shop/pull/1", commit: "a".repeat(40), baseBranch: "main", goesLive: false, releasedAt: null };

function setUp() {
  const env = driverWithAgents();
  close = env.close;
  const plans: BigPlan[] = [];
  let command!: { run(argv: string[], ctx: object): Promise<{ exitCode: number; stdout?: string }> };
  registerHandoffCli({ cli: { register: (made: typeof command) => { command = made; } } } as unknown as BbPluginApi,
    { handoffDriverService: env.driver, listOpenPlans: (projectId: string) => plans.filter((plan) => plan.projectId === projectId), coreBridgeService: { beginOperation: () => () => undefined } } as unknown as HandoffCliDeps);
  const run = (runId: string, more: { status?: "completed" | "closed" | "failed" | "paused"; milestone?: string; pullRequest?: RunPullRequest; projectId?: string } = {}): void => {
    const { pipelineId } = env.repo.createPipeline({
      runId, projectId: more.projectId ?? "P", environmentId: null, workspaceRoot: "/work/shop", hostId: "host", parentThreadId: null, routeKind: "fix", workType: "backend", title: "Title of " + runId,
      goal: "A long request. ".repeat(500), qualityLoopMode: "blockers-only", maxFixRounds: 1, autoEscalateFailures: 1, maxParallelWorkers: 1, pilotFirstRequired: false,
      allowGreenAutoAdvance: true, stage: "wave_exec", status: "running", waveTasks: [], ...(more.milestone === undefined ? {} : { milestone: more.milestone }),
    } as Parameters<typeof env.repo.createPipeline>[0]);
    if (more.status !== undefined) env.repo.updatePipelineState({ pipelineId, status: more.status });
    if (more.pullRequest !== undefined) env.repo.savePullRequest(pipelineId, more.pullRequest);
  };
  const cli = async (...argv: string[]): Promise<string> => (await command.run(argv, {})).stdout ?? "";
  return { env, run, cli, plans };
}

describe("which runs claim a step of the plan", () => {
  it("names each of them however old it is, and nothing that claims none", async () => {
    const { env, run, cli } = setUp();
    run("waits", { status: "completed", pullRequest: PULL_REQUEST, milestone: "Shop | cart" });
    run("open", { status: "paused" });
    run("ticked-off", { status: "completed", milestone: "Blog" });
    run("undone", { status: "completed", milestone: "Prices" });
    env.repo.recordRevert("P", "undone", { commit: "b".repeat(40), message: "Revert" });
    run("elsewhere", { projectId: "Q" });
    run("closed", { status: "closed", milestone: "Dropped" });
    for (let later = 0; later < 30; later += 1) run("later-" + String(later), { status: "completed" });
    const said = await cli("claims", "--project", "P");
    expect(said.trimEnd().split("\n")).toEqual([
      "waits | completed, waits for the release by the owner | Title of waits | milestone \"Shop | cart\" | /work/shop",
      "open | paused | Title of open | /work/shop",
      "ticked-off | completed | Title of ticked-off | milestone \"Blog\" | /work/shop",
    ]);
    // The request of a run is thousands of characters, and what reads this has a limit of its own.
    expect(said).not.toContain("A long request");
    expect(await cli("claims", "--project", "nobody")).toBe("Nothing claims a step of the plan.\n");
  });

  it("names what an open plan has still ahead, also while none of its runs is at work", async () => {
    const { cli, plans } = setUp();
    const part = (partId: string, title: string, status: PlanPart["status"]) => ({ partId, title, status, task: "A long task. ".repeat(500) }) as PlanPart;
    plans.push({
      planId: "bookings-20261223", projectId: "P", title: "Bookings", status: "running", workspaceRoot: "/work/shop", ownerWords: "I want bookings. ".repeat(100),
      parts: [part("logo", "Logo", "done"), part("site", "A place for the site", "working"), part("calendar", "Calendar | by day", "waiting"), part("blog", "Blog", "dropped"), part("whole", "The whole product", "waiting")],
    } as BigPlan);
    const said = await cli("claims", "--project", "P");
    expect(said.trimEnd().split("\n")).toEqual([
      "plan bookings-20261223 | running | Bookings | /work/shop",
      "  site | working | A place for the site",
      "  calendar | waiting | Calendar | by day",
      "  whole | waiting | The whole product",
    ]);
    expect(await cli("claims", "--project", "Q")).toBe("Nothing claims a step of the plan.\n");
  });

  it("is what the page about the next step tells agents to call", () => {
    const page = readFileSync("skills/graph-project-setup/references/next-step.md", "utf8");
    expect(page).toContain("`bb graph-orchestrator claims --project <projectId>`");
    expect(page).toContain("waits for the release by the owner");
    expect(page).toContain("a line that begins with `plan`");
    expect(page).not.toContain("graph-orchestrator list");
  });
});

it("a list that is cut says so", async () => {
  const { run, cli } = setUp();
  for (let index = 0; index < 3; index += 1) run("r" + String(index));
  expect(await cli("list", "--limit", "2")).toContain("Only the newest 2 are shown");
  expect(JSON.parse(await cli("list", "--limit", "2", "--json"))).toMatchObject({ isCut: true });
  expect(await cli("list", "--limit", "3")).not.toContain("Only the newest");
  expect(JSON.parse(await cli("list", "--limit", "3", "--json"))).toMatchObject({ isCut: false });
});
