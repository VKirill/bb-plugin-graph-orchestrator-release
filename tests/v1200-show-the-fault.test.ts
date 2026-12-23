import { afterEach, describe, expect, it } from "vitest";
import type { HandoffStartPipelineCallInput } from "@/src/contracts/handoff-schemas";
import type { Reproduction, StageResultInput } from "@/src/contracts/stage-result-schemas";
import { renderRunPassport } from "@/src/modules/execution-pool";
import { driverWithAgents } from "./fixtures/driver";
import { sectionAt } from "./fixtures/sections";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const CODER = "wave_exec:w0:main";
const REVIEWER = "review_fanout:r0:code-critic";
const SHOWN: Reproduction = { result: "shown", check: "npx vitest run tests/sum.test.ts", before: "exit 1: 0.30000000000000004", after: "exit 0" };
const prevention = { stage: "check" as const, how: "Cents were added as floats; the new test adds them.", whyNotEarlier: "The type of the price is public." };
const points = [{ number: "main.1", answer: "met" as const, proof: "src/sum.ts:3" }];

async function repair(input: Partial<HandoffStartPipelineCallInput> = {}) {
  const env = driverWithAgents();
  cleanups.push(env.close);
  await env.start(input);
  return env;
}
const TINY = {
  patchPath: ".graph-orchestrator/change.patch", baseCommit: "a".repeat(40), tree: "b".repeat(40), round: "r0", fileCount: 1, added: 1, deleted: 1,
  files: [{ path: "src/sum.ts", added: 1, deleted: 1, omitted: false }],
};
/** This kind of change has earned to go out without a reviewer. */
async function trusted() {
  const env = driverWithAgents({ runStage0Check: () => Promise.resolve({ ok: true, summary: "STAGE0 check=test exit=0", reviewChange: TINY }) });
  cleanups.push(env.close);
  for (let run = 0; run < 6; run += 1) env.ledger.recordRunOutcome({ section: sectionAt("/work/project", "proj"), workType: "backend", riskTier: "low", outcome: "clean_pass" });
  await env.start();
  expect(env.pipeline().quickLoopEligible).toBe(true);
  return env;
}
const streak = (env: Awaited<ReturnType<typeof trusted>>) => env.ledger.getTrackRecord(sectionAt("/work/project", "proj"), "backend", "low")?.cleanStreak;

describe("the coder of a repair", () => {
  it("hands in the same check before and after the change, the cause and the prevention", async () => {
    const env = await repair();
    const answer = (form: Partial<StageResultInput>) => env.submit(CODER, { points, prevention, ...form }).message;
    expect(answer({})).toContain("reproduction is missing");
    expect(answer({ reproduction: SHOWN, prevention: undefined })).toContain("prevention is missing");
    expect(answer({ reproduction: { result: "shown", check: "npm test" } })).toContain("reproduction.before, after is missing");
    expect(answer({ reproduction: { ...SHOWN, after: "exit  1: 0.30000000000000004" } })).toContain("does not show the fault");
    expect(answer({ reproduction: { result: "not_shown", check: "npm test" } })).toContain("reproduction.before is missing");
    expect(answer({ reproduction: { result: "no_check" } })).toContain("reproduction.instead is missing");
    for (const reproduction of [SHOWN, { result: "not_shown" as const, check: "npm test", before: "exit 0" }, { result: "no_check" as const, instead: "Only on the device of the owner; read src/sum.ts:3" }]) {
      expect(answer({ reproduction })).toContain("Accepted");
    }
    expect(env.submit(CODER, { status: "blocked", blockers: ["The fault does not show"] })).toMatchObject({ ok: true });
  });

  it("is told so, and one that builds something new is not", async () => {
    expect((await repair()).prompt(CODER)).toContain("Show the fault first.");
    const feature = await repair({ routeKind: "feature", cards: [
      { id: "K1", result: "The sum is right", files: ["src/sum.ts"], doneWhen: [{ text: "It is" }], repairs: true },
      { id: "K2", result: "A new page", files: ["src/page.ts"], doneWhen: [{ text: "It is there" }] },
    ] });
    expect(feature.prompt("wave_exec:w0:K1")).toContain("Show the fault first.");
    expect(feature.prompt("wave_exec:w0:K2")).not.toContain("Show the fault first.");
    expect(feature.submit("wave_exec:w0:K2", { points: [{ ...points[0]!, number: "K2.1" }] })).toMatchObject({ ok: true });
    const fix = await repair({ cards: [{ id: "K1", result: "Another word on the button", files: ["src/a.ts"], doneWhen: [{ text: "It is there" }], repairs: false }] });
    expect(fix.submit("wave_exec:w0:K1", { points: [{ ...points[0]!, number: "K1.1" }] })).toMatchObject({ ok: true });
  });

  it("is not asked for it when it was at work during the update, and its run goes on as before", async () => {
    const env = await trusted();
    env.db.prepare("UPDATE handoff_stage_threads SET form_version = NULL").run();
    expect(env.submit(CODER, {})).toMatchObject({ ok: true });
    await env.driver.handleThreadIdle({ threadId: env.chat(CODER), lastAssistantText: "Done." });
    expect(env.pipeline().status).toBe("completed");
  });
});

describe("a repair that may go out without a reviewer", () => {
  it("does so when the fault was shown", async () => {
    const env = await trusted();
    await env.handIn(CODER, { points, prevention, reproduction: SHOWN });
    expect(env.pipeline().status).toBe("completed");
    expect(env.keys()).toEqual([CODER, "stage0_verify:r0"]);
    expect(streak(env)).toBe(7);
    const passport = renderRunPassport({ pipeline: env.pipeline(), stageThreads: env.threads(), forms: new Map([[env.chat(CODER), { status: "pass", summary: "Done.", blockers: [], prevention, reproduction: SHOWN }]]), nowMs: 1 });
    expect(passport).toContain("Caught by a check: Cents were added as floats");
  });

  it.each<[string, Partial<StageResultInput> | null, string]>([
    ["the check passed before", { reproduction: { result: "not_shown", check: "npm test", before: "exit 0" } }, "The fault was not shown: npm test gave exit 0"],
    ["no check exists", { reproduction: { result: "no_check", instead: "Seen on a phone only" } }, "No check shows the fault: Seen on a phone only"],
    ["the coder had no form", null, "Nobody showed the reported fault"],
  ])("is read when %s, is no stop, and earns no trust", async (_name, form, reason) => {
    const env = await trusted();
    if (form === null) {
      await env.driver.handleThreadIdle({ threadId: env.chat(CODER), lastAssistantText: "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: Repaired.\nHANDOFF_BLOCKERS: []" });
    } else await env.handIn(CODER, { points, prevention, ...form });
    expect(env.threads().find(({ stage }) => stage === "stage0_verify")!.summary).toContain("STAGE0 not-checked=fault-main reason=" + reason);
    expect(env.keys().at(-1)).toBe(REVIEWER);
    await env.handIn(REVIEWER, { findings: [] });
    expect(env.prompt("merge_judge:r0")).toContain("That alone is no blocker");
    await env.handIn("merge_judge:r0", { lane: "green" });
    expect(env.pipeline().status).toBe("completed");
    expect(streak(env)).toBe(6);
  });
});

describe("a fault that needs a plan", () => {
  it("has a task that repairs it, although the run became a feature", async () => {
    const env = await repair({ goal: "The sum in src/sum.ts is wrong, not sure why. Repair it." });
    expect(env.pipeline()).toMatchObject({ routeKind: "feature", routePlan: { repair: true } });
    await env.handIn("research_fanout:research-arch");
    const task = { nodeId: "K1", title: "K1", prompt: "Repair the sum", waveIndex: 0, ownsPaths: ["src/sum.ts"], dependsOn: [], doneWhen: ["The sum is right"] };
    expect(env.submit("spec_architect", { waveTasks: [task] }).message).toContain("no task that changes code repairs it: mark the one that does with repairs true");
    await env.handIn("spec_architect", { waveTasks: [{ ...task, repairs: true }] });
    expect(env.prompt("plan_critic")).toContain("repairs: true");
    await env.handIn("plan_critic");
    expect(env.submit("wave_exec:w0:K1", { points: [{ ...points[0]!, number: "K1.1" }] }).message).toContain("reproduction is missing");
  });
});

describe("a plan that repairs nothing although a fault was reported", () => {
  const plan = (repairs: boolean | undefined) => [
    { nodeId: "K1", title: "K1", prompt: "Change the sum", waveIndex: 0, ownsPaths: ["src/sum.ts"], dependsOn: [], doneWhen: ["The sum is right"] },
    { nodeId: "K2", title: "K2", prompt: "Describe it", waveIndex: 0, ownsPaths: ["docs/sum.md"], dependsOn: [], workType: "research-docs" as const, ...(repairs === undefined ? {} : { repairs }) },
  ];
  it("is sent back also when only its document is marked, and is judged when the architect insists", async () => {
    const env = await repair({ goal: "The sum in src/sum.ts is wrong, not sure why. Repair it." });
    await env.handIn("research_fanout:research-arch");
    for (const repairs of [true, undefined]) expect(env.submit("spec_architect", { waveTasks: plan(repairs) }).message).toContain("no task that changes code repairs it");
    await env.handIn("spec_architect", { waveTasks: plan(undefined) });
    await env.handIn("plan_critic");
    for (const id of ["K1", "K2"]) await env.handIn("wave_exec:w0:" + id);
    expect(env.threads().find(({ stage }) => stage === "stage0_verify")!.summary).toContain("not-checked=fault-run reason=The request reports a fault, but no task of the plan repairs one");
    for (const key of env.keys().filter((name) => name.startsWith("review_fanout"))) await env.handIn(key, { findings: [] });
    expect(env.keys().at(-1)).toBe("merge_judge:r0");
  });
});

describe("a start whose confirmation was lost", () => {
  /** BB makes the chat, the answer gets lost, and the next sweep finds the chat again. */
  async function lost(edit: (env: ReturnType<typeof driverWithAgents>) => void = () => undefined) {
    let calls = 0;
    const env = driverWithAgents({
      executionPoolService: { spawnRoleThread: ({ role }: { role: string }) => {
        calls += 1;
        return calls < 3 ? Promise.reject(new Error("connection reset"))
          : Promise.resolve({ ok: true, role, threadId: "thr-lost-" + String(calls), reused: true, policyEnforcement: "stock-advisory", via: "stock-sqlite-key" });
      } } as never,
      coreBridgeService: { notifyThread: () => Promise.resolve({ delivered: true }), publishRealtime: () => undefined, inspectThreadCompletion: () => Promise.resolve({ state: "active" }) } as never,
    });
    cleanups.push(env.close);
    await env.start().catch(() => undefined);
    edit(env);
    for (let sweep = 0; sweep < 3 && env.keys().length === 0; sweep += 1) {
      env.pass(60 * 60_000);
      await env.driver.reconcileRunningPipelines();
    }
    return env;
  }

  it("does not free the coder from the evidence", async () => {
    const env = await lost();
    expect(env.threads()[0]).toMatchObject({ stageKey: CODER, formVersion: 1 });
    expect(env.submit(CODER, { points }).message).toContain("reproduction is missing");
  });

  it("asks for nothing the form of an older version did not have, also after several attempts", async () => {
    const env = await lost(({ db }) => { db.exec("UPDATE handoff_pending_spawns SET spec_json = json_remove(spec_json, '$.formVersion')"); });
    expect(env.threads()[0]).toMatchObject({ stageKey: CODER, formVersion: null });
    expect(env.submit(CODER, {})).toMatchObject({ ok: true });
    // One that says by itself that nothing was shown is believed.
    await env.handIn(CODER, { points, prevention, reproduction: { result: "no_check", instead: "Seen on a phone only" } });
    expect(env.threads().find(({ stage }) => stage === "stage0_verify")!.summary).toContain("not-checked=fault-main");
  });
});
