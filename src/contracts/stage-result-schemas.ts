import { z } from "zod";
import { MOST_POINTS_OF_A_TASK, MOST_TASKS } from "./limits";
import {
  handoffMergeLaneSchema,
  handoffStageSchema,
  handoffVerdictStatusSchema,
  plannedWaveTaskSchema,
} from "./handoff-schemas";

/** The only tool of the orchestrator an agent of a run gets. */
export const STAGE_RESULT_TOOL_NAME = "graph_orchestrator_submit_result";

/** Stands in `task` for a finding that belongs to no single task. */
export const WHOLE_CHANGE = "whole_change";

/** What a finding does to somebody. The reviewer names it, the program decides from it what holds the run. */
export const FINDING_EFFECTS = [
  "ordinary_use", "breaks_existing", "goal_point_missing", "data_loss", "secret_or_access", "rare_case", "outside_change",
] as const;
export type FindingEffect = (typeof FINDING_EFFECTS)[number];

export const FINDING_EFFECT_MEANINGS: Record<FindingEffect, string> = {
  ordinary_use: "somebody meets it when using this change in the ordinary way",
  breaks_existing: "something that worked before no longer does in ordinary use",
  goal_point_missing: "a promised result is missing or a prohibition is broken",
  data_loss: "work or data is lost",
  secret_or_access: "a secret leaks or access opens",
  rare_case: "wrong, but only for a spelling, input or state nobody meets in ordinary use, or only a test is missing",
  outside_change: "this change neither made nor touched it",
};

/** The most characters of each free text of a form. A longer one is cut at a whole sentence, not refused. */
export const STAGE_TEXT_LIMITS = {
  summary: 4000, problem: 2500, scenario: 1200, ownerNeed: 1000, why: 2000, proof: 2000, reproduction: 2000, how: 2000, whyNotEarlier: 1000,
} as const;

const atMost = (limit: number): string => " At most " + String(limit) + " characters.";

export const reviewFindingSchema = z.strictObject({
  number: z.string().regex(/^[FCA][1-9]\d*$/).optional().describe("The number of the listed finding this one continues, for example F2, or A17 when the owner accepted it in an earlier run. Leave it out for a new one"),
  problem: z.string().trim().min(1).max(STAGE_TEXT_LIMITS.problem).describe("file:line and what is wrong there." + atMost(STAGE_TEXT_LIMITS.problem)),
  scenario: z.string().trim().min(1).max(STAGE_TEXT_LIMITS.scenario).describe("Who does what, and what happens then." + atMost(STAGE_TEXT_LIMITS.scenario)),
  effect: z.enum(FINDING_EFFECTS).describe(
    "What the scenario proves. " + FINDING_EFFECTS.map((effect) => effect + ": " + FINDING_EFFECT_MEANINGS[effect]).join(". "),
  ),
  task: z.string().trim().min(1).max(160).optional().describe(
    "In a plan of several tasks: the nodeId of the task it belongs to, or " + WHOLE_CHANGE + " when it belongs to no single one. A task no finding names counts as accepted",
  ),
});
export type ReviewFinding = z.infer<typeof reviewFindingSchema>;

/**
 * Raised when a form asks for more than before. BB shows a chat the form it began with, so an agent that was at work
 * during an update is asked for no field it cannot see.
 */
export const STAGE_FORM_VERSION = 1;

export const POINT_ANSWERS = ["met", "missing", "not_shown"] as const;

export const pointAnswerSchema = z.strictObject({
  number: z.string().trim().min(1).max(170).describe("The number of the point, for example K1.2"),
  answer: z.enum(POINT_ANSWERS).describe("not_shown: nobody could show it here, for example without access. It holds nothing, the owner is told"),
  proof: z.string().trim().min(1).max(STAGE_TEXT_LIMITS.proof).describe("The command and its exit code, file:line, or what you saw; with not_shown the reason." + atMost(STAGE_TEXT_LIMITS.proof)),
});
export type PointAnswer = z.infer<typeof pointAnswerSchema>;

export const reproductionSchema = z.strictObject({
  result: z.enum(["shown", "not_shown", "no_check"]).describe(
    "shown: the check failed before the change and passes after it. not_shown: it passed before the change already. no_check: nothing you can run or look at here shows the fault",
  ),
  check: z.string().trim().max(STAGE_TEXT_LIMITS.reproduction).optional().describe("The smallest check that shows the fault as its user meets it: a command, a search or steps by hand." + atMost(STAGE_TEXT_LIMITS.reproduction)),
  before: z.string().trim().max(STAGE_TEXT_LIMITS.reproduction).optional().describe("What it gave before the change, with the exit code." + atMost(STAGE_TEXT_LIMITS.reproduction)),
  after: z.string().trim().max(STAGE_TEXT_LIMITS.reproduction).optional().describe("What the same check gave after the change." + atMost(STAGE_TEXT_LIMITS.reproduction)),
  instead: z.string().trim().max(STAGE_TEXT_LIMITS.reproduction).optional().describe("With no_check: why there is none, and what you saw instead." + atMost(STAGE_TEXT_LIMITS.reproduction)),
});
export type Reproduction = z.infer<typeof reproductionSchema>;

/** Where a defect could have been stopped, the earliest place first. */
export const PREVENTION_STAGES = ["structure", "check", "rule"] as const;
export type PreventionStage = (typeof PREVENTION_STAGES)[number];

export const preventionSchema = z.strictObject({
  stage: z.enum(PREVENTION_STAGES).describe(
    "The earliest one that works. structure: architecture, a data structure or a type makes the mistake impossible. " +
      "check: an automatic test, a static check or validation up front catches it. rule: only a written rule for agents is left",
  ),
  how: z.string().trim().min(1).max(STAGE_TEXT_LIMITS.how).describe("The root cause, and what now prevents this type of mistake, with file:line when it is in this change." + atMost(STAGE_TEXT_LIMITS.how)),
  /** Models leave it empty with structure, where nothing is earlier. */
  whyNotEarlier: z.string().trim().max(STAGE_TEXT_LIMITS.whyNotEarlier).optional().describe("With check or rule: why no earlier stage works here." + atMost(STAGE_TEXT_LIMITS.whyNotEarlier)),
});
export type Prevention = z.infer<typeof preventionSchema>;

/**
 * What an agent of a run hands in at the end. Fields instead of lines in its text: a wrong form comes
 * back to the agent with the reason while it still works, and nothing has to be guessed from wording.
 */
export const stageResultInputSchema = z.strictObject({
  status: handoffVerdictStatusSchema.describe(
    "pass: your task is done, or you found nothing that holds the run. fail: something must be repaired. blocked: you cannot finish without something from outside",
  ),
  summary: z.string().trim().min(1).max(STAGE_TEXT_LIMITS.summary).describe("One or two sentences with the evidence." + atMost(STAGE_TEXT_LIMITS.summary)),
  blockers: z.array(z.string().trim().min(1).max(4000)).max(60).default([]).describe(
    "One entry per problem that holds the run, with its number when it has one and file:line. Empty when status is pass; remarks that hold nothing belong into your text",
  ),
  findings: z.array(reviewFindingSchema).max(60).optional().describe(
    "Only a reviewer: one entry per problem, also those that hold nothing. Empty when you found none",
  ),
  /** Only in forms handed in before v1.15; still read, so that a run which was under way keeps its record. */
  openTasks: z.array(z.string().trim().min(1).max(160)).max(200).optional(),
  lane: handoffMergeLaneSchema.optional().describe("Only the merge judge: green, yellow or red"),
  stopReason: z.enum(["none", "no_progress", "owner_input", "no_go"]).optional().describe(
    "owner_input: only the owner can supply something. no_go: going on would break a limit of the goal. no_progress: repairs no longer help. Otherwise none",
  ),
  ownerNeed: z.string().trim().max(STAGE_TEXT_LIMITS.ownerNeed).optional().describe("With owner_input or no_go: one plain sentence naming exactly what is needed." + atMost(STAGE_TEXT_LIMITS.ownerNeed)),
  waveTasks: z.array(plannedWaveTaskSchema).max(MOST_TASKS).optional().describe("Only the architect: the tasks of the plan"),
  why: z.string().trim().max(STAGE_TEXT_LIMITS.why).optional().describe(
    "Only when you had a real choice: what you chose, what you decided against and the reason, in one or two sentences. It is kept with the code for later readers." + atMost(STAGE_TEXT_LIMITS.why),
  ),
  points: z.array(pointAnswerSchema).max(MOST_TASKS * MOST_POINTS_OF_A_TASK).optional().describe(
    "One entry for each numbered point that must be true at the end, when your instructions ask for them",
  ),
  reproduction: reproductionSchema.optional().describe(
    "Only when your task repairs something that does not work: the proof that the fault was there and is gone. Fields: result, check, before, after, instead; each text at most " +
      String(STAGE_TEXT_LIMITS.reproduction) + " characters",
  ),
  prevention: preventionSchema.optional().describe(
    "Only a repair: how mistakes of this type are kept from happening again, at the earliest stage that works",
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
