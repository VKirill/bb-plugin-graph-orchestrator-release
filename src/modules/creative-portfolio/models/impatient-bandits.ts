import type {
  ImpatientBanditEvaluation,
  KpiWindow,
} from "@/src/contracts/m8-portfolio-schemas";

export interface KpiArmAggregate {
  armId: string;
  impressions: number;
  conversions: number;
  avgSurrogateScore: number;
  revenueUsd: number;
}

function rankArray(values: readonly number[]): number[] {
  const indexed = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranks = new Array<number>(values.length).fill(0);
  let i = 0;
  while (i < indexed.length) {
    let j = i;
    while (j + 1 < indexed.length && indexed[j + 1]!.v === indexed[i]!.v) {
      j += 1;
    }
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k += 1) {
      ranks[indexed[k]!.i] = avgRank;
    }
    i = j + 1;
  }
  return ranks;
}

export function computeSpearmanRankCorrelation(
  surrogateScores: readonly number[],
  trueRates: readonly number[],
): number {
  const n = Math.min(surrogateScores.length, trueRates.length);
  if (n < 2) {
    return 1;
  }
  const rx = rankArray(surrogateScores.slice(0, n));
  const ry = rankArray(trueRates.slice(0, n));
  const meanX = rx.reduce((a, b) => a + b, 0) / n;
  const meanY = ry.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = rx[i]! - meanX;
    const dy = ry[i]! - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  if (denX === 0 || denY === 0) {
    return 0;
  }
  return Number(Math.max(-1, Math.min(1, num / Math.sqrt(denX * denY))).toFixed(4));
}

const MIN_IMPRESSIONS_BY_WINDOW: Record<KpiWindow, number> = {
  "6h": 50,
  "24h": 150,
  "72h": 400,
  "30d": 1000,
};

export function evaluateImpatientBandits(
  contractId: string,
  window: KpiWindow,
  aggregates: readonly KpiArmAggregate[],
): ImpatientBanditEvaluation {
  if (aggregates.length === 0) {
    return {
      contractId,
      window,
      surrogateRankRho: 0,
      surrogateGuardPassed: false,
      recommendedArmId: null,
      eliminatedArmIds: [],
      arms: [],
    };
  }

  // Beta(1, 1) prior Bayesian posterior per arm
  const totalImpressions = Math.max(1, aggregates.reduce((acc, a) => acc + a.impressions, 0));
  const computed = aggregates.map((arm) => {
    const alpha = 1 + arm.conversions;
    const beta = 1 + Math.max(0, arm.impressions - arm.conversions);
    const mean = alpha / (alpha + beta);
    const sd = Math.sqrt((alpha * beta) / ((alpha + beta) * (alpha + beta) * (alpha + beta + 1)));
    const ucb = mean + 1.96 * sd + 0.05 * Math.sqrt(Math.log(totalImpressions + 1) / Math.max(1, arm.impressions));
    const lcb = Math.max(0, mean - 1.96 * sd);
    return { arm, mean, ucb, lcb };
  });

  const rho = computeSpearmanRankCorrelation(
    computed.map((c) => c.arm.avgSurrogateScore),
    computed.map((c) => c.mean),
  );
  const surrogateGuardPassed = aggregates.length < 2 ? true : rho > 0;

  computed.sort((a, b) => b.mean - a.mean);
  const best = computed[0]!;
  const minImpressions = MIN_IMPRESSIONS_BY_WINDOW[window];

  const eliminatedArmIds: string[] = [];
  const arms = computed.map((entry) => {
    const canEliminate =
      surrogateGuardPassed &&
      entry.arm.armId !== best.arm.armId &&
      entry.arm.impressions >= minImpressions &&
      best.arm.impressions >= minImpressions &&
      entry.ucb < best.lcb;
    if (canEliminate) {
      eliminatedArmIds.push(entry.arm.armId);
    }
    return {
      armId: entry.arm.armId,
      impressions: entry.arm.impressions,
      conversions: entry.arm.conversions,
      posteriorMean: Number(entry.mean.toFixed(5)),
      ucbScore: Number(entry.ucb.toFixed(5)),
      eliminated: canEliminate,
    };
  });

  return {
    contractId,
    window,
    surrogateRankRho: rho,
    surrogateGuardPassed,
    recommendedArmId: best.arm.armId,
    eliminatedArmIds,
    arms,
  };
}
