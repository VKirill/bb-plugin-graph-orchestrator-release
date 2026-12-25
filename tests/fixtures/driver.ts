import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { runWorkspaceSchema } from "@/src/contracts/run-workspace-schemas";
import type { V2ControlSource, V2RunRecord, V2StageRecord, V2StartRunInput } from "@/src/contracts/v2-schemas";
import type { GitDeliveryReceipt } from "@/src/modules/execution-pool";
import {
  createV2DriverService,
  createV2LessonsService,
  createV2LessonsSqliteRepo,
  createV2RunsSqliteRepo,
  type V2Bridge,
  type V2DriverDeps,
  type V2LessonsService,
} from "@/src/modules/execution-pool/server";
import { DEFAULT_ORCHESTRATOR_SETTINGS } from "@/src/modules/pm-room/server";
import { ALL_MIGRATION_STATEMENTS } from "@/src/shared/earlier-tables";
import { sectionFrom } from "@/src/shared/sections";

export const RUN_ID = "run-invented";

export const RECEIPT: GitDeliveryReceipt = {
  ok: true,
  skipped: false,
  branchName: "feat/x",
  baseBranch: "main",
  commitSha: "a".repeat(40),
  pushed: true,
  prUrl: null,
  prCommented: false,
  mergedToBase: false,
  branchDeleted: false,
  worktreeCleaned: true,
  summary: "Git delivery: pushed feat/x",
};

export interface V2DriverFixtureOptions extends Partial<Omit<V2DriverDeps, "bridge" | "lessons">> {
  bridge?: Partial<V2Bridge>;
  lessons?: V2LessonsService;
}

/** A real SQLite-backed v2 driver with controllable fake agents and a manual clock. */
export function driverWithAgents(overrides: V2DriverFixtureOptions = {}) {
  const db = new Database(":memory:");
  for (const sql of ALL_MIGRATION_STATEMENTS) db.exec(sql);
  let now = 1_700_000_000_000;
  const nowFn = overrides.nowFn ?? (() => (now += 1));
  const bb = {
    storage: {
      database: () => db,
      migrate: (target: Database.Database, statements: readonly string[]) => {
        for (const statement of statements) target.exec(statement);
      },
    },
  } as unknown as BbPluginApi;

  const runs = overrides.runs ?? createV2RunsSqliteRepo(bb, { db, nowFn });
  const lessonsRepo = createV2LessonsSqliteRepo(bb, { db, nowFn });
  const lessons: V2LessonsService = overrides.lessons ?? createV2LessonsService({
    lessons: lessonsRepo,
    mirror: { appendProjectLesson: async () => ({ ok: true, error: null, written: true }) },
  });

  const prompts = new Map<string, string>();
  const threadKeys = new Map<string, { threadId: string; role: string }>();
  const spawned: Array<{ threadId: string; role: string; title: string; prompt: string; access: string; parentThreadId?: string }> = [];
  const continued: Array<{ threadId: string; text: string }> = [];
  const notices: Array<{ threadId: string; title: string; body: string; level?: string }> = [];
  const realtime: Array<{ channel: string; payload: unknown }> = [];

  const defaultBridge: V2Bridge = {
    spawnRoleThread: async (params) => {
      const threadId = "thr-" + String(spawned.length + 1);
      prompts.set(threadId, params.prompt);
      if (params.threadKey) {
        threadKeys.set(params.threadKey, { threadId, role: params.role });
      }
      spawned.push({
        threadId,
        role: params.role,
        title: params.title,
        prompt: params.prompt,
        access: params.access ?? "change",
        ...(params.parentThreadId === undefined ? {} : { parentThreadId: params.parentThreadId }),
      });
      return {
        ok: true,
        role: params.role,
        threadId,
        reused: false,
        policyEnforcement: "stock-advisory",
        via: "stock-sqlite-key",
      };
    },
    recoverRoleThread: async (params) => {
      const known = threadKeys.get(params.threadKey);
      if (!known) return null;
      if (known.role !== params.role) throw new Error("The pending chat belongs to another role");
      return known.threadId;
    },
    continueThread: async (params) => {
      continued.push({ threadId: params.threadId, text: params.text });
      prompts.set(params.threadId, params.text);
      return true;
    },
    inspectThreadCompletion: async ({ threadId }) => ({
      threadId,
      state: "idle",
      output: null,
      error: null,
      lastActivityAt: now,
    }),
    notifyThread: async ({ threadId, title, body, level }) => {
      notices.push({ threadId, title, body, ...(level === undefined ? {} : { level }) });
      return { delivered: true, via: "vk-system-notice" };
    },
    readOwnerWords: async () => [],
    publishRealtime: (channel, payload) => {
      realtime.push({ channel, payload });
    },
    beginOperation: () => () => undefined,
    resolveThreadWorkspace: async ({ threadId }) => ({
      threadId,
      projectId: "proj",
      environmentId: "env-src",
      workspacePath: "/work/project",
      hostId: "host",
      isGitRepo: true,
      branchName: "main",
    }),
    resolveEnvironmentWorkspace: async ({ environmentId }) => ({
      environmentId,
      projectId: "proj",
      workspacePath: "/work/project",
      hostId: "host",
    }),
    locateProjectFolder: async () => ({
      projectId: "proj",
      workspacePath: "/work/project",
      hostId: "host",
      environmentId: "env-src",
    }),
  };

  const bridge: V2Bridge = { ...defaultBridge, ...overrides.bridge };
  const driver = createV2DriverService({
    runs,
    bridge,
    checks: overrides.checks ?? {
      execute: async () => ({ ok: true, summary: "STAGE0 check=test exit=0" }),
    },
    delivery: overrides.delivery ?? {
      deliverAndCleanup: async () => RECEIPT,
    },
    release: overrides.release ?? {
      release: async () => ({ ok: true, behind: null }),
    },
    workspace: overrides.workspace ?? {
      prepare: async (input) => ({
        kind: "ready",
        own: { environmentId: "env-copy", workspacePath: "/work/copy", hostId: input.hostId ?? "host" },
        runWorkspace: runWorkspaceSchema.parse({
          mode: "own",
          sourcePath: input.sourcePath ?? "/work/project",
          repoRoot: input.sourcePath ?? "/work/project",
          worktreePath: "/work/copy",
          branchName: "feat/x",
          baseCommit: "a".repeat(40),
          startBranch: "main",
        }),
      }),
      restoreReviewedFiles: async () => ({ files: [], savedAs: null }),
      release: async () => ({ released: true, reason: null }),
      releaseFinished: async () => ({
        scanned: 0,
        cleaned: 0,
        keptActive: 0,
        cleanedEnvironmentIds: [],
        errors: [],
      }),
    },
    lessons,
    settings: overrides.settings ?? {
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
    models: overrides.models ?? {
      fillOpenRoles: async (chosen) => chosen,
    },
    sections: overrides.sections ?? {
      findSection: async (input) =>
        sectionFrom(input.projectId, input.hostId ?? null, { folder: input.workspaceRoot ?? "/work/project", top: null }),
    },
    nowFn,
    ...(overrides.newRunId === undefined ? {} : { newRunId: overrides.newRunId }),
    ...(overrides.logger === undefined ? {} : { logger: overrides.logger }),
  });

  const run = (runId = RUN_ID): V2RunRecord => {
    const found = runs.getRun(runId);
    if (found === null) throw new Error("missing v2 run " + runId);
    return found;
  };
  const stages = (runId = RUN_ID): V2StageRecord[] => runs.listStages(runId);
  const chat = (stageKeyOrPrefix: string, runId = RUN_ID): string => {
    const all = stages(runId);
    const match = all.filter((s) => s.stageKey === stageKeyOrPrefix).at(-1)
      ?? all.filter((s) => s.stageKey.startsWith(stageKeyOrPrefix)).at(-1);
    const threadId = match?.threadId;
    if (threadId === null || threadId === undefined) {
      throw new Error("no chat for " + stageKeyOrPrefix + " among " + all.map((s) => s.stageKey).join(", "));
    }
    return threadId;
  };
  const handIn = async (stageKey: string, form: Record<string, unknown>, runId = RUN_ID): Promise<void> => {
    const threadId = chat(stageKey, runId);
    const answer = await driver.submitStageResult(threadId, form);
    if (!answer.ok) throw new Error(answer.message);
    await driver.handleThreadIdle(threadId, "Done.");
    await driver.settled();
  };

  return {
    db,
    bb,
    runs,
    lessons,
    driver,
    spawned,
    continued,
    notices,
    realtime,
    run,
    stages,
    chat,
    prompt: (stageKey: string, runId = RUN_ID) => prompts.get(chat(stageKey, runId)) ?? "",
    keys: (runId = RUN_ID) => stages(runId).map((s) => s.stageKey),
    pass: (ms: number) => {
      now += ms;
    },
    now: () => now,
    start: (input: Partial<V2StartRunInput> = {}, source: V2ControlSource = "ui_owner_click") =>
      driver.startRun(
        {
          runId: RUN_ID,
          projectId: "proj",
          title: "Invented run",
          goal: "Repair the sum in src/sum.ts.",
          workspaceRoot: "/work/project",
          hostId: "host",
          threadId: "thr-owner",
          ...input,
        },
        source,
      ),
    handIn,
    close: () => {
      db.close();
    },
  };
}
