import { afterEach, describe, expect, it } from "vitest";
import type { HandoffPipelineRecord, HandoffStageThreadRecord, HandoffWaveTask } from "@/src/contracts/handoff-schemas";
import { tasksLostWithoutAWord } from "@/src/modules/execution-pool";
import { driverWithAgents } from "./fixtures/driver";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const task = (nodeId: string, extra: Partial<HandoffWaveTask> = {}): HandoffWaveTask => ({
  nodeId, title: "The part " + nodeId, prompt: "Do " + nodeId, waveIndex: 0, ownsPaths: ["src/" + nodeId + ".ts"], dependsOn: [],
  doneWhen: ["The part works [check: npx vitest run tests/" + nodeId + ".test.ts]"], ...extra,
});

async function planning() {
  const env = driverWithAgents();
  cleanups.push(env.close);
  // Access rules are touched: an architect plans it and its plan has a reviewer.
  await env.start({ routeKind: "feature", goal: "Add two parts to src/auth/login.ts.", parallelResearchEnabled: false });
  expect(env.keys()).toEqual(["spec_architect"]);
  return env;
}

describe("a task of a plan", () => {
  it("that changes code says when it is finished, however often the form is sent back", async () => {
    const env = await planning();
    const plan = { waveTasks: [task("K1"), task("K2", { doneWhen: [] }), task("K3", { doneWhen: undefined }), task("K4", { doneWhen: undefined, workType: "research-docs" })] };
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const answer = env.submit("spec_architect", plan);
      expect(answer.ok).toBe(false);
      expect(answer.message.match(/K\d has no doneWhen/g)).toEqual(["K2 has no doneWhen", "K3 has no doneWhen"]);
    }
  });
});

it("takes an id without the spaces around it, so that its points can be answered", async () => {
  const env = await planning();
  await env.handIn("spec_architect", { waveTasks: [task(" K1 "), task("K2", { waveIndex: 1, dependsOn: ["K1 "] })] });
  await env.handIn("plan_critic");
  expect(env.pipeline().waveTasks.map(({ nodeId, dependsOn }) => [nodeId, dependsOn])).toEqual([["K1", []], ["K2", ["K1"]]]);
  await env.handIn("wave_exec:w0:K1");
  expect(env.keys().at(-1)).toBe("wave_exec:w1:K2");
});

describe("a corrected plan", () => {
  /** The first plan has been read, and its reviewer had this to say. */
  async function corrected(blocker: string) {
    const env = await planning();
    await env.handIn("spec_architect", { waveTasks: [task("K1"), task("K10"), task("K2")] });
    await env.handIn("plan_critic", { status: "fail", blockers: [blocker] });
    expect(env.keys().at(-1)).toBe("spec_architect:r1");
    return env;
  }

  it("that lost a task comes back with its name", async () => {
    const env = await corrected("K10 owns a file that does not exist");
    const answer = env.submit("spec_architect:r1", { waveTasks: [task("K10"), task("K2")] });
    expect(answer).toMatchObject({ ok: false });
    expect(answer.message).toContain("K1 (The part K1) was in the plan before and is gone");
    expect(answer.message).not.toContain("K10");
    // Said once why, it is no loss any more; a new id alone is none either.
    expect(env.submit("spec_architect:r1", { summary: "K1 is part of K2 now.", waveTasks: [task("K10"), task("K2")] })).toMatchObject({ ok: true });
    expect(env.submit("spec_architect:r1", { waveTasks: [task("A", { title: "The part K1" }), task("K10"), task("K2")] })).toMatchObject({ ok: true });
  });

  /** Old plan, new plan, summary of the new one, and the ids that nobody accounts for. */
  type Plan = Record<string, string>;
  it.each<[string, Plan, Plan, string, string[]]>([
    ["all as before", { K1: "Header", K2: "Export" }, { K1: "Header", K2: "Export" }, "", []],
    ["new ids alone", { K1: "Header", K2: "Export" }, { A: "Header", B: "Export" }, "", []],
    ["ids that others got", { K1: "Header", K2: "Export", K3: "Footer" }, { K1: "Header", K2: "Footer", K3: "Export" }, "", []],
    ["an id that hides a lost task", { K1: "Header", K2: "Export", K3: "Footer" }, { K1: "Header", K2: "Footer" }, "", ["K2"]],
    ["another title under the same id", { K1: "Header", K2: "Export" }, { K1: "Accessible header", K2: "Export" }, "", ["K1"]],
    ["the same, said in the summary", { K1: "Header", K2: "Export" }, { K1: "Accessible header", K2: "Export" }, "K1 has a clearer title.", []],
    ["one title twice, and one of them lost", { K1: "Tests", K2: "Tests" }, { EXP: "Tests" }, "Renamed K2 to EXP.", ["K1"]],
    ["one title twice, and both kept", { K1: "Tests", K2: "Tests" }, { K1: "Tests", K2: "Tests" }, "", []],
  ])("%s", (_name, before, after, summary, lost) => {
    const tasks = (plan: Plan) => Object.entries(plan).map(([nodeId, title]) => task(nodeId, { title }));
    const architect = { stage: "spec_architect", stageKey: "spec_architect", status: "completed", verdict: "pass", waveTasks: tasks(before), blockers: [], error: null } as unknown as HandoffStageThreadRecord;
    const pipeline = { waveTasks: [], routePlan: null } as unknown as HandoffPipelineRecord;
    expect(tasksLostWithoutAWord(pipeline, [architect], { stageKey: "spec_architect:r1" }, { summary, waveTasks: tasks(after) }).map(({ nodeId }) => nodeId)).toEqual(lost);
  });

  it("may leave out what its reviewer objected to", async () => {
    const env = await corrected("K1 was never asked for");
    expect(env.submit("spec_architect:r1", { waveTasks: [task("K10"), task("K2")] })).toMatchObject({ ok: true });
  });

  it("is named to the chat of the owner when an answer in words could not be sent back", async () => {
    const env = await corrected("K10 owns a file that does not exist");
    await env.driver.handleThreadIdle({
      threadId: env.chat("spec_architect:r1"),
      lastAssistantText: ["HANDOFF_STATUS: pass", "HANDOFF_SUMMARY: Corrected.", "HANDOFF_BLOCKERS: []",
        "HANDOFF_WAVE_TASKS: " + JSON.stringify([task("K10"), task("K2")])].join("\n"),
    });
    expect(env.keys().at(-1)).toBe("plan_critic:r1");
    expect(env.notices.filter(({ title }) => title.includes("left something out")).map(({ body }) => body).join()).toContain("K1 (The part K1)");
  });
});
