import { describe, expect, it } from "vitest";
import { driverWithAgents } from "./fixtures/driver";

describe("the message about the end of a v2 run", () => {
  it("notifies the owner chat on final delivery and includes the recorded lesson + hindsight_retain hint", async () => {
    const env = driverWithAgents();
    try {
      await env.start();
      await env.handIn("plan:", {
        status: "pass",
        summary: "One slice.",
        slices: [{ id: "core", title: "Core", task: "Fix sum", ownsPaths: ["src/sum.ts"], dependsOn: [], doneWhen: ["ok"] }],
      });
      await env.handIn("code:s-core", { status: "pass", summary: "Coded." });
      await env.handIn("review:r0", {
        status: "fail",
        summary: "Off by one.",
        blockers: [{ problem: "src/sum.ts:3 off by one", sliceId: "core" }],
      });
      await env.handIn("review_fix:", {
        status: "pass",
        summary: "Fixed off-by-one.",
        lesson: "Always verify inclusive bounds in sum loops.",
      });
      await env.handIn("review:r1", { status: "pass", summary: "Green.", blockers: [] });
      await env.driver.settled();

      expect(env.run().status).toBe("completed");
      expect(env.notices).toHaveLength(1);
      expect(env.notices[0]!.title).toContain("прогон доставлен");
      expect(env.notices[0]!.body).toContain("Always verify inclusive bounds in sum loops.");
      expect(env.notices[0]!.body).toContain("hindsight_retain");
    } finally {
      env.close();
    }
  });
});
