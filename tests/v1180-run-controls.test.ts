import { describe, expect, it } from "vitest";
import { v2RunRecordSchema } from "@/src/contracts/v2-schemas";
import { controlsOf, resultOfControl, STAGE_WORDS, stateWordsOf, STATUS_WORDS } from "@/src/modules/pm-room/ui";

const run = (patch: Record<string, unknown> = {}) =>
  v2RunRecordSchema.parse({
    runId: "r1",
    projectId: "P",
    title: "Run",
    goal: "Goal",
    status: "running",
    stage: "code_slices",
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  });

describe("the buttons of a v2 run", () => {
  it("offers pause/close while running, resume/close while paused, continue/close when awaiting_human, and none when failed/closed", () => {
    expect(controlsOf(run({ status: "running" })).controls.map((c) => c.action)).toEqual(["pause", "close"]);
    expect(controlsOf(run({ status: "paused" })).controls.map((c) => c.action)).toEqual(["resume", "close"]);
    expect(controlsOf(run({ status: "awaiting_human", stopReason: "review_limit" })).controls.map((c) => c.action)).toEqual(["continue", "close"]);
    expect(controlsOf(run({ status: "awaiting_human", stopReason: "delivery_approval" })).controls[0])
      .toMatchObject({ action: "continue", label: "Доставить" });
    expect(controlsOf(run({ status: "failed" })).controls).toEqual([]);
    expect(controlsOf(run({ status: "closed" })).controls).toEqual([]);
  });

  it("maps every v2 stage and status to Russian words and formats control outcomes", () => {
    expect(Object.keys(STAGE_WORDS)).toEqual(["plan_slices", "code_slices", "stage0_verify", "review_change", "deliver_run"]);
    expect(Object.keys(STATUS_WORDS)).toEqual(["running", "awaiting_human", "paused", "completed", "failed", "closed"]);
    expect(stateWordsOf(run({ status: "running" }))).toBe("Работает");

    const pause = controlsOf(run({ status: "running" })).controls[0]!;
    expect(resultOfControl(pause, { ok: true, reasonCode: "ok", run: run({ status: "paused" }) })).toEqual({
      ok: true,
      notice: "Работа поставлена на паузу.",
    });
    expect(resultOfControl(pause, { ok: false, reasonCode: "run_ended", run: null })).toEqual({
      ok: false,
      error: "Эта работа уже закончена.",
    });
  });
});
