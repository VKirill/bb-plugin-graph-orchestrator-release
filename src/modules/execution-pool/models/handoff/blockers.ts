/** Compares findings: how serious one is, and whether two rounds speak of the same problem. */
import { stripFindingLabel } from "../autonomy-and-feedback";

export type BlockerSeverityKind =
  | "actionable_blocker"
  | "advisory"
  | "missing_evidence"
  | "scope_decision";

const ADVISORY_BLOCKER_RE =
  /^\s*\[(?:advisory|nit|info|non-blocking|style)\]|(?:\b(?:non[- ]?blocking|advisory only|style only|cosmetic only|naming nit|minor nit|optional suggestion|minor formatting)\b)/i;

const MISSING_EVIDENCE_BLOCKER_RE =
  /\b(?:missing\s+(?:viewport|responsive|test|runtime|verification|browser)\s+evidence|not\s+(?:independently\s+)?(?:verified|re-?run)|no\s+(?:visual|screenshot|test)\s+receipt)\b/i;

const SCOPE_DECISION_BLOCKER_RE =
  /\b(?:outside\s+(?:every\s+task'?s\s+)?ownspaths|unrequested\s+scope\s+expansion|owner\s+must\s+approve|explicit\s+owner\s+approval)\b/i;

export function classifyBlockerSeverity(blocker: string): BlockerSeverityKind {
  const trimmed = blocker.trim();
  if (ADVISORY_BLOCKER_RE.test(trimmed)) {
    return "advisory";
  }
  if (SCOPE_DECISION_BLOCKER_RE.test(trimmed)) {
    return "scope_decision";
  }
  if (MISSING_EVIDENCE_BLOCKER_RE.test(trimmed)) {
    return "missing_evidence";
  }
  return "actionable_blocker";
}

export function normalizeBlockerFingerprint(text: string): string {
  return stripFindingLabel(text)
    .toLowerCase()
    .replace(/\b\d+\b/g, "#")
    .replace(/[^a-zа-яё0-9]+/giu, " ")
    .trim()
    .slice(0, 90);
}

function blockerContentTokens(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-zа-яё0-9._/-]+/giu, " ")
    .split(/\s+/)
    .filter((token) => token.length >= 3 && !/^\d+$/.test(token));
  return new Set(words);
}

function extractBlockerFileRefs(text: string): Set<string> {
  const matches = text.match(/[a-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|css|py|json|md|sql|yaml|yml)\b/gi) ?? [];
  return new Set(matches.map((m) => m.toLowerCase()));
}

export function blockersMatchSemantically(a: string, b: string): boolean {
  const fpA = normalizeBlockerFingerprint(a);
  const fpB = normalizeBlockerFingerprint(b);
  if (fpA !== "" && fpA === fpB) {
    return true;
  }
  const tokensA = blockerContentTokens(a);
  const tokensB = blockerContentTokens(b);
  if (tokensA.size < 2 || tokensB.size < 2) {
    return false;
  }
  let shared = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) {
      shared += 1;
    }
  }
  const union = tokensA.size + tokensB.size - shared;
  if (union > 0 && shared / union >= 0.5) {
    return true;
  }
  const filesA = extractBlockerFileRefs(a);
  const filesB = extractBlockerFileRefs(b);
  if (filesA.size > 0 && filesB.size > 0) {
    for (const file of filesA) {
      if (filesB.has(file) && shared >= 3) {
        return true;
      }
    }
  }
  return false;
}
