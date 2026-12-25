import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { driverWithAgents } from "./fixtures/driver";
import { v2RunRecordSchema, type V2RunRecord } from "@/src/contracts/v2-schemas";
import { decideV2Control, decideV2Release, decideV2Start } from "@/src/modules/execution-pool";

function stoppedRun(overrides: Partial<V2RunRecord> = {}): V2RunRecord {
  return v2RunRecordSchema.parse({
    runId: "run-stopped",
    projectId: "proj-1",
    parentThreadId: "thr-owner",
    title: "Stopped run",
    goal: "Fix bug",
    status: "awaiting_human",
    stage: "review_change",
    reviewRound: 2,
    reviewFixCount: 1,
    strongFixCount: 1,
    ownerGrants: 0,
    stoppedAt: 5_000,
    stopReason: "review_limit",
    createdAt: 1_000,
    updatedAt: 5_000,
    ...overrides,
  });
}

describe("v2 anti-loop owner gate", () => {
  it("refuses agent and unconfirmed CLI continue until owner sends a message newer than stoppedAt", () => {
    const run = stoppedRun();

    // Agent without owner message
    expect(
      decideV2Control({ run, action: "continue", source: "agent", ownerMessageAt: null, now: 6_000 }).ok,
    ).toBe(false);

    // Agent with stale owner message (equal to or older than stoppedAt)
    expect(
      decideV2Control({ run, action: "continue", source: "agent", ownerMessageAt: 5_000, now: 6_000 }).ok,
    ).toBe(false);
    expect(
      decideV2Control({ run, action: "continue", source: "agent", ownerMessageAt: 4_999, now: 6_000 }).ok,
    ).toBe(false);

    // Unconfirmed CLI without new owner message
    expect(
      decideV2Control({ run, action: "continue", source: "cli", ownerMessageAt: 5_000, now: 6_000 }).ok,
    ).toBe(false);

    // Agent with genuine owner message newer than stoppedAt -> grants exactly +1 round
    const allowedByMessage = decideV2Control({
      run,
      action: "continue",
      source: "agent",
      ownerMessageAt: 5_001,
      answer: "Fix only the null check",
      now: 6_000,
    });
    expect(allowedByMessage.ok).toBe(true);
    if (allowedByMessage.ok) {
      expect(allowedByMessage.patch.ownerGrants).toBe(1);
      expect(allowedByMessage.patch.status).toBe("running");
      expect(allowedByMessage.patch.data?.ownerAnswer).toBe("Fix only the null check");
    }

    // Explicit UI owner click -> allowed immediately, grants +1
    const allowedByUi = decideV2Control({
      run,
      action: "continue",
      source: "ui_owner_click",
      ownerMessageAt: null,
      now: 6_000,
    });
    expect(allowedByUi.ok).toBe(true);
    if (allowedByUi.ok) {
      expect(allowedByUi.patch.ownerGrants).toBe(1);
    }

    // Explicit CLI --owner-confirmed -> allowed immediately
    const allowedByCli = decideV2Control({
      run,
      action: "continue",
      source: "cli_owner_confirmed",
      ownerMessageAt: null,
      now: 6_000,
    });
    expect(allowedByCli.ok).toBe(true);
  });

  it("refuses starting a replacement run from the same chat after a stop without a new owner message", () => {
    const stoppedRuns = [{ runId: "run-1", stoppedAt: 10_000 }];

    expect(decideV2Start({ source: "agent", ownerMessageAt: null, stoppedRuns }).ok).toBe(false);
    expect(decideV2Start({ source: "agent", ownerMessageAt: 10_000, stoppedRuns }).ok).toBe(false);
    expect(decideV2Start({ source: "agent", ownerMessageAt: 10_001, stoppedRuns }).ok).toBe(true);
    expect(decideV2Start({ source: "ui_owner_click", ownerMessageAt: null, stoppedRuns }).ok).toBe(true);
  });

  it("does not reuse a reply spent on continue for another start in the same chat", async () => {
    let at = 0;
    const bridge = { readOwnerWords: async () => [{ at, text: "Try again" }] };
    const env = driverWithAgents({ bridge });
    try {
      await env.start();
      await env.handIn("plan:", { status: "needs_owner", summary: "Waiting", ownerNeed: "Try again?" });
      expect(env.run().status).toBe("awaiting_human");

      env.pass(100);
      at = env.now();
      const continued = await env.driver.controlRun({ runId: env.run().runId, action: "continue" }, "agent");
      expect(continued.ok).toBe(true);
      expect(env.run()).toMatchObject({ status: "running", ownerGrants: 1, data: { spentOwnerMessageAt: at } });

      const retry = () => env.start({ runId: "replacement" }, "agent");
      expect(await retry()).toMatchObject({ ok: false, reasonCode: "owner_answer_required" });
      expect(env.runs.getRun("replacement")).toBeNull();

      env.pass(100);
      at = env.now();
      expect((await retry()).ok).toBe(true);
      expect(await env.start({ runId: "another" }, "agent")).toMatchObject({ ok: false, reasonCode: "owner_answer_required" });
    } finally {
      env.close();
    }
  });

  it("protects release behind owner confirmation", () => {
    const completed = stoppedRun({ status: "completed", completedAt: 8_000 });
    expect(decideV2Release({ run: completed, source: "agent", ownerMessageAt: 8_000 }).ok).toBe(false);
    expect(decideV2Release({ run: completed, source: "agent", ownerMessageAt: 8_001 }).ok).toBe(true);
    expect(decideV2Release({ run: completed, source: "ui_owner_click", ownerMessageAt: null }).ok).toBe(true);
  });

  it("never grants more than +1 round per owner answer across 1,000 arbitrary timestamps", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1_000, max: 1_000_000 }),
        fc.option(fc.integer({ min: 0, max: 1_000_000 }), { nil: null }),
        fc.constantFrom("agent" as const, "cli" as const, "ui_owner_click" as const, "cli_owner_confirmed" as const),
        fc.integer({ min: 0, max: 5 }),
        (stoppedAt, ownerMessageAt, source, ownerGrants) => {
          const run = stoppedRun({ stoppedAt, ownerGrants });
          const decision = decideV2Control({
            run,
            action: "continue",
            source,
            ownerMessageAt,
            now: stoppedAt + 100,
          });
          const isHuman = source === "ui_owner_click" || source === "cli_owner_confirmed";
          const hasNewerOwnerMessage = ownerMessageAt !== null && ownerMessageAt > stoppedAt;
          if (isHuman || hasNewerOwnerMessage) {
            expect(decision.ok).toBe(true);
            if (decision.ok) {
              expect(decision.patch.ownerGrants).toBe(ownerGrants + 1);
            }
          } else {
            expect(decision.ok).toBe(false);
            expect(decision.reasonCode).toBe("owner_answer_required");
          }
        },
      ),
      { numRuns: 1000, seed: 20261225 },
    );
  });
});
