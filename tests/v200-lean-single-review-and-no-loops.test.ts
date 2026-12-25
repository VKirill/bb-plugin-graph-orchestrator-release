import { describe, expect, it } from "vitest";
import { driverWithAgents } from "./fixtures/driver";

describe("v2 lean single cross-model reviewer and hard 2-round cap", () => {
  it("delivers immediately after a green single review with zero repair rounds", async () => {
    const env = driverWithAgents();
    try {
      await env.start();
      await env.handIn("plan:", {
        status: "pass",
        summary: "One slice.",
        slices: [{ id: "core", title: "Core", task: "Fix", ownsPaths: ["src/sum.ts"], dependsOn: [], doneWhen: ["ok"] }],
      });
      await env.handIn("code:s-core", { status: "pass", summary: "Coded." });
      await env.handIn("review:r0", { status: "pass", summary: "No bugs.", blockers: [] });
      await env.driver.settled();

      expect(env.run().status).toBe("completed");
      expect(env.stages().filter((s) => s.stage === "review")).toHaveLength(1);
      expect(env.stages().some((s) => s.stage === "review_fix" || s.stage === "strong_fix")).toBe(false);
    } finally {
      env.close();
    }
  });

  it("caps autonomous review repairs at strictly 2 rounds (warm coder -> strong fixer -> awaiting_human)", async () => {
    const env = driverWithAgents();
    try {
      await env.start();
      await env.handIn("plan:", {
        status: "pass",
        summary: "One slice.",
        slices: [{ id: "core", title: "Core", task: "Fix", ownsPaths: ["src/sum.ts"], dependsOn: [], doneWhen: ["ok"] }],
      });
      await env.handIn("code:s-core", { status: "pass", summary: "Coded." });
      // Round 0 review fails -> Round 1 warm review_fix
      await env.handIn("review:r0", { status: "fail", summary: "Bug 1", blockers: [{ problem: "src/sum.ts:1 bug", sliceId: "core" }] });
      await env.handIn("review_fix:", { status: "pass", summary: "Tried fixing." });
      // Round 1 review fails -> Round 2 strong_fix
      await env.handIn("review:r1", { status: "fail", summary: "Still broken", blockers: [{ problem: "src/sum.ts:1 still fails" }] });
      await env.handIn("strong_fix:", { status: "pass", summary: "Strong fix applied." });
      // Round 2 review still fails -> hard awaiting_human stop (no autonomous Round 3)
      await env.handIn("review:r2", { status: "fail", summary: "Still failing", blockers: [{ problem: "src/sum.ts:1 persists" }] });

      expect(env.run().status).toBe("awaiting_human");
      expect(env.run().stopReason).toBe("review_limit");
      expect(env.run().reviewRound).toBe(2);
    } finally {
      env.close();
    }
  });
});
