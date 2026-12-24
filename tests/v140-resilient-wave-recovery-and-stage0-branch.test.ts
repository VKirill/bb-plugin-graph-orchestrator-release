import { describe, expect, it } from "vitest";
import type {
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
  HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import {
  buildHierarchicalStagePrompt,
  formatStage0ChangeManifest,
  planNextHandoffTransition,
} from "@/src/modules/execution-pool";

function makeTask(nodeId: string, overrides: Partial<HandoffWaveTask> = {}): HandoffWaveTask {
  return {
    nodeId,
    title: "Task " + nodeId,
    prompt: "Goal: implement " + nodeId + "\nVerify: npm test",
    waveIndex: 0,
    ownsPaths: ["src/" + nodeId + ".ts"],
    dependsOn: [],
    workType: "backend",
    ...overrides,
  };
}

function makePipeline(overrides: Partial<HandoffPipelineRecord> = {}): HandoffPipelineRecord {
  const now = 1_770_000_000_000;
  return {
    pipelineId: "pipe_v140",
    runId: "run_v140_resilient",
    projectId: "proj_treba",
    parentThreadId: "thr_parent",
    workspaceRoot: "/workspace/clients/treba-online",
    hostId: "host_mac",
    environmentId: "env_1",
    routeKind: "feature",
    workType: "backend",
    title: "Treba Anti-Spam v2",
    goal: "Protect 12 PHP prokladki sites with invisible SmartCaptcha.",
    qualityLoopMode: "blockers-only",
    maxFixRounds: 4,
    coderFixAttempts: 2,
    fixerEscalationAttempts: 2,
    autoEscalateFailures: 2,
    maxParallelWorkers: 3,
    pilotFirstRequired: true,
    parallelResearchEnabled: false,
    allowGreenAutoAdvance: true,
    stage: "wave_exec",
    status: "running",
    currentWaveIndex: 1,
    fixRound: 0,
    waveTasks: [
      makeTask("core-guard", { waveIndex: 0, isPilot: true }),
      makeTask("integration-verify", { waveIndex: 1, dependsOn: ["core-guard"] }),
    ],
    error: null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    ...overrides,
  };
}

function makeStageThread(overrides: Partial<HandoffStageThreadRecord>): HandoffStageThreadRecord {
  const now = 1_770_000_000_000;
  return {
    stageThreadId: "st_" + (overrides.threadId ?? "1"),
    threadId: "thr_stage_1",
    pipelineId: "pipe_v140",
    stage: "wave_exec",
    stageKey: "wave_exec:w0:core-guard",
    role: "code-worker",
    modelRole: "code-worker",
    providerId: "devin",
    model: "swe-2-1-medium",
    waveIndex: 0,
    nodeId: "core-guard",
    status: "completed",
    verdict: "pass",
    mergeLane: null,
    summary: "Completed cleanly.",
    blockers: [],
    waveTasks: [],
    error: null,
    createdAt: now,
    updatedAt: now,
    completedAt: now + 1000,
    ...overrides,
  };
}

describe("v1.4.0 resilient wave recovery, partial critic fault-tolerance, and Stage-0 branch manifest", () => {
  it("transitions wave_exec blocked -> a repair (NOT failed, NOT immediate awaiting_human) and manual.advance proceeds to stage0_verify", () => {
    const pipeline = makePipeline();
    const threads: HandoffStageThreadRecord[] = [
      makeStageThread({ threadId: "thr_core", nodeId: "core-guard", waveIndex: 0, verdict: "pass" }),
      makeStageThread({
        threadId: "thr_int",
        stageKey: "wave_exec:w1:integration-verify",
        nodeId: "integration-verify",
        waveIndex: 1,
        status: "running",
        verdict: null,
      }),
    ];

    const blockedActions = planNextHandoffTransition(pipeline, threads, {
      type: "thread.idle",
      threadId: "thr_int",
      lastAssistantText: [
        "Draft PR #1 opened and CI green.",
        "HANDOFF_STATUS: blocked",
        "HANDOFF_SUMMARY: PR #1 ready; pre-existing gitleaks hits require owner triage.",
        'HANDOFF_BLOCKERS: ["gitleaks found 12 pre-existing hits outside ownsPaths"]',
      ].join("\n"),
    });
    expect(blockedActions.some((a) => a.type === "mark_status" && a.status === "awaiting_human")).toBe(false);
    expect(blockedActions.some((a) => a.type === "mark_status" && a.status === "failed")).toBe(false);
    expect(blockedActions.some((a) => a.type === "mark_status" && a.stage === "fixer" && a.fixRound === 1)).toBe(true);
    const repairSpawn = blockedActions.find((a) => a.type === "spawn_threads");
    expect(repairSpawn?.type === "spawn_threads" ? repairSpawn.threads[0]?.stageKey : null).toBe("fixer:r1");

    // Operator clicks "Продолжить к проверке" -> manual.advance enters stage0_verify!
    const awaitingPipeline = makePipeline({ status: "awaiting_human", stage: "wave_exec" });
    const settledThreads: HandoffStageThreadRecord[] = [
      threads[0]!,
      makeStageThread({
        threadId: "thr_int",
        stageKey: "wave_exec:w1:integration-verify",
        nodeId: "integration-verify",
        waveIndex: 1,
        status: "completed",
        verdict: "blocked",
        blockers: ["gitleaks found 12 pre-existing hits outside ownsPaths"],
      }),
    ];
    const advanced = planNextHandoffTransition(awaitingPipeline, settledThreads, {
      type: "manual.advance",
    });
    expect(advanced.some((a) => a.type === "mark_status" && a.status === "running")).toBe(true);
    expect(advanced.some((a) => a.type === "run_host_stage0")).toBe(true);
  });

  it("routes a wave_exec verdict=fail to fixer (fixRound 1) instead of killing the run at fixRound 0/4", () => {
    const pipeline = makePipeline();
    const threads: HandoffStageThreadRecord[] = [
      makeStageThread({ threadId: "thr_core", nodeId: "core-guard", waveIndex: 0, verdict: "pass" }),
      makeStageThread({
        threadId: "thr_int",
        stageKey: "wave_exec:w1:integration-verify",
        nodeId: "integration-verify",
        waveIndex: 1,
        status: "running",
        verdict: null,
      }),
    ];

    const failActions = planNextHandoffTransition(pipeline, threads, {
      type: "thread.idle",
      threadId: "thr_int",
      lastAssistantText: [
        "Tests failed on edge case.",
        "HANDOFF_STATUS: fail",
        "HANDOFF_SUMMARY: PHP harness failed on dedup window test.",
        'HANDOFF_BLOCKERS: ["test-dedup.sh failed with exit 1"]',
      ].join("\n"),
    });
    expect(failActions.some((a) => a.type === "mark_status" && a.stage === "fixer" && a.fixRound === 1)).toBe(true);
    expect(failActions.some((a) => a.type === "spawn_threads" && a.stage === "fixer")).toBe(true);
    expect(failActions.some((a) => a.type === "mark_status" && a.status === "failed")).toBe(false);
  });

  it("recovers a failed pipeline via manual.retry without losing completed waves", () => {
    const failedPipeline = makePipeline({
      status: "failed",
      stage: "failed",
      error: "wave worker integration-verify did not pass",
    });
    const threads: HandoffStageThreadRecord[] = [
      makeStageThread({ threadId: "thr_core", nodeId: "core-guard", waveIndex: 0, verdict: "pass" }),
      makeStageThread({
        threadId: "thr_int",
        stageKey: "wave_exec:w1:integration-verify",
        nodeId: "integration-verify",
        waveIndex: 1,
        status: "completed",
        verdict: "blocked",
        blockers: ["gitleaks external hits"],
      }),
    ];

    const retryActions = planNextHandoffTransition(failedPipeline, threads, {
      type: "manual.retry",
    });
    expect(retryActions.some((a) => a.type === "mark_status" && a.status === "running")).toBe(true);
    expect(retryActions.some((a) => a.type === "run_host_stage0")).toBe(true);
  });

  it("tolerates a single failed critic in review_fanout and starts it once more instead of hard-failing", () => {
    const pipeline = makePipeline({ stage: "review_fanout", status: "running", fixRound: 0 });
    const threads: HandoffStageThreadRecord[] = [
      makeStageThread({
        threadId: "thr_spec_c",
        stage: "review_fanout",
        stageKey: "review_fanout:r0:spec-critic",
        role: "critic",
        modelRole: "spec-critic",
        status: "completed",
        verdict: "pass",
      }),
      makeStageThread({
        threadId: "thr_code_c",
        stage: "review_fanout",
        stageKey: "review_fanout:r0:code-critic",
        role: "critic",
        modelRole: "code-critic",
        status: "completed",
        verdict: "pass",
      }),
      makeStageThread({
        threadId: "thr_sec_c",
        stage: "review_fanout",
        stageKey: "review_fanout:r0:security-critic",
        role: "critic",
        modelRole: "security-critic",
        status: "failed",
        verdict: null,
        error: "transient provider timeout",
      }),
    ];

    const actions = planNextHandoffTransition(pipeline, threads, {
      type: "thread.failed",
      threadId: "thr_sec_c",
      error: "transient provider timeout",
    });
    expect(actions.flatMap((a) => (a.type === "spawn_threads" ? a.threads.map(({ stageKey }) => stageKey) : []))).toEqual(["review_fanout:r0:security-critic:retry1"]);
    expect(actions.some((a) => a.type === "mark_status" && a.status === "failed")).toBe(false);
  });

  it("includes branch and commitRange in Stage-0 manifest and clear pass-vs-blocked & workspace-isolation contracts in prompts", () => {
    const manifest = formatStage0ChangeManifest({
      hostId: "host_mac",
      workspaceRoot: "/workspace/clients/treba-online",
      headSha: "4c67d830",
      branchName: "antispam/integration",
      commitRange: "a738ae6b..4c67d830",
      numstatStdout: "120\t4\ttreba-sites/sites/treba-onlines.ru/api/form-guard.php\n",
    });
    expect(manifest).toContain("branch antispam/integration");
    expect(manifest).toContain("range a738ae6b..4c67d830");
    expect(manifest).toContain("git diff a738ae6b..4c67d830 -- <path>");

    const pipeline = makePipeline();
    const specPrompt = buildHierarchicalStagePrompt("spec_architect", pipeline);
    expect(specPrompt).toContain("Write no git worktree or branch commands into task prompts");

    const workerPrompt = buildHierarchicalStagePrompt("wave_exec", pipeline, {
      task: pipeline.waveTasks[1],
    });
    expect(workerPrompt).toContain("Verdict contract (CRITICAL): return status pass");
    expect(workerPrompt).toContain("Use status blocked ONLY");
  });
});
