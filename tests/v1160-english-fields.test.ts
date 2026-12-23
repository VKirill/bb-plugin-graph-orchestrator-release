import { describe, expect, it } from "vitest";
import { handoffPipelineRecordSchema, handoffStageSchema } from "@/src/contracts/handoff-schemas";
import { buildHierarchicalStagePrompt } from "@/src/modules/execution-pool";

const ENGLISH_FIELDS =
  "Write summary, blockers, findings, why, prevention and the reason of decisionRecord in English, whatever the language of the goal.";
const OWNER_NEED = "Write ownerNeed in the language of the goal, because the owner reads it.";
const CONTENT_TEXT = "This rule does not touch the text a content run delivers: that keeps its own language.";

const pipeline = handoffPipelineRecordSchema.parse({
  pipelineId: "hp-1160", runId: "run-1160", projectId: "proj-invented", environmentId: "env-copy",
  workspaceRoot: "/copies/run-1160", hostId: "host-invented", parentThreadId: null, routeKind: "feature",
  workType: "content-post", title: "Invented run", goal: "Напиши пост о выдуманном продукте.",
  qualityLoopMode: "blockers-only", maxFixRounds: 2, autoEscalateFailures: 2, maxParallelWorkers: 3,
  pilotFirstRequired: false, allowGreenAutoAdvance: true, stage: "content_draft", status: "running", fixRound: 0,
  currentWaveIndex: 0, waveTasks: [], error: null, createdAt: 1, updatedAt: 1, completedAt: null,
});

// Every stage is given the form, so each of them is checked.
describe.each(handoffStageSchema.options)("the language of what %s hands in", (stage) => {
  const prompt = buildHierarchicalStagePrompt(stage, pipeline);
  const times = (part: string) => prompt.split(part).length - 1;

  it("is English for the fields a run keeps, said once", () => {
    expect(times(ENGLISH_FIELDS)).toBe(1);
  });

  it("is the language of the goal for ownerNeed", () => {
    expect(times(OWNER_NEED)).toBe(1);
  });

  it("leaves the text of a content run alone", () => {
    expect(times(CONTENT_TEXT)).toBe(1);
  });
});
