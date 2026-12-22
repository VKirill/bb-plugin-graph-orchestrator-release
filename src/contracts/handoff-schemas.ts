import { z } from "zod";
import { reviewChangeSchema, runWorkspaceSchema, startRefSchema, uncommittedChangesModeSchema } from "./run-workspace-schemas";

export const handoffWorkTypeSchema = z.enum([
  "backend",
  "frontend-design",
  "content-post",
  "marketing-ads",
  "research-docs",
]);
export type HandoffWorkType = z.infer<typeof handoffWorkTypeSchema>;
export type HandoffWorkTypeInput = z.input<typeof handoffWorkTypeSchema>;

export const handoffStageSchema = z.enum([
  "research_fanout",
  "spec_architect",
  "plan_critic",
  "tdd_lock",
  "wave_exec",
  "stage0_verify",
  "review_fanout",
  "fixer",
  "recovery_architect",
  "merge_judge",
  "content_draft",
  "content_voice_review",
  "content_ai_detect",
  "content_revise",
  "done",
  "failed",
]);
export type HandoffStage = z.infer<typeof handoffStageSchema>;
export type HandoffStageInput = z.input<typeof handoffStageSchema>;

export const handoffPipelineStatusSchema = z.enum([
  "running",
  "awaiting_human",
  "paused",
  "completed",
  "failed",
]);
export type HandoffPipelineStatus = z.infer<typeof handoffPipelineStatusSchema>;
export type HandoffPipelineStatusInput = z.input<typeof handoffPipelineStatusSchema>;

export const handoffStageThreadStatusSchema = z.enum([
  "running",
  "completed",
  "failed",
  "archived",
]);
export type HandoffStageThreadStatus = z.infer<typeof handoffStageThreadStatusSchema>;
export type HandoffStageThreadStatusInput = z.input<typeof handoffStageThreadStatusSchema>;

export const handoffVerdictStatusSchema = z.enum(["pass", "fail", "blocked"]);
export type HandoffVerdictStatus = z.infer<typeof handoffVerdictStatusSchema>;
export type HandoffVerdictStatusInput = z.input<typeof handoffVerdictStatusSchema>;

export const handoffMergeLaneSchema = z.enum(["green", "yellow", "red"]);
export type HandoffMergeLane = z.infer<typeof handoffMergeLaneSchema>;
export type HandoffMergeLaneInput = z.input<typeof handoffMergeLaneSchema>;

export const handoffHumanStopReasonSchema = z.enum([
  "none",
  "no_progress",
  "owner_input",
  "no_go",
  "infrastructure_offline",
]);
export type HandoffHumanStopReason = z.infer<typeof handoffHumanStopReasonSchema>;
export type HandoffHumanStopReasonInput = z.input<typeof handoffHumanStopReasonSchema>;

export const handoffInfrastructureInterruptionKindSchema = z.enum([
  "host_daemon_disconnected",
  "host_offline",
  "bb_server_restart",
]);
export type HandoffInfrastructureInterruptionKind = z.infer<typeof handoffInfrastructureInterruptionKindSchema>;
export type HandoffInfrastructureInterruptionKindInput = z.input<typeof handoffInfrastructureInterruptionKindSchema>;

export const handoffInfrastructureWaitSchema = z.strictObject({
  stageKey: z.string().min(1).max(240),
  stage: handoffStageSchema,
  kind: handoffInfrastructureInterruptionKindSchema,
  startedAt: z.number().int().nonnegative(),
});
export type HandoffInfrastructureWait = z.infer<typeof handoffInfrastructureWaitSchema>;
export type HandoffInfrastructureWaitInput = z.input<typeof handoffInfrastructureWaitSchema>;

export const handoffClosingHistoryEntrySchema = z.strictObject({
  round: z.number().int().positive(),
  openItems: z.array(z.string().min(1).max(2000)).max(80),
  originStage: handoffStageSchema.optional(),
  originNodeId: z.string().min(1).max(160).optional(),
});
export type HandoffClosingHistoryEntry = z.infer<typeof handoffClosingHistoryEntrySchema>;
export type HandoffClosingHistoryEntryInput = z.input<typeof handoffClosingHistoryEntrySchema>;

export const handoffRouteKindSchema = z.enum(["feature", "fix", "docs", "research"]);
export type HandoffRouteKind = z.infer<typeof handoffRouteKindSchema>;
export type HandoffRouteKindInput = z.input<typeof handoffRouteKindSchema>;

export const handoffQualityLoopModeSchema = z.enum(["blockers-only", "zero-bug-hunt"]);
export type HandoffQualityLoopMode = z.infer<typeof handoffQualityLoopModeSchema>;
export type HandoffQualityLoopModeInput = z.input<typeof handoffQualityLoopModeSchema>;

export const handoffWaveTaskSchema = z.strictObject({
  nodeId: z.string().min(1).max(160),
  title: z.string().min(1).max(240),
  prompt: z.string().min(1).max(32000),
  waveIndex: z.number().int().nonnegative(),
  ownsPaths: z.array(z.string().min(1).max(500)).max(200),
  dependsOn: z.array(z.string().min(1).max(160)).max(200),
  isPilot: z.boolean().optional(),
  workType: handoffWorkTypeSchema.optional(),
});
export type HandoffWaveTask = z.input<typeof handoffWaveTaskSchema>;
export type HandoffWaveTaskInput = z.input<typeof handoffWaveTaskSchema>;

export const handoffStartPipelineInputSchema = z.strictObject({
  runId: z.string().min(1).max(160),
  projectId: z.string().min(1).max(160),
  environmentId: z.string().min(1).max(160).optional(),
  workspaceRoot: z.string().min(1).max(1000).optional(),
  hostId: z.string().min(1).max(160).optional(),
  parentThreadId: z.string().min(1).max(160).optional(),
  routeKind: handoffRouteKindSchema,
  workType: handoffWorkTypeSchema.default("backend"),
  title: z.string().min(1).max(240),
  goal: z.string().min(1).max(12000),
  qualityLoopMode: handoffQualityLoopModeSchema.optional(),
  maxFixRounds: z.number().int().positive().max(20).optional(),
  coderFixAttempts: z.number().int().min(0).max(10).optional(),
  fixerEscalationAttempts: z.number().int().min(0).max(10).optional(),
  autoEscalateFailures: z.number().int().positive().max(20).optional(),
  maxParallelWorkers: z.number().int().positive().max(32).optional(),
  pilotFirstRequired: z.boolean().optional(),
  parallelResearchEnabled: z.boolean().optional(),
  waveTasks: z.array(handoffWaveTaskSchema).max(200).optional(),
  /**
   * What to do with uncommitted files of the source folder. Leave it out first: the start is refused
   * with the file list when there are any, and nothing is stored.
   */
  uncommittedChanges: uncommittedChangesModeSchema.optional(),
  /** Branch or commit to start from, for example the branch of an earlier run that is not merged yet. */
  startRef: startRefSchema.optional(),
});
export type HandoffStartPipelineInput = z.infer<typeof handoffStartPipelineInputSchema>;
export type HandoffStartPipelineCallInput = z.input<typeof handoffStartPipelineInputSchema>;

export const handoffPipelineRecordSchema = z.strictObject({
  pipelineId: z.string().min(1),
  runId: z.string().min(1),
  projectId: z.string().min(1),
  environmentId: z.string().min(1).nullable(),
  workspaceRoot: z.string().min(1).nullable(),
  hostId: z.string().min(1).nullable(),
  parentThreadId: z.string().min(1).nullable(),
  routeKind: handoffRouteKindSchema,
  workType: handoffWorkTypeSchema.default("backend"),
  title: z.string().min(1),
  goal: z.string().min(1),
  qualityLoopMode: handoffQualityLoopModeSchema,
  maxFixRounds: z.number().int().positive(),
  coderFixAttempts: z.number().int().min(0).max(10).optional(),
  fixerEscalationAttempts: z.number().int().min(0).max(10).optional(),
  autoEscalateFailures: z.number().int().positive(),
  maxParallelWorkers: z.number().int().positive(),
  pilotFirstRequired: z.boolean(),
  parallelResearchEnabled: z.boolean().optional(),
  riskTier: z.enum(["low", "medium", "high"]).optional(),
  quickLoopEligible: z.boolean().optional(),
  allowGreenAutoAdvance: z.boolean(),
  stage: handoffStageSchema,
  /** Stage a failed run stopped at; null for runs stored before it was recorded. */
  failedStage: handoffStageSchema.nullable().default(null),
  status: handoffPipelineStatusSchema,
  fixRound: z.number().int().nonnegative(),
  currentWaveIndex: z.number().int().nonnegative(),
  closingRound: z.number().int().nonnegative().default(0),
  closingHistory: z.array(handoffClosingHistoryEntrySchema).max(40).default([]),
  infrastructureWaits: z.record(z.string().min(1), handoffInfrastructureWaitSchema).default({}),
  infrastructureInterruptionCounts: z.record(z.string().min(1), z.number().int().nonnegative()).default({}),
  humanStopReason: handoffHumanStopReasonSchema.nullable().default(null),
  ownerNeed: z.string().min(1).max(1000).nullable().default(null),
  /** Null for runs stored before v1.10.0; they work in the source folder. */
  runWorkspace: runWorkspaceSchema.nullable().default(null),
  /** The change file of the latest checks; reviewers read it. Null when it could not be written. */
  reviewChange: reviewChangeSchema.nullable().default(null),
  waveTasks: z.array(handoffWaveTaskSchema),
  error: z.string().min(1).nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  completedAt: z.number().int().nonnegative().nullable(),
});
export type HandoffPipelineRecord = z.input<typeof handoffPipelineRecordSchema>;
export type HandoffPipelineRecordInput = z.input<typeof handoffPipelineRecordSchema>;

export const handoffStageThreadRecordSchema = z.strictObject({
  stageThreadId: z.string().min(1),
  pipelineId: z.string().min(1),
  stage: handoffStageSchema,
  stageKey: z.string().min(1),
  threadId: z.string().min(1),
  role: z.string().min(1),
  modelRole: z.string().min(1),
  providerId: z.string().min(1).nullable(),
  model: z.string().min(1).nullable(),
  waveIndex: z.number().int().nonnegative().nullable(),
  nodeId: z.string().min(1).nullable(),
  status: handoffStageThreadStatusSchema,
  verdict: handoffVerdictStatusSchema.nullable(),
  mergeLane: handoffMergeLaneSchema.nullable(),
  summary: z.string().nullable(),
  blockers: z.array(z.string()),
  waveTasks: z.array(handoffWaveTaskSchema),
  error: z.string().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  completedAt: z.number().int().nonnegative().nullable(),
});
export type HandoffStageThreadRecord = z.input<typeof handoffStageThreadRecordSchema>;
export type HandoffStageThreadRecordInput = z.input<typeof handoffStageThreadRecordSchema>;

export const handoffAutoTriageSignalsSchema = z.strictObject({
  touchedFileCount: z.number().int().nonnegative(),
  touchedModuleCount: z.number().int().nonnegative(),
  highRiskHits: z.array(z.string().min(1)),
  multiPartGoal: z.boolean(),
  rootCauseUncertain: z.boolean(),
  uiSignals: z.array(z.string().min(1)),
});
export type HandoffAutoTriageSignals = z.infer<typeof handoffAutoTriageSignalsSchema>;

export const handoffAutoTriageDecisionSchema = z.strictObject({
  requestedRouteKind: handoffRouteKindSchema,
  effectiveRouteKind: handoffRouteKindSchema,
  requestedWorkType: handoffWorkTypeSchema,
  effectiveWorkType: handoffWorkTypeSchema,
  effectiveParallelResearch: z.boolean(),
  upgraded: z.boolean(),
  sizeTier: z.enum(["small", "medium", "large"]),
  riskTier: z.enum(["low", "medium", "high"]),
  designNeeded: z.boolean(),
  quickLoopEligible: z.boolean().optional(),
  signals: handoffAutoTriageSignalsSchema,
  reasons: z.array(z.string().min(1)),
});
export type HandoffAutoTriageDecision = z.infer<typeof handoffAutoTriageDecisionSchema>;

export const handoffStartPipelineOutputSchema = z.strictObject({
  ok: z.boolean(),
  reasonCode: z.string().min(1),
  pipeline: handoffPipelineRecordSchema.nullable(),
  previewDirective: z.string().min(1).optional(),
  triage: handoffAutoTriageDecisionSchema.optional(),
  /** What the caller should know or do next; always present when the start was refused. */
  message: z.string().min(1).optional(),
  uncommittedFiles: z.array(z.string()).optional(),
});
export type HandoffStartPipelineOutput = z.input<typeof handoffStartPipelineOutputSchema>;
export type HandoffStartPipelineOutputInput = z.input<typeof handoffStartPipelineOutputSchema>;

export const handoffGetStatusInputSchema = z.strictObject({
  runId: z.string().min(1).max(160),
});
export type HandoffGetStatusInput = z.infer<typeof handoffGetStatusInputSchema>;
export type HandoffGetStatusCallInput = z.input<typeof handoffGetStatusInputSchema>;

export const handoffGetStatusOutputSchema = z.strictObject({
  pipeline: handoffPipelineRecordSchema.nullable(),
  stageThreads: z.array(handoffStageThreadRecordSchema),
  previewDirective: z.string().min(1).optional(),
});
export type HandoffGetStatusOutput = z.input<typeof handoffGetStatusOutputSchema>;
export type HandoffGetStatusOutputInput = z.input<typeof handoffGetStatusOutputSchema>;

export const handoffSidebarThreadBadgeSchema = z.strictObject({
  runId: z.string().min(1),
  title: z.string().min(1),
  routeKind: handoffRouteKindSchema,
  workType: handoffWorkTypeSchema,
  stage: handoffStageSchema,
  status: handoffPipelineStatusSchema,
  role: z.string().min(1).nullable(),
  isStageThread: z.boolean(),
});
export type HandoffSidebarThreadBadge = z.infer<typeof handoffSidebarThreadBadgeSchema>;

export const handoffSidebarThreadStatusesInputSchema = z.strictObject({
  keys: z.array(z.string().min(1)).max(250),
});
export type HandoffSidebarThreadStatusesInput = z.infer<typeof handoffSidebarThreadStatusesInputSchema>;
export type HandoffSidebarThreadStatusesCallInput = z.input<typeof handoffSidebarThreadStatusesInputSchema>;

export const handoffSidebarThreadStatusesOutputSchema = z.record(
  z.string().min(1),
  handoffSidebarThreadBadgeSchema.nullable(),
);
export type HandoffSidebarThreadStatusesOutput = z.input<typeof handoffSidebarThreadStatusesOutputSchema>;

export const handoffListPipelinesInputSchema = z.strictObject({
  projectId: z.string().min(1).max(160).optional(),
  status: handoffPipelineStatusSchema.optional(),
  limit: z.number().int().positive().max(200).default(50),
});
export type HandoffListPipelinesInput = z.infer<typeof handoffListPipelinesInputSchema>;
export type HandoffListPipelinesCallInput = z.input<typeof handoffListPipelinesInputSchema>;

export const handoffListPipelinesOutputSchema = z.array(handoffPipelineRecordSchema);
export type HandoffListPipelinesOutput = z.input<typeof handoffListPipelinesOutputSchema>;
export type HandoffListPipelinesOutputInput = z.input<typeof handoffListPipelinesOutputSchema>;

export const handoffPauseOrResumeInputSchema = z.strictObject({
  runId: z.string().min(1).max(160),
  /** `continue` repeats stopped checks or starts one more round of work; `advance` accepts the state as it is. */
  action: z.enum(["pause", "resume", "advance", "retry", "continue"]),
});
export type HandoffPauseOrResumeInput = z.infer<typeof handoffPauseOrResumeInputSchema>;
export type HandoffPauseOrResumeCallInput = z.input<typeof handoffPauseOrResumeInputSchema>;

export const handoffPauseOrResumeOutputSchema = z.strictObject({
  ok: z.boolean(),
  reasonCode: z.string().min(1),
  /** What to do about a refusal, in one or two sentences. */
  message: z.string().optional(),
  pipeline: handoffPipelineRecordSchema.nullable(),
});
export type HandoffPauseOrResumeOutput = z.input<typeof handoffPauseOrResumeOutputSchema>;
export type HandoffPauseOrResumeOutputInput = z.input<typeof handoffPauseOrResumeOutputSchema>;
