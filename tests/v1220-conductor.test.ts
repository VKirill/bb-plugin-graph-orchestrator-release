import { describe, expect, it } from "vitest";
import { type BigPlan, type PlanPart, type PlanPartInput, planPartInputSchema, WHOLE_PRODUCT } from "@/src/contracts/big-plan-schemas";
import {
  ASK_OWNER_AGAIN_AFTER_MS, goalOfPart, isSettled, MACHINE_IS_AWAY_FOR_MS, messageForOwner, messageToAgent, MOST_AT_WORK, MOST_TIMES_ASKED, MOST_TIMES_TOLD, nextSteps, PART_NOTES,
  partsOfNewPlan, type PlanStep, problemOfParts, type RunState, runIdOf, TELL_AGAIN_AFTER_MS, withMoreParts, withWholeAhead,
} from "@/src/modules/big-plan";

const NOW = 1_700_000_000_000;
const HOUR = 3_600_000;
const input = (partId: string, extra: Partial<PlanPartInput> = {}): PlanPartInput =>
  planPartInputSchema.parse({ partId, title: "Part " + partId, kind: "build", task: "Do " + partId, doneWhen: ["it works"], ...extra });
const plan = (parts: PlanPartInput[], change: Record<string, Partial<PlanPart>> = {}): BigPlan => ({
  planId: "shop-1", projectId: "p", workspaceRoot: "/w", hostId: "h", parentThreadId: "thr", title: "Shop", ownerWords: "I want a shop.", status: "running",
  branch: "plan/shop-1", baseBranch: "main", startCommit: "a".repeat(40), createdAt: NOW, updatedAt: NOW, endedAt: null, endToldAt: null,
  parts: partsOfNewPlan(parts).map((part) => ({ ...part, ...change[part.partId] })),
});
const run = (extra: Partial<RunState> = {}): RunState => ({ status: "running", humanStopReason: null, ownerNeed: null, needsYes: false, updatedAt: NOW, canContinue: true, leftOut: null, ...extra });
const working = (partId: string, extra: Partial<PlanPart> = {}): Partial<PlanPart> => ({ status: "working", runId: runIdOf("shop-1", partId, 1), attempts: 1, startedAt: NOW - HOUR, askedAt: NOW - HOUR, ...extra });
const said = (steps: readonly PlanStep[]): string[] => steps.map((step) => {
  switch (step.type) {
    case "part": return step.partId + ":" + (step.change.status ?? "") + (step.change.waitsFor ? " for " + step.change.waitsFor : "");
    case "start_run": return "start " + step.partId + "#" + String(step.attempt);
    case "continue_run": return "continue " + step.partId;
    case "close_run": return "close " + step.runId;
    case "pause_run": return "pause " + step.runId;
    case "tell_agent": return "tell " + step.partId + " " + step.why + (step.isAgain ? " again" : "");
    case "ask_owner": return "ask " + step.partIds.join("+");
    case "finish": return "finish";
    case "tell_end": return "tell the end";
  }
});
const next = (of: BigPlan, runs: Record<string, RunState> = {}, now = NOW): string[] => said(nextSteps(of, new Map(Object.entries(runs).map(([partId, state]) => [runIdOf("shop-1", partId, 1), state])), now));

describe("what a big plan does next", () => {
  const A = input("A");
  const B = input("B", { dependsOn: ["A"] });
  const free = input("C");

  it("begins with every build part nothing stands before, what is asked from the owner, and one thing for the agent of the chat", () => {
    const outside = (id: string) => input(id, { kind: "outside" });
    const owner = (id: string) => input(id, { kind: "owner" });
    expect(next(plan([A, B, free, outside("S1"), outside("S2"), owner("K1"), owner("K2"), input("D", { dependsOn: ["K1"] })]))).toEqual(["start A#1", "start C#1", "S1:working for agent", "K1:working for owner", "K2:working for owner", "tell S1 do", "ask K1+K2"]);
  });

  it.each<[string, Partial<RunState>, string[]]>([
    ["at work", {}, ["start C#1"]],
    ["paused by the owner", { status: "paused" }, ["start C#1"]],
    ["done, and the next one begins in the same moment", { status: "completed" }, ["A:done", "start B#1", "start C#1"]],
    ["failed once", { status: "failed" }, ["start A#2", "start C#1"]],
    ["asks something: the agent of the chat hears it first, and the rest goes on", { status: "awaiting_human", humanStopReason: "owner_input", ownerNeed: "Blue or green?" }, ["A:stuck for agent", "start C#1", "tell A question"]],
    ["stopped with remarks, and repairing may help", { status: "awaiting_human" }, ["continue A", "start C#1"]],
    ["stopped, and repairing no longer helps", { status: "awaiting_human", humanStopReason: "no_progress", canContinue: false }, ["A:stuck for agent", "start C#1", "tell A stuck"]],
    ["waits for its machine", { status: "awaiting_human", humanStopReason: "infrastructure_offline", ownerNeed: "Turn it on" }, ["start C#1"]],
    ["has waited an hour for its machine", { status: "awaiting_human", humanStopReason: "infrastructure_offline", updatedAt: NOW - 2 * HOUR }, ["A:stuck for agent", "start C#1", "tell A stuck"]],
    ["was closed", { status: "closed" }, ["A:stuck for agent", "start C#1", "tell A stuck"]],
  ])("with a run that is %s", (_name, state, steps) => {
    expect(next(plan([A, B, free], { A: working("A") }), { A: run(state) })).toEqual(steps);
  });

  it("gives up a run only after the second failure, and asks again for a start that got lost", () => {
    const twice = plan([A, B], { A: working("A", { attempts: 2 }) });
    expect(next(twice, { A: run({ status: "failed" }) })).toEqual(["A:stuck for agent", "tell A stuck"]);
    expect(next(plan([A, B], { A: working("A", { askedAt: NOW - 1000 }) }))).toEqual([]);
    expect(next(plan([A, B], { A: working("A") }))).toEqual(["start A#1"]);
  });

  it("asks a machine that is away again and again for an hour, and only then somebody else", () => {
    const refused = (ago: number, askedAgo: number, note: string | null = "The machine did not answer.") =>
      next(plan([A, B], { A: working("A", { note, startedAt: NOW - ago, askedAt: NOW - askedAgo }) }));
    expect(refused(MACHINE_IS_AWAY_FOR_MS - 1, 3 * 60_000)).toEqual(["start A#1"]);
    expect(refused(MACHINE_IS_AWAY_FOR_MS, 3 * 60_000)).toEqual(["A:stuck for agent", "tell A stuck"]);
    // The hub itself was away: nobody has refused anything yet.
    expect(refused(9 * HOUR, 9 * HOUR, null)).toEqual(["start A#1"]);
  });

  it("lets a part go on once its run was answered, also when nobody told the plan", () => {
    const stuck = plan([A, B], { A: working("A", { status: "stuck", waitsFor: "agent", note: "Blue?", toldAt: NOW, timesTold: 1 }) });
    expect(next(stuck, { A: run() })).toEqual(["A:working"]);
    expect(next(stuck, { A: run({ status: "completed" }) })).toEqual(["A:done", "start B#1"]);
    expect(next(stuck, { A: run({ status: "paused" }) })).toEqual([]);
    expect(next(stuck, { A: run({ status: "failed" }) })).toEqual(["start A#2"]);
    expect(next(stuck, { A: run({ status: "closed" }) })).toEqual(["A:stuck for agent", "tell A stuck"]);
  });

  it("reminds the agent every hour and then turns to the owner, a few times", () => {
    const told = (waitsFor: "agent" | "owner", timesTold: number, ago: number) =>
      plan([A, B], { A: working("A", { status: "stuck", waitsFor, note: "Which?", toldAt: NOW - ago, timesTold }) });
    const waits = { A: run({ status: "awaiting_human", ownerNeed: "Which?" }) };
    expect(next(told("agent", 1, TELL_AGAIN_AFTER_MS - 1), waits)).toEqual([]);
    expect(next(told("agent", 1, TELL_AGAIN_AFTER_MS), waits)).toEqual(["tell A question again"]);
    expect(next(told("agent", MOST_TIMES_TOLD, TELL_AGAIN_AFTER_MS), waits)).toEqual(["A: for owner", "ask A"]);
    expect(next(told("owner", 1, ASK_OWNER_AGAIN_AFTER_MS - 1), waits)).toEqual([]);
    expect(next(told("owner", 1, ASK_OWNER_AGAIN_AFTER_MS), waits)).toEqual(["ask A"]);
    expect(next(told("owner", MOST_TIMES_ASKED, 90 * HOUR), waits)).toEqual([]);
  });

  it("tells whoever has not heard of it yet, also when the message was lost before", () => {
    const waits = (kind: "outside" | "owner", waitsFor: "agent" | "owner") => plan([A, input("S", { kind })], { A: { status: "done" }, S: { status: "working", waitsFor, toldAt: null } });
    expect(next(waits("outside", "agent"))).toEqual(["tell S do"]);
    expect(next(waits("owner", "owner"))).toEqual(["ask S"]);
    const ended = { ...plan([A, B]), status: "completed" as const, endedAt: NOW };
    expect(next(ended)).toEqual(["tell the end"]);
    expect(next({ ...ended, endToldAt: NOW })).toEqual([]);
    expect(next(ended, {}, NOW + 49 * HOUR)).toEqual([]);
  });

  it("asks again when the run asks something else by now", () => {
    const stuck = plan([A, B], { A: working("A", { status: "stuck", waitsFor: "agent", note: "Blue or green?", toldAt: NOW, timesTold: 1 }) });
    const asks = (ownerNeed: string) => ({ A: run({ status: "awaiting_human", humanStopReason: "owner_input", ownerNeed }) });
    expect(next(stuck, asks("Blue or green?"))).toEqual([]);
    expect(next(stuck, asks("1. Blue or green? 2. May it charge the card?"))).toEqual(["A:stuck for agent", "tell A question"]);
  });

  it("fills the free places and no more, also beside an answered one and those begun meanwhile", () => {
    const many = ["A", "B", "C", "D", "E"].map((id) => input(id));
    const atWork = (...ids: string[]): string[] => next(plan(many, Object.fromEntries(ids.map((id) => [id, working(id)]))), Object.fromEntries(ids.map((id) => [id, run()])));
    expect(atWork("A")).toEqual(["start B#1", "start C#1"]);
    expect(atWork("A", "B")).toEqual(["start C#1"]);
    expect(atWork("A", "B", "C")).toEqual([]);
    expect(atWork("A", "B", "C", "D")).toEqual([]);
  });

  it("gives the agent the next thing while an earlier one waits for the owner", () => {
    const [dns, metrics] = [input("DNS", { kind: "outside" }), input("M", { kind: "outside" })];
    const of = (waitsFor: "agent" | "owner") => plan([A, dns, metrics], { A: { status: "done" }, DNS: { status: "working", waitsFor, toldAt: NOW, timesTold: 1 } });
    expect(next(of("agent"))).toEqual([]);
    expect(next(of("owner"))).toEqual(["M:working for agent", "tell M do"]);
  });

  it("does not call a part done whose run left cards out", () => {
    const at = { A: working("A") };
    const finished = { A: run({ status: "completed", leftOut: "C2 Refunds" }) };
    expect(next(plan([A, B], at), finished)).toEqual(["A:stuck for agent", "tell A stuck"]);
    expect(next(plan([A, B], { A: working("A", { status: "stuck", waitsFor: "agent", toldAt: NOW, timesTold: 1, note: PART_NOTES.cards_left_out + "C2 Refunds" }) }), finished)).toEqual([]);
  });

  it("closes an earlier attempt somebody set going again", () => {
    const second = plan([A, B], { A: working("A", { runId: runIdOf("shop-1", "A", 2), attempts: 2 }) });
    const [old, now] = [runIdOf("shop-1", "A", 1), runIdOf("shop-1", "A", 2)];
    const steps = (status: RunState["status"]) => said(nextSteps(second, new Map([[old, run({ status })], [now, run()]]), NOW, [old]));
    expect(steps("running")).toEqual(["close " + old]);
    expect(steps("awaiting_human")).toEqual(["close " + old]);
    expect(steps("failed")).toEqual([]);
  });

  it("holds every run while it is paused, whoever set it going, and does nothing else", () => {
    const runs = new Map([["shop-1-cart-1", run()], ["shop-1-cart-0", run()], ["shop-1-pay-1", run({ status: "awaiting_human", ownerNeed: "Blue?" })]]);
    const paused = { ...plan([input("cart"), input("pay"), input("key", { kind: "owner" })], { cart: working("cart"), pay: working("pay") }), status: "paused" as const };
    expect(said(nextSteps(paused, runs, NOW, ["shop-1-cart-0"]))).toEqual(["pause shop-1-cart-1", "pause shop-1-cart-0"]);
    expect(nextSteps(paused, new Map([["shop-1-cart-1", run({ status: "paused" })]]), NOW)).toEqual([]);
  });

  it("goes to the owner when the chat has taken nothing for an hour, as when it is gone", () => {
    const unheard = (since: number | null) => plan([input("site", { kind: "outside" })], { site: { status: "working", waitsFor: "agent", startedAt: NOW - HOUR, unheardSince: since } });
    expect(said(nextSteps(unheard(NOW - HOUR + 1), new Map(), NOW))).toEqual(["tell site do"]);
    expect(said(nextSteps(unheard(NOW - HOUR), new Map(), NOW))).toEqual(["site: for owner", "ask site"]);
  });

  it("ends with the whole product, and only then", () => {
    const done = { status: "done" as const };
    expect(next(plan([A, B], { A: done, B: { status: "dropped" } }))).toEqual(["start " + WHOLE_PRODUCT + "#1"]);
    expect(next(plan([A, B], { A: done, B: done, [WHOLE_PRODUCT]: done }))).toEqual(["finish"]);
    for (const status of ["paused", "closed"] as const) expect(next({ ...plan([A, B]), status })).toEqual([]);
  });

  it("comes to its end whatever happens to its runs, never works on too many parts at once or on two that write the same files, and never on one whose ground is missing", () => {
    // A small generator: the same histories every time.
    let seed = 7;
    const chance = (): number => { seed = (seed * 48_271) % 2_147_483_647; return seed / 2_147_483_647; };
    for (let story = 0; story < 400; story += 1) {
      const kinds = ["build", "build", "build", "outside", "owner"] as const;
      const parts = Array.from({ length: 2 + Math.floor(chance() * 9) }, (_, index) => input("P" + String(index), {
        kind: index === 0 ? "build" : kinds[Math.floor(chance() * kinds.length)]!,
        dependsOn: Array.from({ length: index }, (__, before) => "P" + String(before)).filter(() => chance() < 0.3),
        ...(chance() < 0.5 ? { ownsPaths: ["src/module-" + String(Math.floor(chance() * 3))] } : {}),
      }));
      let current = plan(parts);
      const runs = new Map<string, RunState>();
      let now = NOW;
      let turns = 0;
      const change = (partId: string, to: Partial<PlanPart>): void => { current = { ...current, parts: current.parts.map((part) => (part.partId === partId ? { ...part, ...to } : part)) }; };
      while (current.status === "running") {
        turns += 1;
        expect(turns, "story " + String(story)).toBeLessThan(600);
        now += Math.floor(chance() * 2 * HOUR);
        for (const step of nextSteps(current, runs, now)) {
          if (step.type === "part") change(step.partId, step.change);
          if (step.type === "finish") current = { ...current, status: "completed", endedAt: now };
          if (step.type === "continue_run") runs.set(step.runId, run({ updatedAt: now, canContinue: false }));
          // A message may get lost on its way.
          const told = (partId: string): void => { if (chance() > 0.2) change(partId, { toldAt: now, timesTold: current.parts.find((part) => part.partId === partId)!.timesTold + 1 }); };
          if (step.type === "tell_agent") told(step.partId);
          if (step.type === "ask_owner") step.partIds.forEach(told);
          if (step.type === "start_run") {
            const { dependsOn } = current.parts.find(({ partId }) => partId === step.partId)!;
            expect(current.parts.filter(({ partId }) => dependsOn.includes(partId)).every(isSettled)).toBe(true);
            const runId = runIdOf("shop-1", step.partId, step.attempt);
            // A start may get lost on its way.
            if (chance() > 0.1) runs.set(runId, run({ updatedAt: now }));
            change(step.partId, { status: "working", waitsFor: null, note: null, runId, attempts: step.attempt, startedAt: now, askedAt: now });
          }
        }
        const atWork = current.parts.filter(({ kind, status }) => kind === "build" && status === "working");
        expect(atWork.length).toBeLessThanOrEqual(MOST_AT_WORK);
        const written = atWork.flatMap(({ ownsPaths }) => ownsPaths ?? []);
        expect(new Set(written).size, "story " + String(story)).toBe(written.length);
        // The world goes on: runs end somehow, agent and owner answer some time.
        for (const [runId, state] of runs) {
          if (state.status !== "running" || chance() < 0.5) continue;
          const luck = chance();
          runs.set(runId, { ...state, updatedAt: now, ...(luck < 0.6 ? { status: "completed" } : luck < 0.75 ? { status: "failed" } : { status: "awaiting_human", ownerNeed: luck < 0.87 ? "Which?" : null }) });
        }
        for (const part of current.parts) {
          // Nobody acts on what they have not heard of.
          if (part.waitsFor === null || part.toldAt === null || chance() < 0.4) continue;
          if (part.kind !== "build") change(part.partId, { status: "done", waitsFor: null });
          else change(part.partId, { status: "waiting", waitsFor: null, runId: null });
        }
      }
      expect(current.parts.every(isSettled)).toBe(true);
    }
  });
});

describe("the parts of a plan", () => {
  it.each<[string, PlanPartInput[], string]>([
    ["two of one name", [input("A"), input("A")], "Two parts are called A"],
    ["one that hangs on nothing", [input("A", { dependsOn: ["Z"] }), input("B")], "A depends on Z"],
    ["a circle", [input("A", { dependsOn: ["B"] }), input("B", { dependsOn: ["A"] })], "wait for each other: A, B"],
    ["no measure", [input("A", { doneWhen: [] }), input("B")], "A needs doneWhen"],
    ["nothing to build", [input("A", { kind: "owner" }), input("B", { kind: "outside" })], "no build part"],
    ["the check of the whole", [input(WHOLE_PRODUCT), input("B")], "added by itself"],
    ["its name in capital letters, which would be the same run", [input("Whole"), input("B")], "added by itself"],
    ["names that differ in capital letters only", [input("p1"), input("P1")], "Two parts are called P1"],
    ["more than a plan can hold", Array.from({ length: 101 }, (_, index) => input("P" + String(index))), "at most 100 parts"],
  ])("are sent back with %s", (_name, parts, says) => {
    expect(problemOfParts(parts)).toContain(says);
  });

  it("end with the whole product, which waits for all of them, also for those added later", () => {
    const parts = partsOfNewPlan([input("A"), input("B")]);
    expect(parts.at(-1)).toMatchObject({ partId: WHOLE_PRODUCT, dependsOn: ["A", "B"] });
    const more = withMoreParts({ parts }, [input("C", { dependsOn: ["A"] })]);
    expect("parts" in more && more.parts.map(({ partId }) => partId)).toEqual(["A", "B", "C", WHOLE_PRODUCT]);
    expect("parts" in more && more.parts.at(-1)!.dependsOn).toEqual(["A", "B", "C"]);
    expect(withMoreParts({ parts }, [input("B")])).toEqual({ problem: expect.stringContaining("Two parts are called B") });
  });

  it("take the place of one: whatever needed it waits for all of them, and nothing begins before", () => {
    const old = plan([input("cart"), input("pay", { dependsOn: ["cart"] }), input("bot")], { cart: working("cart", { status: "stuck", waitsFor: "agent" }), bot: { status: "done", dependsOn: [] } });
    const more = withMoreParts(old, [input("items"), input("totals", { dependsOn: ["items"] })], { ...old.parts[0]!, status: "dropped", waitsFor: null });
    if ("problem" in more) throw new Error(more.problem);
    expect(more.parts.map(({ partId, status, dependsOn }) => [partId, status, dependsOn])).toEqual([
      ["cart", "dropped", []], ["items", "waiting", []], ["totals", "waiting", ["items"]], ["pay", "waiting", ["items", "totals"]], ["bot", "done", []],
      [WHOLE_PRODUCT, "waiting", ["cart", "items", "totals", "pay", "bot"]],
    ]);
    expect(next({ ...old, parts: more.parts })).toEqual(["start items#1"]);
  });

  it("put the check of the whole behind them again, under a new number", () => {
    const checked = plan([input("A"), input("B")], { [WHOLE_PRODUCT]: { status: "working", attempts: 2, runId: "r" } });
    expect(withWholeAhead(checked).at(-1)).toMatchObject({ partId: WHOLE_PRODUCT, status: "waiting", attempts: 2, runId: null });
  });

  it.each(["pay", WHOLE_PRODUCT])("tell the run of %s what was reported of the work around the code it needs", (partId) => {
    const of = plan([input("domain", { kind: "outside" }), input("mail", { kind: "outside" }), input("pay", { dependsOn: ["domain"] })], {
      domain: { status: "done", note: "Use shop.example.test" }, mail: { status: "done", note: "post@example.test" },
    });
    const goal = goalOfPart(of, of.parts.find((part) => part.partId === partId)!);
    expect(goal).toContain("Part domain: Use shop.example.test");
    expect(goal.includes("post@example.test")).toBe(partId === WHOLE_PRODUCT);
  });

  it("tell it whole, also a long answer with the address at its end, and say so when there is no room", () => {
    const long = "Conditions. ".repeat(300) + "Use only shop.example.test";
    const answered = (task: string, count: number) => {
      const ids = Array.from({ length: count }, (_, index) => "K" + String(index));
      const of = plan([...ids.map((id) => input(id, { kind: "owner" })), input("pay", { task, dependsOn: ids })], Object.fromEntries(ids.map((id) => [id, { status: "done" as const, note: long }])));
      return goalOfPart({ ...of, ownerWords: "words ".repeat(900) }, of.parts.find(({ partId }) => partId === "pay")!);
    };
    expect(answered("Build the payment.", 3).match(/Use only shop\.example\.test/g)).toHaveLength(3);
    const full = answered("x".repeat(8_000), 3);
    expect(full.length).toBeLessThanOrEqual(12_000);
    expect(full.match(/the rest did not fit; ask for it/g)).toHaveLength(3);
  });

  it("tell a run what is there already and what others do, and never cut the task for it", () => {
    const many = Array.from({ length: 90 }, (_, index) => input("P" + String(index), { title: "Long title ".repeat(12) }));
    const big = { ...plan([input("A", { task: "x".repeat(8_000) }), ...many], { P0: { status: "done" } }), ownerWords: "words ".repeat(900) };
    const goal = goalOfPart(big, big.parts[0]!);
    expect(goal.length).toBeLessThanOrEqual(12_000);
    expect(goal.startsWith("x".repeat(8_000) + "\n\n")).toBe(true);
    expect(goal).toContain("Done and in the code already: P0");
    expect(goal).toContain("do not build them and do not report them as missing: P1");
    const small = plan([input("A"), input("B")]);
    expect(goalOfPart(small, small.parts[0]!).startsWith("Do A\n\n")).toBe(true);
  });

  it("ask the agent of the chat first, and say how to answer", () => {
    const stuck = plan([input("A"), input("B")], { A: { status: "stuck", note: "Blue or green?", runId: "r" } });
    expect(messageToAgent(stuck, stuck.parts[0]!, "question").body).toMatch(/Its run asks: Blue or green\?[^]*action "report", your answer in note[^]*only when they alone can know, pay or allow/);
    expect(messageToAgent(stuck, stuck.parts[0]!, "stuck").body).toContain("decide yourself");
    // Reported, a part without code would count as done.
    expect(messageToAgent(stuck, stuck.parts[0]!, "stuck").body).not.toContain('"report"');
    expect(messageToAgent(stuck, stuck.parts[0]!, "question", true).body).toContain("Nothing was heard of this part for an hour. Its run asks");
    const leftOut = { ...stuck.parts[0]!, note: PART_NOTES.cards_left_out + "C2 Refunds" };
    expect(messageToAgent(stuck, leftOut, "stuck").body).toMatch(/C2 Refunds[^]*action "add"[^]*action "report" to go on without them/);
  });

  it("ask for a yes without a word of reports and keys, which would not help", () => {
    const of = plan([input("A")], { [WHOLE_PRODUCT]: { status: "stuck", waitsFor: "owner", note: PART_NOTES.needs_yes } });
    const { body } = messageForOwner(of, [of.parts.at(-1)!], false);
    expect(body).toMatch(/Only the yes of the owner is missing\.[^]*a button on the card of the plan, and no agent can press it/);
    expect(body).not.toMatch(/action "report"|keys and passwords/);
  });

  it("tell the owner what to do, also of work the agent could not do alone", () => {
    const of = plan([input("A"), input("dns", { kind: "outside", task: "Point the domain to the server." })], { dns: { status: "working", waitsFor: "owner" } });
    expect(messageForOwner(of, [of.parts[1]!], true).body).toContain("Point the domain to the server.");
  });
});
