import { z } from "zod";

export const reviewModelFamilySchema = z.enum(["anthropic", "openai", "google", "other"]);
export type ReviewModelFamily = z.infer<typeof reviewModelFamilySchema>;
export type ReviewModelFamilyInput = z.input<typeof reviewModelFamilySchema>;

export const reviewRaySchema = z.enum(["code", "security", "spec_adr", "visual_e2e"]);
export type ReviewRay = z.infer<typeof reviewRaySchema>;
export type ReviewRayInput = z.input<typeof reviewRaySchema>;

export const reviewSeveritySchema = z.enum(["blocker", "major", "minor", "nit"]);
export type ReviewSeverity = z.infer<typeof reviewSeveritySchema>;
export type ReviewSeverityInput = z.input<typeof reviewSeveritySchema>;

export const findingVerifierStatusSchema = z.enum([
  "pending",
  "confirmed",
  "suppressed_noise",
  "unverifiable",
]);
export type FindingVerifierStatus = z.infer<typeof findingVerifierStatusSchema>;
export type FindingVerifierStatusInput = z.input<typeof findingVerifierStatusSchema>;

export const mergeLaneSchema = z.enum([
  "green_auto",
  "yellow_60s_card",
  "red_hard_escalation",
  "pending",
]);
export type MergeLane = z.infer<typeof mergeLaneSchema>;
export type MergeLaneInput = z.input<typeof mergeLaneSchema>;

export const resolvedMergeLaneSchema = z.enum([
  "green_auto",
  "yellow_60s_card",
  "red_hard_escalation",
]);
export type ResolvedMergeLane = z.infer<typeof resolvedMergeLaneSchema>;
export type ResolvedMergeLaneInput = z.input<typeof resolvedMergeLaneSchema>;

export const reviewRiskLevelSchema = z.enum(["standard", "high_risk"]);
export type ReviewRiskLevel = z.infer<typeof reviewRiskLevelSchema>;
export type ReviewRiskLevelInput = z.input<typeof reviewRiskLevelSchema>;

export const humanMergeDecisionSchema = z.enum(["approved", "returned", "closed_in_words"]);
export type HumanMergeDecision = z.infer<typeof humanMergeDecisionSchema>;
export type HumanMergeDecisionInput = z.input<typeof humanMergeDecisionSchema>;

export const stage0CheckOutcomeSchema = z.strictObject({
  launched: z.boolean(),
  exitCode: z.number().int().nullable(),
  durationMs: z.number().int().nonnegative(),
  outputSnippet: z.string(),
});
export type Stage0CheckOutcome = z.infer<typeof stage0CheckOutcomeSchema>;
export type Stage0CheckOutcomeInput = z.input<typeof stage0CheckOutcomeSchema>;

export const stage0TestsOutcomeSchema = stage0CheckOutcomeSchema.extend({
  selfServingTestViolation: z.boolean(),
  selfServingDetails: z.array(z.string()),
});
export type Stage0TestsOutcome = z.infer<typeof stage0TestsOutcomeSchema>;
export type Stage0TestsOutcomeInput = z.input<typeof stage0TestsOutcomeSchema>;

export const stage0GitleaksOutcomeSchema = z.strictObject({
  launched: z.boolean(),
  findingsCount: z.number().int().nonnegative().nullable(),
  outputSnippet: z.string(),
});
export type Stage0GitleaksOutcome = z.infer<typeof stage0GitleaksOutcomeSchema>;
export type Stage0GitleaksOutcomeInput = z.input<typeof stage0GitleaksOutcomeSchema>;

export const stage0BlastRadiusSchema = z.strictObject({
  touchedFilesCount: z.number().int().nonnegative(),
  addedLines: z.number().int().nonnegative(),
  deletedLines: z.number().int().nonnegative(),
  touchedPaths: z.array(z.string()),
  outOfScopePaths: z.array(z.string()),
});
export type Stage0BlastRadius = z.infer<typeof stage0BlastRadiusSchema>;
export type Stage0BlastRadiusInput = z.input<typeof stage0BlastRadiusSchema>;

export const stage0ScratchMergeReceiptSchema = z.strictObject({
  scratchWorktreePath: z.string().min(1),
  trunkSha: z.string().min(1),
  candidateSha: z.string().min(1),
  mergedTreeSha: z.string(),
  mergeClean: z.boolean(),
  conflictingPaths: z.array(z.string()),
  checks: z.strictObject({
    build: stage0CheckOutcomeSchema,
    tests: stage0TestsOutcomeSchema,
    lint: stage0CheckOutcomeSchema,
    gitleaks: stage0GitleaksOutcomeSchema,
  }),
  blastRadius: stage0BlastRadiusSchema,
});
export type Stage0ScratchMergeReceipt = z.infer<typeof stage0ScratchMergeReceiptSchema>;
export type Stage0ScratchMergeReceiptInput = z.input<typeof stage0ScratchMergeReceiptSchema>;

export const modelInversionRayAssignmentSchema = z.strictObject({
  ray: reviewRaySchema,
  enabled: z.boolean(),
  criticModel: z.string().min(1),
  criticFamily: reviewModelFamilySchema,
  verifierModel: z.string().min(1),
  verifierFamily: reviewModelFamilySchema,
});
export type ModelInversionRayAssignment = z.infer<typeof modelInversionRayAssignmentSchema>;
export type ModelInversionRayAssignmentInput = z.input<typeof modelInversionRayAssignmentSchema>;

export const modelInversionPlanSchema = z.strictObject({
  authorFamily: reviewModelFamilySchema,
  rays: z.array(modelInversionRayAssignmentSchema),
});
export type ModelInversionPlan = z.infer<typeof modelInversionPlanSchema>;
export type ModelInversionPlanInput = z.input<typeof modelInversionPlanSchema>;

export const reviewFindingInputSchema = z.strictObject({
  ray: reviewRaySchema,
  finderModel: z.string().min(1),
  finderProviderGroup: z.string().min(1).optional(),
  severity: reviewSeveritySchema,
  filePath: z.string(),
  lineStart: z.number().int().positive().nullable(),
  lineEnd: z.number().int().positive().nullable(),
  claim: z.string().min(1),
  evidenceQuote: z.string(),
});
export type ReviewFindingInput = z.infer<typeof reviewFindingInputSchema>;
export type ReviewFindingInputWire = z.input<typeof reviewFindingInputSchema>;

export const reviewFindingRecordSchema = z.strictObject({
  findingId: z.string().min(1),
  reviewId: z.string().min(1),
  ray: reviewRaySchema,
  finderModel: z.string().min(1),
  severity: reviewSeveritySchema,
  filePath: z.string(),
  lineStart: z.number().int().positive().nullable(),
  lineEnd: z.number().int().positive().nullable(),
  claim: z.string().min(1),
  evidenceQuote: z.string(),
  verifierStatus: findingVerifierStatusSchema,
  verifierModel: z.string().min(1).nullable(),
  verifierReason: z.string().min(1).nullable(),
  createdAt: z.number().int().nonnegative(),
});
export type ReviewFindingRecord = z.infer<typeof reviewFindingRecordSchema>;
export type ReviewFindingRecordInput = z.input<typeof reviewFindingRecordSchema>;

export const reviewCycleRecordSchema = z.strictObject({
  reviewId: z.string().min(1),
  runId: z.string().min(1),
  nodeId: z.string().min(1),
  attemptId: z.string().min(1),
  fixLoopIndex: z.number().int().min(0).max(5),
  contractVersion: z.number().int().nonnegative(),
  contractSha: z.string().min(1),
  trunkSha: z.string().min(1),
  candidateTreeSha: z.string(),
  stage0Passed: z.boolean(),
  stage0Receipt: stage0ScratchMergeReceiptSchema,
  authorModelFamily: reviewModelFamilySchema,
  mergeLane: mergeLaneSchema,
  acceptanceKey: z.string().regex(/^[0-9a-f]{64}$/),
  trunkCarryEligible: z.boolean().nullable().default(null),
  trunkCarryReason: z.string().min(1).nullable().default(null),
  humanDecision: humanMergeDecisionSchema.nullable(),
  humanDecidedAt: z.number().int().nonnegative().nullable(),
  createdAt: z.number().int().nonnegative(),
});
export type ReviewCycleRecord = z.infer<typeof reviewCycleRecordSchema>;
export type ReviewCycleRecordInput = z.input<typeof reviewCycleRecordSchema>;

export const evidenceCardVerdictSchema = z.strictObject({
  reviewId: z.string().min(1),
  lane: resolvedMergeLaneSchema,
  acceptanceKey: z.string().regex(/^[0-9a-f]{64}$/),
  trunkCarryEligible: z.boolean(),
  trunkCarryReason: z.string().min(1),
  confirmedBlockers: z.array(reviewFindingRecordSchema),
  confirmedMajors: z.array(reviewFindingRecordSchema),
  suppressedNoiseCount: z.number().int().nonnegative(),
  unverifiableCount: z.number().int().nonnegative(),
  noiseSuppressionRatio: z.number().min(0).max(1),
  fixLoopIndex: z.number().int().nonnegative(),
  escalationReasons: z.array(z.string()),
});
export type EvidenceCardVerdict = z.infer<typeof evidenceCardVerdictSchema>;
export type EvidenceCardVerdictInput = z.input<typeof evidenceCardVerdictSchema>;

export const runStage0ScratchMergeHostInputSchema = z.strictObject({
  workspaceRoot: z.string().min(1),
  trunkRef: z.string().min(1),
  candidateRef: z.string().min(1),
  ownsPaths: z.array(z.string()),
  buildArgv: z.array(z.string().min(1)).min(1).optional(),
  testArgv: z.array(z.string().min(1)).min(1).optional(),
  lintArgv: z.array(z.string().min(1)).min(1).optional(),
  gitleaksArgv: z.array(z.string().min(1)).min(1).optional(),
  timeoutMs: z.number().int().min(1000).max(120000).default(30000),
});
export type RunStage0ScratchMergeHostInput = z.infer<typeof runStage0ScratchMergeHostInputSchema>;
export type RunStage0ScratchMergeHostCallInput = z.input<typeof runStage0ScratchMergeHostInputSchema>;

export const runStage0ScratchMergeHostOutputSchema = stage0ScratchMergeReceiptSchema;
export type RunStage0ScratchMergeHostOutput = z.infer<typeof runStage0ScratchMergeHostOutputSchema>;
export type RunStage0ScratchMergeHostOutputInput = z.input<typeof runStage0ScratchMergeHostOutputSchema>;

export const verifyFindingEvidenceItemInputSchema = z.strictObject({
  findingId: z.string().min(1),
  filePath: z.string(),
  lineStart: z.number().int().positive().nullable(),
  lineEnd: z.number().int().positive().nullable(),
  evidenceQuote: z.string(),
});
export type VerifyFindingEvidenceItemInput = z.infer<typeof verifyFindingEvidenceItemInputSchema>;
export type VerifyFindingEvidenceItemInputWire = z.input<typeof verifyFindingEvidenceItemInputSchema>;

export const verifyFindingEvidenceHostInputSchema = z.strictObject({
  workspaceRoot: z.string().min(1),
  findings: z.array(verifyFindingEvidenceItemInputSchema),
});
export type VerifyFindingEvidenceHostInput = z.infer<typeof verifyFindingEvidenceHostInputSchema>;
export type VerifyFindingEvidenceHostCallInput = z.input<typeof verifyFindingEvidenceHostInputSchema>;

export const verifyFindingEvidenceItemOutputSchema = z.strictObject({
  findingId: z.string().min(1),
  existsOnDisk: z.boolean(),
  quoteMatched: z.boolean(),
  actualSnippet: z.string(),
});
export type VerifyFindingEvidenceItemOutput = z.infer<typeof verifyFindingEvidenceItemOutputSchema>;
export type VerifyFindingEvidenceItemOutputInput = z.input<typeof verifyFindingEvidenceItemOutputSchema>;

export const verifyFindingEvidenceHostOutputSchema = z.strictObject({
  results: z.array(verifyFindingEvidenceItemOutputSchema),
});
export type VerifyFindingEvidenceHostOutput = z.infer<typeof verifyFindingEvidenceHostOutputSchema>;
export type VerifyFindingEvidenceHostOutputInput = z.input<typeof verifyFindingEvidenceHostOutputSchema>;

export const reviewRunStage0InputSchema = z.strictObject({
  runId: z.string().min(1),
  nodeId: z.string().min(1),
  attemptId: z.string().min(1),
  hostId: z.string().min(1).default("local"),
  workspaceRoot: z.string().min(1),
  trunkRef: z.string().min(1),
  candidateRef: z.string().min(1),
  ownsPaths: z.array(z.string()),
  authorModel: z.string().min(1),
  authorProviderGroup: z.string().min(1).optional(),
  fixLoopIndex: z.number().int().min(0).max(5).default(0),
  contractVersion: z.number().int().nonnegative().optional(),
  contractSha: z.string().min(1).optional(),
  buildArgv: z.array(z.string().min(1)).min(1).optional(),
  testArgv: z.array(z.string().min(1)).min(1).optional(),
  lintArgv: z.array(z.string().min(1)).min(1).optional(),
  gitleaksArgv: z.array(z.string().min(1)).min(1).optional(),
  timeoutMs: z.number().int().min(1000).max(120000).optional(),
});
export type ReviewRunStage0Input = z.infer<typeof reviewRunStage0InputSchema>;
export type ReviewRunStage0CallInput = z.input<typeof reviewRunStage0InputSchema>;

export const reviewRunStage0OutputSchema = z.strictObject({
  ok: z.boolean(),
  reasonCode: z.string().min(1),
  stage0Passed: z.boolean(),
  blockingReasons: z.array(z.string()),
  cycle: reviewCycleRecordSchema.nullable(),
  receipt: stage0ScratchMergeReceiptSchema.nullable(),
});
export type ReviewRunStage0Output = z.infer<typeof reviewRunStage0OutputSchema>;
export type ReviewRunStage0OutputInput = z.input<typeof reviewRunStage0OutputSchema>;

export const reviewPlanModelInversionInputSchema = z.strictObject({
  authorModel: z.string().min(1),
  authorProviderGroup: z.string().min(1).optional(),
  touchedPaths: z.array(z.string()),
  availableCritics: z.array(z.strictObject({
    model: z.string().min(1),
    family: reviewModelFamilySchema,
  })).optional(),
});
export type ReviewPlanModelInversionInput = z.infer<typeof reviewPlanModelInversionInputSchema>;
export type ReviewPlanModelInversionCallInput = z.input<typeof reviewPlanModelInversionInputSchema>;

export const reviewPlanModelInversionOutputSchema = z.strictObject({
  ok: z.boolean(),
  reasonCode: z.string().min(1),
  plan: modelInversionPlanSchema.nullable(),
});
export type ReviewPlanModelInversionOutput = z.infer<typeof reviewPlanModelInversionOutputSchema>;
export type ReviewPlanModelInversionOutputInput = z.input<typeof reviewPlanModelInversionOutputSchema>;

export const reviewSubmitFindingsInputSchema = z.strictObject({
  reviewId: z.string().min(1),
  findings: z.array(reviewFindingInputSchema).min(1),
});
export type ReviewSubmitFindingsInput = z.infer<typeof reviewSubmitFindingsInputSchema>;
export type ReviewSubmitFindingsCallInput = z.input<typeof reviewSubmitFindingsInputSchema>;

export const reviewSubmitFindingsOutputSchema = z.strictObject({
  ok: z.boolean(),
  reasonCode: z.string().min(1),
  findings: z.array(reviewFindingRecordSchema),
  rejectedReasons: z.array(z.string()),
});
export type ReviewSubmitFindingsOutput = z.infer<typeof reviewSubmitFindingsOutputSchema>;
export type ReviewSubmitFindingsOutputInput = z.input<typeof reviewSubmitFindingsOutputSchema>;

export const reviewVerifyFindingsInputSchema = z.strictObject({
  reviewId: z.string().min(1),
  hostId: z.string().min(1).default("local"),
  workspaceRoot: z.string().min(1),
  verifierModel: z.string().min(1),
  verifierProviderGroup: z.string().min(1).optional(),
});
export type ReviewVerifyFindingsInput = z.infer<typeof reviewVerifyFindingsInputSchema>;
export type ReviewVerifyFindingsCallInput = z.input<typeof reviewVerifyFindingsInputSchema>;

export const reviewVerifyFindingsOutputSchema = z.strictObject({
  ok: z.boolean(),
  reasonCode: z.string().min(1),
  findings: z.array(reviewFindingRecordSchema),
  confirmedBlockersCount: z.number().int().nonnegative(),
  confirmedMajorsCount: z.number().int().nonnegative(),
  suppressedNoiseCount: z.number().int().nonnegative(),
  unverifiableCount: z.number().int().nonnegative(),
  noiseSuppressionRatio: z.number().min(0).max(1),
});
export type ReviewVerifyFindingsOutput = z.infer<typeof reviewVerifyFindingsOutputSchema>;
export type ReviewVerifyFindingsOutputInput = z.input<typeof reviewVerifyFindingsOutputSchema>;

export const reviewComputeVerdictInputSchema = z.strictObject({
  reviewId: z.string().min(1),
  riskLevel: reviewRiskLevelSchema.default("standard"),
  interveningTrunkChangedPaths: z.array(z.string()).default([]),
  ownsPaths: z.array(z.string()).default([]),
  checkPaths: z.array(z.string()).default([]),
});
export type ReviewComputeVerdictInput = z.infer<typeof reviewComputeVerdictInputSchema>;
export type ReviewComputeVerdictCallInput = z.input<typeof reviewComputeVerdictInputSchema>;

export const reviewComputeVerdictOutputSchema = z.strictObject({
  ok: z.boolean(),
  reasonCode: z.string().min(1),
  verdict: evidenceCardVerdictSchema.nullable(),
  cycle: reviewCycleRecordSchema.nullable(),
});
export type ReviewComputeVerdictOutput = z.infer<typeof reviewComputeVerdictOutputSchema>;
export type ReviewComputeVerdictOutputInput = z.input<typeof reviewComputeVerdictOutputSchema>;

export const reviewSubmitHumanDecisionInputSchema = z.strictObject({
  reviewId: z.string().min(1),
  expectedAcceptanceKey: z.string().min(1),
  decision: humanMergeDecisionSchema,
});
export type ReviewSubmitHumanDecisionInput = z.infer<typeof reviewSubmitHumanDecisionInputSchema>;
export type ReviewSubmitHumanDecisionCallInput = z.input<typeof reviewSubmitHumanDecisionInputSchema>;

export const reviewSubmitHumanDecisionOutputSchema = z.strictObject({
  ok: z.boolean(),
  reasonCode: z.string().min(1),
  cycle: reviewCycleRecordSchema.nullable(),
});
export type ReviewSubmitHumanDecisionOutput = z.infer<typeof reviewSubmitHumanDecisionOutputSchema>;
export type ReviewSubmitHumanDecisionOutputInput = z.input<typeof reviewSubmitHumanDecisionOutputSchema>;

export const reviewGetRunCyclesInputSchema = z.strictObject({
  runId: z.string().min(1),
});
export type ReviewGetRunCyclesInput = z.infer<typeof reviewGetRunCyclesInputSchema>;
export type ReviewGetRunCyclesCallInput = z.input<typeof reviewGetRunCyclesInputSchema>;

export const reviewGetRunCyclesOutputSchema = z.strictObject({
  runId: z.string().min(1),
  cycles: z.array(z.strictObject({
    cycle: reviewCycleRecordSchema,
    findings: z.array(reviewFindingRecordSchema),
  })),
});
export type ReviewGetRunCyclesOutput = z.infer<typeof reviewGetRunCyclesOutputSchema>;
export type ReviewGetRunCyclesOutputInput = z.input<typeof reviewGetRunCyclesOutputSchema>;
