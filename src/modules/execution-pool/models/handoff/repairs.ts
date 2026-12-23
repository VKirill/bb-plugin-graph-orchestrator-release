/** Who repairs, how often, and when another repair makes no sense. */
import type {
  HandoffClosingHistoryEntry,
  HandoffPipelineRecord,
  HandoffStage,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import { makeSpawnAction, mayStartAnotherAgent, notifyAction } from "./actions";
import { blockersMatchSemantically, normalizeBlockerFingerprint } from "./blockers";
import { activeClosingRound, closingRoundOpenItems, startClosingRound } from "./closing-rounds";
import { numberClosingItems } from "./findings";
import { repairAttemptOf, repairsSoFar, resolveFixTierBudget } from "./repair-counts";
import {
  effectivePipelineWorkType,
  findStageThread,
  singletonStageKey,
  waveWorkerModelRole,
  waveWorkerRole,
} from "./stage-keys";
import { type HandoffPlannerAction, type HandoffSpawnThreadPlan, MAX_CLOSING_ROUNDS } from "./types";

/** Which model makes the first, second, ... repair of the same thing. */
export function fixerModelRole(pipeline: HandoffPipelineRecord, attempt: number): string {
  const budget = resolveFixTierBudget(pipeline);
  if (budget.twoTier) {
    if (attempt <= budget.coderAttempts) {
      return waveWorkerModelRole(pipeline.routeKind, effectivePipelineWorkType(pipeline));
    }
    // The coder already failed on these items; another model of the same strength would repeat that.
    return "fixer-strong";
  }
  return attempt >= pipeline.autoEscalateFailures ? "fixer-strong" : "fixer";
}

function fixerStageTitle(pipeline: HandoffPipelineRecord, attempt: number, forceStrong: boolean): string {
  const budget = resolveFixTierBudget(pipeline);
  if (budget.twoTier && !forceStrong) {
    if (attempt <= budget.coderAttempts) {
      return pipeline.title + " — coder fix " + String(attempt) + "/" + String(budget.coderAttempts);
    }
    const escalatedRound = attempt - budget.coderAttempts;
    return (
      pipeline.title +
      " — fixer escalation " +
      String(escalatedRound) +
      "/" +
      String(Math.max(1, budget.fixerAttempts))
    );
  }
  return pipeline.title + " — fixer round " + String(attempt);
}

/** Whoever repairs may do no more than whoever did the work. */
function repairRole({ routeKind }: Pick<HandoffPipelineRecord, "routeKind">): HandoffSpawnThreadPlan["role"] {
  return routeKind === "research" ? waveWorkerRole(routeKind) : "code-worker";
}

export function spawnFixerActions(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  round: number,
  blockers: readonly string[],
  error?: string,
  forceStrong = false,
  origin?: { nodeId?: string | null; waveIndex?: number | null },
  closingRound = 0,
): HandoffPlannerAction[] {
  const stageKey = singletonStageKey("fixer", round, closingRound);
  const attempt = repairAttemptOf({ ...pipeline, fixRound: round }, stageThreads, stageKey, origin?.nodeId ?? null);
  return [
    {
      type: "mark_status",
      stage: "fixer",
      fixRound: round,
      error: null,
    },
    makeSpawnAction("fixer", { ...pipeline, fixRound: round, closingRound }, [{
      stageKey,
      role: repairRole(pipeline),
      modelRole: forceStrong ? "fixer-strong" : fixerModelRole(pipeline, attempt),
      title: closingRound > 0
        ? pipeline.title + " — closing round c" + String(closingRound) + "/" + String(MAX_CLOSING_ROUNDS)
        : fixerStageTitle(pipeline, attempt, forceStrong),
      waveIndex: origin?.waveIndex ?? null,
      nodeId: origin?.nodeId ?? null,
      promptContext: { blockers, ...(error === undefined ? {} : { error }) },
    }]),
  ];
}

export function spawnClosingFixerActions(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  openItems: readonly string[],
  error?: string,
  origin?: { stage: HandoffStage; nodeId?: string | null },
  isFinding?: (item: string) => boolean,
): HandoffPlannerAction[] {
  const closingPipeline = startClosingRound(
    pipeline, numberClosingItems(pipeline, stageThreads, openItems, isFinding), origin,
  );
  const round = activeClosingRound(closingPipeline);
  const items = closingRoundOpenItems(closingPipeline, round);
  return [
    {
      type: "mark_status",
      stage: "fixer",
      closingRound: round,
      closingHistory: closingPipeline.closingHistory ?? [],
      humanStopReason: null,
      ownerNeed: null,
      error: null,
    },
    makeSpawnAction("fixer", closingPipeline, [{
      stageKey: singletonStageKey("fixer", closingPipeline.fixRound, round),
      role: repairRole(pipeline),
      modelRole: "fixer-strong",
      title: pipeline.title + " — closing round c" + String(round) + "/" + String(MAX_CLOSING_ROUNDS),
      waveIndex: null,
      nodeId: null,
      promptContext: { blockers: items, ...(error === undefined ? {} : { error }) },
    }]),
  ];
}

export function spawnRecoveryArchitectActions(
  pipeline: HandoffPipelineRecord,
  blockers: readonly string[],
  error?: string,
  origin?: { nodeId?: string | null; waveIndex?: number | null },
): HandoffPlannerAction[] {
  // A missing stage row means the transition already reserved the recovery round.
  const recoveryRound = pipeline.stage === "recovery_architect" ? pipeline.fixRound : pipeline.fixRound + 1;
  return [
    {
      type: "mark_status",
      stage: "recovery_architect",
      fixRound: recoveryRound,
      error: null,
    },
    makeSpawnAction("recovery_architect", { ...pipeline, fixRound: recoveryRound }, [{
      stageKey: singletonStageKey("recovery_architect", recoveryRound),
      role: repairRole(pipeline),
      modelRole: "spec-architect",
      title: pipeline.title + " — recovery architect",
      waveIndex: origin?.waveIndex ?? null,
      nodeId: origin?.nodeId ?? null,
      promptContext: { blockers, ...(error === undefined ? {} : { error }) },
    }]),
    notifyAction(
      pipeline,
      "info",
      "Loop detected — Recovery Architect stepped in",
      "Repeated blockers detected (" + blockers.slice(0, 2).join("; ") + "). Spawning fresh-context Recovery Architect to break the loop.",
    ),
  ];
}

export function closingItemsProgress(
  previousItems: readonly string[],
  currentItems: readonly string[],
): boolean {
  if (currentItems.length === 0) {
    return true;
  }
  if (previousItems.length === 0) {
    return false;
  }
  if (currentItems.length < previousItems.length) {
    return true;
  }
  return currentItems.some((item) =>
    !previousItems.some((previous) => blockersMatchSemantically(item, previous))
  );
}

export function closingNoProgressStreak(
  pipeline: HandoffPipelineRecord,
  currentItems: readonly string[],
): number {
  const round = activeClosingRound(pipeline);
  if (round <= 0) {
    return 0;
  }
  const history = pipeline.closingHistory ?? [];
  const entryFor = (r: number): HandoffClosingHistoryEntry | undefined =>
    history.find((entry) => entry.round === r);
  const currentEntry = entryFor(round);
  let streak = closingItemsProgress(currentEntry?.openItems ?? [], currentItems) ? 0 : 1;
  if (streak === 0) {
    return 0;
  }
  for (let index = round; index > 1; index -= 1) {
    const entry = entryFor(index);
    const previousEntry = entryFor(index - 1);
    if (
      entry === undefined ||
      previousEntry === undefined ||
      entry.openItems.length === 0 ||
      previousEntry.openItems.length === 0 ||
      entry.originStage !== previousEntry.originStage ||
      entry.originNodeId !== previousEntry.originNodeId
    ) {
      break;
    }
    if (closingItemsProgress(previousEntry.openItems, entry.openItems)) {
      break;
    }
    streak += 1;
  }
  return streak;
}

export function planRevisionNoProgressStreak(
  stageThreads: readonly HandoffStageThreadRecord[],
  currentItems: readonly string[],
  round: number,
  stage: "plan_critic" | "spec_architect" = "plan_critic",
): number {
  const blockedItems = (index: number): string[] => {
    const record = findStageThread(stageThreads, singletonStageKey(stage, index));
    if (record === null || (stage === "spec_architect" && record.verdict !== "blocked")) {
      return [];
    }
    return record.blockers;
  };
  let streak = 0;
  for (let index = round; index > 0; index -= 1) {
    const current = index === round ? currentItems : blockedItems(index);
    const previous = blockedItems(index - 1);
    if (current.length === 0 || previous.length === 0 || closingItemsProgress(previous, current)) {
      break;
    }
    streak += 1;
  }
  return streak;
}

export function detectRepeatedBlockerLoop(
  stageThreads: readonly HandoffStageThreadRecord[],
  currentBlockers: readonly string[],
  currentRound: number,
): boolean {
  if (currentRound < 1 || currentBlockers.length === 0) {
    return false;
  }
  const candidates = currentBlockers.filter((b) => normalizeBlockerFingerprint(b).length >= 8);
  if (candidates.length === 0) {
    return false;
  }
  for (const record of stageThreads) {
    if (
      record.stage !== "review_fanout" &&
      record.stage !== "stage0_verify" &&
      record.stage !== "fixer"
    ) {
      continue;
    }
    const roundMatch = record.stageKey.match(/:r(\d+)/);
    const recordRound = roundMatch?.[1] === undefined ? 0 : Number.parseInt(roundMatch[1], 10);
    if (recordRound >= currentRound) {
      continue;
    }
    for (const priorBlocker of record.blockers) {
      if (normalizeBlockerFingerprint(priorBlocker).length < 8) {
        continue;
      }
      if (candidates.some((current) => blockersMatchSemantically(current, priorBlocker))) {
        return true;
      }
    }
  }
  return false;
}

export function canSpawnRecoveryArchitect(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  blockers: readonly string[],
  nodeId: string | null,
  isLastAttempt = false,
): boolean {
  if (!mayStartAnotherAgent(pipeline, stageThreads)) {
    return false;
  }
  if (stageThreads.some((record) => record.stage === "recovery_architect")) {
    return false;
  }
  const budget = resolveFixTierBudget(pipeline);
  if (!isLastAttempt && budget.twoTier && budget.fixerAttempts > 0 &&
    repairsSoFar(pipeline, stageThreads, nodeId) <= budget.coderAttempts) {
    return false;
  }
  return detectRepeatedBlockerLoop(stageThreads, blockers, pipeline.fixRound);
}
