// Pure v1.6.0 models: Finding Decision Ledger IDs (Aviator), CI failure classifier (Sonar Gitar),
// Earned Autonomy Track Record (Anthropic Machine Trust), and Friction Log parser (Kent C. Dodds).

export type Stage0FailureKind = "infra_ci" | "flaky_test" | "code_regression";

export type FindingDisposition = "accepted_risk" | "deferred" | "resolved" | "suppressed";

export type AutonomyRiskTier = "low" | "medium" | "high";

export type AutonomyRunOutcome = "clean_pass" | "human_override" | "failed" | "reverted";

export interface AutonomyTrackRecordSnapshot {
  projectId: string;
  workType: string;
  riskTier: AutonomyRiskTier;
  cleanStreak: number;
  totalClean: number;
  totalFailures: number;
  totalReverts: number;
  lastOutcome: AutonomyRunOutcome | null;
  updatedAt: number;
}

export interface AutonomyEnvelopeEvaluation {
  level: "base" | "elevated" | "ceiling";
  autoMergeEligible: boolean;
  directStage0DeliveryEligible: boolean;
  reason: string;
}

const INFRA_CI_RE =
  /ERR_CHILD_PROCESS_STDIO_MAXBUFFER|maxBuffer length exceeded|ENOSPC|ENOMEM|spawn\s+\S+\s+ENOENT|command not found|stage0_unavailable/i;

const FLAKY_CI_RE =
  /\b(?:429|502|503|504)\b|ECONNREFUSED|ECONNRESET|ETIMEDOUT|socket hang up|network error|timed?\s*out\s+after|flaky|rate[- ]?limit/i;

export function classifyStage0Failure(
  blockers: readonly string[],
  error?: string | null,
): Stage0FailureKind {
  const combined = [...blockers, ...(error ? [error] : [])].join("\n");
  if (INFRA_CI_RE.test(combined)) {
    return "infra_ci";
  }
  if (FLAKY_CI_RE.test(combined)) {
    return "flaky_test";
  }
  return "code_regression";
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  let hash2 = 0x811c9dc5 ^ input.length;
  for (let i = input.length - 1; i >= 0; i--) {
    hash2 ^= input.charCodeAt(i);
    hash2 = Math.imul(hash2, 0x01000193);
  }
  return ((hash >>> 0).toString(16).padStart(8, "0") + (hash2 >>> 0).toString(16).padStart(8, "0")).slice(0, 12);
}

export function computeFindingId(blocker: string): string {
  const files = (
    blocker.match(/[a-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|css|py|json|md|sql|yaml|yml)\b/gi) ?? []
  )
    .map((f) => f.toLowerCase())
    .sort();
  const stopWords = new Set([
    "the", "and", "for", "with", "that", "this", "from", "was", "were", "are", "not", "but", "into",
  ]);
  const tokens = [
    ...new Set(
      blocker
        .toLowerCase()
        .replace(/[^a-zа-яё0-9]+/giu, " ")
        .split(/\s+/)
        .filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !stopWords.has(w)),
    ),
  ]
    .sort()
    .slice(0, 10);
  const canonical = files.join(",") + "|" + tokens.join(" ");
  return "fnd_" + fnv1aHex(canonical);
}

export function filterAcceptedFindings(
  blockers: readonly string[],
  acceptedIds: ReadonlySet<string> | undefined,
): { remaining: string[]; suppressed: string[] } {
  if (acceptedIds === undefined || acceptedIds.size === 0) {
    return { remaining: [...blockers], suppressed: [] };
  }
  const remaining: string[] = [];
  const suppressed: string[] = [];
  for (const blocker of blockers) {
    if (acceptedIds.has(computeFindingId(blocker))) {
      suppressed.push(blocker);
    } else {
      remaining.push(blocker);
    }
  }
  return { remaining, suppressed };
}

export function evaluateAutonomyTrackRecord(input: {
  riskTier: AutonomyRiskTier;
  cleanStreak: number;
  totalClean: number;
  totalFailures: number;
  totalReverts: number;
}): AutonomyEnvelopeEvaluation {
  if (input.riskTier === "high") {
    return {
      level: "base",
      autoMergeEligible: false,
      directStage0DeliveryEligible: false,
      reason: "High-risk work always stays at base autonomy and requires human merge approval.",
    };
  }
  if (input.totalReverts > 0) {
    return {
      level: "base",
      autoMergeEligible: false,
      directStage0DeliveryEligible: false,
      reason: "Prior revert recorded; autonomy demoted to base until clean track record is re-earned.",
    };
  }
  if (input.riskTier === "low" && input.cleanStreak >= 3) {
    return {
      level: input.cleanStreak >= 8 ? "ceiling" : "elevated",
      autoMergeEligible: true,
      directStage0DeliveryEligible: input.cleanStreak >= 5,
      reason: "Low-risk clean streak (" + String(input.cleanStreak) + ") earned autonomous delivery.",
    };
  }
  if (input.riskTier === "medium" && input.cleanStreak >= 5 && input.totalFailures === 0) {
    return {
      level: "elevated",
      autoMergeEligible: true,
      directStage0DeliveryEligible: false,
      reason: "Zero-failure medium-risk streak (" + String(input.cleanStreak) + ") earned elevated autonomy.",
    };
  }
  return {
    level: "base",
    autoMergeEligible: false,
    directStage0DeliveryEligible: false,
    reason: "Insufficient clean streak (" + String(input.cleanStreak) + ") for elevated autonomy.",
  };
}

export function extractHandoffFrictionEntries(assistantText: string | null | undefined): string[] {
  if (assistantText === null || assistantText === undefined || assistantText.trim() === "") {
    return [];
  }
  const match = assistantText.match(/^HANDOFF_FRICTION:\s*(.+?)\s*$/im);
  if (match?.[1] === undefined) {
    return [];
  }
  const raw = match[1].trim();
  if (raw === "" || raw === "[]" || raw.toLowerCase() === "none") {
    return [];
  }
  if (raw.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed
          .filter((item): item is string => typeof item === "string" && item.trim() !== "")
          .map((item) => item.trim().slice(0, 300))
          .slice(0, 10);
      }
    } catch {
      return [raw.slice(0, 300)];
    }
  }
  return [raw.slice(0, 300)];
}
