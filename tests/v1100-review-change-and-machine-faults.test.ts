import { describe, expect, it, vi } from "vitest";
import { driverWithAgents } from "./fixtures/driver";

describe("review change and Stage-0 machine faults in v2", () => {
  it("keeps the Stage-0 stage open on stage0_infrastructure_wait and completes it once the machine answers on reconcile", async () => {
    let online = false;
    const execute = vi.fn(async () => {
      if (!online) return { ok: false, error: "stage0_infrastructure_wait: host offline" };
      return {
        ok: true,
        summary: "STAGE0 check=test exit=0",
        reviewChange: {
          patchPath: ".orchestrator/review-change.diff",
          baseCommit: "a".repeat(40),
          tree: "b".repeat(40),
          headCommit: "a".repeat(40),
          round: "0",
          fileCount: 1,
          added: 2,
          deleted: 1,
          files: [{ path: "src/sum.ts", added: 2, deleted: 1, omitted: false }],
        },
      };
    });

    const env = driverWithAgents({ checks: { execute } });
    try {
      await env.start();
      await env.handIn("plan:", {
        status: "pass",
        summary: "One slice.",
        slices: [{ id: "core", title: "Core", task: "Fix", ownsPaths: ["src/sum.ts"], dependsOn: [], doneWhen: ["ok"] }],
      });
      await env.handIn("code:s-core", { status: "pass", summary: "Coded." });

      // Machine was offline: stage0 remains running, run does NOT burn buildFixCount
      const stage0 = env.stages().find((s) => s.stage === "stage0");
      expect(stage0?.status).toBe("running");
      expect(env.run().buildFixCount).toBe(0);

      // Machine comes back online -> reconcile reruns Stage-0, stores reviewChange, and spawns review
      online = true;
      await env.driver.reconcileRunningRuns();
      await env.driver.settled();

      expect(env.stages().find((s) => s.stage === "stage0")?.status).toBe("completed");
      expect(env.run().reviewChange?.tree).toBe("b".repeat(40));
      expect(env.stages().some((s) => s.stage === "review")).toBe(true);
    } finally {
      env.close();
    }
  });
});
