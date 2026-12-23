import { z } from "zod";

export const distillerSourceKindSchema = z.enum([
  "owner_pushback",
  "editorial_correction",
  "run_pass",
  "run_fail",
  "review_return",
]);
export type DistillerSourceKind = z.infer<typeof distillerSourceKindSchema>;
export type DistillerSourceKindInput = z.input<typeof distillerSourceKindSchema>;

export const distillerFailureRegimeSchema = z.enum([
  "skill_gap",
  "prompt_ambiguity",
  "context_crowding",
  "judge_wrong",
  "rubric_wrong",
  "env_wall",
]);
export type DistillerFailureRegime = z.infer<typeof distillerFailureRegimeSchema>;
export type DistillerFailureRegimeInput = z.input<typeof distillerFailureRegimeSchema>;

export const repairSeamKindSchema = z.enum([
  "evolve_block_skill",
  "context_packer_rule",
  "critic_rubric",
]);
export type RepairSeamKind = z.infer<typeof repairSeamKindSchema>;
export type RepairSeamKindInput = z.input<typeof repairSeamKindSchema>;

/** What can be repaired for which cause. Nothing the plugin writes repairs a wall of the environment. */
export const SEAMS_OF_REGIME: Readonly<Record<DistillerFailureRegime, readonly RepairSeamKind[]>> = {
  skill_gap: ["evolve_block_skill"],
  prompt_ambiguity: ["evolve_block_skill"],
  context_crowding: ["context_packer_rule"],
  judge_wrong: ["critic_rubric"],
  rubric_wrong: ["critic_rubric"],
  env_wall: [],
};

export const skillPoolScopeSchema = z.enum(["general", "env_specific"]);
export type SkillPoolScope = z.infer<typeof skillPoolScopeSchema>;
export type SkillPoolScopeInput = z.input<typeof skillPoolScopeSchema>;

export const candidateStatusSchema = z.enum([
  "draft",
  "static_rejected",
  "withheld_split_required",
  "discarded",
  "confirm_rejected",
  "promoted",
  "retired_saturated",
]);
export type CandidateStatus = z.infer<typeof candidateStatusSchema>;
export type CandidateStatusInput = z.input<typeof candidateStatusSchema>;

export const distillerStopReasonSchema = z.enum([
  "no_optimizable_regime_remaining",
  "plateau_over_promotion_guard",
  "max_consecutive_discards",
  "saturated_eval_retired",
  "promoted_and_complete",
]);
export type DistillerStopReason = z.infer<typeof distillerStopReasonSchema>;
export type DistillerStopReasonInput = z.input<typeof distillerStopReasonSchema>;

export const plateauOverPromotionGuardSchema = z.strictObject({
  maxConsecutiveDiscardsPerRegime: z.number().int().min(1).max(10).default(3),
  confirmNoiseFloorDelta: z.number().min(0).max(0.5).default(0.02),
  maxPromotionsPerDistillRun: z.number().int().min(1).max(10).default(2),
  highBaselineThreshold: z.number().min(0).max(1).default(0.8),
  minMarginalGainDelta: z.number().min(0).max(0.5).default(0.015),
  saturatedEvalThreshold: z.number().min(0.5).max(1).default(0.98),
});
export type PlateauOverPromotionGuard = z.infer<typeof plateauOverPromotionGuardSchema>;
export type PlateauOverPromotionGuardInput = z.input<typeof plateauOverPromotionGuardSchema>;

export const plateauOverPromotionGuardOverrideSchema = z.strictObject({
  maxConsecutiveDiscardsPerRegime: z.number().int().min(1).max(3).optional(),
  confirmNoiseFloorDelta: z.number().min(0.02).max(0.5).optional(),
  maxPromotionsPerDistillRun: z.number().int().min(1).max(2).optional(),
  highBaselineThreshold: z.number().min(0).max(0.8).optional(),
  minMarginalGainDelta: z.number().min(0.015).max(0.5).optional(),
  saturatedEvalThreshold: z.number().min(0.5).max(0.98).optional(),
});
export type PlateauOverPromotionGuardOverride = z.infer<typeof plateauOverPromotionGuardOverrideSchema>;
export type PlateauOverPromotionGuardOverrideInput = z.input<typeof plateauOverPromotionGuardOverrideSchema>;

export const factScoreQuadrantSchema = z.enum([
  "keep_novel_useful",
  "drop_redundant",
  "drop_novel_noise",
  "drop_useless",
]);
export type FactScoreQuadrant = z.infer<typeof factScoreQuadrantSchema>;
export type FactScoreQuadrantInput = z.input<typeof factScoreQuadrantSchema>;

export const atomicFactScoreClaimInputSchema = z.strictObject({
  claimId: z.string().min(1),
  statement: z.string().min(1),
  novel: z.boolean(),
  usefulOnHoldout: z.boolean(),
});
export type AtomicFactScoreClaimInput = z.infer<typeof atomicFactScoreClaimInputSchema>;
export type AtomicFactScoreClaimInputWire = z.input<typeof atomicFactScoreClaimInputSchema>;

export const atomicFactScoreCellSchema = atomicFactScoreClaimInputSchema.extend({
  quadrant: factScoreQuadrantSchema,
});
export type AtomicFactScoreCell = z.infer<typeof atomicFactScoreCellSchema>;
export type AtomicFactScoreCellInput = z.input<typeof atomicFactScoreCellSchema>;

export const namsGroundingInputSchema = z.strictObject({
  groundingScore: z.number().min(0).max(1),
  coverageScore: z.number().min(0).max(1),
  stepCount: z.number().int().nonnegative(),
  targetSkillPath: z.string().min(1),
});
export type NamsGroundingInput = z.infer<typeof namsGroundingInputSchema>;
export type NamsGroundingInputWire = z.input<typeof namsGroundingInputSchema>;

export const namsGroundingResultSchema = z.strictObject({
  groundingScore: z.number().min(0).max(1),
  coverageScore: z.number().min(0).max(1),
  stepCount: z.number().int().nonnegative(),
  passed: z.boolean(),
  withheld: z.boolean(),
  splitSuggestion: z.string().nullable(),
  reasons: z.array(z.string()),
});
export type NamsGroundingResult = z.infer<typeof namsGroundingResultSchema>;
export type NamsGroundingResultInput = z.input<typeof namsGroundingResultSchema>;

export const evolveBlockPruneResultSchema = z.strictObject({
  markersValid: z.boolean(),
  totalChars: z.number().int().nonnegative(),
  maxChars: z.literal(8000),
  withinBudget: z.boolean(),
  secretScanClean: z.boolean(),
  claimsEvaluated: z.array(atomicFactScoreCellSchema),
  keptClaimCount: z.number().int().nonnegative(),
  prunedClaimCount: z.number().int().nonnegative(),
  prunedBlockMarkdown: z.string(),
  rejectionReasons: z.array(z.string()),
});
export type EvolveBlockPruneResult = z.infer<typeof evolveBlockPruneResultSchema>;
export type EvolveBlockPruneResultInput = z.input<typeof evolveBlockPruneResultSchema>;

export const distillerTrainingEventRecordSchema = z.strictObject({
  eventId: z.string().min(1),
  projectId: z.string().min(1),
  runId: z.string().min(1).nullable(),
  routeKind: z.string().min(1),
  sourceKind: distillerSourceKindSchema,
  dedupeKey: z.string().min(1),
  failureRegime: distillerFailureRegimeSchema,
  /** What happened. Null in events from before v1.20, which did not keep it. */
  summary: z.string().nullable(),
  badExample: z.string().nullable(),
  whyExplanation: z.string().nullable(),
  goodExample: z.string().nullable(),
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.number().int().nonnegative(),
});
export type DistillerTrainingEventRecord = z.infer<typeof distillerTrainingEventRecordSchema>;
export type DistillerTrainingEventRecordInput = z.input<typeof distillerTrainingEventRecordSchema>;

export const skillEvolutionCandidateRecordSchema = z.strictObject({
  candidateId: z.string().min(1),
  poolScope: skillPoolScopeSchema,
  routeKind: z.string().min(1),
  targetSkillPath: z.string().min(1),
  targetRegime: distillerFailureRegimeSchema,
  seamKind: repairSeamKindSchema,
  parentCandidateId: z.string().min(1).nullable(),
  evolveBlockMarkdown: z.string(),
  charCount: z.number().int().nonnegative(),
  factscore2x2: evolveBlockPruneResultSchema,
  staticGatePassed: z.boolean(),
  optimizeDelta: z.number().nullable(),
  targetRegimeDelta: z.number().int().nullable(),
  confirmDelta: z.number().nullable(),
  confirmThreshold: z.number().min(0).max(0.5),
  status: candidateStatusSchema,
  rejectionReasons: z.array(z.string()),
  createdAt: z.number().int().nonnegative(),
});
export type SkillEvolutionCandidateRecord = z.infer<typeof skillEvolutionCandidateRecordSchema>;
export type SkillEvolutionCandidateRecordInput = z.input<typeof skillEvolutionCandidateRecordSchema>;

export const distillerRegimeHistogramSchema = z.strictObject({
  skill_gap: z.number().int().nonnegative(),
  prompt_ambiguity: z.number().int().nonnegative(),
  context_crowding: z.number().int().nonnegative(),
  judge_wrong: z.number().int().nonnegative(),
  rubric_wrong: z.number().int().nonnegative(),
  env_wall: z.number().int().nonnegative(),
});
export type DistillerRegimeHistogram = z.infer<typeof distillerRegimeHistogramSchema>;
export type DistillerRegimeHistogramInput = z.input<typeof distillerRegimeHistogramSchema>;

export const distillerRegimeRunRecordSchema = z.strictObject({
  distillRunId: z.string().min(1),
  routeKind: z.string().min(1),
  baselineScore: z.number().min(0).max(1),
  finalScore: z.number().min(0).max(1),
  histogram: distillerRegimeHistogramSchema,
  exhaustedRegimes: z.array(distillerFailureRegimeSchema),
  promotionsCount: z.number().int().nonnegative(),
  maxPromotionsCap: z.number().int().positive(),
  stopReason: distillerStopReasonSchema,
  namedWall: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
});
export type DistillerRegimeRunRecord = z.infer<typeof distillerRegimeRunRecordSchema>;
export type DistillerRegimeRunRecordInput = z.input<typeof distillerRegimeRunRecordSchema>;

export const identityManifestCheckResultSchema = z.strictObject({
  baselineSha256: z.string().min(1),
  currentSha256: z.string().min(1),
  intact: z.boolean(),
  driftedPaths: z.array(z.string()),
});
export type IdentityManifestCheckResult = z.infer<typeof identityManifestCheckResultSchema>;
export type IdentityManifestCheckResultInput = z.input<typeof identityManifestCheckResultSchema>;

export const writeEvolveBlockSkillHostInputSchema = z.strictObject({
  workspaceRoot: z.string().min(1),
  skillRelPath: z.string().min(1),
  newBlockBody: z.string(),
});
export type WriteEvolveBlockSkillHostInput = z.infer<typeof writeEvolveBlockSkillHostInputSchema>;
export type WriteEvolveBlockSkillHostCallInput = z.input<typeof writeEvolveBlockSkillHostInputSchema>;

export const writeEvolveBlockSkillHostOutputSchema = z.strictObject({
  skillPath: z.string().min(1),
  beforeSha256: z.string().min(1),
  afterSha256: z.string().min(1),
  outsideMarkersByteEqual: z.boolean(),
  charCount: z.number().int().nonnegative(),
});
export type WriteEvolveBlockSkillHostOutput = z.infer<typeof writeEvolveBlockSkillHostOutputSchema>;
export type WriteEvolveBlockSkillHostOutputInput = z.input<typeof writeEvolveBlockSkillHostOutputSchema>;

export const computeIdentityManifestShaHostInputSchema = z.strictObject({
  workspaceRoot: z.string().min(1),
  manifestRelPaths: z.array(z.string().min(1)).min(1),
});
export type ComputeIdentityManifestShaHostInput = z.infer<typeof computeIdentityManifestShaHostInputSchema>;
export type ComputeIdentityManifestShaHostCallInput = z.input<typeof computeIdentityManifestShaHostInputSchema>;

export const computeIdentityManifestShaHostOutputSchema = z.strictObject({
  manifestSha256: z.string().regex(/^[0-9a-f]{64}$/),
  fileShas: z.record(z.string(), z.string()),
  missingPaths: z.array(z.string()),
});
export type ComputeIdentityManifestShaHostOutput = z.infer<typeof computeIdentityManifestShaHostOutputSchema>;
export type ComputeIdentityManifestShaHostOutputInput = z.input<typeof computeIdentityManifestShaHostOutputSchema>;

export const distillerRecordEventInputSchema = z.strictObject({
  projectId: z.string().min(1),
  runId: z.string().min(1).nullable().optional(),
  routeKind: z.string().min(1),
  sourceKind: distillerSourceKindSchema,
  failureSignature: z.string().optional()
    .describe("Names this one defect: events with the same signature count once in six hours. Leave it out when only the kind of the defect is known."),
  defectCategory: z.string().optional()
    .describe("The kind of the defect, such as review_blocker. Many defects share it, so it never makes two events one."),
  summary: z.string().min(1),
  explicitRegime: distillerFailureRegimeSchema.optional(),
  badExample: z.string().nullable().optional(),
  whyExplanation: z.string().nullable().optional(),
  goodExample: z.string().nullable().optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
});
export type DistillerRecordEventInput = z.infer<typeof distillerRecordEventInputSchema>;
export type DistillerRecordEventCallInput = z.input<typeof distillerRecordEventInputSchema>;

export const distillerRecordEventOutputSchema = z.strictObject({
  ok: z.boolean(),
  deduplicated: z.boolean(),
  event: distillerTrainingEventRecordSchema,
});
export type DistillerRecordEventOutput = z.infer<typeof distillerRecordEventOutputSchema>;
export type DistillerRecordEventOutputInput = z.input<typeof distillerRecordEventOutputSchema>;

export const distillerEvaluateCandidateInputSchema = z.strictObject({
  poolScope: skillPoolScopeSchema,
  routeKind: z.string().min(1),
  targetSkillPath: z.string().min(1),
  targetRegime: distillerFailureRegimeSchema,
  seamKind: repairSeamKindSchema,
  parentCandidateId: z.string().min(1).nullable().optional(),
  existingBlockHeader: z.string().optional(),
  claims: z.array(atomicFactScoreClaimInputSchema),
  nams: z.strictObject({
    groundingScore: z.number().min(0).max(1),
    coverageScore: z.number().min(0).max(1),
    stepCount: z.number().int().nonnegative(),
  }),
  evaluation: z.strictObject({
    baselineScore: z.number().min(0).max(1),
    optimizeDelta: z.number(),
    targetRegimeDelta: z.number().int(),
    confirmDelta: z.number(),
    promotionsSoFar: z.number().int().nonnegative().default(0),
    consecutiveDiscardsForRegime: z.number().int().nonnegative().default(0),
    saturatedStreakCount: z.number().int().nonnegative().default(0),
    guard: plateauOverPromotionGuardOverrideSchema.optional(),
  }),
  identityPin: z.strictObject({
    workspaceRoot: z.string().min(1),
    hostId: z.string().min(1).default("local"),
    manifestRelPaths: z.array(z.string().min(1)).min(1),
    baselineSha256: z.string().min(1),
    baselineFiles: z.record(z.string(), z.string()),
  }).optional(),
  applyToSkillFile: z.boolean().default(false),
  workspaceRoot: z.string().min(1).optional(),
  hostId: z.string().min(1).optional(),
}).superRefine((input, ctx) => {
  if (!SEAMS_OF_REGIME[input.targetRegime].includes(input.seamKind)) {
    ctx.addIssue({ code: "custom", path: ["seamKind"], message: `${input.seamKind} cannot repair ${input.targetRegime}` });
  }
  const pin = input.identityPin;
  if (pin === undefined) return;
  // What was checked in one project on one machine says nothing about another.
  const root = (path: string): string => path.replace(/[\\/]+$/, "");
  if (input.workspaceRoot !== undefined && root(input.workspaceRoot) !== root(pin.workspaceRoot)) {
    ctx.addIssue({ code: "custom", path: ["workspaceRoot"], message: "is not the workspace whose identity is checked" });
  }
  if (input.hostId !== undefined && input.hostId !== pin.hostId) {
    ctx.addIssue({ code: "custom", path: ["hostId"], message: "is not the host whose identity is checked" });
  }
});
export type DistillerEvaluateCandidateInput = z.infer<typeof distillerEvaluateCandidateInputSchema>;
export type DistillerEvaluateCandidateCallInput = z.input<typeof distillerEvaluateCandidateInputSchema>;

export const distillerEvaluateCandidateOutputSchema = z.strictObject({
  ok: z.boolean(),
  status: candidateStatusSchema,
  candidate: skillEvolutionCandidateRecordSchema,
  nams: namsGroundingResultSchema,
  stopReason: distillerStopReasonSchema.nullable(),
  identityCheck: identityManifestCheckResultSchema.nullable(),
  skillWrite: writeEvolveBlockSkillHostOutputSchema.nullable(),
  rejectionReasons: z.array(z.string()),
});
export type DistillerEvaluateCandidateOutput = z.infer<typeof distillerEvaluateCandidateOutputSchema>;
export type DistillerEvaluateCandidateOutputInput = z.input<typeof distillerEvaluateCandidateOutputSchema>;

export const distillerRunCycleInputSchema = z.strictObject({
  projectId: z.string().min(1).optional(),
  routeKind: z.string().min(1),
  baselineScore: z.number().min(0).max(1),
  finalScore: z.number().min(0).max(1).optional(),
  exhaustedRegimes: z.array(distillerFailureRegimeSchema).default([]),
  promotionsCount: z.number().int().nonnegative().default(0),
  consecutiveDiscardsForActiveRegime: z.number().int().nonnegative().default(0),
  saturatedStreakCount: z.number().int().nonnegative().default(0),
  guard: plateauOverPromotionGuardOverrideSchema.optional(),
});
export type DistillerRunCycleInput = z.infer<typeof distillerRunCycleInputSchema>;
export type DistillerRunCycleCallInput = z.input<typeof distillerRunCycleInputSchema>;

export const distillerRunCycleOutputSchema = z.strictObject({
  ok: z.boolean(),
  nextRegime: distillerFailureRegimeSchema.nullable(),
  seamsForNextRegime: z.array(repairSeamKindSchema),
  run: distillerRegimeRunRecordSchema,
});
export type DistillerRunCycleOutput = z.infer<typeof distillerRunCycleOutputSchema>;
export type DistillerRunCycleOutputInput = z.input<typeof distillerRunCycleOutputSchema>;

export const distillerVerifyIdentityManifestInputSchema = z.strictObject({
  workspaceRoot: z.string().min(1),
  hostId: z.string().min(1).default("local"),
  manifestRelPaths: z.array(z.string().min(1)).min(1),
  baselineSha256: z.string().min(1),
  baselineFiles: z.record(z.string(), z.string()),
});
export type DistillerVerifyIdentityManifestInput = z.infer<typeof distillerVerifyIdentityManifestInputSchema>;
export type DistillerVerifyIdentityManifestCallInput = z.input<typeof distillerVerifyIdentityManifestInputSchema>;

export const distillerVerifyIdentityManifestOutputSchema = z.strictObject({
  ok: z.boolean(),
  check: identityManifestCheckResultSchema,
  missingPaths: z.array(z.string()),
});
export type DistillerVerifyIdentityManifestOutput = z.infer<typeof distillerVerifyIdentityManifestOutputSchema>;
export type DistillerVerifyIdentityManifestOutputInput = z.input<typeof distillerVerifyIdentityManifestOutputSchema>;

export const distillerGetOverviewInputSchema = z.strictObject({
  projectId: z.string().min(1).optional(),
  routeKind: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(200).default(50),
});
export type DistillerGetOverviewInput = z.infer<typeof distillerGetOverviewInputSchema>;
export type DistillerGetOverviewCallInput = z.input<typeof distillerGetOverviewInputSchema>;

export const distillerGetOverviewOutputSchema = z.strictObject({
  histogram: distillerRegimeHistogramSchema,
  events: z.array(distillerTrainingEventRecordSchema),
  candidates: z.array(skillEvolutionCandidateRecordSchema),
  runs: z.array(distillerRegimeRunRecordSchema),
});
export type DistillerGetOverviewOutput = z.infer<typeof distillerGetOverviewOutputSchema>;
export type DistillerGetOverviewOutputInput = z.input<typeof distillerGetOverviewOutputSchema>;
