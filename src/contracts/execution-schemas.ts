import { z } from "zod";
import { handoffStageSchema } from "./handoff-schemas";

export const attemptStatusSchema = z.enum([
  "queued",
  "running",
  "stalled",
  "failover",
  "completed",
  "failed",
  "moot",
  "quarantined_taint",
]);
export type AttemptStatus = z.infer<typeof attemptStatusSchema>;
export type AttemptStatusInput = z.input<typeof attemptStatusSchema>;

export const providerQuarantineStateSchema = z.enum(["healthy", "quarantined", "probing"]);
export type ProviderQuarantineState = z.infer<typeof providerQuarantineStateSchema>;
export type ProviderQuarantineStateInput = z.input<typeof providerQuarantineStateSchema>;

export const providerFailureReasonSchema = z.enum([
  "quota_429",
  "stall_90s",
  "auth_error",
  "endpoint_down",
]);
export type ProviderFailureReason = z.infer<typeof providerFailureReasonSchema>;
export type ProviderFailureReasonInput = z.input<typeof providerFailureReasonSchema>;

export const specDeltaKindSchema = z.enum([
  "path_expansion",
  "promise_clarification",
  "moot_evidence",
  "dependency_discovered",
]);
export type SpecDeltaKind = z.infer<typeof specDeltaKindSchema>;
export type SpecDeltaKindInput = z.input<typeof specDeltaKindSchema>;

export const specDeltaStatusSchema = z.enum(["pending", "accepted_recompiled", "rejected"]);
export type SpecDeltaStatus = z.infer<typeof specDeltaStatusSchema>;
export type SpecDeltaStatusInput = z.input<typeof specDeltaStatusSchema>;

export const specDeltaResolverRoleSchema = z.enum(["pm_room", "human", "worker"]);
export type SpecDeltaResolverRole = z.infer<typeof specDeltaResolverRoleSchema>;
export type SpecDeltaResolverRoleInput = z.input<typeof specDeltaResolverRoleSchema>;

export const heartbeatNextStatusSchema = z.enum(["completed", "failed"]);
export type HeartbeatNextStatus = z.infer<typeof heartbeatNextStatusSchema>;
export type HeartbeatNextStatusInput = z.input<typeof heartbeatNextStatusSchema>;

export const poolSchedulerLimitsSchema = z.strictObject({
  maxConcurrentWorkers: z.number().int().min(1).max(32).default(4),
  maxActiveReviewSlots: z.number().int().min(1).max(8).default(2),
  stallTimeoutMs: z.number().int().min(1000).max(600000).default(90000),
  providerQuarantineMs: z.number().int().min(1000).max(3600000).default(900000),
  pilotFirstRequired: z.boolean().default(true),
});
export type PoolSchedulerLimits = z.infer<typeof poolSchedulerLimitsSchema>;
export type PoolSchedulerLimitsInput = z.input<typeof poolSchedulerLimitsSchema>;

export const executionAttemptRecordSchema = z.strictObject({
  attemptId: z.string().min(1),
  runId: z.string().min(1),
  nodeId: z.string().min(1),
  waveIndex: z.number().int().nonnegative(),
  attemptNumber: z.number().int().positive(),
  fencingToken: z.string().regex(/^[0-9a-f]{32}$/),
  isPilot: z.boolean(),
  providerGroup: z.string().min(1),
  modelId: z.string().min(1),
  worktreePath: z.string().min(1),
  branchName: z.string().min(1),
  baseSha: z.string().min(1),
  status: attemptStatusSchema,
  lastHeartbeatAt: z.number().int().nonnegative(),
  startedAt: z.number().int().nonnegative(),
  endedAt: z.number().int().nonnegative().nullable(),
  terminationReason: z.string().min(1).nullable(),
});
export type ExecutionAttemptRecord = z.infer<typeof executionAttemptRecordSchema>;
export type ExecutionAttemptRecordInput = z.input<typeof executionAttemptRecordSchema>;

export const providerQuarantineRecordSchema = z.strictObject({
  providerGroup: z.string().min(1),
  state: providerQuarantineStateSchema,
  failureReason: providerFailureReasonSchema.nullable(),
  recentDelivered: z.number().nonnegative(),
  recentFailed: z.number().nonnegative(),
  quarantinedUntil: z.number().int().nonnegative().nullable(),
  updatedAt: z.number().int().nonnegative(),
});
export type ProviderQuarantineRecord = z.infer<typeof providerQuarantineRecordSchema>;
export type ProviderQuarantineRecordInput = z.input<typeof providerQuarantineRecordSchema>;

export const nodeArtifactConsumeRecordSchema = z.strictObject({
  edgeId: z.string().min(1),
  runId: z.string().min(1),
  consumerNodeId: z.string().min(1),
  producerNodeId: z.string().min(1),
  artifactSha: z.string().min(1),
  recordedAt: z.number().int().nonnegative(),
});
export type NodeArtifactConsumeRecord = z.infer<typeof nodeArtifactConsumeRecordSchema>;
export type NodeArtifactConsumeRecordInput = z.input<typeof nodeArtifactConsumeRecordSchema>;

export const specDeltaProposalRecordSchema = z.strictObject({
  proposalId: z.string().min(1),
  runId: z.string().min(1),
  sourceAttemptId: z.string().min(1),
  nodeId: z.string().min(1),
  baseContractSha: z.string().min(1),
  deltaKind: specDeltaKindSchema,
  rationale: z.string().min(1),
  patch: z.record(z.string(), z.unknown()),
  status: specDeltaStatusSchema,
  resolvedBy: z.string().min(1).nullable(),
  createdAt: z.number().int().nonnegative(),
  resolvedAt: z.number().int().nonnegative().nullable(),
});
export type SpecDeltaProposalRecord = z.infer<typeof specDeltaProposalRecordSchema>;
export type SpecDeltaProposalRecordInput = z.input<typeof specDeltaProposalRecordSchema>;

export const airlockTaintedEdgeSchema = z.strictObject({
  producerNodeId: z.string().min(1),
  consumerNodeId: z.string().min(1),
  artifactSha: z.string().min(1),
});
export type AirlockTaintedEdge = z.infer<typeof airlockTaintedEdgeSchema>;
export type AirlockTaintedEdgeInput = z.input<typeof airlockTaintedEdgeSchema>;

export const airlockContainmentResultSchema = z.strictObject({
  alertNodeId: z.string().min(1),
  quarantinedNodeIds: z.array(z.string().min(1)),
  preservedHealthyNodeIds: z.array(z.string().min(1)),
  taintedEdges: z.array(airlockTaintedEdgeSchema),
  summary: z.string().min(1),
});
export type AirlockContainmentResult = z.infer<typeof airlockContainmentResultSchema>;
export type AirlockContainmentResultInput = z.input<typeof airlockContainmentResultSchema>;

export const workerSecretScanModeSchema = z.enum(["added-diff-lines", "untracked-files"]);
export type WorkerSecretScanMode = z.infer<typeof workerSecretScanModeSchema>;

export const secretLeakFindingSchema = z.strictObject({
  file: z.string().min(1).max(1000),
  line: z.number().int().positive(),
  rule: z.string().min(1).max(160),
  /** Short commit id when the finding comes from a scan of unpushed commits. */
  commit: z.string().regex(/^[0-9a-f]{7,64}$/).optional(),
});
export type SecretLeakFinding = z.infer<typeof secretLeakFindingSchema>;

export const workerSecretScanResultSchema = z.strictObject({
  findings: z.array(secretLeakFindingSchema).max(200),
  findingCount: z.number().int().nonnegative(),
  findingsTruncated: z.boolean(),
  scanErrors: z.array(z.string().min(1).max(500)).max(20),
  scanErrorCount: z.number().int().nonnegative(),
  scanErrorsTruncated: z.boolean(),
  scannedUntrackedFiles: z.number().int().nonnegative(),
});
export type WorkerSecretScanResult = z.infer<typeof workerSecretScanResultSchema>;

export const runZeroLeakWorkerHostInputSchema = z.strictObject({
  workspaceRoot: z.string().min(1),
  argv: z.array(z.string().min(1)).min(1),
  timeoutMs: z.number().int().min(100).max(600000).default(30000),
  extraSafeEnv: z.record(z.string(), z.string()).optional(),
  secretScanMode: workerSecretScanModeSchema.optional(),
});
export type RunZeroLeakWorkerHostInput = z.infer<typeof runZeroLeakWorkerHostInputSchema>;
export type RunZeroLeakWorkerHostCallInput = z.input<typeof runZeroLeakWorkerHostInputSchema>;

export const runZeroLeakWorkerHostOutputSchema = z.strictObject({
  launched: z.boolean(),
  exitCode: z.number().int().nullable(),
  timedOut: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  exposedEnvKeys: z.array(z.string()),
  stdoutSnippet: z.string(),
  stderrSnippet: z.string(),
  stdoutTruncated: z.boolean().optional(),
  stderrTruncated: z.boolean().optional(),
  secretScan: workerSecretScanResultSchema.optional(),
});
export type RunZeroLeakWorkerHostOutput = z.infer<typeof runZeroLeakWorkerHostOutputSchema>;
export type RunZeroLeakWorkerHostOutputInput = z.input<typeof runZeroLeakWorkerHostOutputSchema>;

export const scanAddedSecretsInputSchema = z.strictObject({
  workspaceRoot: z.string().min(1),
  target: z.enum(["worktree", "commit-range", "unpushed-commits"]).default("worktree"),
  hasHead: z.boolean().default(true),
  /** Whether target "worktree" also reads staged content that is no longer in the files. */
  includeIndex: z.boolean().default(true),
  /** Full commit id whose history is scanned by target "unpushed-commits". */
  commit: z.string().regex(/^[0-9a-f]{40,64}$/i).optional(),
  /** Commits the push destination already has; their history is not scanned again. */
  excludeCommits: z.array(z.string().regex(/^[0-9a-f]{40,64}$/i)).max(8).default([]),
  commitRange: z.string().regex(/^[0-9a-fA-F]{4,64}\.\.[0-9a-fA-F]{4,64}$/).optional(),
  timeoutMs: z.number().int().min(100).max(180000).default(60000),
});
export type ScanAddedSecretsInput = z.infer<typeof scanAddedSecretsInputSchema>;
export type ScanAddedSecretsCallInput = z.input<typeof scanAddedSecretsInputSchema>;

export const scanAddedSecretsResultSchema = workerSecretScanResultSchema.extend({
  durationMs: z.number().int().nonnegative(),
});
export type ScanAddedSecretsResult = z.infer<typeof scanAddedSecretsResultSchema>;

export const probeWorkerProcessHostInputSchema = z.strictObject({
  pid: z.number().int().positive(),
});
export type ProbeWorkerProcessHostInput = z.infer<typeof probeWorkerProcessHostInputSchema>;
export type ProbeWorkerProcessHostCallInput = z.input<typeof probeWorkerProcessHostInputSchema>;

export const probeWorkerProcessHostOutputSchema = z.strictObject({
  pid: z.number().int().positive(),
  alive: z.boolean(),
});
export type ProbeWorkerProcessHostOutput = z.infer<typeof probeWorkerProcessHostOutputSchema>;
export type ProbeWorkerProcessHostOutputInput = z.input<typeof probeWorkerProcessHostOutputSchema>;

export const watchdogTickActionSchema = z.strictObject({
  attemptId: z.string().min(1),
  nodeId: z.string().min(1),
  providerGroup: z.string().min(1),
  probeState: z.enum(["alive_progressing", "stalled_90s", "quota_exhausted", "process_gone"]),
  action: z.enum(["renew_lease", "quarantine_and_failover"]),
  failureReason: providerFailureReasonSchema.nullable(),
  quarantinedUntil: z.number().int().nonnegative().nullable(),
  failoverProviderGroup: z.string().min(1).nullable(),
});
export type WatchdogTickAction = z.infer<typeof watchdogTickActionSchema>;
export type WatchdogTickActionInput = z.input<typeof watchdogTickActionSchema>;

export const execDispatchNodeInputSchema = z.strictObject({
  runId: z.string().min(1),
  nodeId: z.string().min(1),
  waveIndex: z.number().int().nonnegative(),
  isPilot: z.boolean().default(false),
  pilotNodeId: z.string().min(1).nullable().optional(),
  pilotClosed: z.boolean().optional(),
  providerGroup: z.string().min(1).optional(),
  modelId: z.string().min(1),
  worktreePath: z.string().min(1),
  branchName: z.string().min(1),
  baseSha: z.string().min(1),
  candidateProviders: z.array(z.string().min(1)).optional(),
  activeReviewSlots: z.number().int().nonnegative().optional(),
  limits: poolSchedulerLimitsSchema.partial().optional(),
});
export type ExecDispatchNodeInput = z.infer<typeof execDispatchNodeInputSchema>;
export type ExecDispatchNodeCallInput = z.input<typeof execDispatchNodeInputSchema>;

export const execDispatchNodeToolInputSchema = execDispatchNodeInputSchema.omit({
  pilotNodeId: true,
  pilotClosed: true,
  activeReviewSlots: true,
  limits: true,
});
export type ExecDispatchNodeToolInput = z.infer<typeof execDispatchNodeToolInputSchema>;
export type ExecDispatchNodeToolCallInput = z.input<typeof execDispatchNodeToolInputSchema>;

export const execDispatchNodeOutputSchema = z.strictObject({
  ok: z.boolean(),
  reasonCode: z.string().min(1),
  attempt: executionAttemptRecordSchema.nullable(),
  selectedProviderGroup: z.string().min(1).nullable(),
  promotedProbingGroups: z.array(z.string().min(1)),
});
export type ExecDispatchNodeOutput = z.infer<typeof execDispatchNodeOutputSchema>;
export type ExecDispatchNodeOutputInput = z.input<typeof execDispatchNodeOutputSchema>;

export const execHeartbeatInputSchema = z.strictObject({
  attemptId: z.string().min(1),
  fencingToken: z.string().min(1),
  nextStatus: heartbeatNextStatusSchema.optional(),
  terminationReason: z.string().min(1).optional(),
});
export type ExecHeartbeatInput = z.infer<typeof execHeartbeatInputSchema>;
export type ExecHeartbeatCallInput = z.input<typeof execHeartbeatInputSchema>;

export const execHeartbeatOutputSchema = z.strictObject({
  ok: z.boolean(),
  reasonCode: z.string().min(1),
  attempt: executionAttemptRecordSchema.nullable(),
});
export type ExecHeartbeatOutput = z.infer<typeof execHeartbeatOutputSchema>;
export type ExecHeartbeatOutputInput = z.input<typeof execHeartbeatOutputSchema>;

export const execReportedFailureSchema = z.strictObject({
  attemptId: z.string().min(1),
  reason: providerFailureReasonSchema,
});
export type ExecReportedFailure = z.infer<typeof execReportedFailureSchema>;
export type ExecReportedFailureInput = z.input<typeof execReportedFailureSchema>;

export const execWatchdogTickInputSchema = z.strictObject({
  runId: z.string().min(1),
  nowMs: z.number().int().nonnegative().optional(),
  limits: poolSchedulerLimitsSchema.partial().optional(),
  reportedFailures: z.array(execReportedFailureSchema).optional(),
});
export type ExecWatchdogTickInput = z.infer<typeof execWatchdogTickInputSchema>;
export type ExecWatchdogTickCallInput = z.input<typeof execWatchdogTickInputSchema>;

export const execWatchdogTickToolInputSchema = execWatchdogTickInputSchema.omit({
  nowMs: true,
  limits: true,
});
export type ExecWatchdogTickToolInput = z.infer<typeof execWatchdogTickToolInputSchema>;
export type ExecWatchdogTickToolCallInput = z.input<typeof execWatchdogTickToolInputSchema>;

export const execWatchdogTickOutputSchema = z.strictObject({
  runId: z.string().min(1),
  evaluatedCount: z.number().int().nonnegative(),
  quarantinedProviders: z.array(z.string().min(1)),
  promotedProbingGroups: z.array(z.string().min(1)),
  actions: z.array(watchdogTickActionSchema),
});
export type ExecWatchdogTickOutput = z.infer<typeof execWatchdogTickOutputSchema>;
export type ExecWatchdogTickOutputInput = z.input<typeof execWatchdogTickOutputSchema>;

export const execReportArtifactConsumptionInputSchema = z.strictObject({
  runId: z.string().min(1),
  consumerNodeId: z.string().min(1),
  producerNodeId: z.string().min(1),
  artifactSha: z.string().min(1),
});
export type ExecReportArtifactConsumptionInput = z.infer<typeof execReportArtifactConsumptionInputSchema>;
export type ExecReportArtifactConsumptionCallInput = z.input<typeof execReportArtifactConsumptionInputSchema>;

export const execReportArtifactConsumptionOutputSchema = z.strictObject({
  ok: z.boolean(),
  edge: nodeArtifactConsumeRecordSchema,
});
export type ExecReportArtifactConsumptionOutput = z.infer<typeof execReportArtifactConsumptionOutputSchema>;
export type ExecReportArtifactConsumptionOutputInput = z.input<typeof execReportArtifactConsumptionOutputSchema>;

export const execTaintContainmentInputSchema = z.strictObject({
  runId: z.string().min(1),
  alertNodeId: z.string().min(1),
  waveNodeIds: z.array(z.string().min(1)).optional(),
  reason: z.string().min(1).optional(),
});
export type ExecTaintContainmentInput = z.infer<typeof execTaintContainmentInputSchema>;
export type ExecTaintContainmentCallInput = z.input<typeof execTaintContainmentInputSchema>;

export const execTaintContainmentOutputSchema = z.strictObject({
  ok: z.boolean(),
  containment: airlockContainmentResultSchema,
  quarantinedAttemptIds: z.array(z.string().min(1)),
});
export type ExecTaintContainmentOutput = z.infer<typeof execTaintContainmentOutputSchema>;
export type ExecTaintContainmentOutputInput = z.input<typeof execTaintContainmentOutputSchema>;

export const execSubmitSpecDeltaInputSchema = z.strictObject({
  runId: z.string().min(1),
  sourceAttemptId: z.string().min(1),
  nodeId: z.string().min(1),
  baseContractSha: z.string().min(1),
  deltaKind: specDeltaKindSchema,
  rationale: z.string(),
  patch: z.record(z.string(), z.unknown()),
});
export type ExecSubmitSpecDeltaInput = z.infer<typeof execSubmitSpecDeltaInputSchema>;
export type ExecSubmitSpecDeltaCallInput = z.input<typeof execSubmitSpecDeltaInputSchema>;

export const execSubmitSpecDeltaOutputSchema = z.strictObject({
  ok: z.boolean(),
  errors: z.array(z.string()),
  proposal: specDeltaProposalRecordSchema.nullable(),
});
export type ExecSubmitSpecDeltaOutput = z.infer<typeof execSubmitSpecDeltaOutputSchema>;
export type ExecSubmitSpecDeltaOutputInput = z.input<typeof execSubmitSpecDeltaOutputSchema>;

export const execResolveSpecDeltaInputSchema = z.strictObject({
  proposalId: z.string().min(1),
  status: z.enum(["accepted_recompiled", "rejected"]),
  resolverRole: z.string().min(1),
  resolvedBy: z.string().min(1),
});
export type ExecResolveSpecDeltaInput = z.infer<typeof execResolveSpecDeltaInputSchema>;
export type ExecResolveSpecDeltaCallInput = z.input<typeof execResolveSpecDeltaInputSchema>;

export const execResolveSpecDeltaOutputSchema = z.strictObject({
  ok: z.boolean(),
  reasonCode: z.string().min(1),
  proposal: specDeltaProposalRecordSchema.nullable(),
});
export type ExecResolveSpecDeltaOutput = z.infer<typeof execResolveSpecDeltaOutputSchema>;
export type ExecResolveSpecDeltaOutputInput = z.input<typeof execResolveSpecDeltaOutputSchema>;

export const execGetPoolStatusInputSchema = z.strictObject({
  runId: z.string().min(1),
  limits: poolSchedulerLimitsSchema.partial().optional(),
});
export type ExecGetPoolStatusInput = z.infer<typeof execGetPoolStatusInputSchema>;
export type ExecGetPoolStatusCallInput = z.input<typeof execGetPoolStatusInputSchema>;

export const execGetPoolStatusOutputSchema = z.strictObject({
  runId: z.string().min(1),
  limits: poolSchedulerLimitsSchema,
  activeSeats: z.number().int().nonnegative(),
  activeReviewSlots: z.number().int().nonnegative(),
  pilotNodeId: z.string().min(1).nullable(),
  pilotClosed: z.boolean(),
  attempts: z.array(executionAttemptRecordSchema),
  providers: z.array(providerQuarantineRecordSchema),
  artifactEdges: z.array(nodeArtifactConsumeRecordSchema),
  specDeltas: z.array(specDeltaProposalRecordSchema),
});
export type ExecGetPoolStatusOutput = z.infer<typeof execGetPoolStatusOutputSchema>;
export type ExecGetPoolStatusOutputInput = z.input<typeof execGetPoolStatusOutputSchema>;

export const execSpawnRoleThreadInputSchema = z.strictObject({
  projectId: z.string().min(1),
  environmentId: z.string().min(1).optional(),
  parentThreadId: z.string().min(1).max(160).optional(),
  role: z.enum(["pm-readonly", "research-readonly", "docs-writer", "code-worker", "critic"]),
  modelRole: z.string().min(1).max(64).optional(),
  providerId: z.string().min(1).max(120).optional(),
  model: z.string().min(1).max(200).optional(),
  reasoningLevel: z.string().min(1).max(64).optional(),
  serviceTier: z.string().min(1).max(64).optional(),
  threadKey: z.string().min(1).max(120),
  title: z.string().min(1).max(200),
  prompt: z.string().min(1).max(32000),
  /** Limits BB applies to an agent of a run; other callers keep the usual tools of the role. */
  access: z.enum(["review", "change", "explore"]).optional(),
  /** The stage of a run this agent works on; it then gets only the form for that stage's result. */
  stage: handoffStageSchema.optional(),
  runId: z.string().min(1).optional(),
  nodeId: z.string().min(1).optional(),
});
/** What an agent or the page may ask for. Only a run itself names a stage. */
export const execSpawnRoleThreadRequestSchema = execSpawnRoleThreadInputSchema.omit({ stage: true });
export type ExecSpawnRoleThreadInput = z.infer<typeof execSpawnRoleThreadInputSchema>;
export type ExecSpawnRoleThreadCallInput = z.input<typeof execSpawnRoleThreadInputSchema>;

export const execSpawnRoleThreadOutputSchema = z.strictObject({
  ok: z.boolean(),
  threadId: z.string().min(1),
  reused: z.boolean(),
  role: z.enum(["pm-readonly", "research-readonly", "docs-writer", "code-worker", "critic"]),
  modelRole: z.string().min(1).optional(),
  providerId: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  reasoningLevel: z.string().min(1).optional(),
  policyEnforcement: z.enum(["vk-enforced", "stock-advisory"]),
  via: z.enum(["vk-spawn-keyed", "stock-sqlite-key"]),
});
export type ExecSpawnRoleThreadOutput = z.infer<typeof execSpawnRoleThreadOutputSchema>;
export type ExecSpawnRoleThreadOutputInput = z.input<typeof execSpawnRoleThreadOutputSchema>;
