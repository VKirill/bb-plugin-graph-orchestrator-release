// Pure v1.6.0 models: Finding Decision Ledger IDs (Aviator), CI failure classifier (Sonar Gitar),
// Earned Autonomy Track Record (Anthropic Machine Trust), and Friction Log parser (Kent C. Dodds).

import type { HandoffStage, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { namesUncheckedParts } from "./stage0-checks";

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

/** Stage-0 compared a check with the starting code and put the answer in front of the blocker. */
export const ENVIRONMENT_BLOCKER_PREFIX = "[environment] ";
export const CAUSED_BY_CHANGE_BLOCKER_PREFIX = "[caused-by-change] ";

/** Stands in the line of a check that gave no answer when the owner has let the run go on without it. */
export const OWNER_ACCEPTED_CHECK = "accepted-by-owner";

/** The machine itself: nothing an agent changes in the project repairs it. */
const MACHINE_FAULT_RE =
  /could not read (?:package\.json|the project's checks) on host|secret scan could not run|ENOSPC|ENOMEM|stage0_unavailable/i;

/** A blocker that quotes the output of a project check: a failing test can name any of these faults. */
const PROJECT_CHECK_BLOCKER_RE = /^(?:\[infra-ci\] )?Stage-0 [^\n]{1,80}? (?:failed \(exit|timed out after) /;

/** The command could not do its work. The machine may lack something, but the change may be the reason too. */
const COMMAND_FAULT_RE =
  /ERR_CHILD_PROCESS_STDIO_MAXBUFFER|maxBuffer length exceeded|spawn\s+\S+\s+ENOENT|command not found|ENOSPC|ENOMEM/i;

const FLAKY_CI_RE =
  /\b(?:429|502|503|504)\b|ECONNREFUSED|ECONNRESET|ETIMEDOUT|socket hang up|network error|timed?\s*out\s+after|did not finish|flaky|rate[- ]?limit/i;

/** A command that could not do its work: the machine lacks something, or the process was killed. */
export function isEnvironmentFailureText(text: string): boolean {
  return MACHINE_FAULT_RE.test(text) || COMMAND_FAULT_RE.test(text);
}

/** A blocker no fixer can repair: proven on the starting code, or a fault of the machine itself. */
export function isMachineFaultBlocker(blocker: string): boolean {
  return blocker.startsWith(ENVIRONMENT_BLOCKER_PREFIX) ||
    (!blocker.startsWith(CAUSED_BY_CHANGE_BLOCKER_PREFIX) && !PROJECT_CHECK_BLOCKER_RE.test(blocker) &&
      MACHINE_FAULT_RE.test(blocker));
}

/**
 * Judges every blocker on its own, so one fault of the machine never hides a defect beside it.
 * `infra_ci`: only the machine is at fault. `flaky_test`: worth one repeat before a fixer starts.
 */
export function classifyStage0Failure(
  blockers: readonly string[],
  error?: string | null,
): Stage0FailureKind {
  const items = [...blockers, ...(error ? [error] : [])];
  const repairable = items.filter((item) => !isMachineFaultBlocker(item));
  if (repairable.length === 0) return items.length === 0 ? "code_regression" : "infra_ci";
  const unclear = repairable.every((item) =>
    !item.startsWith(CAUSED_BY_CHANGE_BLOCKER_PREFIX) && (COMMAND_FAULT_RE.test(item) || FLAKY_CI_RE.test(item)));
  return unclear ? "flaky_test" : "code_regression";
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

/** `F3 text`, `[F3] text`, `F3: text`. The point `F3.1` of a card named F3 is no finding number. */
const FINDING_LABEL_RE = /^\s*(?:[-*]\s+)?\[?([FC]\d{1,4})\]?(?=$|[\s:,)]|[.–—-](?:\s|$))[\s:.,)–—-]*/;

/** The number a finding (`F3`) or a failed check (`C1`) was given in this run, and the text without it. */
export function splitFindingLabel(text: string): { label: string | null; text: string } {
  const match = FINDING_LABEL_RE.exec(text);
  return match === null ? { label: null, text } : { label: match[1]!, text: text.slice(match[0].length) };
}

/** The same finding must be recognised with and without its number. */
export function stripFindingLabel(text: string): string {
  return splitFindingLabel(text).text;
}

export function computeFindingId(labelledBlocker: string): string {
  const blocker = stripFindingLabel(labelledBlocker);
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

/** Something the owner took as it is. A reviewer names it by its number, so nobody has to recognise it by its words. */
export interface AcceptedFinding {
  /** For example A17. It stays the same as long as the decision is kept. */
  number: string;
  findingId: string;
  text: string;
}

const NAMED_FILE = /[\w@./-]+\.[a-z0-9]{1,8}\b/gi;

/** The accepted findings that name one of these files. */
export function acceptedOnFiles(accepted: readonly AcceptedFinding[], paths: readonly string[]): AcceptedFinding[] {
  return accepted.filter(({ text }) => (text.match(NAMED_FILE) ?? []).some((named) =>
    paths.some((path) => path === named || path.endsWith("/" + named))));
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

const EXTRA_CLEAN_RUNS_PER_SETBACK = 3;
const MOST_COUNTED_SETBACKS = 3;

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
  // Work that was undone or failed ends the streak. After it trust takes longer to earn, but it can be earned again.
  const setbacks = input.totalReverts + (input.riskTier === "medium" ? input.totalFailures : 0);
  const streak = input.cleanStreak - EXTRA_CLEAN_RUNS_PER_SETBACK * Math.min(setbacks, MOST_COUNTED_SETBACKS);
  if (input.riskTier === "low" && streak >= 3) {
    return {
      level: streak >= 8 ? "ceiling" : "elevated",
      autoMergeEligible: true,
      directStage0DeliveryEligible: streak >= 5,
      reason: "Low-risk clean streak (" + String(input.cleanStreak) + ") earned autonomous delivery.",
    };
  }
  if (input.riskTier === "medium" && streak >= 5) {
    return {
      level: "elevated",
      autoMergeEligible: true,
      directStage0DeliveryEligible: false,
      reason: "Medium-risk clean streak (" + String(input.cleanStreak) + ") earned elevated autonomy.",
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

const DECIDING_STAGES: ReadonlySet<HandoffStage> = new Set([
  "plan_critic", "stage0_verify", "review_fanout", "merge_judge", "content_voice_review", "content_ai_detect",
]);

/**
 * How a finished run counts for trust. Only work that everybody passed earns it; what the owner took although somebody
 * had not passed it says something about the owner, not about the work.
 */
export function outcomeOfFinishedRun(
  stageThreads: ReadonlyArray<Pick<HandoffStageThreadRecord, "stage" | "modelRole" | "status" | "verdict" | "summary">>,
): Extract<AutonomyRunOutcome, "clean_pass" | "human_override"> {
  const last = new Map(stageThreads.filter(({ stage }) => DECIDING_STAGES.has(stage)).map((record) => [record.stage + " " + record.modelRole, record]));
  return [...last.values()].every(({ stage, status, verdict, summary }) =>
    status === "completed" && verdict === "pass" && !(stage === "stage0_verify" && namesUncheckedParts(summary))) ? "clean_pass" : "human_override";
}
