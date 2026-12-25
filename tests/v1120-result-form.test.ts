import { describe, expect, it } from "vitest";
import { parseV2StageResult, parseV2TextResult, v2ResultOfStage, v2StageResultParameters } from "@/src/modules/execution-pool";
import { driverWithAgents } from "./fixtures/driver";

describe("the v2_stage_result form and text fallback", () => {
  it("exposes stage-specific fields and validates planner slices and reviewer blockers strictly", () => {
    const planParams = v2StageResultParameters("plan") as { properties: Record<string, unknown> };
    expect(Object.keys(planParams.properties)).toContain("slices");
    expect(Object.keys(planParams.properties)).not.toContain("blockers");

    const reviewParams = v2StageResultParameters("review") as { properties: Record<string, unknown> };
    expect(Object.keys(reviewParams.properties)).toContain("blockers");
    expect(Object.keys(reviewParams.properties)).not.toContain("slices");

    // Review fail with empty blockers is refused
    const emptyFail = parseV2StageResult({ status: "fail", summary: "Bad", blockers: [] }, { kind: "review", sliceIds: ["core"] });
    expect(emptyFail.ok).toBe(false);

    // Review blocker with unknown sliceId is refused
    const badSlice = parseV2StageResult(
      { status: "fail", summary: "Bad", blockers: [{ problem: "x.ts:1 bug", sliceId: "unknown" }] },
      { kind: "review", sliceIds: ["core"] },
    );
    expect(badSlice.ok).toBe(false);

    // needs_owner without ownerNeed is refused
    const missingNeed = parseV2StageResult({ status: "needs_owner", summary: "Blocked" }, { kind: "code" });
    expect(missingNeed.ok).toBe(false);
  });

  it("reads V2_* text fallback only when no form was submitted, and refuses template echoes", () => {
    const parsed = parseV2TextResult(
      "V2_STATUS: fail\nV2_SUMMARY: Null pointer crash\nV2_BLOCKERS:\n- src/app.ts:42 dereferences null",
      { kind: "review", sliceIds: ["core"] },
    );
    expect(parsed).toMatchObject({ status: "fail", summary: "Null pointer crash", blockers: [{ problem: "src/app.ts:42 dereferences null" }] });

    expect(parseV2TextResult("V2_STATUS: pass|fail|needs_owner", { kind: "review" })).toBeNull();

    const form = { status: "pass" as const, summary: "From form", blockers: [] };
    expect(v2ResultOfStage({ kind: "review", form, finalText: "V2_STATUS: fail\nV2_SUMMARY: Ignored\nV2_BLOCKERS:\n- x" })).toEqual({
      result: form,
      from: "form",
    });
  });

  it("increments formRefusals on invalid form submission in the driver", async () => {
    const env = driverWithAgents();
    try {
      await env.start();
      const threadId = env.chat("plan:");
      const bad = await env.driver.submitStageResult(threadId, { status: "pass", summary: "Empty", slices: [] });
      expect(bad.ok).toBe(false);
      expect(env.stages().find((s) => s.stageKey.startsWith("plan:"))?.formRefusals).toBe(1);
    } finally {
      env.close();
    }
  });
});
