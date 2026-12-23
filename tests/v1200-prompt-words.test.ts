import { expect, it } from "vitest";
import { handoffPipelineRecordSchema, type HandoffStage } from "@/src/contracts/handoff-schemas";
import { buildStagePrompt, type HandoffPromptContext } from "@/src/modules/execution-pool";

const task = { nodeId: "K1", title: "K1", prompt: "Do it", waveIndex: 0, ownsPaths: ["src/a.tsx"], dependsOn: [], doneWhen: ["It works"] };
const prompt = (stage: HandoffStage, context: HandoffPromptContext = {}, change: object = {}) => buildStagePrompt(stage, handoffPipelineRecordSchema.parse({
  pipelineId: "hp", runId: "run", projectId: "proj", environmentId: null, workspaceRoot: "/copy", hostId: "host", parentThreadId: null, routeKind: "feature",
  workType: "backend", title: "Invented run", goal: "Do it.", qualityLoopMode: "blockers-only", maxFixRounds: 4, autoEscalateFailures: 2, maxParallelWorkers: 3,
  pilotFirstRequired: false, allowGreenAutoAdvance: true, stage, status: "running", fixRound: 0, currentWaveIndex: 0, waveTasks: [task], error: null, createdAt: 1,
  updatedAt: 1, completedAt: null, routePlan: { version: 1, size: "normal", researchRays: [], reviewers: ["code-critic"], riskZones: [] }, ...change,
}), context);

it("says each of these to the one agent it is for", () => {
  expect(prompt("spec_architect")).toContain("a condition is no permission to bring it about");
  expect(prompt("review_fanout", { criticKind: "code-critic" })).toContain("compare what one real caller and one record saved before get then and now");
  expect(prompt("wave_exec", { task }, { workType: "frontend-design" })).toContain("Open only a copy you started here, and send, pay, delete or change nothing outside it");
  expect(prompt("wave_exec", { task })).not.toContain("Open only a copy");
  for (const repairs of [true, false]) expect(prompt("wave_exec", { task: { ...task, repairs } })).toContain("Where a real file of the project defines the behaviour, the check uses it");
});
