import { describe, expect, it, vi } from "vitest";
import type { HandoffStage, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { requireOperator } from "@/src/modules/core-bridge";
import { collectResolvedFixEpisodes, outcomeOfFinishedRun } from "@/src/modules/execution-pool";
import { createLogger } from "@/src/shared/logger";
import { runNightJob } from "@/src/modules/night-reviewer/server";
import { createPmRpcHandlers } from "@/src/modules/pm-room/server";

let clock = 1;
function record(stage: HandoffStage, stageKey: string, extra: Partial<HandoffStageThreadRecord> = {}): HandoffStageThreadRecord {
  clock += 1;
  return {
    stageThreadId: "st-" + String(clock), pipelineId: "hp", stage, stageKey, threadId: "thr-" + String(clock), role: "critic", modelRole: stage,
    providerId: null, model: "m", waveIndex: null, nodeId: null, status: "completed", verdict: "pass", mergeLane: null, waveTasks: [], summary: "done",
    blockers: [], error: null, createdAt: clock, updatedAt: clock, completedAt: clock, ...extra,
  };
}
const LOSES = "src/export.ts:12 loses the last row of the table";
const review = (round: string, extra: Partial<HandoffStageThreadRecord> = {}) => record("review_fanout", "review_fanout:" + round + ":code-critic", { modelRole: "code-critic", ...extra });
const checks = (round: string, extra: Partial<HandoffStageThreadRecord> = {}) => record("stage0_verify", "stage0_verify:" + round, { role: "host", ...extra });
const FOUND = { verdict: "fail" as const, blockers: [LOSES] };

describe("trust", () => {
  const coder = record("wave_exec", "wave_exec:w0:K1", { role: "code-worker" });

  it("is earned by what everybody passed", () => {
    expect(outcomeOfFinishedRun([coder, checks("r0"), review("r0"), record("merge_judge", "merge_judge:r0")])).toBe("clean_pass");
    // A run that is delivered on the checks alone.
    expect(outcomeOfFinishedRun([coder, checks("r0")])).toBe("clean_pass");
    // Only the last word of everybody counts.
    expect(outcomeOfFinishedRun([record("plan_critic", "plan_critic", { verdict: "fail", blockers: ["x"] }), record("plan_critic", "plan_critic:r1"), checks("r0"), review("r0")])).toBe("clean_pass");
  });

  it.each<[string, HandoffStageThreadRecord[]]>([
    ["an open finding", [checks("r0"), review("r0", FOUND)]],
    ["a question of a reviewer", [checks("r0"), review("r0", { verdict: "blocked", blockers: ["May it go?"] })]],
    ["a judge that hesitated", [checks("r0"), review("r0"), record("merge_judge", "merge_judge:r0", { verdict: "blocked", mergeLane: "yellow" })]],
    ["checks that could not run", [checks("r0", { summary: "STAGE0 check=npm test exit=0\nSTAGE0 not-checked=accepted-by-owner npm run e2e" }), review("r0")]],
    ["a reviewer that never answered", [checks("r0"), review("r0", { status: "failed", verdict: null })]],
    ["a text with remarks", [record("content_draft", "content_draft"), record("content_voice_review", "content_voice_review:r0", { verdict: "fail", blockers: ["dry"] })]],
  ])("is not earned by the owner's yes to %s", (_what, records) => {
    expect(outcomeOfFinishedRun(records)).toBe("human_override");
  });
});

describe("a lesson from a repair", () => {
  const fixer = (round: string) => record("fixer", "fixer:" + round, { role: "code-worker", summary: "Counted the rows from one." });
  const lessons = (records: HandoffStageThreadRecord[]) => collectResolvedFixEpisodes(records).map(({ blockers }) => blockers);

  it("is taken once somebody else has found the repair good", () => {
    expect(lessons([review("r0", FOUND), fixer("r1"), checks("r1"), review("r1")])).toEqual([[LOSES]]);
  });

  it("is not taken from a repair nobody looked at, or one that did not help", () => {
    expect(lessons([review("r0", FOUND), fixer("r1")])).toEqual([]);
    expect(lessons([review("r0", FOUND), fixer("r1"), checks("r1"), review("r1", FOUND)])).toEqual([]);
    // The second repair of the same thing is the one that worked.
    expect(lessons([review("r0", FOUND), fixer("r1"), checks("r1"), review("r1", FOUND), fixer("r2"), checks("r2"), review("r2")])).toEqual([[LOSES]]);
  });
});

describe("a decision of the owner", () => {
  const caller = (kind: string) => ({ experimental_vkCaller: { kind } });

  it("is taken from nobody else", () => {
    expect(() => requireOperator(caller("owner"))).not.toThrow();
    for (const ctx of [caller("agent"), caller("plugin"), {}, undefined]) expect(() => requireOperator(ctx)).toThrow("operator_caller_forbidden");
  });

  it("does not reach the service when an agent sends it", async () => {
    const approveDiscoveryBrief = vi.fn(async () => ({ ok: true }));
    const handlers = createPmRpcHandlers({
      modelChoiceService: {} as never,
      pmRoomService: { approveDiscoveryBrief } as never, settingsService: {} as never, coreBridgeService: { beginOperation: () => () => undefined, onPublished: () => undefined } as never,
      logger: createLogger("Probe", { sink: () => undefined }),
    });
    await expect(handlers.pmApproveDiscoveryBrief({} as never, caller("agent") as never)).rejects.toThrow("operator_caller_forbidden");
    await handlers.pmApproveDiscoveryBrief({} as never, caller("owner") as never);
    expect(approveDiscoveryBrief).toHaveBeenCalledTimes(1);
  });
});

describe("a night that BB starts by the clock", () => {
  const logger = createLogger("Night", { sink: () => undefined });
  const job = (answer: object, isOn = true) => runNightJob({ service: { runNight: async () => answer as never }, isEnabled: async () => isOn, logger });

  it("fails for BB when it did not complete", async () => {
    await expect(job({ ok: false, reasonCode: "night_failed", night: { error: "no login" } })).rejects.toThrow("no login");
    for (const answer of [{ ok: true, reasonCode: "completed", night: null }, { ok: false, reasonCode: "already_running", night: null }]) await expect(job(answer)).resolves.toBeUndefined();
    await expect(job({ ok: false, reasonCode: "night_failed", night: null }, false)).resolves.toBeUndefined();
  });
});
