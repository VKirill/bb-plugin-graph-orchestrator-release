import { describe, expect, it } from "vitest";
import { extractThreadTokenUsage } from "@/src/modules/core-bridge/server";
import { driverWithAgents } from "./fixtures/driver";

describe("v2 token usage extraction, stageTiming deltas, and driver invariants", () => {
  it("extracts cumulative token usage from thread events and returns undefined when usage is absent", () => {
    expect(extractThreadTokenUsage([])).toBeUndefined();
    const usage = extractThreadTokenUsage([
      {
        type: "thread/tokenUsage/updated",
        data: { tokenUsage: { total: { totalTokens: 1200, cacheReadInputTokens: 400, outputTokens: 200 } } },
      },
    ]);
    expect(usage).toBeDefined();
    expect(usage!.totalTokens).toBe(1200);
    expect(usage!.cacheReadTokens).toBe(400);
    expect(usage!.outputTokens).toBe(200);
  });

  it("computes per-stage token deltas on warm chat reuse instead of double-counting prior turns", async () => {
    let stage0FailOnce = true;
    let buildFixCompleted = false;

    const env = driverWithAgents({
      checks: {
        execute: async () => {
          if (stage0FailOnce) {
            stage0FailOnce = false;
            return { ok: false, summary: "build failed", blockers: ["src/sum.ts:1 err"] };
          }
          return { ok: true, summary: "STAGE0 ok" };
        },
      },
      bridge: {
        inspectThreadCompletion: async ({ threadId }) => ({
          threadId,
          state: "idle",
          output: "Done.",
          error: null,
          lastActivityAt: env.now(),
          tokenUsage: buildFixCompleted
            ? { totalTokens: 1600, cacheReadTokens: 700, outputTokens: 350, tokenUsageEvents: 2, contextWindowEvents: 0, underReportedLikely: false }
            : { totalTokens: 1000, cacheReadTokens: 200, outputTokens: 250, tokenUsageEvents: 1, contextWindowEvents: 0, underReportedLikely: false },
        }),
      },
    });
    try {
      await env.start();
      await env.handIn("plan:", {
        status: "pass",
        summary: "One slice.",
        slices: [{ id: "core", title: "Core", task: "Fix", ownsPaths: ["src/sum.ts"], dependsOn: [], doneWhen: ["ok"] }],
      });
      await env.handIn("code:s-core", { status: "pass", summary: "Coded." });
      buildFixCompleted = true;
      await env.handIn("build_fix:", { status: "pass", summary: "Fixed build." });

      const buildFixStage = env.stages().find((s) => s.stage === "build_fix");
      expect(buildFixStage?.status).toBe("completed");
      // Delta is 1600 - 1000 = 600, not cumulative 1600
      expect(buildFixStage?.tokensTotal).toBe(600);
      expect(buildFixStage?.outputTokens).toBe(100);
    } finally {
      env.close();
    }
  });
});
