import { describe, expect, it } from "vitest";
import { modelsForOpenRoles } from "@/src/modules/pm-room";
import { driverWithAgents } from "./fixtures/driver";

describe("v2 model inversion, open role defaults, and warm author repair", () => {
  it("picks fast coder and cross-company critic automatically when roles are left open", () => {
    const usable = [
      { providerId: "claude-code", model: "claude-opus-5-6", efforts: ["medium", "high"], defaultEffort: "high" },
      { providerId: "google", model: "gemini-4-hydrogen", efforts: ["medium", "high"], defaultEffort: "medium" },
      { providerId: "codex", model: "gpt-6.3-astra", efforts: ["medium", "high"], defaultEffort: "medium" },
    ];
    const chosen = modelsForOpenRoles({ planner: null, coder: null, critic: null, "fixer-strong": null }, usable);
    expect(chosen.coder?.model).toBe("gemini-4-hydrogen");
    expect(chosen.critic).toBeDefined();
    expect(chosen.coder?.providerId).not.toBe(chosen.critic?.providerId);
  });

  it("reuses the slice author's warm chat for build_fix and Round 1 review_fix, and reads V2_* text fallback when form is omitted", async () => {
    let stage0FailOnce = true;
    const env = driverWithAgents({
      checks: {
        execute: async () => {
          if (stage0FailOnce) {
            stage0FailOnce = false;
            return { ok: false, summary: "tsc failed", blockers: ["src/sum.ts:1 TS2322"] };
          }
          return { ok: true, summary: "STAGE0 ok" };
        },
      },
    });
    try {
      await env.start();
      await env.handIn("plan:", {
        status: "pass",
        summary: "One slice.",
        slices: [{ id: "core", title: "Core", task: "Implement", ownsPaths: ["src/sum.ts"], dependsOn: [], doneWhen: ["ok"] }],
      });
      const coderThread = env.chat("code:s-core");
      // Coder ends via text fallback without calling v2_stage_result
      await env.driver.handleThreadIdle(coderThread, "V2_STATUS: pass\nV2_SUMMARY: Coded without tool call.");
      await env.driver.settled();

      // Stage-0 failed -> warm build_fix continues in the SAME coder chat
      expect(env.continued).toHaveLength(1);
      expect(env.continued[0]!.threadId).toBe(coderThread);
      expect(env.run().buildFixCount).toBe(1);
      expect(env.run().reviewRound).toBe(0);

      await env.handIn("build_fix:", { status: "pass", summary: "Fixed type error." });
      // Review fails -> Round 1 review_fix ALSO reuses the SAME warm coder chat
      await env.handIn("review:r0", { status: "fail", summary: "Bug", blockers: [{ problem: "src/sum.ts:2 edge", sliceId: "core" }] });
      expect(env.continued).toHaveLength(2);
      expect(env.continued[1]!.threadId).toBe(coderThread);
    } finally {
      env.close();
    }
  });
});
