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
import { holdsCredential, redactForOutside } from "@/src/shared/redaction";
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

function renderClaimBullet(claim: AtomicFactScoreCell): string {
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

interface BlockTextInspection {
  rejectionReasons: string[];
  markerInjection: boolean;
}

/** What no part of a skill block may hold: the claims, the header, and the block as agents will read it. */
function inspectBlockText(text: string): BlockTextInspection {
  const injectionScan = scanAndSanitizeMemoryText(text);
  const reasons: string[] = [];
  if (injectionScan.quarantinedCount > 0 || injectionScan.quarantineEntry || injectionScan.matchedRuleIds.length > 0) {
    const matched = injectionScan.matchedRuleIds.length > 0 ? injectionScan.matchedRuleIds.join(", ") : "unknown";
    reasons.push("hostile prompt-injection pattern detected (" + matched + ")");
  }
  if (holdsCredential(text)) {
    reasons.push("secret-like credential material detected");
  }
  const markerInjection = text.includes(EVOLVE_BLOCK_START_CORE) || text.includes(EVOLVE_BLOCK_END_CORE);
  if (markerInjection) {
    reasons.push("EVOLVE-BLOCK marker injection detected");
  }
  return { rejectionReasons: reasons, markerInjection };
}

interface InspectedClaim extends BlockTextInspection {
  /** Everything after the inspection works with this cell: the record of a refused claim is stored as well. */
  cell: AtomicFactScoreCell;
}

function inspectClaim(claim: AtomicFactScoreClaimInput, index: number): InspectedClaim {
  const inspection = inspectBlockText(claim.claimId + "\n" + claim.statement);
  const idIsSafe = inspectBlockText(claim.claimId).rejectionReasons.length === 0;
  return {
    ...inspection,
    cell: {
      claimId: idIsSafe ? claim.claimId : "claim-" + String(index + 1),
      statement: inspection.rejectionReasons.length > 0
        ? "[withheld: " + inspection.rejectionReasons.join("; ") + "]"
        : redactForOutside(claim.statement),
      novel: claim.novel,
      usefulOnHoldout: claim.usefulOnHoldout,
      quadrant: classifyFactScoreQuadrant(claim.novel, claim.usefulOnHoldout),
    },
  };
}

export function pruneEvolveBlockClaims(params: PruneEvolveBlockClaimsInput): EvolveBlockPruneResult {
  const inspected = params.claims.map(inspectClaim);
  const rejectionReasons: string[] = [];
  const safeKeptClaims: AtomicFactScoreCell[] = [];
  let secretScanClean = true;
  let markersValid = true;

  const refuse = (what: string, inspection: BlockTextInspection): void => {
    secretScanClean = false;
    markersValid = markersValid && !inspection.markerInjection;
    rejectionReasons.push(what + " rejected: " + inspection.rejectionReasons.join("; "));
  };

  for (const claim of inspected) {
    if (claim.cell.quadrant !== "keep_novel_useful") {
      continue;
    }
    if (claim.rejectionReasons.length > 0) {
      refuse("claim " + JSON.stringify(claim.cell.claimId), claim);
      continue;
    }
    safeKeptClaims.push(claim.cell);
  }

  let prunedBlockMarkdown = "";
  if (params.existingBlockHeader !== undefined) {
    const header = inspectBlockText(params.existingBlockHeader);
    if (header.rejectionReasons.length > 0) {
      refuse("block header", header);
    } else {
      prunedBlockMarkdown = redactForOutside(params.existingBlockHeader).trim() + "\n";
    }
  }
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

  // Parts that are harmless one by one can still make up something together, so the whole is read once more.
  const whole = inspectBlockText(prunedBlockMarkdown);
  if (whole.rejectionReasons.length > 0) {
    refuse("block", whole);
    prunedBlockMarkdown = "";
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
    claimsEvaluated: inspected.map(({ cell }) => cell),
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
  // Every write of a skill goes through here, also one that did not come from the pruning above.
  const { rejectionReasons } = inspectBlockText(newBlockBody);
  if (rejectionReasons.length > 0) {
    return failedSplice(skillMarkdown, "new EVOLVE-BLOCK body refused: " + rejectionReasons.join("; "));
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
