import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { runWorkspaceSchema } from "@/src/contracts/run-workspace-schemas";
import { v2RunRecordSchema, v2StageRecordSchema } from "@/src/contracts/v2-schemas";
import { createCoreBridgeService } from "@/src/modules/core-bridge/server";
import { planV2Next } from "@/src/modules/execution-pool";
import {
  createRunWorkspaceService,
  createV2DriverService,
  v2RunCopies,
} from "@/src/modules/execution-pool/server";
import {
  createSettingsKvRepo,
  createSettingsService,
  DEFAULT_GIT_DELIVERY_SETTINGS,
  DEFAULT_ORCHESTRATOR_SETTINGS,
} from "@/src/modules/pm-room/server";
import { ALL_MIGRATION_STATEMENTS } from "@/src/shared/earlier-tables";
import { driverWithAgents, RECEIPT } from "./fixtures/driver";

function makeMemoryDb(): { db: Database.Database; bb: BbPluginApi } {
  const db = new Database(":memory:");
  for (const sql of ALL_MIGRATION_STATEMENTS) db.exec(sql);
  const bb = {
    storage: {
      database: () => db,
      migrate: (target: Database.Database, statements: readonly string[]) => {
        for (const s of statements) target.exec(s);
      },
    },
  } as unknown as BbPluginApi;
  return { db, bb };
}

describe("v2 review-gate rework fixes", () => {
  it("[d9f4d276ad8b] consumes each owner message once across runs, continues, and hub restarts", async () => {
    let ownerMsgAt = 10_000;
    const env = driverWithAgents({
      nowFn: (() => {
        let t = 5_000;
        return () => (t += 100);
      })(),
      bridge: {
        readOwnerWords: async () => [{ at: ownerMsgAt, text: "Try again" }],
      },
    });
    try {
      // Seed a stopped run at stoppedAt=8_000 in thr-owner
      env.runs.createRun({
        runId: "run-stopped-1",
        projectId: "proj",
        parentThreadId: "thr-owner",
        title: "Stopped run",
        goal: "Original task",
        status: "awaiting_human",
        stage: "review_change",
        stoppedAt: 8_000,
        stopReason: "review_limit",
      });

      // Owner message at 10_000 authorizes the first new run
      const first = await env.start({ runId: "run-second", threadId: "thr-owner" }, "agent");
      expect(first.ok).toBe(true);
      expect(env.run("run-second").data.spentOwnerMessageAt).toBe(10_000);

      // The SAME owner message (10_000) cannot authorize a second new run
      const second = await env.start({ runId: "run-third", threadId: "thr-owner" }, "agent");
      expect(second.ok).toBe(false);
      expect(second.reasonCode).toBe("owner_answer_required");

      // Nor can the SAME owner message authorize continuing run-stopped-1
      const cont = await env.driver.controlRun({ runId: "run-stopped-1", action: "continue" }, "agent");
      expect(cont.ok).toBe(false);
      expect(cont.reasonCode).toBe("owner_answer_required");

      // After a simulated restart (fresh driver on same SQLite DB), the spent mark still blocks reuse
      const restarted = createV2DriverService({
        runs: env.runs,
        bridge: {
          readOwnerWords: async () => [{ at: ownerMsgAt, text: "Try again" }],
          beginOperation: () => () => undefined,
          publishRealtime: () => undefined,
        } as never,
        checks: { execute: async () => ({ ok: true }) },
        delivery: { deliverAndCleanup: async () => { throw new Error("unused"); } },
        release: { release: async () => ({ ok: true, behind: null }) },
        workspace: {
          prepare: async () => { throw new Error("should not reach prepare"); },
          restoreReviewedFiles: async () => ({ files: [], savedAs: null }),
          release: async () => ({ released: true, reason: null }),
          releaseFinished: async () => ({}),
        },
        lessons: env.lessons,
        settings: { getSettings: async () => DEFAULT_ORCHESTRATOR_SETTINGS },
        models: { fillOpenRoles: async (m) => m },
        sections: { findSection: async () => { throw new Error("unused"); } },
      });
      const afterRestart = await restarted.startRun(
        { runId: "run-after-restart", projectId: "proj", threadId: "thr-owner", title: "Restart", goal: "Retry" },
        "agent",
      );
      expect(afterRestart.ok).toBe(false);
      expect(afterRestart.reasonCode).toBe("owner_answer_required");

      // A genuinely newer owner message (12_000) authorizes exactly one more run
      ownerMsgAt = 12_000;
      const third = await env.start({ runId: "run-third", threadId: "thr-owner" }, "agent");
      expect(third.ok).toBe(true);
      expect(env.run("run-third").data.spentOwnerMessageAt).toBe(12_000);

      const fourth = await env.start({ runId: "run-fourth", threadId: "thr-owner" }, "agent");
      expect(fourth.ok).toBe(false);
      expect(fourth.reasonCode).toBe("owner_answer_required");
    } finally {
      env.close();
    }
  });

  it("[603e6c02135e] unproven CLI/RPC startRun reads owner words from the stopped run chat, not a caller-supplied chat", async () => {
    const readFrom: string[] = [];
    const env = driverWithAgents({
      bridge: {
        readOwnerWords: async ({ threadId }) => {
          readFrom.push(threadId);
          // Owner wrote recently in thr-decoy, NOT in thr-owner where the stop happened
          return threadId === "thr-decoy" ? [{ at: 99_999, text: "unrelated chat" }] : [];
        },
      },
    });
    try {
      env.runs.createRun({
        runId: "run-stopped-owner",
        projectId: "proj",
        parentThreadId: "thr-owner",
        title: "Stopped",
        goal: "Goal",
        status: "awaiting_human",
        stage: "review_change",
        stoppedAt: 5_000,
        stopReason: "review_limit",
      });

      const attempt = await env.start({ runId: "run-decoy", threadId: "thr-decoy" }, "cli");
      expect(attempt.ok).toBe(false);
      expect(attempt.reasonCode).toBe("owner_answer_required");
      expect(readFrom).toEqual(["thr-owner"]);
    } finally {
      env.close();
    }
  });

  it("[46d4ceb778bf] refuses starting when workspace.prepare falls back to shared source folder without an isolated copy", async () => {
    const env = driverWithAgents({
      workspace: {
        prepare: async () => ({
          kind: "ready",
          runWorkspace: runWorkspaceSchema.parse({
            mode: "shared",
            sourcePath: "/work/project",
            sharedReason: "own working copies are switched off in the settings",
          }),
        }),
        restoreReviewedFiles: async () => ({ files: [], savedAs: null }),
        release: async () => ({ released: true, reason: null }),
        releaseFinished: async () => ({}),
      },
    });
    try {
      const result = await env.start({ runId: "run-shared-refused" }, "ui_owner_click");
      expect(result.ok).toBe(false);
      expect(result.reasonCode).toBe("own_copy_required");
      expect(result.run).toBeNull();
      expect(env.spawned).toHaveLength(0);
    } finally {
      env.close();
    }
  });

  it("[9671e6b53458] periodic cleanup respects autoCleanupWorktree and delivery status and excludes already-removed copies", async () => {
    const removedPaths: string[] = [];
    const env = driverWithAgents();
    try {
      const copies = v2RunCopies(env.runs);
      const workspaceService = createRunWorkspaceService({
        coreBridgeService: {
          connectWorkingCopy: async () => ({ ok: true, environmentId: "env-new", unsupported: false }),
          disconnectWorkingCopy: async () => ({ ok: true, archivedThreads: 0 }),
        },
        hostCaller: {
          inspectRunSource: async () => { throw new Error("unused"); },
          createRunWorkspace: async () => { throw new Error("unused"); },
          removeRunWorkspace: async ({ worktreePath }) => {
            removedPaths.push(worktreePath);
            return { removed: true, reason: null };
          },
          restoreReviewedFiles: async () => ({ ok: true, error: null, files: [], savedAs: null }),
          runZeroLeakWorker: async () => { throw new Error("unused"); },
          writeRunPlan: async () => ({ ok: true, error: null }),
          openReadingCopy: async () => ({ ok: false, error: "unused", workspacePath: null, worktreePath: null }),
        },
        getGitDeliverySettings: () => ({ ...DEFAULT_GIT_DELIVERY_SETTINGS, autoCleanupWorktree: true }),
        ...copies,
      });

      const makeRun = (
        runId: string,
        status: "completed" | "failed",
        autoCleanupWorktree: boolean,
        pushed: boolean,
        removedAt: number | null = null,
      ) => {
        env.runs.createRun({
          runId,
          projectId: "proj",
          hostId: "host",
          environmentId: "env-" + runId,
          workspaceRoot: "/work/copies/" + runId,
          runWorkspace: runWorkspaceSchema.parse({
            mode: "own",
            sourcePath: "/work/project",
            repoRoot: "/work/project",
            worktreePath: "/work/copies/" + runId,
            branchName: "feat/" + runId,
            baseCommit: "a".repeat(40),
            removedAt,
            delivery: {
              settings: { ...DEFAULT_GIT_DELIVERY_SETTINGS, autoCleanupWorktree },
              isBaseNamed: true,
              defaultBranch: "main",
            },
          }),
          delivery: status === "completed"
            ? {
                ok: true,
                skipped: false,
                branchName: "feat/" + runId,
                baseBranch: "main",
                commitSha: "b".repeat(40),
                pushed,
                prUrl: null,
                prCommented: false,
                mergedToBase: false,
                branchDeleted: false,
                worktreeCleaned: false,
                summary: pushed ? "pushed" : "local commit only",
              }
            : null,
          title: runId,
          goal: "Goal",
          status,
          stage: "deliver_run",
        });
      };

      // A: autoCleanupWorktree: false, unpushed -> must NOT be removed
      makeRun("run-no-auto", "completed", false, false);
      // B: autoCleanupWorktree: true, unpushed/unmerged -> must NOT be removed
      makeRun("run-unpushed", "completed", true, false);
      // C: already removed -> must be excluded from listRunsWithCopy
      makeRun("run-already-removed", "completed", true, true, 12_345);
      // D: failed run -> must NOT be auto-removed
      makeRun("run-failed", "failed", true, false);
      // E: completed, autoCleanupWorktree: true, pushed: true -> SHOULD be removed
      makeRun("run-pushed", "completed", true, true);

      const listedIds = copies.listRunsWithCopy("proj").map((r) => r.runId);
      expect(listedIds).not.toContain("run-already-removed");
      expect(listedIds).toContain("run-pushed");

      const sweep = await workspaceService.releaseFinished({ automatic: true });
      expect(removedPaths).toEqual(["/work/copies/run-pushed"]);
      expect(sweep.cleaned).toBe(1);
    } finally {
      env.close();
    }
  });

  it("[0732534d059a] keeps graph-orchestrator plugin allowed in VK required session policy for v2Stage metadata", async () => {
    const { db, bb } = makeMemoryDb();
    try {
      const capturedPolicies: Array<{ role: string; names: string[] }> = [];
      const vkBb = {
        ...bb,
        agents: {
          experimental_vkRequiredSessionPolicy: () => undefined,
        },
        sdk: {
          threads: {
            experimental_vkSpawnKeyed: async (payload: Record<string, unknown>) => {
              const policy = (payload["experimental_vkRequiredSessionPolicy"] as {
                policy?: { bbPlugins?: { names?: string[] } };
              })?.policy;
              const meta = payload["pluginMetadata"] as Record<string, unknown>;
              capturedPolicies.push({
                role: String(meta["role"]),
                names: policy?.bbPlugins?.names ?? [],
              });
              return { threadId: "vk-thr-" + String(capturedPolicies.length), reused: false };
            },
          },
        },
        onDispose: () => undefined,
      } as unknown as BbPluginApi;

      const bridge = createCoreBridgeService(vkBb);
      await bridge.spawnRoleThread({
        threadKey: "go2:r1:plan:p-1",
        role: "research-readonly",
        title: "Plan",
        prompt: "Plan it",
        projectId: "proj-1",
        access: "explore",
        extraMetadata: { v2RunId: "r1", v2StageKey: "plan:p-1", v2Stage: "plan" },
      });
      await bridge.spawnRoleThread({
        threadKey: "go2:r1:code:s-core-1",
        role: "code-worker",
        title: "Coder",
        prompt: "Code it",
        projectId: "proj-1",
        access: "change",
        extraMetadata: { v2RunId: "r1", v2StageKey: "code:s-core-1", v2Stage: "code" },
      });
      await bridge.spawnRoleThread({
        threadKey: "go2:r1:review:r0-1",
        role: "critic",
        title: "Review",
        prompt: "Review it",
        projectId: "proj-1",
        access: "review",
        extraMetadata: { v2RunId: "r1", v2StageKey: "review:r0-1", v2Stage: "review" },
      });

      expect(capturedPolicies).toHaveLength(3);
      for (const entry of capturedPolicies) {
        expect(entry.names).toContain("graph-orchestrator");
      }
    } finally {
      db.close();
    }
  });

  it("[9e57c043c720] does not advance coder or fixer stages to checks when agent ends with no result (verdict: null)", async () => {
    const stage0Spy = vi.fn(async () => ({ ok: true, summary: "STAGE0 ok" }));
    let coderReply = "I looked around and stopped without calling the form.";
    const env = driverWithAgents({
      checks: { execute: stage0Spy },
      bridge: {
        inspectThreadCompletion: async ({ threadId }) => ({
          threadId,
          state: "idle",
          output: coderReply,
          error: null,
          lastActivityAt: Date.now() + 10_000,
        }),
      },
    });
    try {
      await env.start();
      await env.handIn("plan:", {
        status: "pass",
        summary: "One slice",
        slices: [{ id: "core", title: "Core", task: "Do core", ownsPaths: ["src/core.ts"], dependsOn: [], doneWhen: ["ok"] }],
      });

      // First coder finishes idle WITHOUT submitting v2_stage_result or V2_STATUS line
      const coderThread = env.chat("code:s-core-1");
      await env.driver.handleThreadIdle(coderThread, coderReply);
      await env.driver.settled();

      // Must NOT run Stage-0! Must ask for a correction turn instead.
      expect(stage0Spy).not.toHaveBeenCalled();
      expect(env.keys()).toContain("code:s-core-2");
      expect(env.run().status).toBe("running");

      // Second silent completion (fresh reply text, still without result form) -> stops with awaiting_human (agent_failed)
      coderReply = "Still no form submitted on retry.";
      await env.driver.handleThreadIdle(env.chat("code:s-core-2"), coderReply);
      await env.driver.settled();
      expect(stage0Spy).not.toHaveBeenCalled();
      expect(env.run().status).toBe("awaiting_human");
      expect(env.run().stopReason).toBe("agent_failed");
    } finally {
      env.close();
    }
  });

  it("[9e57c043c720] pure planner also refuses advancing build_fix, review_fix, and strong_fix on verdict: null", () => {
    const baseRun = v2RunRecordSchema.parse({
      runId: "r-silent",
      projectId: "p1",
      title: "Silent fixers",
      goal: "Goal",
      status: "running",
      stage: "review_change",
      slices: [{ id: "core", title: "Core", task: "Core", ownsPaths: ["src/a.ts"], dependsOn: [], doneWhen: ["ok"] }],
      currentSliceIndex: 0,
      reviewRound: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const models = {
      coder: { providerId: "google", model: "gemini-4-hydrogen" },
      critic: { providerId: "codex", model: "gpt-6.3-astra" },
      "fixer-strong": { providerId: "claude-code", model: "claude-opus-5-6" },
    };

    for (const kind of ["build_fix", "review_fix", "strong_fix"] as const) {
      const stages = [
        v2StageRecordSchema.parse({
          runId: "r-silent",
          stageKey: kind + ":r1-1",
          stage: kind,
          sliceId: kind === "strong_fix" ? null : "core",
          threadId: "thr-fix",
          role: kind === "strong_fix" ? "fixer-strong" : "coder",
          providerId: kind === "strong_fix" ? "claude-code" : "google",
          model: kind === "strong_fix" ? "claude-opus-5-6" : "gemini-4-hydrogen",
          status: "completed",
          verdict: null,
          summary: "Ended without result",
          data: { round: kind === "build_fix" ? 0 : 1 },
          createdAt: 10,
          updatedAt: 20,
          completedAt: 20,
        }),
      ];
      const plan = planV2Next({ run: baseRun, stages, models, now: 30 });
      expect(plan.actions.some((a) => a.type === "run_checks")).toBe(false);
      const start = plan.actions.find((a) => a.type === "start_agent");
      expect(start?.type === "start_agent" && start.step.purpose).toBe("correct");
    }
  });

  it("[922c19e057fc] persists actual model chosen by BB so cross-model review succeeds instead of deadlocking", async () => {
    const env = driverWithAgents({
      settings: {
        getSettings: async () => ({
          ...DEFAULT_ORCHESTRATOR_SETTINGS,
          roleModels: {
            planner: { providerId: "claude-code", model: "claude-opus-5-6", reasoningLevel: "high" },
            // Coder left null -> BB auto-selects it
            coder: null,
            critic: { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "medium" },
            "fixer-strong": { providerId: "claude-code", model: "claude-opus-5-6", reasoningLevel: "high" },
          },
        }),
      },
      models: {
        // Simulates fillOpenRoles leaving coder open for BB auto-selection
        fillOpenRoles: async (chosen) => chosen,
      },
      bridge: {
        spawnRoleThread: async (params) => {
          const threadId = params.role === "code-worker" ? "thr-auto-coder" : "thr-" + params.threadKey;
          return {
            threadId,
            reused: false,
            policyEnforcement: "stock-advisory",
            via: "stock-sqlite-key",
            // BB reports the actual provider/model it chose for the auto-selected coder
            ...(params.role === "code-worker" ? { providerId: "google", model: "gemini-4-hydrogen" } : {}),
          };
        },
        inspectThreadCompletion: async ({ threadId }) => ({
          threadId,
          state: "idle",
          output: "Done.",
          error: null,
          lastActivityAt: Date.now() + 10_000,
          ...(threadId === "thr-auto-coder" ? { providerId: "google", model: "gemini-4-hydrogen" } : {}),
        }),
      },
    });
    try {
      await env.start();
      await env.handIn("plan:", {
        status: "pass",
        summary: "1 slice",
        slices: [{ id: "core", title: "Core", task: "Code core", ownsPaths: ["src/core.ts"], dependsOn: [], doneWhen: ["ok"] }],
      });

      const coderStage = env.stages().find((s) => s.stage === "code")!;
      expect(coderStage.providerId).toBe("google");
      expect(coderStage.model).toBe("gemini-4-hydrogen");

      await env.handIn("code:s-core-1", { status: "pass", summary: "Coded" });

      // Cross-model reviewer MUST start cleanly with codex (openai != google), NOT stop with review_unavailable!
      expect(env.run().status).toBe("running");
      expect(env.run().stopReason).toBeNull();
      const reviewStage = env.stages().find((s) => s.stage === "review")!;
      expect(reviewStage.status).toBe("running");
      expect(reviewStage.providerId).toBe("codex");
      expect(reviewStage.model).toBe("gpt-6.3-astra");
    } finally {
      env.close();
    }
  });

  it("[922c19e057fc] bb-runtime-repo extracts actual providerId and model via defaultExecutionOptions", async () => {
    const { db, bb } = makeMemoryDb();
    try {
      const sdkBb = {
        ...bb,
        sdk: {
          threads: {
            get: async () => ({
              id: "thr-bb-auto",
              status: "idle",
              providerId: "google",
              createdAt: 1000,
            }),
            defaultExecutionOptions: async () => ({
              model: "gemini-4-hydrogen",
              permissionMode: "auto",
              reasoningLevel: "medium",
              serviceTier: "default",
              source: "client/thread/start",
            }),
            output: async () => ({ output: "Done." }),
          },
        },
        onDispose: () => undefined,
      } as unknown as BbPluginApi;

      const bridge = createCoreBridgeService(sdkBb);
      const snap = await bridge.inspectThreadCompletion({ threadId: "thr-bb-auto" });
      expect(snap.providerId).toBe("google");
      expect(snap.model).toBe("gemini-4-hydrogen");
    } finally {
      db.close();
    }
  });

  it("[101e6148d455] distinguishes skipped delivery and autoCommit:false from delivered work and records no lesson", async () => {
    for (const scenario of [
      {
        name: "skipped delivery (non-git folder)",
        receipt: {
          ok: true,
          skipped: true,
          branchName: null,
          baseBranch: "main",
          commitSha: null,
          pushed: false,
          prUrl: null,
          prCommented: false,
          mergedToBase: false,
          branchDeleted: false,
          worktreeCleaned: false,
          summary: "Git delivery skipped (workspace is not a git repository).",
        },
      },
      {
        name: "autoCommit disabled (uncommitted local work)",
        receipt: {
          ok: true,
          skipped: false,
          branchName: "feat/x",
          baseBranch: "main",
          commitSha: null,
          pushed: false,
          prUrl: null,
          prCommented: false,
          mergedToBase: false,
          branchDeleted: false,
          worktreeCleaned: false,
          summary: "Git delivery: nothing was committed or sent, because automatic commits are off.",
        },
      },
    ]) {
      const env = driverWithAgents({
        delivery: { deliverAndCleanup: async () => scenario.receipt },
      });
      try {
        await env.start();
        await env.handIn("plan:", {
          status: "pass",
          summary: "One slice",
          slices: [{ id: "core", title: "Core", task: "Fix bug", ownsPaths: ["src/a.ts"], dependsOn: [], doneWhen: ["ok"] }],
        });
        await env.handIn("code:s-core-1", { status: "pass", summary: "Coded" });
        await env.handIn("review:r0-1", {
          status: "fail",
          summary: "Bug",
          blockers: [{ problem: "src/a.ts:1 bug", sliceId: "core" }],
        });
        await env.handIn("review_fix:", {
          status: "pass",
          summary: "Fixed",
          lesson: "Should NOT be stored when nothing was committed or sent.",
        });
        await env.handIn("review:r1-1", { status: "pass", summary: "Green", blockers: [] });
        await env.driver.settled();

        expect(env.run().status, scenario.name).toBe("completed");
        expect(env.run().data.lesson, scenario.name).toBeNull();
        const deliveryStage = env.stages().find((s) => s.stage === "delivery")!;
        expect(deliveryStage.verdict, scenario.name).toBe("unavailable");
        expect(env.lessons.list({ projectId: "proj", limit: 10 }), scenario.name).toHaveLength(0);
        expect(env.notices, scenario.name).toHaveLength(1);
        expect(env.notices[0]!.title, scenario.name).not.toContain("прогон доставлен");
        expect(env.notices[0]!.title, scenario.name).toContain("без доставки");
      } finally {
        env.close();
      }
    }
  });

  it("advisory-1: treats machine-fault Stage-0 blockers via isMachineFaultBlocker without burning coder build-fix attempts", () => {
    const run = v2RunRecordSchema.parse({
      runId: "r-machine-fault",
      projectId: "p1",
      title: "Machine fault",
      goal: "Goal",
      status: "running",
      stage: "stage0_verify",
      slices: [{ id: "core", title: "Core", task: "Core", ownsPaths: ["src/a.ts"], dependsOn: [], doneWhen: ["ok"] }],
      currentSliceIndex: 0,
      createdAt: 1,
      updatedAt: 1,
    });
    const stages = [
      v2StageRecordSchema.parse({
        runId: "r-machine-fault",
        stageKey: "code:s-core-1",
        stage: "code",
        sliceId: "core",
        threadId: "thr-1",
        role: "coder",
        providerId: "google",
        model: "gemini-4-hydrogen",
        status: "completed",
        verdict: "pass",
        createdAt: 10,
        updatedAt: 20,
        completedAt: 20,
      }),
      v2StageRecordSchema.parse({
        runId: "r-machine-fault",
        stageKey: "stage0:s-core-1",
        stage: "stage0",
        sliceId: "core",
        role: "program",
        status: "completed",
        verdict: "fail",
        summary: "Secret scan unavailable",
        data: { round: 0, blockers: ["Stage-0 host secret scan could not run: host offline"] },
        createdAt: 25,
        updatedAt: 30,
        completedAt: 30,
      }),
    ];

    const plan = planV2Next({ run, stages, models: { coder: { providerId: "google", model: "gemini-4-hydrogen" } }, now: 40 });
    expect(plan.actions.some((a) => a.type === "start_agent")).toBe(false);
    const update = plan.actions.find((a) => a.type === "update_run");
    expect(update?.type === "update_run" && update.patch.status).toBe("awaiting_human");
    expect(update?.type === "update_run" && update.patch.stopReason).toBe("stage0_failed");
  });

  it("advisory-2: keeps resolveComposerPrefs returning null for unrelated child threads after getComposerPrefs caches null", async () => {
    const kv = new Map<string, unknown>();
    const coreBridgeService = {
      kvGet: async <T,>(key: string) => kv.get(key) as T | undefined,
      kvSet: async (key: string, value: unknown) => { kv.set(key, value); },
      kvDelete: async (key: string) => { kv.delete(key); },
      kvListKeys: async (prefix: string) => [...kv.keys()].filter((k) => k.startsWith(prefix)),
      kvList: async (prefix?: string) => [...kv.keys()].filter((k) => !prefix || k.startsWith(prefix)),
      publishRealtime: () => undefined,
      chatSettingsChanged: () => undefined,
    } as unknown as Parameters<typeof createSettingsKvRepo>[0]["coreBridgeService"] &
      Parameters<typeof createSettingsService>[0]["coreBridgeService"];

    const settingsKvRepo = createSettingsKvRepo({ coreBridgeService });
    const settings = createSettingsService({ settingsKvRepo, coreBridgeService });

    // Before reading: unrelated child thread gets null
    expect(settings.resolveComposerPrefs({ threadId: "thr-child-99", allowDefault: false, requireOwn: true })).toBeNull();

    // Calling getComposerPrefs reads KV (no own entry) and caches null in threadPrefs
    await settings.getComposerPrefs("thr-child-99");

    // After reading: unrelated child thread MUST STILL get null, never default pm-and-graph!
    expect(settings.resolveComposerPrefs({ threadId: "thr-child-99", allowDefault: false, requireOwn: true })).toBeNull();
  });

  it("[413937726ac0] keeps cron-parser and hono in devDependencies required by @get-bb/plugin-sdk/testing", () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8")) as {
      devDependencies?: Record<string, string>;
    };
    expect(pkg.devDependencies?.["cron-parser"]).toBeTruthy();
    expect(pkg.devDependencies?.["hono"]).toBeTruthy();
  });

  it("[603e6c02135e] blocks starting without owner reply even when the stopped run is older than the 200 most recent runs", async () => {
    const env = driverWithAgents({
      bridge: {
        readOwnerWords: async () => [{ at: 4_000, text: "old message before stop" }],
      },
    });
    try {
      env.runs.createRun({
        runId: "run-old-stopped",
        projectId: "proj",
        parentThreadId: "thr-owner",
        title: "Old stopped run",
        goal: "Goal",
        status: "awaiting_human",
        stage: "review_change",
        stoppedAt: 5_000,
        stopReason: "review_limit",
      });
      for (let i = 1; i <= 210; i += 1) {
        env.runs.createRun({
          runId: "run-newer-" + String(i).padStart(3, "0"),
          projectId: "proj",
          parentThreadId: "thr-owner",
          title: "Newer completed run " + String(i),
          goal: "Goal",
          status: "completed",
          stage: "deliver_run",
          stoppedAt: null,
          completedAt: 10_000 + i,
        });
      }

      const fromChat = await env.start({ runId: "run-after-210-chat", threadId: "thr-owner" }, "agent");
      expect(fromChat).toMatchObject({ ok: false, reasonCode: "owner_answer_required" });

      const fromProject = await env.driver.startRun(
        { runId: "run-after-210-proj", projectId: "proj", title: "No chat", goal: "Goal" },
        "agent",
      );
      expect(fromProject).toMatchObject({ ok: false, reasonCode: "owner_answer_required" });
    } finally {
      env.close();
    }
  });

  it("[97c73e35a107] binds a spent owner reply to its origin chat across chatless start and chat-bound start, and after UI continue", async () => {
    let ownerMsgAt: number | null = 10_000;
    const env = driverWithAgents({
      nowFn: (() => {
        let t = 9_000;
        return () => (t += 100);
      })(),
      bridge: {
        readOwnerWords: async () => (ownerMsgAt === null ? [] : [{ at: ownerMsgAt, text: "Go ahead" }]),
      },
    });
    try {
      // Case 1: Stopped run in thr-owner; first start via BB without threadId, second start from thr-owner
      env.runs.createRun({
        runId: "run-stopped-origin",
        projectId: "proj",
        parentThreadId: "thr-owner",
        title: "Stopped",
        goal: "Goal",
        status: "awaiting_human",
        stage: "review_change",
        stoppedAt: 8_000,
        stopReason: "review_limit",
      });

      const chatlessFirst = await env.driver.startRun(
        { runId: "run-chatless-1", projectId: "proj", title: "Chatless start", goal: "Goal" },
        "agent",
      );
      expect(chatlessFirst.ok).toBe(true);
      expect(env.run("run-chatless-1").data).toMatchObject({
        spentOwnerMessageAt: 10_000,
        spentOwnerThreadId: "thr-owner",
      });

      const chatSecond = await env.start({ runId: "run-from-chat-2", threadId: "thr-owner" }, "agent");
      expect(chatSecond).toMatchObject({ ok: false, reasonCode: "owner_answer_required" });
      expect(env.runs.getRun("run-from-chat-2")).toBeNull();

      // Case 2: Human UI Continue click clears stoppedAt on next step, yet must NOT allow new agent starts without a newer message
      ownerMsgAt = null;
      env.runs.createRun({
        runId: "run-waiting-click",
        projectId: "proj",
        parentThreadId: "thr-click",
        title: "Waiting",
        goal: "Goal",
        status: "awaiting_human",
        stage: "plan_slices",
        stoppedAt: 8_500,
        stopReason: "owner_needed",
      });

      const continued = await env.driver.controlRun({ runId: "run-waiting-click", action: "continue" }, "ui_owner_click");
      expect(continued.ok).toBe(true);
      await env.driver.settled();
      expect(env.run("run-waiting-click").stoppedAt).toBeNull();
      expect(env.run("run-waiting-click").data.spentOwnerMessageAt).toBeGreaterThanOrEqual(9_000);

      const postClick1 = await env.driver.startRun(
        { runId: "run-post-click-1", projectId: "proj", threadId: "thr-click", title: "Sneak 1", goal: "Goal" },
        "agent",
      );
      expect(postClick1).toMatchObject({ ok: false, reasonCode: "owner_answer_required" });

      const postClick2 = await env.driver.startRun(
        { runId: "run-post-click-2", projectId: "proj", title: "Sneak 2", goal: "Goal" },
        "agent",
      );
      expect(postClick2).toMatchObject({ ok: false, reasonCode: "owner_answer_required" });

      // A genuinely newer owner message grants exactly one start
      ownerMsgAt = 20_000;
      const postClickAllowed = await env.driver.startRun(
        { runId: "run-post-click-ok", projectId: "proj", threadId: "thr-click", title: "Allowed", goal: "Goal" },
        "agent",
      );
      expect(postClickAllowed.ok).toBe(true);

      const postClickExtra = await env.driver.startRun(
        { runId: "run-post-click-extra", projectId: "proj", threadId: "thr-click", title: "Extra", goal: "Goal" },
        "agent",
      );
      expect(postClickExtra).toMatchObject({ ok: false, reasonCode: "owner_answer_required" });
    } finally {
      env.close();
    }
  });

  it("[d1f44f130944] allows only one concurrent releaseRun to spend a single owner reply before calling GitHub", async () => {
    let releaseCalls = 0;
    let finishFirstRelease!: () => void;
    const firstReleaseDone = new Promise<void>((resolve) => { finishFirstRelease = resolve; });
    const env = driverWithAgents({
      bridge: {
        readOwnerWords: async () => [{ at: 15_000, text: "Ship it" }],
      },
      release: {
        release: async () => {
          releaseCalls += 1;
          await firstReleaseDone;
          return { ok: true, behind: null };
        },
      },
    });
    try {
      for (const id of ["run-rel-1", "run-rel-2"]) {
        env.runs.createRun({
          runId: id,
          projectId: "proj",
          parentThreadId: "thr-owner",
          title: id,
          goal: "Goal",
          status: "completed",
          stage: "deliver_run",
          completedAt: 10_000,
          delivery: {
            ok: true,
            skipped: false,
            branchName: "feat/" + id,
            baseBranch: "main",
            commitSha: "a".repeat(40),
            pushed: true,
            prUrl: "https://github.com/org/repo/pull/" + id,
            prCommented: false,
            mergedToBase: false,
            branchDeleted: false,
            worktreeCleaned: false,
            summary: "PR opened",
            pullRequest: {
              url: "https://github.com/org/repo/pull/" + (id === "run-rel-1" ? "1" : "2"),
              commit: "a".repeat(40),
              baseBranch: "main",
              goesLive: false,
              releasedAt: null,
            },
          },
        });
      }

      const pending = Promise.all([
        env.driver.releaseRun("run-rel-1", "agent"),
        env.driver.releaseRun("run-rel-2", "agent"),
      ]);
      // Let both calls read owner words and hit the gate while GitHub release is still in flight
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      expect(releaseCalls).toBe(1);
      finishFirstRelease();

      const results = await pending;
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.filter((r) => !r.ok)).toEqual([
        expect.objectContaining({ ok: false, reasonCode: "owner_answer_required" }),
      ]);
      expect(releaseCalls).toBe(1);
    } finally {
      env.close();
    }
  });

  it("[17e8953d495e] keeps drain active during background delivery and checks so reload cannot duplicate delivery", async () => {
    let activeOps = 0;
    const beginOperation = () => {
      activeOps += 1;
      let done = false;
      return () => {
        if (done) return;
        done = true;
        activeOps = Math.max(0, activeOps - 1);
      };
    };
    const drain = async (timeoutMs = 500): Promise<{ drained: boolean; remaining: number; timedOut: boolean }> => {
      const deadline = Date.now() + timeoutMs;
      while (activeOps > 0 && Date.now() < deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      }
      return { drained: activeOps === 0, remaining: activeOps, timedOut: activeOps > 0 };
    };

    let releaseChecks!: () => void;
    const checksGate = new Promise<void>((resolve) => { releaseChecks = resolve; });
    let releaseDelivery!: () => void;
    const deliveryGate = new Promise<void>((resolve) => { releaseDelivery = resolve; });
    const deliverSpy = vi.fn(async () => {
      await deliveryGate;
      return RECEIPT;
    });

    const env = driverWithAgents({
      bridge: { beginOperation },
      checks: {
        execute: async () => {
          await checksGate;
          return { ok: true, summary: "STAGE0 ok" };
        },
      },
      delivery: { deliverAndCleanup: deliverSpy },
    });
    try {
      await env.start();
      await env.handIn("plan:", {
        status: "pass",
        summary: "One slice",
        slices: [{ id: "core", title: "Core", task: "Code core", ownsPaths: ["src/core.ts"], dependsOn: [], doneWhen: ["ok"] }],
      });

      // Trigger Stage-0 background check without awaiting settled()
      const codeThread = env.chat("code:s-core-1");
      await env.driver.submitStageResult(codeThread, { status: "pass", summary: "Coded" });
      await env.driver.handleThreadIdle(codeThread, "Coded");

      // Background Stage-0 MUST keep activeOps > 0 so drain does not finish early
      expect(activeOps).toBeGreaterThan(0);
      const earlyCheckDrain = await drain(40);
      expect(earlyCheckDrain).toMatchObject({ drained: false, timedOut: true });

      releaseChecks();
      await env.driver.settled();
      expect(activeOps).toBe(0);

      // Now finish review to start background delivery
      const reviewThread = env.chat("review:r0-1");
      await env.driver.submitStageResult(reviewThread, { status: "pass", summary: "LGTM", blockers: [] });
      await env.driver.handleThreadIdle(reviewThread, "LGTM");

      // Approval is rechecked in the run queue before Git starts. Track both phases of the operation.
      expect(activeOps).toBeGreaterThan(0);
      await vi.waitFor(() => expect(deliverSpy).toHaveBeenCalledTimes(1));
      expect(activeOps).toBeGreaterThan(0);
      const earlyDeliveryDrain = await drain(40);
      expect(earlyDeliveryDrain).toMatchObject({ drained: false, timedOut: true });

      // Wait for drain to finish cleanly once delivery completes
      const drainPromise = drain(2_000);
      releaseDelivery();
      const finishedDrain = await drainPromise;
      expect(finishedDrain).toEqual({ drained: true, remaining: 0, timedOut: false });

      // Simulate plugin reload: a fresh driver on the same SQLite DB runs reconcileRunningRuns()
      const reloaded = createV2DriverService({
        runs: env.runs,
        bridge: {
          beginOperation,
          publishRealtime: () => undefined,
          notifyThread: async () => ({ sent: true, via: "stock-notice" }),
        } as never,
        checks: { execute: async () => ({ ok: true }) },
        delivery: { deliverAndCleanup: deliverSpy },
        release: { release: async () => ({ ok: true, behind: null }) },
        workspace: {
          prepare: async () => { throw new Error("unused"); },
          restoreReviewedFiles: async () => ({ files: [], savedAs: null }),
          release: async () => ({ released: true, reason: null }),
          releaseFinished: async () => ({}),
        },
        lessons: env.lessons,
        settings: { getSettings: async () => DEFAULT_ORCHESTRATOR_SETTINGS },
        models: { fillOpenRoles: async (m) => m },
        sections: { findSection: async () => { throw new Error("unused"); } },
      });
      await reloaded.reconcileRunningRuns();
      await reloaded.settled();
      expect(deliverSpy).toHaveBeenCalledTimes(1);
    } finally {
      env.close();
    }
  });

  it.each(["before", "during"])("[d3e9b28c8225] spends one answer and releases the losing copy when a stop occurs %s preparation", async (when) => {
    const releasedRunIds: string[] = [];
    let releasePrepare!: () => void;
    const prepareBarrier = new Promise<void>((resolve) => { releasePrepare = resolve; });
    let prepareCount = 0;
    let bothPreparing!: () => void;
    const preparing = new Promise<void>((resolve) => { bothPreparing = resolve; });

    const env = driverWithAgents({
      bridge: {
        readOwnerWords: async () => [{ at: 10_000, text: "Go" }],
      },
      workspace: {
        prepare: async ({ runId }) => {
          if (++prepareCount === 2) bothPreparing();
          await prepareBarrier;
          return {
            kind: "ready",
            runWorkspace: runWorkspaceSchema.parse({
              mode: "own",
              sourcePath: "/work/project",
              repoRoot: "/work/project",
              worktreePath: "/work/copies/" + runId,
              branchName: "feat/" + runId,
              baseCommit: "a".repeat(40),
            }),
            own: { environmentId: "env-" + runId, workspacePath: "/work/copies/" + runId, hostId: "host" },
          };
        },
        restoreReviewedFiles: async () => ({ files: [], savedAs: null }),
        release: async ({ runId }) => {
          releasedRunIds.push(runId);
          return { released: true, reason: null };
        },
        releaseFinished: async () => ({}),
      },
    });
    try {
      const stop = () => env.runs.createRun({
        runId: "run-stopped-race",
        projectId: "proj",
        parentThreadId: "thr-owner",
        title: "Stopped",
        goal: "Goal",
        status: "awaiting_human",
        stage: "review_change",
        stoppedAt: 8_000,
        stopReason: "review_limit",
      });

      if (when === "before") stop();
      const starts = Promise.all([
        env.driver.startRun({ runId: "run-race-1", projectId: "proj", threadId: "thr-owner", title: "A", goal: "Goal" }, "agent"),
        env.driver.startRun({ runId: "run-race-2", projectId: "proj", title: "B", goal: "Goal" }, "agent"),
      ]);
      await preparing;
      if (when === "during") stop();
      releasePrepare();

      const results = await starts;
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.filter((r) => !r.ok)).toEqual([
        expect.objectContaining({ ok: false, reasonCode: "owner_answer_required" }),
      ]);
      expect(releasedRunIds).toHaveLength(1);
    } finally {
      env.close();
    }
  });

  it("[6ef95c9235b3][d9f4d276ad8b][97c73e35a107] keeps spent owner grants per origin chat when a run started in chat B later continues or releases in chat B", async () => {
    const ownerMessages: Record<string, number | null> = {
      "thr-A": 10_000,
      "thr-B": 20_000,
    };
    const env = driverWithAgents({
      nowFn: (() => {
        let t = 16_000;
        return () => (t += 100);
      })(),
      bridge: {
        readOwnerWords: async ({ threadId }) => {
          const at = ownerMessages[threadId] ?? null;
          return at === null ? [] : [{ at, text: "Approved in " + threadId }];
        },
      },
    });
    try {
      // Run A stopped in chat A at 8_000
      env.runs.createRun({
        runId: "run-A-stopped",
        projectId: "proj",
        parentThreadId: "thr-A",
        title: "Stopped in A",
        goal: "Goal A",
        status: "awaiting_human",
        stage: "review_change",
        stoppedAt: 8_000,
        stopReason: "review_limit",
      });

      // Start Run B in chat B via CLI using chat A's answer (at 10_000)
      const startedB = await env.start({ runId: "run-B", threadId: "thr-B" }, "cli");
      expect(startedB.ok).toBe(true);
      expect(env.run("run-B").data.spentOwnerByThread).toEqual({ "thr-A": 10_000 });

      // Simulate Run B later stopping in chat B at 15_000 and continuing in chat B using chat B's answer (at 20_000)
      env.runs.updateRun("run-B", {
        status: "awaiting_human",
        stoppedAt: 15_000,
        stopReason: "owner_needed",
      });
      const continuedB = await env.driver.controlRun({ runId: "run-B", action: "continue" }, "agent");
      expect(continuedB.ok).toBe(true);
      expect(env.run("run-B").data.spentOwnerByThread).toEqual({ "thr-A": 10_000, "thr-B": 20_000 });

      // Chat A MUST NOT accept the same 10_000 answer again (neither for a new run nor for continuing run-A-stopped)
      const reuseStartA = await env.start({ runId: "run-A-reuse", threadId: "thr-A" }, "agent");
      expect(reuseStartA).toMatchObject({ ok: false, reasonCode: "owner_answer_required" });
      const reuseContinueA = await env.driver.controlRun({ runId: "run-A-stopped", action: "continue" }, "agent");
      expect(reuseContinueA).toMatchObject({ ok: false, reasonCode: "owner_answer_required" });

      // Chat B also cannot reuse 20_000
      const reuseStartB = await env.start({ runId: "run-B-reuse", threadId: "thr-B" }, "agent");
      expect(reuseStartB).toMatchObject({ ok: false, reasonCode: "owner_answer_required" });

      // Even after releasing Run B with a newer answer in chat B (25_000), chat A's spent mark (10_000) stays intact
      ownerMessages["thr-B"] = 25_000;
      env.runs.updateRun("run-B", {
        status: "completed",
        completedAt: 22_000,
        delivery: {
          ok: true,
          skipped: false,
          branchName: "feat/b",
          baseBranch: "main",
          commitSha: "b".repeat(40),
          pushed: true,
          prUrl: "https://github.com/org/repo/pull/2",
          prCommented: false,
          mergedToBase: false,
          branchDeleted: false,
          worktreeCleaned: true,
          summary: "PR opened",
          pullRequest: {
            url: "https://github.com/org/repo/pull/2",
            commit: "b".repeat(40),
            baseBranch: "main",
            goesLive: false,
            releasedAt: null,
          },
        },
      });
      const releasedB = await env.driver.releaseRun("run-B", "agent");
      expect(releasedB.ok).toBe(true);
      expect(env.run("run-B").data.spentOwnerByThread).toEqual({ "thr-A": 10_000, "thr-B": 25_000 });

      const reuseAfterReleaseA = await env.start({ runId: "run-A-after-release", threadId: "thr-A" }, "agent");
      expect(reuseAfterReleaseA).toMatchObject({ ok: false, reasonCode: "owner_answer_required" });

      // A genuinely newer answer in chat A (11_000) unlocks chat A once
      ownerMessages["thr-A"] = 11_000;
      const freshA = await env.start({ runId: "run-A-fresh", threadId: "thr-A" }, "agent");
      expect(freshA.ok).toBe(true);
    } finally {
      env.close();
    }
  });

  it("[223048ce1f83][17e8953d495e] does not repeat delivery on restart when PR creation was already persisted before worktree cleanup", async () => {
    const released = vi.fn(async () => ({ released: true, reason: null }));
    let confirm!: () => void;
    const confirmed = new Promise<void>((resolve) => { confirm = resolve; });
    const deliverFirst = vi.fn(async ({ onPullRequest }: { onPullRequest?: (pr: {
      url: string; commit: string; baseBranch: string | null; goesLive: boolean; releasedAt: null;
    }) => void }) => {
      onPullRequest?.({
        url: "https://github.com/org/repo/pull/42",
        commit: "c".repeat(40),
        baseBranch: "main",
        goesLive: false,
        releasedAt: null,
      });
      confirm();
      // Simulate process death before onDelivered / worktree cleanup returns
      await new Promise<void>(() => undefined);
      return RECEIPT;
    });

    const env = driverWithAgents({
      delivery: { deliverAndCleanup: deliverFirst },
    });
    try {
      await env.start();
      await env.handIn("plan:", {
        status: "pass",
        summary: "One slice",
        slices: [{ id: "core", title: "Core", task: "Code core", ownsPaths: ["src/core.ts"], dependsOn: [], doneWhen: ["ok"] }],
      });
      await env.handIn("code:s-core-1", { status: "pass", summary: "Coded" });
      const reviewThread = env.chat("review:r0-1");
      await env.driver.submitStageResult(reviewThread, { status: "pass", summary: "LGTM", blockers: [] });
      await env.driver.handleThreadIdle(reviewThread, "LGTM");
      await confirmed;

      expect(deliverFirst).toHaveBeenCalledTimes(1);
      expect(env.run().delivery?.prUrl).toBe("https://github.com/org/repo/pull/42");
      expect(env.run().runWorkspace?.deliveredAt ?? null).toBeNull();
      expect(env.stages().find((s) => s.stage === "delivery")?.status).toBe("running");

      // Simulate hub restart: fresh driver reconciles the same SQLite DB
      const deliverAfterRestart = vi.fn(async () => RECEIPT);
      const restarted = createV2DriverService({
        runs: env.runs,
        bridge: {
          notifyThread: async () => ({ sent: true, via: "stock-notice" }),
          publishRealtime: () => undefined,
          beginOperation: () => () => undefined,
        } as never,
        checks: { execute: async () => ({ ok: true }) },
        delivery: { deliverAndCleanup: deliverAfterRestart },
        release: { release: async () => ({ ok: true, behind: null }) },
        workspace: {
          prepare: async () => { throw new Error("unused"); },
          restoreReviewedFiles: async () => ({ files: [], savedAs: null }),
          release: released,
          releaseFinished: async () => ({}),
        },
        lessons: env.lessons,
        settings: { getSettings: async () => DEFAULT_ORCHESTRATOR_SETTINGS },
        models: { fillOpenRoles: async (m) => m },
        sections: { findSection: async () => { throw new Error("unused"); } },
      });

      await restarted.reconcileRunningRuns();
      await restarted.settled();

      expect(deliverAfterRestart).not.toHaveBeenCalled();
      expect(released).toHaveBeenCalledTimes(1);
      expect(env.run().status).toBe("completed");
      expect(env.run().delivery?.prUrl).toBe("https://github.com/org/repo/pull/42");
      expect(env.run().delivery?.pullRequest?.url).toBe("https://github.com/org/repo/pull/42");
    } finally {
      env.close();
    }
  });

  it("[223048ce1f83] skips duplicate delivery on restart after PR creation while respecting autoCleanupWorktree: false", async () => {
    const released = vi.fn(async () => ({ released: true, reason: null }));
    const deliverAfterRestart = vi.fn(async () => RECEIPT);
    const env = driverWithAgents();
    try {
      env.runs.createRun({
        runId: "run-pr-keep-copy",
        projectId: "proj",
        parentThreadId: "thr-owner",
        environmentId: "env-copy",
        hostId: "host",
        workspaceRoot: "/work/copy",
        runWorkspace: runWorkspaceSchema.parse({
          mode: "own",
          sourcePath: "/work/project",
          repoRoot: "/work/project",
          worktreePath: "/work/copy",
          branchName: "feat/keep",
          baseCommit: "a".repeat(40),
          deliveredAt: null,
          removedAt: null,
          delivery: {
            settings: { ...DEFAULT_GIT_DELIVERY_SETTINGS, autoCleanupWorktree: false },
            isBaseNamed: true,
            defaultBranch: "main",
          },
        }),
        delivery: {
          ok: true,
          skipped: false,
          branchName: "feat/keep",
          baseBranch: "main",
          commitSha: "c".repeat(9),
          pushed: true,
          prUrl: "https://github.com/org/repo/pull/99",
          prCommented: false,
          mergedToBase: false,
          branchDeleted: false,
          worktreeCleaned: false,
          summary: "Git delivery: PR opened: https://github.com/org/repo/pull/99",
          pullRequest: {
            url: "https://github.com/org/repo/pull/99",
            commit: "c".repeat(40),
            baseBranch: "main",
            goesLive: false,
            releasedAt: null,
          },
        },
        title: "Keep copy after PR",
        goal: "Goal",
        status: "running",
        stage: "deliver_run",
      });
      env.runs.journalStage({
        runId: "run-pr-keep-copy",
        stageKey: "delivery:d-1",
        stage: "delivery",
        role: "program",
        status: "running",
      });

      const restarted = createV2DriverService({
        runs: env.runs,
        bridge: {
          notifyThread: async () => ({ sent: true, via: "stock-notice" }),
          publishRealtime: () => undefined,
          beginOperation: () => () => undefined,
        } as never,
        checks: { execute: async () => ({ ok: true }) },
        delivery: { deliverAndCleanup: deliverAfterRestart },
        release: { release: async () => ({ ok: true, behind: null }) },
        workspace: {
          prepare: async () => { throw new Error("unused"); },
          restoreReviewedFiles: async () => ({ files: [], savedAs: null }),
          release: released,
          releaseFinished: async () => ({}),
        },
        lessons: env.lessons,
        settings: { getSettings: async () => DEFAULT_ORCHESTRATOR_SETTINGS },
        models: { fillOpenRoles: async (m) => m },
        sections: { findSection: async () => { throw new Error("unused"); } },
      });

      await restarted.reconcileRunningRuns();
      await restarted.settled();

      expect(deliverAfterRestart).not.toHaveBeenCalled();
      expect(released).not.toHaveBeenCalled();
      expect(env.run("run-pr-keep-copy").status).toBe("completed");
      expect(env.run("run-pr-keep-copy").delivery?.prUrl).toBe("https://github.com/org/repo/pull/99");
    } finally {
      env.close();
    }
  });
});
