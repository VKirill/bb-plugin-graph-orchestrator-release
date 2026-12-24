import { afterEach, describe, expect, it } from "vitest";
import { handoffWaveTaskSchema } from "@/src/contracts/handoff-schemas";
import { buildStagePrompt, renderRunPassport } from "@/src/modules/execution-pool";
import { createHandoffSqliteRepo } from "@/src/modules/execution-pool/server";
import { driverWithAgents, RUN_ID, GOAL_THAT_NEEDS_A_PLAN } from "./fixtures/driver";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const HEADING = "Answered by the owner while this run waited";
const QUESTION = "Should the price include the tax?";
const ANSWER = "Да, с налогом. И округлять до рубля.";
const asks = { status: "blocked" as const, blockers: ["the goal leaves the tax open"], stopReason: "owner_input" as const, ownerNeed: QUESTION };
const task = (nodeId: string, dependsOn: string[] = []) => handoffWaveTaskSchema.parse({
  nodeId, title: nodeId, prompt: "Do " + nodeId, waveIndex: dependsOn.length, ownsPaths: ["src/" + nodeId + ".ts"], dependsOn, doneWhen: ["It works"],
});

/** A run whose coder has asked the owner something. */
async function stoppedByCoder() {
  const env = driverWithAgents();
  cleanups.push(env.close);
  await env.start({ waveTasks: [task("K1"), task("K2", ["K1"])] });
  await env.handIn("wave_exec:w0:K1", asks);
  expect(env.pipeline()).toMatchObject({ status: "awaiting_human", ownerNeed: QUESTION });
  const press = (action: "continue" | "advance", answer?: string) =>
    env.driver.pauseOrResume({ runId: RUN_ID, action, seenUpdatedAt: env.pipeline().updatedAt, ...(answer === undefined ? {} : { answer }) });
  return { ...env, press };
}

describe("an answer in words", () => {
  it("reaches the next agent with its question, and stays with the run", async () => {
    const env = await stoppedByCoder();
    expect(await env.press("continue", ANSWER)).toMatchObject({ ok: true, reasonCode: "continued" });
    expect(env.pipeline().ownerAnswers).toEqual([{ question: QUESTION, answer: ANSWER, stage: "wave_exec", answeredAt: expect.any(Number) }]);
    const next = env.prompt(env.keys().at(-1)!);
    expect(env.keys().at(-1)).toBe("fixer:r1");
    expect(next).toContain(HEADING);
    expect(next).toContain("- Asked: " + QUESTION + "\n  Answer: " + ANSWER);

    await env.handIn("fixer:r1", { prevention: { stage: "structure", how: "The price has one source." } });
    expect(env.prompt("wave_exec:w1:K2")).toContain(ANSWER);
    const passport = renderRunPassport({ pipeline: env.pipeline(), stageThreads: env.threads(), forms: new Map(), nowMs: 1 });
    expect(passport).toContain("## Answered by the owner\n\n- " + QUESTION + " — " + ANSWER);
  });

  it("is told to the agent that is asked again at the same stage", async () => {
    const env = driverWithAgents();
    cleanups.push(env.close);
    await env.start({ routeKind: "feature", goal: GOAL_THAT_NEEDS_A_PLAN, parallelResearchEnabled: false });
    await env.handIn("spec_architect", asks);
    expect(await env.driver.pauseOrResume({ runId: RUN_ID, action: "advance", answer: ANSWER })).toMatchObject({ ok: true });
    expect(env.keys().at(-1)).toBe("spec_architect:r1");
    expect(env.prompt("spec_architect:r1")).toContain(ANSWER);
  });

  it("is not needed: the buttons work without it", async () => {
    const env = await stoppedByCoder();
    expect(await env.press("continue")).toMatchObject({ ok: true });
    expect(env.pipeline().ownerAnswers).toEqual([]);
    expect(env.prompt("fixer:r1")).not.toContain(HEADING);
  });

  it("is not kept when the run did not go on, and the same buttons still fit", async () => {
    const env = await stoppedByCoder();
    const seen = env.pipeline().updatedAt;
    expect(await env.driver.pauseOrResume({ runId: RUN_ID, action: "continue", seenUpdatedAt: seen - 1, answer: ANSWER })).toMatchObject({ reasonCode: "run_moved_on" });
    expect(await env.driver.pauseOrResume({ runId: RUN_ID, action: "retry", seenUpdatedAt: seen, answer: ANSWER }))
      .toMatchObject({ ok: false, pipeline: { ownerAnswers: [] } });
    expect(env.pipeline()).toMatchObject({ ownerAnswers: [], updatedAt: seen });
    expect(await env.press("continue", ANSWER)).toMatchObject({ ok: true });
  });

  it("is stored without a password and may get longer by that", async () => {
    const env = await stoppedByCoder();
    const long = Array.from({ length: 200 }, (_, index) => "пароль: abcd-" + String(index + 100)).join("\n") + "\n" + "x".repeat(500);
    expect(await env.press("continue", long)).toMatchObject({ ok: true });
    const [stored] = env.pipeline().ownerAnswers!;
    expect(stored!.answer).not.toContain("abcd");
    expect(stored!.answer.length).toBeGreaterThan(4000);
  });

  it("is stored and written down without a password that has no digit", async () => {
    const env = await stoppedByCoder();
    await env.press("continue", "Да. Логин ivan, пароль: InventedMarker, проверь сам.");
    const passport = renderRunPassport({ pipeline: env.pipeline(), stageThreads: env.threads(), forms: new Map(), nowMs: 1 });
    for (const text of [JSON.stringify(env.pipeline()), env.prompt("fixer:r1"), passport]) expect(text).not.toContain("InventedMarker");
    expect(passport).toContain("проверь сам");
  });

  it("does not stay when the server stops before the run went on, whatever the next press says", async () => {
    for (const next of [undefined, "Без налога."]) {
      const env = await stoppedByCoder();
      let image: ReturnType<typeof env.pipeline> | undefined;
      // The hub stops while this press still waits for the machine: only what was stored by then is left.
      const cut = driverWithAgents({ handoffRepo: env.repo, nowFn: () => env.pipeline().updatedAt + 1, resolveProjectContext: () => { image = env.pipeline(); return new Promise(() => undefined); } });
      cleanups.push(cut.close);
      void cut.driver.pauseOrResume({ runId: RUN_ID, action: "advance", answer: ANSWER });
      await expect.poll(() => image?.ownerAnswers).toHaveLength(1);
      expect(image).toMatchObject({ status: "awaiting_human" });

      expect(await env.press("continue", next)).toMatchObject({ ok: true });
      expect(env.pipeline().ownerAnswers!.map(({ answer }) => answer)).toEqual(next === undefined ? [] : [next]);
      expect(env.prompt("fixer:r1")).not.toContain(ANSWER);
    }
  });

  it("that was cut off does not look taken after another question", async () => {
    const env = await stoppedByCoder();
    const { pipelineId, updatedAt } = env.pipeline();
    const cutOff = { question: QUESTION, answer: "Show both fields.", stage: "wave_exec" as const, answeredAt: updatedAt + 1 };
    env.repo.saveOwnerAnswers(pipelineId, [{ ...cutOff, answer: "Taken earlier.", answeredAt: updatedAt - 1 }, cutOff]);
    env.repo.insertStageThreadSync({ pipelineId, stage: "wave_exec", stageKey: "wave_exec:w0:K3", threadId: "thr-K3", role: "code-worker", modelRole: "code-worker", nodeId: "K3" });
    env.pass(1000);
    await env.handIn("wave_exec:w0:K3", { ...asks, ownerNeed: "Which currency?" });
    expect(env.pipeline()).toMatchObject({ status: "awaiting_human", ownerNeed: QUESTION + "\nWhich currency?" });
    await env.press("continue", "Hide both fields.");
    expect(env.pipeline().ownerAnswers!.map(({ answer }) => answer)).toEqual(["Taken earlier.", "Hide both fields."]);
  });

  it("goes before long questions, and what does not fit is said", async () => {
    const env = await stoppedByCoder();
    const told = (pairs: Array<[question: number, answer: string]>) => buildStagePrompt("wave_exec", {
      ...env.pipeline(), ownerAnswers: pairs.map(([question, answer], index) => ({ question: "q".repeat(question), answer, stage: "wave_exec" as const, answeredAt: index })),
    });
    const short = Array.from({ length: 12 }, (_, index): [number, string] => [1400, "Answer number " + String(index) + "."]);
    for (const [, answer] of short) expect(told(short)).toContain(answer);
    expect(told(short)).not.toContain("not fit here. When");
    const mixed = told([[10, "The first one is short."], [10, "x".repeat(3900)], [10, "y".repeat(3900)], [10, "z".repeat(3900)]]);
    for (const part of ["The first one is short.", "y".repeat(3900), "z".repeat(3900), "1 older answer does not fit here"]) expect(mixed).toContain(part);
    expect(mixed).not.toContain("xxx");
    expect(mixed.indexOf("The first one")).toBeLessThan(mixed.indexOf("yyy"));
  });

  it("is unknown to a run stored before answers were kept", async () => {
    const env = await stoppedByCoder();
    env.db.exec("ALTER TABLE handoff_pipelines DROP COLUMN owner_answers_json");
    expect(createHandoffSqliteRepo({} as never, { db: env.db }).getPipelineByRunId(RUN_ID)?.ownerAnswers).toEqual([]);
  });
});
