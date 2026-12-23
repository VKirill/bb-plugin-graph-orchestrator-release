/** Limits and small helpers of the driver. */
import type {
  HandoffInfrastructureInterruptionKind,
  HandoffInfrastructureWait,
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
  HandoffStartPipelineInput,
} from "@/src/contracts/handoff-schemas";
import { isSameStageWork, retryNumberOf } from "@/src/contracts/stage-keys";
import type { ThreadCompletionSnapshot } from "@/src/modules/core-bridge/server";
import {
  cardProblems,
  cardsToWaveTasks,
  type HandoffPlannerAction,
  INFRASTRUCTURE_WAIT_TIMEOUT_MS,
  MAX_STAGE_PROMPT_CHARS,
  validateHandoffWaveTaskGraph,
} from "@/src/modules/execution-pool";

export const DEFAULT_MAX_PARALLEL_WORKERS = 3;
export const DEFAULT_AUTO_ESCALATE_FAILURES = 2;
export const DEFAULT_MAX_FIX_ROUNDS_BLOCKERS = 2;
export const DEFAULT_MAX_FIX_ROUNDS_ZERO_BUG = 5;
const FALLBACK_NO_ACTIVITY_STALL_MS = 120 * 60_000;
const NOTICE_OUTBOX_BASE_RETRY_BACKOFF_MS = 60_000;
const NOTICE_OUTBOX_MAX_RETRY_BACKOFF_MS = 15 * 60_000;
export const NOTICE_OUTBOX_MAX_AGE_MS = 48 * 60 * 60_000;
export const SPAWN_RECOVERY_MAX_ATTEMPTS = 3;
export const UNKNOWN_HOST_RETRY_AFTER_MS = 5 * 60_000;
const SPAWN_RECOVERY_FIRST_RETRY_BACKOFF_MS = 5 * 60_000;
const SPAWN_RECOVERY_LATER_RETRY_BACKOFF_MS = 15 * 60_000;
export const STAGE0_INFRASTRUCTURE_WAIT_PREFIX = "stage0_infrastructure_wait:";

/**
 * Checks that could not reach the machine are repeated by the next sweep at first, then after a pause that
 * grows with the wait up to 15 minutes: a full run every minute would keep a troubled machine busy for a day.
 */
export function hostCheckIsDue(
  wait: Pick<HandoffInfrastructureWait, "stage" | "startedAt">, lastAttemptAt: number | null, now: number,
): boolean {
  if (wait.stage !== "stage0_verify" || lastAttemptAt === null) return true;
  const pause = Math.min(15 * 60_000, (lastAttemptAt - wait.startedAt) / 2);
  return now - lastAttemptAt >= pause || now >= wait.startedAt + INFRASTRUCTURE_WAIT_TIMEOUT_MS;
}

export function boundedTitle(value: string): string {
  return value.length <= 200 ? value : value.slice(0, 197) + "...";
}

/**
 * Keeps a stage prompt within the spawn limit without silently dropping its tail. The stage mission and
 * structured-output instructions after `</handoff_context>` are always kept; only the context body is cut,
 * and the cut is named in the prompt so the stage never mistakes missing context for missing evidence.
 */
export function boundedPrompt(value: string, maxChars = MAX_STAGE_PROMPT_CHARS): string {
  if (value.length <= maxChars) {
    return value;
  }
  const closingTag = "</handoff_context>";
  const tailStart = value.lastIndexOf(closingTag);
  const tail = tailStart >= 0 ? value.slice(tailStart) : "";
  const noticeFor = (dropped: number): string =>
    "\n[prompt truncated: " + String(dropped) +
    " characters of handoff context omitted to fit the stage prompt limit; stage mission below is complete]\n";
  // Digits of the dropped count only shrink the notice, so sizing it with the full length is safe.
  const reserve = noticeFor(value.length).length;
  if (tail !== "" && tail.length + reserve < maxChars / 2) {
    const headBudget = maxChars - tail.length - reserve;
    return value.slice(0, headBudget) + noticeFor(tailStart - headBudget) + tail;
  }
  const genericReserve = ("\n[prompt truncated: " + String(value.length) + " trailing characters omitted]").length;
  const keep = maxChars - genericReserve;
  return value.slice(0, keep) + "\n[prompt truncated: " + String(value.length - keep) + " trailing characters omitted]";
}

export function normalizeError(error: unknown): string {
  return error instanceof Error && error.message !== "" ? error.message : String(error);
}

export function evidencePreservingReportSummary(reportText: string, verdictSummary: string | null): string | null {
  const evidence = reportText.trim();
  if (evidence === "") {
    return verdictSummary;
  }
  if (verdictSummary === null || verdictSummary.trim() === "") {
    return evidence;
  }
  return evidence.includes(verdictSummary)
    ? evidence
    : evidence + "\nStructured summary: " + verdictSummary;
}

export function isTerminalPipeline(pipeline: HandoffPipelineRecord): boolean {
  return pipeline.status === "completed" || pipeline.status === "failed";
}

export function hasLaterRetryThread(
  stageThreads: readonly HandoffStageThreadRecord[],
  stageKey: string,
): boolean {
  return stageThreads.some((candidate) =>
    isSameStageWork(candidate.stageKey, stageKey) && retryNumberOf(candidate.stageKey) > retryNumberOf(stageKey));
}

interface StallEvaluation {
  inactiveMs: number;
  limitMs: number;
  stalled: boolean;
  activityBasis: "thread-events" | "creation-fallback";
}

export function evaluateStageThreadStall(
  snapshot: ThreadCompletionSnapshot,
  stageThread: HandoffStageThreadRecord,
  now: number,
  configuredLimitMs: number | undefined,
): StallEvaluation | null {
  const configured = configuredLimitMs ?? 25 * 60_000;
  if (configured <= 0) {
    return null;
  }
  const lastActivityAt = snapshot.lastActivityAt;
  const hasActivityTimestamp = typeof lastActivityAt === "number" && Number.isFinite(lastActivityAt);
  const usesEventActivity = hasActivityTimestamp || snapshot.activitySignal === "thread-events";
  const referenceAt = hasActivityTimestamp ? lastActivityAt : stageThread.createdAt;
  const limitMs = usesEventActivity ? configured : Math.max(configured, FALLBACK_NO_ACTIVITY_STALL_MS);
  const inactiveMs = Math.max(0, now - referenceAt);
  return {
    inactiveMs,
    limitMs,
    stalled: inactiveMs >= limitMs,
    activityBasis: usesEventActivity ? "thread-events" : "creation-fallback",
  };
}

export function isStallCandidateState(state: ThreadCompletionSnapshot["state"]): boolean {
  return state === "running" || state === "stopping" || state === "unknown";
}

export type MandatoryNoticeEvent = "completed" | "paused" | "failed" | "needs-owner" | "delivery-failed";
export type NotifyParentAction = Extract<HandoffPlannerAction, { type: "notify_parent" }>;

const NEWS_MAX_CHARS = 260;
export const TROUBLE_MAX_CHARS = 3000;

/** The first words of a text that fit, with a sign that there was more. */
export function shortened(text: string, limit = NEWS_MAX_CHARS): string {
  if (text.length <= limit) return text;
  const head = text.slice(0, limit - 1);
  return head.slice(0, Math.max(head.lastIndexOf(" "), limit - 60)).trimEnd() + "…";
}

export function mandatoryNoticeEventFor(action: NotifyParentAction): MandatoryNoticeEvent | null {
  const title = action.title.toLowerCase();
  if (title === "autonomous handoff completed") {
    return "completed";
  }
  if (title === "autonomous handoff paused") {
    return "paused";
  }
  if (title === "autonomous handoff failed") {
    return "failed";
  }
  if (
    title.includes("delivery") &&
    (title.includes("failed") || title.includes("needs attention") || title.includes("needs owner"))
  ) {
    return "delivery-failed";
  }
  if (
    title === "execution host stayed offline for 24 hours" ||
    title.includes("owner input") ||
    title.includes("owner approval") ||
    title.includes("no-go") ||
    title.includes("needs the owner") ||
    title.includes("stopped without progress")
  ) {
    return "needs-owner";
  }
  return null;
}

export function uniqueOpenItems(values: readonly (string | null | undefined)[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    if (raw === null || raw === undefined) {
      continue;
    }
    const value = raw.replace(/\s+/g, " ").trim();
    if (value === "") {
      continue;
    }
    const key = value.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(value.length <= 900 ? value : value.slice(0, 899).trimEnd() + "…");
    }
  }
  return result;
}

export function noticeOutboxRetryBackoffMs(attempts: number): number {
  const exponent = Math.max(0, attempts - 2);
  return Math.min(
    NOTICE_OUTBOX_MAX_RETRY_BACKOFF_MS,
    NOTICE_OUTBOX_BASE_RETRY_BACKOFF_MS * 2 ** exponent,
  );
}

export function spawnRecoveryRetryBackoffMs(attempts: number): number {
  if (attempts <= 0) {
    return 0;
  }
  return attempts === 1
    ? SPAWN_RECOVERY_FIRST_RETRY_BACKOFF_MS
    : SPAWN_RECOVERY_LATER_RETRY_BACKOFF_MS;
}

export function fallbackHostConnectedForInterruption(
  kind: HandoffInfrastructureInterruptionKind | undefined,
): boolean {
  return kind === undefined || kind === "bb_server_restart";
}

/** Cards are checked before anything is stored or started, so sending them back costs nothing. */
export function refuseCards(input: HandoffStartPipelineInput): { reasonCode: string; message: string } | null {
  const cards = input.cards ?? [];
  if (cards.length === 0) return null;
  if (input.waveTasks !== undefined && input.waveTasks.length > 0) {
    return { reasonCode: "cards_or_wave_tasks", message: "Send either cards or waveTasks, not both. Nothing was started." };
  }
  if (input.routeKind === "research" || input.workType === "content-post") {
    return {
      reasonCode: "cards_not_for_this_route",
      message: "Research and posts are not split into cards. Leave cards out and describe the task in goal. Nothing was started.",
    };
  }
  const problems = [...validateHandoffWaveTaskGraph(cardsToWaveTasks(cards)), ...cardProblems(cards)];
  if (problems.length === 0) return null;
  return {
    reasonCode: "cards_need_changes",
    message: "Nothing was started. Correct the cards and repeat the call:\n" + problems.map((problem) => "- " + problem).join("\n") +
      "\nA card that really cannot be split may say why in sizeException.",
  };
}
