import { createHash } from "node:crypto";

import { evidenceCardVerdictSchema } from "@/src/contracts/review-schemas";
import type {
  EvidenceCardVerdict,
  ReviewFindingRecord,
  ReviewRiskLevel,
} from "@/src/contracts/review-schemas";

export interface AcceptanceKeyInput {
  contractVersion: number;
  contractSha: string;
  trunkSha: string;
  candidateTreeSha: string;
  verdictSha: string;
}

export function computeAcceptanceKey(params: AcceptanceKeyInput): string {
  const payload = "v1|" +
    String(params.contractVersion) + "|" +
    params.contractSha + "|" +
    params.trunkSha + "|" +
    params.candidateTreeSha + "|" +
    params.verdictSha;
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

export interface TrunkCarryInput {
  interveningTrunkChangedPaths: readonly string[];
  ownsPaths: readonly string[];
  checkPaths: readonly string[];
  hadHumanDecision: boolean;
}

export interface TrunkCarryResult {
  eligible: boolean;
  reason: string;
  overlappingPaths: string[];
}

function normalizeCarryPath(path: string): string {
  let normalized = path.replace(/\\/g, "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  normalized = normalized.replace(/\/+/g, "/");
  while (normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function isRootCarryPath(path: string): boolean {
  return path === "" || path === ".";
}

function carryPathsOverlap(left: string, right: string): boolean {
  if (isRootCarryPath(left) || isRootCarryPath(right)) {
    return true;
  }
  return left === right || left.startsWith(right + "/") || right.startsWith(left + "/");
}

export function evaluateTrunkCarry(params: TrunkCarryInput): TrunkCarryResult {
  if (params.hadHumanDecision === true) {
    return {
      eligible: false,
      reason: "human_consent_never_carries",
      overlappingPaths: [],
    };
  }

  const protectedPaths = [...params.ownsPaths, ...params.checkPaths].map(normalizeCarryPath);
  const overlappingPaths = new Set<string>();
  for (const changedPath of params.interveningTrunkChangedPaths) {
    const normalizedChangedPath = normalizeCarryPath(changedPath);
    const overlapsProtectedPath = protectedPaths.some(protectedPath =>
      carryPathsOverlap(normalizedChangedPath, protectedPath)
    );
    if (overlapsProtectedPath) {
      overlappingPaths.add(normalizedChangedPath);
    }
  }

  if (overlappingPaths.size > 0) {
    return {
      eligible: false,
      reason: "trunk_overlap_invalidates_carry",
      overlappingPaths: [...overlappingPaths].sort(),
    };
  }
  return {
    eligible: true,
    reason: "disjoint_trunk_carry_valid",
    overlappingPaths: [],
  };
}

export interface CompileMergeJudgeVerdictInput {
  reviewId: string;
  contractVersion: number;
  contractSha: string;
  trunkSha: string;
  candidateTreeSha: string;
  stage0Passed: boolean;
  stage0BlockingReasons: readonly string[];
  fixLoopIndex: number;
  riskLevel: ReviewRiskLevel;
  verifiedFindings: readonly ReviewFindingRecord[];
  trunkCarry: {
    eligible: boolean;
    reason: string;
  };
}

function canonicalJsonStringify(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  const kind = typeof value;
  if (kind === "string") {
    return JSON.stringify(value) ?? '""';
  }
  if (kind === "number") {
    return Number.isFinite(value as number) ? JSON.stringify(value) ?? "null" : "null";
  }
  if (kind === "boolean") {
    return value === true ? "true" : "false";
  }
  if (Array.isArray(value)) {
    const items = (value as readonly unknown[]).map(item => canonicalJsonStringify(item));
    return "[" + items.join(",") + "]";
  }
  if (kind === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter(key => record[key] !== undefined && typeof record[key] !== "function")
      .sort();
    const parts = keys.map(key => {
      const encodedKey = JSON.stringify(key) ?? '"' + key + '"';
      return encodedKey + ":" + canonicalJsonStringify(record[key]);
    });
    return "{" + parts.join(",") + "}";
  }
  return "null";
}

function isConfirmedBlocker(finding: ReviewFindingRecord): boolean {
  return finding.verifierStatus === "confirmed" && finding.severity === "blocker";
}

function isConfirmedMajor(finding: ReviewFindingRecord): boolean {
  return finding.verifierStatus === "confirmed" && finding.severity === "major";
}

function isConfirmedSecurityBlockerOrMajor(finding: ReviewFindingRecord): boolean {
  return finding.verifierStatus === "confirmed" &&
    finding.ray === "security" &&
    (finding.severity === "blocker" || finding.severity === "major");
}

export function compileMergeJudgeVerdict(params: CompileMergeJudgeVerdictInput): EvidenceCardVerdict {
  const confirmedBlockers = params.verifiedFindings.filter(isConfirmedBlocker);
  const confirmedMajors = params.verifiedFindings.filter(isConfirmedMajor);
  const confirmedSecurity = params.verifiedFindings.filter(isConfirmedSecurityBlockerOrMajor);
  const pendingFindings = params.verifiedFindings.filter(finding =>
    finding.verifierStatus === "pending"
  );
  const suppressedNoiseCount = params.verifiedFindings.filter(finding =>
    finding.verifierStatus === "suppressed_noise"
  ).length;
  const unverifiableCount = params.verifiedFindings.filter(finding =>
    finding.verifierStatus === "unverifiable"
  ).length;
  const noiseSuppressionRatio = params.verifiedFindings.length === 0
    ? 1.0
    : (suppressedNoiseCount + unverifiableCount) / params.verifiedFindings.length;

  const escalationReasons: string[] = [];
  if (!params.stage0Passed) {
    escalationReasons.push("stage0_failed", ...params.stage0BlockingReasons);
  }
  if (pendingFindings.length > 0) {
    escalationReasons.push("unverified_pending_findings_present");
  }
  if (confirmedBlockers.length > 0) {
    escalationReasons.push("confirmed_blockers_present");
  }
  if (confirmedSecurity.length > 0) {
    escalationReasons.push("confirmed_security_findings_present");
  }
  if (params.fixLoopIndex >= 2 && (confirmedBlockers.length > 0 || confirmedMajors.length > 0)) {
    escalationReasons.push("max_fix_loops_exhausted");
  }

  const redEscalation = !params.stage0Passed ||
    pendingFindings.length > 0 ||
    confirmedBlockers.length > 0 ||
    confirmedSecurity.length > 0 ||
    (params.fixLoopIndex >= 2 && confirmedMajors.length > 0);
  const lane: EvidenceCardVerdict["lane"] = redEscalation
    ? "red_hard_escalation"
    : params.riskLevel === "high_risk" || confirmedMajors.length > 0
      ? "yellow_60s_card"
      : "green_auto";

  const verdictSha = createHash("sha256").update(canonicalJsonStringify({
    lane,
    stage0Passed: params.stage0Passed,
    fixLoopIndex: params.fixLoopIndex,
    riskLevel: params.riskLevel,
    escalationReasons,
    confirmedBlockerIds: confirmedBlockers.map(finding => finding.findingId),
    confirmedMajorIds: confirmedMajors.map(finding => finding.findingId),
    suppressedNoiseCount,
    unverifiableCount,
    trunkCarryEligible: params.trunkCarry.eligible,
    trunkCarryReason: params.trunkCarry.reason,
  }), "utf8").digest("hex");
  const acceptanceKey = computeAcceptanceKey({
    contractVersion: params.contractVersion,
    contractSha: params.contractSha,
    trunkSha: params.trunkSha,
    candidateTreeSha: params.candidateTreeSha,
    verdictSha,
  });

  return evidenceCardVerdictSchema.parse({
    reviewId: params.reviewId,
    lane,
    acceptanceKey,
    trunkCarryEligible: params.trunkCarry.eligible,
    trunkCarryReason: params.trunkCarry.reason,
    confirmedBlockers,
    confirmedMajors,
    suppressedNoiseCount,
    unverifiableCount,
    noiseSuppressionRatio,
    fixLoopIndex: params.fixLoopIndex,
    escalationReasons,
  });
}
