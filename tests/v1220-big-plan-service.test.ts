import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BigPlanStartCallInput } from "@/src/contracts/big-plan-schemas";
import { bigPlanChangeInputSchema, WHOLE_PRODUCT } from "@/src/contracts/big-plan-schemas";
import type { HandoffPauseOrResumeCallInput, HandoffPipelineRecord, HandoffStartPipelineCallInput } from "@/src/contracts/handoff-schemas";
import { handoffStartPipelineInputSchema } from "@/src/contracts/handoff-schemas";
import { pmGetProjectPassportInputSchema } from "@/src/contracts/pm-schemas";
import { BIG_PLAN_MIGRATION_STATEMENTS, type BigPlanServiceDeps, createBigPlanRpcHandlers, createBigPlanService, createBigPlanSqliteRepo, type OfPlan, registerBigPlanTools } from "@/src/modules/big-plan/server";
import { pipeline } from "./fixtures/app-sdk";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length > 0) cleanups.pop()?.(); });
const HOUR = 3_600_000;

const PLAN: BigPlanStartCallInput = {
  planId: "shop-1", projectId: "p", threadId: "thr", title: "Магазин тортов", ownerWords: "I want a shop. The key is sk-ant-api03-" + "a".repeat(40),
  parts: [
    { partId: "cart", title: "Корзина", kind: "build", task: "Build the cart.", doneWhen: ["a cake can be added"] },
    { partId: "pay", title: "Оплата", kind: "build", task: "Build the payment.", doneWhen: ["a cake can be paid"], dependsOn: ["cart", "key"] },
    { partId: "key", title: "Ключ оплаты", kind: "owner", task: "Откройте кабинет и создайте ключ." },
    { partId: "site", title: "Сервер", kind: "outside", task: "Prepare the server.", doneWhen: ["it answers"] },
  ],
};

/** What the driver writes down of a run that belongs to a plan. */
const placeOf = ({ branch, isWhole, baseBranch }: OfPlan): Partial<HandoffPipelineRecord> => ({
  runWorkspace: { mode: "own", startBranch: branch, delivery: { ofPlan: isWhole ? "whole" : "part", settings: { baseBranch: isWhole ? baseBranch : branch } } } as never,
});

function setUp(extra: Partial<BigPlanServiceDeps> = {}) {
  const db = new Database(":memory:");
  cleanups.push(() => db.close());
  for (const statement of BIG_PLAN_MIGRATION_STATEMENTS) db.exec(statement);
  const repo = createBigPlanSqliteRepo({ storage: { database: () => db } } as never);
  const clock = { now: 1_700_000_000_000 };
  const runs = new Map<string, HandoffPipelineRecord>();
  const started: { input: HandoffStartPipelineCallInput; ofPlan: OfPlan }[] = [];
  const changed: HandoffPauseOrResumeCallInput[] = [];
  const told: { title: string; body: string }[] = [];
  const setRun = (runId: string, state: Partial<HandoffPipelineRecord>): void => {
    runs.set(runId, pipeline({ runId, ownerNeed: null, humanStopReason: null, updatedAt: clock.now, ...runs.get(runId), ...state }));
  };
  /** The next starts are refused with these, the last one first. */
  const refusals: string[] = [];
  const deps: BigPlanServiceDeps = {
    repo, nowFn: () => clock.now, publish: () => undefined,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    startRun: async (input, ofPlan) => {
      // What the driver would refuse has to fail here too.
      handoffStartPipelineInputSchema.parse(input);
      const refusal = refusals.pop();
      if (refusal !== undefined) return { ok: false, reasonCode: refusal, pipeline: null };
      if (runs.has(input.runId)) return { ok: false, reasonCode: "pipeline_already_exists", pipeline: runs.get(input.runId)! };
      started.push({ input, ofPlan });
      setRun(input.runId, { status: "running", ...placeOf(ofPlan) });
      return { ok: true, reasonCode: "started", pipeline: runs.get(input.runId)! };
    },
    readRun: (runId) => runs.get(runId) ?? null,
    changeRun: async (input) => {
      changed.push(input);
      setRun(input.runId, { status: ({ pause: "paused", resume: "running", continue: "running", close: "closed", advance: "completed", retry: "running" } as const)[input.action] });
      return { ok: true, reasonCode: input.action, pipeline: runs.get(input.runId)! };
    },
    findPlace: async (input) => {
      // The passport takes nothing it does not know.
      pmGetProjectPassportInputSchema.parse(input);
      return { workspaceRoot: "/w", hostId: "h" };
    },
    openBranch: async () => ({ baseBranch: "main", startCommit: "a".repeat(40) }),
    needsYes: ({ ownerNeed }) => ownerNeed === "Yes?", onlyDeliveryIsLeft: ({ ownerNeed }) => ownerNeed === "Yes?" || ownerNeed === "Unblock the way.", leftOutOf: ({ setAside }) => (setAside === undefined || setAside === null || setAside.length === 0 ? null : "C2 Refunds"),
    tellChat: async (message) => { told.push(message); return true; },
    ...extra,
  };
  const service = createBigPlanService(deps);
  /** Lets everything that was set off come to rest. */
  const rest = async (): Promise<void> => { await service.sweep(); };
  const partOf = (partId: string) => service.get("shop-1")!.parts.find((part) => part.partId === partId)!;
  const end = async (runId: string, state: Partial<HandoffPipelineRecord> = { status: "completed" }): Promise<void> => {
    clock.now += 60_000;
    setRun(runId, state);
    service.onRunChanged(runId);
    await rest();
  };
  return { service, deps, repo, clock, runs, setRun, started, refusals, changed, told, rest, partOf, end, db };
}

describe("a big plan", () => {
  it("goes from the first part to the finished product with one answer of the owner and one report of the agent", async () => {
    const env = setUp();
    const answer = await env.service.start(PLAN);
    expect(answer).toMatchObject({ ok: true, previewDirective: "::graph-plan{id=\"shop-1\"}" });
    expect(answer.plan!.ownerWords).not.toContain("sk-ant");
    await env.rest();
    expect(env.started.map(({ input, ofPlan }) => [input.runId, ofPlan.branch, ofPlan.isWhole])).toEqual([["shop-1-cart-1", "plan/shop-1", false]]);
    expect(env.told.map(({ title }) => title)).toEqual(["Part site of Магазин тортов: Сервер", "Магазин тортов needs the owner"]);
    expect(env.told[1]!.body).toContain("Откройте кабинет и создайте ключ.");

    await env.end("shop-1-cart-1");
    // Its ground is not there yet, so the payment waits for the key and nothing is started.
    expect(env.started).toHaveLength(1);
    expect(await env.service.change({ planId: "shop-1", action: "report", partId: "key", note: "It is in the catalog as PAY_KEY" })).toMatchObject({ ok: true });
    await env.rest();
    expect(env.started.at(-1)!.input.runId).toBe("shop-1-pay-1");
    await env.end("shop-1-pay-1", { status: "completed", outcome: "the running product needs these new settings: PAY_KEY" });
    expect(await env.service.change({ planId: "shop-1", action: "report", partId: "site", note: "https://shop.example" })).toMatchObject({ ok: true });
    await env.rest();
    expect(env.started.at(-1)).toMatchObject({ input: { runId: "shop-1-whole-1", ownerWords: env.service.get("shop-1")!.ownerWords }, ofPlan: { isWhole: true } });
    await env.end("shop-1-whole-1", { status: "completed", outcome: "merged into main and pushed" });
    expect(env.service.get("shop-1")).toMatchObject({ status: "completed", endedAt: env.clock.now });
    expect(env.told.at(-1)!.title).toBe("Магазин тортов is finished");
    // The runs of a plan have no chat, so what they say at their end is told here or never.
    expect(env.told.at(-1)!.body).toMatch(/What came of it: merged into main and pushed[^]*- pay Оплата: the running product needs these new settings: PAY_KEY/);
    expect(env.told).toHaveLength(3);
    // The code of the payment has to use what was reported.
    expect(env.started.map(({ input }) => input.goal.includes("It is in the catalog as PAY_KEY"))).toEqual([false, true, true]);
  });

  it("loses nothing when the hub stops: the same run is asked for again, and no run begins twice", async () => {
    let isStopped = true;
    const asked: string[] = [];
    const env = setUp({ startRun: async ({ runId }) => {
      asked.push(runId);
      if (isStopped) return new Promise(() => undefined);
      return { ok: true, reasonCode: "started", pipeline: null };
    } });
    await env.service.start(PLAN);
    await vi.waitFor(() => expect(asked).toEqual(["shop-1-cart-1"]));
    isStopped = false;
    const after = setUp({ repo: env.repo, startRun: async ({ runId }) => { asked.push(runId); return { ok: true, reasonCode: "started", pipeline: null }; } });
    after.clock.now += 5 * 60_000;
    await after.rest();
    expect(asked).toEqual(["shop-1-cart-1", "shop-1-cart-1"]);
    expect(after.partOf("cart")).toMatchObject({ status: "working", attempts: 1 });
  });

  it("answers the question of a run through the agent, without the owner", async () => {
    const env = setUp();
    await env.service.start(PLAN);
    await env.rest();
    await env.end("shop-1-cart-1", { status: "awaiting_human", humanStopReason: "owner_input", ownerNeed: "Blue or green?" });
    expect(env.partOf("cart")).toMatchObject({ status: "stuck", waitsFor: "agent", note: "Blue or green?" });
    expect(env.told.at(-1)!.body).toContain("Its run asks: Blue or green?");
    expect(await env.service.change({ planId: "shop-1", action: "report", partId: "cart", note: "Green, as on the old site." })).toMatchObject({ ok: true, reasonCode: "answered" });
    expect(env.changed).toEqual([{ runId: "shop-1-cart-1", action: "continue", answer: "Green, as on the old site." }]);
    expect(env.partOf("cart")).toMatchObject({ status: "working", waitsFor: null, note: null });
  });

  it("tells the agent why a run did not start, and begins again with a task put differently", async () => {
    const env = setUp();
    env.refusals.push("route_needs_file_cards");
    await env.service.start(PLAN);
    await env.rest();
    expect(env.partOf("cart")).toMatchObject({ status: "stuck", waitsFor: "agent", note: "Its run did not start: route_needs_file_cards" });
    expect(await env.service.change({ planId: "shop-1", action: "again", partId: "cart", task: "Build only the list." })).toMatchObject({ ok: true });
    await env.rest();
    expect(env.started[0]!.input).toMatchObject({ runId: "shop-1-cart-2", goal: expect.stringContaining("Build only the list.") });
  });

  it("waits for a machine that is away and begins by itself when it is back; after an hour it says so", async () => {
    const env = setUp();
    env.refusals.push("machine_unavailable", "machine_unavailable");
    await env.service.start(PLAN);
    await env.rest();
    expect(env.partOf("cart")).toMatchObject({ status: "working", waitsFor: null, attempts: 1, note: "Its run did not start: machine_unavailable" });
    env.clock.now += 3 * 60_000;
    await env.rest();
    env.clock.now += 3 * 60_000;
    await env.rest();
    expect(env.started.map(({ input }) => input.runId)).toEqual(["shop-1-cart-1"]);
    expect(env.partOf("cart")).toMatchObject({ status: "working", note: null });

    const away = setUp({ startRun: async () => ({ ok: false, reasonCode: "machine_unavailable", message: "It did not answer.", pipeline: null }) });
    await away.service.start(PLAN);
    for (let minutes = 0; minutes <= 64; minutes += 4) { await away.rest(); away.clock.now += 4 * 60_000; }
    expect(away.partOf("cart")).toMatchObject({ status: "stuck", waitsFor: "agent", note: "Its run did not start: It did not answer." });
  });

  describe("never calls a part done whose code is not in the plan", () => {
    const report = (env: ReturnType<typeof setUp>, note?: string) => env.service.change({ planId: "shop-1", action: "report", partId: "cart", ...(note === undefined ? {} : { note }) });
    const begun = async () => {
      const env = setUp();
      await env.service.start(PLAN);
      await env.service.change({ planId: "shop-1", action: "report", partId: "key" });
      await env.rest();
      return env;
    };

    it.each<[string, (env: ReturnType<typeof setUp>) => Promise<void>, string]>([
      ["was closed", async (env) => env.end("shop-1-cart-1", { status: "closed" }), "shop-1-cart-2"],
      ["failed twice", async (env) => { await env.end("shop-1-cart-1", { status: "failed" }); await env.end("shop-1-cart-2", { status: "failed" }); }, "shop-1-cart-3"],
    ])("reported although its run %s, it begins again", async (_name, breakIt, nextRun) => {
      const env = await begun();
      await breakIt(env);
      expect(env.partOf("cart").status).toBe("stuck");
      expect(await report(env, "The limit is over.")).toMatchObject({ ok: true, reasonCode: "begins_again" });
      await env.rest();
      expect(env.partOf("cart")).toMatchObject({ status: "working", runId: nextRun });
      expect(env.started.some(({ input }) => input.runId.includes("pay"))).toBe(false);
    });

    it("reported after a start that was refused, it begins again", async () => {
      const env = setUp();
      env.refusals.push("route_needs_file_cards");
      await env.service.start(PLAN);
      await env.rest();
      expect(await report(env, "It is solved.")).toMatchObject({ reasonCode: "begins_again" });
      await env.rest();
      expect(env.partOf("cart")).toMatchObject({ status: "working", runId: "shop-1-cart-2" });
    });

    it("asks what to do about cards its run left out: go on without them, or build them first", async () => {
      const without = await begun();
      await without.end("shop-1-cart-1", { status: "completed", setAside: [{}] as never });
      expect(without.partOf("cart")).toMatchObject({ status: "stuck", waitsFor: "agent", note: expect.stringContaining("C2 Refunds") });
      expect(await report(without, "Not needed.")).toMatchObject({ reasonCode: "reported" });
      await without.rest();
      expect(without.partOf("pay").status).toBe("working");

      const first = await begun();
      await first.end("shop-1-cart-1", { status: "completed", setAside: [{}] as never });
      const parts = [{ partId: "refunds", title: "Возврат", kind: "build" as const, task: "Build refunds.", doneWhen: ["money comes back"] }];
      expect(await first.service.change({ planId: "shop-1", action: "add", partId: "cart", parts })).toMatchObject({ ok: true, reasonCode: "added" });
      await first.rest();
      expect(first.partOf("cart").status).toBe("done");
      expect(first.partOf("pay")).toMatchObject({ status: "waiting", dependsOn: ["key", "refunds"] });
      expect(first.started.at(-1)!.input.runId).toBe("shop-1-refunds-1");
    });
  });

  it("takes no other run for its own, whatever it is called, and leaves it alone", async () => {
    const env = setUp();
    env.runs.set("shop-1-cart-1", pipeline({ runId: "shop-1-cart-1", projectId: "elsewhere", status: "running" }));
    await env.service.start(PLAN);
    await env.rest();
    expect(env.partOf("cart")).toMatchObject({ status: "stuck", note: "Its run did not start: another run is called shop-1-cart-1 already" });
    await env.service.change({ planId: "shop-1", action: "close" });
    expect(env.changed).toEqual([]);
    expect(env.runs.get("shop-1-cart-1")!.status).toBe("running");
  });

  it("closes an attempt that was replaced, when somebody sets it going again", async () => {
    const env = setUp();
    await env.service.start(PLAN);
    await env.rest();
    await env.end("shop-1-cart-1", { status: "failed" });
    expect(env.partOf("cart").runId).toBe("shop-1-cart-2");
    await env.end("shop-1-cart-1", { status: "running" });
    expect(env.changed).toEqual([{ runId: "shop-1-cart-1", action: "close" }]);
    env.runs.set("shop-1-cart-1", { ...env.runs.get("shop-1-cart-1")!, status: "running" });
    await env.service.change({ planId: "shop-1", action: "close" });
    expect([...env.runs.values()].map(({ status }) => status)).toEqual(["closed", "closed"]);
  });

  it("tells again what BB did not take: a question, a wish to the owner, the end", async () => {
    let isAway = true;
    const heard: string[] = [];
    const env = setUp({ tellChat: async ({ title }) => { if (!isAway) heard.push(title); return !isAway; } });
    await env.service.start(PLAN);
    await env.rest();
    expect(env.partOf("site")).toMatchObject({ waitsFor: "agent", toldAt: null, timesTold: 0 });
    isAway = false;
    await env.rest();
    expect(heard).toEqual(["Part site of Магазин тортов: Сервер", "Магазин тортов needs the owner"]);
    await env.rest();
    expect(heard).toHaveLength(2);

    await env.service.change({ planId: "shop-1", action: "report", partId: "key" });
    await env.service.change({ planId: "shop-1", action: "report", partId: "site" });
    await env.end("shop-1-cart-1");
    await env.end("shop-1-pay-1");
    isAway = true;
    await env.end("shop-1-whole-1");
    expect(env.service.get("shop-1")).toMatchObject({ status: "completed", endToldAt: null });
    isAway = false;
    await env.rest();
    await env.rest();
    expect(heard.filter((title) => title.endsWith("is finished"))).toHaveLength(1);
  });

  describe("an answer", () => {
    const asked = async (ownerNeed = "Blue or green?") => {
      const env = setUp();
      await env.service.start(PLAN);
      await env.rest();
      await env.end("shop-1-cart-1", { status: "awaiting_human", humanStopReason: "owner_input", ownerNeed });
      return { ...env, answer: (note = "Green.") => env.service.change({ planId: "shop-1", action: "report", partId: "cart", note }) };
    };

    it("is not taken for another question that came up meanwhile", async () => {
      const { answer, ...env } = await asked();
      env.runs.set("shop-1-cart-1", { ...env.runs.get("shop-1-cart-1")!, ownerNeed: "1. Blue or green? 2. May it charge the card?" });
      expect(await answer()).toMatchObject({ ok: false, reasonCode: "question_changed", message: expect.stringContaining("May it charge the card?") });
      expect(env.changed).toEqual([]);
      expect(await answer("1. Green. 2. No.")).toMatchObject({ ok: true, reasonCode: "answered" });
    });

    it("lets finished work go out instead of having it repaired again", async () => {
      const { answer, ...env } = await asked("Unblock the way.");
      await answer("The way is free.");
      expect(env.changed).toEqual([{ runId: "shop-1-cart-1", action: "advance", answer: "The way is free." }]);
    });

    it("takes no words for the yes of the owner: that is a button, and no agent has it", async () => {
      const { answer, ...env } = await asked("Yes?");
      expect(env.partOf("cart")).toMatchObject({ status: "stuck", waitsFor: "owner", note: expect.stringContaining("Only the yes of the owner is missing") });
      expect(env.told.at(-1)!.body).toMatch(/no agent can press it: show the card/);
      for (const words of ["No, do not deliver it.", "Yes"]) expect(await answer(words)).toMatchObject({ ok: false, reasonCode: "needs_yes" });
      expect(env.changed).toEqual([]);
      expect(bigPlanChangeInputSchema.safeParse({ planId: "shop-1", action: "approve", partId: "cart" }).success).toBe(false);
      expect(await env.service.change({ planId: "shop-1", action: "approve", partId: "pay" })).toMatchObject({ ok: false, reasonCode: "nothing_to_approve" });
      expect(await env.service.change({ planId: "shop-1", action: "approve", partId: "cart" })).toMatchObject({ ok: true, reasonCode: "approved" });
      expect(env.changed).toEqual([{ runId: "shop-1-cart-1", action: "advance" }]);
    });

    it("sets nothing going while the plan is paused", async () => {
      const { answer, ...env } = await asked();
      await env.service.change({ planId: "shop-1", action: "pause" });
      expect(await answer()).toMatchObject({ ok: false, reasonCode: "plan_is_paused" });
      expect(env.changed).toEqual([]);
    });
  });

  it("is worked on only by chats of its own project, whichever of them it is", async () => {
    const env = setUp();
    await env.service.start(PLAN);
    for (const action of ["look", "close"] as const) {
      expect(await env.service.change({ planId: "shop-1", action }, { projectId: "elsewhere" })).toEqual({ ok: false, reasonCode: "plan_of_another_project", message: expect.any(String), plan: null });
    }
    expect(await env.service.change({ planId: "shop-1", action: "report", partId: "key" }, { projectId: "p" })).toMatchObject({ ok: true });
  });

  it("stays paused when the hub stopped before its run was", async () => {
    const env = setUp();
    await env.service.start(PLAN);
    await env.rest();
    env.repo.save({ ...env.service.get("shop-1")!, status: "paused" });
    await env.rest();
    expect(env.changed).toEqual([{ runId: "shop-1-cart-1", action: "pause" }]);
  });

  it.each(["drop", "add", "again"] as const)("calls no part left out whose run delivered while it was asked for \"%s\"", async (action) => {
    const late: { finish: (runId: string) => void } = { finish: () => undefined };
    const env = setUp({ changeRun: async ({ runId }) => { late.finish(runId); return { ok: false, reasonCode: "pipeline_ended", pipeline: null }; } });
    late.finish = (runId) => env.setRun(runId, { status: "completed" });
    await env.service.start(PLAN);
    await env.rest();
    const parts = [{ partId: "cart-2", title: "Другая корзина", kind: "build" as const, task: "Build another one.", doneWhen: ["it works"] }];
    expect(await env.service.change({ planId: "shop-1", action, partId: "cart", ...(action === "add" ? { parts } : {}) })).toMatchObject({ ok: false, reasonCode: "part_is_done" });
    await env.rest();
    expect(env.partOf("cart").status).toBe("done");
    expect(env.service.get("shop-1")!.parts.map(({ partId }) => partId)).not.toContain("cart-2");
  });

  it("takes no late report for a part that was put differently meanwhile, not even once that is handed out", async () => {
    const env = setUp();
    await env.service.start(PLAN);
    await env.rest();
    const report = (attempt?: number) => env.service.change({ planId: "shop-1", action: "report", partId: "key", note: "The account is ready.", ...(attempt === undefined ? {} : { attempt }) });
    expect(await report()).toMatchObject({ ok: true });
    const again = () => env.service.change({ planId: "shop-1", action: "again", partId: "key", task: "Откройте другой кабинет." });
    expect(await again()).toMatchObject({ ok: true });
    await env.rest();
    expect(env.partOf("key")).toMatchObject({ status: "working", waitsFor: "owner", attempts: 1 });
    expect(env.told.at(-1)!.body).toContain("- key, attempt 1 Ключ оплаты: Откройте другой кабинет.");
    expect(await report()).toMatchObject({ ok: false, reasonCode: "part_begins_again", message: expect.stringContaining("Откройте другой кабинет. When that is done, report with attempt 1") });
    await again();
    expect(await report(1)).toMatchObject({ ok: false, reasonCode: "part_begins_again" });
    expect(await report(2)).toMatchObject({ ok: true, reasonCode: "reported" });
    // The owner answers what stands on the screen, and that is checked in another way.
    await again();
    await env.rest();
    const seenUpdatedAt = env.service.get("shop-1")!.updatedAt;
    expect(await env.service.change({ planId: "shop-1", action: "report", partId: "key", seenUpdatedAt })).toMatchObject({ ok: true, reasonCode: "reported" });
  });

  it("does not deliver the whole a second time when its last run left cards out", async () => {
    const env = setUp();
    await env.service.start({ ...PLAN, parts: PLAN.parts.slice(0, 1).concat({ partId: "pay", title: "Оплата", kind: "build", task: "Build the payment.", doneWhen: ["paid"] }) });
    await env.rest();
    await env.end("shop-1-cart-1");
    await env.end("shop-1-pay-1");
    await env.end("shop-1-whole-1", { status: "completed", setAside: [{}] as never });
    const { body } = env.told.at(-1)!;
    expect(body).toContain("action \"report\" to finish the plan");
    expect(body).not.toMatch(/action "(?:add|again)"/);
    expect(await env.service.change({ planId: "shop-1", action: "again", partId: WHOLE_PRODUCT })).toMatchObject({ ok: false, reasonCode: "part_is_done" });
    expect(await env.service.change({ planId: "shop-1", action: "report", partId: WHOLE_PRODUCT })).toMatchObject({ ok: true });
    await env.rest();
    expect(env.service.get("shop-1")!.status).toBe("completed");
    expect(env.started.filter(({ ofPlan }) => ofPlan.isWhole)).toHaveLength(1);
  });

  it("cuts no message of its runs without saying where the rest is", async () => {
    const env = setUp();
    await env.service.start({ ...PLAN, parts: PLAN.parts.slice(0, 1).concat({ partId: "pay", title: "Оплата", kind: "build", task: "Build the payment.", doneWhen: ["paid"] }) });
    await env.rest();
    await env.end("shop-1-cart-1", { status: "completed", outcome: "needs " + "A_KEY, ".repeat(800) });
    await env.end("shop-1-pay-1", { status: "completed", outcome: "needs PAY_KEY" });
    await env.end("shop-1-whole-1");
    expect(env.told.at(-1)!.body).toMatch(/the rest is in graph_orchestrator_handoff_status of run shop-1-cart-1\)[^]*needs PAY_KEY/);
  });

  it("goes on without its chat when that is deleted, and asks on the screens what an agent would have been asked", async () => {
    const env = setUp();
    await env.service.start(PLAN);
    await env.rest();
    const run = env.runs.get("shop-1-cart-1")!;
    expect(env.service.chatOf({ ...run, projectId: "p" })).toBe("thr");
    expect(env.service.chatOf(pipeline({ runId: "shop-1-cart-9", projectId: "p" }))).toBeNull();
    expect(env.service.isPausedFor({ ...run, projectId: "p" })).toBe(false);
    await env.service.onChatDeleted("another");
    expect(env.service.get("shop-1")!.parentThreadId).toBe("thr");
    await env.service.onChatDeleted("thr");
    await env.end("shop-1-cart-1", { status: "awaiting_human", humanStopReason: "owner_input", ownerNeed: "Blue or green?" });
    expect(env.service.get("shop-1")).toMatchObject({ status: "running", parentThreadId: null });
    expect(env.partOf("cart")).toMatchObject({ status: "stuck", waitsFor: "owner", note: "Blue or green?" });
  });

  it("turns to the owner when its chat takes nothing any more", async () => {
    const env = setUp({ tellChat: async () => false });
    await env.service.start(PLAN);
    await env.rest();
    expect(env.partOf("site")).toMatchObject({ waitsFor: "agent", unheardSince: env.clock.now });
    env.clock.now += HOUR;
    await env.rest();
    expect(env.partOf("site")).toMatchObject({ waitsFor: "owner" });
  });

  it("can be resumed again when the hub stopped while it did so", async () => {
    let isStopping = true;
    const env = setUp();
    const slow = createBigPlanService({ ...env.deps, changeRun: async (input) => (isStopping && input.action === "resume" ? new Promise(() => undefined) : env.deps.changeRun(input)) });
    await slow.start(PLAN);
    await slow.sweep();
    await slow.change({ planId: "shop-1", action: "pause" });
    void slow.change({ planId: "shop-1", action: "resume" });
    await vi.waitFor(() => expect(env.service.get("shop-1")!.status).toBe("paused"));
    isStopping = false;
    expect(await env.service.change({ planId: "shop-1", action: "resume" })).toMatchObject({ ok: true, plan: { status: "running" } });
    expect(env.runs.get("shop-1-cart-1")!.status).toBe("running");
  });

  it.each([["the same folder", "shop-2"], ["the same name", "shop-1"]])("two starts at once make one plan: %s", async (_name, planId) => {
    const env = setUp();
    const answers = await Promise.all([env.service.start(PLAN), env.service.start({ ...PLAN, planId })]);
    expect(answers.map(({ ok }) => ok)).toEqual([true, false]);
    expect(env.service.list()).toHaveLength(1);
    expect(() => { env.repo.add(env.service.get("shop-1")!); }).toThrow();
  });

  describe("the check of the whole", () => {
    const atTheEnd = async () => {
      const env = setUp();
      // It waits for the cart, so it is left out before any run of it began.
      await env.service.start({ ...PLAN, parts: [...PLAN.parts, { partId: "bot", title: "Бот", kind: "build", task: "Build the bot.", doneWhen: ["it answers"], dependsOn: ["cart"] }] });
      await env.service.change({ planId: "shop-1", action: "drop", partId: "bot" });
      for (const partId of ["key", "site"]) await env.service.change({ planId: "shop-1", action: "report", partId });
      await env.rest();
      await env.end("shop-1-cart-1");
      await env.end("shop-1-pay-1");
      expect(env.partOf(WHOLE_PRODUCT)).toMatchObject({ status: "working", runId: "shop-1-whole-1" });
      return env;
    };

    it.each([["a part that was left out", "bot"], ["work around the code", "site"]])("begins again when %s is taken up once more", async (_name, partId) => {
      const env = await atTheEnd();
      expect(await env.service.change({ planId: "shop-1", action: "again", partId })).toMatchObject({ ok: true });
      expect(env.runs.get("shop-1-whole-1")!.status).toBe("closed");
      expect(env.partOf(WHOLE_PRODUCT)).toMatchObject({ status: "waiting", attempts: 1 });
      await env.rest();
      if (partId === "bot") await env.end("shop-1-bot-1");
      else await env.service.change({ planId: "shop-1", action: "report", partId, attempt: 1 });
      await env.rest();
      expect(env.started.at(-1)!.input.runId).toBe("shop-1-whole-2");
    });

    it("takes no more parts once it has delivered", async () => {
      const env = await atTheEnd();
      // It ends in the very moment the plan wants to close it.
      env.deps.changeRun = async (input) => { env.setRun(input.runId, { status: "completed" }); return { ok: false, reasonCode: "pipeline_ended", pipeline: null }; };
      const parts = [{ partId: "blog", title: "Блог", kind: "build" as const, task: "Build a blog.", doneWhen: ["it opens"] }];
      expect(await env.service.change({ planId: "shop-1", action: "add", parts })).toMatchObject({ ok: false, reasonCode: "plan_has_ended" });
      await env.rest();
      expect(env.service.get("shop-1")).toMatchObject({ status: "completed" });
      expect(env.started.some(({ input }) => input.runId.includes("blog"))).toBe(false);
    });

    it("is not stopped by an addition the plan has no room for", async () => {
      const env = await atTheEnd();
      const parts = Array.from({ length: 98 }, (_, index) => ({ partId: "X" + String(index), title: "X", kind: "build" as const, task: "Build.", doneWhen: ["ok"] }));
      expect(await env.service.change({ planId: "shop-1", action: "add", parts })).toMatchObject({ ok: false, reasonCode: "parts_do_not_fit" });
      expect(env.changed).toEqual([]);
    });
  });

  it("stops and goes on as a whole, and leaves nothing running when it is closed", async () => {
    const env = setUp();
    await env.service.start(PLAN);
    await env.rest();
    expect(await env.service.change({ planId: "shop-1", action: "pause" })).toMatchObject({ ok: true, plan: { status: "paused" } });
    await env.end("shop-1-cart-1");
    expect(env.started).toHaveLength(1);
    expect(await env.service.change({ planId: "shop-1", action: "resume" })).toMatchObject({ ok: true, plan: { status: "running" } });
    await env.rest();
    expect(env.partOf("cart").status).toBe("done");
    await env.service.change({ planId: "shop-1", action: "report", partId: "key" });
    await env.rest();
    expect(await env.service.change({ planId: "shop-1", action: "close" })).toMatchObject({ ok: true, plan: { status: "closed" } });
    expect(env.changed.at(-1)).toEqual({ runId: "shop-1-pay-1", action: "close" });
    await env.rest();
    expect(await env.service.change({ planId: "shop-1", action: "resume" })).toMatchObject({ ok: false, reasonCode: "plan_has_ended" });
    expect(env.service.list({ isOpen: true })).toEqual([]);
  });

  it("takes more parts, and the check of the whole then waits for them too", async () => {
    const env = setUp();
    await env.service.start(PLAN);
    await env.rest();
    const parts = [{ partId: "bot", title: "Бот", kind: "build" as const, task: "Build the bot.", doneWhen: ["it answers"], dependsOn: ["cart"] }];
    expect(await env.service.change({ planId: "shop-1", action: "add", parts })).toMatchObject({ ok: true, reasonCode: "added" });
    expect(env.partOf(WHOLE_PRODUCT).dependsOn).toContain("bot");
    expect(await env.service.change({ planId: "shop-1", action: "add", parts })).toMatchObject({ ok: false, reasonCode: "parts_do_not_fit" });
    await env.end("shop-1-cart-1");
    expect(env.started.at(-1)!.input.runId).toBe("shop-1-bot-1");
  });

  it.each<[string, Partial<BigPlanServiceDeps>, string]>([
    ["the folder is unknown", { findPlace: async () => ({ problem: "No folder." }) }, "place_unknown"],
    ["there is no commit to build on", { openBranch: async () => ({ problem: "No commit yet." }) }, "branch_not_opened"],
    ["the machine is away", { openBranch: async () => { throw new Error("offline"); } }, "branch_not_opened"],
  ])("is not begun when %s", async (_name, deps, reasonCode) => {
    const env = setUp(deps);
    expect(await env.service.start(PLAN)).toMatchObject({ ok: false, reasonCode });
    expect(env.service.list()).toEqual([]);
  });

  it("is the only open one in its folder", async () => {
    const env = setUp();
    await env.service.start(PLAN);
    expect(await env.service.start({ ...PLAN, planId: "shop-2" })).toMatchObject({ ok: false, reasonCode: "another_plan_is_open", plan: { planId: "shop-1" } });
    await env.service.change({ planId: "shop-1", action: "close" });
    expect(await env.service.start({ ...PLAN, planId: "shop-2" })).toMatchObject({ ok: true });
  });

  it("refuses a button of a screen that is out of date, but a pause always works", async () => {
    const env = setUp();
    const { plan } = await env.service.start(PLAN);
    await env.rest();
    expect(await env.service.change({ planId: "shop-1", action: "report", partId: "key", seenUpdatedAt: plan!.updatedAt })).toMatchObject({ ok: false, reasonCode: "plan_moved_on" });
    expect(await env.service.change({ planId: "shop-1", action: "pause", seenUpdatedAt: plan!.updatedAt })).toMatchObject({ ok: true });
  });

  it("goes to the owner by itself when there is no chat any more", async () => {
    const env = setUp();
    await env.service.start({ ...PLAN, threadId: undefined });
    await env.rest();
    expect(env.partOf("site")).toMatchObject({ status: "working", waitsFor: "owner" });
    expect(env.told).toEqual([]);
  });
});

it("reads a plan as v1.22.0 has stored it, and one that cannot be read holds no other", async () => {
  // A new field of a plan or a part needs a default: without one no stored plan can be read, and none goes on.
  const env = setUp();
  const add = (planId: string, json: string) => env.db.prepare("INSERT INTO big_plans (plan_id, project_id, status, created_at, plan_json) VALUES (?, 'p', 'running', 1, ?)").run(planId, json);
  add("shop-20261223", readFileSync("tests/fixtures/stored-plan-1.22.0.json", "utf8").replace('"status": "completed"', '"status": "running"'));
  add("broken-1", "{}");
  expect(env.service.list({ projectId: "p", isOpen: true }).map(({ planId }) => planId)).toEqual(["shop-20261223"]);
  await env.service.sweep();
  expect(env.service.get("shop-20261223")).toMatchObject({ status: "completed" });
  expect(await env.service.start(PLAN)).toMatchObject({ ok: true });
});

it("an agent starts a plan for its own chat and gets it back in short; a stranger cannot press the buttons", async () => {
  const env = setUp();
  const tools = new Map<string, (params: never, ctx: never) => Promise<unknown>>();
  registerBigPlanTools({ agents: { registerTool: (tool: { name: string; execute: never }) => { tools.set(tool.name, tool.execute); } } } as never, env.service);
  const { threadId: _own, ...withoutChat } = PLAN;
  const answer = JSON.parse(String(await tools.get("graph_orchestrator_plan_start")!(withoutChat as never, { threadId: "thr-of-agent" } as never))) as { plan: { parts: object[] } };
  expect(env.service.get("shop-1")!.parentThreadId).toBe("thr-of-agent");
  expect(answer.plan.parts[0]).not.toHaveProperty("task");
  await env.clock.now;
  expect(env.clock.now).toBeGreaterThan(HOUR);
  const { bigPlanChange } = createBigPlanRpcHandlers(env.service, null as never);
  expect(await bigPlanChange({ planId: "shop-1", action: "close" }, { experimental_caller: { kind: "plugin" } } as never)).toMatchObject({ ok: false, reasonCode: "operator_caller_forbidden" });
});
