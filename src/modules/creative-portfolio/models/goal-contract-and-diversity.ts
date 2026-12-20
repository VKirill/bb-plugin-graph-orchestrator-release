import type {
  GoalContractRecord,
  KillGateCheckInput,
  KillGateEvaluation,
  PortfolioVariantEvaluation,
  PortfolioVariantInput,
} from "@/src/contracts/m8-portfolio-schemas";

export interface Ucb1Arm {
  armId: string;
  modelFamily: string;
  pulls: number;
  meanReward: number;
}

export function selectUcb1ModelSubgroups(
  arms: readonly Ucb1Arm[],
  totalPulls: number,
  k: number,
  explorationC = 1.414,
): Ucb1Arm[] {
  if (arms.length === 0 || k <= 0) {
    return [];
  }
  const safeTotal = Math.max(1, totalPulls);
  const scored = arms.map((arm) => ({
    arm,
    ucb: arm.pulls <= 0
      ? Number.POSITIVE_INFINITY
      : arm.meanReward + explorationC * Math.sqrt(Math.log(safeTotal) / arm.pulls),
  }));
  scored.sort((a, b) => b.ucb - a.ucb);

  // Prefer heterogeneous model families first, then fill remaining slots by UCB score.
  const picked: Ucb1Arm[] = [];
  const usedFamilies = new Set<string>();
  for (const item of scored) {
    if (picked.length >= k) {
      break;
    }
    if (!usedFamilies.has(item.arm.modelFamily)) {
      usedFamilies.add(item.arm.modelFamily);
      picked.push(item.arm);
    }
  }
  for (const item of scored) {
    if (picked.length >= k) {
      break;
    }
    if (!picked.some((existing) => existing.armId === item.arm.armId)) {
      picked.push(item.arm);
    }
  }
  return picked;
}

export function evaluateKillGates(
  contract: Pick<
    GoalContractRecord,
    "baselineValue" | "targetDeltaPct" | "maxWallClockHours" | "minSampleSize" | "minAdoptionRate" | "maxTokenBudgetUsd"
  >,
  actuals: KillGateCheckInput,
): KillGateEvaluation {
  const reasons: string[] = [];
  let verdict: "pass" | "warn" | "kill" = "pass";
  const tokenRoiRatio = actuals.spentTokenUsd <= 0
    ? (actuals.observedDeltaPct >= 0 ? 1 : -1)
    : Number(((actuals.observedDeltaPct / Math.max(1, contract.targetDeltaPct)) / Math.max(0.01, actuals.spentTokenUsd / contract.maxTokenBudgetUsd)).toFixed(4));

  if (actuals.spentTokenUsd > contract.maxTokenBudgetUsd) {
    verdict = "kill";
    reasons.push("Token budget exceeded (" + actuals.spentTokenUsd.toFixed(2) + " > " + contract.maxTokenBudgetUsd.toFixed(2) + " USD).");
  }
  if (actuals.elapsedHours > contract.maxWallClockHours && actuals.observedDeltaPct < contract.targetDeltaPct * 0.5) {
    verdict = "kill";
    reasons.push("Wall-clock deadline exceeded without reaching half of target delta.");
  }
  if (actuals.sampleSize >= contract.minSampleSize && actuals.adoptionRate < contract.minAdoptionRate) {
    verdict = "kill";
    reasons.push("Adoption rate (" + actuals.adoptionRate.toFixed(3) + ") below kill floor (" + contract.minAdoptionRate.toFixed(3) + ").");
  }
  if (verdict !== "kill" && actuals.sampleSize < contract.minSampleSize) {
    verdict = "warn";
    reasons.push("Sample size (" + String(actuals.sampleSize) + ") has not yet reached minimum A/B threshold (" + String(contract.minSampleSize) + ").");
  }
  if (verdict === "pass" && tokenRoiRatio < 0.5) {
    verdict = "warn";
    reasons.push("Token ROI ratio (" + tokenRoiRatio.toFixed(2) + ") is below 0.50.");
  }

  return { verdict, reasons, tokenRoiRatio };
}

export function computeTextCharVector(text: string, dims = 32): number[] {
  const vec = new Array<number>(dims).fill(0);
  const normalized = text.toLowerCase().replace(/\s+/g, " ").trim();
  if (normalized.length === 0) {
    return vec;
  }
  for (let i = 0; i < normalized.length; i += 1) {
    const gram = normalized.slice(i, i + 3);
    let hash = 2166136261;
    for (let j = 0; j < gram.length; j += 1) {
      hash ^= gram.charCodeAt(j);
      hash = Math.imul(hash, 16777619);
    }
    const idx = (hash >>> 0) % dims;
    vec[idx] = (vec[idx] ?? 0) + 1;
  }
  const norm = Math.sqrt(vec.reduce((acc, v) => acc + v * v, 0));
  return norm === 0 ? vec : vec.map((v) => v / norm);
}

export function cosineSimilarity(left: readonly number[], right: readonly number[]): number {
  const len = Math.min(left.length, right.length);
  if (len === 0) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i += 1) {
    const a = left[i] ?? 0;
    const b = right[i] ?? 0;
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  if (normA === 0 || normB === 0) {
    return 0;
  }
  return Math.max(-1, Math.min(1, dot / (Math.sqrt(normA) * Math.sqrt(normB))));
}

function jacobiEigenvalues(matrix: number[][], maxIter = 80): number[] {
  const n = matrix.length;
  if (n === 0) {
    return [];
  }
  if (n === 1) {
    return [matrix[0]![0]!];
  }
  const a = matrix.map((row) => [...row]);
  for (let iter = 0; iter < maxIter; iter += 1) {
    let p = 0;
    let q = 1;
    let maxOff = 0;
    for (let i = 0; i < n; i += 1) {
      for (let j = i + 1; j < n; j += 1) {
        const val = Math.abs(a[i]![j]!);
        if (val > maxOff) {
          maxOff = val;
          p = i;
          q = j;
        }
      }
    }
    if (maxOff < 1e-10) {
      break;
    }
    const app = a[p]![p]!;
    const aqq = a[q]![q]!;
    const apq = a[p]![q]!;
    const tau = (aqq - app) / (2 * apq);
    const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
    const c = 1 / Math.sqrt(1 + t * t);
    const s = t * c;

    for (let k = 0; k < n; k += 1) {
      if (k !== p && k !== q) {
        const akp = a[k]![p]!;
        const akq = a[k]![q]!;
        a[k]![p] = c * akp - s * akq;
        a[p]![k] = a[k]![p]!;
        a[k]![q] = s * akp + c * akq;
        a[q]![k] = a[k]![q]!;
      }
    }
    a[p]![p] = c * c * app - 2 * s * c * apq + s * s * aqq;
    a[q]![q] = s * s * app + 2 * s * c * apq + c * c * aqq;
    a[p]![q] = 0;
    a[q]![p] = 0;
  }
  return a.map((row, idx) => row[idx]!);
}

export function computeVendiScore(vectors: readonly (readonly number[])[]): number {
  const n = vectors.length;
  if (n <= 1) {
    return 1;
  }
  const gram: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i += 1) {
    gram[i]![i] = 1 / n;
    for (let j = i + 1; j < n; j += 1) {
      const sim = Math.max(0, cosineSimilarity(vectors[i]!, vectors[j]!)) / n;
      gram[i]![j] = sim;
      gram[j]![i] = sim;
    }
  }
  const eigenvalues = jacobiEigenvalues(gram);
  let entropy = 0;
  for (const lambda of eigenvalues) {
    if (lambda > 1e-12) {
      entropy -= lambda * Math.log(lambda);
    }
  }
  return Number(Math.max(1, Math.exp(entropy)).toFixed(4));
}

export function evaluatePortfolioDiversityAndQdRec(params: {
  variants: readonly PortfolioVariantInput[];
  cloneCosineThreshold: number;
  objectiveWeights: readonly number[];
}): {
  vendiScore: number;
  keptCount: number;
  rejectedCloneCount: number;
  winnerVariantId: string | null;
  evaluations: PortfolioVariantEvaluation[];
} {
  const vectors = params.variants.map((v) => v.embedding ?? computeTextCharVector(v.content));
  const keptIndices: number[] = [];
  const rejectedOf = new Map<number, { cloneOf: string; maxCos: number }>();
  const maxCosByIdx = new Map<number, number>();

  for (let i = 0; i < params.variants.length; i += 1) {
    let bestSim = 0;
    let bestId: string | null = null;
    for (const kIdx of keptIndices) {
      const sim = Math.max(0, cosineSimilarity(vectors[i]!, vectors[kIdx]!));
      if (sim > bestSim) {
        bestSim = sim;
        bestId = params.variants[kIdx]!.variantId;
      }
    }
    maxCosByIdx.set(i, Number(bestSim.toFixed(4)));
    if (bestId !== null && bestSim > params.cloneCosineThreshold) {
      rejectedOf.set(i, { cloneOf: bestId, maxCos: bestSim });
    } else {
      keptIndices.push(i);
    }
  }

  const keptVectors = keptIndices.map((idx) => vectors[idx]!);
  const vendiScore = computeVendiScore(keptVectors);

  // Chebyshev MOEA/D scalarization with ideal point z* = 1.0 on each objective
  const weightSum = params.objectiveWeights.reduce((acc, w) => acc + w, 0) || 1;
  const normWeights = params.objectiveWeights.map((w) => w / weightSum);

  const rawKeptMetrics = keptIndices.map((idx) => {
    const variant = params.variants[idx]!;
    const objectives = variant.objectives ?? [0.5, 0.5];
    let chebyshev = 0;
    for (let j = 0; j < normWeights.length; j += 1) {
      const obj = objectives[j] ?? 0.5;
      const loss = normWeights[j]! * Math.abs(1 - obj);
      if (loss > chebyshev) {
        chebyshev = loss;
      }
    }
    // Novelty-First k-NN average distance to other kept variants
    const distances: number[] = [];
    for (const otherIdx of keptIndices) {
      if (otherIdx !== idx) {
        distances.push(1 - Math.max(0, cosineSimilarity(vectors[idx]!, vectors[otherIdx]!)));
      }
    }
    distances.sort((a, b) => a - b);
    const kNeighbors = distances.slice(0, Math.min(3, distances.length));
    const novelty = kNeighbors.length === 0
      ? 1
      : kNeighbors.reduce((acc, d) => acc + d, 0) / kNeighbors.length;
    const rationaleBonus = (variant.rationale?.trim().length ?? 0) >= 20 ? 0.05 : 0;
    const combinedScore = (1 - chebyshev) * 0.7 + novelty * 0.25 + rationaleBonus;
    return { idx, chebyshev, novelty, combinedScore };
  });

  rawKeptMetrics.sort((a, b) => b.combinedScore - a.combinedScore);
  const rankByIdx = new Map<number, number>();
  const metricsByIdx = new Map<number, { chebyshev: number; novelty: number }>();
  rawKeptMetrics.forEach((entry, rankIdx) => {
    rankByIdx.set(entry.idx, rankIdx + 1);
    metricsByIdx.set(entry.idx, { chebyshev: entry.chebyshev, novelty: entry.novelty });
  });

  const evaluations: PortfolioVariantEvaluation[] = params.variants.map((variant, idx) => {
    const cloneInfo = rejectedOf.get(idx);
    const m = metricsByIdx.get(idx);
    return {
      variantId: variant.variantId,
      modelFamily: variant.modelFamily,
      modelId: variant.modelId,
      sandboxBranch: variant.sandboxBranch ?? null,
      rejectedAsCloneOf: cloneInfo?.cloneOf ?? null,
      maxCosineToKept: maxCosByIdx.get(idx) ?? 0,
      noveltyKnnScore: Number((m?.novelty ?? 0).toFixed(4)),
      moeadChebyshevLoss: Number((m?.chebyshev ?? 1).toFixed(4)),
      qdRecRank: rankByIdx.get(idx) ?? null,
    };
  });

  const winnerIdx = rawKeptMetrics[0]?.idx;
  return {
    vendiScore,
    keptCount: keptIndices.length,
    rejectedCloneCount: rejectedOf.size,
    winnerVariantId: winnerIdx === undefined ? null : params.variants[winnerIdx]!.variantId,
    evaluations,
  };
}
