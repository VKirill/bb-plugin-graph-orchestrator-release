import { describe, expect, it } from "vitest";
import type {
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import {
  buildHierarchicalStagePrompt,
  MERGE_JUDGE_EVIDENCE_CHAR_BUDGET,
  MERGE_JUDGE_EVIDENCE_HARD_CAP,
} from "@/src/modules/execution-pool";

const NOW = 1_800_000_000_000;

function makePipeline(overrides: Partial<HandoffPipelineRecord> = {}): HandoffPipelineRecord {
  return {
    pipelineId: "hp_v190_invented",
    runId: "run_v190_invented",
    projectId: "proj_invented",
    environmentId: "env_invented",
    workspaceRoot: "/workspace/invented-run",
    hostId: "host_invented",
    parentThreadId: "thr_parent_invented",
    routeKind: "feature",
    workType: "backend",
    title: "Invented evidence handoff",
    goal: "Keep merge judge evidence available without idle human stops.",
    qualityLoopMode: "blockers-only",
    maxFixRounds: 4,
    coderFixAttempts: 2,
    fixerEscalationAttempts: 2,
    autoEscalateFailures: 2,
    maxParallelWorkers: 3,
    pilotFirstRequired: false,
    parallelResearchEnabled: false,
    allowGreenAutoAdvance: true,
    stage: "merge_judge",
    status: "running",
    fixRound: 1,
    currentWaveIndex: 0,
    waveTasks: [],
    error: null,
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: null,
    ...overrides,
  };
}

function makeStageThread(overrides: Partial<HandoffStageThreadRecord> = {}): HandoffStageThreadRecord {
  const stageKey = overrides.stageKey ?? "review_fanout:r0:code-critic";
  return {
    stageThreadId: "hst_" + stageKey,
    pipelineId: "hp_v190_invented",
    stage: "review_fanout",
    stageKey,
    threadId: "thr_" + stageKey,
    role: "critic",
    modelRole: "code-critic",
    providerId: "invented-provider",
    model: "invented-model",
    waveIndex: null,
    nodeId: null,
    status: "completed",
    verdict: "pass",
    mergeLane: null,
    summary: "Invented report.",
    blockers: [],
    waveTasks: [],
    error: null,
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: NOW + 1,
    ...overrides,
  };
}

function evidenceBlockOf(prompt: string): string {
  const start = prompt.indexOf("Latest-round evidence");
  expect(start).toBeGreaterThanOrEqual(0);
  const end = prompt.indexOf("</handoff_context>", start);
  expect(end).toBeGreaterThan(start);
  return prompt.slice(start, end);
}

describe("v1.9.0 merge judge latest-round evidence block", () => {
  it("keeps Stage-0 exit lines and every critic verdict available despite a long manifest and truncated context", () => {
    const longManifest = [
      "Changed files manifest: 180 files",
      ...Array.from({ length: 180 }, (_, index) => "src/invented/file-" + String(index) + ".ts (+10/-2)"),
    ].join("\n");
    const stage0Summary = [
      longManifest,
      "STAGE0 cwd=/workspace/invented-run commit=abc123def456 source=environment-worktree",
      "STAGE0 check=typecheck cmd=npm run typecheck exit=0 durationMs=1201",
      "STAGE0 check=lint cmd=npm run lint exit=0 durationMs=1302",
      "STAGE0 check=test cmd=npm test exit=timeout durationMs=60000 rerun=0",
      "STAGE0 check=build cmd=npm run build exit=1 durationMs=2403",
    ].join("\n");
    const critics = [
      makeStageThread({
        stageKey: "review_fanout:r1:spec-critic",
        modelRole: "spec-critic",
        verdict: "pass",
        summary: "SPEC_CRITIC_R1_REPORT",
        createdAt: NOW + 110,
      }),
      makeStageThread({
        stageKey: "review_fanout:r1:code-critic",
        modelRole: "code-critic",
        verdict: "fail",
        blockers: ["src/invented.ts:12 missing regression assertion"],
        summary: "CODE_CRITIC_R1_REPORT",
        createdAt: NOW + 111,
      }),
      makeStageThread({
        stageKey: "review_fanout:r1:security-critic",
        modelRole: "security-critic",
        verdict: "blocked",
        blockers: ["security evidence incomplete for invented auth branch"],
        summary: "SECURITY_CRITIC_R1_REPORT",
        createdAt: NOW + 112,
      }),
    ];
    const prompt = buildHierarchicalStagePrompt("merge_judge", makePipeline(), {
      projectContextSummary: "invented long passport context " + "x".repeat(20000),
      // The passport is shortened on its own for a judge, so only another long background still gets cut.
      stage0Summary: longManifest.repeat(5),
      upstreamStageThreads: [
        makeStageThread({
          stage: "stage0_verify",
          stageKey: "stage0_verify:r1",
          role: "host",
          modelRole: "stage0-zero-llm",
          providerId: null,
          model: null,
          summary: stage0Summary,
          createdAt: NOW + 100,
        }),
        ...critics,
        makeStageThread({
          stage: "wave_exec",
          stageKey: "wave_exec:w0:evidence-worker",
          role: "code-worker",
          modelRole: "code-worker",
          nodeId: "evidence-worker",
          waveIndex: 0,
          summary: "Implemented the invented slice.\nVerification: npm run typecheck exit=0",
          createdAt: NOW + 80,
        }),
        makeStageThread({
          stage: "fixer",
          stageKey: "fixer:r1",
          role: "code-worker",
          modelRole: "fixer",
          summary: "Fixed the cited invented blocker.\nVerification: npx vitest run tests/invented.test.ts exit=0",
          createdAt: NOW + 105,
        }),
      ],
    });

    const evidence = evidenceBlockOf(prompt);
    const cut = prompt.search(/\[background shortened to \d+ characters/);
    expect(cut).toBeGreaterThan(0);
    expect(cut).toBeLessThan(prompt.indexOf("Latest-round evidence"));
    expect(evidence).toContain("STAGE0 cwd=/workspace/invented-run commit=abc123def456 source=environment-worktree");
    expect(evidence).toContain("STAGE0 check=typecheck cmd=npm run typecheck exit=0 durationMs=1201");
    expect(evidence).toContain("STAGE0 check=lint cmd=npm run lint exit=0 durationMs=1302");
    expect(evidence).toContain("STAGE0 check=test cmd=npm test exit=timeout durationMs=60000 rerun=0");
    expect(evidence).toContain("STAGE0 check=build cmd=npm run build exit=1 durationMs=2403");
    expect(evidence).toMatch(/stageKey=review_fanout:r1:spec-critic[\s\S]*?verdict=pass/);
    expect(evidence).toMatch(/stageKey=review_fanout:r1:code-critic[\s\S]*?verdict=fail/);
    expect(evidence).toMatch(/stageKey=review_fanout:r1:security-critic[\s\S]*?verdict=blocked/);
    expect(evidence).toContain("src/invented.ts:12 missing regression assertion");
    expect(evidence).toContain("security evidence incomplete for invented auth branch");
    expect(evidence).toContain("SPEC_CRITIC_R1_REPORT");
    expect(evidence).toContain("Verification: npx vitest run tests/invented.test.ts exit=0");
    expect(evidence).toContain("Verification: npm run typecheck exit=0");
  });

  it("selects the newest review round by createdAt and accepts closing-round c keys", () => {
    const prompt = buildHierarchicalStagePrompt("merge_judge", makePipeline({ fixRound: 0 }), {
      upstreamStageThreads: [
        makeStageThread({
          stageKey: "review_fanout:r9:code-critic",
          summary: "OLD_R9_CRITIC_MARKER",
          createdAt: NOW + 100,
        }),
        makeStageThread({
          stageKey: "review_fanout:c1:code-critic",
          summary: "CLOSING_C1_CODE_MARKER",
          createdAt: NOW + 200,
        }),
        makeStageThread({
          stageKey: "review_fanout:c1:spec-critic",
          modelRole: "spec-critic",
          summary: "CLOSING_C1_SPEC_MARKER",
          createdAt: NOW + 201,
        }),
        makeStageThread({
          stage: "stage0_verify",
          stageKey: "stage0_verify:c1",
          role: "host",
          modelRole: "stage0-zero-llm",
          providerId: null,
          model: null,
          summary: "STAGE0 cwd=/workspace/invented-run commit=closing123 source=environment-worktree\nSTAGE0 check=test cmd=npm test exit=0 durationMs=1500",
          createdAt: NOW + 190,
        }),
        makeStageThread({
          stage: "fixer",
          stageKey: "fixer:c1",
          role: "code-worker",
          modelRole: "fixer",
          summary: "Closing fix complete.\nVerification: npm test exit=0",
          createdAt: NOW + 195,
        }),
      ],
    });

    const evidence = evidenceBlockOf(prompt);
    expect(evidence).toContain("Selected latest review round: c1");
    expect(evidence).toContain("CLOSING_C1_CODE_MARKER");
    expect(evidence).toContain("CLOSING_C1_SPEC_MARKER");
    expect(evidence).not.toContain("OLD_R9_CRITIC_MARKER");
    expect(evidence).toContain("stageKey=stage0_verify:c1");
    expect(evidence).toContain("stageKey=fixer:c1");
  });

  it("keeps the complete worker report when it fits the shared budget", () => {
    const summary = "detail ".repeat(150) + "last verification marker";
    const prompt = buildHierarchicalStagePrompt("merge_judge", makePipeline(), {
      upstreamStageThreads: [makeStageThread({
        stage: "wave_exec", stageKey: "wave_exec:w0:item", nodeId: "item", waveIndex: 0, summary,
      })],
    });
    expect(evidenceBlockOf(prompt)).toContain(summary);
  });

  it("stays within its own cap and names omitted lower-priority report bodies explicitly", () => {
    const workers = Array.from({ length: 6 }, (_, index) =>
      makeStageThread({
        stage: "wave_exec",
        stageKey: "wave_exec:w0:worker-" + String(index),
        role: "code-worker",
        modelRole: "code-worker",
        nodeId: "worker-" + String(index),
        waveIndex: 0,
        summary: index === 0
          ? "Worker 0 short report.\nVerification: npm run typecheck exit=0"
          : "Worker " + String(index) + " report.\nVerification: npm run typecheck exit=0\n" + "detail ".repeat(500),
        createdAt: NOW + index,
      }),
    );
    const critics = ["spec-critic", "code-critic", "security-critic"].map((kind, index) =>
      makeStageThread({
        stageKey: "review_fanout:r0:" + kind,
        modelRole: kind,
        summary: "Critic report " + kind + "\n" + "analysis ".repeat(500),
        createdAt: NOW + 100 + index,
      }),
    );
    const prompt = buildHierarchicalStagePrompt("merge_judge", makePipeline({ fixRound: 0 }), {
      upstreamStageThreads: [
        makeStageThread({
          stage: "stage0_verify",
          stageKey: "stage0_verify:r0",
          role: "host",
          modelRole: "stage0-zero-llm",
          providerId: null,
          model: null,
          summary: "STAGE0 cwd=/workspace/invented-run commit=cap123 source=environment-worktree\nSTAGE0 check=test cmd=npm test exit=0 durationMs=1000",
          createdAt: NOW + 90,
        }),
        ...workers,
        ...critics,
      ],
    });

    const evidence = evidenceBlockOf(prompt);
    expect(evidence.length).toBeLessThanOrEqual(MERGE_JUDGE_EVIDENCE_CHAR_BUDGET);
    expect(evidence).toContain("Evidence omissions:");
    expect(evidence).not.toContain("Evidence omissions: none");
    for (let index = 0; index < 6; index += 1) {
      expect(evidence).toContain("stageKey=wave_exec:w0:worker-" + String(index));
      expect(evidence).toContain("Worker " + String(index) + (index === 0 ? " short report." : " report."));
    }
    expect(evidence).toMatch(
      /stageKey=wave_exec:w0:worker-5[\s\S]*?\[shortened by \d+ chars for the evidence budget\]/,
    );
    expect(evidence).toContain("shortened from");
    expect(evidence.match(/\[shortened by \d+ chars for the evidence budget\]/g)).toHaveLength(8);
    expect(evidence).not.toContain("omitted 2 older wave_exec report(s); kept latest 4");
    expect(evidence).toContain("STAGE0 check=test cmd=npm test exit=0 durationMs=1000");
    expect(evidence).toContain("stageKey=review_fanout:r0:security-critic");
  });

  it("states missing Stage-0, critic, and worker evidence explicitly instead of dropping it silently", () => {
    const prompt = buildHierarchicalStagePrompt("merge_judge", makePipeline(), {});
    const evidence = evidenceBlockOf(prompt);

    expect(evidence).toContain("STAGE0_SOURCE_MISSING");
    expect(evidence).toContain("STAGE0_EVIDENCE_MISSING");
    expect(evidence).toContain("CRITIC_EVIDENCE_MISSING");
    expect(evidence).toContain("WORKER_FIXER_EVIDENCE_MISSING");
    expect(evidence).toContain("Evidence omissions:");
    expect(evidence).not.toContain("Evidence omissions: none");
  });

  it("uses the newest Stage-0 failure even when the latest critics belong to an earlier round", () => {
    const prompt = buildHierarchicalStagePrompt("merge_judge", makePipeline({ fixRound: 1 }), {
      upstreamStageThreads: [
        makeStageThread({
          stage: "stage0_verify",
          stageKey: "stage0_verify:r0",
          role: "host",
          modelRole: "stage0-zero-llm",
          providerId: null,
          model: null,
          summary: "STAGE0 cwd=/workspace/invented-run commit=oldsuccess source=environment-worktree\nSTAGE0 check=test cmd=npm test exit=0 durationMs=900",
          createdAt: NOW + 90,
        }),
        makeStageThread({
          stageKey: "review_fanout:r0:code-critic",
          summary: "OLD_ROUND_CRITIC_MARKER",
          createdAt: NOW + 100,
        }),
        makeStageThread({
          stage: "stage0_verify",
          stageKey: "stage0_verify:r1",
          role: "host",
          modelRole: "stage0-zero-llm",
          providerId: null,
          model: null,
          verdict: "fail",
          summary: "STAGE0 cwd=/workspace/invented-run commit=newfailure source=environment-worktree\nSTAGE0 check=test cmd=npm test exit=1 durationMs=1100",
          createdAt: NOW + 120,
        }),
      ],
    });

    const evidence = evidenceBlockOf(prompt);
    expect(evidence).toContain("stageKey=stage0_verify:r1");
    expect(evidence).toContain("STAGE0_ROUND_MISMATCH");
    expect(evidence).toContain("STAGE0 check=test cmd=npm test exit=1 durationMs=1100");
    expect(evidence).not.toContain("STAGE0 check=test cmd=npm test exit=0 durationMs=900");
  });

  it("keeps the newest fixer report even when it belongs to a later round than the selected critics", () => {
    const prompt = buildHierarchicalStagePrompt("merge_judge", makePipeline({ fixRound: 2 }), {
      upstreamStageThreads: [
        makeStageThread({
          stageKey: "review_fanout:r1:code-critic",
          summary: "R1_CRITIC_MARKER",
          verdict: "fail",
          blockers: ["invented r1 defect"],
          createdAt: NOW + 100,
        }),
        makeStageThread({
          stage: "fixer",
          stageKey: "fixer:r1",
          role: "code-worker",
          modelRole: "fixer",
          summary: "R1_FIXER_MARKER\nVerification: npm test exit=0",
          createdAt: NOW + 110,
        }),
        makeStageThread({
          stage: "fixer",
          stageKey: "fixer:r2",
          role: "code-worker",
          modelRole: "fixer",
          summary: "R2_FIXER_MARKER\nVerification: npx vitest run tests/invented-r2.test.ts exit=0",
          createdAt: NOW + 120,
        }),
        makeStageThread({
          stage: "stage0_verify",
          stageKey: "stage0_verify:r2",
          role: "host",
          modelRole: "stage0-zero-llm",
          providerId: null,
          model: null,
          verdict: "fail",
          summary: "STAGE0 cwd=/workspace/invented-run commit=r2failure source=environment-worktree\nSTAGE0 check=test cmd=npm test exit=1 durationMs=1100",
          createdAt: NOW + 130,
        }),
      ],
    });

    const evidence = evidenceBlockOf(prompt);
    expect(evidence).toContain("stageKey=fixer:r1");
    expect(evidence).toContain("stageKey=fixer:r2");
    expect(evidence).toContain("R2_FIXER_MARKER");
    expect(evidence).toContain("npx vitest run tests/invented-r2.test.ts exit=0");
  });

  it("keeps closing open items ahead of a maximum-size goal and long passport context", () => {
    const blocker = "src/invented.ts:44 rerun the exact invented integration check and record its exit code";
    const prompt = buildHierarchicalStagePrompt("fixer", makePipeline({
      closingRound: 1,
      goal: "Invented maximum-size goal\n" + "g".repeat(11950),
    }), {
      blockers: [blocker],
      projectContextSummary: "Invented passport\n" + "p".repeat(2400),
    });

    expect(prompt).toContain("Known blockers:");
    expect(prompt).toContain(blocker);
    expect(prompt.indexOf(blocker)).toBeLessThan(prompt.indexOf("Goal:"));
  });
});

describe("v1.9.0 merge judge omission line names every cut report", () => {
  function promptForWorkers(nodeIds: readonly string[]): string {
    return buildHierarchicalStagePrompt("merge_judge", makePipeline({ fixRound: 0 }), {
      upstreamStageThreads: nodeIds.map((nodeId, index) => makeStageThread({
        stage: "wave_exec",
        stageKey: "wave_exec:w0:" + nodeId,
        role: "code-worker",
        modelRole: "code-worker",
        nodeId,
        waveIndex: 0,
        summary: "Invented report.\nVerification: npm run typecheck exit=0\n" + "detail ".repeat(500),
        createdAt: NOW + index,
      })),
    });
  }

  function omissionLineOf(evidence: string): string {
    const line = evidence.split("\n").find((candidate) => candidate.startsWith("Evidence omissions:"));
    expect(line).toBeDefined();
    return line!;
  }

  /** A report is whole only when its complete body is in the block. */
  function cutOrDropped(evidence: string, nodeIds: readonly string[]): string[] {
    const whole = "detail ".repeat(500).trim();
    return nodeIds.filter((nodeId) => {
      const start = evidence.indexOf("stageKey=wave_exec:w0:" + nodeId + " ");
      if (start < 0) {
        return true;
      }
      const next = evidence.indexOf("\n- stageKey=", start + 1);
      return !evidence.slice(start, next < 0 ? undefined : next).includes(whole);
    });
  }

  it.each([
    { count: 6, padding: "", cap: MERGE_JUDGE_EVIDENCE_CHAR_BUDGET, lineCap: 420 },
    { count: 20, padding: "", cap: MERGE_JUDGE_EVIDENCE_HARD_CAP, lineCap: 4000 },
    { count: 20, padding: "-" + "n".repeat(150), cap: MERGE_JUDGE_EVIDENCE_HARD_CAP, lineCap: 4000 },
  ])("names all $count long reports within the budget (padding $padding.length)", ({ count, padding, cap, lineCap }) => {
    const nodeIds = Array.from({ length: count }, (_, index) => "slice-" + String(index).padStart(2, "0") + padding);
    const evidence = evidenceBlockOf(promptForWorkers(nodeIds));
    const omissionLine = omissionLineOf(evidence);
    const cut = cutOrDropped(evidence, nodeIds);

    expect(cut).toHaveLength(count);
    expect(cut.filter((nodeId) => !omissionLine.includes(nodeId))).toEqual([]);
    expect(omissionLine.length).toBeLessThanOrEqual(lineCap);
    expect(evidence.length).toBeLessThanOrEqual(cap);
  });

  it("keeps abbreviated names distinct when full names cannot fit the bounded line", () => {
    const nodeIds = Array.from(
      { length: 60 },
      (_, index) => "invented-shared-prefix-" + "p".repeat(100) + "-" + String(index).padStart(2, "0") + "-tail",
    );
    const evidence = evidenceBlockOf(promptForWorkers(nodeIds));
    const omissionLine = omissionLineOf(evidence);
    const names = omissionLine.slice(omissionLine.indexOf("reports cut or dropped: ")).split(": ").slice(1).join(": ").split(", ");

    expect(names).toHaveLength(60);
    expect(new Set(names).size).toBe(60);
    for (let index = 0; index < 60; index += 1) {
      expect(names.filter((name) => name.endsWith("-" + String(index).padStart(2, "0") + "-tail"))).toHaveLength(1);
    }
    expect(omissionLine.length).toBeLessThanOrEqual(4000);
    expect(evidence.length).toBeLessThanOrEqual(MERGE_JUDGE_EVIDENCE_HARD_CAP);
  });

  it("keeps names distinct when they differ in the middle and share their endings", () => {
    const middles = Array.from({ length: 18 }, (_, index) => "m" + String(index).padStart(2, "0"));
    const endings = ["alpha", "omega"];
    const nodeIds = middles.flatMap((middle) => endings.map((ending) =>
      "invented-" + "p".repeat(60) + "-" + middle + "-" + "s".repeat(60) + "-" + ending));
    const omissionLine = omissionLineOf(evidenceBlockOf(promptForWorkers(nodeIds)));
    const names = omissionLine.slice(omissionLine.indexOf("reports cut or dropped: ")).split(": ").slice(1).join(": ").split(", ");

    expect(new Set(names).size).toBe(36);
    for (const middle of middles) {
      for (const ending of endings) {
        expect(names.filter((name) => name.includes(middle) && name.endsWith(ending))).toHaveLength(1);
      }
    }
    expect(omissionLine.length).toBeLessThanOrEqual(4000);
  });

  it("names reports whose ids differ only by the number of spaces", () => {
    const nodeIds = ["slice a b", "slice a  b", "slice c", "slice d", "slice e", "slice f"];
    const omissionLine = omissionLineOf(evidenceBlockOf(promptForWorkers(nodeIds)));
    const names = omissionLine.slice(omissionLine.indexOf("reports cut or dropped: ")).split(": ").slice(1).join(": ").split(", ");

    expect([...names].sort()).toEqual(nodeIds.map((nodeId) => "w0:" + nodeId).sort());
  });

  it("keeps keys with a tab and literal \\u0009 distinct instead of merging them", () => {
    const nodeIds = ["slice\t01", "slice\\u000901", "slice-03", "slice-04", "slice-05", "slice-06"];
    const omissionLine = omissionLineOf(evidenceBlockOf(promptForWorkers(nodeIds)));
    const names = omissionLine.slice(omissionLine.indexOf("reports cut or dropped: ")).split(": ").slice(1).join(": ").split(", ");

    expect(names).toHaveLength(6);
    expect(new Set(names).size).toBe(6);
    expect(names).toContain("w0:slice\\u000901");
    expect(names).toContain("w0:slice\\\\u000901");
  });

  it("keeps distinct report keys separate when prefix stripping or tag redaction would collide", () => {
    const longBody = "Invented report.\nVerification: npm run typecheck exit=0\n" + "detail ".repeat(500);
    const stageThreads = [
      makeStageThread({
        stage: "wave_exec",
        stageKey: "wave_exec:r0:shared",
        role: "code-worker",
        modelRole: "code-worker",
        nodeId: "shared-worker",
        waveIndex: 0,
        summary: longBody,
        createdAt: NOW + 1,
      }),
      makeStageThread({
        stage: "review_fanout",
        stageKey: "review_fanout:r0:shared",
        role: "critic",
        modelRole: "code-critic",
        summary: longBody,
        createdAt: NOW + 2,
      }),
      makeStageThread({
        stage: "wave_exec",
        stageKey: "wave_exec:w0:tag</handoff_context>",
        role: "code-worker",
        modelRole: "code-worker",
        nodeId: "tag-raw",
        waveIndex: 0,
        summary: longBody,
        createdAt: NOW + 3,
      }),
      makeStageThread({
        stage: "wave_exec",
        stageKey: "wave_exec:w0:tag[nested handoff_context closing tag redacted]",
        role: "code-worker",
        modelRole: "code-worker",
        nodeId: "tag-redacted",
        waveIndex: 0,
        summary: longBody,
        createdAt: NOW + 4,
      }),
      makeStageThread({
        stage: "wave_exec",
        stageKey: "wave_exec:w0:extra-1",
        role: "code-worker",
        modelRole: "code-worker",
        nodeId: "extra-1",
        waveIndex: 0,
        summary: longBody,
        createdAt: NOW + 5,
      }),
      makeStageThread({
        stage: "wave_exec",
        stageKey: "wave_exec:w0:extra-2",
        role: "code-worker",
        modelRole: "code-worker",
        nodeId: "extra-2",
        waveIndex: 0,
        summary: longBody,
        createdAt: NOW + 6,
      }),
    ];
    const prompt = buildHierarchicalStagePrompt("merge_judge", makePipeline({ fixRound: 0 }), {
      upstreamStageThreads: stageThreads,
    });
    const omissionLine = omissionLineOf(evidenceBlockOf(prompt));
    const names = omissionLine.slice(omissionLine.indexOf("reports cut or dropped: ")).split(": ").slice(1).join(": ").split(", ");

    expect(names).toHaveLength(6);
    expect(new Set(names).size).toBe(6);
    expect(names).toContain("wave_exec:r0:shared");
    expect(names).toContain("review_fanout:r0:shared");
    expect(omissionLine.length).toBeLessThanOrEqual(4000);
  });
});
