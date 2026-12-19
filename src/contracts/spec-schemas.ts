import { z } from "zod";
import {
  compiledWaveDagOutputSchema,
  routeKindSchema,
} from "./dag-schemas";

const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const GIT_COMMIT_SHA_REGEX = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
export const gitCommitShaSchema = z.string().regex(
  GIT_COMMIT_SHA_REGEX,
  "must be a 40- or 64-character hex git commit SHA",
);

export function isValidGitCommitSha(value: string | null | undefined): value is string {
  return typeof value === "string" && GIT_COMMIT_SHA_REGEX.test(value);
}

export const archonLayerRoleSchema = z.enum([
  "proposer",
  "blind_critic",
  "ranker",
  "weaver",
  "chairman",
  "plan_critic",
  "unit_test_generator",
  "unit_test_evaluator",
]);
export type ArchonLayerRole = z.infer<typeof archonLayerRoleSchema>;
export type ArchonLayerRoleInput = z.input<typeof archonLayerRoleSchema>;

export const scopeTierSchema = z.enum(["S1_MVP", "S2_V1", "S3_FULL"]);
export type ScopeTier = z.infer<typeof scopeTierSchema>;
export type ScopeTierInput = z.input<typeof scopeTierSchema>;

export const councilGateStageSchema = z.enum(["G2_spec", "G3_dag", "G4_critic"]);
export type CouncilGateStage = z.infer<typeof councilGateStageSchema>;
export type CouncilGateStageInput = z.input<typeof councilGateStageSchema>;

export const specRiskTagSchema = z.enum(["standard", "high_risk", "auth", "billing", "schema"]);
export type SpecRiskTag = z.infer<typeof specRiskTagSchema>;
export type SpecRiskTagInput = z.input<typeof specRiskTagSchema>;

export const specPolicyGateSchema = z.enum([
  "G4_critic",
  "TDD_fail_first",
  "Stage0_checks",
  "Review_gate",
  "Merge_judge",
]);
export type SpecPolicyGate = z.infer<typeof specPolicyGateSchema>;
export type SpecPolicyGateInput = z.input<typeof specPolicyGateSchema>;

export const councilLayerComponentSchema = z.strictObject({
  role: archonLayerRoleSchema,
  model: z.string().min(1),
  providerGroup: z.string().min(1),
  temperature: z.number().min(0).max(2),
  maxTokens: z.number().int().positive(),
  samples: z.number().int().min(1).max(5),
  topK: z.number().int().min(1).optional(),
  useCritiques: z.boolean().optional(),
  lengthControl: z.boolean().optional(),
});
export type CouncilLayerComponent = z.infer<typeof councilLayerComponentSchema>;
export type CouncilLayerComponentInput = z.input<typeof councilLayerComponentSchema>;

export const stratifiedCouncilConfigSchema = z.strictObject({
  proposerCount: z.number().int().min(5).max(20),
  layers: z.array(z.array(councilLayerComponentSchema).min(1)).min(1),
  weaverTopK: z.number().int().min(1).max(10).default(5),
  chairmanModel: z.string().min(1),
  anonymizeStage2: z.literal(true),
});
export type StratifiedCouncilConfig = z.infer<typeof stratifiedCouncilConfigSchema>;
export type StratifiedCouncilConfigInput = z.input<typeof stratifiedCouncilConfigSchema>;

export const validationPromiseSchema = z.strictObject({
  promiseId: z.string().min(1),
  earsOrGwt: z.string().min(1),
  checkCommand: z.string().min(1),
  checkArgv: z.array(z.string().min(1)).min(1),
  cwdRelative: z.string().min(1).optional(),
  mustFailBeforeWork: z.boolean(),
  riskTag: specRiskTagSchema.default("standard"),
});
export type ValidationPromise = z.infer<typeof validationPromiseSchema>;
export type ValidationPromiseInput = z.input<typeof validationPromiseSchema>;

export const adrRefSchema = z.strictObject({
  adrId: z.string().min(1),
  title: z.string().min(1),
  decision: z.string().min(1),
  rejectedAlternatives: z.array(z.string().min(1)).min(1),
});
export type AdrRef = z.infer<typeof adrRefSchema>;
export type AdrRefInput = z.input<typeof adrRefSchema>;

export const scopeTierBlockSchema = z.strictObject({
  promiseIds: z.array(z.string().min(1)),
  summary: z.string().min(1),
  appetiteTurns: z.number().int().positive(),
});
export type ScopeTierBlock = z.infer<typeof scopeTierBlockSchema>;
export type ScopeTierBlockInput = z.input<typeof scopeTierBlockSchema>;

export const chairmanScopeTiersSchema = z.strictObject({
  s1Mvp: scopeTierBlockSchema,
  s2V1: scopeTierBlockSchema,
  s3FullDod: scopeTierBlockSchema,
  noGos: z.array(z.string().min(1)).min(1),
  validationContract: z.array(validationPromiseSchema).min(1),
  adrRefs: z.array(adrRefSchema),
});
export type ChairmanScopeTiers = z.infer<typeof chairmanScopeTiersSchema>;
export type ChairmanScopeTiersInput = z.input<typeof chairmanScopeTiersSchema>;

export const councilProposalInputSchema = z.strictObject({
  modelId: z.string().min(1),
  providerGroup: z.string().min(1),
  summary: z.string().min(1),
  proposedPromises: z.array(validationPromiseSchema),
  proposedNoGos: z.array(z.string().min(1)),
  proposedAdrs: z.array(adrRefSchema),
  estimatedLocDelta: z.number().int().nonnegative(),
});
export type CouncilProposalInput = z.infer<typeof councilProposalInputSchema>;
export type CouncilProposalInputWire = z.input<typeof councilProposalInputSchema>;

export const councilCritiqueInputSchema = z.strictObject({
  criticModelId: z.string().min(1),
  criticProviderGroup: z.string().min(1),
  ranking: z.array(z.string().min(1)).min(1),
  rationale: z.string().min(1),
});
export type CouncilCritiqueInput = z.infer<typeof councilCritiqueInputSchema>;
export type CouncilCritiqueInputWire = z.input<typeof councilCritiqueInputSchema>;

export const aggregateRankEntrySchema = z.strictObject({
  anonLabel: z.string().min(1),
  modelRef: z.string().min(1),
  averageRank: z.number(),
  bordaScore: z.number(),
  voteCount: z.number().int().nonnegative(),
});
export type AggregateRankEntry = z.infer<typeof aggregateRankEntrySchema>;
export type AggregateRankEntryInput = z.input<typeof aggregateRankEntrySchema>;

export const councilSessionStatusSchema = z.enum(["running", "completed", "failed"]);
export type CouncilSessionStatus = z.infer<typeof councilSessionStatusSchema>;
export type CouncilSessionStatusInput = z.input<typeof councilSessionStatusSchema>;

export const councilSessionSummarySchema = z.strictObject({
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  gateStage: councilGateStageSchema,
  pipelineConfig: stratifiedCouncilConfigSchema,
  chairmanModel: z.string().min(1),
  status: councilSessionStatusSchema,
  labelMap: z.record(z.string().min(1), z.string().min(1)),
  aggregateRanks: z.array(aggregateRankEntrySchema),
  synthesis: chairmanScopeTiersSchema.nullable(),
  entryCount: z.number().int().nonnegative(),
  cacheHitCount: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type CouncilSessionSummary = z.infer<typeof councilSessionSummarySchema>;
export type CouncilSessionSummaryInput = z.input<typeof councilSessionSummarySchema>;

export const smartDagNodeDraftSchema = z.strictObject({
  nodeId: z.string().min(1),
  title: z.string().min(1),
  dependsOn: z.array(z.string().min(1)),
  ownsPaths: z.array(z.string().min(1)).min(1),
  tracer: z.boolean(),
  riskTags: z.array(specRiskTagSchema),
  requiredGates: z.array(specPolicyGateSchema),
  specPromiseIds: z.array(z.string().min(1)).optional(),
});
export type SmartDagNodeDraft = z.infer<typeof smartDagNodeDraftSchema>;
export type SmartDagNodeDraftInput = z.input<typeof smartDagNodeDraftSchema>;

export const smartDagNodeSchema = smartDagNodeDraftSchema;
export type SmartDagNode = z.infer<typeof smartDagNodeSchema>;
export type SmartDagNodeInput = z.input<typeof smartDagNodeSchema>;

export const smartDagMutationIntoNodeSchema = z.strictObject({
  nodeId: z.string().min(1),
  title: z.string().min(1),
  ownsPaths: z.array(z.string().min(1)).min(1),
  tracer: z.boolean().optional(),
  riskTags: z.array(specRiskTagSchema).optional(),
  requiredGates: z.array(specPolicyGateSchema).optional(),
  specPromiseIds: z.array(z.string().min(1)).optional(),
});
export type SmartDagMutationIntoNode = z.infer<typeof smartDagMutationIntoNodeSchema>;
export type SmartDagMutationIntoNodeInput = z.input<typeof smartDagMutationIntoNodeSchema>;

export const smartDagMutationKindSchema = z.enum(["split", "select", "merge", "add"]);
export type SmartDagMutationKind = z.infer<typeof smartDagMutationKindSchema>;
export type SmartDagMutationKindInput = z.input<typeof smartDagMutationKindSchema>;

export const smartDagSplitMutationSchema = z.strictObject({
  op: z.literal("split"),
  targetNodeId: z.string().min(1),
  intoNodes: z.array(smartDagMutationIntoNodeSchema).min(2),
  reason: z.string().min(1),
});
export type SmartDagSplitMutation = z.infer<typeof smartDagSplitMutationSchema>;
export type SmartDagSplitMutationInput = z.input<typeof smartDagSplitMutationSchema>;

export const smartDagSelectMutationSchema = z.strictObject({
  op: z.literal("select"),
  keepNodeIds: z.array(z.string().min(1)).min(1),
  dropNodeIds: z.array(z.string().min(1)).min(1),
  reason: z.string().min(1),
});
export type SmartDagSelectMutation = z.infer<typeof smartDagSelectMutationSchema>;
export type SmartDagSelectMutationInput = z.input<typeof smartDagSelectMutationSchema>;

export const smartDagMergeMutationSchema = z.strictObject({
  op: z.literal("merge"),
  sourceNodeIds: z.array(z.string().min(1)).min(2),
  mergedNodeId: z.string().min(1),
  mergedTitle: z.string().min(1),
  specPromiseIds: z.array(z.string().min(1)).optional(),
  reason: z.string().min(1),
});
export type SmartDagMergeMutation = z.infer<typeof smartDagMergeMutationSchema>;
export type SmartDagMergeMutationInput = z.input<typeof smartDagMergeMutationSchema>;

export const smartDagAddMutationSchema = z.strictObject({
  op: z.literal("add"),
  nodeId: z.string().min(1),
  title: z.string().min(1),
  dependsOn: z.array(z.string().min(1)),
  ownsPaths: z.array(z.string().min(1)).min(1),
  tracer: z.boolean().optional(),
  riskTags: z.array(specRiskTagSchema).optional(),
  requiredGates: z.array(specPolicyGateSchema).optional(),
  specPromiseIds: z.array(z.string().min(1)).optional(),
  reason: z.string().min(1),
});
export type SmartDagAddMutation = z.infer<typeof smartDagAddMutationSchema>;
export type SmartDagAddMutationInput = z.input<typeof smartDagAddMutationSchema>;

export const smartDagMutationOpSchema = z.discriminatedUnion("op", [
  smartDagSplitMutationSchema,
  smartDagSelectMutationSchema,
  smartDagMergeMutationSchema,
  smartDagAddMutationSchema,
]);
export type SmartDagMutationOp = z.infer<typeof smartDagMutationOpSchema>;
export type SmartDagMutationOpInput = z.input<typeof smartDagMutationOpSchema>;

export const forkDiffSummarySchema = z.strictObject({
  sharedNodeIds: z.array(z.string().min(1)),
  addedNodeIds: z.array(z.string().min(1)),
  removedNodeIds: z.array(z.string().min(1)),
  modifiedNodeIds: z.array(z.string().min(1)),
  reusablePrefixRatio: z.number().min(0).max(1),
  compiledContractSha: z.string().min(1).nullable().optional(),
  snapshotNodes: z.array(smartDagNodeSchema).optional(),
});
export type ForkDiffSummary = z.infer<typeof forkDiffSummarySchema>;
export type ForkDiffSummaryInput = z.input<typeof forkDiffSummarySchema>;

export const agentproofDfaViolationCodeSchema = z.enum([
  "unguarded_high_risk_node",
  "missing_tdd_lock",
  "missing_g4_critic",
  "missing_review_gate",
  "structural_dead_end",
]);
export type AgentproofDfaViolationCode = z.infer<typeof agentproofDfaViolationCodeSchema>;
export type AgentproofDfaViolationCodeInput = z.input<typeof agentproofDfaViolationCodeSchema>;

export const agentproofDfaViolationSchema = z.strictObject({
  code: agentproofDfaViolationCodeSchema,
  nodeId: z.string(),
  detail: z.string(),
});
export type AgentproofDfaViolation = z.infer<typeof agentproofDfaViolationSchema>;
export type AgentproofDfaViolationInput = z.input<typeof agentproofDfaViolationSchema>;

export const agentproofDfaResultSchema = z.strictObject({
  passed: z.boolean(),
  checkedNodeCount: z.number().int().nonnegative(),
  violations: z.array(agentproofDfaViolationSchema),
});
export type AgentproofDfaResult = z.infer<typeof agentproofDfaResultSchema>;
export type AgentproofDfaResultInput = z.input<typeof agentproofDfaResultSchema>;

export const agentproofDfaPhaseSchema = z.enum(["planning", "dispatch"]);
export type AgentproofDfaPhase = z.infer<typeof agentproofDfaPhaseSchema>;
export type AgentproofDfaPhaseInput = z.input<typeof agentproofDfaPhaseSchema>;

export const planCriticFindingCodeSchema = z.enum([
  "spec_goldplating",
  "unmapped_node",
  "excessive_abstraction",
  "model_family_collision",
]);
export type PlanCriticFindingCode = z.infer<typeof planCriticFindingCodeSchema>;
export type PlanCriticFindingCodeInput = z.input<typeof planCriticFindingCodeSchema>;

export const planCriticFindingSchema = z.strictObject({
  code: planCriticFindingCodeSchema,
  detail: z.string().min(1),
});
export type PlanCriticFinding = z.infer<typeof planCriticFindingSchema>;
export type PlanCriticFindingInput = z.input<typeof planCriticFindingSchema>;

export const planCriticSimplicityAssessmentSchema = z.strictObject({
  estimatedLocDelta: z.number().int().nonnegative(),
  promiseCount: z.number().int().nonnegative(),
  locPerPromise: z.number().nonnegative(),
  simplicityPass: z.boolean(),
  simplificationSuggestions: z.array(z.string().min(1)),
});
export type PlanCriticSimplicityAssessment = z.infer<typeof planCriticSimplicityAssessmentSchema>;
export type PlanCriticSimplicityAssessmentInput = z.input<typeof planCriticSimplicityAssessmentSchema>;

export const planCriticVerdictSchema = z.strictObject({
  verdict: z.enum(["approved", "rejected"]),
  criticModel: z.string().min(1),
  criticProviderGroup: z.string().min(1),
  chairmanModel: z.string().min(1),
  chairmanProviderGroup: z.string().min(1),
  modelFamilyInverted: z.boolean(),
  antiBloatFindings: z.array(planCriticFindingSchema),
  simplicityAssessment: planCriticSimplicityAssessmentSchema,
  blockingReasons: z.array(z.string().min(1)),
  boundContractSha: z.string().min(1).nullable().optional(),
  boundDagNodeIds: z.array(z.string().min(1)).optional(),
  boundSpecVersion: z.number().int().positive().optional(),
});
export type PlanCriticVerdict = z.infer<typeof planCriticVerdictSchema>;
export type PlanCriticVerdictInput = z.input<typeof planCriticVerdictSchema>;

export const specCriticVerdictStatusSchema = z.enum(["pending", "approved", "rejected"]);
export type SpecCriticVerdictStatus = z.infer<typeof specCriticVerdictStatusSchema>;
export type SpecCriticVerdictStatusInput = z.input<typeof specCriticVerdictStatusSchema>;

export const tddLockStatusSchema = z.enum(["pending", "red_confirmed", "green_violation", "error"]);
export type TddLockStatus = z.infer<typeof tddLockStatusSchema>;
export type TddLockStatusInput = z.input<typeof tddLockStatusSchema>;

export const tddCommandSpecSchema = z.strictObject({
  promiseId: z.string().min(1).optional(),
  label: z.string().min(1),
  argv: z.array(z.string().min(1)).min(1),
  cwdRelative: z.string().min(1).optional(),
  timeoutMs: z.number().int().min(100).max(120000).default(15000),
});
export type TddCommandSpec = z.infer<typeof tddCommandSpecSchema>;
export type TddCommandSpecInput = z.input<typeof tddCommandSpecSchema>;

export const tddPromiseCheckResultSchema = z.strictObject({
  promiseId: z.string(),
  command: z.string(),
  argv: z.array(z.string()).optional(),
  launched: z.boolean(),
  exitCode: z.number().int().nullable(),
  timedOut: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  outputSnippet: z.string(),
  runnerFailureReason: z.string().min(1).nullable().optional(),
});
export type TddPromiseCheckResult = z.infer<typeof tddPromiseCheckResultSchema>;
export type TddPromiseCheckResultInput = z.input<typeof tddPromiseCheckResultSchema>;

export const tddRegressionCheckResultSchema = z.strictObject({
  label: z.string(),
  command: z.string(),
  argv: z.array(z.string()).optional(),
  launched: z.boolean(),
  exitCode: z.number().int().nullable(),
  timedOut: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  outputSnippet: z.string(),
  runnerFailureReason: z.string().min(1).nullable().optional(),
});
export type TddRegressionCheckResult = z.infer<typeof tddRegressionCheckResultSchema>;
export type TddRegressionCheckResultInput = z.input<typeof tddRegressionCheckResultSchema>;

export const tddFailFirstHostInputSchema = z.strictObject({
  workspaceRoot: z.string().min(1),
  promiseChecks: z.array(tddCommandSpecSchema).min(1).max(50),
  regressionChecks: z.array(tddCommandSpecSchema).max(50),
  expectedBaseCommitSha: gitCommitShaSchema.optional(),
  requireCleanGit: z.boolean().optional(),
  totalTimeoutMs: z.number().int().min(1000).max(600000).optional(),
});
export type TddFailFirstHostInput = z.infer<typeof tddFailFirstHostInputSchema>;
export type TddFailFirstHostCallInput = z.input<typeof tddFailFirstHostInputSchema>;

export const tddFailFirstHostOutputSchema = z.strictObject({
  status: z.enum(["red_confirmed", "green_violation", "runner_error"]),
  baseCommitSha: z.union([gitCommitShaSchema, z.literal("no-git-head"), z.literal("")]),
  promiseChecks: z.array(tddPromiseCheckResultSchema),
  regressionChecks: z.array(tddRegressionCheckResultSchema),
  summary: z.string(),
  baseCommitVerified: z.boolean().optional(),
  workingTreeClean: z.boolean().optional(),
  failureReasons: z.array(z.string().min(1)).optional(),
  attemptSeq: z.number().int().nonnegative().optional(),
  startedAt: z.number().int().nonnegative().optional(),
  boundContractSha: z.string().min(1).nullable().optional(),
  boundSpecSha256: z.string().min(1).optional(),
  boundWorkspaceRoot: z.string().min(1).optional(),
  pinnedBaselineCommitSha: gitCommitShaSchema.optional(),
  postRunClean: z.boolean().optional(),
});
export type TddFailFirstHostOutput = z.infer<typeof tddFailFirstHostOutputSchema>;
export type TddFailFirstHostOutputInput = z.input<typeof tddFailFirstHostOutputSchema>;

export const specAdrArtifactInputSchema = z.strictObject({
  adrId: z.string().min(1),
  filename: z.string().min(1),
  markdown: z.string().min(1),
});
export type SpecAdrArtifactInput = z.infer<typeof specAdrArtifactInputSchema>;
export type SpecAdrArtifactInputWire = z.input<typeof specAdrArtifactInputSchema>;

export const writeSpecArtifactsHostInputSchema = z.strictObject({
  workspaceRoot: z.string().min(1),
  runId: z.string().min(1),
  specMarkdown: z.string().min(1),
  adrs: z.array(specAdrArtifactInputSchema),
  version: z.number().int().positive().optional(),
});
export type WriteSpecArtifactsHostInput = z.infer<typeof writeSpecArtifactsHostInputSchema>;
export type WriteSpecArtifactsHostCallInput = z.input<typeof writeSpecArtifactsHostInputSchema>;

export const writeSpecArtifactsHostOutputSchema = z.strictObject({
  specPath: z.string().min(1),
  specSha256: sha256HexSchema,
  writtenAdrPaths: z.array(z.string().min(1)),
  baseCommitSha: z.union([gitCommitShaSchema, z.literal("no-git-head")]).optional(),
  versionedSpecPath: z.string().min(1).optional(),
  canonicalWorkspaceRoot: z.string().min(1).optional(),
});
export type WriteSpecArtifactsHostOutput = z.infer<typeof writeSpecArtifactsHostOutputSchema>;
export type WriteSpecArtifactsHostOutputInput = z.input<typeof writeSpecArtifactsHostOutputSchema>;

export const specDocumentRecordSchema = z.strictObject({
  specId: z.string().min(1),
  runId: z.string().min(1),
  version: z.number().int().positive(),
  specSha256: sha256HexSchema,
  scopeTier: scopeTierSchema,
  specMarkdownPath: z.string().min(1),
  validationContract: z.array(validationPromiseSchema),
  adrIds: z.array(z.string().min(1)),
  criticVerdict: specCriticVerdictStatusSchema,
  criticReport: planCriticVerdictSchema.nullable(),
  tddLockStatus: tddLockStatusSchema,
  tddReceipt: tddFailFirstHostOutputSchema.nullable(),
  createdAt: z.number().int().nonnegative(),
});
export type SpecDocumentRecord = z.infer<typeof specDocumentRecordSchema>;
export type SpecDocumentRecordInput = z.input<typeof specDocumentRecordSchema>;

export const specForkRecordSchema = z.strictObject({
  forkId: z.string().min(1),
  runId: z.string().min(1),
  parentForkId: z.string().min(1).nullable(),
  forkedAtSeq: z.number().int().nonnegative(),
  mutationOp: smartDagMutationKindSchema,
  mutationPayload: smartDagMutationOpSchema,
  resultingContractSha: sha256HexSchema,
  diffSummary: forkDiffSummarySchema,
  createdAt: z.number().int().nonnegative(),
});
export type SpecForkRecord = z.infer<typeof specForkRecordSchema>;
export type SpecForkRecordInput = z.input<typeof specForkRecordSchema>;

export const prefixCacheStatsSchema = z.strictObject({
  totalEntries: z.number().int().nonnegative(),
  totalInputTokens: z.number().int().nonnegative(),
  totalOutputTokens: z.number().int().nonnegative(),
});
export type PrefixCacheStats = z.infer<typeof prefixCacheStatsSchema>;
export type PrefixCacheStatsInput = z.input<typeof prefixCacheStatsSchema>;

export const featureExecutionUnlockSchema = z.strictObject({
  unlocked: z.boolean(),
  blockingReasons: z.array(z.string().min(1)),
});
export type FeatureExecutionUnlock = z.infer<typeof featureExecutionUnlockSchema>;
export type FeatureExecutionUnlockInput = z.input<typeof featureExecutionUnlockSchema>;

export const specRunCouncilInputSchema = z.strictObject({
  runId: z.string().min(1),
  gateStage: councilGateStageSchema,
  promptContext: z.string().min(1),
  config: stratifiedCouncilConfigSchema,
  proposals: z.array(councilProposalInputSchema).min(1).max(20),
  critiques: z.array(councilCritiqueInputSchema).min(1),
  chairmanSynthesis: chairmanScopeTiersSchema.optional(),
});
export type SpecRunCouncilInput = z.infer<typeof specRunCouncilInputSchema>;
export type SpecRunCouncilCallInput = z.input<typeof specRunCouncilInputSchema>;

export const specRunCouncilOutputSchema = z.strictObject({
  sessionId: z.string().min(1),
  labelMap: z.record(z.string().min(1), z.string().min(1)),
  aggregateRanks: z.array(aggregateRankEntrySchema),
  weaverTopLabels: z.array(z.string().min(1)),
  synthesis: chairmanScopeTiersSchema,
  cacheHits: z.number().int().nonnegative(),
  cacheMisses: z.number().int().nonnegative(),
});
export type SpecRunCouncilOutput = z.infer<typeof specRunCouncilOutputSchema>;
export type SpecRunCouncilOutputInput = z.input<typeof specRunCouncilOutputSchema>;

export const specGenerateDocInputSchema = z.strictObject({
  runId: z.string().min(1),
  workspaceRoot: z.string().min(1),
  hostId: z.string().min(1).optional(),
  title: z.string().min(1),
  scopeTier: scopeTierSchema,
  synthesis: chairmanScopeTiersSchema,
});
export type SpecGenerateDocInput = z.infer<typeof specGenerateDocInputSchema>;
export type SpecGenerateDocCallInput = z.input<typeof specGenerateDocInputSchema>;

export const specGenerateDocOutputSchema = specDocumentRecordSchema;
export type SpecGenerateDocOutput = z.infer<typeof specGenerateDocOutputSchema>;
export type SpecGenerateDocOutputInput = z.input<typeof specGenerateDocOutputSchema>;

export const specForkDagInputSchema = z.strictObject({
  runId: z.string().min(1),
  parentForkId: z.string().min(1).nullable().default(null),
  parentNodes: z.array(smartDagNodeDraftSchema).min(1),
  mutation: smartDagMutationOpSchema,
  routeKind: routeKindSchema,
  phase: agentproofDfaPhaseSchema.default("planning"),
  criticVerdict: specCriticVerdictStatusSchema.default("pending"),
  tddLockStatus: tddLockStatusSchema.default("pending"),
  compileWave: z.boolean().default(false),
  workspaceRoot: z.string().min(1).optional(),
  hostId: z.string().min(1).optional(),
});
export type SpecForkDagInput = z.infer<typeof specForkDagInputSchema>;
export type SpecForkDagCallInput = z.input<typeof specForkDagInputSchema>;

export const specForkDagOutputSchema = z.strictObject({
  fork: specForkRecordSchema,
  nodes: z.array(smartDagNodeDraftSchema),
  diffSummary: forkDiffSummarySchema,
  dfa: agentproofDfaResultSchema,
  compiled: compiledWaveDagOutputSchema.nullable(),
});
export type SpecForkDagOutput = z.infer<typeof specForkDagOutputSchema>;
export type SpecForkDagOutputInput = z.input<typeof specForkDagOutputSchema>;

export const specSubmitCriticInputSchema = z.strictObject({
  runId: z.string().min(1),
  specId: z.string().min(1).optional(),
  chairmanModel: z.string().min(1),
  chairmanProviderGroup: z.string().min(1),
  criticModel: z.string().min(1),
  criticProviderGroup: z.string().min(1),
  synthesis: chairmanScopeTiersSchema,
  dagNodeIds: z.array(z.string().min(1)),
  nodePromiseMap: z.record(z.string().min(1), z.array(z.string().min(1))),
  estimatedLocDelta: z.number().int().nonnegative(),
  maxLocPerPromise: z.number().positive().optional(),
  criticNotes: z.array(planCriticFindingSchema).default([]),
});
export type SpecSubmitCriticInput = z.infer<typeof specSubmitCriticInputSchema>;
export type SpecSubmitCriticCallInput = z.input<typeof specSubmitCriticInputSchema>;

export const specSubmitCriticOutputSchema = planCriticVerdictSchema;
export type SpecSubmitCriticOutput = z.infer<typeof specSubmitCriticOutputSchema>;
export type SpecSubmitCriticOutputInput = z.input<typeof specSubmitCriticOutputSchema>;

export const specVerifyTddLockInputSchema = z.strictObject({
  runId: z.string().min(1),
  specId: z.string().min(1).optional(),
  workspaceRoot: z.string().min(1),
  hostId: z.string().min(1).optional(),
  routeKind: routeKindSchema,
  dfaPassed: z.boolean().default(false),
  promiseChecks: z.array(tddCommandSpecSchema).min(1).max(50).optional(),
  regressionChecks: z.array(tddCommandSpecSchema).max(50).default([]),
  expectedBaseCommitSha: gitCommitShaSchema.optional(),
  requireCleanGit: z.boolean().optional(),
  totalTimeoutMs: z.number().int().min(1000).max(600000).optional(),
});
export type SpecVerifyTddLockInput = z.infer<typeof specVerifyTddLockInputSchema>;
export type SpecVerifyTddLockCallInput = z.input<typeof specVerifyTddLockInputSchema>;

export const specVerifyTddLockOutputSchema = z.strictObject({
  status: z.enum(["red_confirmed", "green_violation", "error"]),
  receipt: tddFailFirstHostOutputSchema,
  canUnlockFeatureExecution: featureExecutionUnlockSchema,
});
export type SpecVerifyTddLockOutput = z.infer<typeof specVerifyTddLockOutputSchema>;
export type SpecVerifyTddLockOutputInput = z.input<typeof specVerifyTddLockOutputSchema>;

export const specGetRunArtifactsInputSchema = z.strictObject({
  runId: z.string().min(1),
  limit: z.number().int().min(1).max(200).optional(),
  offset: z.number().int().nonnegative().optional(),
});
export type SpecGetRunArtifactsInput = z.infer<typeof specGetRunArtifactsInputSchema>;
export type SpecGetRunArtifactsCallInput = z.input<typeof specGetRunArtifactsInputSchema>;

export const specRunGateStatusSchema = z.strictObject({
  g2SpecReady: z.boolean(),
  g3DfaPassed: z.boolean(),
  g4CriticApproved: z.boolean(),
  tddRedConfirmed: z.boolean(),
  executionUnlocked: z.boolean(),
  blockingReasons: z.array(z.string()),
});
export type SpecRunGateStatus = z.infer<typeof specRunGateStatusSchema>;
export type SpecRunGateStatusInput = z.input<typeof specRunGateStatusSchema>;

export const specGetRunArtifactsOutputSchema = z.strictObject({
  runId: z.string().min(1),
  sessions: z.array(councilSessionSummarySchema),
  latestCouncilSessions: z.array(councilSessionSummarySchema).optional(),
  latestSpec: specDocumentRecordSchema.nullable(),
  specs: z.array(specDocumentRecordSchema),
  forks: z.array(specForkRecordSchema),
  latestFork: specForkRecordSchema.nullable().optional(),
  totals: z.strictObject({
    sessions: z.number().int().nonnegative(),
    specs: z.number().int().nonnegative(),
    forks: z.number().int().nonnegative(),
  }).optional(),
  prefixCacheStats: prefixCacheStatsSchema,
  gateStatus: specRunGateStatusSchema.optional(),
});
export type SpecGetRunArtifactsOutput = z.infer<typeof specGetRunArtifactsOutputSchema>;
export type SpecGetRunArtifactsOutputInput = z.input<typeof specGetRunArtifactsOutputSchema>;
