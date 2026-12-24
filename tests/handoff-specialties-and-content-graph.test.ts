import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type {
  HandoffPipelineRecord,
  HandoffStage,
  HandoffStageThreadRecord,
  HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import {
  analyzeAiSlopRisk,
  buildHierarchicalStagePrompt,
  initialHandoffStageForRoute,
  planNextHandoffTransition,
  resolveCriticModelRolesForPipeline,
  type HandoffPlannerAction,
} from "@/src/modules/execution-pool";
import {
  createHandoffDriverService,
  createHandoffSqliteRepo,
  type ExecutionPoolService,
} from "@/src/modules/execution-pool/server";

function makeTask(nodeId: string, overrides: Partial<HandoffWaveTask> = {}): HandoffWaveTask {
  return {
    nodeId,
    title: "Task " + nodeId,
    prompt: "Implement " + nodeId + " and run the declared verification command.",
    waveIndex: 0,
    ownsPaths: ["src/" + nodeId],
    dependsOn: [],
    ...overrides,
  };
}

function makePipeline(overrides: Partial<HandoffPipelineRecord> = {}): HandoffPipelineRecord {
  return {
    pipelineId: "hp-track-a",
    runId: "run-track-a",
    projectId: "proj-track-a",
    environmentId: null,
    workspaceRoot: null,
    hostId: null,
    parentThreadId: "thr-parent",
    routeKind: "feature",
    title: "Track A test pipeline",
    goal: "Verify specialty routing and hierarchical handoff prompts.",
    qualityLoopMode: "blockers-only",
    maxFixRounds: 2,
    autoEscalateFailures: 2,
    maxParallelWorkers: 2,
    pilotFirstRequired: false,
    allowGreenAutoAdvance: true,
    stage: "wave_exec",
    status: "running",
    fixRound: 0,
    currentWaveIndex: 0,
    waveTasks: [],
    error: null,
    createdAt: 1000,
    updatedAt: 1000,
    completedAt: null,
    ...overrides,
  };
}

function makeStageThread(overrides: Partial<HandoffStageThreadRecord> & {
  stage: HandoffStage;
  stageKey: string;
  threadId: string;
}): HandoffStageThreadRecord {
  return {
    stageThreadId: "hst-" + overrides.stageKey,
    pipelineId: "hp-track-a",
    role: "critic",
    modelRole: "code-critic",
    providerId: null,
    model: null,
    waveIndex: null,
    nodeId: null,
    status: "completed",
    verdict: "pass",
    mergeLane: null,
    summary: "upstream evidence summary",
    blockers: [],
    waveTasks: [],
    error: null,
    createdAt: 1100,
    updatedAt: 1200,
    completedAt: 1200,
    ...overrides,
  };
}

function spawnActions(actions: readonly HandoffPlannerAction[]): Array<Extract<HandoffPlannerAction, { type: "spawn_threads" }>> {
  return actions.filter((action): action is Extract<HandoffPlannerAction, { type: "spawn_threads" }> => action.type === "spawn_threads");
}

function markActions(actions: readonly HandoffPlannerAction[]): Array<Extract<HandoffPlannerAction, { type: "mark_status" }>> {
  return actions.filter((action): action is Extract<HandoffPlannerAction, { type: "mark_status" }> => action.type === "mark_status");
}

function passText(summary: string, body = "Evidence collected."): string {
  return [
    body,
    "HANDOFF_STATUS: pass",
    "HANDOFF_SUMMARY: " + summary,
    "HANDOFF_BLOCKERS: []",
  ].join("\n");
}

interface ContentHarness {
  dataDir: string;
  host: ReturnType<typeof createFakePluginHost>;
  driver: ReturnType<typeof createHandoffDriverService>;
  spawns: Array<Record<string, unknown> & { threadId: string }>;
  notices: Array<Record<string, unknown>>;
  realtime: unknown[];
}

function createContentHarness(): ContentHarness {
  const dataDir = mkdtempSync(join(tmpdir(), "go-track-a-content-"));
  const host = createFakePluginHost({
    dataDir,
    pluginId: "graph-orchestrator",
  });
  const handoffRepo = createHandoffSqliteRepo(host.bb, { nowFn: () => 1_770_000_000_000 });
  handoffRepo.migrate();
  const spawns: Array<Record<string, unknown> & { threadId: string }> = [];
  const notices: Array<Record<string, unknown>> = [];
  const realtime: unknown[] = [];
  let nextThread = 1;
  const executionPoolService: Pick<ExecutionPoolService, "spawnRoleThread"> = {
    async spawnRoleThread(input) {
      const threadId = "thr_content_" + String(nextThread);
      nextThread += 1;
      spawns.push({ ...input, threadId });
      return {
        ok: true,
        threadId,
        reused: false,
        role: input.role,
        modelRole: input.modelRole ?? input.role,
        policyEnforcement: "stock-advisory",
        via: "stock-sqlite-key",
      };
    },
  };
  const coreBridgeService: Pick<CoreBridgeService, "notifyThread" | "publishRealtime"> = {
    async notifyThread(params) {
      notices.push({ ...params });
      return { delivered: true, via: "stock-prefixed-send" };
    },
    publishRealtime(_channel, payload) {
      realtime.push(payload);
    },
  };
  const driver = createHandoffDriverService({
    handoffRepo,
    executionPoolService,
    coreBridgeService,
    resolveProjectContext: async () => ({ summary: "Passport: Graph Orchestrator is a BB plugin; No-Go: no fabricated facts.", structure: null, ownerRules: null }),
    nowFn: () => 1_770_000_000_000,
  });
  return { dataDir, host, driver, spawns, notices, realtime };
}

async function disposeContentHarness(harness: ContentHarness): Promise<void> {
  try {
    await harness.host.harness.lifecycle.dispose();
  } finally {
    rmSync(harness.dataDir, { recursive: true, force: true });
  }
}

describe("specialty routing across parallel wave tasks", () => {
  it("dispatches backend and frontend-design nodes in parallel with distinct worker model roles", () => {
    const backendTask = makeTask("api", {
      workType: "backend",
      ownsPaths: ["src/server/api"],
    });
    const frontendTask = makeTask("ui", {
      workType: "frontend-design",
      // A web file: the skills of a web page are named only for a change that has one.
      ownsPaths: ["src/ui/screens/Home.tsx"],
    });
    const pipeline = makePipeline({
      waveTasks: [backendTask, frontendTask],
      pilotFirstRequired: false,
      maxParallelWorkers: 2,
    });

    const upstream = makeStageThread({
      stage: "spec_architect",
      stageKey: "spec_architect",
      threadId: "thr-spec-upstream",
      role: "pm-readonly",
      modelRole: "spec-architect",
      summary: "approved mixed-specialty wave decomposition",
    });
    const actions = planNextHandoffTransition(pipeline, [upstream], { type: "manual.resume" }, {
      projectContextSummary: "Passport: mixed specialty verification context.",
    });
    const spawned = spawnActions(actions);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.threads).toHaveLength(2);
    expect(spawned[0]?.threads.map(thread => [thread.nodeId, thread.modelRole])).toEqual([
      ["api", "code-worker"],
      ["ui", "frontend-worker"],
    ]);
    expect(spawned[0]?.threads[0]?.prompt).toContain("src/server/api");
    expect(spawned[0]?.threads[0]?.prompt).not.toContain("approved mixed-specialty wave decomposition");
    expect(spawned[0]?.threads[0]?.prompt).toContain("Passport: mixed specialty verification context.");
    expect(spawned[0]?.threads[1]?.prompt).toContain("src/ui/screens/Home.tsx");
    expect(spawned[0]?.threads[1]?.prompt).toContain("Act as the frontend-worker specialist for workType frontend-design.");
    expect(spawned[0]?.threads[1]?.prompt).toContain("modern-web-guidance, ui-review");
    expect(resolveCriticModelRolesForPipeline("feature", "backend")).toEqual(["code-critic"]);
    expect(resolveCriticModelRolesForPipeline("feature", "frontend-design")).toEqual(["code-critic"]);

    const frontendPipeline = makePipeline({
      stage: "stage0_verify",
      workType: "frontend-design",
      waveTasks: [frontendTask],
    });
    const fanout = planNextHandoffTransition(frontendPipeline, [], {
      type: "stage0.completed",
      ok: true,
    });
    // One reviewer reads the whole change, and for a screen change it is told to check the screen.
    expect(spawnActions(fanout)[0]?.threads.map(thread => thread.modelRole)).toEqual(["code-critic"]);
    expect(spawnActions(fanout)[0]?.threads[0]?.prompt).toContain("This change touches the screen");
  });
});

describe("dedicated content-post graph", () => {
  it("runs draft, voice review, deterministic AI detection, bounded revision, and clean completion", async () => {
    const harness = createContentHarness();
    try {
      expect(initialHandoffStageForRoute("docs", "content-post")).toBe("content_draft");
      const started = await harness.driver.startPipeline({
        runId: "run-content-track-a",
        projectId: "proj-track-a",
        parentThreadId: "thr-parent",
        routeKind: "docs",
        workType: "content-post",
        title: "Threads launch post",
        goal: "Write a factual Russian Threads post about the graph orchestrator.",
        maxFixRounds: 3,
      });
      expect(started.ok).toBe(true);
      expect(started.pipeline).toMatchObject({
        stage: "content_draft",
        workType: "content-post",
      });
      expect(harness.spawns[0]).toMatchObject({
        role: "docs-writer",
        modelRole: "content-writer",
      });
      expect(String(harness.spawns[0]?.prompt)).toContain("<role_boundary>");
      expect(String(harness.spawns[0]?.prompt)).toContain("Project passport summary");

      const roboticDraft = "В современном мире короткие посты являются ключевым инструментом запуска продукта. Наша система помогает команде выпускать проверенные изменения без лишнего шума.";
      await harness.driver.handleThreadIdle({
        threadId: harness.spawns[0]!.threadId,
        lastAssistantText: passText("draft written", roboticDraft),
      });
      expect(harness.spawns[1]).toMatchObject({
        role: "critic",
        modelRole: "content-editor",
      });

      await harness.driver.handleThreadIdle({
        threadId: harness.spawns[1]!.threadId,
        lastAssistantText: passText("voice review passed"),
      });

      expect(harness.spawns[2]).toMatchObject({
        role: "docs-writer",
        modelRole: "content-writer",
      });
      const afterFirstDetect = harness.driver.getStatus({ runId: "run-content-track-a" });
      expect(afterFirstDetect.pipeline).toMatchObject({
        stage: "content_revise",
        fixRound: 1,
        status: "running",
      });
      const firstDetect = afterFirstDetect.stageThreads.find(record => record.stageKey === "content_ai_detect:r0");
      expect(firstDetect).toMatchObject({
        stage: "content_ai_detect",
        modelRole: "deterministic-ai-slop",
        status: "completed",
        verdict: "fail",
      });
      expect(firstDetect?.blockers.join("\n")).toContain("в современном мире");
      expect(firstDetect?.blockers.join("\n")).toContain("является ключевым");
      expect(String(harness.spawns[2]?.prompt)).toContain("в современном мире");

      const cleanDraft = "Мы собрали оркестратор после серии неудачных прогонов: агенты спорили, а проверки терялись между чатами. Теперь каждый шаг оставляет короткое доказательство, а готовый пост можно спокойно прочитать перед публикацией.";
      await harness.driver.handleThreadIdle({
        threadId: harness.spawns[2]!.threadId,
        lastAssistantText: passText("revision written", cleanDraft),
      });
      expect(harness.spawns[3]).toMatchObject({
        role: "critic",
        modelRole: "content-editor",
      });

      await harness.driver.handleThreadIdle({
        threadId: harness.spawns[3]!.threadId,
        lastAssistantText: passText("rewritten voice passed"),
      });

      const finalStatus = harness.driver.getStatus({ runId: "run-content-track-a" });
      expect(finalStatus.pipeline).toMatchObject({
        stage: "done",
        status: "completed",
      });
      const secondDetect = finalStatus.stageThreads.find(record => record.stageKey === "content_ai_detect:r1");
      expect(secondDetect).toMatchObject({
        verdict: "pass",
        blockers: [],
      });
      expect(secondDetect?.summary).toContain("AI-slop score 0/100");
      expect(harness.notices.some(notice => String(notice.body).includes("ready to publish"))).toBe(true);
      expect(harness.notices.some(notice => String(notice.body).includes("AI-slop score 0/100"))).toBe(true);
    } finally {
      await disposeContentHarness(harness);
    }
  });


  it("uses voice-review blockers for a bounded revise loop and returns to a fresh cold review", () => {
    const pipeline = makePipeline({
      routeKind: "docs",
      workType: "content-post",
      stage: "content_voice_review",
      fixRound: 0,
    });
    const draft = makeStageThread({
      stage: "content_draft",
      stageKey: "content_draft",
      threadId: "thr-content-draft",
      role: "docs-writer",
      modelRole: "content-writer",
      summary: "Черновик поста без лишнего шума.",
    });
    const voiceReview = makeStageThread({
      stage: "content_voice_review",
      stageKey: "content_voice_review:r0",
      threadId: "thr-content-voice-r0",
      modelRole: "content-editor",
      verdict: "blocked",
      blockers: ["second paragraph sounds robotic and off-voice"],
    });

    const reviseActions = planNextHandoffTransition(pipeline, [draft, voiceReview], { type: "manual.resume" });
    expect(markActions(reviseActions)[0]).toMatchObject({
      stage: "content_revise",
      fixRound: 1,
    });
    expect(spawnActions(reviseActions)[0]?.threads[0]).toMatchObject({
      stageKey: "content_revise:r1",
      role: "docs-writer",
      modelRole: "content-writer",
    });
    expect(spawnActions(reviseActions)[0]?.threads[0]?.prompt).toContain("second paragraph sounds robotic and off-voice");

    const revise = makeStageThread({
      stage: "content_revise",
      stageKey: "content_revise:r1",
      threadId: "thr-content-revise-r1",
      role: "docs-writer",
      modelRole: "content-writer",
      summary: "Переписанный человеческий черновик.",
    });
    const revisePipeline = {
      ...pipeline,
      stage: "content_revise" as const,
      fixRound: 1,
    };
    const loopActions = planNextHandoffTransition(revisePipeline, [draft, voiceReview, revise], { type: "manual.resume" });
    expect(markActions(loopActions)[0]).toMatchObject({ stage: "content_voice_review" });
    expect(spawnActions(loopActions)[0]?.threads[0]).toMatchObject({
      stageKey: "content_voice_review:r1",
      role: "critic",
      modelRole: "content-editor",
    });
  });

  it("continues closing revisions past maxFixRounds when AI detection fails and stops with score and flags at the extended cap", () => {
    const pipeline = makePipeline({
      routeKind: "docs",
      workType: "content-post",
      stage: "content_ai_detect",
      fixRound: 2,
      maxFixRounds: 2,
    });
    const continueActions = planNextHandoffTransition(pipeline, [], {
      type: "content_ai_detect.completed",
      stageKey: "content_ai_detect:r2",
      score: 64,
      threshold: 35,
      passed: false,
      flags: ["Russian generic modern-world opener («в современном мире»)"],
      draftText: "В современном мире текст всё ещё звучит роботизированно.",
    });
    expect(markActions(continueActions)[0]).toMatchObject({ stage: "content_revise", fixRound: 3, error: null });
    expect(continueActions.some(action => action.type === "notify_parent")).toBe(false);
    expect(spawnActions(continueActions)[0]?.threads[0]).toMatchObject({
      stageKey: "content_revise:r3",
      modelRole: "content-writer",
    });

    const cappedPipeline = makePipeline({
      routeKind: "docs",
      workType: "content-post",
      stage: "content_ai_detect",
      fixRound: 6,
      maxFixRounds: 2,
    });
    const actions = planNextHandoffTransition(cappedPipeline, [], {
      type: "content_ai_detect.completed",
      stageKey: "content_ai_detect:r6",
      score: 64,
      threshold: 35,
      passed: false,
      flags: ["Russian generic modern-world opener («в современном мире»)"],
      draftText: "В современном мире текст всё ещё звучит роботизированно.",
    });
    expect(markActions(actions)[0]).toMatchObject({ status: "awaiting_human", humanStopReason: "no_progress" });
    const notice = actions.find(action => action.type === "notify_parent");
    expect(notice).toMatchObject({ level: "warn" });
    expect(notice?.type === "notify_parent" ? notice.body : "").toContain("AI-slop score 64/100");
    expect(notice?.type === "notify_parent" ? notice.body : "").toContain("в современном мире");
  });
});

describe("deterministic AI-slop heuristic", () => {
  it("catches robotic Russian and English clichés while passing natural text", () => {
    const roboticRussian = analyzeAiSlopRisk("В современном мире данный подход является ключевым. Подводя итоги, важно отметить необходимость изменений.");
    expect(roboticRussian.passed).toBe(false);
    expect(roboticRussian.score).toBeGreaterThan(35);
    expect(roboticRussian.flags.join("\n")).toContain("в современном мире");
    expect(roboticRussian.flags.join("\n")).toContain("является ключевым");

    const roboticEnglish = analyzeAiSlopRisk("In today's fast-paced world, let's dive in and delve into this game-changer tapestry.");
    expect(roboticEnglish.passed).toBe(false);
    expect(roboticEnglish.score).toBeGreaterThan(35);
    expect(roboticEnglish.flags.join("\n")).toContain("delve into");
    expect(roboticEnglish.flags.join("\n")).toContain("game-changer");

    const clean = analyzeAiSlopRisk("Мы проверили черновик на двух реальных постах. Один стал короче, второй честно объясняет ограничение без рекламного тона.");
    expect(clean).toMatchObject({
      score: 0,
      passed: true,
      flags: [],
    });
  });

  it("scores uniform machine-like bullets and dense em-dash cadence deterministically", () => {
    const roboticList = [
      "- Система проверяет каждый важный рабочий элемент процесса",
      "- Система учитывает каждый важный рабочий элемент процесса",
      "- Система хранит каждый важный рабочий элемент процесса",
      "- Система показывает каждый важный рабочий элемент процесса",
    ].join("\n");
    const result = analyzeAiSlopRisk(roboticList);
    expect(result.flags.some(flag => flag.includes("bullet") || flag.includes("list"))).toBe(true);
    expect(analyzeAiSlopRisk(roboticList)).toEqual(result);
  });
});

describe("2026-2027 hierarchical stage prompts", () => {
  it("uses distinct specialist instructions for spec, code, security, and visual cold review rays", () => {
    const pipeline = makePipeline({ workType: "frontend-design", waveTasks: [makeTask("ui", { workType: "frontend-design", ownsPaths: ["src/ui/home.tsx"] })] });
    const spec = buildHierarchicalStagePrompt("review_fanout", pipeline, { criticKind: "spec-critic" });
    const code = buildHierarchicalStagePrompt("review_fanout", pipeline, { criticKind: "code-critic" });
    const security = buildHierarchicalStagePrompt("review_fanout", pipeline, { criticKind: "security-critic" });
    const visual = buildHierarchicalStagePrompt("review_fanout", pipeline, { criticKind: "visual-critic" });

    expect(spec).toContain("one-to-one coverage");
    expect(spec).toContain("ARCHITECTURE.md");
    expect(spec).not.toContain("path traversal");
    expect(code).toContain("file:line citation");
    expect(code).toContain("race conditions");
    expect(security).toContain("path traversal");
    expect(security).toContain("secret leakage");
    expect(visual).toContain("responsive desktop and mobile viewports");
    expect(visual).toContain("accessibility-critical interactions");
    expect(new Set([spec, code, security, visual]).size).toBe(4);
  });

  it("embeds project context, specialty skills, upstream verdicts, and a hard handoff_context bound", () => {
    const longSummary = "upstream evidence " + "x".repeat(30000);
    const upstream = Array.from({ length: 10 }, (_unused, index) => makeStageThread({
      stage: "wave_exec",
      stageKey: "wave_exec:w0:api-" + String(index),
      threadId: "thr-upstream-" + String(index),
      role: "code-worker",
      modelRole: "code-worker",
      summary: longSummary,
      blockers: ["missing migration rollback evidence"],
    }));
    const pipeline = makePipeline({
      workType: "frontend-design",
      waveTasks: [makeTask("ui", { workType: "frontend-design", ownsPaths: ["src/ui/home.tsx"] })],
    });
    const prompt = buildHierarchicalStagePrompt("merge_judge", pipeline, {
      task: pipeline.waveTasks[0],
      upstreamStageThreads: upstream,
      projectContextSummary: "Passport summary: preserve stock BB fallbacks.",
    });
    expect(prompt).toContain("<role_boundary>");
    expect(prompt).toContain("<handoff_context>");
    expect(prompt).toContain("<stage_mission>");
    expect(prompt).toContain("Passport summary: preserve stock BB fallbacks.");
    expect(prompt).toContain("Active workType: frontend-design");
    expect(prompt).toContain("modern-web-guidance, ui-review");
    expect(prompt).toContain("verdict=pass");
    expect(prompt).toContain("missing migration rollback evidence");
    const contextMatch = prompt.match(/<handoff_context>\n([\s\S]*?)\n<\/handoff_context>/);
    expect(contextMatch).not.toBeNull();
    expect(contextMatch?.[1]?.length ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(21000);
    expect(prompt).toMatch(/background shortened to \d+ characters/);
  });

  it("inherits pipeline workType when waveTasks omit workType on startPipeline", async () => {
    const harness = createContentHarness();
    try {
      const started = await harness.driver.startPipeline({
        runId: "run-frontend-inherit",
        projectId: "proj-ui",
        routeKind: "fix",
        workType: "frontend-design",
        title: "Polish pricing card layout",
        goal: "Tighten mobile card spacing and responsive grid.",
        waveTasks: [
          {
            nodeId: "ui-card",
            title: "Pricing card spacing",
            prompt: "Fix responsive grid alignment in PricingCard.tsx.",
            waveIndex: 0,
            ownsPaths: ["apps/web/src/PricingCard.tsx"],
            dependsOn: [],
            isPilot: true,
          },
        ],
      });
      expect(started.ok).toBe(true);
      expect(started.pipeline?.workType).toBe("frontend-design");
      expect(started.previewDirective).toBe("::graph-orch{run=\"run-frontend-inherit\"}");
      expect(harness.spawns).toHaveLength(1);
      expect(harness.spawns[0]?.["modelRole"]).toBe("frontend-worker");

      const status = harness.driver.getStatus({ runId: "run-frontend-inherit" });
      expect(status.previewDirective).toBe("::graph-orch{run=\"run-frontend-inherit\"}");

      const stageThreadId = harness.spawns[0]!.threadId;
      const sidebarBadges = harness.driver.getSidebarThreadStatuses({
        keys: [stageThreadId, "thr-unrelated"],
      });
      expect(sidebarBadges[stageThreadId]).toMatchObject({
        runId: "run-frontend-inherit",
        workType: "frontend-design",
        stage: "wave_exec",
        status: "running",
        isStageThread: true,
      });
      expect(sidebarBadges["thr-unrelated"]).toBeNull();
    } finally {
      await harness.host.harness.dispose();
      rmSync(harness.dataDir, { recursive: true, force: true });
    }
  });

  it("continues closing revisions when AI-Detect passes at maxFixRounds but voice review still has blockers, and stops at the extended cap", () => {
    const pipeline = makePipeline({
      routeKind: "docs",
      workType: "content-post",
      stage: "content_ai_detect",
      fixRound: 2,
      maxFixRounds: 2,
    });
    const unresolvedVoice = makeStageThread({
      stage: "content_voice_review",
      stageKey: "content_voice_review:r2",
      threadId: "thr-content-voice-r2",
      modelRole: "content-editor",
      verdict: "fail",
      blockers: ["final sentence still overstates isolation"],
    });
    const continueActions = planNextHandoffTransition(pipeline, [unresolvedVoice], {
      type: "content_ai_detect.completed",
      stageKey: "content_ai_detect:r2",
      score: 12,
      threshold: 35,
      passed: true,
      flags: [],
      draftText: "Короткий пост для Threads.",
    });
    expect(markActions(continueActions)[0]).toMatchObject({ stage: "content_revise", fixRound: 3, error: null });
    expect(spawnActions(continueActions)[0]?.threads[0]).toMatchObject({
      stageKey: "content_revise:r3",
      modelRole: "content-writer",
    });

    const cappedPipeline = { ...pipeline, fixRound: 6 };
    const cappedVoice = { ...unresolvedVoice, stageKey: "content_voice_review:r6" };
    const actions = planNextHandoffTransition(cappedPipeline, [cappedVoice], {
      type: "content_ai_detect.completed",
      stageKey: "content_ai_detect:r6",
      score: 12,
      threshold: 35,
      passed: true,
      flags: [],
      draftText: "Короткий пост для Threads.",
    });
    expect(markActions(actions)[0]).toMatchObject({ status: "awaiting_human", humanStopReason: "no_progress" });
    const notice = actions.find(action => action.type === "notify_parent");
    expect(notice?.type === "notify_parent" ? notice.body : "").toContain("final sentence still overstates isolation");
  });
});
