import { describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { ALL_MIGRATION_STATEMENTS } from "@/server";
import type {
  HandoffPipelineRecord,
  HandoffStage,
  HandoffStageThreadRecord,
  HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import {
  MAX_STAGE_PROMPT_CHARS,
  RESEARCH_REPORT_PROMPT_CHARS,
  RESEARCH_REPORT_STORED_CHARS,
  boundResearchReport,
  buildHierarchicalStagePrompt,
  planNextHandoffTransition,
} from "@/src/modules/execution-pool";
import { createHandoffDriverService, createHandoffSqliteRepo } from "@/src/modules/execution-pool/server";

const CUT_LINE = "[report cut here: the rest of it is not included]";
const GOAL = "Invented goal: keep every research report whole.";

function pipeline(overrides: Partial<HandoffPipelineRecord> = {}): HandoffPipelineRecord {
  return {
    pipelineId: "hp-research",
    runId: "run-research",
    projectId: "proj-invented",
    environmentId: null,
    workspaceRoot: null,
    hostId: null,
    parentThreadId: "thr-parent",
    routeKind: "feature",
    workType: "backend",
    title: "Invented research pipeline",
    goal: GOAL,
    qualityLoopMode: "blockers-only",
    maxFixRounds: 2,
    autoEscalateFailures: 2,
    maxParallelWorkers: 3,
    pilotFirstRequired: false,
    allowGreenAutoAdvance: true,
    stage: "spec_architect",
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

function thread(stage: HandoffStage, id: string, summary: string | null, overrides: Partial<HandoffStageThreadRecord> = {}): HandoffStageThreadRecord {
  return {
    stageThreadId: "st-" + id,
    pipelineId: "hp-research",
    stage,
    stageKey: stage + ":" + id,
    threadId: "thr-" + id,
    role: "research-readonly",
    modelRole: id, providerId: null, model: null,
    nodeId: null,
    waveIndex: null,
    status: "completed",
    verdict: "pass",
    mergeLane: null,
    summary,
    blockers: [],
    waveTasks: [],
    error: null,
    createdAt: 1100,
    updatedAt: 1100,
    completedAt: 1100,
    ...overrides,
  };
}

/** A report of exactly `length` characters whose first and last words can be searched for. */
function report(name: string, length: number): string {
  const head = name + "-start\n";
  const tail = "\n" + name + "-end";
  return head + "r".repeat(length - head.length - tail.length) + tail;
}

function carried(prompt: string, name: string): string {
  const from = prompt.indexOf(name + "-start");
  expect(from).toBeGreaterThan(-1);
  const rest = prompt.slice(from);
  const cut = rest.indexOf(CUT_LINE);
  return rest.slice(0, cut + CUT_LINE.length);
}

const rays = (length: number): HandoffStageThreadRecord[] =>
  ["arch", "patterns", "deps"].map((name) => thread("research_fanout", name, report(name, length)));

const SYNTHESIS: HandoffWaveTask = {
  nodeId: "research-synthesis",
  title: "Invented synthesis",
  prompt: "Write the invented synthesis.",
  waveIndex: 0,
  ownsPaths: ["docs/invented.md"],
  dependsOn: [],
  isPilot: false,
  workType: "research-docs",
};

describe("v1.15.0 a research report is stored whole", () => {
  it("reaches the architect past 2,800 characters when the state machine closes the last ray", () => {
    const running = thread("research_fanout", "research-deps", null, { status: "running", verdict: null, completedAt: null });
    const actions = planNextHandoffTransition(
      pipeline({ stage: "research_fanout", parallelResearchEnabled: true }),
      [
        thread("research_fanout", "research-arch", "arch done"),
        thread("research_fanout", "research-patterns", "patterns done"),
        running,
      ],
      { type: "thread.idle", threadId: running.threadId, lastAssistantText: report("deps", 5_500) + "\nHANDOFF_STATUS: pass\n" },
    );
    const prompts = actions.flatMap((action) => action.type === "spawn_threads" ? action.threads.map((spawn) => spawn.prompt) : []);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("deps-end");
  });

  it("is stored by the driver with up to 20,000 characters and says when it was cut", async () => {
    const db = new Database(":memory:");
    for (const statement of ALL_MIGRATION_STATEMENTS) db.exec(statement);
    const repo = createHandoffSqliteRepo({
      pluginId: "graph-orchestrator",
      storage: { database: () => db, migrate: () => {} },
      realtime: { publish: vi.fn() },
      sdk: {},
    } as unknown as BbPluginApi);
    let spawned = 0;
    const driver = createHandoffDriverService({
      handoffRepo: repo,
      executionPoolService: {
        spawnRoleThread: vi.fn().mockImplementation(async () =>
          ({ threadId: "thr_" + String(++spawned), reused: false, providerId: "p", model: "m" })),
      },
      coreBridgeService: { notifyThread: vi.fn().mockResolvedValue(undefined), publishRealtime: vi.fn() },
      getSettings: () => ({ slopFreeZones: [], parallelResearchEnabled: true }),
    });
    const started = await driver.startPipeline({
      runId: "run-research-store", projectId: "proj-invented", routeKind: "research", workType: "research-docs",
      title: "Invented audit", goal: GOAL, pilotFirstRequired: false,
    });
    expect(started.ok).toBe(true);

    for (const [index, length] of [5_500, 25_000].entries()) {
      await driver.handleThreadIdle({
        threadId: "thr_" + String(index + 1),
        lastAssistantText: report("ray" + String(index), length) + "\nHANDOFF_STATUS: pass\nHANDOFF_SUMMARY: done\nHANDOFF_BLOCKERS: []",
      });
    }
    const stored = (threadId: string): string =>
      driver.getStatus({ runId: "run-research-store" }).stageThreads.find((record) => record.threadId === threadId)!.summary!;
    expect(RESEARCH_REPORT_STORED_CHARS).toBe(20_000);
    expect(stored("thr_1")).toBe(report("ray0", 5_500));
    expect(stored("thr_2")).toHaveLength(RESEARCH_REPORT_STORED_CHARS);
    expect(stored("thr_2").split("\n").at(-1)).toBe(CUT_LINE);
    db.close();
  });
});

describe("v1.15.0 the planners read the reports", () => {
  it.each(["spec_architect", "plan_critic"] as const)("gives %s up to 8,000 characters of one report", (stage) => {
    const fits = buildHierarchicalStagePrompt(stage, pipeline({ stage }), {
      upstreamStageThreads: [thread("research_fanout", "arch", report("arch", RESEARCH_REPORT_PROMPT_CHARS))],
    });
    expect(fits).toContain("arch-end");
    expect(fits).not.toContain(CUT_LINE);
    const cut = buildHierarchicalStagePrompt(stage, pipeline({ stage }), {
      upstreamStageThreads: [thread("research_fanout", "arch", report("arch", 20_000))],
    });
    expect(carried(cut, "arch")).toHaveLength(RESEARCH_REPORT_PROMPT_CHARS);
    expect(cut).not.toContain("arch-end");
  });

  it("gives a research synthesis task up to 8,000 characters of each report", () => {
    const prompt = buildHierarchicalStagePrompt("wave_exec", pipeline({ stage: "wave_exec", routeKind: "research" }), {
      task: SYNTHESIS,
      upstreamStageThreads: rays(6_000),
    });
    for (const name of ["arch", "patterns", "deps"]) expect(prompt).toContain(name + "-end");
  });

  it("leaves the caps of coders and of other records alone", () => {
    const coder = buildHierarchicalStagePrompt("wave_exec", pipeline({ stage: "wave_exec" }), {
      task: { ...SYNTHESIS, nodeId: "coder", workType: "backend" },
      upstreamStageThreads: rays(6_000),
    });
    expect(coder).toContain("arch-start");
    expect(coder).not.toContain("r".repeat(700));
    const critic = buildHierarchicalStagePrompt("plan_critic", pipeline({ stage: "plan_critic" }), {
      upstreamStageThreads: [thread("spec_architect", "spec", report("spec", 5_000))],
    });
    expect(critic).toContain("spec-start");
    expect(critic).not.toContain("spec-end");
    expect(critic).not.toContain("r".repeat(3_200));
  });

  it("counts the cut marker even when the remaining share cannot fit a full line", () => {
    const text = report("arch", 5_500);
    expect(boundResearchReport(text, 0)).toBe("");
    expect(boundResearchReport(text, 5)).toBe("arch…");
    expect(boundResearchReport(text, CUT_LINE.length + 5)).toBe("arch\n" + CUT_LINE);
  });

  it("keeps a marked excerpt of each report when the critic has a seven-task plan", () => {
    const waveTasks = Array.from({ length: 7 }, (_, index) => ({
      nodeId: `K${index + 1}`,
      title: `Task ${index + 1}`,
      waveIndex: 0,
      ownsPaths: [`src/K${index + 1}.ts`],
      dependsOn: [],
      prompt: "t".repeat(2_200),
      doneWhen: ["a", "b", "c"].map((letter) => letter.repeat(150)),
    }));
    const goal = GOAL.padEnd(2_250, "g");
    const prompt = buildHierarchicalStagePrompt("plan_critic", pipeline({ stage: "plan_critic", goal, waveTasks }), {
      role: "critic",
      projectContextSummary: "p".repeat(2_400),
      upstreamStageThreads: rays(5_500),
    });

    expect(prompt.length).toBeLessThanOrEqual(MAX_STAGE_PROMPT_CHARS);
    expect(prompt).toContain(goal);
    expect(prompt).toContain("src/K7.ts");
    expect(prompt).not.toContain("background shortened");
    const excerpts = ["arch", "patterns", "deps"].map((name) => carried(prompt, name));
    for (const excerpt of excerpts) {
      expect(excerpt).toMatch(/-start\nr+\n\[/);
      expect(excerpt.endsWith("\n" + CUT_LINE)).toBe(true);
      expect(excerpt).toHaveLength(excerpts[0]!.length);
    }
  });

  it("keeps the goal, the output contract and every record with three reports of 20,000", () => {
    const prompt = buildHierarchicalStagePrompt("spec_architect", pipeline(), {
      projectContextSummary: "p".repeat(2_400),
      upstreamStageThreads: [...rays(20_000), thread("plan_critic", "critic", "critic-note")],
    });
    expect(prompt.length).toBeLessThanOrEqual(MAX_STAGE_PROMPT_CHARS);
    expect(prompt).toContain(GOAL);
    expect(prompt).toContain("waveTasks, the whole plan");
    // Only an agent without the tool needs the lines.
    expect(prompt).not.toContain("HANDOFF_WAVE_TASKS");
    expect(buildHierarchicalStagePrompt("spec_architect", pipeline(), { supportsStageResultTool: false })).toContain("HANDOFF_WAVE_TASKS");
    expect(prompt).toContain("critic-note");
    expect(prompt).not.toContain("background shortened");
    const lengths = ["arch", "patterns", "deps"].map((name) => carried(prompt, name).length);
    expect(Math.min(...lengths)).toBeGreaterThan(5_500);
    expect(Math.max(...lengths) - Math.min(...lengths)).toBeLessThan(10);
  });
});
