import type { ArtifactReceiptEvaluation } from "./artifact-receipt";

export type ClaimClassification = "measured" | "checked" | "inferred" | "assumed";

export interface ClaimEntryInput {
  claimId: string;
  statement: string;
  classification: ClaimClassification;
  requiredInvariant: boolean;
  evidenceRef?: string | null;
}

export interface EvaluatedClaimEntry {
  claimId: string;
  statement: string;
  declaredClassification: ClaimClassification;
  effectiveClassification: ClaimClassification;
  requiredInvariant: boolean;
  evidenceRef: string | null;
  evidenceMatched: boolean;
  blocking: boolean;
}

export interface ClaimLedgerEvaluation {
  ok: boolean;
  canCloseFile: boolean;
  claims: EvaluatedClaimEntry[];
  unprovenClaimIds: string[];
  blockingReasons: string[];
}

function normalizePathKey(rawPath: string): string {
  let out = rawPath;
  while (out.startsWith("./")) {
    out = out.slice(2);
  }
  if (out.startsWith("/")) {
    out = out.slice(1);
  }
  while (out.length > 1 && out.endsWith("/")) {
    out = out.slice(0, -1);
  }
  return out.toLowerCase();
}

function isEvidenceMatched(
  evidenceRef: string | null | undefined,
  receiptOutcome: ArtifactReceiptEvaluation,
): boolean {
  if (typeof evidenceRef !== "string") {
    return false;
  }
  const ref = evidenceRef.trim();
  if (ref === "") {
    return false;
  }
  if (ref.startsWith("check:")) {
    return receiptOutcome.verifiedCheckIds.includes(ref.slice("check:".length));
  }
  if (ref.startsWith("file:")) {
    const key = normalizePathKey(ref.slice("file:".length));
    return receiptOutcome.verifiedFilePaths.some(path => normalizePathKey(path) === key);
  }
  if (receiptOutcome.verifiedCheckIds.includes(ref)) {
    return true;
  }
  const key = normalizePathKey(ref);
  return receiptOutcome.verifiedFilePaths.some(path => normalizePathKey(path) === key);
}

export function evaluateClaimLedger(
  claims: readonly ClaimEntryInput[],
  receiptOutcome: ArtifactReceiptEvaluation,
): ClaimLedgerEvaluation {
  const blockingReasons: string[] = [];
  const addBlockingReason = (reason: string): void => {
    if (!blockingReasons.includes(reason)) {
      blockingReasons.push(reason);
    }
  };
  if (receiptOutcome.canCloseFile !== true) {
    for (const reason of receiptOutcome.blockingReasons) {
      addBlockingReason(reason);
    }
  }
  const evaluatedClaims: EvaluatedClaimEntry[] = [];
  const unprovenClaimIds: string[] = [];
  for (const claim of claims) {
    const evidenceRef = claim.evidenceRef ?? null;
    const evidenceMatched = isEvidenceMatched(evidenceRef, receiptOutcome);
    let effectiveClassification: ClaimClassification;
    if (claim.classification === "assumed") {
      effectiveClassification = "assumed";
    } else if (claim.classification === "inferred") {
      effectiveClassification = evidenceMatched ? "checked" : "inferred";
    } else if (evidenceMatched) {
      effectiveClassification = claim.classification;
    } else {
      effectiveClassification = "inferred";
    }
    const blocking =
      claim.requiredInvariant === true &&
      (effectiveClassification === "inferred" || effectiveClassification === "assumed");
    if (blocking) {
      if (!unprovenClaimIds.includes(claim.claimId)) {
        unprovenClaimIds.push(claim.claimId);
      }
      addBlockingReason("claim_unproven");
      addBlockingReason("claim_unproven:" + claim.claimId);
    }
    evaluatedClaims.push({
      claimId: claim.claimId,
      statement: claim.statement,
      declaredClassification: claim.classification,
      effectiveClassification,
      requiredInvariant: claim.requiredInvariant,
      evidenceRef,
      evidenceMatched,
      blocking,
    });
  }
  const canCloseFile = receiptOutcome.canCloseFile === true && unprovenClaimIds.length === 0;
  return {
    ok: canCloseFile,
    canCloseFile,
    claims: evaluatedClaims,
    unprovenClaimIds,
    blockingReasons,
  };
}
