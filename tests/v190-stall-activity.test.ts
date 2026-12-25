import { describe, expect, it } from "vitest";
import { driverWithAgents } from "./fixtures/driver";

describe("v2 activity-based stall detection and safe retry", () => {
  it("waits when stopConfirmed is false on a stalled agent, and fails + retries once stopConfirmed is true", async () => {
    let stopConfirmed = false;
    let lastActivityAt = 1_700_000_000_000;
    const env = driverWithAgents({
      bridge: {
        inspectThreadCompletion: async ({ threadId, stopIfActive }) => ({
          threadId,
          state: "running",
          output: null,
          error: null,
          activitySignal: "thread-events",
          lastActivityAt,
          ...(stopIfActive ? { stopAttempted: true, stopConfirmed } : {}),
        }),
      },
    });
    try {
      await env.start();
      const planThread = env.chat("plan:");
      lastActivityAt = env.now();

      // Advance past the 25-minute stall threshold with stopConfirmed=false -> stays running
      env.pass(30 * 60_000);
      await env.driver.reconcileRunningRuns();
      await env.driver.settled();
      expect(env.stages().find((s) => s.threadId === planThread)?.status).toBe("running");

      // Now confirm stop -> stage fails cleanly and replacement spawns
      stopConfirmed = true;
      await env.driver.reconcileRunningRuns();
      await env.driver.settled();
      expect(env.stages().find((s) => s.threadId === planThread)?.status).toBe("failed");
      expect(env.spawned.length).toBeGreaterThanOrEqual(2);
    } finally {
      env.close();
    }
  });
});
