import { createHash } from "node:crypto";
import {
  evolveBlockPruneResultSchema,
  identityManifestCheckResultSchema,
  type AtomicFactScoreCell,
  type AtomicFactScoreClaimInput,
  type EvolveBlockPruneResult,
  type FactScoreQuadrant,
  type IdentityManifestCheckResult,
} from "@/src/contracts/distiller-schemas";
import { scanAndSanitizeMemoryText } from "./injection-fence";

export const EVOLVE_BLOCK_START = "<!-- EVOLVE-BLOCK-START -->";
export const EVOLVE_BLOCK_END = "<!-- EVOLVE-BLOCK-END -->";
export const EVOLVE_BLOCK_MAX_CHARS = 8000 as const;

export interface EvolveBlockValidationResult {
  valid: boolean;
  prefix: string;
  blockContent: string;
  suffix: string;
  error: string | null;
}

export interface PruneEvolveBlockClaimsInput {
  claims: readonly AtomicFactScoreClaimInput[];
  existingBlockHeader?: string;
}

export interface SpliceEvolveBlockResult {
  ok: boolean;
  updatedMarkdown: string;
  outsideMarkersByteEqual: boolean;
  charCount: number;
  error: string | null;
}

export interface VerifyIdentityManifestPinInput {
  baselineSha256: string;
  currentSha256: string;
  baselineFiles: Readonly<Record<string, string>>;
  currentFiles: Readonly<Record<string, string>>;
}

interface PhysicalMarkdownLine {
  content: string;
  startOffset: number;
  endOffset: number;
}

interface MarkerLineMatch {
  lineIndex: number;
  markerOffset: number;
  lineEndOffset: number;
}

const SECRET_VALUE_PATTERN = /\b(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z\-_]{20,})\b|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const SECRET_ASSIGNMENT_PATTERN = /(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GITHUB_TOKEN|AWS_SECRET_ACCESS_KEY)\s*=\s*\S+/i;
const EVOLVE_BLOCK_START_CORE = "EVOLVE-BLOCK-START";
const EVOLVE_BLOCK_END_CORE = "EVOLVE-BLOCK-END";

function invalidEvolveBlock(error: string): EvolveBlockValidationResult {
  return {
    valid: false,
    prefix: "",
    blockContent: "",
    suffix: "",
    error,
  };
}

function splitPhysicalLines(markdown: string): PhysicalMarkdownLine[] {
  const lines: PhysicalMarkdownLine[] = [];
  let lineStartOffset = 0;
  for (let index = 0; index < markdown.length; index += 1) {
    if (markdown[index] !== "\n") {
      continue;
    }
    const contentEndOffset = index > lineStartOffset && markdown[index - 1] === "\r" ? index - 1 : index;
    lines.push({
      content: markdown.slice(lineStartOffset, contentEndOffset),
      startOffset: lineStartOffset,
      endOffset: index + 1,
    });
    lineStartOffset = index + 1;
  }
  if (lineStartOffset < markdown.length) {
    lines.push({
      content: markdown.slice(lineStartOffset),
      startOffset: lineStartOffset,
      endOffset: markdown.length,
    });
  }
  return lines;
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let offset = 0;
  while (offset <= text.length) {
    const index = text.indexOf(needle, offset);
    if (index < 0) {
      break;
    }
    count += 1;
    offset = index + needle.length;
  }
  return count;
}

function findStandaloneMarkerLines(
  lines: readonly PhysicalMarkdownLine[],
  marker: string,
): MarkerLineMatch[] {
  const matches: MarkerLineMatch[] = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] as PhysicalMarkdownLine;
    if (line.content.trim() !== marker) {
      continue;
    }
    matches.push({
      lineIndex,
      markerOffset: line.startOffset + line.content.indexOf(marker),
      lineEndOffset: line.endOffset,
    });
  }
  return matches;
}

function validateMarkerOccurrences(
  marker: string,
  markerName: string,
  rawOccurrences: number,
  standaloneCount: number,
): string | null {
  if (standaloneCount === 0) {
    if (rawOccurrences === 0) {
      return "missing standalone " + markerName + " marker line";
    }
    return "nested inline " + markerName + " marker: " + marker + " must be the only trimmed content of its line";
  }
  if (standaloneCount > 1) {
    return "duplicate standalone " + markerName + " marker lines";
  }
  if (rawOccurrences !== 1) {
    return "nested or duplicate " + markerName + " marker occurrences: raw text must contain exactly one occurrence";
  }
  return null;
}

export function validateAndExtractEvolveBlock(skillMarkdown: string): EvolveBlockValidationResult {
  const lines = splitPhysicalLines(skillMarkdown);
  const startMatches = findStandaloneMarkerLines(lines, EVOLVE_BLOCK_START);
  const endMatches = findStandaloneMarkerLines(lines, EVOLVE_BLOCK_END);
  const startOccurrences = countOccurrences(skillMarkdown, EVOLVE_BLOCK_START);
  const endOccurrences = countOccurrences(skillMarkdown, EVOLVE_BLOCK_END);

  const startError = validateMarkerOccurrences(
    EVOLVE_BLOCK_START,
    "EVOLVE-BLOCK-START",
    startOccurrences,
    startMatches.length,
  );
  if (startError !== null) {
    return invalidEvolveBlock(startError);
  }
  const endError = validateMarkerOccurrences(
    EVOLVE_BLOCK_END,
    "EVOLVE-BLOCK-END",
    endOccurrences,
    endMatches.length,
  );
  if (endError !== null) {
    return invalidEvolveBlock(endError);
  }

  const startMatch = startMatches[0] as MarkerLineMatch;
  const endMatch = endMatches[0] as MarkerLineMatch;
  if (endMatch.lineIndex <= startMatch.lineIndex) {
    return invalidEvolveBlock("reversed EVOLVE-BLOCK markers: end marker must follow start marker");
  }

  return {
    valid: true,
    prefix: skillMarkdown.slice(0, startMatch.lineEndOffset),
    blockContent: skillMarkdown.slice(startMatch.lineEndOffset, endMatch.markerOffset),
    suffix: skillMarkdown.slice(endMatch.markerOffset),
    error: null,
  };
}

export function classifyFactScoreQuadrant(novel: boolean, usefulOnHoldout: boolean): FactScoreQuadrant {
  if (novel && usefulOnHoldout) {
    return "keep_novel_useful";
  }
  if (!novel && usefulOnHoldout) {
    return "drop_redundant";
  }
  if (novel) {
    return "drop_novel_noise";
  }
  return "drop_useless";
}

function compactInline(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function renderClaimBullet(claim: AtomicFactScoreClaimInput): string {
  return "- [" + compactInline(claim.claimId) + "] " + compactInline(claim.statement);
}

function appendBullet(markdown: string, bullet: string): string {
  if (markdown === "") {
    return bullet;
  }
  if (markdown.endsWith("\n")) {
    return markdown + bullet;
  }
  return markdown + "\n" + bullet;
}

function inspectKeptClaim(claim: AtomicFactScoreClaimInput): {
  rejectionReasons: string[];
  markerInjection: boolean;
} {
  const claimText = claim.claimId + "\n" + claim.statement;
  const injectionScan = scanAndSanitizeMemoryText(claimText);
  const reasons: string[] = [];
  if (injectionScan.quarantinedCount > 0 || injectionScan.quarantineEntry || injectionScan.matchedRuleIds.length > 0) {
    const matched = injectionScan.matchedRuleIds.length > 0 ? injectionScan.matchedRuleIds.join(", ") : "unknown";
    reasons.push("hostile prompt-injection pattern detected (" + matched + ")");
  }
  if (SECRET_VALUE_PATTERN.test(claimText) || SECRET_ASSIGNMENT_PATTERN.test(claimText)) {
    reasons.push("secret-like credential material detected");
  }
  const markerInjection = claimText.includes(EVOLVE_BLOCK_START_CORE) || claimText.includes(EVOLVE_BLOCK_END_CORE);
  if (markerInjection) {
    reasons.push("EVOLVE-BLOCK marker injection detected");
  }
  return { rejectionReasons: reasons, markerInjection };
}

export function pruneEvolveBlockClaims(params: PruneEvolveBlockClaimsInput): EvolveBlockPruneResult {
  const claimsEvaluated: AtomicFactScoreCell[] = params.claims.map(claim => ({
    claimId: claim.claimId,
    statement: claim.statement,
    novel: claim.novel,
    usefulOnHoldout: claim.usefulOnHoldout,
    quadrant: classifyFactScoreQuadrant(claim.novel, claim.usefulOnHoldout),
  }));

  const rejectionReasons: string[] = [];
  const safeKeptClaims: AtomicFactScoreClaimInput[] = [];
  let secretScanClean = true;
  let markersValid = true;

  for (let index = 0; index < params.claims.length; index += 1) {
    const claim = params.claims[index] as AtomicFactScoreClaimInput;
    const evaluated = claimsEvaluated[index] as AtomicFactScoreCell;
    if (evaluated.quadrant !== "keep_novel_useful") {
      continue;
    }
    const inspection = inspectKeptClaim(claim);
    if (inspection.rejectionReasons.length > 0) {
      secretScanClean = false;
      markersValid = markersValid && !inspection.markerInjection;
      rejectionReasons.push(
        "claim " + JSON.stringify(claim.claimId) + " rejected: " + inspection.rejectionReasons.join("; "),
      );
      continue;
    }
    safeKeptClaims.push(claim);
  }

  let prunedBlockMarkdown = params.existingBlockHeader === undefined ? "" : params.existingBlockHeader.trim() + "\n";
  let keptClaimCount = 0;
  let firstOverflowProjectedChars: number | null = null;

  for (const claim of safeKeptClaims) {
    const bullet = renderClaimBullet(claim);
    const candidateMarkdown = appendBullet(prunedBlockMarkdown, bullet);
    if (candidateMarkdown.length <= EVOLVE_BLOCK_MAX_CHARS) {
      prunedBlockMarkdown = candidateMarkdown;
      keptClaimCount += 1;
      continue;
    }
    if (firstOverflowProjectedChars === null) {
      firstOverflowProjectedChars = candidateMarkdown.length;
    }
    rejectionReasons.push(
      "claim " + JSON.stringify(claim.claimId) + " omitted: adding it would exceed the 8000-character EVOLVE-BLOCK budget",
    );
  }

  let totalChars = prunedBlockMarkdown.length;
  if (keptClaimCount === 0 && safeKeptClaims.length > 0 && firstOverflowProjectedChars !== null) {
    totalChars = firstOverflowProjectedChars;
  }

  return evolveBlockPruneResultSchema.parse({
    markersValid,
    totalChars,
    maxChars: EVOLVE_BLOCK_MAX_CHARS,
    withinBudget: totalChars <= EVOLVE_BLOCK_MAX_CHARS,
    secretScanClean,
    claimsEvaluated,
    keptClaimCount,
    prunedClaimCount: params.claims.length - keptClaimCount,
    prunedBlockMarkdown,
    rejectionReasons,
  });
}

function normalizeSpliceBlockBody(newBlockBody: string): string {
  if (newBlockBody === "" || newBlockBody.endsWith("\n")) {
    return newBlockBody;
  }
  return newBlockBody + "\n";
}

function failedSplice(skillMarkdown: string, error: string): SpliceEvolveBlockResult {
  return {
    ok: false,
    updatedMarkdown: skillMarkdown,
    outsideMarkersByteEqual: false,
    charCount: 0,
    error,
  };
}

export function spliceEvolveBlock(skillMarkdown: string, newBlockBody: string): SpliceEvolveBlockResult {
  const original = validateAndExtractEvolveBlock(skillMarkdown);
  if (!original.valid) {
    return failedSplice(skillMarkdown, original.error ?? "invalid EVOLVE-BLOCK markers");
  }
  if (newBlockBody.length > EVOLVE_BLOCK_MAX_CHARS) {
    return failedSplice(skillMarkdown, "new EVOLVE-BLOCK body exceeds the 8000-character cap");
  }
  if (newBlockBody.includes(EVOLVE_BLOCK_START) || newBlockBody.includes(EVOLVE_BLOCK_END)) {
    return failedSplice(skillMarkdown, "new EVOLVE-BLOCK body must not contain EVOLVE-BLOCK markers");
  }

  const normalizedBody = normalizeSpliceBlockBody(newBlockBody);
  const updatedMarkdown = original.prefix + normalizedBody + original.suffix;
  const reExtracted = validateAndExtractEvolveBlock(updatedMarkdown);
  const outsideMarkersByteEqual = reExtracted.valid
    && reExtracted.prefix === original.prefix
    && reExtracted.suffix === original.suffix;
  if (!outsideMarkersByteEqual) {
    return {
      ok: false,
      updatedMarkdown: skillMarkdown,
      outsideMarkersByteEqual: false,
      charCount: 0,
      error: "EVOLVE-BLOCK splice failed outside-marker byte equality verification",
    };
  }

  return {
    ok: true,
    updatedMarkdown,
    outsideMarkersByteEqual: true,
    charCount: normalizedBody.length,
    error: null,
  };
}

export function computeDeterministicManifestSha(fileShas: Readonly<Record<string, string>>): string {
  const hash = createHash("sha256");
  const paths = Object.keys(fileShas).sort();
  for (const path of paths) {
    hash.update(path + ":" + fileShas[path] + "\n", "utf8");
  }
  return hash.digest("hex");
}

export function verifyIdentityManifestPin(params: VerifyIdentityManifestPinInput): IdentityManifestCheckResult {
  const pathUnion = new Set<string>([
    ...Object.keys(params.baselineFiles),
    ...Object.keys(params.currentFiles),
  ]);
  const driftedPaths = Array.from(pathUnion)
    .filter(path => params.baselineFiles[path] !== params.currentFiles[path])
    .sort();

  return identityManifestCheckResultSchema.parse({
    baselineSha256: params.baselineSha256,
    currentSha256: params.currentSha256,
    intact: params.baselineSha256 === params.currentSha256 && driftedPaths.length === 0,
    driftedPaths,
  });
}
