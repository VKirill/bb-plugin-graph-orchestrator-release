import { describe, expect, it } from "vitest";
import {
  handoffPipelineRecordSchema,
  handoffStageSchema,
  handoffTaskCardSchema,
  type HandoffPipelineRecord,
  type HandoffStage,
  type HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import { ROLE_POLICY_PROFILES, type OrchestratorRole } from "@/src/modules/core-bridge";
import {
  buildHierarchicalStagePrompt,
  cardProblems,
  cardsToWaveTasks,
  compactProjectContext,
  composeProjectContext,
  MAX_STAGE_PROMPT_CHARS,
} from "@/src/modules/execution-pool";

const RULE =
  "When a document disagrees with the code, trust the code and name the difference in your report; " +
  "the exception is a task that changes the code to match that document's decision.";

const base = handoffPipelineRecordSchema.parse({
  pipelineId: "hp-1130", runId: "run-1130", projectId: "proj-invented", environmentId: "env-copy",
  workspaceRoot: "/copies/run-1130", hostId: "host-invented", parentThreadId: null, routeKind: "fix", workType: "backend",
  title: "Invented run", goal: "Reach the invented goal.", qualityLoopMode: "blockers-only", maxFixRounds: 2,
  autoEscalateFailures: 2, maxParallelWorkers: 3, pilotFirstRequired: false, allowGreenAutoAdvance: true,
  stage: "review_fanout", status: "running", fixRound: 0, currentWaveIndex: 0, waveTasks: [], error: null,
  createdAt: 1, updatedAt: 1, completedAt: null,
});

/** Longer than any stage can carry, so the builder has to shorten it. */
const LONG_GOAL = "Goal start. " + "g".repeat(60_000) + " goal end.";

const ROLES = Object.keys(ROLE_POLICY_PROFILES) as OrchestratorRole[];
const STAGES: readonly HandoffStage[] = handoffStageSchema.options;

function pipelineWith(overrides: Partial<HandoffPipelineRecord>): HandoffPipelineRecord {
  return { ...base, ...overrides };
}

/** Everything a stage can be given at once, each part far over its own share. */
function crowdedContext(): Parameters<typeof buildHierarchicalStagePrompt>[2] {
  const record: HandoffStageThreadRecord = {
    stageThreadId: "st-invented", pipelineId: base.pipelineId, stage: "review_fanout", stageKey: "review_fanout:r0:0",
    threadId: "thread-invented", role: "critic", modelRole: "invented-model-role", providerId: null, model: null,
    waveIndex: 0, nodeId: "node-a", status: "completed", verdict: "fail", mergeLane: null, waveTasks: [],
    summary: "npm test exit 0. " + "s".repeat(5_000), blockers: ["b".repeat(900)], error: null,
    createdAt: 1, updatedAt: 1, completedAt: 1,
  };
  return {
    projectContextSummary: "p".repeat(20_000),
    stage0Summary: "STAGE0 check=test exit=0 " + "z".repeat(5_000),
    upstreamStageThreads: [record],
  };
}

function occurrences(text: string, part: string): number {
  return text.split(part).length - 1;
}

function roleBoundaryOf(prompt: string): string {
  return prompt.slice(prompt.indexOf("<role_boundary>"), prompt.indexOf("</role_boundary>"));
}

describe("the rule about documents and code", () => {
  it.each(STAGES)("is given to %s, with and without a role", (stage) => {
    for (const role of [undefined, ...ROLES]) {
      const prompt = buildHierarchicalStagePrompt(stage, base, role === undefined ? {} : { role });
      expect(occurrences(prompt, RULE)).toBe(1);
      expect(roleBoundaryOf(prompt)).toContain(RULE);
    }
  });

  it.each(STAGES)("stays once in role_boundary of %s when the goal is shortened, within the limit", (stage) => {
    const prompt = buildHierarchicalStagePrompt(stage, pipelineWith({ goal: LONG_GOAL }), {
      role: "critic", ...crowdedContext(),
    });
    expect(prompt).toContain("[goal shortened to its first ");
    expect(occurrences(prompt, RULE)).toBe(1);
    expect(roleBoundaryOf(prompt)).toContain(RULE);
    expect(prompt.length).toBeLessThanOrEqual(MAX_STAGE_PROMPT_CHARS);
  });

  it("shortens a 59-sibling map while keeping the assigned card and the standing rules whole", () => {
    const cards = Array.from({ length: 60 }, (_, index) => handoffTaskCardSchema.parse({
      id: `K${index + 1}`,
      result: `Result ${index + 1} `.padEnd(180, "r"),
      doneWhen: [{ text: "The result is visible." }],
      files: [1, 2, 3].map(n => `src/${index}/file-${n}-`.padEnd(117, "x") + ".ts"),
    }));
    expect(cardProblems(cards)).toEqual([]);
    const waveTasks = cardsToWaveTasks(cards);
    const task = waveTasks[0]!;
    const projectContextSummary = composeProjectContext({
      rules: [{ file: ".orchestrator/wiki/RULES.md", markdown: Array.from({ length: 25 }, (_, i) => `- Rule ${i} `.padEnd(99, "r")).join("\n") }],
      sections: [],
    })!;
    const prompt = buildHierarchicalStagePrompt("wave_exec", pipelineWith({ stage: "wave_exec", waveTasks }), {
      role: "code-worker", task, projectContextSummary,
    });

    expect(prompt.length).toBeLessThanOrEqual(MAX_STAGE_PROMPT_CHARS);
    expect(prompt).toContain(task.prompt);
    // A coder gets the beginning of the standing rules, in whole lines.
    expect(prompt).toContain(compactProjectContext(projectContextSummary));
    expect(prompt).toContain(waveTasks[1]!.title);
    expect(prompt).toContain("[background shortened");
    expect(occurrences(prompt, RULE)).toBe(1);
    expect(prompt.endsWith("</stage_mission>")).toBe(true);
  });
});
