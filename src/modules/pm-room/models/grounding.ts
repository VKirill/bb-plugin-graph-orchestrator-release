import type { InFlightCollision, WorldModelSnapshot } from "@/src/contracts/pm-schemas";
import { pathsCollideOnSegments } from "@/src/modules/dag-engine";
import { parseInFlightMarkdown, parseProductMapMarkdown } from "./world-model";

export const DEFAULT_SLOP_FREE_ZONES = [
  "migrations/**",
  "**/migrations/**",
  "billing/**",
  "**/billing/**",
  "auth/**",
  "**/auth/**",
  "AGENTS.md",
  ".ai-factory/**",
] as const;

export const IN_FLIGHT_MARKDOWN_NODE_ID = "in-flight-markdown";

export interface BrownfieldGroundingAnalysis {
  overlappingFeatures: string[];
  inFlightCollisions: InFlightCollision[];
  slopFreeHits: string[];
  recommendedMinRiskTier: "high" | "low";
}

const CANDIDATE_STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "add",
  "as",
  "at",
  "by",
  "for",
  "from",
  "implement",
  "in",
  "into",
  "new",
  "of",
  "on",
  "or",
  "the",
  "to",
  "with",
]);

function normalizePosixPath(path: string): string {
  let out = path.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  while (out.startsWith("./")) {
    out = out.slice(2);
  }
  if (out.startsWith("/")) {
    out = out.slice(1);
  }
  while (out.length > 1 && out.endsWith("/")) {
    out = out.slice(0, -1);
  }
  return out;
}

function splitPosixPath(path: string): string[] {
  const normalized = normalizePosixPath(path);
  return normalized === "" ? [] : normalized.split("/");
}

function escapeRegExp(char: string): string {
  return char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

function globSegmentMatches(patternSegment: string, pathSegment: string): boolean {
  let regex = "^";
  for (const char of patternSegment) {
    if (char === "*") {
      regex += "[^/]*";
    } else if (char === "?") {
      regex += "[^/]";
    } else {
      regex += escapeRegExp(char);
    }
  }
  regex += "$";
  return new RegExp(regex).test(pathSegment);
}

function globSegmentsMatch(patternSegments: readonly string[], pathSegments: readonly string[]): boolean {
  const visit = (patternIndex: number, pathIndex: number): boolean => {
    if (patternIndex === patternSegments.length) {
      return pathIndex === pathSegments.length;
    }
    const patternSegment = patternSegments[patternIndex] as string;
    if (patternSegment === "**") {
      if (patternIndex === patternSegments.length - 1) {
        return true;
      }
      for (let nextPathIndex = pathIndex; nextPathIndex <= pathSegments.length; nextPathIndex += 1) {
        if (visit(patternIndex + 1, nextPathIndex)) {
          return true;
        }
      }
      return false;
    }
    if (pathIndex >= pathSegments.length) {
      return false;
    }
    return globSegmentMatches(patternSegment, pathSegments[pathIndex] as string) &&
      visit(patternIndex + 1, pathIndex + 1);
  };
  return visit(0, 0);
}

export function classifyProjectMode(params: {
  hasSourceFiles: boolean;
  hasPackageOrBuildManifest: boolean;
  productMapExists: boolean;
}): "greenfield" | "brownfield" {
  if (!params.hasSourceFiles && !params.productMapExists) {
    return "greenfield";
  }
  return "brownfield";
}

export function matchesSlopFreeZone(filePath: string, pattern: string): boolean {
  const pathSegments = splitPosixPath(filePath);
  const patternSegments = splitPosixPath(pattern);
  if (patternSegments.length === 0) {
    return false;
  }
  return globSegmentsMatch(patternSegments, pathSegments);
}

function normalizedCollisionKey(path: string): string {
  return normalizePosixPath(path).toLowerCase();
}

function addCollision(
  collisions: Map<string, InFlightCollision>,
  collision: InFlightCollision,
): void {
  const key = collision.runId + "\u0000" + normalizedCollisionKey(collision.collidingPath);
  const existing = collisions.get(key);
  if (
    existing === undefined ||
    (existing.nodeId === IN_FLIGHT_MARKDOWN_NODE_ID && collision.nodeId !== IN_FLIGHT_MARKDOWN_NODE_ID)
  ) {
    collisions.set(key, collision);
  }
}

function collectInFlightCollisions(params: {
  candidatePaths: readonly string[];
  worldModel: WorldModelSnapshot;
  activeDagNodes: readonly { runId: string; nodeId: string; ownsPaths: readonly string[] }[];
}): InFlightCollision[] {
  const collisions = new Map<string, InFlightCollision>();
  const inFlightEntries = parseInFlightMarkdown(params.worldModel.inFlightMarkdown);

  for (const candidatePath of params.candidatePaths) {
    for (const entry of inFlightEntries) {
      for (const claimedPath of entry.claimedPaths) {
        if (pathsCollideOnSegments(candidatePath, claimedPath)) {
          addCollision(collisions, {
            runId: entry.runId,
            nodeId: IN_FLIGHT_MARKDOWN_NODE_ID,
            collidingPath: candidatePath,
          });
        }
      }
    }
    for (const node of params.activeDagNodes) {
      for (const ownedPath of node.ownsPaths) {
        if (pathsCollideOnSegments(candidatePath, ownedPath)) {
          addCollision(collisions, {
            runId: node.runId,
            nodeId: node.nodeId,
            collidingPath: candidatePath,
          });
        }
      }
    }
  }

  return [...collisions.values()];
}

function normalizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(word => word !== "");
}

function compactNormalized(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function meaningfulWord(word: string): boolean {
  return word.length >= 3 && !CANDIDATE_STOP_WORDS.has(word);
}

function collectCandidateSignals(
  candidateTitle: string,
  candidateKeywords: readonly string[],
): { phrases: string[]; words: Set<string> } {
  const phrases: string[] = [];
  const words = new Set<string>();
  const addPhrase = (raw: string): void => {
    const phraseWords = normalizeWords(raw);
    if (phraseWords.length === 0) {
      return;
    }
    const phrase = phraseWords.join(" ");
    if (!phrases.includes(phrase)) {
      phrases.push(phrase);
    }
    for (const word of phraseWords) {
      if (meaningfulWord(word)) {
        words.add(word);
      }
    }
  };
  addPhrase(candidateTitle);
  for (const keyword of candidateKeywords) {
    addPhrase(keyword);
  }
  return { phrases, words };
}

function featureMatchesSignals(
  feature: { featureId: string; title: string },
  signals: { phrases: string[]; words: Set<string> },
): boolean {
  const featureIdCompact = compactNormalized(feature.featureId);
  const featureTitleCompact = compactNormalized(feature.title);
  const featureTitleWords = new Set(normalizeWords(feature.title));

  for (const phrase of signals.phrases) {
    const phraseCompact = compactNormalized(phrase);
    if (phraseCompact === "") {
      continue;
    }
    if (phraseCompact === featureIdCompact || phraseCompact === featureTitleCompact) {
      return true;
    }
    const phraseWordCount = phrase.split(" ").length;
    const featureTitleNormalized = normalizeWords(feature.title).join(" ");
    if (
      phraseWordCount > 1 &&
      featureTitleNormalized !== "" &&
      (featureTitleNormalized.includes(phrase) || phrase.includes(featureTitleNormalized))
    ) {
      return true;
    }
  }

  for (const word of signals.words) {
    if (featureTitleWords.has(word)) {
      return true;
    }
  }
  return false;
}

function collectOverlappingFeatures(params: {
  candidateTitle: string;
  candidateKeywords: readonly string[];
  worldModel: WorldModelSnapshot;
}): string[] {
  const productMap = parseProductMapMarkdown(params.worldModel.productMapMarkdown);
  const signals = collectCandidateSignals(params.candidateTitle, params.candidateKeywords);
  const overlappingFeatures: string[] = [];
  for (const feature of productMap.features) {
    if (featureMatchesSignals(feature, signals) && !overlappingFeatures.includes(feature.featureId)) {
      overlappingFeatures.push(feature.featureId);
    }
  }
  return overlappingFeatures;
}

function collectSlopFreeHits(
  candidatePaths: readonly string[],
  patterns: readonly string[],
): string[] {
  const hits: string[] = [];
  const seen = new Set<string>();
  for (const candidatePath of candidatePaths) {
    const key = normalizedCollisionKey(candidatePath);
    if (seen.has(key)) {
      continue;
    }
    if (patterns.some(pattern => matchesSlopFreeZone(candidatePath, pattern))) {
      seen.add(key);
      hits.push(candidatePath);
    }
  }
  return hits;
}

export function analyzeBrownfieldGrounding(params: {
  candidateTitle: string;
  candidateKeywords: readonly string[];
  candidatePaths: readonly string[];
  worldModel: WorldModelSnapshot;
  activeDagNodes: readonly { runId: string; nodeId: string; ownsPaths: readonly string[] }[];
  slopFreeZones?: readonly string[];
}): BrownfieldGroundingAnalysis {
  const worldModelPatterns = params.worldModel.slopFreeZonePatterns.length > 0
    ? params.worldModel.slopFreeZonePatterns
    : DEFAULT_SLOP_FREE_ZONES;
  const slopFreeHits = collectSlopFreeHits(
    params.candidatePaths,
    params.slopFreeZones ?? worldModelPatterns,
  );
  return {
    overlappingFeatures: collectOverlappingFeatures(params),
    inFlightCollisions: collectInFlightCollisions(params),
    slopFreeHits,
    recommendedMinRiskTier: slopFreeHits.length > 0 ? "high" : "low",
  };
}
