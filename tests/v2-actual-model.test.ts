import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createCoreBridgeService } from "@/src/modules/core-bridge/server";
import { describe, expect, it, vi } from "vitest";
import { driverWithAgents, RECEIPT } from "./fixtures/driver";

const oneSlice = {
  status: "pass", summary: "One slice",
  slices: [{ id: "core", title: "Core", task: "Code core", ownsPaths: ["src/core.ts"], dependsOn: [], doneWhen: ["ok"] }],
};
const defect = "src/core.ts:5 refunds are counted twice";
const rejected = { status: "fail", summary: "Wrong total", blockers: [{ problem: defect, sliceId: "core" }] };
const coded = { status: "pass", summary: "Coded" };

async function firstReview(env: ReturnType<typeof driverWithAgents>) {
  await env.start();
  await env.handIn("plan:", oneSlice);
  await env.handIn("code:", coded);
}

describe("v2 review decisions after readiness and retries", () => {
  it.each([1, 2])("[c6088d469e20][3ec95defdca9] rejects a dependent fail on warm readiness poll %i", async (at) => {
    let coder: string | undefined;
    let checking = false;
    let polls = 0;
    const env = driverWithAgents({
      bridge: {
        inspectThreadCompletion: async ({ threadId }) => ({
          threadId, state: "idle", error: null, output: "Done.",
          ...(threadId === coder && !checking ? { providerId: "google", model: "gemini-4-hydrogen" } : {}),
          ...(threadId === coder && checking && ++polls === at ? { providerId: "codex", model: "gpt-6.3-astra" } : {}),
        }),
      },
    });
    try {
      await env.start();
      await env.handIn("plan:", oneSlice);
      coder = env.chat("code:");
      await env.handIn("code:", coded); // BB first confirms Gemini, then corrects it during readiness.
      checking = true;
      await env.handIn("review:r0", rejected);
      expect(env.run()).toMatchObject({ status: "awaiting_human", stopReason: "review_unavailable", reviewRound: 0, reviewFixCount: 0 });
      expect(env.stages().at(-1)).toMatchObject({ stage: "review", verdict: "unavailable" });
      expect(env.continued).toHaveLength(0);
    } finally {
      env.close();
    }
  });

  it.each(["full", "none", "incremental"])("[944fb30c3fff] matches the reader and prompt to a %s patch", async (scope) => {
    let repair = false;
    let reviewer: string | undefined;
    const tree = "a".repeat(40);
    const env = driverWithAgents({
      models: {
        fillOpenRoles: async (roles) => repair
          ? { ...roles, coder: roles["fixer-strong"], critic: roles.coder, planner: roles.critic }
          : roles,
      },
      checks: {
        execute: async () => ({
          ok: true, summary: "Checks passed",
          reviewChange: repair && scope === "none" ? null : {
            patchPath: "change.diff", baseCommit: "c".repeat(40), tree: repair && scope === "incremental" ? "b".repeat(40) : tree,
            round: repair ? "r1" : "r0", fileCount: 1, added: 1, deleted: 0, files: [],
            ...(repair && scope === "incremental" ? { incrementalFromTree: tree } : {}),
          },
        }),
      },
      bridge: {
        inspectThreadCompletion: async ({ threadId }) => ({
          threadId, state: "idle", output: "Done.", error: null,
          // Even if another reviewer was selected, BB may substitute the original writer.
          ...(threadId === reviewer ? { providerId: "google", model: "gemini-4-hydrogen" } : {}),
        }),
      },
    });
    try {
      await firstReview(env);
      repair = true;
      await env.handIn("review:r0", rejected);
      await env.handIn("review_fix:", coded);
      reviewer = env.chat("review:r1");
      const selected = env.stages().at(-1);
      const prompt = env.prompt("review:r1");
      await env.handIn("review:r1", { status: "pass", summary: "Approved", blockers: [] });
      if (scope === "incremental") {
        expect(selected?.providerId).toBe("google");
        expect(prompt).toContain("only what changed");
        expect(env.run().status).toBe("completed");
      } else {
        expect(env.run()).toMatchObject({ status: "awaiting_human", stopReason: "review_unavailable", delivery: null });
        expect(selected?.providerId).toBe("codex");
        expect(prompt).not.toContain("only what changed");
        expect(prompt).toContain("whole run");
      }
    } finally {
      env.close();
    }
  });

  it("[62738fb43edb] sends unresolved defects to the replacement for a silent re-review", async () => {
    let silent: string | undefined;
    const tree = "a".repeat(40);
    const env = driverWithAgents({
      checks: {
        execute: async ({ run }) => ({
          ok: true, summary: "Checks passed",
          reviewChange: {
            patchPath: "change.diff", baseCommit: "c".repeat(40), tree: run.fixRound ? "b".repeat(40) : tree,
            round: "r" + run.fixRound, fileCount: 1, added: 1, deleted: 0, files: [],
            ...(run.fixRound ? { incrementalFromTree: tree } : {}),
          },
        }),
      },
      bridge: {
        continueThread: async ({ threadId }) => threadId !== silent,
        inspectThreadCompletion: async ({ threadId }) => ({
          threadId, state: "idle", output: "Done.", error: null, lastActivityAt: null,
        }),
      },
    });
    try {
      await firstReview(env);
      await env.handIn("review:r0", rejected);
      await env.handIn("review_fix:", coded);
      silent = env.chat("review:r1-1");
      await env.driver.handleThreadIdle(silent, "Done.");
      await env.driver.settled();
      expect(env.chat("review:r1-2")).not.toBe(silent);
      expect(env.prompt("review:r1-2")).toContain(defect);
      expect(env.prompt("review:r1-2")).toContain("only what changed");
      expect(env.run().reviewRound).toBe(1);
    } finally {
      env.close();
    }
  });
});

describe("v2 review independence uses the model BB actually ran", () => {
  it.each([
    { before: { providerId: "codex" }, after: {}, expected: { providerId: "codex" } },
    { before: { providerId: "codex", model: "gpt-6.3-astra" }, after: { providerId: "google" }, expected: { providerId: "google", model: null } },
  ])("[922c19e057fc][cfed646b59a6] reconciles a partial stop snapshot: $expected", async ({ before, after, expected }) => {
    let stopped = false;
    const runtime = createCoreBridgeService({
      sdk: { threads: {
        get: async () => stopped ? { status: "idle", ...after } : { status: "running", ...before },
        stop: async () => { stopped = true; },
      } },
      onDispose: () => undefined,
    } as unknown as BbPluginApi);
    const snapshot = await runtime.inspectThreadCompletion({ threadId: "writer", stopIfActive: true });
    expect(snapshot).toMatchObject({ state: "idle", stopConfirmed: true, ...expected });
  });

  it.each(["spawn", "completion"])("blocks delivery when BB reports a same-maker critic at %s", async (when) => {
    const deliverAndCleanup = vi.fn(async () => RECEIPT);
    const actual = { providerId: "google", model: "gemini-4-neon" };
    const env = driverWithAgents({
      delivery: { deliverAndCleanup },
      bridge: {
        spawnRoleThread: async ({ role }) => ({
          threadId: "thr-" + role, reused: false, via: "stock-sqlite-key", policyEnforcement: "stock-advisory",
          ...(role === "critic" && when === "spawn" ? actual : {}),
        }),
        inspectThreadCompletion: async ({ threadId }) => ({
          threadId, state: "idle", output: "Done.", error: null,
          ...(threadId === "thr-critic" && when === "completion" ? actual : { providerId: null, model: " " }),
        }),
      },
    });
    try {
      await env.start();
      await env.handIn("plan:", {
        status: "pass", summary: "One slice",
        slices: [{ id: "core", title: "Core", task: "Code core", ownsPaths: ["src/core.ts"], dependsOn: [], doneWhen: ["ok"] }],
      });
      await env.handIn("code:", { status: "pass", summary: "Coded" });
      expect(env.stages().find((s) => s.stage === "code")?.model).toBe("gemini-4-hydrogen");
      if (when === "completion") {
        expect(env.stages().find((s) => s.stage === "review")?.model).toBe("gpt-6.3-astra");
      }
      await env.handIn("review:", { status: "pass", summary: "Approved", blockers: [] });

      expect(deliverAndCleanup).not.toHaveBeenCalled();
      expect(env.run()).toMatchObject({ status: "awaiting_human", stopReason: "review_unavailable" });
      expect(env.stages().find((s) => s.stage === "review")).toMatchObject({ ...actual, verdict: "unavailable" });
    } finally {
      env.close();
    }
  });

  it.each([
    { when: "spawn" as const, reportedProvider: "claude-code", label: "same-maker provider only" },
    { when: "completion" as const, reportedProvider: "claude-code", label: "same-maker provider only" },
    { when: "completion" as const, reportedProvider: "opencode", label: "multi-provider proxy without model" },
  ])("[3ec95defdca9] resets stale model when BB reports $label ($reportedProvider) at $when", async ({ when, reportedProvider }) => {
    const deliverAndCleanup = vi.fn(async () => RECEIPT);
    const env = driverWithAgents({
      models: {
        fillOpenRoles: async () => ({
          planner: { providerId: "google", model: "gemini-4-hydrogen", reasoningLevel: "medium" },
          coder: { providerId: "claude-code", model: "claude-opus-5-6", reasoningLevel: "high" },
          critic: { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "medium" },
          "fixer-strong": { providerId: "claude-code", model: "claude-opus-5-6", reasoningLevel: "high" },
        }),
      },
      delivery: { deliverAndCleanup },
      bridge: {
        spawnRoleThread: async ({ role }) => ({
          threadId: "thr-" + role,
          reused: false,
          via: "stock-sqlite-key",
          policyEnforcement: "stock-advisory",
          ...(role === "critic" && when === "spawn" ? { providerId: reportedProvider } : {}),
        }),
        inspectThreadCompletion: async ({ threadId }) => ({
          threadId,
          state: "idle",
          output: "Done.",
          error: null,
          ...(threadId === "thr-critic" && when === "completion" ? { providerId: reportedProvider, model: null } : {}),
        }),
      },
    });
    try {
      await env.start();
      await env.handIn("plan:", {
        status: "pass",
        summary: "One slice",
        slices: [{ id: "core", title: "Core", task: "Code core", ownsPaths: ["src/core.ts"], dependsOn: [], doneWhen: ["ok"] }],
      });
      await env.handIn("code:", { status: "pass", summary: "Coded" });
      await env.handIn("review:", { status: "pass", summary: "Approved", blockers: [] });

      expect(deliverAndCleanup).not.toHaveBeenCalled();
      expect(env.run()).toMatchObject({ status: "awaiting_human", stopReason: "review_unavailable" });
      expect(env.stages().find((s) => s.stage === "review")).toMatchObject({
        providerId: reportedProvider,
        model: null,
        verdict: "unavailable",
      });
    } finally {
      env.close();
    }
  });

  it.each(["spawn", "readiness", "waiting", "verdict recheck"])("[a6072c724dfd][922c19e057fc][c34423ac97ab] retains a provider reported only at %s across review retries", async (when) => {
    const deliverAndCleanup = vi.fn(async () => RECEIPT);
    let reviewTurn = 0;
    let polls = 0;
    const env = driverWithAgents({
      delivery: { deliverAndCleanup },
      bridge: {
        spawnRoleThread: async ({ role }) => ({
          threadId: "thr-" + role,
          reused: false,
          via: "stock-sqlite-key",
          policyEnforcement: "stock-advisory",
          // BB substitutes Google without naming a model for the critic thread
          ...(role === "critic" && when === "spawn" ? { providerId: "google" } : {}),
        }),
        inspectThreadCompletion: async ({ threadId }) => {
          const poll = threadId === "thr-critic" ? ++polls : 0;
          const google = (when === "readiness" && poll === 2) ||
            (when === "waiting" && poll === 4) || (when === "verdict recheck" && poll === 5);
          return {
            threadId, state: "idle", error: null,
            output: reviewTurn === 0 ? "Still reading without verdict." : "Approved.",
            lastActivityAt: null, providerId: google ? "google" : null, model: null,
          };
        },
      },
    });
    try {
      await env.start();
      await env.handIn("plan:", {
        status: "pass",
        summary: "One slice",
        slices: [{ id: "core", title: "Core", task: "Code core", ownsPaths: ["src/core.ts"], dependsOn: [], doneWhen: ["ok"] }],
      });
      await env.handIn("code:", { status: "pass", summary: "Coded" });

      // First review turn ends without a verdict -> driver continues the same review chat (review:r0-2)
      const reviewThread = env.chat("review:r0-1");
      await env.driver.handleThreadIdle(reviewThread, "Still reading without verdict.");
      await env.driver.settled();

      if (when === "waiting") await env.driver.reconcileRunningRuns();
      const retryReview = env.stages().find((s) => s.stageKey === "review:r0-2")!;
      expect(retryReview).toMatchObject({ threadId: reviewThread, status: "running" });
      if (when !== "verdict recheck") expect(retryReview).toMatchObject({ providerId: "google", model: null });

      // Second review turn submits pass -> MUST NOT substitute planned codex/gpt model; delivery MUST be blocked
      reviewTurn = 1;
      await env.handIn("review:r0-2", { status: "pass", summary: "Approved", blockers: [] });

      expect(deliverAndCleanup).not.toHaveBeenCalled();
      expect(env.run()).toMatchObject({ status: "awaiting_human", stopReason: "review_unavailable" });
      expect(env.stages().find((s) => s.stageKey === "review:r0-2")).toMatchObject({
        providerId: "google",
        model: null,
        verdict: "unavailable",
      });
    } finally {
      env.close();
    }
  });

  it.each([
    ["failed", "first"], ["cancelled", "first"], ["failed", "late"], ["failed", "quiet"], ["failed", "before stop"],
  ] as const)(
    "[533591b9f8b2][3ec95defdca9][44eb88d1e5fd] records actual BB model on %s coder stage (%s observation)",
    async (outcome, when) => {
      let polls = 0;
      const deliverAndCleanup = vi.fn(async () => RECEIPT);
      let codeCount = 0;
      let stopped = false;
      const runtime = createCoreBridgeService({
        sdk: { threads: {
          get: async () => stopped ? { status: "idle" } : { status: "running", providerId: "codex", model: "gpt-6.3-astra" },
          stop: async () => { stopped = true; },
        } },
        onDispose: () => undefined,
      } as unknown as BbPluginApi);
      const env = driverWithAgents({
        models: {
          // Only Google (coder) and Codex (critic) are configured -> if Codex touched the copy, no independent reviewer exists
          fillOpenRoles: async () => ({
            planner: { providerId: "google", model: "gemini-4-hydrogen", reasoningLevel: "medium" },
            coder: { providerId: "google", model: "gemini-4-hydrogen", reasoningLevel: "medium" },
            critic: { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "medium" },
            "fixer-strong": null,
          }),
        },
        delivery: { deliverAndCleanup },
        bridge: {
          spawnRoleThread: async ({ role, threadKey }) => {
            if (role === "code-worker") codeCount += 1;
            return {
              threadId: "thr-" + threadKey,
              reused: false,
              via: "stock-sqlite-key",
              policyEnforcement: "stock-advisory",
            };
          },
          inspectThreadCompletion: async ({ threadId, stopIfActive }) => {
            // First coder was assigned Gemini, but BB actually ran it on Codex
            if (threadId.includes("code:s-core-1")) {
              if (when === "before stop" && stopIfActive) return runtime.inspectThreadCompletion({ threadId, stopIfActive });
              const observed = when === "quiet" ? stopIfActive : when !== "before stop" && ++polls === (when === "first" ? 1 : 2);
              return {
                threadId,
                state: outcome === "failed" ? "failed" : "running",
                output: null,
                error: outcome === "failed" ? "Codex crashed mid-edit" : null,
                ...(stopIfActive ? { stopAttempted: true, stopConfirmed: true } : {}),
                ...(observed ? { providerId: "codex", model: "gpt-6.3-astra" } : {}),
              };
            }
            return {
              threadId,
              state: "idle",
              output: "Done.",
              error: null,
              providerId: null,
              model: null,
            };
          },
        },
      });
      try {
        await env.start();
        await env.handIn("plan:", {
          status: "pass",
          summary: "One slice",
          slices: [{ id: "core", title: "Core", task: "Code core", ownsPaths: ["src/core.ts"], dependsOn: [], doneWhen: ["ok"] }],
        });

        const firstCoderThread = env.chat("code:s-core-1");
        if (outcome === "failed") {
          await env.driver.handleThreadFailed(firstCoderThread, "Codex crashed mid-edit");
          await env.driver.settled();
        } else {
          const paused = await env.driver.controlRun({ runId: env.run().runId, action: "pause" }, "ui_owner_click");
          expect(paused.ok).toBe(true);
          const resumed = await env.driver.controlRun({ runId: env.run().runId, action: "resume" }, "ui_owner_click");
          expect(resumed.ok).toBe(true);
          await env.driver.settled();
        }

        // First coder stage MUST record Codex (the actual model), not the originally requested Gemini
        expect(env.stages().find((s) => s.stageKey === "code:s-core-1")).toMatchObject({
          status: outcome,
          providerId: "codex",
          model: "gpt-6.3-astra",
        });

        // Second coder completes on Gemini
        expect(codeCount).toBe(2);
        await env.handIn("code:s-core-2", { status: "pass", summary: "Finished on Gemini" });

        // Because Codex touched the copy in code:s-core-1 and Gemini in code:s-core-2, Codex MUST NOT be allowed to review
        expect(deliverAndCleanup).not.toHaveBeenCalled();
        expect(env.run()).toMatchObject({ status: "awaiting_human", stopReason: "review_unavailable" });
        expect(env.stages().find((s) => s.stage === "review")).toMatchObject({
          status: "completed",
          verdict: "unavailable",
        });
      } finally {
        env.close();
      }
    },
  );
});
