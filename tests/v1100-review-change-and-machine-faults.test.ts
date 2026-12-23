import type { BbPluginApi } from "@get-bb/plugin-sdk";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { checksOf } from "@/tests/fixtures/project-checks";
import {
  handoffPipelineRecordSchema,
  type HandoffPipelineRecord,
  type HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import type { ReviewChange } from "@/src/contracts/run-workspace-schemas";
import {
  buildHierarchicalStagePrompt,
  MAX_STAGE_PROMPT_CHARS,
  planNextHandoffTransition,
  reviewedTreeToKeep,
  runStage0DeterministicChecks,
  stageAgentAccess,
  type HandoffPlannerAction,
  type Stage0CommandExecutionResult,
} from "@/src/modules/execution-pool";
import {
  createHandoffDriverService,
  createHandoffSqliteRepo,
  hostCheckIsDue,
  type HandoffStage0CheckResult,
} from "@/src/modules/execution-pool/server";

const BASE = "a".repeat(40);
const CHANGE: ReviewChange = {
  patchPath: ".graph-orchestrator/change-r0.patch",
  baseCommit: BASE,
  tree: "b".repeat(40),
  round: "r0",
  fileCount: 2,
  added: 12,
  deleted: 3,
  files: [
    { path: "src/invented.ts", added: 12, deleted: 3 },
    { path: "package-lock.json", added: 900, deleted: 10, omitted: true },
  ],
};

function makePipeline(overrides: Partial<Record<keyof HandoffPipelineRecord, unknown>> = {}): HandoffPipelineRecord {
  return handoffPipelineRecordSchema.parse({
    pipelineId: "hp-1100", runId: "run-1100", projectId: "proj-invented", environmentId: "env-copy",
    workspaceRoot: "/copies/run-1100", hostId: "host-invented", parentThreadId: null, routeKind: "feature",
    workType: "backend", title: "Invented run", goal: "Reach the invented goal.", qualityLoopMode: "blockers-only",
    maxFixRounds: 2, coderFixAttempts: 1, fixerEscalationAttempts: 1, autoEscalateFailures: 2, maxParallelWorkers: 3,
    pilotFirstRequired: false, allowGreenAutoAdvance: true, stage: "stage0_verify", status: "running", fixRound: 0,
    currentWaveIndex: 0, waveTasks: [], error: null, createdAt: 1, updatedAt: 1, completedAt: null,
    ...overrides,
  });
}

function stage0Record(stageKey: string, blockers: string[] = []): HandoffStageThreadRecord {
  return {
    stageThreadId: "st-" + stageKey, pipelineId: "hp-1100", stage: "stage0_verify", stageKey,
    threadId: "host-" + stageKey, role: "host", modelRole: "stage0-zero-llm", providerId: null, model: null,
    waveIndex: 0, nodeId: null, status: "completed", verdict: blockers.length === 0 ? "pass" : "fail",
    mergeLane: null, waveTasks: [], summary: "STAGE0 invented", blockers, error: null, createdAt: 2, updatedAt: 2, completedAt: 2,
  };
}

function contextOf(prompt: string): string {
  return prompt.slice(prompt.indexOf("<handoff_context>"), prompt.indexOf("</handoff_context>"));
}

describe("the change file in the instructions of a stage", () => {
  it("names the patch and every file for the reviewers and forbids rebuilding the change", () => {
    const prompt = buildHierarchicalStagePrompt("review_fanout", makePipeline({ reviewChange: CHANGE }), {
      criticKind: "code-critic",
    });
    expect(prompt).toContain("/copies/run-1100/.graph-orchestrator/change-r0.patch");
    expect(prompt).toContain("src/invented.ts (+12/-3)");
    expect(prompt).toContain("package-lock.json (+900/-10) - lines are not in the patch, open the file");
    expect(prompt).toContain("do not rebuild it with git");
    expect(prompt).toContain("they show another copy of the project");
  });

  it("keeps the goal, the change and the task whole when everything else is too long", () => {
    const goal = "Goal start. " + "g".repeat(11_900) + " goal end.";
    const noise = {
      projectContextSummary: "p".repeat(20_000),
      upstreamStageThreads: [{ ...stage0Record("stage0_verify:r0"), summary: "u".repeat(20_000) }],
    };
    const review = contextOf(buildHierarchicalStagePrompt(
      "review_fanout", makePipeline({ goal, reviewChange: CHANGE }), { criticKind: "code-critic", ...noise },
    ));
    expect(review).toContain("goal end.");
    expect(review).toContain("src/invented.ts (+12/-3)");
    expect(review).toMatch(/background shortened to \d+ characters/);

    const task = {
      nodeId: "node-a", title: "Slice", prompt: "Slice start. " + "t".repeat(2_300) + " slice end.", waveIndex: 0,
      ownsPaths: ["src/a.ts"], dependsOn: [], workType: "backend" as const,
    };
    const worker = contextOf(buildHierarchicalStagePrompt("wave_exec", makePipeline({ goal, waveTasks: [task] }), { task, ...noise }));
    expect(worker).toContain("goal end.");
    expect(worker).toContain("slice end.");
  });

  it("tells agents what the run's own copy lacks", () => {
    const prompt = buildHierarchicalStagePrompt("wave_exec", makePipeline({
      runWorkspace: {
        mode: "own", sourcePath: "/work/project", dependenciesReady: false,
        parentRuleFiles: ["/work/AGENTS.md"], leftOut: ["big.bin (too large)"],
      },
    }));
    expect(prompt).toContain("/work/AGENTS.md");
    expect(prompt).toContain("Dependencies are not installed");
    expect(prompt).toContain("big.bin (too large)");
    expect(prompt).toContain("Work only here");
  });
});

describe("the instructions of a stage", () => {
  const item = (index: number) => "Open item " + String(index) + " " + "i".repeat(860) + " end-of-" + String(index);
  const items = Array.from({ length: 8 }, (_, index) => item(index));

  it("give the judge of a closing round every item it has to close", () => {
    const prompt = buildHierarchicalStagePrompt("merge_judge", makePipeline({
      goal: "g".repeat(6_000), closingRound: 1, reviewChange: { ...CHANGE, files: manyFiles(40), fileCount: 40 },
    }), { blockers: items, projectContextSummary: "p".repeat(20_000) });
    for (let index = 0; index < items.length; index += 1) expect(prompt).toContain("end-of-" + String(index));
  });

  it("keep the judge's evidence whole beside the longest goal and change", () => {
    const report = (stage: "review_fanout" | "wave_exec", index: number): HandoffStageThreadRecord => ({
      ...stage0Record(stage + ":r0:" + String(index)), stage, stageThreadId: stage + String(index), nodeId: "node-" + String(index),
      summary: "npm test exit 0. " + "s".repeat(900), blockers: stage === "review_fanout" ? items.slice(0, 6) : [],
    });
    const prompt = buildHierarchicalStagePrompt("merge_judge", makePipeline({
      goal: "g".repeat(12_000), closingRound: 1, reviewChange: { ...CHANGE, files: manyFiles(100), fileCount: 100 },
    }), {
      role: "critic", blockers: items, projectContextSummary: "p".repeat(20_000), stage0Summary: "STAGE0 check=test exit=0",
      upstreamStageThreads: [
        stage0Record("stage0_verify:r0"),
        ...[1, 2, 3].map((index) => report("review_fanout", index)),
        ...[1, 2, 3, 4, 5].map((index) => report("wave_exec", index)),
      ],
    });
    expect(prompt.length).toBeLessThanOrEqual(MAX_STAGE_PROMPT_CHARS);
    for (const index of [1, 2, 3, 4, 5]) expect(prompt).toContain("wave_exec:r0:" + String(index));
    expect(prompt).toContain("end-of-7");
    expect(prompt).toMatch(/goal shortened to its first \d+ characters/);
    expect(prompt).toMatch(/- \d+ more files are in the patch file/);
  });

  it("say what the role allows, because BB cannot withhold tools everywhere", () => {
    const text = (stage: Parameters<typeof buildHierarchicalStagePrompt>[0], role: "pm-readonly" | "critic" | "docs-writer") =>
      buildHierarchicalStagePrompt(stage, makePipeline(), { role }).split("</role_boundary>")[0]!;
    expect(text("spec_architect", "pm-readonly")).toContain("This stage only reads");
    expect(text("review_fanout", "critic")).toContain("This stage only reads");
    expect(text("content_revise", "docs-writer")).toContain("Do not edit source code");

    const plan = planNextHandoffTransition(makePipeline({ stage: "spec_architect" }), [], { type: "pipeline.started" });
    expect(spawnsOf(plan).length).toBeGreaterThan(0);
    for (const thread of spawnsOf(plan)) expect(thread.prompt).toMatch(/This stage only reads|Code worker\./);
  });

  it("warn everybody who edits that code maps show another copy", () => {
    for (const stage of ["wave_exec", "fixer", "recovery_architect"] as const) {
      expect(buildHierarchicalStagePrompt(stage, makePipeline())).toContain("they show another copy of the project");
    }
  });
});

function manyFiles(count: number) {
  return Array.from({ length: count }, (_, index) =>
    ({ path: "src/" + "deep/".repeat(13) + "file-" + String(index) + ".ts", added: 1, deleted: 1 }));
}

const OK: Stage0CommandExecutionResult = { exitCode: 0, timedOut: false, durationMs: 2_000, stdoutSnippet: "", stderrSnippet: "" };
const HUNG: Stage0CommandExecutionResult = { ...OK, exitCode: null, timedOut: true };

function runChecks(testResult: Stage0CommandExecutionResult, onStartingCode: Stage0CommandExecutionResult | null) {
  const startingCode = vi.fn(async () => onStartingCode);
  return {
    startingCode,
    result: runStage0DeterministicChecks({
      routeKind: "feature", workspaceRoot: "/copies/run-1100", hostId: "host-invented",
      workspaceSource: "environment-worktree",
      runCommand: async ({ argv }) => {
        const command = argv.join(" ");
        if (command === "npm test") return testResult;
        if (command === "git rev-parse --short HEAD") return { ...OK, stdoutSnippet: "abc1234\n" };
        if (command.startsWith("git merge-base")) return { ...OK, stdoutSnippet: "def5678\n" };
        return OK;
      },
      findChecks: async () => checksOf(JSON.stringify({ scripts: { test: "vitest run" } })),
      runOnStartingCode: startingCode,
    }),
  };
}

describe("a check that does not finish", () => {
  it.each([
    ["the change when the starting code passes", HUNG, OK, "[caused-by-change] "],
    ["the change when the starting code merely fails", HUNG, { ...OK, exitCode: 1 }, "[caused-by-change] "],
    ["the machine when the tool is missing in both", { ...OK, exitCode: 127, stderrSnippet: "sh: vitest: command not found" },
      { ...OK, exitCode: 127, stderrSnippet: "sh: vitest: command not found" }, "[environment] "],
  ])("blames %s", async (_name, changed, base, prefix) => {
    const { result } = runChecks(changed, base);
    const { ok, blockers, summary } = await result;
    expect(ok).toBe(false);
    expect(blockers).toHaveLength(1);
    expect(blockers![0]!.startsWith(prefix)).toBe(true);
    expect(summary).toContain("test-on-starting-code");
  });

  it("goes on without a check that is too slow with and without the change, and says so", async () => {
    const { ok, blockers, summary } = await runChecks(HUNG, HUNG).result;
    expect(ok).toBe(true);
    expect(blockers ?? []).toEqual([]);
    expect(summary).toMatch(/^STAGE0 not-checked=test reason=.*needs more than 300 s here, also on the starting code/m);
  });

  it("does not clear the change when the starting code fails in another way", async () => {
    const missing = { ...OK, exitCode: 127, stderrSnippet: "sh: vitest: command not found" };
    const { ok, blockers } = await runChecks(HUNG, missing).result;
    expect(ok).toBe(false);
    expect(blockers![0]).toMatch(/^Stage-0 npm test timed out/);
  });

  it("does not look at the starting code for an ordinary failure, and stays neutral without it", async () => {
    const failing = runChecks({ ...OK, exitCode: 1, stdoutSnippet: "1 test failed" }, OK);
    const { blockers } = await failing.result;
    expect(blockers).toHaveLength(1);
    expect(blockers![0]).toMatch(/^Stage-0 .*failed \(exit 1\): 1 test failed$/);
    expect(failing.startingCode).not.toHaveBeenCalled();
    expect((await runChecks(HUNG, null).result).blockers![0]).toMatch(/^Stage-0 npm test timed out/);
  });

  it("names the commit the change starts from", async () => {
    expect(await runChecks(OK, null).result).toMatchObject({ ok: true, changeBase: "abc1234" });
  });
});

function afterStage0(blockers: string[], records = [stage0Record("stage0_verify:r0", blockers)]): HandoffPlannerAction[] {
  return planNextHandoffTransition(makePipeline(), records, { type: "stage0.completed", ok: false, blockers });
}

function spawnsOf(actions: HandoffPlannerAction[]) {
  return actions.flatMap((action) => action.type === "spawn_threads" ? action.threads : []);
}

describe("what follows a failed check", () => {
  const environment = "[environment] The same command does not finish on the starting code either. Stage-0 test timed out";
  const defect = "Stage-0 typecheck failed (exit 2): src/invented.ts(1,1)";

  it("stops with a named need and starts no agent when the machine is at fault", () => {
    const actions = afterStage0([environment]);
    expect(spawnsOf(actions)).toEqual([]);
    expect(actions[0]).toMatchObject({
      type: "mark_status", status: "awaiting_human", humanStopReason: "infrastructure_offline",
      ownerNeed: expect.stringContaining("does not finish on the starting code either") as unknown,
    });
  });

  it("gives the fixer only what it can repair", () => {
    const [fixer] = spawnsOf(afterStage0([environment, defect]));
    expect(fixer?.modelRole).toBe("code-worker");
    expect(contextOf(fixer!.prompt)).toContain("- C1 " + defect);
    expect(fixer!.prompt.slice(fixer!.prompt.indexOf("Known blockers:"), fixer!.prompt.indexOf("Goal:"))).not.toContain("[environment]");
  });

  it("repeats an unexplained machine fault once before it stops", () => {
    const missing = "[infra-ci] secret scan could not run: spawn git ENOSPC";
    expect(afterStage0([missing])).toEqual([expect.objectContaining({ type: "run_host_stage0", stageKey: "stage0_verify:r0:retry1" })]);
    const second = afterStage0([missing], [stage0Record("stage0_verify:r0", [missing]), stage0Record("stage0_verify:r0:retry1", [missing])]);
    expect(spawnsOf(second)).toEqual([]);
    expect(second[0]).toMatchObject({ status: "awaiting_human", humanStopReason: "infrastructure_offline" });
  });

  it("lets a fixer look at a missing command that nobody compared with the starting code", () => {
    const missing = "[infra-ci] Stage-0 npm run build failed (exit 127): sh: newtool: command not found";
    expect(afterStage0([missing])).toEqual([expect.objectContaining({ type: "run_host_stage0", stageKey: "stage0_verify:r0:retry1" })]);
    const second = afterStage0([missing], [stage0Record("stage0_verify:r0", [missing]), stage0Record("stage0_verify:r0:retry1", [missing])]);
    expect(spawnsOf(second).map((thread) => thread.modelRole)).toEqual(["code-worker"]);
  });

  it("does not take a failing test that names a machine fault for one", () => {
    const failing = "[infra-ci] Stage-0 npm test failed (exit 1): FAIL save.test.ts > shows a message when the disk is full (ENOSPC)";
    const second = afterStage0([failing], [stage0Record("stage0_verify:r0", [failing]), stage0Record("stage0_verify:r0:retry1", [failing])]);
    expect(spawnsOf(second).map((thread) => thread.modelRole)).toEqual(["code-worker"]);
  });

  it("starts the reviewers of a trusted small fix when a check gave no answer", () => {
    const after = (summary: string) => planNextHandoffTransition(
      makePipeline({ routeKind: "fix", quickLoopEligible: true }), [stage0Record("stage0_verify:r0")],
      { type: "stage0.completed", ok: true, summary }, { directQuickLoopDelivery: true },
    );
    expect(after("STAGE0 invented")[0]).toMatchObject({ type: "mark_status", status: "completed" });
    expect(spawnsOf(after("STAGE0 invented\nSTAGE0 not-checked=test reason=too slow")).length).toBeGreaterThan(0);
    // Nor when the project has no checks at all: then nobody would have looked at the change.
    expect(spawnsOf(after("STAGE0 invented\nSTAGE0 project-checks=none reason=the project declares none")).length).toBeGreaterThan(0);
  });

  it("does not let a fault of the machine hide a defect beside it", () => {
    const actions = afterStage0([defect, "secret scan could not run: spawn git ENOSPC"]);
    expect(spawnsOf(actions)).toHaveLength(1);
    expect(contextOf(spawnsOf(actions)[0]!.prompt)).toContain("- C1 " + defect);
  });

  it("sends a hang that the change caused straight to a fixer", () => {
    const actions = afterStage0(["[caused-by-change] The same command finishes on the starting code. Stage-0 test timed out after 1ms"]);
    expect(spawnsOf(actions).map((thread) => thread.modelRole)).toEqual(["code-worker"]);
  });

  it("calls the strong fixer after the first failed repair", () => {
    const actions = planNextHandoffTransition(
      makePipeline({ fixRound: 1 }),
      [{ ...stage0Record("fixer:r1"), stage: "fixer", stageThreadId: "st-fixer", threadId: "thr-fixer" }, stage0Record("stage0_verify:r1", [defect])],
      { type: "stage0.completed", ok: false, blockers: [defect] },
    );
    expect(spawnsOf(actions).map((thread) => thread.modelRole)).toEqual(["fixer-strong"]);
  });
});

const OWN_COPY = {
  mode: "own", sourcePath: "/work/project", repoRoot: "/work/project", worktreePath: "/copies/run-1100",
  branchName: "feat/run-1100",
};

function stageRecord(stage: HandoffStageThreadRecord["stage"], overrides: Partial<HandoffStageThreadRecord> = {}): HandoffStageThreadRecord {
  return { ...stage0Record("stage0_verify:r0"), stage, stageKey: stage + ":r0", stageThreadId: "st-" + stage, ...overrides };
}

describe("what an agent of a run may reach", () => {
  it("withholds the shell only from reviewers that have the change in a file", () => {
    const withFile = makePipeline({ reviewChange: CHANGE });
    expect(stageAgentAccess("review_fanout", "code-critic", withFile)).toBe("review");
    expect(stageAgentAccess("merge_judge", "merge-judge", withFile)).toBe("review");
    expect(stageAgentAccess("review_fanout", "code-critic", makePipeline())).toBe("explore");
    // A visual reviewer has to open the page.
    expect(stageAgentAccess("review_fanout", "visual-critic", withFile)).toBe("explore");
    expect(stageAgentAccess("wave_exec", "code-worker", withFile)).toBe("change");
    expect(stageAgentAccess("fixer", "fixer-strong", withFile)).toBe("change");
    expect(stageAgentAccess("recovery_architect", "spec-architect", withFile)).toBe("change");
    expect(stageAgentAccess("spec_architect", "spec-architect", withFile)).toBe("explore");
  });
});

describe("which files a finished review leaves behind", () => {
  const own = makePipeline({ reviewChange: CHANGE, runWorkspace: OWN_COPY });
  const checked = stageRecord("stage0_verify");
  const review = stageRecord("review_fanout", { createdAt: 3, completedAt: 4 });

  it("keeps the checked tree once every reviewer is done", () => {
    expect(reviewedTreeToKeep(own, [stageRecord("wave_exec", { createdAt: 1, completedAt: 1 }), checked, review])).toBe(CHANGE.tree);
  });

  it.each([
    ["a reviewer still works", own, [checked, { ...review, status: "running" as const, completedAt: null }]],
    ["a fixer worked after the checks", own, [checked, review, stageRecord("fixer", { createdAt: 5, completedAt: 6 })]],
    ["the last checks wrote no change file", own, [checked, review, stageRecord("fixer", { createdAt: 5, completedAt: 6 }),
      stageRecord("stage0_verify", { stageKey: "stage0_verify:r1", createdAt: 7, completedAt: 8 })]],
    ["the run works in the owner's folder", makePipeline({ reviewChange: CHANGE }), [checked, review]],
    ["the copy is gone", makePipeline({ reviewChange: CHANGE, runWorkspace: { ...OWN_COPY, removedAt: 9 } }), [checked, review]],
  ])("touches nothing when %s", (_name, pipeline, records) => {
    expect(reviewedTreeToKeep(pipeline, records)).toBeNull();
  });
});

function createHarness(results: HandoffStage0CheckResult[], options: {
  ownCopy?: boolean;
  restoreFails?: () => boolean;
  restored?: Array<{ files: string[]; savedAs: string | null }>;
  uncheckedFiles?: () => string[];
  deliveredCommit?: string;
  riskTier?: "high";
  checkProjectRules?: (commit: string) => Promise<string | null>;
} = {}) {
  const db = new Database(":memory:");
  let now = 1_700_000_000_000;
  const repo = createHandoffSqliteRepo({
    storage: {
      database: () => db,
      migrate: (target: Database.Database, statements: readonly string[]) => {
        for (const statement of statements) target.exec(statement);
      },
    },
  } as unknown as BbPluginApi, { nowFn: () => now });
  repo.migrate();
  const spawns: Array<{ modelRole?: string | undefined; prompt: string; access?: string | undefined; threadId: string }> = [];
  const order: string[] = [];
  const notices: string[] = [];
  const checks: string[] = [];
  const driver = createHandoffDriverService({
    handoffRepo: repo,
    executionPoolService: {
      spawnRoleThread: async (params) => {
        const threadId = "thr-" + String(spawns.length + 1);
        spawns.push({ modelRole: params.modelRole, prompt: params.prompt, access: params.access, threadId });
        order.push("spawn " + String(params.modelRole));
        return {
          ok: true, role: params.role, threadId, reused: false,
          policyEnforcement: "stock-advisory", via: "stock-sqlite-key",
        };
      },
    },
    coreBridgeService: {
      notifyThread: async ({ title, body }: { title: string; body: string }) => {
        notices.push(title + ": " + body);
        return { delivered: true, via: "vk-system-notice" };
      },
      publishRealtime: () => undefined,
    } as never,
    runStage0Check: async ({ stageKey }) => {
      checks.push(stageKey);
      return results.shift() ?? { ok: true, summary: "STAGE0 invented", reviewChange: CHANGE };
    },
    restoreReviewedFiles: async (_pipeline, tree) => {
      order.push("restore " + tree.slice(0, 1));
      if (options.restoreFails?.() === true) throw new Error("machine went away");
      return options.restored?.shift() ?? { files: [], savedAs: null };
    },
    findUncheckedFiles: async () => options.uncheckedFiles?.() ?? [],
    deliverAndCleanup: async () => {
      order.push("deliver");
      return { ok: true, skipped: false, branchName: "feat/run-1100", baseBranch: "main", commitSha: options.deliveredCommit ?? null, pushed: true,
        prUrl: null, cleanedUpWorktree: false, summary: "delivered", error: null } as never;
    },
    ...(options.checkProjectRules === undefined ? {}
      : { checkProjectRules: (_pipeline: unknown, commit: string) => options.checkProjectRules!(commit) }),
    nowFn: () => now,
  });
  const { reviewChange: _change, runWorkspace: _workspace, ...input } = makePipeline();
  const { pipelineId } = repo.createPipeline({
    ...input, parentThreadId: "thr-owner", stage: "stage0_verify", ...(options.riskTier && { riskTier: options.riskTier }), ...(options.ownCopy === true ? { runWorkspace: OWN_COPY as never } : {}),
  });
  return {
    driver, repo, spawns, checks, order, notices, pipelineId,
    pipeline: () => repo.getPipelineById(pipelineId)!,
    advance: (ms: number) => { now += ms; },
    close: () => db.close(),
  };
}

describe("the driver", () => {
  it("stores the change file and hands it to the reviewers", async () => {
    const harness = createHarness([]);
    try {
      await harness.driver.reconcileRunningPipelines();
      expect(harness.pipeline().reviewChange).toMatchObject({ patchPath: CHANGE.patchPath, fileCount: 2 });
      expect(harness.spawns.length).toBeGreaterThan(0);
      expect(harness.spawns.every((spawn) => spawn.prompt.includes("/copies/run-1100/" + CHANGE.patchPath))).toBe(true);
    } finally {
      harness.close();
    }
  });

  it("repeats the checks, not a fixer, when a run stopped by the machine is continued", async () => {
    const harness = createHarness([{ ok: false, blockers: ["[environment] npm test hangs on this machine"] }]);
    try {
      await harness.driver.reconcileRunningPipelines();
      expect(harness.pipeline()).toMatchObject({ status: "awaiting_human", humanStopReason: "infrastructure_offline" });
      expect(harness.spawns).toEqual([]);

      harness.advance(60 * 60_000);
      expect(await harness.driver.continuePipeline({ runId: "run-1100" })).toMatchObject({ ok: true, reasonCode: "continued" });
      expect(harness.spawns).toEqual([]);
      await harness.driver.reconcileRunningPipelines();
      expect(harness.checks).toEqual(["stage0_verify:r0", "stage0_verify:r0"]);
      expect(harness.pipeline()).toMatchObject({ status: "running", stage: "review_fanout", closingRound: 0 });
      expect(harness.spawns.map((spawn) => spawn.modelRole)).toContain("code-critic");
    } finally {
      harness.close();
    }
  });

  const PASS = "Checked.\nHANDOFF_STATUS: PASS\nHANDOFF_BLOCKERS: none\nHANDOFF_MERGE_LANE: green";

  it("puts the checked files back for the judge of a risky change as well", async () => {
    const harness = createHarness([], { ownCopy: true, riskTier: "high" });
    try {
      await harness.driver.reconcileRunningPipelines();
      const reviewers = [...harness.spawns];
      harness.order.length = 0;
      for (const reviewer of reviewers) {
        await harness.driver.handleThreadIdle({ threadId: reviewer.threadId, lastAssistantText: PASS });
      }
      expect(harness.order).toEqual(["restore b", "spawn merge-judge"]);
      harness.order.length = 0;
      await harness.driver.handleThreadIdle({ threadId: harness.spawns.at(-1)!.threadId, lastAssistantText: PASS });
      expect(harness.order).toEqual(["restore b", "restore b", "deliver"]);
      expect(harness.pipeline().status).toBe("completed");
    } finally {
      harness.close();
    }
  });

  it("puts the checked files back after the last reviewer and right before delivery", async () => {
    const harness = createHarness([], { ownCopy: true });
    try {
      await harness.driver.reconcileRunningPipelines();
      const reviewers = [...harness.spawns];
      expect(reviewers.length).toBeGreaterThan(1);
      expect(new Set(reviewers.map((spawn) => spawn.access))).toEqual(new Set(["review"]));
      harness.order.length = 0;
      for (const reviewer of reviewers) {
        harness.advance(1000);
        expect(harness.driver.submitStageResult(reviewer.threadId, { status: "pass", summary: "Read the change, found nothing.", findings: [] })).toMatchObject({ ok: true });
        await harness.driver.handleThreadIdle({ threadId: reviewer.threadId, lastAssistantText: PASS });
      }
      expect(harness.order).toEqual(["restore b", "restore b", "deliver"]);
      expect(harness.pipeline().status).toBe("completed");
    } finally {
      harness.close();
    }
  });

  it.each([
    ["tells the owner's chat that the delivered change made AGENTS.md wrong", async (commit: string) => "Correct it after " + commit, "Correct it after abc1234"],
    ["stays completed and silent when AGENTS.md cannot be compared", async () => { throw new Error("machine went away"); }, null],
  ])("%s", async (_name, checkProjectRules, expected) => {
    const harness = createHarness([], { ownCopy: true, deliveredCommit: "abc1234", checkProjectRules });
    try {
      await harness.driver.reconcileRunningPipelines();
      for (const reviewer of [...harness.spawns]) {
        await harness.driver.handleThreadIdle({ threadId: reviewer.threadId, lastAssistantText: PASS });
      }
      await harness.driver.handleThreadIdle({ threadId: harness.spawns.at(-1)!.threadId, lastAssistantText: PASS });
      expect(harness.pipeline().status).toBe("completed");
      const about = harness.notices.filter((notice) => notice.startsWith("AGENTS.md no longer fits: "));
      expect(about).toEqual(expected === null ? [] : ["AGENTS.md no longer fits: " + expected]);
      if (expected !== null) expect(harness.notices.at(-1)).toBe(about[0]);
    } finally {
      harness.close();
    }
  });

  it("says where it put what a reviewer left", async () => {
    const harness = createHarness([], { ownCopy: true, restored: [{ files: ["left.txt"], savedAs: "/copies/run-1100.leftovers/a" }] });
    try {
      await harness.driver.reconcileRunningPipelines();
      for (const reviewer of [...harness.spawns]) {
        await harness.driver.handleThreadIdle({ threadId: reviewer.threadId, lastAssistantText: PASS });
      }
      expect(harness.notices.filter((notice) => notice.includes("/copies/run-1100.leftovers/a"))).toHaveLength(1);
    } finally {
      harness.close();
    }
  });

  it("does not deliver files it could not put back", async () => {
    let broken = false;
    const harness = createHarness([], { ownCopy: true, restoreFails: () => broken });
    try {
      await harness.driver.reconcileRunningPipelines();
      const reviewers = [...harness.spawns];
      for (const reviewer of reviewers) {
        broken = reviewer === reviewers.at(-1);
        expect(harness.driver.submitStageResult(reviewer.threadId, { status: "pass", summary: "Read the change, found nothing.", findings: [] })).toMatchObject({ ok: true });
        await harness.driver.handleThreadIdle({ threadId: reviewer.threadId, lastAssistantText: PASS });
      }
      expect(harness.order).not.toContain("deliver");
      expect(harness.pipeline().status).not.toBe("completed");
    } finally {
      harness.close();
    }
  });

  /** Runs every reviewer to the judge, whose verdict waits for the owner. */
  async function stopAtJudge(harness: ReturnType<typeof createHarness>): Promise<void> {
    await harness.driver.reconcileRunningPipelines();
    for (const reviewer of [...harness.spawns]) {
      harness.advance(1000);
      await harness.driver.handleThreadIdle({ threadId: reviewer.threadId, lastAssistantText: PASS });
    }
    harness.advance(1000);
    await harness.driver.handleThreadIdle({
      threadId: harness.spawns.at(-1)!.threadId,
      lastAssistantText: "Needs a word.\nHANDOFF_STATUS: blocked\nHANDOFF_BLOCKERS: [\"The owner must choose the price\"]\n" +
        "HANDOFF_LANE: yellow\nHANDOFF_STOP_REASON: owner_input\nHANDOFF_OWNER_NEED: Choose the price",
    });
    expect(harness.pipeline().status).toBe("awaiting_human");
  }

  it("does not deliver over edits the owner made while the run waited", async () => {
    let edited = ["src/price.ts"];
    const harness = createHarness([], { ownCopy: true, riskTier: "high", uncheckedFiles: () => edited });
    try {
      await stopAtJudge(harness);
      const refused = await harness.driver.pauseOrResume({ runId: "run-1100", action: "advance" });
      expect(refused).toMatchObject({ ok: false, reasonCode: "unchecked_edits", message: expect.stringContaining("src/price.ts") as unknown });
      expect(harness.order).not.toContain("deliver");
      expect(harness.pipeline().status).toBe("awaiting_human");

      edited = [];
      expect((await harness.driver.pauseOrResume({ runId: "run-1100", action: "advance" })).ok).toBe(true);
      expect(harness.order).toContain("deliver");
    } finally {
      harness.close();
    }
  });

  it("goes on without checks the machine cannot run when the owner says so, and tells the reviewers", async () => {
    let edited = ["package.json"];
    const harness = createHarness(
      [{ ok: false, blockers: ["[environment] sh: vitest: command not found"], reviewChange: CHANGE } as never],
      { ownCopy: true, uncheckedFiles: () => edited },
    );
    try {
      await harness.driver.reconcileRunningPipelines();
      expect(harness.pipeline()).toMatchObject({ status: "awaiting_human", humanStopReason: "infrastructure_offline" });
      // The owner may have tried a repair in the copy, and nobody has checked that yet.
      expect(await harness.driver.pauseOrResume({ runId: "run-1100", action: "advance" })).toMatchObject({ ok: false, reasonCode: "unchecked_edits" });
      expect(harness.spawns).toEqual([]);
      edited = [];
      expect(await harness.driver.pauseOrResume({ runId: "run-1100", action: "advance" })).toMatchObject({ ok: true, reasonCode: "advanced" });
      expect(harness.checks).toHaveLength(1);
      expect(harness.pipeline()).toMatchObject({ status: "running", stage: "review_fanout" });
      expect(harness.spawns.map((spawn) => spawn.modelRole)).toContain("code-critic");
      expect(harness.repo.listStageThreads(harness.pipelineId).find((record) => record.stage === "stage0_verify")?.summary)
        .toContain("STAGE0 not-checked=accepted-by-owner reason=sh: vitest: command not found");
    } finally {
      harness.close();
    }
  });

  it("repeats checks on an unreachable machine at once and then ever more rarely", () => {
    const wait = { stage: "stage0_verify" as const, startedAt: 0 };
    const minute = 60_000;
    expect(hostCheckIsDue(wait, 0, 1)).toBe(true);
    expect(hostCheckIsDue(wait, 10 * minute, 14 * minute)).toBe(false);
    expect(hostCheckIsDue(wait, 10 * minute, 15 * minute)).toBe(true);
    expect(hostCheckIsDue(wait, 300 * minute, 314 * minute)).toBe(false);
    expect(hostCheckIsDue(wait, 300 * minute, 315 * minute)).toBe(true);
    expect(hostCheckIsDue({ stage: "wave_exec", startedAt: 0 }, 300 * minute, 301 * minute)).toBe(true);
  });
});
