import { describe, expect, it } from "vitest";
import { driverWithAgents } from "./fixtures/driver";

describe("v2 runs that end", () => {
  it("closes open runs when their owner chat is deleted", async () => {
    const env = driverWithAgents();
    try {
      await env.start({ threadId: "thr-owner" });
      expect(env.run().status).toBe("running");

      await env.driver.handleThreadDeleted("thr-owner");
      await env.driver.settled();
      expect(env.run().status).toBe("closed");
      expect(env.run().error).toContain("Чат владельца удалён");
    } finally {
      env.close();
    }
  });

  it("rejects stale seenUpdatedAt on controlRun and accepts the fresh updatedAt", async () => {
    const env = driverWithAgents();
    try {
      await env.start();
      const current = env.run();
      const stale = await env.driver.controlRun(
        { runId: current.runId, action: "pause", seenUpdatedAt: current.updatedAt - 1 },
        "ui_owner_click",
      );
      expect(stale).toMatchObject({ ok: false, reasonCode: "stale_view" });

      const fresh = await env.driver.controlRun(
        { runId: current.runId, action: "pause", seenUpdatedAt: current.updatedAt },
        "ui_owner_click",
      );
      expect(fresh).toMatchObject({ ok: true, run: { status: "paused" } });
    } finally {
      env.close();
    }
  });
});
