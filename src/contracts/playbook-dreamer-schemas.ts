import { z } from "zod";
import { handoffRouteKindSchema, handoffWorkTypeSchema } from "./handoff-schemas";

export const playbookGateSchema = z.enum([
  "stage0_build",
  "voice_review",
  "ai_detect",
  "human_approve",
]);
export type PlaybookGate = z.infer<typeof playbookGateSchema>;

export const playbookSourceSchema = z.enum([
  "builtin",
  "workspace_yaml",
  "dreamer_proposed",
  "owner",
]);
export type PlaybookSource = z.infer<typeof playbookSourceSchema>;

export const playbookStatusSchema = z.enum(["active", "proposed", "archived"]);
export type PlaybookStatus = z.infer<typeof playbookStatusSchema>;

export const playbookStageSchema = z.strictObject({
  stageId: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
  role: z.string().min(1).max(64),
  modelRole: z.string().min(1).max(64),
  promptTemplate: z.string().min(1).max(4000),
  requiredSkills: z.array(z.string().min(1).max(80)).default([]),
  gates: z.array(playbookGateSchema).default([]),
});
export type PlaybookStage = z.input<typeof playbookStageSchema>;
export type PlaybookStageOutput = z.infer<typeof playbookStageSchema>;

export const playbookRecordSchema = z.strictObject({
  playbookId: z.string().min(1),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,63}$/),
  title: z.string().min(1).max(160),
  description: z.string().min(1).max(600),
  domain: z.string().min(1).max(64),
  routeKind: handoffRouteKindSchema,
  baseWorkType: handoffWorkTypeSchema,
  stages: z.array(playbookStageSchema).min(1).max(12),
  triggerKeywords: z.array(z.string().min(1).max(80)).max(32).default([]),
  version: z.number().int().positive(),
  source: playbookSourceSchema,
  status: playbookStatusSchema,
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type PlaybookRecord = z.input<typeof playbookRecordSchema>;
export type PlaybookRecordOutput = z.infer<typeof playbookRecordSchema>;

export const playbookListInputSchema = z.strictObject({
  status: playbookStatusSchema.optional(),
  domain: z.string().min(1).max(64).optional(),
  query: z.string().min(1).max(200).optional(),
});
export type PlaybookListCallInput = z.input<typeof playbookListInputSchema>;
export type PlaybookListOutput = PlaybookRecord[];

export const playbookListOutputSchema = z.array(playbookRecordSchema);

export const playbookUpsertInputSchema = z.strictObject({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,63}$/),
  title: z.string().min(1).max(160),
  description: z.string().min(1).max(600),
  domain: z.string().min(1).max(64),
  routeKind: handoffRouteKindSchema.default("feature"),
  baseWorkType: handoffWorkTypeSchema.default("backend"),
  stages: z.array(playbookStageSchema).min(1).max(12),
  triggerKeywords: z.array(z.string().min(1).max(80)).max(32).default([]),
  source: playbookSourceSchema.default("owner"),
  status: playbookStatusSchema.default("active"),
});
export type PlaybookUpsertCallInput = z.input<typeof playbookUpsertInputSchema>;

export const playbookSetStatusInputSchema = z.strictObject({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,63}$/),
  status: playbookStatusSchema,
});
export type PlaybookSetStatusCallInput = z.input<typeof playbookSetStatusInputSchema>;

export const tastePolaritySchema = z.enum(["approved", "rejected"]);
export type TastePolarity = z.infer<typeof tastePolaritySchema>;

export const tasteExemplarSchema = z.strictObject({
  exemplarId: z.string().min(1),
  projectId: z.string().min(1),
  domain: z.string().min(1).max(64),
  polarity: tastePolaritySchema,
  excerpt: z.string().min(1).max(1200),
  reason: z.string().min(1).max(600),
  sourceThreadId: z.string().min(1).nullable(),
  createdAt: z.number().int().nonnegative(),
});
export type TasteExemplarRecord = z.infer<typeof tasteExemplarSchema>;

export const morningDigestProposalKindSchema = z.enum([
  "new_playbook",
  "update_playbook",
  "taste_exemplar",
  "skill_rule",
]);
export type MorningDigestProposalKind = z.infer<typeof morningDigestProposalKindSchema>;

export const morningDigestProposalStatusSchema = z.enum([
  "pending",
  "accepted",
  "rejected",
]);
export type MorningDigestProposalStatus = z.infer<typeof morningDigestProposalStatusSchema>;

export const morningDigestProposalSchema = z.strictObject({
  proposalId: z.string().min(1),
  dreamRunId: z.string().min(1),
  projectId: z.string().min(1),
  kind: morningDigestProposalKindSchema,
  dedupeKey: z.string().min(1),
  title: z.string().min(1).max(200),
  summary: z.string().min(1).max(1200),
  evidenceThreadIds: z.array(z.string().min(1)),
  payload: z.record(z.string(), z.unknown()),
  status: morningDigestProposalStatusSchema,
  createdAt: z.number().int().nonnegative(),
  decidedAt: z.number().int().nonnegative().nullable(),
});
export type MorningDigestProposalRecord = z.infer<typeof morningDigestProposalSchema>;

export const dreamRunTriggerSchema = z.enum(["nightly_cron", "manual"]);
export type DreamRunTrigger = z.infer<typeof dreamRunTriggerSchema>;

export const dreamRunRecordSchema = z.strictObject({
  dreamRunId: z.string().min(1),
  trigger: dreamRunTriggerSchema,
  scannedThreadCount: z.number().int().nonnegative(),
  pushbackCount: z.number().int().nonnegative(),
  goldenCount: z.number().int().nonnegative(),
  proposalsCreated: z.number().int().nonnegative(),
  tasteAdded: z.number().int().nonnegative(),
  /** Partial: some chats could not be read. Failed: none could, so the counts say nothing about the owner's chats. */
  status: z.enum(["completed", "partial", "failed"]),
  summary: z.string(),
  startedAt: z.number().int().nonnegative(),
  completedAt: z.number().int().nonnegative(),
});
export type DreamRunRecord = z.infer<typeof dreamRunRecordSchema>;

export const dreamerTranscriptTurnSchema = z.strictObject({
  role: z.enum(["user", "assistant"]),
  text: z.string(),
  /** The number of the message in its chat, by which BB says who sent it. */
  seq: z.number().int().nonnegative().optional(),
});
export type DreamerTranscriptTurn = z.infer<typeof dreamerTranscriptTurnSchema>;

export const dreamerThreadSampleSchema = z.strictObject({
  threadId: z.string().min(1),
  projectId: z.string().min(1),
  title: z.string(),
  updatedAt: z.number().int().nonnegative(),
  turns: z.array(dreamerTranscriptTurnSchema),
});
export type DreamerThreadSample = z.infer<typeof dreamerThreadSampleSchema>;

export const dreamerRunNowInputSchema = z.strictObject({
  trigger: dreamRunTriggerSchema.default("manual"),
  projectId: z.string().min(1).max(160).optional(),
  lookbackHours: z.number().int().min(1).max(168).default(48),
  maxThreads: z.number().int().min(1).max(60).default(25),
  sampleThreads: z.array(dreamerThreadSampleSchema).max(60).optional(),
});
export type DreamerRunNowCallInput = z.input<typeof dreamerRunNowInputSchema>;

export const dreamerRunNowOutputSchema = z.strictObject({
  run: dreamRunRecordSchema,
  newProposals: z.array(morningDigestProposalSchema),
});
export type DreamerRunNowOutput = z.infer<typeof dreamerRunNowOutputSchema>;

export const dreamerGetDigestInputSchema = z.strictObject({
  projectId: z.string().min(1).max(160).optional(),
  status: morningDigestProposalStatusSchema.optional(),
  limit: z.number().int().min(1).max(100).default(20),
});
export type DreamerGetDigestCallInput = z.input<typeof dreamerGetDigestInputSchema>;

export const dreamerGetDigestOutputSchema = z.strictObject({
  latestRun: dreamRunRecordSchema.nullable(),
  pendingCount: z.number().int().nonnegative(),
  proposals: z.array(morningDigestProposalSchema),
  tasteCounts: z.strictObject({
    approved: z.number().int().nonnegative(),
    rejected: z.number().int().nonnegative(),
  }),
});
export type DreamerGetDigestOutput = z.infer<typeof dreamerGetDigestOutputSchema>;

export const dreamerDecideProposalInputSchema = z.strictObject({
  proposalId: z.string().min(1),
  decision: z.enum(["accept", "reject"]),
});
export type DreamerDecideProposalCallInput = z.input<typeof dreamerDecideProposalInputSchema>;

export const dreamerDecideProposalOutputSchema = z.strictObject({
  ok: z.boolean(),
  reasonCode: z.string().min(1),
  proposal: morningDigestProposalSchema.nullable(),
  appliedPlaybookSlug: z.string().min(1).nullable().default(null),
  appliedExemplarId: z.string().min(1).nullable().default(null),
});
export type DreamerDecideProposalOutput = z.input<typeof dreamerDecideProposalOutputSchema>;

export const dreamerListTasteInputSchema = z.strictObject({
  projectId: z.string().min(1).max(160).optional(),
  domain: z.string().min(1).max(64).optional(),
  polarity: tastePolaritySchema.optional(),
});
export type DreamerListTasteCallInput = z.input<typeof dreamerListTasteInputSchema>;

export const dreamerListTasteOutputSchema = z.array(tasteExemplarSchema);
export type DreamerListTasteOutput = z.infer<typeof dreamerListTasteOutputSchema>;
