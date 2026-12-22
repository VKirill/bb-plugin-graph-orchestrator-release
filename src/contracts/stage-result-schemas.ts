import { z } from "zod";
import {
  handoffMergeLaneSchema,
  handoffStageSchema,
  handoffVerdictStatusSchema,
  handoffWaveTaskSchema,
} from "./handoff-schemas";

/** The only tool of the orchestrator an agent of a run gets. */
export const STAGE_RESULT_TOOL_NAME = "graph_orchestrator_submit_result";

/** Stands in `openTasks` for a problem that belongs to no single task. */
export const WHOLE_CHANGE = "whole_change";

/**
 * What an agent of a run hands in at the end. Fields instead of lines in its text: a wrong form comes
 * back to the agent with the reason while it still works, and nothing has to be guessed from wording.
 */
export const stageResultInputSchema = z.strictObject({
  status: handoffVerdictStatusSchema.describe(
    "pass: your task is done, or you found nothing that holds the run. fail: something must be repaired. blocked: you cannot finish without something from outside",
  ),
  summary: z.string().trim().min(1).max(4000).describe("One or two sentences with the evidence"),
  blockers: z.array(z.string().trim().min(1).max(4000)).max(60).default([]).describe(
    "One entry per problem that holds the run, with its number when it has one and file:line. Empty when status is pass; remarks that hold nothing belong into your text",
  ),
  openTasks: z.array(z.string().trim().min(1).max(160)).max(200).optional().describe(
    "Only a reviewer with blockers in a plan of several tasks: the nodeId of every task a blocker belongs to, or " + WHOLE_CHANGE +
      " when one belongs to no single task. A task that is not named counts as accepted",
  ),
  lane: handoffMergeLaneSchema.optional().describe("Only the merge judge: green, yellow or red"),
  stopReason: z.enum(["none", "no_progress", "owner_input", "no_go"]).optional().describe(
    "owner_input: only the owner can supply something. no_go: going on would break a limit of the goal. no_progress: repairs no longer help. Otherwise none",
  ),
  ownerNeed: z.string().trim().max(1000).optional().describe("With owner_input or no_go: one plain sentence naming exactly what is needed"),
  waveTasks: z.array(handoffWaveTaskSchema).max(200).optional().describe("Only the architect: the tasks of the plan"),
  why: z.string().trim().max(600).optional().describe(
    "Only when you had a real choice: what you chose, what you decided against and the reason, in one or two sentences. It is kept with the code for later readers",
  ),
  decisionRecord: z.strictObject({
    state: z.enum(["not_needed", "recorded", "missing"]),
    reason: z.string().trim().min(1).max(300),
  }).optional().describe(
    "Only the reviewer who checks the goal: whether this change needs a record in the project's decision folder, with the reason or the path of the record",
  ),
  friction: z.array(z.string().trim().min(1).max(300)).max(10).optional().describe("Repeated trouble with tools or checks that is worth automating"),
});
export type StageResult = z.infer<typeof stageResultInputSchema>;
export type StageResultInput = z.input<typeof stageResultInputSchema>;

export const stageResultOutputSchema = z.strictObject({
  ok: z.boolean(),
  stage: handoffStageSchema.optional(),
  message: z.string().min(1),
});
export type StageResultOutput = z.infer<typeof stageResultOutputSchema>;
