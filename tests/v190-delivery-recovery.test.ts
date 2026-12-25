import { describe, expect, it, vi } from "vitest";
import { classifyDeliveryFailure, TRANSIENT_GIT_STEP_MARKER, WORKING_COPY_FAULT_MARKER } from "@/src/modules/execution-pool";
import { driverWithAgents, RECEIPT } from "./fixtures/driver";

describe("v1.9.0 delivery recovery classifier", () => {
  it("classifies transient, owner-only, secret-scan, and agent-fixable delivery errors accurately", () => {
    expect(classifyDeliveryFailure("ETIMEDOUT while pushing to origin")).toMatchObject({ kind: "transient", retryOnce: true });
    expect(classifyDeliveryFailure(TRANSIENT_GIT_STEP_MARKER + ": Permission denied on index.lock")).toMatchObject({ kind: "transient", retryOnce: true });
    expect(classifyDeliveryFailure("403 forbidden: protected branch rule")).toMatchObject({ kind: "owner-only", retryOnce: false });
    expect(classifyDeliveryFailure("Secret scan found 1 possible secret at src/app.ts:403")).toMatchObject({ kind: "agent-fixable", retryOnce: false });
    expect(classifyDeliveryFailure("pre-push hook failed: lint error")).toMatchObject({ kind: "agent-fixable", retryOnce: false });
    expect(classifyDeliveryFailure(WORKING_COPY_FAULT_MARKER + ": lock")).toMatchObject({ kind: "owner-only", retryOnce: true });
  });
});

describe("v2 driver transient delivery retry-once", () => {
  it("retries delivery once after a transient failure and succeeds without stopping the run", async () => {
    let calls = 0;
    const deliverAndCleanup = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return {
          ...RECEIPT,
          ok: false,
          pushed: false,
          summary: "connection reset by peer",
          error: "connection reset by peer",
        };
      }
      return RECEIPT;
    });
    const env = driverWithAgents({ delivery: { deliverAndCleanup } });
    try {
      await env.start();
      await env.handIn("plan:", {
        status: "pass",
        summary: "Plan ready.",
        slices: [{ id: "core", title: "Core", task: "Fix", ownsPaths: ["src/sum.ts"], dependsOn: [], doneWhen: ["ok"] }],
      });
      await env.handIn("code:s-core", { status: "pass", summary: "Done." });
      await env.handIn("review:r0", { status: "pass", summary: "Green.", blockers: [] });
      await env.driver.settled();

      expect(deliverAndCleanup).toHaveBeenCalledTimes(2);
      expect(env.run().status).toBe("completed");
    } finally {
      env.close();
    }
  });
});
