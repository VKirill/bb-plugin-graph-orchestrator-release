import { classifyMechanicalPath } from "./mechanical-paths";
import { validateRouteFileMutations } from "./routes";
import type { ExecutionRouteKind } from "./routes";
import { pathsCollideOnSegments } from "./wave-dag";
import type { ContractRef } from "./wave-dag";

export const RECEIPT_AUTHORITY_KEYS = ["status", "verified", "acceptedBy", "verdict", "superseded"] as const;

export type ReceiptAuthorityKey = (typeof RECEIPT_AUTHORITY_KEYS)[number];

export function stripReceiptAuthorityFields<T extends Record<string, unknown>>(rawInput: T): {
  sanitized: Omit<T, "status" | "verified" | "acceptedBy" | "verdict" | "superseded">;
  strippedAuthorityKeys: string[];
} {
  const strippedAuthorityKeys: string[] = [];
  const sanitized: Record<string, unknown> = {};
  for (const key of Object.keys(rawInput)) {
    if ((RECEIPT_AUTHORITY_KEYS as readonly string[]).includes(key)) {
      strippedAuthorityKeys.push(key);
    } else {
      sanitized[key] = rawInput[key];
    }
  }
  return {
    sanitized: sanitized as Omit<T, "status" | "verified" | "acceptedBy" | "verdict" | "superseded">,
    strippedAuthorityKeys,
  };
}

export type ArtifactReceiptStatus = "verified" | "partial" | "missing" | "hash_mismatch" | "scope_violation";

export type EpistemicCheckOutcome = "measured_zero" | "absent" | "not_run" | "failed";

export interface DeclaredFileDigest {
  path: string;
  sha256: string;
}

export interface ObservedDiskFile {
  path: string;
  exists: boolean;
  sha256: string | null;
  sizeBytes?: number;
  outsideWorkspace?: boolean;
}

export interface ExecutedCheckRecord {
  checkId: string;
  command: string;
  required: boolean;
  externalOnly?: boolean;
  outcome: EpistemicCheckOutcome;
  exitCode?: number | null;
  detail?: string;
}

export interface EvaluateArtifactReceiptInput {
  route: ExecutionRouteKind;
  nodeOwnsPaths: readonly string[];
  declaredFiles: readonly DeclaredFileDigest[];
  observedDiskFiles: readonly ObservedDiskFile[];
  modifiedRepoPaths: readonly string[];
  checks: readonly ExecutedCheckRecord[];
  activeContractRef: ContractRef;
  receiptContractRef: ContractRef;
  strippedAuthorityKeys?: readonly string[];
}

export interface ArtifactReceiptEvaluation {
  receiptStatus: ArtifactReceiptStatus;
  canCloseFile: boolean;
  blockingReasons: string[];
  missingPaths: string[];
  mismatchedPaths: string[];
  scopeViolatingPaths: string[];
  epistemicSummary: {
    measuredZero: number;
    absent: number;
    notRun: number;
    failed: number;
    requiredBlockingCheckIds: string[];
    externalPartialCheckIds: string[];
  };
  verifiedFilePaths: string[];
  verifiedCheckIds: string[];
  strippedAuthorityKeys: string[];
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

function isPathOwnedByNode(normalizedFile: string, normalizedOwner: string): boolean {
  if (normalizedFile === "" || normalizedOwner === "") {
    return false;
  }
  if (!pathsCollideOnSegments(normalizedFile, normalizedOwner)) {
    return false;
  }
  return normalizedFile === normalizedOwner || normalizedFile.startsWith(normalizedOwner + "/");
}

export function evaluateArtifactReceipt(input: EvaluateArtifactReceiptInput): ArtifactReceiptEvaluation {
  const blockingReasons: string[] = [];
  const addBlockingReason = (reason: string): void => {
    if (!blockingReasons.includes(reason)) {
      blockingReasons.push(reason);
    }
  };
  const scopeViolatingPaths: string[] = [];
  const addScopePath = (path: string): void => {
    if (!scopeViolatingPaths.includes(path)) {
      scopeViolatingPaths.push(path);
    }
  };
  const missingPaths: string[] = [];
  const addMissingPath = (path: string): void => {
    if (!missingPaths.includes(path)) {
      missingPaths.push(path);
    }
  };
  const mismatchedPaths: string[] = [];
  const addMismatchedPath = (path: string): void => {
    if (!mismatchedPaths.includes(path)) {
      mismatchedPaths.push(path);
    }
  };

  if (
    input.receiptContractRef.sha !== input.activeContractRef.sha ||
    input.receiptContractRef.version !== input.activeContractRef.version
  ) {
    addBlockingReason("contract_sha_mismatch");
  }

  const routeValidation = validateRouteFileMutations(input.route, input.modifiedRepoPaths);
  if (!routeValidation.ok) {
    for (const violatingPath of routeValidation.violatingPaths) {
      addScopePath(violatingPath);
    }
    addBlockingReason("route_" + routeValidation.reasonCode);
  }
  const routeViolatingKeys = new Set(routeValidation.violatingPaths.map(normalizePathKey));

  const normalizedOwners = input.nodeOwnsPaths.map(normalizePathKey);
  const candidatePaths: string[] = [...input.modifiedRepoPaths];
  for (const declared of input.declaredFiles) {
    if (!candidatePaths.includes(declared.path)) {
      candidatePaths.push(declared.path);
    }
  }
  for (const candidate of candidatePaths) {
    if (routeViolatingKeys.has(normalizePathKey(candidate))) {
      continue;
    }
    const candidateKey = normalizePathKey(candidate);
    let owned = false;
    for (const owner of normalizedOwners) {
      if (isPathOwnedByNode(candidateKey, owner)) {
        owned = true;
        break;
      }
    }
    const exempt = !owned && classifyMechanicalPath(candidate).exempt === true;
    if (!owned && !exempt) {
      addScopePath(candidate);
      addBlockingReason("owns_path_violation");
    }
  }
  for (const observed of input.observedDiskFiles) {
    if (observed.outsideWorkspace === true) {
      addScopePath(observed.path);
      addBlockingReason("owns_path_violation");
    }
  }

  const observedByKey = new Map<string, ObservedDiskFile>();
  for (const observed of input.observedDiskFiles) {
    const key = normalizePathKey(observed.path);
    if (!observedByKey.has(key)) {
      observedByKey.set(key, observed);
    }
  }
  const verifiedFilePaths: string[] = [];
  for (const declared of input.declaredFiles) {
    const observed = observedByKey.get(normalizePathKey(declared.path));
    if (observed === undefined || observed.exists !== true || typeof observed.sha256 !== "string") {
      addMissingPath(declared.path);
      addBlockingReason("declared_file_missing");
    } else if (observed.sha256.toLowerCase() !== declared.sha256.toLowerCase()) {
      addMismatchedPath(declared.path);
      addBlockingReason("sha256_mismatch");
    } else if (!verifiedFilePaths.includes(declared.path)) {
      verifiedFilePaths.push(declared.path);
    }
  }

  let measuredZero = 0;
  let absent = 0;
  let notRun = 0;
  let failed = 0;
  const requiredBlockingCheckIds: string[] = [];
  const externalPartialCheckIds: string[] = [];
  const verifiedCheckIds: string[] = [];
  for (const check of input.checks) {
    if (check.outcome === "measured_zero") {
      measuredZero += 1;
    } else if (check.outcome === "absent") {
      absent += 1;
    } else if (check.outcome === "not_run") {
      notRun += 1;
    } else if (check.outcome === "failed") {
      failed += 1;
    }
    const exitCode = check.exitCode;
    const hasFailedExit = exitCode !== undefined && exitCode !== null && exitCode !== 0;
    if (check.outcome === "measured_zero" && !hasFailedExit && !verifiedCheckIds.includes(check.checkId)) {
      verifiedCheckIds.push(check.checkId);
    }
    if (check.required === true) {
      if (check.outcome === "failed" || hasFailedExit) {
        addBlockingReason("required_check_failed:" + check.checkId);
        if (!requiredBlockingCheckIds.includes(check.checkId)) {
          requiredBlockingCheckIds.push(check.checkId);
        }
      } else if (check.outcome === "not_run" || check.outcome === "absent") {
        if (check.externalOnly === true && check.outcome === "not_run") {
          if (!externalPartialCheckIds.includes(check.checkId)) {
            externalPartialCheckIds.push(check.checkId);
          }
          addBlockingReason("external_check_not_run:" + check.checkId);
        } else {
          addBlockingReason("required_check_not_run:" + check.checkId);
          if (!requiredBlockingCheckIds.includes(check.checkId)) {
            requiredBlockingCheckIds.push(check.checkId);
          }
        }
      }
    } else if (check.externalOnly === true && check.outcome === "not_run") {
      if (!externalPartialCheckIds.includes(check.checkId)) {
        externalPartialCheckIds.push(check.checkId);
      }
      addBlockingReason("external_check_not_run:" + check.checkId);
    }
  }

  let receiptStatus: ArtifactReceiptStatus;
  if (scopeViolatingPaths.length > 0) {
    receiptStatus = "scope_violation";
  } else if (missingPaths.length > 0) {
    receiptStatus = "missing";
  } else if (mismatchedPaths.length > 0) {
    receiptStatus = "hash_mismatch";
  } else if (blockingReasons.length > 0) {
    receiptStatus = "partial";
  } else if (externalPartialCheckIds.length > 0) {
    receiptStatus = "partial";
  } else {
    receiptStatus = "verified";
  }

  return {
    receiptStatus,
    canCloseFile: receiptStatus === "verified",
    blockingReasons,
    missingPaths,
    mismatchedPaths,
    scopeViolatingPaths,
    epistemicSummary: {
      measuredZero,
      absent,
      notRun,
      failed,
      requiredBlockingCheckIds,
      externalPartialCheckIds,
    },
    verifiedFilePaths,
    verifiedCheckIds,
    strippedAuthorityKeys: [...(input.strippedAuthorityKeys ?? [])],
  };
}
