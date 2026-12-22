import { describe, expect, it } from "vitest";
import type {
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
  HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import {
  MAX_PLAN_REVISION_ROUNDS,
  buildHierarchicalStagePrompt,
  extractStructuredHandoffVerdict,
  planNextHandoffTransition,
} from "@/src/modules/execution-pool";

function makeTask(nodeId: string, overrides: Partial<HandoffWaveTask> = {}): HandoffWaveTask {
  return {
    nodeId,
    title: "Task " + nodeId,
    prompt: "Implement " + nodeId + " cleanly and verify with npm test.",
    waveIndex: 0,
    ownsPaths: ["src/" + nodeId + ".ts"],
    dependsOn: [],
    workType: "backend",
    ...overrides,
  };
}

function makePipeline(overrides: Partial<HandoffPipelineRecord> = {}): HandoffPipelineRecord {
  return {
    pipelineId: "hp_v122_test",
    runId: "run_v122_plan_loop",
    projectId: "proj_treba",
    environmentId: "env_treba",
    workspaceRoot: "/tmp/treba",
    hostId: "host_mac",
    parentThreadId: "thr_parent",
    routeKind: "feature",
    workType: "backend",
    title: "Anti-Spam Protection",
    goal: "Protect 12 Treba prokladki forms with token + honeypot + invisible SmartCaptcha.",
    qualityLoopMode: "blockers-only",
    maxFixRounds: 4,
    coderFixAttempts: 2,
    fixerEscalationAttempts: 2,
    autoEscalateFailures: 2,
    maxParallelWorkers: 3,
    pilotFirstRequired: true,
    parallelResearchEnabled: true,
    allowGreenAutoAdvance: true,
    stage: "plan_critic",
    status: "running",
    fixRound: 0,
    currentWaveIndex: 0,
    waveTasks: [
      makeTask("core-guard", { isPilot: true }),
      makeTask("wire-forms", { waveIndex: 1, dependsOn: ["core-guard"] }),
    ],
    error: null,
    createdAt: 1000,
    updatedAt: 1000,
    completedAt: null,
    ...overrides,
  };
}

function makeStageThread(overrides: Partial<HandoffStageThreadRecord>): HandoffStageThreadRecord {
  return {
    stageThreadId: "hst_" + (overrides.stageKey ?? "default"),
    pipelineId: "hp_v122_test",
    stage: "plan_critic",
    stageKey: "plan_critic",
    threadId: "thr_" + (overrides.stageKey ?? "default"),
    role: "critic",
    modelRole: "plan-critic",
    providerId: null,
    model: null,
    waveIndex: null,
    nodeId: null,
    status: "completed",
    verdict: "pass",
    mergeLane: null,
    summary: "ok",
    blockers: [],
    waveTasks: [],
    error: null,
    createdAt: 1000,
    updatedAt: 1000,
    completedAt: 1000,
    ...overrides,
  };
}

describe("v1.2.2 Plan Diet, Anti-Truncation Context & Check-Revise-Escalate Loop", () => {
  it("automatically loops plan_critic fail -> spec_architect:r1 -> plan_critic:r1 -> wave_exec without killing the pipeline", () => {
    const pipeline = makePipeline();
    const arch0 = makeStageThread({
      stage: "spec_architect",
      stageKey: "spec_architect",
      role: "pm-readonly",
      modelRole: "spec-architect",
      waveTasks: pipeline.waveTasks,
    });
    const critic0Running = makeStageThread({
      stage: "plan_critic",
      stageKey: "plan_critic",
      threadId: "thr_critic_r0",
      status: "running",
      verdict: null,
    });

    // Round 0 critic finds 2 blockers -> auto-spawns spec_architect:r1 (never fails!)
    const afterCritic0 = planNextHandoffTransition(pipeline, [arch0, critic0Running], {
      type: "thread.idle",
      threadId: "thr_critic_r0",
      lastAssistantText: [
        "HANDOFF_STATUS: fail",
        "HANDOFF_SUMMARY: Two structural gaps found.",
        'HANDOFF_BLOCKERS: ["Missing parity check between satellites", "Deduplication runs before rate-limit check"]',
      ].join("\n"),
    });
    expect(afterCritic0.find((a) => a.type === "mark_status")).toMatchObject({
      stage: "spec_architect",
      error: null,
    });
    const revArchSpawn = afterCritic0.find((a) => a.type === "spawn_threads");
    expect(revArchSpawn?.type).toBe("spawn_threads");
    if (revArchSpawn?.type === "spawn_threads") {
      expect(revArchSpawn.threads[0]?.stageKey).toBe("spec_architect:r1");
      expect(revArchSpawn.threads[0]?.prompt).toContain("targeted revision round 1/2");
      expect(revArchSpawn.threads[0]?.prompt).toContain("Missing parity check between satellites");
    }

    // Revised architect r1 completes -> spawns plan_critic:r1 with re-verification closure rule
    const critic0Done = makeStageThread({
      stage: "plan_critic",
      stageKey: "plan_critic",
      threadId: "thr_critic_r0",
      verdict: "fail",
      blockers: ["Missing parity check between satellites", "Deduplication runs before rate-limit check"],
    });
    const arch1Running = makeStageThread({
      stage: "spec_architect",
      stageKey: "spec_architect:r1",
      threadId: "thr_arch_r1",
      role: "pm-readonly",
      modelRole: "spec-architect",
      status: "running",
      verdict: null,
    });
    const revisedTasks = [
      makeTask("core-guard", { isPilot: true, prompt: "Rate-limit first, then dedup. Verify with phpunit." }),
      makeTask("wire-forms", { waveIndex: 1, dependsOn: ["core-guard"], prompt: "Wire forms + parity check." }),
    ];
    const afterArch1 = planNextHandoffTransition(
      { ...pipeline, stage: "spec_architect" },
      [arch0, critic0Done, arch1Running],
      {
        type: "thread.idle",
        threadId: "thr_arch_r1",
        lastAssistantText: [
          "HANDOFF_STATUS: pass",
          "HANDOFF_SUMMARY: Fixed both blockers.",
          "HANDOFF_BLOCKERS: []",
          "HANDOFF_WAVE_TASKS: " + JSON.stringify(revisedTasks),
        ].join("\n"),
      },
    );
    const critic1Spawn = afterArch1.find((a) => a.type === "spawn_threads");
    expect(critic1Spawn?.type).toBe("spawn_threads");
    if (critic1Spawn?.type === "spawn_threads") {
      expect(critic1Spawn.threads[0]?.stageKey).toBe("plan_critic:r1");
      expect(critic1Spawn.threads[0]?.prompt).toContain("re-verification round 1 of up to 6");
      expect(critic1Spawn.threads[0]?.prompt).toContain("Do NOT invent a new list of unrelated micro-nits");
    }

    // Critic r1 passes -> enters wave_exec
    const arch1Done = { ...arch1Running, status: "completed" as const, verdict: "pass" as const, waveTasks: revisedTasks };
    const critic1Running = makeStageThread({
      stage: "plan_critic",
      stageKey: "plan_critic:r1",
      threadId: "thr_critic_r1",
      status: "running",
      verdict: null,
    });
    const afterCritic1 = planNextHandoffTransition(
      { ...pipeline, stage: "plan_critic", waveTasks: revisedTasks },
      [arch0, critic0Done, arch1Done, critic1Running],
      {
        type: "thread.idle",
        threadId: "thr_critic_r1",
        lastAssistantText: "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: Both prior blockers closed.\nHANDOFF_BLOCKERS: []",
      },
    );
    expect(afterCritic1.find((a) => a.type === "mark_status")).toMatchObject({ stage: "wave_exec" });
  });

  it("continues revision while items change and stops with no_progress after two identical critic rounds; manual.advance starts wave_exec", () => {
    expect(MAX_PLAN_REVISION_ROUNDS).toBe(2);
    const pipeline = makePipeline();
    const sameBlockers = ["Blocker A still open in src/a.ts", "Blocker B still open in src/b.ts"];
    const critic0Done = makeStageThread({
      stage: "plan_critic",
      stageKey: "plan_critic",
      verdict: "fail",
      blockers: sameBlockers,
    });
    const arch1Done = makeStageThread({
      stage: "spec_architect",
      stageKey: "spec_architect:r1",
      role: "pm-readonly",
      modelRole: "spec-architect",
      verdict: "pass",
      waveTasks: pipeline.waveTasks,
    });
    const critic1Running = makeStageThread({
      stage: "plan_critic",
      stageKey: "plan_critic:r1",
      threadId: "thr_critic_r1",
      status: "running",
      verdict: null,
    });

    // Round 1 repeats the exact same items -> first no-progress round -> revision CONTINUES (no human stop yet).
    const round1Actions = planNextHandoffTransition(
      pipeline,
      [critic0Done, arch1Done, critic1Running],
      {
        type: "thread.idle",
        threadId: "thr_critic_r1",
        lastAssistantText: [
          "HANDOFF_STATUS: fail",
          "HANDOFF_SUMMARY: Same two blockers.",
          "HANDOFF_BLOCKERS: " + JSON.stringify(sameBlockers),
        ].join("\n"),
      },
    );
    expect(round1Actions.find((a) => a.type === "mark_status")).toMatchObject({
      stage: "spec_architect",
      error: null,
    });
    expect(round1Actions.some((a) => a.type === "mark_status" && a.status === "awaiting_human")).toBe(false);
    const arch2Spawn = round1Actions.find((a) => a.type === "spawn_threads");
    expect(arch2Spawn?.type === "spawn_threads" ? arch2Spawn.threads[0]?.stageKey : null).toBe("spec_architect:r2");

    // Round 2 repeats the exact same items again -> second consecutive no-progress round -> classified human stop.
    const critic1Done = { ...critic1Running, status: "completed" as const, verdict: "fail" as const, blockers: sameBlockers };
    const arch2Done = makeStageThread({
      stage: "spec_architect",
      stageKey: "spec_architect:r2",
      role: "pm-readonly",
      modelRole: "spec-architect",
      verdict: "pass",
      waveTasks: pipeline.waveTasks,
    });
    const critic2Running = makeStageThread({
      stage: "plan_critic",
      stageKey: "plan_critic:r2",
      threadId: "thr_critic_r2",
      status: "running",
      verdict: null,
    });
    const stalledActions = planNextHandoffTransition(
      { ...pipeline, stage: "plan_critic" },
      [critic0Done, arch1Done, critic1Done, arch2Done, critic2Running],
      {
        type: "thread.idle",
        threadId: "thr_critic_r2",
        lastAssistantText: [
          "HANDOFF_STATUS: fail",
          "HANDOFF_SUMMARY: Same two blockers again.",
          "HANDOFF_BLOCKERS: " + JSON.stringify(sameBlockers),
        ].join("\n"),
      },
    );
    expect(stalledActions.find((a) => a.type === "mark_status")).toMatchObject({
      status: "awaiting_human",
      humanStopReason: "no_progress",
      error: null,
    });
    const notice = stalledActions.find((a) => a.type === "notify_parent");
    expect(notice?.type).toBe("notify_parent");
    if (notice?.type === "notify_parent") {
      expect(notice.body).toContain("did not shrink or change");
    }

    // Operator clicks Advance -> pipeline moves to running + wave_exec!
    const advancedActions = planNextHandoffTransition(
      { ...pipeline, stage: "plan_critic", status: "awaiting_human" },
      [critic0Done, arch1Done, critic1Done, arch2Done, { ...critic2Running, status: "completed", verdict: "fail" }],
      { type: "manual.advance" },
    );
    expect(advancedActions.some((a) => a.type === "mark_status" && a.stage === "wave_exec")).toBe(true);
    expect(advancedActions.some((a) => a.type === "spawn_threads" && a.stage === "wave_exec")).toBe(true);
  });

  it("keeps all 7 wave tasks and blockers visible to plan_critic without mid-plan truncation, and gives wave_exec only sibling summaries", () => {
    const sevenTasks = Array.from({ length: 7 }, (_, i) =>
      makeTask(`node-${String(i + 1)}`, {
        waveIndex: Math.floor(i / 2),
        isPilot: i === 0,
        prompt: `Contract for node-${String(i + 1)}: ` + "verify behavior. ".repeat(100),
      }),
    );
    const pipeline = makePipeline({ waveTasks: sevenTasks });

    const criticPrompt = buildHierarchicalStagePrompt("plan_critic", pipeline, {
      blockers: ["Prior blocker #1 must stay visible"],
      planRevisionRound: 1,
    });
    expect(criticPrompt).toContain("Prior blocker #1 must stay visible");
    for (let i = 1; i <= 7; i += 1) {
      expect(criticPrompt).toContain(`node-${String(i)}`);
    }
    expect(criticPrompt).toContain("Shared Plan Contract Ruler");
    expect(criticPrompt).toContain("NEVER fail the plan for low-level implementation details");

    const workerPrompt = buildHierarchicalStagePrompt("wave_exec", pipeline, {
      task: sevenTasks[0],
    });
    expect(workerPrompt).toContain("Sibling wave tasks");
    expect(workerPrompt).toContain("node-7");
    expect(workerPrompt).not.toContain("Contract for node-7:");
  });

  it("parses HANDOFF_WAVE_TASKS even when the model omits the colon or wraps JSON in fences after HANDOFF_BLOCKERS: []", () => {
    const opusOutputWithoutColon = [
      "Plan summary ready.",
      "HANDOFF_STATUS: pass",
      "HANDOFF_SUMMARY: Built 2-wave anti-spam plan for 12 prokladki.",
      "HANDOFF_BLOCKERS: []",
      "HANDOFF_WAVE_TASKS",
      "```json",
      JSON.stringify([makeTask("core-guard", { isPilot: true }), makeTask("wire-forms", { waveIndex: 1, dependsOn: ["core-guard"] })], null, 2),
      "```",
    ].join("\n");

    const parsed = extractStructuredHandoffVerdict(opusOutputWithoutColon);
    expect(parsed.status).toBe("pass");
    expect(parsed.blockers).toEqual([]);
    expect(parsed.waveTasks.map((t) => t.nodeId)).toEqual(["core-guard", "wire-forms"]);
  });
});
