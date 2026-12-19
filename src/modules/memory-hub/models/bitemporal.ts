export type EdgeInvalidationReason =
  | "superseded"
  | "contradicted"
  | "retracted"
  | "source_drift"
  | "ttl_expired";

export type EdgeEvidenceRelationType =
  | "SUPERSEDED_BY"
  | "CONTRADICTS"
  | "RESTATES"
  | "REFINES";

export const BITEMPORAL_CLOSURE_THRESHOLDS = {
  storeFloor: 0.3,
  closeAbove: 0.8,
} as const;

export const ENTITY_FUZZY_THRESHOLDS = {
  minChars: 6,
  minShannonEntropy: 1.5,
  autoMergeJaccard: 0.9,
  pendingSameAsJaccard: 0.8,
} as const;

export interface BitemporalEdgeSnapshot {
  edgeId: string;
  fromEntityId: string;
  toEntityId: string;
  relationKind: string;
  validAt: number;
  invalidatedAt: number | null;
  createdAt: number;
  expiredAt: number | null;
  supersededByEdgeId: string | null;
  invalidationReason: EdgeInvalidationReason | null;
  confidence: number;
  isStandingRule?: boolean;
}

export interface BitemporalInvalidationDecision {
  newEdgeInvalidatedAt: number | null;
  newEdgeExpiredAt: number | null;
  newEdgeReason: EdgeInvalidationReason | null;
  candidatesToClose: {
    edgeId: string;
    invalidatedAt: number;
    expiredAt: number;
    supersededByEdgeId: string;
    reason: EdgeInvalidationReason;
  }[];
  evidenceLinksToStore: {
    fromEdgeId: string;
    toEdgeId: string;
    relationType: EdgeEvidenceRelationType;
    probability: number;
    closesSourceEdge: boolean;
  }[];
}

export interface EvaluateBitemporalInvalidationInput {
  newEdge: {
    edgeId: string;
    validAt: number;
    invalidatedAt: number | null;
    expiredAt: number | null;
    isProgressEpisode?: boolean;
    explicitSupersession?: boolean;
  };
  contradictingCandidates: readonly {
    edge: BitemporalEdgeSnapshot;
    contradictionProbability: number;
    relationType: EdgeEvidenceRelationType;
  }[];
  nowMs: number;
}

/**
 * Pure bitemporal invalidation evaluator combining Graphiti's forward/backfill
 * rules with Neo4j NAMS two-threshold hysteresis (store >= 0.30, close >= 0.80)
 * and anti-over-invalidation protection for standing rules (ADRs / No-Gos).
 */
export function evaluateBitemporalInvalidation(
  input: EvaluateBitemporalInvalidationInput,
): BitemporalInvalidationDecision {
  let newEdgeInvalidatedAt = input.newEdge.invalidatedAt;
  let newEdgeExpiredAt = input.newEdge.expiredAt;
  let newEdgeReason: EdgeInvalidationReason | null = null;

  if (newEdgeInvalidatedAt !== null && newEdgeExpiredAt === null) {
    newEdgeExpiredAt = input.nowMs;
    newEdgeReason = "superseded";
  }

  const candidatesToClose: BitemporalInvalidationDecision["candidatesToClose"] = [];
  const evidenceLinksToStore: BitemporalInvalidationDecision["evidenceLinksToStore"] = [];

  const newerContradictingValidAts: number[] = [];

  for (const item of input.contradictingCandidates) {
    const prob = Math.max(0, Math.min(1, item.contradictionProbability));
    if (prob < BITEMPORAL_CLOSURE_THRESHOLDS.storeFloor) {
      continue;
    }

    const standingProtected =
      item.edge.isStandingRule === true &&
      input.newEdge.isProgressEpisode === true &&
      input.newEdge.explicitSupersession !== true;

    const shouldClose =
      !standingProtected &&
      prob >= BITEMPORAL_CLOSURE_THRESHOLDS.closeAbove &&
      (item.relationType === "SUPERSEDED_BY" || item.relationType === "CONTRADICTS");

    evidenceLinksToStore.push({
      fromEdgeId: item.edge.edgeId,
      toEdgeId: input.newEdge.edgeId,
      relationType: item.relationType,
      probability: prob,
      closesSourceEdge: shouldClose,
    });

    if (!shouldClose) {
      continue;
    }

    if (item.edge.validAt > input.newEdge.validAt) {
      newerContradictingValidAts.push(item.edge.validAt);
    } else if (
      item.edge.validAt <= input.newEdge.validAt &&
      (item.edge.invalidatedAt === null || item.edge.invalidatedAt > input.newEdge.validAt)
    ) {
      candidatesToClose.push({
        edgeId: item.edge.edgeId,
        invalidatedAt: input.newEdge.validAt,
        expiredAt: item.edge.expiredAt ?? input.nowMs,
        supersededByEdgeId: input.newEdge.edgeId,
        reason: item.relationType === "SUPERSEDED_BY" ? "superseded" : "contradicted",
      });
    }
  }

  if (newerContradictingValidAts.length > 0) {
    const earliestNewerValidAt = Math.min(...newerContradictingValidAts);
    if (newEdgeInvalidatedAt === null || earliestNewerValidAt < newEdgeInvalidatedAt) {
      newEdgeInvalidatedAt = earliestNewerValidAt;
    }
    newEdgeExpiredAt = input.nowMs;
    newEdgeReason = "superseded";
  }

  return {
    newEdgeInvalidatedAt,
    newEdgeExpiredAt,
    newEdgeReason,
    candidatesToClose,
    evidenceLinksToStore,
  };
}

/**
 * Closed-open bitemporal point-in-time check:
 * [validAt, invalidatedAt) for world validity and [createdAt, expiredAt) for system belief.
 */
export function isActiveAtPointInTime(
  record: {
    validAt: number;
    invalidatedAt: number | null;
    createdAt: number;
    expiredAt: number | null;
  },
  asOfValidMs: number,
  asOfTxMs: number,
): boolean {
  const validMatch =
    record.validAt <= asOfValidMs &&
    (record.invalidatedAt === null || record.invalidatedAt > asOfValidMs);
  const txMatch =
    record.createdAt <= asOfTxMs &&
    (record.expiredAt === null || record.expiredAt > asOfTxMs);
  return validMatch && txMatch;
}

export interface NonRevivalDecision {
  admitted: boolean;
  reasonCode: "admitted_new" | "admitted_higher_version" | "admitted_operator_override" | "blocked_retracted_non_revival";
}

/**
 * Governed Persistent Memory (arXiv:2608.12476) non-revival invariant:
 * A retracted wiki page cannot silently reappear with the same content hash and
 * equal/lower version unless an explicit higher version or operator override is provided.
 */
export function evaluateNonRevivalAdmission(params: {
  retractedAt: number | null;
  retractedContentSha256: string | null;
  retractedVersion: number | null;
  incomingContentSha256: string;
  incomingVersion: number;
  operatorReadmit?: boolean;
}): NonRevivalDecision {
  if (params.retractedAt === null) {
    return { admitted: true, reasonCode: "admitted_new" };
  }
  if (params.operatorReadmit === true) {
    return { admitted: true, reasonCode: "admitted_operator_override" };
  }
  if (params.retractedVersion !== null && params.incomingVersion > params.retractedVersion) {
    return { admitted: true, reasonCode: "admitted_higher_version" };
  }
  if (
    params.retractedContentSha256 === params.incomingContentSha256 ||
    (params.retractedVersion !== null && params.incomingVersion <= params.retractedVersion)
  ) {
    return { admitted: false, reasonCode: "blocked_retracted_non_revival" };
  }
  return { admitted: true, reasonCode: "admitted_new" };
}

export function computeShannonEntropy(value: string): number {
  const trimmed = value.trim().toLowerCase();
  if (trimmed.length === 0) {
    return 0;
  }
  const counts = new Map<string, number>();
  for (const ch of trimmed) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / trimmed.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

export function extractCharacterTrigrams(value: string): Set<string> {
  const norm = value.trim().toLowerCase().replace(/\s+/g, " ");
  const trigrams = new Set<string>();
  if (norm.length < 3) {
    if (norm.length > 0) {
      trigrams.add(norm);
    }
    return trigrams;
  }
  for (let i = 0; i <= norm.length - 3; i += 1) {
    trigrams.add(norm.slice(i, i + 3));
  }
  return trigrams;
}

export function computeTrigramJaccard(left: string, right: string): number {
  const a = extractCharacterTrigrams(left);
  const b = extractCharacterTrigrams(right);
  if (a.size === 0 && b.size === 0) {
    return 1;
  }
  if (a.size === 0 || b.size === 0) {
    return 0;
  }
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) {
      intersection += 1;
    }
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export type FuzzyEntityMatchBand = "auto_merge" | "pending_same_as" | "distinct" | "skipped_low_entropy";

export function classifyFuzzyEntityMatch(
  left: string,
  right: string,
): { band: FuzzyEntityMatchBand; jaccard: number; minEntropy: number } {
  const leftTrimmed = left.trim();
  const rightTrimmed = right.trim();
  const minEntropy = Math.min(computeShannonEntropy(leftTrimmed), computeShannonEntropy(rightTrimmed));
  if (
    leftTrimmed.length < ENTITY_FUZZY_THRESHOLDS.minChars ||
    rightTrimmed.length < ENTITY_FUZZY_THRESHOLDS.minChars ||
    minEntropy < ENTITY_FUZZY_THRESHOLDS.minShannonEntropy
  ) {
    return { band: "skipped_low_entropy", jaccard: 0, minEntropy };
  }
  const jaccard = computeTrigramJaccard(leftTrimmed, rightTrimmed);
  if (jaccard >= ENTITY_FUZZY_THRESHOLDS.autoMergeJaccard) {
    return { band: "auto_merge", jaccard, minEntropy };
  }
  if (jaccard >= ENTITY_FUZZY_THRESHOLDS.pendingSameAsJaccard) {
    return { band: "pending_same_as", jaccard, minEntropy };
  }
  return { band: "distinct", jaccard, minEntropy };
}
