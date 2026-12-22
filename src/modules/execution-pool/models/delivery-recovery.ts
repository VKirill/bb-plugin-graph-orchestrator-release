import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";

export type DeliveryFailureClass = "transient" | "agent-fixable" | "owner-only" | "unknown";

export type DeliveryOperation = "git_delivery" | "post_delivery_verification";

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

export function formatDeliveryOpenItem(operation: DeliveryOperation, message: string): string {
  const summary = bounded(singleLine(message) || "unknown delivery failure", 700);
  const prefix = operation === "post_delivery_verification"
    ? "Resolve post-delivery verification failure"
    : "Resolve git delivery failure";
  return summary.toLowerCase().startsWith(prefix.toLowerCase())
    ? summary
    : prefix + ": " + summary;
}

function buildOwnerNeed(operation: DeliveryOperation, message: string): string {
  const target = operation === "post_delivery_verification"
    ? "post-delivery verification"
    : "git delivery";
  return bounded(
    "Owner action is required for " + target +
      ": restore the required credential/access or adjust the repository policy, then continue the run. Evidence: " +
      singleLine(message),
    800,
  );
}

export function classifyDeliveryFailure(input: {
  operation: DeliveryOperation;
  message: string;
}): DeliveryFailureClassification {
  const message = singleLine(input.message);
  const openItem = formatDeliveryOpenItem(input.operation, message);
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
  // Checked first: a locked file during staging reads like a permission error but is not one.
  const gitStepDidNotComplete = message.includes(TRANSIENT_GIT_STEP_MARKER);
  if (!gitStepDidNotComplete && OWNER_ONLY_FAILURE_RE.test(message)) {
    return {
      kind: "owner-only",
      retryOnce: false,
      openItem,
      ownerNeed: buildOwnerNeed(input.operation, message),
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
  if (AGENT_FIXABLE_DELIVERY_FAILURE_RE.test(message) || input.operation === "post_delivery_verification") {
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
  return singleLine(value).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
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
  if (closingRound >= maxClosingRounds) {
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
