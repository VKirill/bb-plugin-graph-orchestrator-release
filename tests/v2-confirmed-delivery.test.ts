import { expect, it, vi } from "vitest";
import type { V2DriverDeps } from "@/src/modules/execution-pool/server";
import { driverWithAgents, RECEIPT, RUN_ID } from "./fixtures/driver";

it.each(["current", "legacy"])("[7bb7cfbdcf88] recovers a successful retry before cleanup returns (%s record)", async (record) => {
  let confirm!: () => void;
  const confirmed = new Promise<void>((resolve) => { confirm = resolve; });
  const deliverAndCleanup = vi.fn<V2DriverDeps["delivery"]["deliverAndCleanup"]>()
    .mockResolvedValueOnce({ ...RECEIPT, ok: false, commitSha: null, pushed: false, worktreeCleaned: false,
      summary: "Permission denied", error: "Permission denied" })
    .mockImplementationOnce(async ({ onDelivered }) => {
      onDelivered?.();
      confirm();
      return new Promise<never>(() => undefined);
    });
  const env = driverWithAgents({ delivery: { deliverAndCleanup } });
  try {
    await env.start();
    await env.handIn("plan:", {
      status: "pass", summary: "One slice",
      slices: [{ id: "core", title: "Core", task: "Code core", ownsPaths: ["src/core.ts"], dependsOn: [], doneWhen: ["ok"] }],
    });
    await env.handIn("code:", { status: "pass", summary: "Coded" });
    await env.handIn("review:", { status: "pass", summary: "Approved", blockers: [] });
    expect(env.run()).toMatchObject({ stopReason: "delivery_failed", delivery: { ok: false } });
    const previousFailure = env.run().delivery;
    await env.driver.controlRun({ runId: RUN_ID, action: "continue" }, "ui_owner_click");
    await confirmed;
    expect(env.run().delivery).toMatchObject({ ok: true, skipped: false });
    expect(env.run().delivery?.error).toBeUndefined();
    // Older hubs persisted only deliveredAt, leaving the failed receipt alongside it.
    if (record === "legacy") env.runs.updateRun(RUN_ID, { delivery: previousFailure });
    expect(env.run().runWorkspace?.deliveredAt).toEqual(expect.any(Number));

    const restart = driverWithAgents({ runs: env.runs, delivery: { deliverAndCleanup } });
    try {
      await restart.driver.reconcileRunningRuns();
      await restart.driver.settled();
      expect(deliverAndCleanup).toHaveBeenCalledTimes(2);
      expect(env.run()).toMatchObject({ status: "completed", stopReason: null, delivery: { ok: true, skipped: false } });
      expect(env.run().delivery?.error).toBeUndefined();
      expect(env.stages().at(-1)).toMatchObject({ stage: "delivery", verdict: "pass" });
    } finally {
      restart.close();
    }
  } finally {
    env.close();
  }
});

it.each(["exception", "failed receipt"])("keeps the confirmed PR after a later %s, even on continue", async (failure) => {
  const pr = {
    url: "https://github.com/org/repo/pull/42", commit: "c".repeat(40),
    baseBranch: "main", goesLive: false, releasedAt: null,
  };
  const deliverAndCleanup = vi.fn<V2DriverDeps["delivery"]["deliverAndCleanup"]>(async ({ onPullRequest }) => {
    onPullRequest?.(pr);
    const error = "Network timeout posting the PR comment";
    if (failure === "exception") throw new Error(error);
    return { ...RECEIPT, ok: false, commitSha: null, pushed: false, worktreeCleaned: false, summary: error, error };
  });
  const env = driverWithAgents({ delivery: { deliverAndCleanup } });
  try {
    await env.start();
    await env.handIn("plan:", {
      status: "pass", summary: "One slice",
      slices: [{ id: "core", title: "Core", task: "Code core", ownsPaths: ["src/core.ts"], dependsOn: [], doneWhen: ["ok"] }],
    });
    await env.handIn("code:s-core", { status: "pass", summary: "Coded" });
    await env.handIn("review:r0", { status: "pass", summary: "Approved", blockers: [] });

    const finished = env.run();
    await env.driver.controlRun({ runId: RUN_ID, action: "continue" }, "ui_owner_click");
    await env.driver.reconcileRunningRuns();
    await env.driver.settled();
    expect(deliverAndCleanup).toHaveBeenCalledTimes(1);
    expect(finished).toMatchObject({
      status: "completed", stopReason: null,
      delivery: { ok: true, skipped: false, pushed: true, prUrl: pr.url, pullRequest: pr },
    });
    expect(env.run().delivery).toEqual(finished.delivery);
    expect(env.stages().at(-1)).toMatchObject({ stage: "delivery", verdict: "pass" });
    expect(env.notices).toHaveLength(1);
    expect(env.notices[0]?.body).toContain(pr.url);
  } finally {
    env.close();
  }
});
