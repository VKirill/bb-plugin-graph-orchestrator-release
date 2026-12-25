import { describe, expect, it } from "vitest";
import { driverWithAgents } from "./fixtures/driver";

describe("an answer in words from the owner on continue", () => {
  it("stores the owner's answer and forwards it into the next stage prompt after awaiting_human", async () => {
    const env = driverWithAgents();
    try {
      await env.start();
      await env.handIn("plan:", {
        status: "needs_owner",
        summary: "Need format decision.",
        ownerNeed: "Should output be JSON or CSV?",
      });
      expect(env.run().status).toBe("awaiting_human");
      expect(env.notices.at(-1)?.title).toContain("прогон остановлен");

      const resumed = await env.driver.controlRun(
        { runId: env.run().runId, action: "continue", answer: "Use JSON with UTF-8." },
        "ui_owner_click",
      );
      expect(resumed.ok).toBe(true);
      await env.driver.settled();

      expect(env.run().status).toBe("running");
      expect(env.prompt("plan:")).toContain("Use JSON with UTF-8.");
    } finally {
      env.close();
    }
  });
});
