import { describe, expect, it } from "vitest";
import { checksOf } from "@/tests/fixtures/project-checks";
import type {
  HandoffPipelineRecord,
  HandoffStage,
  HandoffStageThreadRecord,
  HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import {
  MERGE_JUDGE_EVIDENCE_HARD_CAP,
  buildHierarchicalStagePrompt,
  closingRoundsUsed,
  evaluateDeliveryClosingProgress,
  planNextHandoffTransition,
  runStage0DeterministicChecks,
  SECRET_SCAN_DIFF_ARGS,
  type HandoffPlannerAction,
  type Stage0CommandExecutionResult,
} from "@/src/modules/execution-pool";
import { boundedPrompt } from "@/src/modules/execution-pool/server";

const TASKS: HandoffWaveTask[] = [
  {
    nodeId: "pilot",
    title: "Invented pilot",
    prompt: "Implement the invented pilot slice.",
    waveIndex: 0,
    ownsPaths: ["src/invented-pilot.ts"],
    dependsOn: [],
    isPilot: true,
    workType: "backend",
  },
  {
    nodeId: "child",
    title: "Invented dependent slice",
    prompt: "Build on the invented pilot.",
    waveIndex: 1,
    ownsPaths: ["src/invented-child.ts"],
    dependsOn: ["pilot"],
    isPilot: false,
    workType: "backend",
  },
];

function makePipeline(overrides: Partial<HandoffPipelineRecord> = {}): HandoffPipelineRecord {
  return {
    pipelineId: "hp-loop-breakers",
    runId: "run-loop-breakers",
    projectId: "proj-invented",
    environmentId: null,
    workspaceRoot: null,
    hostId: null,
    parentThreadId: "thr-parent",
    routeKind: "feature",
    workType: "backend",
    title: "Invented loop-breaker pipeline",
    goal: "Keep invented wave work moving without false owner stops.",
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
    closingRound: 0,
    closingHistory: [],
    humanStopReason: null,
    ownerNeed: null,
    waveTasks: TASKS,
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
    pipelineId: "hp-loop-breakers",
    role: "code-worker",
    modelRole: "code-worker",
    providerId: null,
    model: null,
    waveIndex: null,
    nodeId: null,
    status: "completed",
    verdict: "pass",
    mergeLane: null,
    summary: "invented summary",
    blockers: [],
    waveTasks: [],
    error: null,
    createdAt: 1100,
    updatedAt: 1200,
    completedAt: 1200,
    ...overrides,
  };
}

function pilotWorker(overrides: Partial<HandoffStageThreadRecord> = {}): HandoffStageThreadRecord {
  return makeStageThread({
    stage: "wave_exec",
    stageKey: "wave_exec:w0:pilot",
    threadId: "thr-wave-pilot",
    waveIndex: 0,
    nodeId: "pilot",
    verdict: "fail",
    blockers: ["src/invented-pilot.ts:12 rejects the empty invented input"],
    ...overrides,
  });
}

function markActions(actions: readonly HandoffPlannerAction[]): Array<Extract<HandoffPlannerAction, { type: "mark_status" }>> {
  return actions.filter((action): action is Extract<HandoffPlannerAction, { type: "mark_status" }> => action.type === "mark_status");
}

function spawnedThreads(actions: readonly HandoffPlannerAction[]): Array<{ stageKey: string; nodeId: string | null }> {
  return actions
    .filter((action): action is Extract<HandoffPlannerAction, { type: "spawn_threads" }> => action.type === "spawn_threads")
    .flatMap((action) => action.threads.map((thread) => ({ stageKey: thread.stageKey, nodeId: thread.nodeId })));
}

const RESUME = { type: "manual.resume" } as const;

describe("v1.9.0 loop breakers: wave origin survives recovery and budget exhaustion", () => {
  it("gives a recovery architect for a repeating wave fixer the node origin", () => {
    const repeated = "src/invented-pilot.ts:12 rejects the empty invented input";
    const pipeline = makePipeline({ stage: "fixer", fixRound: 2, maxFixRounds: 3 });
    const fixer1 = makeStageThread({
      stage: "fixer", stageKey: "fixer:r1", threadId: "thr-fixer-r1", nodeId: "pilot", waveIndex: 0,
      verdict: "fail", blockers: [repeated],
    });
    const fixer2 = makeStageThread({
      stage: "fixer", stageKey: "fixer:r2", threadId: "thr-fixer-r2", nodeId: "pilot", waveIndex: 0,
      verdict: "fail", blockers: [repeated], createdAt: 1300,
    });

    const actions = planNextHandoffTransition(pipeline, [pilotWorker(), fixer1, fixer2], RESUME);
    const spawned = spawnedThreads(actions);
    expect(spawned).toEqual([{ stageKey: "recovery_architect:r3", nodeId: "pilot" }]);
  });

  it("resumes the dependent wave after a wave-origin recovery architect passes instead of running Stage-0", () => {
    const pipeline = makePipeline({ stage: "recovery_architect", fixRound: 3, maxFixRounds: 3 });
    const recovery = makeStageThread({
      stage: "recovery_architect", stageKey: "recovery_architect:r3", threadId: "thr-recovery", nodeId: "pilot",
      waveIndex: 0, verdict: "pass", blockers: [],
    });

    const actions = planNextHandoffTransition(pipeline, [pilotWorker(), recovery], RESUME);
    expect(actions.some((action) => action.type === "run_host_stage0")).toBe(false);
    expect(markActions(actions)[0]).toMatchObject({ stage: "wave_exec" });
    expect(spawnedThreads(actions).map((thread) => thread.nodeId)).toEqual(["child"]);
  });

  it("hands a wave node whose regular fixer budget is spent to the owner, and continue repairs it before the waves go on", () => {
    const pipeline = makePipeline({ stage: "fixer", fixRound: 2, maxFixRounds: 2 });
    const fixer2 = makeStageThread({
      stage: "fixer", stageKey: "fixer:r2", threadId: "thr-fixer-r2", nodeId: "pilot", waveIndex: 0,
      verdict: "fail", blockers: ["src/invented-pilot.ts:40 still drops the trailing invented record"],
    });
    const fixer1 = {
      ...fixer2, stageKey: "fixer:r1", threadId: "thr-fixer-r1", stageThreadId: "st-fixer-r1", blockers: ["src/invented-pilot.ts:12 rejects an empty input"],
    };

    const actions = planNextHandoffTransition(pipeline, [pilotWorker(), fixer1, fixer2], RESUME);
    expect(spawnedThreads(actions)).toHaveLength(0);
    expect(markActions(actions)[0]).toMatchObject({ stage: "wave_exec", status: "awaiting_human", humanStopReason: "no_progress" });

    const stopped = makePipeline({ stage: "wave_exec", status: "awaiting_human", fixRound: 2, humanStopReason: "no_progress" });
    const continued = planNextHandoffTransition(stopped, [pilotWorker(), fixer1, fixer2], {
      type: "manual.repair", openItems: fixer2.blockers, origin: { stage: "wave_exec", nodeId: "pilot" },
    });
    expect(markActions(continued)[0]).toMatchObject({ stage: "fixer", status: "running", fixRound: 3, closingRound: 0 });
    expect(spawnedThreads(continued)).toEqual([{ stageKey: "fixer:r3", nodeId: "pilot" }]);

    const repaired = makeStageThread({
      stage: "fixer", stageKey: "fixer:r3", threadId: "thr-fixer-r3", nodeId: "pilot", waveIndex: 0,
      verdict: "pass", blockers: [], createdAt: 1400,
    });
    const resumed = planNextHandoffTransition(
      makePipeline({ stage: "fixer", fixRound: 3 }), [pilotWorker(), fixer1, fixer2, repaired], RESUME,
    );
    expect(resumed.some((action) => action.type === "run_host_stage0")).toBe(false);
    expect(spawnedThreads(resumed).map((thread) => thread.nodeId)).toEqual(["child"]);
  });
});

describe("v1.9.0 loop breakers: closing fixer evidence for wave nodes", () => {
  const closingPipeline = (): HandoffPipelineRecord => makePipeline({
    stage: "fixer",
    closingRound: 1,
    closingHistory: [{
      round: 1,
      openItems: ["src/invented-pilot.ts:12 rejects the empty invented input"],
      originStage: "wave_exec",
      originNodeId: "pilot",
    }],
  });

  it("stops at once for the owner when the wave closing fixer reports a CAPTCHA", () => {
    const fixer = makeStageThread({
      stage: "fixer", stageKey: "fixer:c1", threadId: "thr-fixer-c1-captcha", verdict: "blocked",
      blockers: ["CAPTCHA required on the invented staging login page before the smoke check can run"],
    });
    const actions = planNextHandoffTransition(closingPipeline(), [pilotWorker({ verdict: "blocked" }), fixer], RESUME);
    expect(spawnedThreads(actions)).toHaveLength(0);
    expect(markActions(actions)[0]).toMatchObject({
      stage: "wave_exec",
      status: "awaiting_human",
      humanStopReason: "owner_input",
    });
    expect(markActions(actions)[0]?.ownerNeed).toContain("CAPTCHA");
  });

  it("tells the owner the closing fixer's new item, not the worker's stale blocker, and starts no further round", () => {
    const fresh = "src/invented-pilot.ts:58 new regression in the invented trailing-record branch";
    const fixer = makeStageThread({
      stage: "fixer", stageKey: "fixer:c1", threadId: "thr-fixer-c1-new", verdict: "fail", blockers: [fresh],
    });
    const worker = pilotWorker({ verdict: "blocked" });
    const actions = planNextHandoffTransition(closingPipeline(), [worker, fixer], RESUME);
    expect(spawnedThreads(actions)).toHaveLength(0);
    expect(markActions(actions)[0]).toMatchObject({ stage: "wave_exec", status: "awaiting_human", humanStopReason: "no_progress" });
    const body = String(actions.find((action) => action.type === "notify_parent")?.body);
    expect(body).toContain(fresh);
    expect(body).not.toContain(worker.blockers[0]);
  });
});

describe("v1.9.0 loop breakers: the closing cap counts every round in the ledger", () => {
  const ledger = ["alpha", "beta", "gamma", "delta"].map((nodeId, index) => ({
    round: index + 1,
    openItems: ["invented node " + nodeId + " blocked"],
    originStage: "wave_exec" as const,
    originNodeId: nodeId,
  }));

  it("gives a fifth blocked node an ordinary repair, never fixer:c5, after closingRound was reset", () => {
    const pipeline = makePipeline({ closingRound: 0, closingHistory: ledger });
    expect(closingRoundsUsed(pipeline)).toBe(4);
    const actions = planNextHandoffTransition(
      pipeline,
      [pilotWorker({ verdict: "blocked", blockers: ["invented pilot still blocked on a fifth item"] })],
      RESUME,
    );
    expect(spawnedThreads(actions)).toEqual([{ stageKey: "fixer:r1", nodeId: "pilot" }]);
    expect(markActions(actions).some((action) => (action.closingRound ?? 0) > 0)).toBe(false);
  });

  it("starts no round for a stored merge judge and applies the ledger cap to delivery recovery", () => {
    const pipeline = makePipeline({ stage: "merge_judge", closingRound: 0, closingHistory: ledger });
    const stage0 = makeStageThread({
      stage: "stage0_verify", stageKey: "stage0_verify:r0", threadId: "thr-stage0", role: "host", verdict: "pass",
    });
    const judge = makeStageThread({
      stage: "merge_judge", stageKey: "merge_judge:r0", threadId: "thr-judge", role: "critic", modelRole: "merge-judge",
      verdict: "blocked", mergeLane: "yellow", blockers: ["src/invented-judge.ts:3 still misses one branch"],
    });
    const actions = planNextHandoffTransition(pipeline, [stage0, judge], RESUME);
    expect(spawnedThreads(actions)).toHaveLength(0);
    expect(markActions(actions)[0]).toMatchObject({ status: "awaiting_human", humanStopReason: "no_progress" });
    expect(evaluateDeliveryClosingProgress(pipeline, "invented push rejected", 4)).toMatchObject({
      canStart: false,
      stopReason: "cap_reached",
    });
  });
});

describe("v1.9.0 loop breakers: spec architect and failed workers", () => {
  it("lets the spec architect revise an agent-fixable blocked plan instead of asking the owner", () => {
    const pipeline = makePipeline({ stage: "spec_architect", waveTasks: [] });
    const architect = makeStageThread({
      stage: "spec_architect", stageKey: "spec_architect", threadId: "thr-architect", role: "pm-readonly",
      modelRole: "spec-architect", verdict: "blocked",
      blockers: ["Regenerate the dependency graph with valid node IDs"],
    });
    const actions = planNextHandoffTransition(pipeline, [architect], RESUME);
    expect(markActions(actions).some((action) => action.status === "awaiting_human")).toBe(false);
    expect(spawnedThreads(actions).map((thread) => thread.stageKey)).toEqual(["spec_architect:r1"]);
  });

  it("stops spec revision with no_progress after two rounds with the same items", () => {
    const item = "Regenerate the dependency graph with valid node IDs";
    const pipeline = makePipeline({ stage: "spec_architect", waveTasks: [] });
    const rounds = [0, 1, 2].map((round) => makeStageThread({
      stage: "spec_architect",
      stageKey: round === 0 ? "spec_architect" : "spec_architect:r" + String(round),
      threadId: "thr-architect-" + String(round),
      role: "pm-readonly",
      modelRole: "spec-architect",
      verdict: "blocked",
      blockers: [item],
      createdAt: 1100 + round,
    }));
    const actions = planNextHandoffTransition(pipeline, rounds, RESUME);
    expect(spawnedThreads(actions)).toHaveLength(0);
    expect(markActions(actions)[0]).toMatchObject({
      stage: "spec_architect",
      status: "awaiting_human",
      humanStopReason: "no_progress",
    });
  });

  it("honours an explicit owner_input stop reason from the spec architect", () => {
    const pipeline = makePipeline({ stage: "spec_architect", waveTasks: [] });
    const architect = makeStageThread({
      stage: "spec_architect", stageKey: "spec_architect", threadId: "thr-architect-owner", role: "pm-readonly",
      modelRole: "spec-architect", status: "running", verdict: null,
    });
    const actions = planNextHandoffTransition(pipeline, [architect], {
      type: "thread.idle",
      threadId: "thr-architect-owner",
      lastAssistantText: [
        "HANDOFF_STATUS: blocked",
        "HANDOFF_SUMMARY: tier order is an open product decision",
        "HANDOFF_BLOCKERS: [\"The goal leaves open which of two invented pricing tiers ships first\"]",
        "HANDOFF_STOP_REASON: owner_input",
        "HANDOFF_OWNER_NEED: Choose which invented pricing tier ships first.",
      ].join("\n"),
    });
    expect(markActions(actions)[0]).toMatchObject({
      stage: "spec_architect",
      status: "awaiting_human",
      humanStopReason: "owner_input",
      ownerNeed: "Choose which invented pricing tier ships first.",
    });
  });

  it("stops for the owner before spawning a fixer when a failed worker needs a CAPTCHA or hits a No-Go", () => {
    for (const [blocker, reason] of [
      ["CAPTCHA required on the invented admin page", "owner_input"],
      ["No-Go: this would leak secrets from the invented vault", "no_go"],
    ] as const) {
      const actions = planNextHandoffTransition(
        makePipeline(),
        [pilotWorker({ verdict: "fail", blockers: [blocker] })],
        RESUME,
      );
      expect(spawnedThreads(actions)).toHaveLength(0);
      expect(markActions(actions)[0]).toMatchObject({ stage: "wave_exec", status: "awaiting_human", humanStopReason: reason });
    }
  });
});

describe("v1.9.0 loop breakers: merge-judge prompt stays bounded", () => {
  it("keeps every critic verdict and the judge instructions when critic blockers exceed 18000 characters", () => {
    const critics = ["code-critic", "security-critic", "test-critic"].map((kind, index) => makeStageThread({
      stage: "review_fanout",
      stageKey: "review_fanout:r0:" + kind,
      threadId: "thr-" + kind,
      role: "critic",
      modelRole: kind,
      verdict: "blocked",
      blockers: Array.from({ length: 12 }, (_, item) =>
        "invented " + kind + " finding " + String(item) + ": " + "x".repeat(600)),
      summary: "invented critic report " + "y".repeat(2000),
      createdAt: 1300 + index,
    }));
    const totalBlockerChars = critics.reduce((sum, critic) => sum + critic.blockers.join("").length, 0);
    expect(totalBlockerChars).toBeGreaterThan(18000);
    const stage0 = makeStageThread({
      stage: "stage0_verify", stageKey: "stage0_verify:r0", threadId: "thr-stage0", role: "host",
      summary: "STAGE0 cwd=/workspace/invented commit=abc1234 source=environment-worktree\n" +
        "STAGE0 check=test cmd=npm test exit=0 durationMs=10",
      createdAt: 1250,
    });

    const prompt = buildHierarchicalStagePrompt("merge_judge", makePipeline({ stage: "merge_judge" }), {
      blockers: critics.flatMap((critic) => critic.blockers),
      upstreamStageThreads: [pilotWorker({ verdict: "pass", blockers: [] }), stage0, ...critics],
    });
    const evidence = prompt.slice(prompt.indexOf("Latest-round evidence"), prompt.indexOf("</handoff_context>"));
    expect(evidence.length).toBeLessThanOrEqual(MERGE_JUDGE_EVIDENCE_HARD_CAP);
    expect(prompt.length).toBeLessThanOrEqual(32000);
    expect(boundedPrompt(prompt)).toBe(prompt);
    for (const critic of critics) {
      expect(evidence).toContain("stageKey=" + critic.stageKey);
    }
    expect(evidence).toContain("STAGE0 check=test cmd=npm test exit=0");
    expect(evidence).toMatch(/Evidence omissions: .*blocker\(s\) beyond the first 8/);
    // With the result tool attached the judge is told the lane as a field of the form.
    expect(prompt).toContain("lane green, yellow or red");
    expect(prompt.trimEnd().endsWith("</stage_mission>")).toBe(true);
  });

  it("names a context cut and keeps the stage mission when a prompt exceeds the spawn limit", () => {
    const prompt = "<role_boundary>\nHANDOFF_STATUS: pass|fail|blocked\n</role_boundary>\n<handoff_context>\n" +
      "z".repeat(40000) + "\n</handoff_context>\n<stage_mission>\nJudge the invented run.\n</stage_mission>";
    const bounded = boundedPrompt(prompt);
    expect(bounded.length).toBeLessThanOrEqual(32000);
    expect(bounded.startsWith("<role_boundary>")).toBe(true);
    expect(bounded.endsWith("</stage_mission>")).toBe(true);
    expect(bounded).toMatch(/\[prompt truncated: \d+ characters of handoff context omitted/);
  });
});

describe("v1.9.0 loop breakers: Stage-0 never passes with a skipped check", () => {
  const SECRET_SCAN = ["git", ...SECRET_SCAN_DIFF_ARGS].join(" ");
  function ok(overrides: Partial<Stage0CommandExecutionResult> = {}): Stage0CommandExecutionResult {
    return { exitCode: 0, timedOut: false, durationMs: 5, stdoutSnippet: "", stderrSnippet: "", ...overrides };
  }
  const baseInput = {
    workspaceRoot: "/workspace/invented",
    hostId: "host_invented",
    workspaceSource: "environment-worktree" as const,
  };

  it("reports a secret-scan timeout after one longer rerun instead of passing", async () => {
    const scanTimeouts: number[] = [];
    const result = await runStage0DeterministicChecks({
      ...baseInput,
      findChecks: async () => checksOf(null),
      runCommand: async ({ argv, timeoutMs }) => {
        const cmd = argv.join(" ");
        if (cmd === "git rev-parse --short HEAD") {
          return ok({ stdoutSnippet: "abc1234\n" });
        }
        if (cmd === SECRET_SCAN + " HEAD") {
          scanTimeouts.push(timeoutMs);
          return ok({ exitCode: null, timedOut: true });
        }
        return ok();
      },
    });
    expect(result.ok).toBe(false);
    expect(scanTimeouts).toEqual([15000, 30000]);
    expect(result.blockers?.[0]).toMatch(/secret scan .*timed out .*rerun/);
    expect(result.summary).toContain("STAGE0 check=git-diff-secret-scan cmd=" + SECRET_SCAN + " HEAD exit=timeout");
  });

  it("blocks when the secret scan exits non-zero on a repository with commits", async () => {
    const result = await runStage0DeterministicChecks({
      ...baseInput,
      findChecks: async () => checksOf(null),
      runCommand: async ({ argv }) => {
        const cmd = argv.join(" ");
        if (cmd === "git rev-parse --short HEAD") {
          return ok({ stdoutSnippet: "abc1234\n" });
        }
        if (cmd.startsWith(SECRET_SCAN)) {
          return ok({ exitCode: 128, stderrSnippet: "fatal: invented index lock" });
        }
        return ok();
      },
    });
    expect(result.ok).toBe(false);
    expect(result.blockers?.[0]).toContain("secret scan");
    expect(result.blockers?.[0]).toContain("exit 128");
  });

  it("scans the index and working tree on an unborn repository and still passes when clean", async () => {
    const scanned: string[] = [];
    const result = await runStage0DeterministicChecks({
      ...baseInput,
      findChecks: async () => checksOf(null),
      runCommand: async ({ argv }) => {
        const cmd = argv.join(" ");
        if (cmd === "git rev-parse --short HEAD") {
          return ok({ exitCode: 128, stderrSnippet: "fatal: ambiguous argument 'HEAD'" });
        }
        if (cmd === "git rev-parse --verify --quiet HEAD") return ok({ exitCode: 1 });
        if (cmd.startsWith(SECRET_SCAN)) {
          scanned.push(cmd);
        }
        return ok();
      },
    });
    expect(result.ok).toBe(true);
    expect(scanned).toEqual([SECRET_SCAN, SECRET_SCAN + " --cached"]);
  });

  it("blocks when package.json cannot be read or parsed instead of running zero checks", async () => {
    const runCommand = async ({ argv }: { argv: readonly string[] }): Promise<Stage0CommandExecutionResult> =>
      argv.join(" ") === "git rev-parse --short HEAD" ? ok({ stdoutSnippet: "abc1234\n" }) : ok();
    const unreadable = await runStage0DeterministicChecks({
      ...baseInput,
      runCommand,
      findChecks: async () => {
        throw new Error("invented host grounding unavailable");
      },
    });
    expect(unreadable.ok).toBe(false);
    expect(unreadable.blockers?.[0]).toContain("could not read the project's checks");
    expect(unreadable.blockers?.[0]).toContain("invented host grounding unavailable");

    const malformed = await runStage0DeterministicChecks({
      ...baseInput,
      runCommand,
      findChecks: async () => checksOf("{ \"scripts\": { \"test\": "),
    });
    expect(malformed.ok).toBe(false);
    expect(malformed.blockers?.[0]).toContain("could not parse it");
  });
});
