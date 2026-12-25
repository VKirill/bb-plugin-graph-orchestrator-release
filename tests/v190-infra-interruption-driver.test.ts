import { describe, expect, it } from "vitest";
import { driverWithAgents } from "./fixtures/driver";

describe("v2 infrastructure interruption driver handling", () => {
  it("retries a failed or archived coder chat without consuming buildFixCount or reviewRound", async () => {
    const env = driverWithAgents();
    try {
      await env.start();
      await env.handIn("plan:", {
        status: "pass",
        summary: "One slice.",
        slices: [{ id: "core", title: "Core", task: "Implement", ownsPaths: ["src/sum.ts"], dependsOn: [], doneWhen: ["ok"] }],
      });
      const firstCoder = env.chat("code:s-core");
      await env.driver.handleThreadFailed(firstCoder, "provider 503 overload");
      await env.driver.settled();

      // Retry spawns a fresh coder chat without burning buildFixCount or reviewRound
      expect(env.run().buildFixCount).toBe(0);
      expect(env.run().reviewRound).toBe(0);
      const secondCoder = env.chat("code:s-core");
      expect(secondCoder).not.toBe(firstCoder);

      // Archiving the replacement also retries cleanly up to agent retry limit
      await env.driver.handleThreadArchived(secondCoder);
      await env.driver.settled();
      expect(env.run().buildFixCount).toBe(0);
      expect(env.run().reviewRound).toBe(0);
    } finally {
      env.close();
    }
  });
});
