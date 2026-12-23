import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import registerPluginServer from "@/server";
import type {
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
  HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import { buildHierarchicalStagePrompt, selectNextWaveTasksToDispatch } from "@/src/modules/execution-pool";
import { formatStageThreadChipLabel, formatWaveExecutionDetail } from "@/src/modules/pm-room/ui";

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
    pipelineId: "pipe_v130",
    runId: "run_v130",
    projectId: "proj_treba",
    parentThreadId: "thr_parent",
    workspaceRoot: "/workspace/clients/treba-online",
    hostId: "host_mac",
    environmentId: "env_1",
    routeKind: "feature",
    workType: "backend",
    title: "Treba anti-spam",
    goal: "Add invisible Yandex SmartCaptcha and rate-limiting to 12 PHP prokladki sites.",
    qualityLoopMode: "blockers-only",
    maxFixRounds: 4,
    coderFixAttempts: 2,
    fixerEscalationAttempts: 2,
    autoEscalateFailures: 2,
    maxParallelWorkers: 3,
    pilotFirstRequired: true,
    parallelResearchEnabled: true,
    allowGreenAutoAdvance: true,
    stage: "wave_exec",
    status: "running",
    currentWaveIndex: 0,
    fixRound: 0,
    waveTasks: [
      makeTask("core-guard", { waveIndex: 0, isPilot: true }),
      makeTask("metodichka-kurs", {
        waveIndex: 1,
        dependsOn: ["core-guard"],
        ownsPaths: ["sites/a/api.php", "sites/b/api.php", "sites/c/api.php", "sites/d/api.php", "sites/e/api.php"],
      }),
      makeTask("korr-mirror-a", {
        waveIndex: 1,
        dependsOn: ["core-guard"],
        ownsPaths: Array.from({ length: 17 }, (_, i) => `sites/m${String(i)}/api.php`),
      }),
      makeTask("korr-mirror-b", { waveIndex: 1, dependsOn: ["core-guard"] }),
      makeTask("integration-verify", {
        waveIndex: 2,
        dependsOn: ["metodichka-kurs", "korr-mirror-a", "korr-mirror-b"],
      }),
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
    pipelineId: "pipe_v130",
    stage: "spec_architect",
    stageKey: "spec_architect",
    role: "pm-readonly",
    modelRole: "spec-architect",
    providerId: "claude-code",
    model: "claude-opus-5-5",
    waveIndex: null,
    nodeId: null,
    status: "completed",
    verdict: "pass",
    mergeLane: null,
    summary: "Planning debate from round 0.",
    blockers: [],
    waveTasks: [],
    error: null,
    createdAt: now,
    updatedAt: now,
    completedAt: now + 1000,
    ...overrides,
  };
}

describe("v1.3.0 clean task-plan context hygiene and wave progress card", () => {
  it("gives wave_exec a clean AIF-style task plan with zero planning chatter, compact sibling paths, and no redundant backend skill hints", () => {
    const pipeline = makePipeline();
    const upstream: HandoffStageThreadRecord[] = [
      makeStageThread({
        threadId: "thr_spec_r0",
        stage: "spec_architect",
        stageKey: "spec_architect",
        summary: "SECRET_PLANNING_CHATTER_R0 from architect",
      }),
      makeStageThread({
        threadId: "thr_critic_r0",
        stage: "plan_critic",
        stageKey: "plan_critic",
        verdict: "fail",
        summary: "SECRET_PLAN_CRITIC_FAILURE_R0",
        blockers: ["git worktree remove --force is disallowed"],
      }),
      makeStageThread({
        threadId: "thr_core",
        stage: "wave_exec",
        stageKey: "wave_exec:w0:core-guard",
        role: "code-worker",
        modelRole: "code-worker",
        waveIndex: 0,
        nodeId: "core-guard",
        summary: "CORE_GUARD_OUTPUT: form-guard.php installed at treba-onlines.ru",
      }),
    ];

    // Wave 0 (pilot, dependsOn=[]): zero planning chatter, zero redundant backend skills, task-first, compact sibling paths
    const pilotPrompt = buildHierarchicalStagePrompt("wave_exec", pipeline, {
      task: pipeline.waveTasks[0],
      upstreamStageThreads: upstream,
    });
    expect(pilotPrompt).not.toContain("SECRET_PLANNING_CHATTER_R0");
    expect(pilotPrompt).not.toContain("SECRET_PLAN_CRITIC_FAILURE_R0");
    expect(pilotPrompt).not.toContain("Recommended skills for this workType:");
    expect(pilotPrompt).not.toContain("Use the recommended skills when available:");
    expect(pilotPrompt).toContain("+15 more");
    expect(pilotPrompt).not.toContain("sites/m16/api.php");
    expect(pilotPrompt.indexOf("Assigned wave task:")).toBeLessThan(pilotPrompt.indexOf("Sibling wave tasks"));

    // Wave 1 (dependsOn=['core-guard']): gets ONLY core-guard summary, still zero planning chatter
    const wave1Prompt = buildHierarchicalStagePrompt("wave_exec", pipeline, {
      task: pipeline.waveTasks[1],
      upstreamStageThreads: upstream,
    });
    expect(wave1Prompt).toContain("Completed dependency outputs (upstream waves):");
    expect(wave1Prompt).toContain("CORE_GUARD_OUTPUT");
    expect(wave1Prompt).not.toContain("SECRET_PLANNING_CHATTER_R0");
    expect(wave1Prompt).not.toContain("SECRET_PLAN_CRITIC_FAILURE_R0");

    // Cold review_fanout: sees completed wave_exec receipt, ZERO planning chatter
    const reviewPrompt = buildHierarchicalStagePrompt("review_fanout", pipeline, {
      criticKind: "code-critic",
      upstreamStageThreads: upstream,
    });
    expect(reviewPrompt).toContain("CORE_GUARD_OUTPUT");
    expect(reviewPrompt).not.toContain("SECRET_PLANNING_CHATTER_R0");
    expect(reviewPrompt).not.toContain("SECRET_PLAN_CRITIC_FAILURE_R0");

    // Merge judge keeps the full cold ledger
    const judgePrompt = buildHierarchicalStagePrompt("merge_judge", pipeline, {
      upstreamStageThreads: upstream,
    });
    expect(judgePrompt).toContain("SECRET_PLANNING_CHATTER_R0");
    expect(judgePrompt).toContain("CORE_GUARD_OUTPUT");
  });

  it("blocks cross-domain playbooks, cross-project Repo Pulse taste noise, and wrong-role M8 genes from leaking into backend workers", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "go-v130-hygiene-"));
    const host = createFakePluginHost({ dataDir, pluginId: "graph-orchestrator" });
    const spawnedPrompts: Array<{ prompt: string }> = [];
    const patchedBb = {
      ...host.bb,
      sdk: {
        ...host.bb.sdk,
        threads: {
          ...host.bb.sdk.threads,
          async spawn(args: { prompt?: string }) {
            spawnedPrompts.push({ prompt: args.prompt ?? "" });
            return {
              thread: { id: "thr_spawn_" + String(spawnedPrompts.length) },
            };
          },
        },
      },
    };

    try {
      registerPluginServer(patchedBb as unknown as typeof host.bb);
      const callRpc = async <T,>(method: string, input: unknown): Promise<T> => {
        return (await host.harness.behavior.callRpc(method, input)) as T;
      };

      // Seed a content-writer gene (must NOT leak into backend code-worker!)
      await callRpc("m8RegisterHarnessGene", {
        component: "content-writer",
        pathology: "generic-opener",
        activationBeacon: "threads-post",
        patchSummary: "Lead with concrete empirical metric in sentence 1.",
        pairedDeltas: [0.2, 0.19, 0.21, 0.18, 0.2],
      });

      // Seed a cross-project engineering taste exemplar + Repo Pulse noise (must NOT leak into proj_treba!)
      await callRpc("dreamerRunNow", {
        trigger: "manual",
        sampleThreads: [
          {
            threadId: "thr_other_proj",
            projectId: "proj_other_repo",
            title: "Repo Pulse PR: VKirill/bb-plugin-project-folders #42",
            updatedAt: Date.now(),
            turns: [
              { role: "assistant", text: "Repo Pulse PR: VKirill/bb-plugin-project-folders #42" },
              { role: "user", text: "Криво, переделай! REPO PULSE — PR REVIEW STAGE." },
            ],
          },
        ],
      });

      const started = await callRpc<{ ok: boolean }>("handoffStartPipeline", {
        runId: "run_v130_clean_backend",
        projectId: "proj_treba",
        workspaceRoot: dataDir,
        hostId: "local",
        routeKind: "fix",
        workType: "backend",
        title: "PHP anti-spam guard",
        goal: "Add invisible SmartCaptcha protection to 12 PHP web sites and forms.",
      });
      expect(started.ok).toBe(true);
      expect(spawnedPrompts.length).toBeGreaterThanOrEqual(1);

      const prompt = spawnedPrompts[0]!.prompt;
      expect(prompt).not.toContain("Frontend / Дизайн / 3D");
      expect(prompt).not.toContain("content-writer / generic-opener");
      expect(prompt).not.toContain("bb-plugin-project-folders");
      expect(prompt).not.toContain("Project-Local Skills");
    } finally {
      await host.harness.lifecycle.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("formats multi-wave pilot and parallel wave breakdowns cleanly for the chat card", () => {
    const pipeline = makePipeline();
    expect(formatWaveExecutionDetail(pipeline, [])).toBe(
      "волна 1/3 (пилот) · 0/5 задач · далее 3 параллельно",
    );

    const afterPilot = [
      makeStageThread({
        stage: "wave_exec",
        nodeId: "core-guard",
        waveIndex: 0,
        status: "completed",
        verdict: "pass",
      }),
    ];
    expect(formatWaveExecutionDetail(pipeline, afterPilot)).toBe(
      "волна 2/3 (3 параллельно) · 1/5 задач",
    );

    const afterWave1 = [
      ...afterPilot,
      makeStageThread({ stage: "wave_exec", nodeId: "metodichka-kurs", waveIndex: 1, status: "completed", verdict: "pass" }),
      makeStageThread({ stage: "wave_exec", nodeId: "korr-mirror-a", waveIndex: 1, status: "completed", verdict: "pass" }),
      makeStageThread({ stage: "wave_exec", nodeId: "korr-mirror-b", waveIndex: 1, status: "completed", verdict: "pass" }),
    ];
    expect(formatWaveExecutionDetail(pipeline, afterWave1)).toBe("волна 3/3 · 4/5 задач");
  });

  it("dispatches all non-overlapping Wave 1 tasks in parallel after Wave 0 pilot completes (no re-applied pilot barrier)", () => {
    const pipeline = makePipeline({ pilotFirstRequired: true, maxParallelWorkers: 3 });

    // Wave 0 still enforces pilot-first
    const wave0 = selectNextWaveTasksToDispatch({
      tasks: pipeline.waveTasks,
      waveIndex: 0,
      completedNodeIds: [],
      runningNodeIds: [],
      maxParallelWorkers: 3,
      pilotFirstRequired: true,
    });
    expect(wave0.map((t) => t.nodeId)).toEqual(["core-guard"]);

    // Wave 1 launches ALL 3 parallel tasks immediately once core-guard passes
    const wave1 = selectNextWaveTasksToDispatch({
      tasks: pipeline.waveTasks,
      waveIndex: 1,
      completedNodeIds: ["core-guard"],
      runningNodeIds: [],
      maxParallelWorkers: 3,
      pilotFirstRequired: true,
    });
    expect(wave1.map((t) => t.nodeId)).toEqual(["metodichka-kurs", "korr-mirror-a", "korr-mirror-b"]);

    // Mid-wave refill: if metodichka-kurs is already running, spawns the remaining 2 parallel tasks
    const wave1Refill = selectNextWaveTasksToDispatch({
      tasks: pipeline.waveTasks,
      waveIndex: 1,
      completedNodeIds: ["core-guard"],
      runningNodeIds: ["metodichka-kurs"],
      maxParallelWorkers: 3,
      pilotFirstRequired: true,
    });
    expect(wave1Refill.map((t) => t.nodeId)).toEqual(["korr-mirror-a", "korr-mirror-b"]);
  });

  it("formats native clickable stage thread chip labels for wave nodes, rounds, critics, and research rays", () => {
    expect(
      formatStageThreadChipLabel(
        { stage: "wave_exec", stageKey: "wave_exec:w1:korr-mirror-a", nodeId: "korr-mirror-a", modelRole: "code-worker" },
        1,
        3,
      ),
    ).toBe("korr-mirror-a");
    expect(
      formatStageThreadChipLabel(
        { stage: "spec_architect", stageKey: "spec_architect:r1", nodeId: null, modelRole: "spec-architect" },
        1,
        2,
      ),
    ).toBe("раунд 2");
    expect(
      formatStageThreadChipLabel(
        { stage: "review_fanout", stageKey: "review_fanout:r0:code-critic", nodeId: null, modelRole: "code-critic" },
        0,
        3,
      ),
    ).toBe("код");
    expect(
      formatStageThreadChipLabel(
        { stage: "research_fanout", stageKey: "research_fanout:research-deps", nodeId: null, modelRole: "research-deps" },
        2,
        3,
      ),
    ).toBe("риски и связи");
  });
});
