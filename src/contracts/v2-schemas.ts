/**
 * The data of v2: a run of four steps (plan, code, one review, delivery), its stages and the lesson it may leave.
 * The records mirror the tables v2_runs, v2_stages and v2_lessons.
 */
import { z } from "zod";
import { holdsCredential, redactForOutside, shorten } from "@/src/shared/redaction";
import { MOST_FILES_OF_A_CARD, MOST_GOAL_CHARS, ownerWordsSchema } from "./limits";
import {
  reviewChangeSchema, runPullRequestSchema, runWorkspaceSchema, startRefSchema, uncommittedChangesModeSchema,
} from "./run-workspace-schemas";

export const MOST_SLICES = 3;
export const MOST_REVIEW_ROUNDS = 2;
export const MOST_LESSON_CHARS = 600;
/** Lessons the prompts of the coders get, and lessons the screens and the command line list. */
export const LESSONS_FOR_CODERS = 5;
export const MOST_LESSONS_LISTED = 50;

// The same fields cross the tool, SQLite and screen boundaries. Validate the original input
// before masking it, and keep the JSON Schema limits even when a replacement is longer.
function agentText(schema: z.ZodString): z.ZodString {
  const masked = schema.overwrite((value) => {
    const safe = redactForOutside(value);
    return schema.maxLength === null ? safe : shorten(safe, schema.maxLength);
  });
  return schema.description === undefined ? masked : masked.describe(schema.description);
}

const contextLine = agentText(z.string().min(1));
const contextField = (max: number) => agentText(z.string().trim().min(1).max(max));

const countSchema = z.number().int().nonnegative();
const timeSchema = z.number().int().nonnegative();
const idSchema = z.string().min(1).max(200);
const absolutePathSchema = z.string().min(1).max(4000);

/** Also written into the marker of a lesson, so it can never end an HTML comment. */
export const v2RunIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/);

export const v2RunStatusSchema = z.enum(["running", "paused", "awaiting_human", "completed", "failed", "closed"]);
export type V2RunStatus = z.infer<typeof v2RunStatusSchema>;

export const v2RunStageSchema = z.enum(["plan_slices", "code_slices", "stage0_verify", "review_change", "deliver_run"]);
export type V2RunStage = z.infer<typeof v2RunStageSchema>;

/** Why a run waits for its owner. The words for a person are in `error`. */
export const v2StopReasonSchema = z.enum([
  "plan_invalid", "stage0_failed", "review_limit", "review_unavailable", "owner_needed", "agent_failed", "workspace_failed",
  "delivery_failed", "delivery_approval",
]);
export type V2StopReason = z.infer<typeof v2StopReasonSchema>;

/** The roles that have a model of their own in the settings. */
export const v2AgentRoleSchema = z.enum(["planner", "coder", "critic", "fixer-strong"]);
export type V2AgentRole = z.infer<typeof v2AgentRoleSchema>;

/** `program`: the checks and the delivery, which no agent does. */
export const v2StageRoleSchema = z.enum([...v2AgentRoleSchema.options, "program"]);
export type V2StageRole = z.infer<typeof v2StageRoleSchema>;

/** A repair in the chat of its author is a stage of its own. */
export const v2StageKindSchema = z.enum(["plan", "code", "build_fix", "review", "review_fix", "strong_fix", "stage0", "delivery"]);
export type V2StageKind = z.infer<typeof v2StageKindSchema>;

export const v2StageStatusSchema = z.enum(["pending_spawn", "running", "completed", "failed", "cancelled"]);
export type V2StageStatus = z.infer<typeof v2StageStatusSchema>;

export const v2VerdictSchema = z.enum(["pass", "fail", "needs_owner", "unavailable"]);
export type V2Verdict = z.infer<typeof v2VerdictSchema>;

// Reject credential-bearing references: substituting another id or file would change the plan.
const safeReference = (value: string) => !holdsCredential(value);
export const v2SliceIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/)
  .refine(safeReference, "Remove credentials from the part id");
const ownedPathSchema = z.string().trim().min(1).max(500).refine(safeReference, "Remove credentials from the path");

/** One coherent part of the request, done by one coder. Paths are checked against the project by the slice validator. */
export const v2SliceSchema = z.strictObject({
  id: v2SliceIdSchema.describe("Short and lower case, for example core or ui"),
  title: contextField(160),
  task: contextField(4000).describe("What this part has to do, with everything its coder must know"),
  ownsPaths: z.array(ownedPathSchema).min(1).max(MOST_FILES_OF_A_CARD)
    .describe("Files and folders this part may change, relative to the project"),
  dependsOn: z.array(v2SliceIdSchema).max(MOST_SLICES - 1).default([]).describe("Parts that have to be done first"),
  doneWhen: z.array(contextField(400)).min(1).max(5).describe("Points that are true at the end"),
});
export type V2Slice = z.infer<typeof v2SliceSchema>;

export const v2SlicePlanSchema = z.strictObject({ slices: z.array(v2SliceSchema).min(1).max(MOST_SLICES) });
export type V2SlicePlan = z.infer<typeof v2SlicePlanSchema>;

export const v2BlockerSchema = z.strictObject({
  problem: contextField(1000).describe("file:line and what is wrong there"),
  scenario: contextField(1000).optional().describe("Who does what, and what happens then"),
  /** Left out: the problem belongs to no single part. */
  sliceId: v2SliceIdSchema.optional().describe("The part it belongs to; leave it out when it belongs to no single one"),
});
export type V2Blocker = z.infer<typeof v2BlockerSchema>;

/** What an agent hands in through the form of its stage. */
export const v2StageResultSchema = z.strictObject({
  status: z.enum(["pass", "fail", "needs_owner"]),
  summary: contextField(4000),
  blockers: z.array(v2BlockerSchema).max(30).default([]).describe("Only with fail: the real defects that have to be repaired"),
  slices: z.array(v2SliceSchema).max(MOST_SLICES).optional().describe("Only the planner"),
  lesson: agentText(z.string().trim().max(MOST_LESSON_CHARS)).optional()
    .describe("Only after a real defect was repaired: one line a later coder of this project should know"),
  ownerNeed: agentText(z.string().trim().max(1000)).optional().describe("With needs_owner: one plain sentence naming exactly what is needed"),
}).refine(({ status, blockers }) => status !== "pass" || blockers.length === 0, {
  path: ["blockers"], message: "a pass has no blockers; hand in fail when something has to be repaired",
});
export type V2StageResult = z.infer<typeof v2StageResultSchema>;

/** Repair budgets as they were when the run started: a change of the settings is for the next run. */
export const v2BudgetsSchema = z.strictObject({
  buildFixAttempts: countSchema,
  reviewFixAttempts: countSchema,
  strongFixAttempts: countSchema,
});
export type V2Budgets = z.infer<typeof v2BudgetsSchema>;

export const v2RunDataSchema = z.strictObject({
  budgets: v2BudgetsSchema.optional(),
  /** Keep a delivery veto across restarts and later settings edits. */
  allowGreenAutoAdvance: z.boolean().optional(),
  /** Consent belongs to one journalled delivery, including recovery of that same operation. */
  approvedDeliveryKey: idSchema.optional(),
  /** The request as the owner wrote it. */
  ownerWords: contextLine.optional(),
  /** What the last review or check left to repair. */
  blockers: z.array(v2BlockerSchema).default([]),
  /** Real defects the run caught and repaired: the lesson is made of them. */
  repairedDefects: z.array(contextLine).default([]),
  lesson: agentText(z.string().min(1).max(MOST_LESSON_CHARS)).nullable().default(null),
  /** What the owner is asked for. */
  ownerNeed: contextLine.nullable().default(null),
  /** What the owner answered, for the next agent. */
  ownerAnswer: contextLine.nullable().default(null),
  /** Timestamp of the owner message that unlocked a stop or release; never spent twice. */
  spentOwnerMessageAt: timeSchema.nullable().optional(),
  /** Chat whose owner message or stop was consumed by this grant, so another start path cannot reuse it. */
  spentOwnerThreadId: idSchema.nullable().optional(),
  /** Spent owner message timestamps stored separately per origin chat so a later grant in another chat cannot overwrite an earlier one. */
  spentOwnerByThread: z.record(idSchema, timeSchema).optional(),
});
export type V2RunData = z.infer<typeof v2RunDataSchema>;

/** The receipt of delivery, and the pull request it opened. */
export const v2DeliverySchema = z.strictObject({
  ok: z.boolean(),
  skipped: z.boolean(),
  branchName: z.string().nullable(),
  baseBranch: z.string().nullable(),
  commitSha: z.string().nullable(),
  runCommitSha: z.string().nullable().optional(),
  pushed: z.boolean(),
  prUrl: z.string().nullable(),
  prCommented: z.boolean(),
  mergedToBase: z.boolean(),
  branchDeleted: z.boolean(),
  worktreeCleaned: z.boolean(),
  summary: z.string(),
  error: z.string().optional(),
  pullRequest: runPullRequestSchema.nullable().default(null),
});
export type V2Delivery = z.infer<typeof v2DeliverySchema>;

export const v2RunRecordSchema = z.strictObject({
  runId: v2RunIdSchema,
  projectId: idSchema,
  /** "" for a run about a whole project of BB. */
  sectionKey: z.string().default(""),
  sectionFolder: z.string().nullable().default(null),
  parentThreadId: idSchema.nullable().default(null),
  environmentId: idSchema.nullable().default(null),
  hostId: idSchema.nullable().default(null),
  workspaceRoot: absolutePathSchema.nullable().default(null),
  runWorkspace: runWorkspaceSchema.nullable().default(null),
  reviewChange: reviewChangeSchema.nullable().default(null),
  delivery: v2DeliverySchema.nullable().default(null),
  title: contextLine,
  goal: contextLine,
  status: v2RunStatusSchema,
  stage: v2RunStageSchema,
  slices: z.array(v2SliceSchema).max(MOST_SLICES).default([]),
  currentSliceIndex: countSchema.default(0),
  planAttempts: countSchema.default(0),
  /** Of the slice that is built now. A build repair never counts against the review rounds. */
  buildFixCount: countSchema.default(0),
  reviewRound: countSchema.default(0),
  reviewFixCount: countSchema.default(0),
  strongFixCount: countSchema.default(0),
  /** Extra rounds the owner granted, one per answer. */
  ownerGrants: countSchema.default(0),
  stoppedAt: timeSchema.nullable().default(null),
  stopReason: v2StopReasonSchema.nullable().default(null),
  error: agentText(z.string()).nullable().default(null),
  data: v2RunDataSchema.prefault({}),
  createdAt: timeSchema,
  updatedAt: timeSchema,
  completedAt: timeSchema.nullable().default(null),
});
export type V2RunRecord = z.output<typeof v2RunRecordSchema>;
export type V2RunRecordInput = z.input<typeof v2RunRecordSchema>;

// A restart can replay an older message, including the fallback for a warm chat.
const pendingFields = z.record(z.string(), z.unknown());
function maskPendingMessage(fields: Record<string, unknown>): Record<string, unknown> {
  const safe = { ...fields };
  for (const field of ["title", "prompt", "text"]) {
    if (typeof safe[field] === "string") safe[field] = redactForOutside(safe[field]);
  }
  return safe;
}

/** What BB was asked to start and has not answered. The driver owns the content of `spec`. */
export const v2PendingSpawnSchema = z.strictObject({
  way: z.enum(["spawn", "continue"]),
  spec: pendingFields.overwrite((fields) => {
    const safe = maskPendingMessage(fields);
    const fallback = pendingFields.safeParse(fields.spawn);
    if (fallback.success) safe.spawn = maskPendingMessage(fallback.data);
    return safe;
  }),
  requestedAt: timeSchema,
});
export type V2PendingSpawn = z.infer<typeof v2PendingSpawnSchema>;

export const v2StageDataSchema = z.strictObject({
  round: countSchema.optional(),
  /** The files this stage looked at or left behind. */
  tree: z.string().min(1).optional(),
  /** Review scope as actually sent: null for a full review, absent on older records. */
  incrementalFromTree: reviewChangeSchema.shape.incrementalFromTree.nullable().optional(),
  /** BB named the model for this turn; absent on provisional settings and older records. */
  modelObserved: z.boolean().optional(),
  /** What the chat had used before this stage began, so a warm chat is not counted twice. */
  tokensBefore: z.strictObject({ total: countSchema, cacheRead: countSchema, output: countSchema }).nullable().optional(),
  /** Fingerprint only: the previous answer must not become the result of a warm turn after a restart. */
  outputBefore: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  /** Of the checks the program ran. */
  blockers: z.array(agentText(z.string())).optional(),
});
export type V2StageData = z.infer<typeof v2StageDataSchema>;

export const v2StageRecordSchema = z.strictObject({
  runId: v2RunIdSchema,
  stageKey: z.string().min(1).max(160),
  stage: v2StageKindSchema,
  sliceId: v2SliceIdSchema.nullable().default(null),
  /** Null while BB has not answered, and for what the program does. */
  threadId: idSchema.nullable().default(null),
  role: v2StageRoleSchema,
  providerId: z.string().nullable().default(null),
  model: z.string().nullable().default(null),
  status: v2StageStatusSchema,
  verdict: v2VerdictSchema.nullable().default(null),
  summary: agentText(z.string()).nullable().default(null),
  pendingSpawn: v2PendingSpawnSchema.nullable().default(null),
  result: v2StageResultSchema.nullable().default(null),
  formRefusals: countSchema.default(0),
  /** Null when BB did not say; never 0 for an unknown count. */
  tokensTotal: countSchema.nullable().default(null),
  cacheReadTokens: countSchema.nullable().default(null),
  outputTokens: countSchema.nullable().default(null),
  underReportedLikely: z.boolean().nullable().default(null),
  wallMs: countSchema.nullable().default(null),
  data: v2StageDataSchema.prefault({}),
  createdAt: timeSchema,
  updatedAt: timeSchema,
  completedAt: timeSchema.nullable().default(null),
});
export type V2StageRecord = z.output<typeof v2StageRecordSchema>;
export type V2StageRecordInput = z.input<typeof v2StageRecordSchema>;

export const v2LessonTextSchema = z.string().trim().min(1).max(MOST_LESSON_CHARS);

export const v2LessonRecordSchema = z.strictObject({
  runId: v2RunIdSchema,
  projectId: idSchema,
  sectionKey: z.string().default(""),
  lesson: v2LessonTextSchema,
  createdAt: timeSchema,
});
export type V2LessonRecord = z.infer<typeof v2LessonRecordSchema>;

/** No repair limit here: an agent that could raise it would not be held by it. */
export const v2StartRunInputSchema = z.strictObject({
  /** A repeated call with the same id starts no second run. */
  runId: v2RunIdSchema.optional(),
  projectId: idSchema,
  /** The chat of the owner that the run belongs to. */
  threadId: idSchema.optional(),
  environmentId: idSchema.optional(),
  workspaceRoot: absolutePathSchema.optional(),
  hostId: idSchema.optional(),
  title: contextField(240),
  goal: contextField(MOST_GOAL_CHARS).describe(
    "The whole request: result, known source files with paths, limits. It stays in the history of the project: no passwords, no personal data",
  ),
  ownerWords: agentText(ownerWordsSchema).optional(),
  uncommittedChanges: uncommittedChangesModeSchema.optional().describe(
    "Leave it out first. When the source folder has uncommitted files the start is refused with their list; then repeat the call with include when the task builds on them, or leave when they are other work",
  ),
  startRef: startRefSchema.optional().describe("Branch or commit to start from"),
});
export type V2StartRunInput = z.infer<typeof v2StartRunInputSchema>;

/** Who asks. The handler decides it from how the call came in; no caller names it. */
export const v2ControlSourceSchema = z.enum(["ui_owner_click", "agent", "cli", "cli_owner_confirmed"]);
export type V2ControlSource = z.infer<typeof v2ControlSourceSchema>;

export const v2ControlActionSchema = z.enum(["pause", "resume", "continue", "close"]);
export type V2ControlAction = z.infer<typeof v2ControlActionSchema>;

export const v2ControlRunInputSchema = z.strictObject({
  runId: v2RunIdSchema,
  action: v2ControlActionSchema,
  /** `updatedAt` of the run whose buttons the owner saw: a press answers that state and no later one. */
  seenUpdatedAt: timeSchema.optional(),
  /** The answer of the owner in their own words. The next agent gets it. */
  answer: contextField(4000).optional(),
});
export type V2ControlRunInput = z.infer<typeof v2ControlRunInputSchema>;

/** Answer to every call that changes a run. */
export const v2RunActionOutputSchema = z.strictObject({
  ok: z.boolean(),
  reasonCode: z.string().min(1),
  /** What to do about a refusal, in one or two sentences. */
  message: z.string().optional(),
  run: v2RunRecordSchema.nullable(),
});
export type V2RunActionOutput = z.infer<typeof v2RunActionOutputSchema>;

export const v2GetRunInputSchema = z.strictObject({ runId: z.string().min(1).max(200) });
export type V2GetRunInput = z.infer<typeof v2GetRunInputSchema>;

/** `legacy_v1`: a card of an older chat asks for a run that no v2 table holds. */
export const v2GetRunOutputSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("v2"), run: v2RunRecordSchema, stages: z.array(v2StageRecordSchema) }),
  z.strictObject({ kind: z.literal("legacy_v1"), runId: z.string().min(1) }),
]);
export type V2GetRunOutput = z.infer<typeof v2GetRunOutputSchema>;

export const v2ListRunsInputSchema = z.strictObject({
  projectId: idSchema.optional(),
  threadId: idSchema.optional(),
  status: v2RunStatusSchema.optional(),
  /** Only finished runs whose pull request the owner has not released yet. */
  waitsForRelease: z.literal(true).optional(),
  limit: z.number().int().positive().max(200).default(50),
});
export type V2ListRunsInput = z.infer<typeof v2ListRunsInputSchema>;

export const v2RunsListOutputSchema = z.array(v2RunRecordSchema);
export type V2RunsListOutput = z.infer<typeof v2RunsListOutputSchema>;

export const v2ReleaseRunInputSchema = z.strictObject({ runId: v2RunIdSchema });
export type V2ReleaseRunInput = z.infer<typeof v2ReleaseRunInputSchema>;

export const v2ListLessonsInputSchema = z.strictObject({
  projectId: idSchema,
  sectionKey: z.string().optional(),
  limit: z.number().int().positive().max(MOST_LESSONS_LISTED).default(MOST_LESSONS_LISTED),
});
export type V2ListLessonsInput = z.infer<typeof v2ListLessonsInputSchema>;

export const v2ListLessonsOutputSchema = z.array(v2LessonRecordSchema);
export type V2ListLessonsOutput = z.infer<typeof v2ListLessonsOutputSchema>;

/** The mirror of the lessons in the folder of the project, relative to it. */
export const LESSONS_FILE = ".orchestrator/lessons.md";

/** Stands before each lesson in that file; a lesson whose marker is there is not written again. */
export function lessonMarker(runId: string): string {
  return "<!-- run:" + runId + " -->";
}

export const appendProjectLessonHostInputSchema = z.strictObject({
  sourcePath: absolutePathSchema,
  runId: v2RunIdSchema,
  lesson: v2LessonTextSchema,
});
export type AppendProjectLessonHostInput = z.infer<typeof appendProjectLessonHostInputSchema>;

export const appendProjectLessonHostOutputSchema = z.strictObject({
  ok: z.boolean(),
  error: z.string().nullable(),
  /** False when the file already held the lesson of this run. */
  written: z.boolean(),
});
export type AppendProjectLessonHostOutput = z.infer<typeof appendProjectLessonHostOutputSchema>;

export const readProjectLessonsHostInputSchema = z.strictObject({
  sourcePath: absolutePathSchema,
  /** The newest ones. */
  limit: z.number().int().positive().max(MOST_LESSONS_LISTED).default(LESSONS_FOR_CODERS),
});
export type ReadProjectLessonsHostInput = z.input<typeof readProjectLessonsHostInputSchema>;

export const readProjectLessonsHostOutputSchema = z.strictObject({
  ok: z.boolean(),
  error: z.string().nullable(),
  /** Oldest first. */
  lessons: z.array(z.strictObject({ runId: z.string().min(1), lesson: z.string().min(1) })),
});
export type ReadProjectLessonsHostOutput = z.infer<typeof readProjectLessonsHostOutputSchema>;
