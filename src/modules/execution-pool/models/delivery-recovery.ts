import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import { GREEN_APPROVAL_NEED } from "@/src/contracts/stage-keys";
import { isMachineFaultBlocker, OWNER_ACCEPTED_CHECK, stripFindingLabel } from "./autonomy-and-feedback";
import { resolveFixTierBudget } from "./handoff/repair-counts";
import { newlyUnchecked } from "./stage0-checks";

export { GREEN_APPROVAL_NEED };

export type DeliveryFailureClass = "transient" | "agent-fixable" | "owner-only" | "unknown";

export interface DeliveryFailureClassification {
  kind: DeliveryFailureClass;
  retryOnce: boolean;
  openItem: string;
  ownerNeed: string | null;
}

export interface DeliveryClosingProgressDecision {
  canStart: boolean;
  stopReason: "cap_reached" | "no_progress" | null;
  repeatedRoundCount: number;
}

/** Marks a git step that did not run to completion, so delivery is safe to repeat. */
export const TRANSIENT_GIT_STEP_MARKER = "transient git step failure";

/** The run's own copy could not be brought back to the checked files. No change to the code repairs that. */
export const WORKING_COPY_FAULT_MARKER = "the reviewed files could not be put back";

/** Both begin the message, because what follows quotes the output of a check, which may name any other fault. */
export const HOOKED_COMMIT_FAILED_MARKER = "the project's commit hooks changed the checked files, and the checks fail on the result";
export const HOOKED_COMMIT_UNKNOWN_MARKER = "the project's commit hooks changed the checked files, and the result could not be checked";

/** Git leaves files in peace that somebody is working on, and the branch of a plan is open in a folder with such files. */
export const PLAN_BRANCH_BLOCKED_MARKER = "the branch of the plan could not take this part";

const OWNER_ONLY_FAILURE_RE =
  /authentication failed|auth(?:entication|orization)? (?:failure|failed|required|error)|unauthorized|not authorized|permission denied|access denied|forbidden|\b403\b|could not read username|missing (?:credential|credentials|token|secret)|(?:credential|credentials|token|secret) (?:missing|required|not configured)|ssh key|deploy key|write access|protected[- ]branch|branch protection|repository rule|policy (?:denies|forbids|requires|rejects|blocks)/i;

const TRANSIENT_DELIVERY_FAILURE_RE =
  /etimedout|econnreset|econnrefused|enotfound|eai_again|network (?:error|unreachable|timeout)|timed? ?out|timeout|temporary failure|temporarily unavailable|service unavailable|bad gateway|gateway timeout|\b50[234]\b|tls connection|socket hang up|connection reset|connection refused|dns lookup|rate limit(?:ed)?/i;

const AGENT_FIXABLE_DELIVERY_FAILURE_RE =
  /merge conflict|conflict(?:ing)?(?:\s|$)|non-fast-forward|rejected push|push rejected|failed to push some refs|hook (?:failed|failing|declined|rejected)|(?:failed|failing) (?:pre-push |commit )?hook|pre-push hook|commit hook|check(?:s)? (?:failed|failing|failure)|(?:failed|failing) checks?|verification failed|test(?:s)? (?:failed|failing|failure)|(?:failed|failing) tests?|typecheck(?:ing)? failed|lint(?:ing)? failed|build failed|compile(?:d|ation)? (?:failed|failure)/i;

/** Names file and line of a found secret. Checked first: a line number such as 403 is no HTTP status. */
const SECRET_FINDING_RE = /secret scan found \d+ possible secret/i;

function singleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function bounded(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : value.slice(0, maxChars - 1).trimEnd() + "…";
}

function deliveryOpenItem(message: string): string {
  const summary = bounded(singleLine(message) || "unknown delivery failure", 700);
  const prefix = "Resolve git delivery failure";
  return summary.toLowerCase().startsWith(prefix.toLowerCase())
    ? summary
    : prefix + ": " + summary;
}

function buildOwnerNeed(message: string): string {
  return bounded(
    "Owner action is required for git delivery: restore the required credential/access or adjust the repository policy, then continue the run. Evidence: " +
      singleLine(message),
    800,
  );
}

export function classifyDeliveryFailure(rawMessage: string): DeliveryFailureClassification {
  const message = singleLine(rawMessage);
  const openItem = deliveryOpenItem(message);
  if (SECRET_FINDING_RE.test(message)) {
    return { kind: "agent-fixable", retryOnce: false, openItem, ownerNeed: null };
  }
  if (message.startsWith(WORKING_COPY_FAULT_MARKER)) {
    return {
      kind: "owner-only",
      retryOnce: true,
      openItem,
      ownerNeed: bounded(
        "Nothing was delivered: the run's own copy could not be brought back to the checked files. " +
          "Repair the copy, then advance the run to deliver it. Evidence: " + message,
        800,
      ),
    };
  }
  if (message.startsWith(PLAN_BRANCH_BLOCKED_MARKER)) {
    return {
      kind: "owner-only",
      retryOnce: false,
      openItem,
      ownerNeed: bounded(
        "The part is finished and checked, but the branch of the plan could not take it, because files in a folder that has this branch open are in the way. " +
          "Commit them, move them away or open another branch there; then the part can be delivered as it is. Evidence: " + message,
        800,
      ),
    };
  }
  if (message.startsWith(HOOKED_COMMIT_FAILED_MARKER)) {
    return { kind: "agent-fixable", retryOnce: false, openItem, ownerNeed: null };
  }
  if (message.startsWith(HOOKED_COMMIT_UNKNOWN_MARKER)) {
    return {
      kind: "owner-only",
      retryOnce: true,
      openItem,
      ownerNeed: bounded(
        "Nothing was sent: the project's commit hooks changed files after the checks, and this machine could not check them again. " +
          "Repair that, then advance the run: it repeats the checks and delivers. Evidence: " + message,
        800,
      ),
    };
  }
  // Checked first: a locked file during staging reads like a permission error but is not one.
  const gitStepDidNotComplete = message.includes(TRANSIENT_GIT_STEP_MARKER);
  if (!gitStepDidNotComplete && OWNER_ONLY_FAILURE_RE.test(message)) {
    return {
      kind: "owner-only",
      retryOnce: false,
      openItem,
      ownerNeed: buildOwnerNeed(message),
    };
  }
  if (gitStepDidNotComplete || TRANSIENT_DELIVERY_FAILURE_RE.test(message)) {
    return {
      kind: "transient",
      retryOnce: true,
      openItem,
      ownerNeed: null,
    };
  }
  if (AGENT_FIXABLE_DELIVERY_FAILURE_RE.test(message)) {
    return {
      kind: "agent-fixable",
      retryOnce: false,
      openItem,
      ownerNeed: null,
    };
  }
  return {
    kind: "unknown",
    retryOnce: false,
    openItem,
    ownerNeed: null,
  };
}

function normalizeProgressText(value: string): string {
  return singleLine(stripFindingLabel(value.trim())).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function openItemsMatch(left: string, right: string): boolean {
  return normalizeProgressText(left) === normalizeProgressText(right);
}

export function evaluateDeliveryClosingProgress(
  pipeline: HandoffPipelineRecord,
  nextOpenItem: string,
  maxClosingRounds = 4,
): DeliveryClosingProgressDecision {
  // closingRound returns to 0 after a repaired wave node, so the cap is measured against the ledger too.
  const closingRound = Math.max(
    0,
    pipeline.closingRound ?? 0,
    ...(pipeline.closingHistory ?? []).map((entry) => entry.round),
  );
  // Every repair of a delivery is an ordinary round. A run may take one more than it has for checks and reviews, so
  // that a failure after the last of them is still tried once, and a failure that stays cannot go round for ever.
  if (closingRound >= maxClosingRounds || pipeline.fixRound > resolveFixTierBudget(pipeline).totalBudget) {
    return {
      canStart: false,
      stopReason: "cap_reached",
      repeatedRoundCount: 0,
    };
  }
  const history = [...(pipeline.closingHistory ?? [])].sort((a, b) => b.round - a.round);
  let repeatedRoundCount = 0;
  for (const entry of history) {
    if (entry.round > closingRound) {
      continue;
    }
    if (entry.openItems.some((item) => openItemsMatch(item, nextOpenItem))) {
      repeatedRoundCount += 1;
      continue;
    }
    break;
  }
  if (repeatedRoundCount >= 2) {
    return {
      canStart: false,
      stopReason: "no_progress",
      repeatedRoundCount,
    };
  }
  return {
    canStart: true,
    stopReason: null,
    repeatedRoundCount,
  };
}

/** `unknown`: the checks gave no answer, so nobody can say anything about the content. */
export type CommittedCheck = { kind: "passed" } | { kind: "failed" | "unknown"; reason: string };

/** What the checks of a commit say, beside what the run had already gone on without: a judge or the owner has weighed that. */
export function verdictOnCommit(
  result: { ok: boolean; summary?: string | undefined; blockers?: readonly string[] | undefined; error?: string | undefined },
  earlierSummary: string | null | undefined,
): CommittedCheck {
  if (result.error !== undefined) return { kind: "unknown", reason: result.error };
  const blockers = result.blockers ?? [];
  const ofTheCode = blockers.filter((item) => !isMachineFaultBlocker(item));
  if (ofTheCode.length > 0 || (!result.ok && blockers.length === 0)) return { kind: "failed", reason: ofTheCode.join(" | ") || "the checks did not pass" };
  const isAcceptedByOwner = (earlierSummary ?? "").includes("not-checked=" + OWNER_ACCEPTED_CHECK);
  const silent = [...(isAcceptedByOwner ? [] : blockers), ...newlyUnchecked(result.summary, earlierSummary)];
  return silent.length === 0 ? { kind: "passed" } : { kind: "unknown", reason: silent.join(" | ") };
}

/** Its work is where it belongs, and its folder is gone or about to go. Whatever happens now, such a run can only end. */
export function isDelivered({ runWorkspace }: Pick<HandoffPipelineRecord, "runWorkspace">): boolean {
  return runWorkspace?.mode === "own" && (runWorkspace.deliveredAt ?? runWorkspace.removedAt ?? null) !== null;
}

/** The run stands at its very end: the work is checked, and it needs a yes or a cleared way, no more repairs. */
export function onlyDeliveryIsLeft({ status, ownerNeed, error }: Pick<HandoffPipelineRecord, "status" | "ownerNeed" | "error">): boolean {
  if (status !== "awaiting_human" || (ownerNeed ?? null) === null) return false;
  return ownerNeed === GREEN_APPROVAL_NEED || (error !== null && classifyDeliveryFailure(error).ownerNeed === ownerNeed);
}
