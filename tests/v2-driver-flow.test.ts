// @vitest-environment jsdom
import Database from "better-sqlite3";
import { createElement } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  createV2DriverService,
  createV2LessonsService,
  createV2LessonsSqliteRepo,
  createV2RunsSqliteRepo,
  type V2Bridge,
} from "@/src/modules/execution-pool/server";
import { v2ControlRunInputSchema, v2PendingSpawnSchema } from "@/src/contracts/v2-schemas";
import { parseV2StageResult, parseV2TextResult, reviewFixPrompt } from "@/src/modules/execution-pool";
import { createBbRuntimeRepo } from "@/src/modules/core-bridge/server";
import { ALL_MIGRATION_STATEMENTS } from "@/src/shared/earlier-tables";
import type { StructuredLogger } from "@/src/shared/logger";
import { sectionFrom } from "@/src/shared/sections";
import { runWorkspaceSchema } from "@/src/contracts/run-workspace-schemas";
import { DEFAULT_ORCHESTRATOR_SETTINGS } from "@/src/modules/pm-room/server";

const mockRpcCall = vi.fn();
const syntheticKey = "ghp_" + "Z".repeat(36);

vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRpc: () => ({ call: mockRpcCall }),
  useRealtime: () => undefined,
  useRealtimeConnectionState: () => "connected",
}));

import { GraphOrchDirectiveCard } from "@/src/modules/pm-room/ui";

function makeInMemoryBb(): { db: Database.Database; bb: BbPluginApi } {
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

describe("v2 driver end-to-end flow, logging, isolation, and legacy card stub", () => {
  afterEach(() => {
    mockRpcCall.mockReset();
  });

  it("masks text-only replies before shortening them and protects repairs from older unmasked findings", () => {
    const result = parseV2TextResult([
      "V2_STATUS: fail",
      "V2_SUMMARY: " + "x".repeat(3985) + "." + syntheticKey,
      "V2_BLOCKERS: " + JSON.stringify([{ problem: "Missing check", scenario: "Input " + syntheticKey }]),
    ].join("\n"), { kind: "review" });
    expect(result?.summary).toMatch(/\[redacted\]$/);
    expect(result?.blockers[0]?.scenario).toBe("Input [redacted]");
    const prompt = reviewFixPrompt([{ problem: "Missing check " + syntheticKey }], "Retry " + syntheticKey);
    expect(prompt).toContain("Missing check [redacted]");
    expect(prompt).toContain("Retry [redacted]");
    expect(prompt).not.toContain(syntheticKey);
  });

  it("masks owner replies and both messages of a pending repair without changing routing metadata", () => {
    const answer = "Retry " + syntheticKey;
    expect(v2ControlRunInputSchema.parse({ runId: "run", action: "continue", answer }).answer).toBe("Retry [redacted]");
    const pending = v2PendingSpawnSchema.parse({
      way: "continue", requestedAt: 1,
      spec: { threadId: "writer", text: answer, spawn: { threadKey: "fallback", title: answer, prompt: answer } },
    });
    expect(pending.spec).toEqual({
      threadId: "writer", text: "Retry [redacted]",
      spawn: { threadKey: "fallback", title: "Retry [redacted]", prompt: "Retry [redacted]" },
    });
  });

  it("refuses a credential in an owned path instead of silently assigning a different file", () => {
    const form = parseV2StageResult({
      status: "pass", summary: "Planned",
      slices: [{ id: "core", title: "Core", task: "Edit", ownsPaths: ["src/" + syntheticKey + ".ts"], doneWhen: ["ok"] }],
    }, { kind: "plan" });
    expect(form.ok).toBe(false);
    expect(JSON.stringify(form)).not.toContain(syntheticKey);
  });

  it("runs all 4 steps: 2 sequential slices -> warm build-fix -> Round 1 sequential warm review fix -> Round 2 strong fixer -> delivery + lesson + stageTiming logs", async () => {
    const { db, bb } = makeInMemoryBb();
    try {
      let now = 1_700_000_000_000;
      const nowFn = () => (now += 1_000);
      const logs: Array<{ level: string; method: string; message: string; context: unknown }> = [];
      const logger: StructuredLogger = {
        scope: "V2DriverTest",
        level: "debug",
        debug: (method, message, context) => { logs.push({ level: "debug", method, message, context }); },
        info: (method, message, context) => { logs.push({ level: "info", method, message, context }); },
        warn: (method, message, context) => { logs.push({ level: "warn", method, message, context }); },
        error: (method, message, context) => { logs.push({ level: "error", method, message, context }); },
      };

      const runsRepo = createV2RunsSqliteRepo(bb, { db, nowFn });
      const lessonsRepo = createV2LessonsSqliteRepo(bb, { db, nowFn });
      const mirroredLessons: Array<{ runId: string; lesson: string }> = [];
      const lessonsService = createV2LessonsService({
        lessons: lessonsRepo,
        mirror: {
          appendProjectLesson: async (input) => {
            mirroredLessons.push({ runId: input.runId, lesson: input.lesson });
            return { ok: true, error: null, written: true };
          },
        },
        logger,
      });

      const spawned: Array<{ threadId: string; role: string; title: string; prompt: string }> = [];
      const continued: Array<{ threadId: string; text: string }> = [];
      const notices: Array<{ threadId: string; title: string; body: string }> = [];
      const usageByThread = new Map<string, { total: number; cacheRead: number; output: number }>();

      const bridge: V2Bridge = {
        spawnRoleThread: async (params) => {
          const threadId = `thr-${spawned.length + 1}`;
          spawned.push({ threadId, role: params.role, title: params.title, prompt: params.prompt });
          usageByThread.set(threadId, { total: 1000, cacheRead: 200, output: 150 });
          return {
            ok: true,
            role: params.role,
            threadId,
            reused: false,
            policyEnforcement: "stock-advisory",
            via: "stock-sqlite-key",
          };
        },
        continueThread: async (params) => {
          continued.push({ threadId: params.threadId, text: params.text });
          const prev = usageByThread.get(params.threadId) ?? { total: 0, cacheRead: 0, output: 0 };
          usageByThread.set(params.threadId, {
            total: prev.total + 600,
            cacheRead: prev.cacheRead + 100,
            output: prev.output + 80,
          });
          return true;
        },
        inspectThreadCompletion: async ({ threadId }) => {
          const u = usageByThread.get(threadId) ?? { total: 1000, cacheRead: 200, output: 150 };
          return {
            threadId,
            state: "idle",
            output: "Done.",
            found: true,
            completed: true,
            failed: false,
            active: false,
            archived: false,
            status: "idle",
            lastAssistantText: "Done.",
            error: null,
            providerId: null,
            model: null,
            tokenUsage: {
              totalTokens: u.total,
              inputTokens: u.total - u.output,
              outputTokens: u.output,
              cacheReadTokens: u.cacheRead,
              cacheWriteTokens: 0,
              underReportedLikely: false,
              tokenUsageEvents: 1,
              contextWindowEvents: 0,
            },
          };
        },
        notifyThread: async (params) => {
          notices.push({ threadId: params.threadId, title: params.title, body: params.body });
          return { delivered: true, via: "vk-system-notice" };
        },
        readOwnerWords: async () => [{ at: now, text: "go" }],
        publishRealtime: () => undefined,
        beginOperation: () => () => undefined,
        resolveThreadWorkspace: async ({ threadId }) => ({
          threadId,
          projectId: "proj-1",
          environmentId: "env-1",
          workspacePath: "/work/repo",
          hostId: "host-1",
          isGitRepo: true,
          branchName: "main",
        }),
        resolveEnvironmentWorkspace: async ({ environmentId }) => ({
          environmentId,
          projectId: "proj-1",
          workspacePath: "/work/repo",
          hostId: "host-1",
        }),
        locateProjectFolder: async () => ({
          projectId: "proj-1",
          workspacePath: "/work/repo",
          hostId: "host-1",
          environmentId: "env-1",
        }),
      };

      let stage0Calls = 0;
      const driver = createV2DriverService({
        runs: runsRepo,
        bridge,
        checks: {
          execute: async () => {
            stage0Calls += 1;
            // Fail the very first Stage-0 (slice 1 build fail -> warm build-fix in same coder chat)
            if (stage0Calls === 1) {
              return { ok: false, summary: "tsc failed", blockers: ["Stage-0 typecheck failed (exit 1): missing export"] };
            }
            return {
              ok: true,
              summary: "Stage-0 passed",
              reviewChange: {
                patchPath: ".orchestrator/change.diff",
                baseCommit: "a".repeat(40),
                headCommit: null,
                tree: String(stage0Calls).padStart(40, "c"),
                round: "r0",
                fileCount: 2,
                added: 22,
                deleted: 0,
                files: [
                  { path: "src/core.ts", added: 10, deleted: 0, omitted: false },
                  { path: "src/ui.ts", added: 12, deleted: 0, omitted: false },
                ],
              },
            };
          },
        },
        delivery: {
          deliverAndCleanup: async () => ({
            ok: true,
            skipped: false,
            branchName: "feat/app",
            baseBranch: "main",
            commitSha: "b".repeat(40),
            pushed: true,
            prUrl: "https://github.com/org/repo/pull/1",
            prCommented: true,
            mergedToBase: false,
            branchDeleted: false,
            worktreeCleaned: true,
            summary: "Delivered PR #1",
          }),
        },
        release: {
          release: async () => ({ ok: true, behind: null }),
        },
        workspace: {
          prepare: async () => ({
            kind: "ready",
            own: { environmentId: "env-copy", workspacePath: "/work/copy", hostId: "host-1" },
            runWorkspace: runWorkspaceSchema.parse({ mode: "own", sourcePath: "/work/repo", baseCommit: "a".repeat(40), startBranch: "main" }),
          }),
          restoreReviewedFiles: async () => ({ files: [], savedAs: null }),
          release: async () => ({ released: true, reason: null }),
          releaseFinished: async () => ({ scanned: 0, cleaned: 0, keptActive: 0, cleanedEnvironmentIds: [], errors: [] }),
        },
        lessons: lessonsService,
        settings: {
          getSettings: async () => ({
            ...DEFAULT_ORCHESTRATOR_SETTINGS,
            roleModels: {
              planner: { providerId: "claude-code", model: "claude-opus-5-6", reasoningLevel: "high" },
              coder: { providerId: "google", model: "gemini-4-hydrogen", reasoningLevel: "medium" },
              critic: { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "medium" },
              "fixer-strong": { providerId: "claude-code", model: "claude-opus-5-6", reasoningLevel: "high" },
            },
            buildFixAttempts: 2,
            reviewFixAttempts: 1,
            strongFixAttempts: 1,
          }),
        },
        models: {
          fillOpenRoles: async (chosen) => chosen,
        },
        sections: {
          findSection: async () => sectionFrom("proj-1", "host-1", { folder: "/work/repo", top: "/work/repo" }),
        },
        nowFn,
        logger,
      });

      const started = await driver.startRun(
        {
          runId: "run-e2e-1",
          projectId: "proj-1",
          threadId: "thr-owner",
          title: "Build core and UI " + syntheticKey,
          goal: "Implement core and UI modules " + syntheticKey,
          ownerWords: "Build both " + syntheticKey,
        },
        "agent",
      );
      expect(started.ok).toBe(true);
      await driver.settled();

      const checkHistory = () => {
        const rows = [...db.prepare("SELECT * FROM v2_runs").all(), ...db.prepare("SELECT * FROM v2_stages").all()];
        expect.soft(JSON.stringify(rows).includes(syntheticKey), "raw SQLite rows").toBe(false);
        expect.soft(JSON.stringify(driver.getRun("run-e2e-1")).includes(syntheticKey), "run detail").toBe(false);
      };
      checkHistory();
      expect.soft(started.run?.data.ownerWords).toBe("Build both [redacted]");
      expect.soft(spawned[0]?.prompt).toContain("Build both [redacted]");

      const currentStageThread = () => {
        const detail = driver.getRun("run-e2e-1");
        if (detail.kind !== "v2") throw new Error("expected v2");
        return detail.stages.filter((s) => s.status === "running").at(-1)!;
      };

      // Step 1: Planner returns 2 slices
      const planStage = currentStageThread();
      const planSubmit = await driver.submitStageResult(planStage.threadId!, {
        status: "pass",
        summary: "Planned 2 slices",
        slices: [
          {
            id: "core", title: "Core", task: "Build core " + syntheticKey,
            ownsPaths: ["src/core.ts"], dependsOn: [], doneWhen: ["core ok " + syntheticKey],
          },
          { id: "ui", title: "UI", task: "Build ui", ownsPaths: ["src/ui.ts"], dependsOn: ["core"], doneWhen: ["ui ok"] },
        ],
      });
      expect(planSubmit.ok).toBe(true);
      checkHistory();
      await driver.handleThreadIdle(planStage.threadId!, "Planned.");
      await driver.settled();

      // Step 2a: Slice 1 coder finishes -> Stage-0 fails -> warm build_fix in SAME coder thread
      const slice1Code = currentStageThread();
      expect(slice1Code.sliceId).toBe("core");
      await driver.submitStageResult(slice1Code.threadId!, { status: "pass", summary: "Core written" });
      await driver.handleThreadIdle(slice1Code.threadId!, "Core done.");
      await driver.settled();

      const slice1BuildFix = currentStageThread();
      expect(slice1BuildFix.stage).toBe("build_fix");
      expect(slice1BuildFix.threadId).toBe(slice1Code.threadId); // warm reuse!
      expect(continued.length).toBe(1);
      await driver.submitStageResult(slice1BuildFix.threadId!, { status: "pass", summary: "Fixed export" });
      await driver.handleThreadIdle(slice1BuildFix.threadId!, "Fixed.");
      await driver.settled();

      // Step 2b: Slice 2 coder finishes -> Stage-0 passes -> Reviewer starts
      const slice2Code = currentStageThread();
      expect(slice2Code.sliceId).toBe("ui");
      expect(slice2Code.threadId).not.toBe(slice1Code.threadId);
      await driver.submitStageResult(slice2Code.threadId!, { status: "pass", summary: "UI written" });
      await driver.handleThreadIdle(slice2Code.threadId!, "UI done.");
      await driver.settled();

      // Step 3a: Critic Round 0 fails with blocker on core -> Round 1 warm review_fix in slice 1 chat
      const review0 = currentStageThread();
      expect(review0.stage).toBe("review");
      await driver.submitStageResult(review0.threadId!, {
        status: "fail",
        summary: "Null deref in core " + syntheticKey,
        blockers: [{ problem: "src/core.ts:12 null deref " + syntheticKey, scenario: "Input " + syntheticKey, sliceId: "core" }],
      });
      checkHistory(); // The submitted form is durable before BB reports the end of the turn.
      await driver.handleThreadIdle(review0.threadId!, "Review 0 failed.");
      await driver.settled();

      const reviewFix1 = currentStageThread();
      expect(reviewFix1.stage).toBe("review_fix");
      expect(reviewFix1.threadId).toBe(slice1Code.threadId);
      expect.soft(continued.at(-1)?.text).toContain("src/core.ts:12 null deref [redacted] — Input [redacted]");
      await driver.submitStageResult(reviewFix1.threadId!, { status: "pass", summary: "Patched null check" });
      await driver.handleThreadIdle(reviewFix1.threadId!, "Patched.");
      await driver.settled();

      // Step 3b: Critic Round 1 fails again -> Round 2 escalates to fresh fixer-strong
      const review1 = currentStageThread();
      expect(review1.stage).toBe("review");
      await driver.submitStageResult(review1.threadId!, {
        status: "fail",
        summary: "Edge case still crashes",
        blockers: [{ problem: "src/core.ts:18 crash on empty input" }],
      });
      await driver.handleThreadIdle(review1.threadId!, "Review 1 failed.");
      await driver.settled();

      const strongFix = currentStageThread();
      expect(strongFix.stage).toBe("strong_fix");
      expect(strongFix.role).toBe("fixer-strong");
      await driver.submitStageResult(strongFix.threadId!, {
        status: "pass",
        summary: "Guarded empty input",
        lesson: "Always guard empty input before indexing core items.",
      });
      await driver.handleThreadIdle(strongFix.threadId!, "Strong fix done.");
      await driver.settled();

      // Step 3c: Final critic passes -> Step 4 delivery + lesson + owner notice
      const review2 = currentStageThread();
      expect(review2.stage).toBe("review");
      await driver.submitStageResult(review2.threadId!, { status: "pass", summary: "Clean" });
      await driver.handleThreadIdle(review2.threadId!, "Pass.");
      await driver.settled();

      const finalDetail = driver.getRun("run-e2e-1");
      expect(finalDetail.kind).toBe("v2");
      if (finalDetail.kind === "v2") {
        expect(finalDetail.run.status).toBe("completed");
        expect(finalDetail.run.data.lesson).toContain("Always guard empty input");
      }
      checkHistory();
      expect(JSON.stringify({ spawned, continued, notices, logs }).includes(syntheticKey)).toBe(false);
      expect(mirroredLessons).toHaveLength(1);
      expect(notices.some((n) => n.body.includes("Always guard empty input") && n.body.includes("hindsight_retain"))).toBe(true);

      // Verify unified stageTiming INFO logs and DEBUG traces
      const timingLogs = logs.filter((l) => l.level === "info" && l.method === "stageTiming");
      expect(timingLogs.length).toBeGreaterThanOrEqual(7);
      const sampleTiming = timingLogs[0]!.context as Record<string, unknown>;
      expect(sampleTiming).toHaveProperty("runId", "run-e2e-1");
      expect(sampleTiming).toHaveProperty("wallMs");
      expect(sampleTiming).toHaveProperty("tokensTotal");
      expect(logs.some((l) => l.level === "debug")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("isolates unrelated child threads with { tools: [], skills: [] } in registerSessionPolicies", () => {
    const { db, bb } = makeInMemoryBb();
    try {
      let registeredHook: ((ctx: Record<string, unknown>) => unknown) | null = null;
      const fakeBb = {
        ...bb,
        agents: {
          configure: (fn: (ctx: Record<string, unknown>) => unknown) => {
            registeredHook = fn;
          },
        },
      } as unknown as BbPluginApi;

      const repo = createBbRuntimeRepo(fakeBb);
      repo.registerSessionPolicies([], {
        pluginToolNames: ["graph_orchestrator_run_start", "graph_orchestrator_run_status"],
        stageToolsFor: () => null,
        resolveComposerConfig: () => null,
      });

      expect(registeredHook).not.toBeNull();
      const childResult = registeredHook!({
        thread: { id: "thr-child", parentThreadId: "thr-parent" },
        pluginMetadata: {},
      }) as { tools?: unknown[]; skills?: unknown[] };
      expect(childResult.tools).toEqual([]);
      expect(childResult.skills).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("renders calm archive stub for legacy v1.x ::graph-orch cards without throwing", async () => {
    mockRpcCall.mockResolvedValueOnce({ kind: "legacy_v1", runId: "run-old-v1" });

    render(
      createElement(GraphOrchDirectiveCard, {
        name: "graph-orch",
        attributes: { run: "run-old-v1" },
        children: "",
      } as never),
    );

    await waitFor(() => {
      expect(screen.getByText("Запуск прошлой версии — архив")).toBeTruthy();
    });
    expect(screen.queryByRole("button")).toBeNull();
  });
});
