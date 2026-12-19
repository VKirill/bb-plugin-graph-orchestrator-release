import { createHash } from "node:crypto";
import { plateauOverPromotionGuardSchema } from "@/src/contracts/distiller-schemas";
import type {
  CandidateStatus,
  DistillerFailureRegime,
  DistillerRegimeHistogram,
  DistillerSourceKind,
  DistillerStopReason,
  NamsGroundingInput,
  NamsGroundingResult,
  PlateauOverPromotionGuard,
  RepairSeamKind,
} from "@/src/contracts/distiller-schemas";

export const REGIME_TO_SEAMS: Readonly<Record<DistillerFailureRegime, readonly RepairSeamKind[]>> = {
  skill_gap: ["evolve_block_skill"],
  prompt_ambiguity: ["evolve_block_skill"],
  context_crowding: ["context_packer_rule"],
  judge_wrong: ["critic_rubric"],
  rubric_wrong: ["critic_rubric"],
  env_wall: [],
};

export const ALL_FAILURE_REGIMES: readonly DistillerFailureRegime[] = [
  "skill_gap",
  "prompt_ambiguity",
  "context_crowding",
  "judge_wrong",
  "rubric_wrong",
  "env_wall",
];

export function isRegimeOptimizable(regime: DistillerFailureRegime): boolean {
  return REGIME_TO_SEAMS[regime].length > 0;
}

export function createEmptyRegimeHistogram(): DistillerRegimeHistogram {
  return {
    skill_gap: 0,
    prompt_ambiguity: 0,
    context_crowding: 0,
    judge_wrong: 0,
    rubric_wrong: 0,
    env_wall: 0,
  };
}

export interface ClassifyFailureRegimeInput {
  sourceKind: DistillerSourceKind;
  failureSignature?: string;
  summary: string;
  explicitRegime?: DistillerFailureRegime;
}

const ENV_WALL_PATTERN = /\b(env_wall|quota|429|rate.?limit|econnrefused|etimedout|enospc|eacces|eperm|network|socket|os.?wall|sandbox.?wall|docker|out.?of.?memory|oom)\b/i;
const JUDGE_WRONG_PATTERN = /\b(judge_wrong|false.?positive|verifier.?error|critic.?hallucinat|wrong.?verdict|miscalibrat)\b/i;
const RUBRIC_WRONG_PATTERN = /\b(rubric_wrong|rubric|criteria.?gap|scoring.?rule|eval.?spec)\b/i;
const CONTEXT_CROWDING_PATTERN = /\b(context_crowding|token.?budget|token.?overflow|truncat|context.?window|too.?many.?tokens|4500)\b/i;
const PROMPT_AMBIGUITY_PATTERN = /\b(prompt_ambiguity|ambiguous|unclear.?instruction|misunderstood|tone|style.?rule)\b/i;

export function classifyFailureRegime(input: ClassifyFailureRegimeInput): DistillerFailureRegime {
  if (input.explicitRegime !== undefined) {
    return input.explicitRegime;
  }

  const combined = `${input.failureSignature ?? ""} ${input.summary}`.toLowerCase();
  if (ENV_WALL_PATTERN.test(combined)) {
    return "env_wall";
  }
  if (JUDGE_WRONG_PATTERN.test(combined)) {
    return "judge_wrong";
  }
  if (RUBRIC_WRONG_PATTERN.test(combined)) {
    return "rubric_wrong";
  }
  if (CONTEXT_CROWDING_PATTERN.test(combined)) {
    return "context_crowding";
  }
  if (
    input.sourceKind === "owner_pushback" ||
    input.sourceKind === "editorial_correction" ||
    PROMPT_AMBIGUITY_PATTERN.test(combined)
  ) {
    return "prompt_ambiguity";
  }
  return "skill_gap";
}

export const SIX_HOUR_BUCKET_MS = 6 * 3600 * 1000;

export function computeSixHourDedupeKey(params: {
  projectId: string;
  routeKind: string;
  regime: DistillerFailureRegime;
  signature: string;
  timestampMs: number;
}): string {
  const bucket = Math.floor(params.timestampMs / SIX_HOUR_BUCKET_MS);
  return "dedupe_" + createHash("sha256").update([
    params.projectId.trim(),
    params.routeKind.trim(),
    params.regime,
    params.signature.trim().toLowerCase(),
    String(bucket),
  ].join("|")).digest("hex").slice(0, 24);
}

export const SKILL_GROUNDING_THRESHOLD = 0.90;
export const SKILL_COVERAGE_THRESHOLD = 0.60;
export const SKILL_MIN_STEPS = 3;

export function evaluateNamsGroundingGate(input: NamsGroundingInput): NamsGroundingResult {
  const reasons: string[] = [];
  if (input.groundingScore < SKILL_GROUNDING_THRESHOLD) {
    reasons.push("grounding_below_0_90");
  }
  if (input.coverageScore < SKILL_COVERAGE_THRESHOLD) {
    reasons.push("coverage_below_0_60");
  }
  if (input.stepCount < SKILL_MIN_STEPS) {
    reasons.push("step_count_below_3");
  }

  if (reasons.length > 0) {
    return {
      groundingScore: input.groundingScore,
      coverageScore: input.coverageScore,
      stepCount: input.stepCount,
      passed: false,
      withheld: true,
      splitSuggestion: "Split broad skill (" + input.targetSkillPath + ") into focused route-scoped sub-skills grounded >= 0.90",
      reasons,
    };
  }

  return {
    groundingScore: input.groundingScore,
    coverageScore: input.coverageScore,
    stepCount: input.stepCount,
    passed: true,
    withheld: false,
    splitSuggestion: null,
    reasons: [],
  };
}

export const DEFAULT_PLATEAU_OVER_PROMOTION_GUARD: PlateauOverPromotionGuard = {
  maxConsecutiveDiscardsPerRegime: 3,
  confirmNoiseFloorDelta: 0.02,
  maxPromotionsPerDistillRun: 2,
  highBaselineThreshold: 0.8,
  minMarginalGainDelta: 0.015,
  saturatedEvalThreshold: 0.98,
};

export const DEFAULT_PLATEAU_GUARD: PlateauOverPromotionGuard = DEFAULT_PLATEAU_OVER_PROMOTION_GUARD;

export function tightenPlateauGuardOverride(
  override?: Partial<PlateauOverPromotionGuard>,
): PlateauOverPromotionGuard {
  return {
    maxConsecutiveDiscardsPerRegime: Math.min(
      DEFAULT_PLATEAU_OVER_PROMOTION_GUARD.maxConsecutiveDiscardsPerRegime,
      Math.max(
        1,
        override?.maxConsecutiveDiscardsPerRegime ?? DEFAULT_PLATEAU_OVER_PROMOTION_GUARD.maxConsecutiveDiscardsPerRegime,
      ),
    ),
    confirmNoiseFloorDelta: Math.max(
      DEFAULT_PLATEAU_OVER_PROMOTION_GUARD.confirmNoiseFloorDelta,
      override?.confirmNoiseFloorDelta ?? DEFAULT_PLATEAU_OVER_PROMOTION_GUARD.confirmNoiseFloorDelta,
    ),
    maxPromotionsPerDistillRun: Math.min(
      DEFAULT_PLATEAU_OVER_PROMOTION_GUARD.maxPromotionsPerDistillRun,
      Math.max(
        1,
        override?.maxPromotionsPerDistillRun ?? DEFAULT_PLATEAU_OVER_PROMOTION_GUARD.maxPromotionsPerDistillRun,
      ),
    ),
    highBaselineThreshold: Math.min(
      DEFAULT_PLATEAU_OVER_PROMOTION_GUARD.highBaselineThreshold,
      Math.max(
        0,
        override?.highBaselineThreshold ?? DEFAULT_PLATEAU_OVER_PROMOTION_GUARD.highBaselineThreshold,
      ),
    ),
    minMarginalGainDelta: Math.max(
      DEFAULT_PLATEAU_OVER_PROMOTION_GUARD.minMarginalGainDelta,
      override?.minMarginalGainDelta ?? DEFAULT_PLATEAU_OVER_PROMOTION_GUARD.minMarginalGainDelta,
    ),
    saturatedEvalThreshold: Math.min(
      DEFAULT_PLATEAU_OVER_PROMOTION_GUARD.saturatedEvalThreshold,
      Math.max(
        0.5,
        override?.saturatedEvalThreshold ?? DEFAULT_PLATEAU_OVER_PROMOTION_GUARD.saturatedEvalThreshold,
      ),
    ),
  };
}

export interface PlateauPromotionInput {
  baselineScore: number;
  optimizeDelta: number;
  targetRegimeDelta: number;
  confirmDelta: number;
  promotionsSoFar: number;
  consecutiveDiscardsForRegime: number;
  saturatedStreakCount: number;
  guard?: Partial<PlateauOverPromotionGuard>;
}

export interface PlateauPromotionDecision {
  approved: boolean;
  status: CandidateStatus;
  stopReason: DistillerStopReason | null;
  confirmThreshold: number;
  reasons: string[];
}

export function evaluatePlateauPromotionGate(params: PlateauPromotionInput): PlateauPromotionDecision {
  const guard = plateauOverPromotionGuardSchema.parse(tightenPlateauGuardOverride(params.guard));

  if (params.baselineScore >= guard.saturatedEvalThreshold && params.saturatedStreakCount >= 3) {
    return {
      approved: false,
      status: "retired_saturated",
      stopReason: "saturated_eval_retired",
      confirmThreshold: guard.confirmNoiseFloorDelta,
      reasons: ["eval_fixture_saturated"],
    };
  }

  if (params.consecutiveDiscardsForRegime >= guard.maxConsecutiveDiscardsPerRegime) {
    return {
      approved: false,
      status: "discarded",
      stopReason: "max_consecutive_discards",
      confirmThreshold: guard.confirmNoiseFloorDelta,
      reasons: ["max_consecutive_discards_per_regime_reached"],
    };
  }

  if (params.optimizeDelta <= 0 || params.targetRegimeDelta >= 0) {
    const reasons: string[] = [];
    if (params.optimizeDelta <= 0) {
      reasons.push("optimize_delta_not_positive");
    }
    if (params.targetRegimeDelta >= 0) {
      reasons.push("target_regime_delta_not_negative");
    }
    return {
      approved: false,
      status: "discarded",
      stopReason: null,
      confirmThreshold: guard.confirmNoiseFloorDelta,
      reasons,
    };
  }

  if (params.confirmDelta < guard.confirmNoiseFloorDelta) {
    return {
      approved: false,
      status: "confirm_rejected",
      stopReason: null,
      confirmThreshold: guard.confirmNoiseFloorDelta,
      reasons: ["confirm_delta_below_noise_floor"],
    };
  }

  if (params.baselineScore >= guard.highBaselineThreshold && params.promotionsSoFar >= guard.maxPromotionsPerDistillRun) {
    return {
      approved: false,
      status: "confirm_rejected",
      stopReason: "plateau_over_promotion_guard",
      confirmThreshold: guard.confirmNoiseFloorDelta,
      reasons: ["plateau_max_promotions_cap_reached"],
    };
  }

  if (params.confirmDelta < guard.minMarginalGainDelta) {
    return {
      approved: false,
      status: "confirm_rejected",
      stopReason: "plateau_over_promotion_guard",
      confirmThreshold: guard.confirmNoiseFloorDelta,
      reasons: ["confirm_delta_below_min_marginal_gain"],
    };
  }

  return {
    approved: true,
    status: "promoted",
    stopReason: null,
    confirmThreshold: guard.confirmNoiseFloorDelta,
    reasons: [],
  };
}

export interface NextOptimizableRegimeInput {
  histogram: DistillerRegimeHistogram;
  exhaustedRegimes: readonly DistillerFailureRegime[];
}

export interface NextOptimizableRegimeResult {
  nextRegime: DistillerFailureRegime | null;
  seams: readonly RepairSeamKind[];
  namedWall: string;
  stopReason: DistillerStopReason | null;
}

export function selectNextOptimizableRegime(params: NextOptimizableRegimeInput): NextOptimizableRegimeResult {
  let nextRegime: DistillerFailureRegime | null = null;
  let nextRegimeCount = 0;
  for (const regime of ALL_FAILURE_REGIMES) {
    const count = params.histogram[regime];
    if (count <= 0 || !isRegimeOptimizable(regime) || params.exhaustedRegimes.includes(regime)) {
      continue;
    }
    if (nextRegime === null || count > nextRegimeCount) {
      nextRegime = regime;
      nextRegimeCount = count;
    }
  }

  if (nextRegime !== null) {
    return {
      nextRegime,
      seams: REGIME_TO_SEAMS[nextRegime],
      namedWall: "none",
      stopReason: null,
    };
  }

  let dominantExhaustedRegime: DistillerFailureRegime | null = null;
  let dominantExhaustedCount = 0;
  for (const regime of ALL_FAILURE_REGIMES) {
    if (!params.exhaustedRegimes.includes(regime)) {
      continue;
    }
    const count = params.histogram[regime];
    if (count > 0 && (dominantExhaustedRegime === null || count > dominantExhaustedCount)) {
      dominantExhaustedRegime = regime;
      dominantExhaustedCount = count;
    }
  }

  let namedWall = "no_failures_recorded";
  if (
    params.histogram.env_wall > 0 &&
    (dominantExhaustedRegime === null || params.histogram.env_wall >= dominantExhaustedCount)
  ) {
    namedWall = "env_wall";
  } else if (dominantExhaustedRegime !== null) {
    namedWall = dominantExhaustedRegime;
  }

  return {
    nextRegime: null,
    seams: [],
    namedWall,
    stopReason: "no_optimizable_regime_remaining",
  };
}
