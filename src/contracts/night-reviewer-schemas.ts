import { z } from "zod";
import { preventionSchema, type Prevention } from "./stage-result-schemas";

export const nightLessonTargetSchema = z.enum(["agent", "orchestrator"]);
export type NightLessonTarget = z.infer<typeof nightLessonTargetSchema>;
export type NightLessonTargetInput = z.input<typeof nightLessonTargetSchema>;

export const nightLessonScopeSchema = z.enum(["universal", "stack", "project"]);
export type NightLessonScope = z.infer<typeof nightLessonScopeSchema>;
export type NightLessonScopeInput = z.input<typeof nightLessonScopeSchema>;

export const nightEvidenceIdSchema = z.string().min(1).max(120).regex(
  /^(run\.(?:error|undone|live)|s\d+(?:\.(?:b\d+|error|junk))?)$/,
  "evidence ids use run.error, run.undone, run.live, sN, sN.bK, sN.error, or sN.junk",
);
export type NightEvidenceId = z.infer<typeof nightEvidenceIdSchema>;

export const NIGHT_LESSON_FIELD_MAX_LENGTHS = {
  title: 150,
  when: 600,
  cause: 1200,
  rule: 400,
  ownerRu: 800,
} as const;

/** Null when the model named no usable one: the lesson is still worth reading, it only leads to no work. */
const nightLessonPreventionSchema = preventionSchema
  // With structure there is nothing earlier, and the model writes null or an empty text there instead of leaving it out.
  .extend({ whyNotEarlier: preventionSchema.shape.whyNotEarlier.nullable() })
  .transform(({ whyNotEarlier, ...prevention }): Prevention => (whyNotEarlier ? { ...prevention, whyNotEarlier } : prevention))
  .refine(({ stage, whyNotEarlier }) => stage === "structure" || whyNotEarlier !== undefined)
  .nullable().catch(null).optional();

export const nightLessonDraftSchema = z.strictObject({
  title: z.string().min(1).max(NIGHT_LESSON_FIELD_MAX_LENGTHS.title),
  when: z.string().min(1).max(NIGHT_LESSON_FIELD_MAX_LENGTHS.when),
  cause: z.string().min(1).max(NIGHT_LESSON_FIELD_MAX_LENGTHS.cause),
  rule: z.string().min(1).max(NIGHT_LESSON_FIELD_MAX_LENGTHS.rule),
  ownerRu: z.string().min(1).max(NIGHT_LESSON_FIELD_MAX_LENGTHS.ownerRu),
  target: nightLessonTargetSchema,
  scope: nightLessonScopeSchema,
  evidence: z.array(nightEvidenceIdSchema).min(1).max(20),
  prevention: nightLessonPreventionSchema,
});
export type NightLessonDraft = z.infer<typeof nightLessonDraftSchema>;
export type NightLessonDraftInput = z.input<typeof nightLessonDraftSchema>;

export const nightLessonProposalSchema = nightLessonDraftSchema.extend({
  mistake: z.string().min(1).max(240),
  sameAs: z.string().min(1).nullable(),
});
export type NightLessonProposal = z.infer<typeof nightLessonProposalSchema>;
export type NightLessonProposalInput = z.input<typeof nightLessonProposalSchema>;

export const nightLessonRecordSchema = z.strictObject({
  lessonId: z.string().min(1),
  title: z.string().min(1),
  when: z.string().min(1),
  cause: z.string().min(1),
  rule: z.string().min(1),
  ownerRu: z.string().min(1),
  target: nightLessonTargetSchema,
  scope: nightLessonScopeSchema,
  evidence: z.array(z.string().min(1)).min(1),
  relatedTo: z.string().min(1).nullable(),
  /** The earliest stage that keeps this mistake from coming back. Null in lessons from before v1.17. */
  prevention: nightLessonPreventionSchema,
  /** When the owner opened the request for it. Empty again once the mistake comes back. */
  takenAt: z.number().int().nonnegative().nullable().optional(),
  hidden: z.boolean(),
  runCount: z.number().int().nonnegative(),
  runIds: z.array(z.string().min(1)),
  nightId: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type NightLessonRecord = z.infer<typeof nightLessonRecordSchema>;
export type NightLessonRecordInput = z.input<typeof nightLessonRecordSchema>;

export const nightLessonVariantSchema = z.strictObject({
  variantId: z.string().min(1),
  lessonId: z.string().min(1),
  runId: z.string().min(1),
  nightId: z.string().min(1),
  title: z.string().min(1),
  when: z.string().min(1),
  cause: z.string().min(1),
  rule: z.string().min(1),
  ownerRu: z.string().min(1),
  target: nightLessonTargetSchema,
  scope: nightLessonScopeSchema,
  evidence: z.array(z.string().min(1)).min(1),
  createdAt: z.number().int().nonnegative(),
});
export type NightLessonVariant = z.infer<typeof nightLessonVariantSchema>;
export type NightLessonVariantInput = z.input<typeof nightLessonVariantSchema>;

export const nightRunReviewStateSchema = z.strictObject({
  runId: z.string().min(1),
  evidenceHash: z.string().min(1),
  nightId: z.string().min(1),
  reviewedAt: z.number().int().nonnegative(),
});
export type NightRunReviewState = z.infer<typeof nightRunReviewStateSchema>;
export type NightRunReviewStateInput = z.input<typeof nightRunReviewStateSchema>;

export const nightReviewSkippedRunSchema = z.strictObject({
  runId: z.string().min(1),
  reason: z.string().min(1),
});
export type NightReviewSkippedRun = z.infer<typeof nightReviewSkippedRunSchema>;
export type NightReviewSkippedRunInput = z.input<typeof nightReviewSkippedRunSchema>;

export const nightReviewNightStatusSchema = z.enum(["running", "completed", "failed"]);
export type NightReviewNightStatus = z.infer<typeof nightReviewNightStatusSchema>;

export const nightReviewNightSummarySchema = z.strictObject({
  nightId: z.string().min(1),
  status: nightReviewNightStatusSchema,
  model: z.string().min(1),
  startedAt: z.number().int().nonnegative(),
  completedAt: z.number().int().nonnegative().nullable(),
  runsRead: z.number().int().nonnegative(),
  newLessons: z.number().int().nonnegative(),
  repeats: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  skippedRuns: z.array(nightReviewSkippedRunSchema),
  skipReason: z.string().min(1).nullable(),
  error: z.string().min(1).nullable(),
  dryRun: z.boolean(),
});
export type NightReviewNightSummary = z.infer<typeof nightReviewNightSummarySchema>;
export type NightReviewNightSummaryInput = z.input<typeof nightReviewNightSummarySchema>;

export const nightReviewerRunInputSchema = z.strictObject({
  runId: z.string().min(1).max(160).optional(),
  backfill: z.boolean().default(false),
  dryRun: z.boolean().default(false),
});
export type NightReviewerRunInput = z.infer<typeof nightReviewerRunInputSchema>;
export type NightReviewerRunCallInput = z.input<typeof nightReviewerRunInputSchema>;

export const nightReviewerProposedLessonSchema = nightLessonDraftSchema.extend({
  runId: z.string().min(1).max(160),
  decision: z.enum(["new", "repeat"]),
  repeatOf: z.string().min(1).nullable(),
  relatedTo: z.string().min(1).nullable(),
});
export type NightReviewerProposedLesson = z.infer<typeof nightReviewerProposedLessonSchema>;
export type NightReviewerProposedLessonInput = z.input<typeof nightReviewerProposedLessonSchema>;

export const nightReviewerRunOutputSchema = z.strictObject({
  ok: z.boolean(),
  reasonCode: z.string().min(1),
  night: nightReviewNightSummarySchema.nullable(),
  proposedLessons: z.array(nightReviewerProposedLessonSchema).optional(),
});
export type NightReviewerRunOutput = z.infer<typeof nightReviewerRunOutputSchema>;
export type NightReviewerRunOutputInput = z.input<typeof nightReviewerRunOutputSchema>;

export const nightReviewerListLessonsInputSchema = z.strictObject({
  target: nightLessonTargetSchema.optional(),
  nightId: z.string().min(1).optional(),
  includeHidden: z.boolean().default(false),
  limit: z.number().int().positive().max(500).default(100),
});
export type NightReviewerListLessonsInput = z.infer<typeof nightReviewerListLessonsInputSchema>;
export type NightReviewerListLessonsCallInput = z.input<typeof nightReviewerListLessonsInputSchema>;

export const nightReviewerListLessonsOutputSchema = z.strictObject({
  lessons: z.array(nightLessonRecordSchema),
  variants: z.array(nightLessonVariantSchema),
  latestNight: nightReviewNightSummarySchema.nullable(),
});
export type NightReviewerListLessonsOutput = z.infer<typeof nightReviewerListLessonsOutputSchema>;
export type NightReviewerListLessonsOutputInput = z.input<typeof nightReviewerListLessonsOutputSchema>;

export const nightReviewerHideLessonInputSchema = z.strictObject({
  lessonId: z.string().min(1).max(160),
});
export type NightReviewerHideLessonInput = z.infer<typeof nightReviewerHideLessonInputSchema>;
export type NightReviewerHideLessonCallInput = z.input<typeof nightReviewerHideLessonInputSchema>;

export const nightReviewerHideLessonOutputSchema = z.strictObject({
  ok: z.boolean(),
  lesson: nightLessonRecordSchema.nullable(),
});
export type NightReviewerHideLessonOutput = z.infer<typeof nightReviewerHideLessonOutputSchema>;
export type NightReviewerHideLessonOutputInput = z.input<typeof nightReviewerHideLessonOutputSchema>;

export const nightReviewerTakeLessonInputSchema = nightReviewerHideLessonInputSchema;
export type NightReviewerTakeLessonCallInput = z.input<typeof nightReviewerTakeLessonInputSchema>;

export const nightReviewerTakeLessonOutputSchema = nightReviewerHideLessonOutputSchema.extend({
  /** The project of the run the lesson was written from, when that run is still known here. */
  projectId: z.string().min(1).nullable(),
});
export type NightReviewerTakeLessonOutput = z.infer<typeof nightReviewerTakeLessonOutputSchema>;

export const nightReviewerCliLessonsInputSchema = nightReviewerListLessonsInputSchema.extend({
  json: z.boolean().default(false),
});
export type NightReviewerCliLessonsInput = z.infer<typeof nightReviewerCliLessonsInputSchema>;
export type NightReviewerCliLessonsCallInput = z.input<typeof nightReviewerCliLessonsInputSchema>;
export const nightReviewerCliLessonsOutputSchema = nightReviewerListLessonsOutputSchema;
export type NightReviewerCliLessonsOutput = NightReviewerListLessonsOutput;

export const nightReviewerCliNightReviewInputSchema = nightReviewerRunInputSchema;
export type NightReviewerCliNightReviewInput = NightReviewerRunInput;
export type NightReviewerCliNightReviewCallInput = NightReviewerRunCallInput;
export const nightReviewerCliNightReviewOutputSchema = nightReviewerRunOutputSchema;
export type NightReviewerCliNightReviewOutput = NightReviewerRunOutput;

export const nightReviewerExtractSkippedSchema = z.looseObject({
  evidence: z.union([z.string(), z.array(z.string())]).optional(),
  reason: z.string().optional(),
}).catch({});
export type NightReviewerExtractSkipped = z.infer<typeof nightReviewerExtractSkippedSchema>;

// What the model writes is read with z.object: a field nobody asked for is left out instead of costing the whole answer.
// The model-written lists carry no fixed length cap: a valid answer for a run
// with many remarks can list more skipped entries than any fixed number, and
// the service trims lessons to NIGHT_REVIEWER_MAX_PER_RUN and only logs skipped
// entries, so a cap here would reject a correct answer and leave the run unreviewed.
export const nightReviewerExtractResponseSchema = z.object({
  lessons: z.array(z.object(nightLessonProposalSchema.shape)),
  skipped: z.array(nightReviewerExtractSkippedSchema).catch([]),
});
export type NightReviewerExtractResponse = z.infer<typeof nightReviewerExtractResponseSchema>;

export const nightReviewerCheckFixSchema = z.object({
  title: z.string().optional(),
  cause: z.string().optional(),
  rule: z.string().optional(),
  ownerRu: z.string().optional(),
  prevention: nightLessonPreventionSchema,
});
export type NightReviewerCheckFix = z.infer<typeof nightReviewerCheckFixSchema>;

export const nightReviewerCheckResultSchema = z.object({
  id: z.string().min(1),
  ok: z.boolean(),
  wrong: z.string(),
  fix: nightReviewerCheckFixSchema,
  drop: z.boolean(),
});
export type NightReviewerCheckResult = z.infer<typeof nightReviewerCheckResultSchema>;

export const nightReviewerCheckResponseSchema = z.object({
  results: z.array(nightReviewerCheckResultSchema),
});
export type NightReviewerCheckResponse = z.infer<typeof nightReviewerCheckResponseSchema>;

export const nightReviewerJudgeResponseSchema = z.object({
  newMistake: z.string().min(1),
  closest: z.string().min(1),
  oldMistake: z.string().min(1),
  quote: z.string(),
  covered: z.boolean(),
});
export type NightReviewerJudgeResponse = z.infer<typeof nightReviewerJudgeResponseSchema>;

export const nightReviewerConfirmResponseSchema = z.object({
  stepInA: z.string().min(1),
  stepInB: z.string().min(1),
  same: z.boolean(),
});
export type NightReviewerConfirmResponse = z.infer<typeof nightReviewerConfirmResponseSchema>;
