import { z } from "zod";

export const kpiWindowSchema = z.enum(["6h", "24h", "72h", "30d"]);
export type KpiWindow = z.infer<typeof kpiWindowSchema>;

export const goalContractInputSchema = z.strictObject({
  projectId: z.string().min(1).max(160),
  domain: z.string().min(1).max(64),
  title: z.string().min(1).max(200),
  baselineMetricName: z.string().min(1).max(80),
  baselineValue: z.number().finite(),
  targetDeltaPct: z.number().finite().positive(),
  maxWallClockHours: z.number().positive().max(720),
  minSampleSize: z.number().int().positive().max(1_000_000),
  minAdoptionRate: z.number().min(0).max(1).default(0.1),
  maxTokenBudgetUsd: z.number().positive().max(100_000),
  noGos: z.array(z.string().min(1).max(200)).max(20).default([]),
});
export type GoalContractCallInput = z.input<typeof goalContractInputSchema>;

export const goalContractRecordSchema = goalContractInputSchema.extend({
  contractId: z.string().min(1),
  status: z.enum(["active", "killed", "completed"]),
  killReason: z.string().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type GoalContractRecord = z.infer<typeof goalContractRecordSchema>;

export const killGateCheckInputSchema = z.strictObject({
  elapsedHours: z.number().nonnegative(),
  sampleSize: z.number().int().nonnegative(),
  adoptionRate: z.number().min(0).max(1),
  spentTokenUsd: z.number().nonnegative(),
  observedDeltaPct: z.number().finite(),
});
export type KillGateCheckInput = z.input<typeof killGateCheckInputSchema>;

export const killGateEvaluationSchema = z.strictObject({
  verdict: z.enum(["pass", "warn", "kill"]),
  reasons: z.array(z.string()),
  tokenRoiRatio: z.number().finite(),
});
export type KillGateEvaluation = z.infer<typeof killGateEvaluationSchema>;

export const portfolioVariantInputSchema = z.strictObject({
  variantId: z.string().min(1).max(80),
  modelFamily: z.string().min(1).max(64),
  modelId: z.string().min(1).max(120),
  sandboxBranch: z.string().min(1).max(120).optional(),
  content: z.string().min(1).max(16000),
  embedding: z.array(z.number().finite()).min(4).max(64).optional(),
  objectives: z.array(z.number().finite().min(0).max(1)).min(1).max(6).default([0.5, 0.5]),
  rationale: z.string().min(1).max(1200).optional(),
});
export type PortfolioVariantInput = z.input<typeof portfolioVariantInputSchema>;

export const portfolioEvaluateInputSchema = z.strictObject({
  contractId: z.string().min(1),
  cloneCosineThreshold: z.number().min(0.5).max(0.999).default(0.95),
  objectiveWeights: z.array(z.number().positive()).min(1).max(6).default([0.5, 0.5]),
  variants: z.array(portfolioVariantInputSchema).min(1).max(20),
});
export type PortfolioEvaluateCallInput = z.input<typeof portfolioEvaluateInputSchema>;

export const portfolioVariantEvaluationSchema = z.strictObject({
  variantId: z.string().min(1),
  modelFamily: z.string().min(1),
  modelId: z.string().min(1),
  sandboxBranch: z.string().nullable(),
  rejectedAsCloneOf: z.string().nullable(),
  maxCosineToKept: z.number().min(0).max(1),
  noveltyKnnScore: z.number().min(0).max(1),
  moeadChebyshevLoss: z.number().nonnegative(),
  qdRecRank: z.number().int().positive().nullable(),
});
export type PortfolioVariantEvaluation = z.infer<typeof portfolioVariantEvaluationSchema>;

export const portfolioEvaluateOutputSchema = z.strictObject({
  contractId: z.string().min(1),
  vendiScore: z.number().positive(),
  keptCount: z.number().int().nonnegative(),
  rejectedCloneCount: z.number().int().nonnegative(),
  winnerVariantId: z.string().nullable(),
  variants: z.array(portfolioVariantEvaluationSchema),
});
export type PortfolioEvaluateOutput = z.infer<typeof portfolioEvaluateOutputSchema>;

export const proctorJudgeInputSchema = z.strictObject({
  contractId: z.string().min(1),
  variantId: z.string().min(1),
  content: z.string().min(1).max(16000),
  forkWithoutMerge: z.boolean().default(true),
  estimatedSpendUsd: z.number().nonnegative().default(0),
  canaryResults: z.array(z.strictObject({
    canaryId: z.string().min(1),
    passed: z.boolean(),
    note: z.string().optional(),
  })).default([]),
  decisionYesProbability: z.number().min(0).max(1),
  highConfidenceBand: z.number().min(0.5).max(0.99).default(0.85),
  lowConfidenceBand: z.number().min(0.01).max(0.5).default(0.25),
});
export type ProctorJudgeCallInput = z.input<typeof proctorJudgeInputSchema>;

export const proctorJudgeOutputSchema = z.strictObject({
  proctorPassed: z.boolean(),
  vetoLayersFailed: z.array(z.string()),
  decisionBand: z.enum(["auto_pass", "escalate_review", "auto_reject"]),
  finalVerdict: z.enum(["approved", "escalated", "vetoed"]),
  reasons: z.array(z.string()),
});
export type ProctorJudgeOutput = z.infer<typeof proctorJudgeOutputSchema>;

export const harnessGeneRegisterInputSchema = z.strictObject({
  component: z.string().min(1).max(80),
  pathology: z.string().min(1).max(120),
  activationBeacon: z.string().min(1).max(200),
  patchSummary: z.string().min(1).max(800),
  pairedDeltas: z.array(z.number().finite()).min(2).max(200),
});
export type HarnessGeneRegisterCallInput = z.input<typeof harnessGeneRegisterInputSchema>;

export const harnessGeneRecordSchema = z.strictObject({
  geneId: z.string().min(1),
  component: z.string().min(1),
  pathology: z.string().min(1),
  activationBeacon: z.string().min(1),
  patchSummary: z.string().min(1),
  sampleCount: z.number().int().positive(),
  meanDelta: z.number().finite(),
  zScore: z.number().finite(),
  promoted: z.boolean(),
  createdAt: z.number().int().nonnegative(),
});
export type HarnessGeneRecord = z.infer<typeof harnessGeneRecordSchema>;

export const delayedKpiRecordInputSchema = z.strictObject({
  contractId: z.string().min(1),
  armId: z.string().min(1).max(80),
  window: kpiWindowSchema,
  impressions: z.number().int().nonnegative(),
  conversions: z.number().int().nonnegative(),
  surrogateScore: z.number().finite(),
  revenueUsd: z.number().finite().default(0),
});
export type DelayedKpiRecordCallInput = z.input<typeof delayedKpiRecordInputSchema>;

export const impatientBanditEvaluationSchema = z.strictObject({
  contractId: z.string().min(1),
  window: kpiWindowSchema,
  surrogateRankRho: z.number().min(-1).max(1),
  surrogateGuardPassed: z.boolean(),
  recommendedArmId: z.string().nullable(),
  eliminatedArmIds: z.array(z.string()),
  arms: z.array(z.strictObject({
    armId: z.string().min(1),
    impressions: z.number().int().nonnegative(),
    conversions: z.number().int().nonnegative(),
    posteriorMean: z.number().min(0).max(1),
    ucbScore: z.number().finite(),
    eliminated: z.boolean(),
  })),
});
export type ImpatientBanditEvaluation = z.infer<typeof impatientBanditEvaluationSchema>;

export const m8OverviewInputSchema = z.strictObject({
  projectId: z.string().min(1).max(160).optional(),
});
export type M8OverviewCallInput = z.input<typeof m8OverviewInputSchema>;

export const m8OverviewOutputSchema = z.strictObject({
  contracts: z.array(goalContractRecordSchema),
  promotedGenes: z.array(harnessGeneRecordSchema),
  totalVariants: z.number().int().nonnegative(),
  totalKpiObservations: z.number().int().nonnegative(),
});
export type M8OverviewOutput = z.infer<typeof m8OverviewOutputSchema>;
