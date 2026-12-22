import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import {
  classifyDeliveryFailure,
  evaluateDeliveryClosingProgress,
  type GitDeliveryReceipt,
} from "@/src/modules/execution-pool";
import {
  HANDOFF_MIGRATION_STATEMENTS,
  HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
  HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
  HANDOFF_V160_MIGRATION_STATEMENTS,
  createHandoffDriverService,
  createHandoffSqliteRepo,
  type HandoffSqliteRepo,
} from "@/src/modules/execution-pool/server";

const TEST_NOW_MS = 1_770_000_000_000;

function migrateHandoffSchema(db: Database.Database): void {
  for (const sql of [
    ...HANDOFF_MIGRATION_STATEMENTS,
    ...HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
    ...HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
    ...HANDOFF_V160_MIGRATION_STATEMENTS,
  ]) {
    try {
      db.exec(sql);
    } catch (error) {
      if (error instanceof Error && error.message.includes("duplicate column name")) {
        continue;
      }
      throw error;
    }
  }
}

function makePipeline(overrides: Partial<HandoffPipelineRecord> = {}): HandoffPipelineRecord {
  return {
    pipelineId: "hp-delivery-invented",
    runId: "run-delivery-invented",
    projectId: "proj-invented",
    environmentId: null,
    workspaceRoot: "/invented/workspace",
    hostId: null,
    parentThreadId: "thr-parent-invented",
    routeKind: "feature",
    workType: "backend",
    title: "Invented delivery recovery pipeline",
    goal: "Verify delivery failure recovery classification.",
    qualityLoopMode: "blockers-only",
    maxFixRounds: 2,
    autoEscalateFailures: 2,
    maxParallelWorkers: 2,
    pilotFirstRequired: false,
    allowGreenAutoAdvance: true,
    stage: "merge_judge",
    status: "running",
    fixRound: 0,
    currentWaveIndex: 0,
    closingRound: 0,
    closingHistory: [],
    humanStopReason: null,
    ownerNeed: null,
    waveTasks: [],
    error: null,
    createdAt: 1000,
    updatedAt: 1000,
    completedAt: null,
    ...overrides,
  };
}

function deliveryReceipt(overrides: Partial<GitDeliveryReceipt>): GitDeliveryReceipt {
  return {
    ok: false,
    skipped: false,
    branchName: "feat/invented-run",
    baseBranch: "main",
    commitSha: "abc123",
    pushed: false,
    prUrl: null,
    prCommented: false,
    mergedToBase: false,
    branchDeleted: false,
    worktreeCleaned: false,
    summary: "invented delivery failure",
    error: "invented delivery failure",
    ...overrides,
  };
}

function judgePassText(): string {
  return [
    "HANDOFF_LANE: green",
    "HANDOFF_STATUS: pass",
    "HANDOFF_SUMMARY: invented work is ready",
    "HANDOFF_BLOCKERS: []",
  ].join("\n");
}

interface DeliveryHarness {
  db: Database.Database;
  handoffRepo: HandoffSqliteRepo;
  driver: ReturnType<typeof createHandoffDriverService>;
  spawns: Array<Record<string, unknown>>;
  notices: Array<Record<string, unknown>>;
  settledCalls: unknown[];
  deliveryCalls: number;
  close(): void;
}

function createDeliveryHarness(receipts: readonly GitDeliveryReceipt[]): DeliveryHarness {
  const db = new Database(":memory:");
  migrateHandoffSchema(db);
  const bb = {
    storage: {
      database: () => db,
    },
  } as unknown as BbPluginApi;
  const handoffRepo = createHandoffSqliteRepo(bb, { nowFn: () => TEST_NOW_MS });
  const spawns: Array<Record<string, unknown>> = [];
  const notices: Array<Record<string, unknown>> = [];
  const settledCalls: unknown[] = [];
  let spawnCount = 0;
  let deliveryCount = 0;
  const driver = createHandoffDriverService({
    handoffRepo,
    executionPoolService: {
      spawnRoleThread: vi.fn(async params => {
        spawnCount += 1;
        const threadId = "thr_delivery_spawn_" + String(spawnCount);
        spawns.push({ ...params, threadId });
        return {
          ok: true,
          threadId,
          reused: false,
          role: params.role,
          modelRole: params.modelRole,
          providerId: "invented-provider",
          model: "invented-model",
          policyEnforcement: "stock-advisory" as const,
          via: "stock-sqlite-key" as const,
        };
      }),
    },
    coreBridgeService: {
      notifyThread: vi.fn(async params => {
        notices.push(params as unknown as Record<string, unknown>);
        return { delivered: true, via: "vk-system-notice" as const };
      }),
      publishRealtime: vi.fn(),
    },
    deliverAndCleanup: async () => {
      const receipt = receipts[Math.min(deliveryCount, receipts.length - 1)];
      deliveryCount += 1;
      if (receipt === undefined) {
        throw new Error("missing invented receipt");
      }
      return receipt;
    },
    onPipelineSettled: input => {
      settledCalls.push(input);
    },
    nowFn: () => TEST_NOW_MS,
  });
  return {
    db,
    handoffRepo,
    driver,
    spawns,
    notices,
    settledCalls,
    get deliveryCalls() {
      return deliveryCount;
    },
    close() {
      db.close();
    },
  };
}

function seedGreenJudge(harness: DeliveryHarness, runId: string): string {
  const pipeline = harness.handoffRepo.createPipeline({
    runId,
    projectId: "proj-invented",
    environmentId: null,
    workspaceRoot: "/invented/workspace",
    hostId: null,
    parentThreadId: "thr_parent_invented",
    routeKind: "feature",
    workType: "backend",
    title: "Invented delivery recovery run",
    goal: "Verify recoverable delivery behavior.",
    qualityLoopMode: "blockers-only",
    maxFixRounds: 2,
    autoEscalateFailures: 2,
    maxParallelWorkers: 2,
    pilotFirstRequired: false,
    allowGreenAutoAdvance: true,
    stage: "merge_judge",
    waveTasks: [],
  });
  const stage0 = harness.handoffRepo.insertStageThreadSync({
    pipelineId: pipeline.pipelineId,
    stage: "stage0_verify",
    stageKey: "stage0_verify:r0",
    threadId: "thr_stage0_" + runId,
    role: "host",
    modelRole: "stage0-zero-llm",
  });
  harness.handoffRepo.completeStageThread({
    threadId: stage0.threadId,
    status: "completed",
    verdict: "pass",
    summary: "STAGE0 check=npm test exit=0",
    blockers: [],
    error: null,
  });
  return harness.handoffRepo.insertStageThreadSync({
    pipelineId: pipeline.pipelineId,
    stage: "merge_judge",
    stageKey: "merge_judge:r0",
    threadId: "thr_judge_" + runId,
    role: "critic",
    modelRole: "merge-judge",
  }).threadId;
}

async function completeJudge(harness: DeliveryHarness, runId: string): Promise<HandoffPipelineRecord> {
  const judgeThreadId = seedGreenJudge(harness, runId);
  await harness.driver.handleThreadIdle({
    threadId: judgeThreadId,
    lastAssistantText: judgePassText(),
  });
  const pipeline = harness.handoffRepo.getPipelineByRunId(runId);
  if (pipeline === null) {
    throw new Error("missing invented delivery pipeline");
  }
  return pipeline;
}

describe("v1.9.0 delivery recovery classifier", () => {
  it("sends a found secret to the fixer whatever its line number, with the advice before the list", () => {
    const list = Array.from({ length: 9 }, (_, i) => "src/modules/invented/fixtures/file-" + String(i) + ".ts:403 (AWS access key, commit 0123456789ab)");
    const result = classifyDeliveryFailure({
      operation: "git_delivery",
      message: "nothing was pushed: secret scan found 9 possible secret(s) in commits of branch feat/x that are not on origin yet" +
        ". Remove each value from the listed commit itself, not only from the latest version of the file: " + list.join(", "),
    });
    expect(result.kind).toBe("agent-fixable");
    expect(result.ownerNeed).toBeNull();
    expect(result.openItem).toContain("Remove each value from the listed commit itself");
  });

  it("classifies transient network and timeout failures for one retry", () => {
    for (const message of [
      "git push failed: ETIMEDOUT while reaching origin",
      "network timeout during TLS connection",
      "temporary failure resolving the invented git host",
    ]) {
      const classified = classifyDeliveryFailure({ operation: "git_delivery", message });
      expect(classified.kind).toBe("transient");
      expect(classified.retryOnce).toBe(true);
    }
  });

  it("classifies merge conflicts, rejected pushes, hooks, and check failures as agent-fixable", () => {
    for (const message of [
      "Merge conflict merging feat/invented into main; merge aborted safely",
      "git push failed: rejected non-fast-forward, failed to push some refs",
      "pre-push hook failed because npm test exited 1",
      "failing check: invented composer smoke exited 1",
      "post-verify check failure: invented health check returned 500",
    ]) {
      const classified = classifyDeliveryFailure({ operation: "git_delivery", message });
      expect(classified.kind).toBe("agent-fixable");
      expect(classified.retryOnce).toBe(false);
      expect(classified.openItem).toContain("Resolve git delivery failure");
    }
    const postVerify = classifyDeliveryFailure({
      operation: "post_delivery_verification",
      message: "invented health endpoint still returns the old version",
    });
    expect(postVerify.kind).toBe("agent-fixable");
    expect(postVerify.openItem).toContain("Resolve post-delivery verification failure");
  });

  it("classifies auth, permission, missing credential, and protected-branch failures as owner-only", () => {
    for (const message of [
      "git push failed: Authentication failed for origin",
      "Permission denied while writing the invented repository",
      "missing credential for the git remote",
      "protected-branch policy rejects direct pushes to main",
    ]) {
      const classified = classifyDeliveryFailure({ operation: "git_delivery", message });
      expect(classified.kind).toBe("owner-only");
      expect(classified.ownerNeed).toContain("Owner action is required");
    }
  });

  it("leaves unrecognized failures unknown and applies the two-round no-progress rule", () => {
    const classified = classifyDeliveryFailure({
      operation: "git_delivery",
      message: "invented porcelain invariant exploded",
    });
    expect(classified.kind).toBe("unknown");

    const repeated = "Resolve git delivery failure: invented porcelain invariant exploded";
    const first = evaluateDeliveryClosingProgress(makePipeline({
      closingRound: 1,
      closingHistory: [{ round: 1, openItems: [repeated] }],
    }), repeated);
    expect(first).toMatchObject({ canStart: true, repeatedRoundCount: 1 });
    const second = evaluateDeliveryClosingProgress(makePipeline({
      closingRound: 2,
      closingHistory: [
        { round: 1, openItems: [repeated] },
        { round: 2, openItems: [repeated] },
      ],
    }), repeated);
    expect(second).toMatchObject({ canStart: false, stopReason: "no_progress" });
    const capped = evaluateDeliveryClosingProgress(makePipeline({
      closingRound: 4,
      closingHistory: [{ round: 4, openItems: ["a different verified failure"] }],
    }), "a new failure");
    expect(capped).toMatchObject({ canStart: false, stopReason: "cap_reached" });
  });
});

describe("v1.9.0 delivery recovery driver integration", () => {
  it("turns a merge conflict into a closing round instead of awaiting_human", async () => {
    const conflict = "Merge conflict merging feat/invented into main; merge aborted safely.";
    const harness = createDeliveryHarness([
      deliveryReceipt({
        ok: false,
        summary: conflict,
        error: conflict,
      }),
    ]);
    try {
      const pipeline = await completeJudge(harness, "run_invented_merge_conflict");
      expect(pipeline.status).toBe("running");
      expect(pipeline.stage).toBe("fixer");
      expect(pipeline.closingRound).toBe(1);
      expect(pipeline.closingHistory?.[0]?.openItems[0]).toContain("Merge conflict merging");
      expect(harness.spawns).toHaveLength(1);
      expect(String(harness.spawns[0]?.prompt)).toContain("Merge conflict merging");
      expect(harness.settledCalls).toHaveLength(0);
      expect(String(harness.notices.at(-1)?.title)).toContain("closing round started");
    } finally {
      harness.close();
    }
  });

  it("turns an auth failure into an owner-only stop with ownerNeed", async () => {
    const authFailure = "git push failed: Authentication failed for origin";
    const harness = createDeliveryHarness([
      deliveryReceipt({
        ok: false,
        summary: authFailure,
        error: authFailure,
      }),
    ]);
    try {
      const pipeline = await completeJudge(harness, "run_invented_auth_failure");
      expect(pipeline.status).toBe("awaiting_human");
      expect(pipeline.humanStopReason).toBe("owner_input");
      expect(pipeline.ownerNeed).toContain("Owner action is required for git delivery");
      expect(pipeline.ownerNeed).toContain("Authentication failed");
      expect(harness.spawns).toHaveLength(0);
      expect(harness.settledCalls).toHaveLength(0);
      expect(harness.notices.at(-1)).toMatchObject({
        title: "Git delivery needs owner input",
        level: "error",
      });
    } finally {
      harness.close();
    }
  });

  it("retries a transient delivery failure once and completes when the retry succeeds", async () => {
    const transient = "git push failed: ETIMEDOUT while reaching origin";
    const harness = createDeliveryHarness([
      deliveryReceipt({
        ok: false,
        summary: transient,
        error: transient,
      }),
      deliveryReceipt({
        ok: true,
        pushed: true,
        summary: "Git delivery: invented retry pushed",
      }),
    ]);
    try {
      const pipeline = await completeJudge(harness, "run_invented_transient_delivery");
      expect(pipeline.status).toBe("completed");
      expect(pipeline.stage).toBe("done");
      expect(harness.deliveryCalls).toBe(2);
      expect(harness.spawns).toHaveLength(0);
      expect(harness.settledCalls).toHaveLength(1);
      expect(harness.notices.at(-1)).toMatchObject({
        title: "Autonomous handoff completed",
      });
      expect(String(harness.notices.at(-1)?.body)).toContain("invented retry pushed");
    } finally {
      harness.close();
    }
  });
});
