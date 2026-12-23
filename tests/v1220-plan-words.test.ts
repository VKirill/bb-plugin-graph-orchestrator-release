import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { bigPlanChangeInputSchema, type PlanPart } from "@/src/contracts/big-plan-schemas";
import { nextSteps, type RunState } from "@/src/modules/big-plan";
import { planForList } from "@/src/modules/execution-pool";
import {
  bigPlanOfRun, howFar, needsOfOwner, partsAtWork, planRefusal, plansOfPlace, stateOfPart, timeInWords,
} from "@/src/modules/big-plan/ui";
import { answerProblem } from "@/src/modules/pm-room/ui";
import { bigPlan, inPlan, planPart } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

it("counts what is done, and a part that was left out no longer", () => {
  const parts = (...statuses: PlanPart["status"][]) => ({ parts: statuses.map((status, index) => planPart("P" + String(index), { status })) });
  expect(howFar(parts("done", "working", "waiting"))).toBe("1 из 3");
  expect(howFar(parts("done", "dropped", "done"))).toBe("2 из 2");
});

it.each([
  ["running", 20_000, "Идёт 1 мин"],
  ["running", 59 * MINUTE, "Идёт 59 мин"],
  ["running", 5 * HOUR + 20 * MINUTE, "Идёт 5 ч 20 мин"],
  ["running", 12 * HOUR, "Идёт 12 ч"],
  // The clock of the hub may be ahead of the one of the phone.
  ["running", -MINUTE, "Идёт 1 мин"],
  ["paused", 51 * HOUR, "Начат 2 дня 3 ч назад"],
  ["completed", 900 * HOUR, "Занял 14 ч"],
  ["closed", 900 * HOUR, "Закрыт через 14 ч после начала"],
] as const)("a plan that is %s after %i ms says: %s", (status, passed, words) => {
  const plan = { status, createdAt: 1000, updatedAt: 1000, endedAt: status === "completed" || status === "closed" ? 1000 + 14 * HOUR : null };
  expect(timeInWords(plan, 1000 + passed)).toBe(words);
});

describe("a part", () => {
  it.each([
    [{ status: "waiting" }, "running", "впереди"],
    [{ status: "working" }, "running", "в работе"],
    [{ status: "working", kind: "outside", waitsFor: "agent" }, "running", "делает агент в чате"],
    [{ status: "working", kind: "owner", waitsFor: "owner" }, "running", "нужно от вас"],
    [{ status: "stuck", waitsFor: "agent" }, "running", "застряло, разбирается агент"],
    [{ status: "stuck", waitsFor: "owner" }, "paused", "нужно от вас"],
    [{ status: "done" }, "closed", "сделано"],
    [{ status: "dropped" }, "completed", "решили не делать"],
    [{ status: "working" }, "paused", "на паузе"],
    // A plan that was closed leaves what was at work written down as it was.
    [{ status: "working" }, "closed", "не сделано"],
    [{ status: "stuck", waitsFor: "owner" }, "closed", "не сделано"],
  ] as const)("%o of a plan that is %s: %s", (part, status, words) => {
    expect(stateOfPart(planPart("P1", part), { status }).words).toBe(words);
  });

  it("that waits for the owner is asked of the owner and is not called at work, and a closed plan asks nothing", () => {
    const parts = [
      planPart("done", { status: "done" }), planPart("build", { status: "working" }), planPart("stuck", { status: "stuck", waitsFor: "agent" }),
      planPart("pay", { kind: "owner", status: "working", waitsFor: "owner" }), planPart("later"),
    ];
    const names = (status: "running" | "closed") => [
      partsAtWork(bigPlan({ status, parts })).map(({ partId }) => partId), needsOfOwner(bigPlan({ status, parts })).map(({ part }) => part.partId),
    ];
    expect(names("running")).toEqual([["build", "stuck"], ["pay"]]);
    expect(names("closed")).toEqual([[], []]);
  });
});

describe("what the owner is asked for", () => {
  it("say the same from a list as from the plan itself", () => {
    const parts = (["build", "outside", "owner"] as const).flatMap((kind) => [null, "needs_yes", "Blue or green?"].map((note, index) =>
      planPart(kind + String(index), { kind, note, status: "working", waitsFor: "owner", task: "Point the domain at the server " + kind + String(index) })));
    const plan = bigPlan({ status: "running", parts });
    const said = (of: typeof plan) => needsOfOwner(of).map(({ part, kind, says, details }) => [part.partId, kind, says, details]);
    expect(said(planForList(plan))).toEqual(said(plan));
    expect(said(plan)).toHaveLength(9);
  });

  const needOf = (part: Partial<PlanPart>) => needsOfOwner(bigPlan({ parts: [planPart("P1", { waitsFor: "owner", ...part })] }))[0]!;

  it("is the task of a part only a person can do, and the question of a run", () => {
    expect(needOf({ kind: "owner", status: "working", task: "Оплатите домен.\nПришлите адрес." })).toMatchObject({ kind: "do", says: "Оплатите домен.\nПришлите адрес.", details: null });
    expect(needOf({ status: "stuck", note: "Какая валюта?" })).toMatchObject({ kind: "answer", says: "Какая валюта?", details: null });
    // Its task was written for an agent, so the owner reads something else first.
    expect(needOf({ kind: "outside", status: "working", task: "Point the domain at the server." })).toMatchObject({ kind: "do", details: "Point the domain at the server." });
  });

  const run = (extra: Partial<RunState>): RunState => ({ status: "awaiting_human", humanStopReason: null, ownerNeed: null, needsYes: false, updatedAt: 0, canContinue: false, leftOut: null, ...extra });
  it.each([
    ["was closed", run({ status: "closed" }), "again"],
    ["failed", run({ status: "failed" }), "again"],
    ["cannot be repaired", run({ humanStopReason: "no_progress" }), "again"],
    ["left cards out", run({ status: "completed", leftOut: "C2 Refunds" }), "do"],
    ["has lost its machine", run({ humanStopReason: "infrastructure_offline" }), "do"],
    ["waits for the yes", run({ humanStopReason: "owner_input", ownerNeed: "Owner approval is required", needsYes: true }), "approve"],
  ])("is Russian also when the program wrote it: a run that %s", (_name, state, kind) => {
    const working = planPart("P1", { status: "working", runId: "shop-p1-2", attempts: 2 });
    const [step] = nextSteps(bigPlan({ parts: [working] }), new Map([["shop-p1-2", state]]), 10 * HOUR);
    if (step?.type !== "part") throw new Error("the conductor did not stop the part");
    const need = needOf({ ...step.change, waitsFor: "owner" });
    // A part whose run is over must not be called finished by a button: the next parts would build on what is not there.
    expect(need.kind).toBe(kind);
    expect(need.says).not.toMatch(/[A-Za-z]{2,}/);
  });

  it("keeps the reason of a refused start in reach without calling it a question", () => {
    expect(needOf({ status: "stuck", note: "Its run did not start: The folder is gone." })).toMatchObject({ kind: "again", details: "The folder is gone." });
  });
});

it.each([
  ["a part goes into the branch of its plan", "part", "main", "plan/shop", "shop"],
  ["the last run begins there and goes to the main branch", "whole", "plan/shop", "main", "shop"],
  ["a part of another plan", "part", "main", "plan/shop-app", "shop-app"],
  ["a run by itself that was told to begin at the branch of a plan", null, "plan/shop", "main", null],
] as const)("a run belongs to a plan by what is written in it: %s", (_name, ofPlan, startBranch, baseBranch, planId) => {
  const plans = [bigPlan({ planId: "shop" }), bigPlan({ planId: "shop-app" })];
  const { runWorkspace } = inPlan("any");
  const delivery = { ...runWorkspace!.delivery!, ofPlan, settings: { ...runWorkspace!.delivery!.settings, baseBranch } };
  expect(bigPlanOfRun({ runWorkspace: { ...runWorkspace!, startBranch, delivery } }, plans)?.planId ?? null).toBe(planId);
  // Text runs, runs outside git and those of earlier versions have none.
  expect(bigPlanOfRun({ runWorkspace: null }, plans)).toBeNull();
});

it("a section shows its own plans, and a chat the one it began", () => {
  const plans = [
    bigPlan({ planId: "here", parentThreadId: "other" }), bigPlan({ planId: "begun-here", workspaceRoot: "/work/blog" }),
    bigPlan({ planId: "other-section", parentThreadId: "other", workspaceRoot: "/work/blog" }), bigPlan({ planId: "other-machine", parentThreadId: null, hostId: "laptop" }),
  ];
  const seen = (place: Parameters<typeof plansOfPlace>[1]) => plansOfPlace(plans, place).map(({ planId }) => planId);
  expect(seen({ threadId: "A", workspaceRoot: "/work/P", hostId: "host-P" })).toEqual(["here", "begun-here"]);
  // Before the folder is known, and on the page of a new chat: a plan without a chat is not the plan of every screen without one.
  expect(seen({ threadId: "A", workspaceRoot: null, hostId: null })).toEqual(["begun-here"]);
  expect(seen({ threadId: null, workspaceRoot: null, hostId: null })).toEqual([]);
});

it("every refusal the buttons of the owner can meet has Russian words", () => {
  const source = readFileSync("src/modules/big-plan/server/services/big-plan-service.ts", "utf8");
  const [, ofButtons = ""] = source.split("async function closeRunsOf");
  const codes = [...ofButtons.matchAll(/refused\("(\w+)"/g)].map(([, code]) => code!);
  // The last one is put together from two halves, so both of its forms are named below.
  const notMet = ["plan_of_another_project", "parts_missing", "parts_do_not_fit", "whole_stays", "plan_not_"];
  const met = [...codes.filter((code) => !notMet.includes(code)), "plan_not_running", "plan_not_paused", "operator_caller_forbidden"];
  expect(new Set(met).size).toBeGreaterThan(8);
  expect(met.map((reasonCode) => planRefusal({ reasonCode, message: "English" })).filter((words) => /[A-Za-z]{2,}/.test(words))).toEqual([]);
});

it("the longest text the form lets through is taken by the hub", () => {
  const report = (note: string) => bigPlanChangeInputSchema.safeParse({ planId: "shop", action: "report", partId: "P1", note }).success;
  expect([answerProblem("я".repeat(4000)), report("я".repeat(4000))]).toEqual([null, true]);
  expect([answerProblem("я".repeat(4001)) === null, report("я".repeat(4001))]).toEqual([false, false]);
});
