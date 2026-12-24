import { z } from "zod";
import { MOST_CARDS, MOST_FILES_OF_A_CARD, MOST_PLACES_TO_READ, MOST_POINTS_OF_A_TASK, MOST_TASKS, ownerWordsSchema, parallelWorkersSchema, MOST_GOAL_CHARS } from "./limits";
import { sectionPlaceSchema } from "./section-schemas";
import { livePageSchema, reviewChangeSchema, runPullRequestSchema, runRevertSchema, runWorkspaceSchema, startRefSchema, uncommittedChangesModeSchema } from "./run-workspace-schemas";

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
  "closed",
]);
export type HandoffPipelineStatus = z.infer<typeof handoffPipelineStatusSchema>;
/** Such a run does nothing by itself any more. `closed`: nobody needs it, so it is neither a success nor a failure. */
export const ENDED_STATUSES = ["completed", "failed", "closed"] as const satisfies readonly HandoffPipelineStatus[];
export const hasEnded = (status: HandoffPipelineStatus): boolean => (ENDED_STATUSES as readonly HandoffPipelineStatus[]).includes(status);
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

/** How much of the pipeline a code task needs. */
export const handoffRouteSizeSchema = z.enum(["tiny", "normal", "large", "unclear"]);
export type HandoffRouteSize = z.infer<typeof handoffRouteSizeSchema>;

/** Stages chosen at the start of a code run. The real change may add reviewers later, never remove one. */
export const handoffRoutePlanSchema = z.strictObject({
  version: z.literal(1),
  size: handoffRouteSizeSchema,
  researchRays: z.array(z.string().min(1).max(80)).max(8),
  reviewers: z.array(z.string().min(1).max(80)).min(1).max(8),
  /** Risk zones of the settings at the start of the run. */
  riskZones: z.array(z.string().min(1)),
  /** The request reports something that does not work, whatever route it took. */
  repair: z.boolean().optional(),
  /** The caller sent finished task cards, so no architect and no plan reviewer ran. */
  fromCards: z.boolean().optional(),
  /** The request is one cohesive task, so a coder takes it without research, architect and plan reviewer. */
  direct: z.boolean().optional(),
});
export type HandoffRoutePlan = z.infer<typeof handoffRoutePlanSchema>;

export const handoffQualityLoopModeSchema = z.enum(["blockers-only", "zero-bug-hunt"]);
export type HandoffQualityLoopMode = z.infer<typeof handoffQualityLoopModeSchema>;
export type HandoffQualityLoopModeInput = z.input<typeof handoffQualityLoopModeSchema>;

const LIVE_FIELD =
  "Only when people meet the result on a running site, app or service after delivery: how to see there that it works. Leave it out for libraries, documents and inner changes";

const REPAIRS_FIELD =
  "true: this repairs something that does not work, so its coder first shows the fault. false: it only adds or changes something";

/** How to see on the running product that a result is there. Green checks before delivery cannot show that. */
export const handoffLiveSchema = z.strictObject({
  look: z.string().trim().min(1).max(200).describe("One sentence for the owner, in the owner's language: what to open and what has to be seen there"),
  page: livePageSchema.optional().describe(
    "Only when the page opens without signing in: the program then looks itself until the change is live, for an hour",
  ),
});

export const handoffWaveTaskSchema = z.strictObject({
  nodeId: z.string().min(1).max(160),
  title: z.string().min(1).max(240),
  prompt: z.string().min(1).max(32000),
  waveIndex: z.number().int().nonnegative(),
  ownsPaths: z.array(z.string().min(1).max(500)).max(200),
  dependsOn: z.array(z.string().min(1).max(160)).max(200),
  isPilot: z.boolean().optional(),
  workType: handoffWorkTypeSchema.optional(),
  /** Numbered points that must be true at the end; reviewers answer for each one. */
  doneWhen: z.array(z.string().min(1).max(4500)).max(MOST_POINTS_OF_A_TASK).optional(),
  /** Why this task may be larger than the limits of `task-cards.ts`. */
  sizeException: z.string().max(500).optional(),
  live: handoffLiveSchema.optional().describe(LIVE_FIELD),
  repairs: z.boolean().optional().describe(REPAIRS_FIELD),
});
export type HandoffWaveTask = z.input<typeof handoffWaveTaskSchema>;
export type HandoffWaveTaskInput = z.input<typeof handoffWaveTaskSchema>;

/**
 * A task as an agent or a caller hands it in. A space around an id would make it another task than the one its points and
 * its findings are answered for. What is stored already is read as it is.
 */
export const plannedWaveTaskSchema = handoffWaveTaskSchema.extend({
  nodeId: z.string().trim().min(1).max(160),
  dependsOn: z.array(z.string().trim().min(1).max(160)).max(200),
});

/** Tasks that left a run because their findings stayed open; the run delivers the others without them. */
export const handoffSetAsideSchema = z.strictObject({
  tasks: z.array(handoffWaveTaskSchema).min(1).max(200),
  /** Tasks with open findings. The others went along, because they need one of them or share a file with it. */
  stuck: z.array(z.string().min(1).max(160)).min(1).max(200),
  findings: z.array(z.string().min(1)).max(100),
  /** Branch that keeps their work; null until their files in the run's copy are back to the start. */
  branchName: z.string().min(1).nullable(),
  files: z.array(z.string().min(1)).max(1000),
});
export type HandoffSetAside = z.input<typeof handoffSetAsideSchema>;

/**
 * One piece of work for one coder. The real limits live in `task-cards.ts`: a card beyond them is refused
 * with advice where to split it, which a schema error could not give.
 */
export const handoffTaskCardSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/).describe("Short name, for example K1"),
  result: z.string().min(1).max(1000).describe("One observable result in one sentence"),
  doneWhen: z.array(z.strictObject({
    text: z.string().min(1).max(2000).describe("What is true at the end"),
    check: z.string().max(2000).optional().describe("Command that proves it; leave it out when a reviewer has to look"),
  })).min(1).max(MOST_POINTS_OF_A_TASK).describe("1-5 points"),
  files: z.array(z.string().min(1).max(500)).max(MOST_FILES_OF_A_CARD).default([]).describe("Existing files to change, tests included; one cohesive slice of 1-3 modules, at most 20 together with newFiles, no patterns. The coder edits no others. Two cards may name the same file: they then run one after another without dependsOn"),
  newFiles: z.array(z.string().min(1).max(500)).max(MOST_FILES_OF_A_CARD).default([]).describe("Files this card creates"),
  readFirst: z.array(z.string().min(1).max(500)).max(MOST_PLACES_TO_READ).default([]).describe("Places to read before coding, also outside files: path:line and symbol"),
  doNot: z.array(z.string().min(1).max(1000)).max(20).default([]).describe("Limits of the request that matter for this card; its coder does not see the others"),
  dependsOn: z.array(z.string().min(1).max(40)).max(60).default([]).describe("Ids of cards whose result this one needs, not of cards that only touch the same file"),
  sizeException: z.string().max(500).optional().describe("Only when the card cannot be split, for example one rename in 25 files: the reason"),
  workType: handoffWorkTypeSchema.optional().describe("Only when it differs from the workType of the call"),
  live: handoffLiveSchema.optional().describe(LIVE_FIELD),
  repairs: z.boolean().optional().describe(REPAIRS_FIELD + ". Left out, a card repairs when routeKind is fix"),
});
export type HandoffTaskCard = z.infer<typeof handoffTaskCardSchema>;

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
  goal: z.string().min(1).max(MOST_GOAL_CHARS).describe(
    "The whole request: result, known source files with paths, limits. Without cards it is one task and fits 2500 characters; with cards it keeps every point of the request and may be longer. It stays in the history of the project: no passwords, no personal data",
  ),
  /** The measure of the plan and of the result where the goal says less or something else. */
  ownerWords: ownerWordsSchema.optional(),
  doneWhen: handoffTaskCardSchema.shape.doneWhen.max(5).optional().describe(
    "Only without cards: 1-5 points that must be true at the end. The coder and the reviewer answer each one",
  ),
  /** Titles that are alike proved nothing, so only this ties a run to the roadmap. */
  milestone: z.string().trim().min(1).max(200).optional().describe(
    "Only when this run completes a milestone of the roadmap: its title as the passport shows it. You are reminded at the end to propose the tick to the owner",
  ),
  /** Several results in one request: one card each. Coders start at once, without an architect. */
  cards: z.array(handoffTaskCardSchema).min(1).max(MOST_CARDS).optional().describe(
    "Use when the files are known and the request holds several results: one card per result. Every point of the goal belongs to a card. A coder reads only its own card, so repeat there what it must know. Typecheck, lint, tests and build of the whole project run by themselves and need no card",
  ),
  qualityLoopMode: handoffQualityLoopModeSchema.optional(),
  maxFixRounds: z.number().int().positive().max(20).optional(),
  coderFixAttempts: z.number().int().min(0).max(10).optional(),
  fixerEscalationAttempts: z.number().int().min(0).max(10).optional(),
  autoEscalateFailures: z.number().int().positive().max(20).optional(),
  maxParallelWorkers: parallelWorkersSchema.optional(),
  pilotFirstRequired: z.boolean().optional(),
  parallelResearchEnabled: z.boolean().optional(),
  waveTasks: z.array(plannedWaveTaskSchema).max(MOST_TASKS).optional().describe("Older form of cards; use cards"),
  uncommittedChanges: uncommittedChangesModeSchema.optional().describe(
    "Leave it out first. When the source folder has uncommitted files the start is refused with their list; then repeat the call with include when the task builds on them, or leave when they are other work",
  ),
  startRef: startRefSchema.optional().describe(
    "Branch or commit to start from, for example the branch of an earlier run that is not merged yet",
  ),
});
export type HandoffStartPipelineInput = z.infer<typeof handoffStartPipelineInputSchema>;
export type HandoffStartPipelineCallInput = z.input<typeof handoffStartPipelineInputSchema>;

export const handoffLiveCheckSchema = handoffLiveSchema.extend({
  nodeId: z.string().min(1).max(160),
  /** waiting: the program still looks. for_owner: only a person can tell. */
  state: z.enum(["waiting", "seen", "not_seen", "for_owner"]),
  note: z.string().max(300).nullable(),
});
export type HandoffLiveCheck = z.infer<typeof handoffLiveCheckSchema>;

/** One agent may write 1000 characters; several may need something at once, and none of it may be cut off. */
export const OWNER_NEED_MAX_CHARS = 8000;
export const OUTCOME_MAX_CHARS = 8000;

/** What the owner answered when a run had stopped. */
export const handoffOwnerAnswerSchema = z.strictObject({
  /** What the run had waited for; null when it stopped without a question. */
  question: z.string().min(1).nullable(),
  /** No limit here: hiding a secret may lengthen the text, and a run that cannot be read blocks every list of runs. */
  answer: z.string().min(1),
  stage: handoffStageSchema,
  answeredAt: z.number().int().nonnegative(),
});
export type HandoffOwnerAnswer = z.infer<typeof handoffOwnerAnswerSchema>;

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
  /** Null when the caller gave none, and for runs stored before v1.20.0. */
  ownerWords: z.string().min(1).nullable().default(null),
  milestone: z.string().min(1).nullable().default(null),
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
  ownerNeed: z.string().min(1).max(OWNER_NEED_MAX_CHARS).nullable().default(null),
  ownerAnswers: z.array(handoffOwnerAnswerSchema).default([]),
  /** Null for runs stored before v1.11.0 and for texts, documents and research: they keep the fixed stages. */
  routePlan: handoffRoutePlanSchema.nullable().default(null),
  /** Whose settings and memory hold. Null for runs stored before v1.22.0 that nobody has traced. */
  section: sectionPlaceSchema.nullable().default(null),
  /** Null for runs stored before v1.10.0; they work in the source folder. */
  runWorkspace: runWorkspaceSchema.nullable().default(null),
  /** The change file of the latest checks; reviewers read it. Null when it could not be written. */
  reviewChange: reviewChangeSchema.nullable().default(null),
  waveTasks: z.array(handoffWaveTaskSchema),
  /** No longer part of `waveTasks`. */
  setAside: z.array(handoffSetAsideSchema).max(60).default([]),
  /** What is looked at on the running product after delivery. */
  liveChecks: z.array(handoffLiveCheckSchema).max(200).default([]),
  /** Where the finished work went and what is still open, as the chat was told. Null for runs that ended before v1.22.0. */
  outcome: z.string().min(1).max(OUTCOME_MAX_CHARS).nullable().default(null),
  /** Null when the run opened none, and for runs that ended before v1.22.0. */
  pullRequest: runPullRequestSchema.nullable().default(null),
  /** Set once somebody undid the delivered work in git. */
  revert: runRevertSchema.nullable().default(null),
  error: z.string().min(1).nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  completedAt: z.number().int().nonnegative().nullable(),
});
export type HandoffPipelineRecord = z.input<typeof handoffPipelineRecordSchema>;
export type HandoffPipelineRecordInput = z.input<typeof handoffPipelineRecordSchema>;

/** What an agent itself said about stopping for the owner. */
export const handoffOwnerStopSchema = z.strictObject({
  reason: handoffHumanStopReasonSchema,
  /** Beside "none" it is a question the owner has answered. */
  need: z.string().nullable(),
});
export type HandoffOwnerStop = z.infer<typeof handoffOwnerStopSchema>;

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
  /** Null when the agent said nothing about it; its wording is then looked at. */
  ownerStop: handoffOwnerStopSchema.nullable().optional(),
  /** `STAGE_FORM_VERSION` when its chat began; null for chats from before v1.20.0. */
  formVersion: z.number().int().nonnegative().nullable().optional(),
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
  /** Only for code tasks. */
  routeSize: handoffRouteSizeSchema.optional(),
  /** Files the request and its tasks name. */
  knownPaths: z.array(z.string().min(1)).max(400).optional(),
  sizeTier: z.enum(["small", "medium", "large"]),
  riskTier: z.enum(["low", "medium", "high"]),
  designNeeded: z.boolean(),
  quickLoopEligible: z.boolean().optional(),
  /** A feature that goes to one coder without research and architect. */
  directToCoder: z.boolean().optional(),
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
  /** How many there really are: the list holds only the first ones. */
  uncommittedFileCount: z.number().int().nonnegative().optional(),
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
  /** Only finished runs whose pull request the owner has not released yet. */
  waitsForRelease: z.literal(true).optional(),
  limit: z.number().int().positive().max(200).default(50),
});
export type HandoffListPipelinesInput = z.infer<typeof handoffListPipelinesInputSchema>;
export type HandoffListPipelinesCallInput = z.input<typeof handoffListPipelinesInputSchema>;

export const handoffListPipelinesOutputSchema = z.array(handoffPipelineRecordSchema);
export type HandoffListPipelinesOutput = z.input<typeof handoffListPipelinesOutputSchema>;
export type HandoffListPipelinesOutputInput = z.input<typeof handoffListPipelinesOutputSchema>;

export const handoffPauseOrResumeInputSchema = z.strictObject({
  runId: z.string().min(1).max(160),
  /**
   * `continue` repeats stopped checks or starts one more round of work; `advance` accepts the state as it is; `close` ends
   * a run nobody needs, delivers nothing and leaves its files where they are.
   */
  action: z.enum(["pause", "resume", "advance", "retry", "continue", "close"]),
  /** `updatedAt` of the run whose buttons the owner saw. A press is an answer to that state and to no later one. */
  seenUpdatedAt: z.number().int().nonnegative().optional(),
  /** What the owner answers to the question of the run, in their own words. The next agent gets it. */
  answer: z.string().trim().min(1).max(4000).optional(),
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

/** The owner's yes to a finished run whose pull request waits. No tool and no command of an agent offers it. */
export const handoffReleaseInputSchema = z.strictObject({ runId: z.string().min(1).max(160) });
export type HandoffReleaseInput = z.infer<typeof handoffReleaseInputSchema>;
