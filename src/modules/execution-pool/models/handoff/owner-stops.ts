/** Stops that wait for the owner. */
import type {
  HandoffHumanStopReason,
  HandoffPipelineRecord,
  HandoffStage,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import { humanStopActions, notifyAction } from "./actions";
import type { HandoffPlannerAction } from "./types";
import { uniqueStrings } from "./verdict-text";

const OWNER_INPUT_BLOCKER_RE =
  /\b(?:captcha|login\s+(?:required|needed|wall|credentials?)|(?:requires?|needs?|needed|missing|without|supply|provide|enter)\s+(?:a\s+|an\s+|the\s+|valid\s+|live\s+|real\s+)*(?:login|log\s*in|sign\s*in|credentials?|password|secret|api\s+key|access\s+(?:token|key|permission)|oauth|2fa|otp)|permission\s+denied|paid\s+spend|spend\s+(?:cap|approval)|owner\s+(?:must|needs?\s+to|approval|decision|input)|human\s+(?:decision|input|approval)|product\s+decision|explicit\s+owner\s+approval)\b/i;

const NO_GO_BLOCKER_RE =
  /\b(?:no[- ]?go|data\s+loss|secret\s+(?:leak|exposure)|leak(?:s|ed)?\s+secrets?|breaks?\s+the\s+approved\s+goal)\b/i;

export function inferStopReasonFromItems(items: readonly string[]): HandoffHumanStopReason | null {
  if (items.some((item) => NO_GO_BLOCKER_RE.test(item))) {
    return "no_go";
  }
  if (items.some((item) => OWNER_INPUT_BLOCKER_RE.test(item))) {
    return "owner_input";
  }
  return null;
}

/**
 * Returns the immediate human stop for owner-only input or a No-Go item, or null when agents can continue.
 * Checked before any retry or fixer so a CAPTCHA/login/No-Go item never burns an agent round.
 *
 * The agent decides by its own field. A finding that merely mentions a login or data loss is a defect to
 * repair, so words are searched only in the items of an agent that left the field out.
 */
export function ownerOnlyStopActions(
  pipeline: HandoffPipelineRecord,
  records: readonly HandoffStageThreadRecord[],
  stage: HandoffStage,
  subject: string,
  itemsOf: (record: HandoffStageThreadRecord) => readonly string[] = record => record.blockers,
): HandoffPlannerAction[] | null {
  const said = (["no_go", "owner_input"] as const).find(reason => records.some(record => record.ownerStop?.reason === reason));
  const unsaid = records.filter(record => (record.ownerStop ?? null) === null).flatMap(itemsOf);
  const reason = said ?? inferStopReasonFromItems(unsaid);
  if (reason !== "owner_input" && reason !== "no_go") {
    return null;
  }
  // Agents that work side by side may each need something else; the owner has to hear all of it before going on.
  const needs = said === undefined ? [] : openOwnerNeeds(records);
  const ownerNeed = (needs.length > 0 ? needs.join("\n") : null) ?? firstOwnerNeed(unsaid, null) ?? records.flatMap(itemsOf).slice(0, 3).join("; ");
  return humanStopActions(
    pipeline,
    reason,
    ownerNeed,
    reason === "no_go" ? subject + " crosses a No-Go boundary" : subject + " needs owner input",
    ownerNeed + (stage === "review_fanout" ? alsoFound(records, itemsOf) : ""),
    reason === "no_go" ? "error" : "warn",
  ).map((action) => action.type === "mark_status" ? { ...action, stage } : action);
}

/**
 * A reviewer hands in its question together with everything else it found, and nobody can tell which finding the
 * question is about. So the owner hears of all of them before taking the result as it is.
 */
function alsoFound(
  records: readonly HandoffStageThreadRecord[],
  itemsOf: (record: HandoffStageThreadRecord) => readonly string[] = record => record.blockers,
): string {
  const items = records.filter((record) => openOwnerNeeds([record]).length > 0).map(itemsOf).filter(({ length }) => length > 1).flat();
  return items.length === 0 ? ""
    : "\nThe same review names:\n" + items.map((item) => "- " + item).join("\n") +
      "\nFinishing the run takes these as they are, continuing it has them repaired.";
}

/** What agents asked the owner for and nobody has answered yet, limits first. */
export function openOwnerNeeds(records: readonly HandoffStageThreadRecord[]): string[] {
  return uniqueStrings((["no_go", "owner_input"] as const).flatMap((reason) =>
    records.flatMap(({ ownerStop }) => ownerStop?.reason === reason && ownerStop.need !== null ? [ownerStop.need] : [])));
}

/** Somebody was still at work when the run stopped, and needs something too. The owner hears it before going on. */
export function anotherQuestionActions(
  pipeline: HandoffPipelineRecord,
  record: HandoffStageThreadRecord | undefined,
): HandoffPlannerAction[] {
  const known = pipeline.ownerNeed ?? "";
  const need = record === undefined ? undefined : openOwnerNeeds([record]).find((item) => !known.includes(item));
  if (need === undefined) return [];
  const isLimit = record?.ownerStop?.reason === "no_go";
  return [
    {
      type: "mark_status",
      ownerNeed: (isLimit ? [need, known] : [known, need]).filter((item) => item !== "").join("\n"),
      ...(isLimit && pipeline.humanStopReason === "owner_input" ? { humanStopReason: "no_go" as const } : {}),
    },
    { ...notifyAction(pipeline, isLimit ? "error" : "warn", "One more question needs the owner", need + (pipeline.stage === "review_fanout" && record !== undefined ? alsoFound([record]) : "")), whole: true },
  ];
}

export function firstOwnerNeed(items: readonly string[], fallback: string | null): string | null {
  const explicit = items.find((item) => OWNER_INPUT_BLOCKER_RE.test(item) || NO_GO_BLOCKER_RE.test(item));
  if (explicit !== undefined) {
    return explicit.replace(/\s+/g, " ").trim();
  }
  return fallback;
}
