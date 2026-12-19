import type {
  ReviewFindingRecord,
  ReviewModelFamily,
} from "@/src/contracts/review-schemas";

export const MAX_FIX_LOOPS = 2;

export interface VerifyFinderEvidenceItem {
  findingId: string;
  existsOnDisk: boolean;
  quoteMatched: boolean;
  actualSnippet: string;
}

export interface VerifyFinderInput {
  findings: readonly ReviewFindingRecord[];
  hostEvidence: readonly VerifyFinderEvidenceItem[];
  verifierModel: string;
  verifierFamily: ReviewModelFamily;
}

export interface VerifyFinderResult {
  verifiedFindings: ReviewFindingRecord[];
  confirmedBlockers: ReviewFindingRecord[];
  confirmedMajors: ReviewFindingRecord[];
  confirmedMinors: ReviewFindingRecord[];
  suppressedNoiseCount: number;
  unverifiableCount: number;
  noiseSuppressionRatio: number;
}

const PURE_STYLE_NITPICK_PATTERN =
  /\b(nit|nitpick|formatting|whitespace|naming preference|style preference|optional rename|cosmetic)\b/i;

export function isPureStyleNitpick(
  finding: Pick<ReviewFindingRecord, "severity" | "claim">,
): boolean {
  if (finding.severity === "nit") {
    return true;
  }
  return finding.severity === "minor" && PURE_STYLE_NITPICK_PATTERN.test(finding.claim);
}

function applyVerifierDecision(
  finding: ReviewFindingRecord,
  verifierStatus: ReviewFindingRecord["verifierStatus"],
  verifierReason: string,
  verifierModel: string,
): ReviewFindingRecord {
  return {
    ...finding,
    verifierStatus,
    verifierModel,
    verifierReason,
  };
}

function isConfirmedFinding(finding: ReviewFindingRecord): boolean {
  return finding.verifierStatus === "confirmed";
}

export function verifyFinderFindings(params: VerifyFinderInput): VerifyFinderResult {
  const evidenceByFindingId = new Map<string, VerifyFinderEvidenceItem>();
  for (const evidence of params.hostEvidence) {
    evidenceByFindingId.set(evidence.findingId, evidence);
  }

  const verifiedFindings = params.findings.map(finding => {
    if (isPureStyleNitpick(finding)) {
      return applyVerifierDecision(
        finding,
        "suppressed_noise",
        "nitpick_banned_by_policy",
        params.verifierModel,
      );
    }

    if (
      finding.evidenceQuote.trim() === "" ||
      finding.filePath.trim() === "" ||
      finding.lineStart === null
    ) {
      return applyVerifierDecision(
        finding,
        "unverifiable",
        "missing_deterministic_grounding",
        params.verifierModel,
      );
    }

    const evidence = evidenceByFindingId.get(finding.findingId);
    if (evidence === undefined || !evidence.existsOnDisk || !evidence.quoteMatched) {
      return applyVerifierDecision(
        finding,
        "unverifiable",
        "quote_not_found_in_merged_tree",
        params.verifierModel,
      );
    }

    return applyVerifierDecision(
      finding,
      "confirmed",
      "verified_verbatim_in_merged_tree",
      params.verifierModel,
    );
  });

  const confirmedFindings = verifiedFindings.filter(isConfirmedFinding);
  const confirmedBlockers = confirmedFindings.filter(finding => finding.severity === "blocker");
  const confirmedMajors = confirmedFindings.filter(finding => finding.severity === "major");
  const confirmedMinors = confirmedFindings.filter(finding => finding.severity === "minor");
  const suppressedNoiseCount = verifiedFindings.filter(
    finding => finding.verifierStatus === "suppressed_noise",
  ).length;
  const unverifiableCount = verifiedFindings.filter(
    finding => finding.verifierStatus === "unverifiable",
  ).length;
  const rawNoiseSuppressionRatio = params.findings.length === 0
    ? 1.0
    : (suppressedNoiseCount + unverifiableCount) / params.findings.length;
  const noiseSuppressionRatio = Math.min(1, Math.max(0, rawNoiseSuppressionRatio));

  return {
    verifiedFindings,
    confirmedBlockers,
    confirmedMajors,
    confirmedMinors,
    suppressedNoiseCount,
    unverifiableCount,
    noiseSuppressionRatio,
  };
}

export interface FixLoopEligibilityInput {
  fixLoopIndex: number;
  confirmedBlockerCount: number;
  confirmedMajorCount: number;
}

export interface FixLoopEligibilityResult {
  canEnterFixLoop: boolean;
  mustEscalateRed: boolean;
  reason: string;
}

export function evaluateFixLoopEligibility(
  params: FixLoopEligibilityInput,
): FixLoopEligibilityResult {
  if (params.confirmedBlockerCount === 0 && params.confirmedMajorCount === 0) {
    return {
      canEnterFixLoop: false,
      mustEscalateRed: false,
      reason: "no_actionable_findings",
    };
  }
  if (params.fixLoopIndex >= MAX_FIX_LOOPS) {
    return {
      canEnterFixLoop: false,
      mustEscalateRed: true,
      reason: "max_fix_loops_exhausted",
    };
  }
  return {
    canEnterFixLoop: true,
    mustEscalateRed: false,
    reason: "fix_loop_allowed",
  };
}
