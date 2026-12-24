/** The machine or the model provider failed, not the work: waiting, trying again, replacing the agent. */
import type {
  HandoffInfrastructureInterruptionKind,
  HandoffInfrastructureWait,
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import { baseStageKeyOf, isSameStageWork, retryNumberOf } from "@/src/contracts/stage-keys";
import { createLogger } from "@/src/shared/logger";
import { actionsForOrdinaryThreadEnd } from "../handoff-state-machine";
import { agentsLeft, humanStopActions, makeSpawnAction, mayStartAnotherAgent, recordFailureReason } from "./actions";
import { activeClosingRound, closingRoundOpenItems } from "./closing-rounds";
import { latestContentDraftText } from "./content-drafts";
import { findStageThread, parsePlanStageRound, stableHandoffThreadKey } from "./stage-keys";
import {
  type HandoffPlannerAction,
  type HandoffPlannerEvent,
  type HandoffPromptContext,
  type HandoffSpawnThreadPlan,
  type HandoffTransitionRuntimeContext,
  MAX_TRANSIENT_RETRIES_PER_STAGE,
} from "./types";
import { uniqueStrings } from "./verdict-text";
import { effectiveWaveTasks } from "./wave-graph";
import { latestWaveRecordsByNode } from "./wave-stage";

const log = createLogger("HandoffStateMachine");

const TRANSIENT_EXECUTION_ERROR_RE =
  /\b(?:429|502|503|504)\b|rate[- ]?limit|too many requests|overloaded|timed?\s*out|econnreset|etimedout|socket hang up|service unavailable|capacity/i;

export function isTransientExecutionError(error: string | null | undefined): boolean {
  if (error === null || error === undefined || error.trim() === "") {
    return false;
  }
  return TRANSIENT_EXECUTION_ERROR_RE.test(error);
}

export const INFRASTRUCTURE_WAIT_TIMEOUT_MS = 24 * 60 * 60 * 1000;
export const MAX_INFRASTRUCTURE_INTERRUPTIONS_PER_STAGE_KEY = 3;

/**
 * Classifies thread failures that say nothing about the quality of the work itself.
 * The driver supplies host connectivity and time separately; this pure classifier only
 * recognizes the infrastructure wording so stock-BB fallback behavior stays deterministic.
 */
export function classifyInfrastructureInterruption(
  error: string | null | undefined,
): HandoffInfrastructureInterruptionKind | null {
  if (error === null || error === undefined || error.trim() === "") {
    return null;
  }
  if (/\b(?:host\s+)?daemon\s+disconnected\b|\bhost\s+(?:daemon\s+)?(?:disconnected|disconnects?)\b/i.test(error)) {
    return "host_daemon_disconnected";
  }
  if (/\b(?:execution\s+)?host\s+(?:is\s+|became\s+|went\s+)?offline\b|\bhost\s+(?:unreachable|unavailable)\b/i.test(error)) {
    return "host_offline";
  }
  if (/\bbb\s+server\s+(?:was\s+|has\s+)?(?:restart|restarted|rebooted|reboot)\b|\bserver\s+restart(?:ed)?\s+(?:interrupted|during|while)\b/i.test(error)) {
    return "bb_server_restart";
  }
  return null;
}

function infrastructureWaitsByKey(
  pipeline: HandoffPipelineRecord,
): Record<string, HandoffInfrastructureWait> {
  return { ...(pipeline.infrastructureWaits ?? {}) };
}

function infrastructureCountsByKey(
  pipeline: HandoffPipelineRecord,
): Record<string, number> {
  return { ...(pipeline.infrastructureInterruptionCounts ?? {}) };
}

function nextRetryStageKey(
  stageThreads: readonly HandoffStageThreadRecord[],
  logicalStageKey: string,
): { stageKey: string; retryNumber: number } {
  let maxRetry = 0;
  for (const record of stageThreads) {
    if (isSameStageWork(record.stageKey, logicalStageKey)) {
      maxRetry = Math.max(maxRetry, retryNumberOf(record.stageKey));
    }
  }
  const retryNumber = maxRetry + 1;
  return {
    stageKey: logicalStageKey + ":retry" + String(retryNumber),
    retryNumber,
  };
}

export function spawnRoleForExistingRecord(record: HandoffStageThreadRecord): HandoffSpawnThreadPlan["role"] {
  return record.role === "pm-readonly" ||
    record.role === "research-readonly" ||
    record.role === "docs-writer" ||
    record.role === "code-worker" ||
    record.role === "critic"
    ? record.role
    : "code-worker";
}

export function spawnBoundedStageRetryActions(
  pipeline: HandoffPipelineRecord,
  overlaidThreads: readonly HandoffStageThreadRecord[],
  record: HandoffStageThreadRecord,
  error: string,
  blockers: readonly string[] = [],
  mostRetries = MAX_TRANSIENT_RETRIES_PER_STAGE,
): HandoffPlannerAction[] | null {
  if (!mayStartAnotherAgent(pipeline, overlaidThreads)) {
    return null;
  }
  const baseKey = baseStageKeyOf(record.stageKey);
  const retryCount = overlaidThreads.filter((candidate) =>
    candidate.stageKey.startsWith(baseKey + ":retry")
  ).length;
  if (retryCount >= mostRetries) {
    return null;
  }
  const retryNumber = retryCount + 1;
  const task = record.nodeId !== null
    ? effectiveWaveTasks(pipeline).find((candidate) => candidate.nodeId === record.nodeId)
    : undefined;
  const planRound = record.stage === "spec_architect" || record.stage === "plan_critic"
    ? parsePlanStageRound(baseKey, record.stage)
    : null;
  return [
    makeSpawnAction(record.stage, pipeline, [{
      stageKey: baseKey + ":retry" + String(retryNumber),
      role: spawnRoleForExistingRecord(record),
      modelRole: record.modelRole,
      title: pipeline.title + " — " + (record.nodeId ?? record.modelRole) + " (retry " + String(retryNumber) + ")",
      waveIndex: record.waveIndex,
      nodeId: record.nodeId,
      promptContext: {
        ...(task !== undefined ? { task } : {}),
        ...(record.stage === "review_fanout" ? { criticKind: record.modelRole } : {}),
        ...(record.stage === "research_fanout" ? { researchRay: record.modelRole } : {}),
        ...(planRound !== null ? { planRevisionRound: planRound } : {}),
        ...(blockers.length > 0 ? { blockers } : {}),
        error,
      },
    }]),
  ];
}

/** Several at once. Each of them counts for the next one, so together they stay within the limit of the run. */
export function spawnBoundedRetries(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  records: readonly HandoffStageThreadRecord[],
  retryOf: (record: HandoffStageThreadRecord) => { error: string; blockers?: readonly string[] },
  mostRetries?: number,
): HandoffPlannerAction[] {
  const room = Math.max(0, agentsLeft(pipeline, stageThreads));
  return records.flatMap((record) => {
    const { error, blockers } = retryOf(record);
    return spawnBoundedStageRetryActions(pipeline, stageThreads, record, error, blockers, mostRetries) ?? [];
  }).slice(0, room);
}

function infrastructureRetryErrorMessage(
  kind: HandoffInfrastructureInterruptionKind,
  error: string | null,
): string {
  const detail = error !== null && error.trim() !== "" ? error.trim() : kind.replaceAll("_", " ");
  return "Infrastructure interruption on the predecessor attempt (" + detail + "). " +
    "The predecessor was cut off rather than judged; its partial edits are in the workspace tree. " +
    "Inspect the current tree and continue from it instead of starting over.";
}

/**
 * The items an interrupted repair agent was asked to close. A replacement must receive the
 * same items: the fixer's upstream evidence omits merge_judge and the original wave worker,
 * so without this a replacement closing fixer would be told to close items it never sees.
 */
function infrastructureReplacementBlockers(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  record: HandoffStageThreadRecord,
): string[] {
  if (record.stage !== "fixer" && record.stage !== "recovery_architect") {
    return [];
  }
  if (activeClosingRound(pipeline) > 0) {
    const closingItems = closingRoundOpenItems(pipeline);
    if (closingItems.length > 0) {
      return closingItems;
    }
  }
  if (record.nodeId !== null) {
    const worker = latestWaveRecordsByNode(pipeline, stageThreads).find((candidate) => candidate.nodeId === record.nodeId);
    if (worker !== undefined) {
      return uniqueStrings(worker.blockers.length > 0 ? worker.blockers : [recordFailureReason(worker)]);
    }
  }
  return [];
}

function spawnInfrastructureReplacementActions(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  record: HandoffStageThreadRecord,
  kind: HandoffInfrastructureInterruptionKind,
  error: string | null,
): HandoffPlannerAction[] {
  const logicalStageKey = baseStageKeyOf(record.stageKey);
  const retry = nextRetryStageKey(stageThreads, logicalStageKey);
  if (record.role === "host" && record.stage === "stage0_verify") {
    return [{
      type: "run_host_stage0",
      stageKey: logicalStageKey,
      waveIndex: pipeline.currentWaveIndex,
      round: pipeline.fixRound,
    }];
  }
  if (record.role === "host" && record.stage === "content_ai_detect") {
    return [{
      type: "run_content_ai_detect",
      stageKey: logicalStageKey,
      draftText: latestContentDraftText(stageThreads),
    }];
  }
  if (record.role === "host") {
    return [];
  }
  const task = record.nodeId !== null
    ? effectiveWaveTasks(pipeline).find((candidate) => candidate.nodeId === record.nodeId)
    : undefined;
  const planRound = record.stage === "spec_architect" || record.stage === "plan_critic"
    ? parsePlanStageRound(logicalStageKey, record.stage)
    : null;
  const replacementBlockers = infrastructureReplacementBlockers(pipeline, stageThreads, record);
  const promptContext: HandoffPromptContext = {
    ...(task !== undefined ? { task } : {}),
    ...(record.stage === "review_fanout" ? { criticKind: record.modelRole } : {}),
    ...(record.stage === "research_fanout" ? { researchRay: record.modelRole } : {}),
    ...(planRound !== null ? { planRevisionRound: planRound } : {}),
    ...(replacementBlockers.length > 0 ? { blockers: replacementBlockers } : {}),
    error: infrastructureRetryErrorMessage(kind, error),
    infrastructureRetry: {
      predecessorThreadId: record.threadId,
      predecessorStageKey: record.stageKey,
      kind,
      error,
      partialEditsInTree: true,
    },
  };
  return [
    makeSpawnAction(record.stage, pipeline, [{
      stageKey: logicalStageKey,
      threadKey: stableHandoffThreadKey(
        pipeline.pipelineId,
        logicalStageKey + ":infrastructure-retry:" + record.threadId,
      ),
      role: spawnRoleForExistingRecord(record),
      modelRole: record.modelRole,
      title: pipeline.title + " — " + (record.nodeId ?? record.modelRole) +
        " (infrastructure retry " + String(retry.retryNumber) + ")",
      waveIndex: record.waveIndex,
      nodeId: record.nodeId,
      promptContext,
    }]),
  ];
}

function infrastructureTimeoutActions(
  pipeline: HandoffPipelineRecord,
  wait: HandoffInfrastructureWait,
): HandoffPlannerAction[] {
  const ownerNeed = "Restore the disconnected execution host or reassign the run to a connected host; " +
    "the infrastructure wait for " + wait.stageKey + " exceeded 24 hours without starting another agent.";
  return humanStopActions(
    pipeline,
    "infrastructure_offline",
    ownerNeed,
    "Execution host stayed offline for 24 hours",
    ownerNeed,
    "error",
  );
}

export function progressInfrastructureWaitCheck(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  event: Extract<HandoffPlannerEvent, { type: "infrastructure.wait_check" }>,
  runtimeContext: HandoffTransitionRuntimeContext = {},
): HandoffPlannerAction[] {
  const waits = infrastructureWaitsByKey(pipeline);
  const entries = Object.entries(waits).sort((left, right) =>
    left[1].startedAt - right[1].startedAt || left[0].localeCompare(right[0])
  );
  if (entries.length === 0) {
    return [];
  }
  const expired = entries.find(([, wait]) =>
    event.now >= wait.startedAt + INFRASTRUCTURE_WAIT_TIMEOUT_MS
  );
  if (expired !== undefined) {
    return infrastructureTimeoutActions(pipeline, expired[1]);
  }
  if (!event.hostConnected) {
    return [];
  }

  const remainingWaits = { ...waits };
  const restartActions: HandoffPlannerAction[] = [];
  const counts = infrastructureCountsByKey(pipeline);
  const givenUp: HandoffStageThreadRecord[] = [];
  let counted = false;
  for (const [logicalStageKey, wait] of entries) {
    // Up to v1.17.0 the wait of a card called "retry1" was stored without its name.
    const record = findStageThread(stageThreads, logicalStageKey) ??
      stageThreads.filter(({ stage, stageKey, status }) => stage === wait.stage && status === "failed" &&
        stageKey.startsWith(logicalStageKey + ":") && /^retry\d+$/.test(stageKey.slice(logicalStageKey.length + 1))).at(-1) ?? null;
    if (record === null || record.stage !== wait.stage || record.status === "running") {
      continue;
    }
    // A host that drops, comes back and drops again must not get a new agent every time. Checks by program cost no
    // agent, and their wait keeps its first start, so the 24 hours bound them.
    if (record.role !== "host") {
      const nextCount = (counts[logicalStageKey] ?? 0) + 1;
      counts[logicalStageKey] = nextCount;
      counted = true;
      log.debug("infrastructure", "Host is back after an interrupted agent", {
        runId: pipeline.runId, stageKey: logicalStageKey, interruptions: nextCount, most: MAX_INFRASTRUCTURE_INTERRUPTIONS_PER_STAGE_KEY,
      });
      if (nextCount > MAX_INFRASTRUCTURE_INTERRUPTIONS_PER_STAGE_KEY) {
        delete remainingWaits[logicalStageKey];
        givenUp.push(record);
        continue;
      }
    }
    const replacement = spawnInfrastructureReplacementActions(
      pipeline,
      stageThreads,
      record,
      wait.kind,
      record.error,
    );
    if (replacement.length === 0) {
      continue;
    }
    delete remainingWaits[logicalStageKey];
    restartActions.push(...replacement);
  }
  if (restartActions.length === 0 && givenUp.length === 0) {
    return [];
  }
  const stored: HandoffPlannerAction = {
    type: "mark_status",
    infrastructureWaits: remainingWaits,
    ...(counted ? { infrastructureInterruptionCounts: counts } : {}),
    error: null,
  };
  const lost = givenUp[0];
  // While another agent of this stage starts or waits, the group is not finished; it takes the run on.
  if (lost === undefined || restartActions.length > 0 ||
    Object.values(remainingWaits).some(wait => wait.stage === pipeline.stage)) {
    return [stored, ...restartActions];
  }
  log.info("infrastructure", "Host was lost too often for this stage; no further replacement", {
    runId: pipeline.runId, stageKey: baseStageKeyOf(lost.stageKey),
  });
  return [stored, ...actionsForOrdinaryThreadEnd(
    { ...pipeline, infrastructureWaits: remainingWaits, infrastructureInterruptionCounts: counts },
    stageThreads,
    { type: "thread.failed", threadId: lost.threadId, error: lost.error },
    runtimeContext,
  )];
}

export function infrastructureInterruptionActions(
  pipeline: HandoffPipelineRecord,
  overlaidThreads: readonly HandoffStageThreadRecord[],
  event: Extract<HandoffPlannerEvent, { type: "thread.infrastructure_interrupted" }>,
  runtimeContext: HandoffTransitionRuntimeContext,
): HandoffPlannerAction[] {
  const record = overlaidThreads.find(candidate =>
    candidate.pipelineId === pipeline.pipelineId && candidate.threadId === event.threadId
  ) ?? null;
  if (record === null || record.stage !== pipeline.stage) {
    return [];
  }
  const logicalStageKey = baseStageKeyOf(record.stageKey);
  const waits = infrastructureWaitsByKey(pipeline);
  if (!event.hostConnected) {
    const existing = waits[logicalStageKey];
    return [{
      type: "mark_status",
      infrastructureWaits: {
        ...waits,
        [logicalStageKey]: existing ?? {
          stageKey: logicalStageKey,
          stage: record.stage,
          kind: event.kind,
          startedAt: event.now,
        },
      },
      error: null,
    }];
  }

  const counts = infrastructureCountsByKey(pipeline);
  const nextCount = (counts[logicalStageKey] ?? 0) + 1;
  counts[logicalStageKey] = nextCount;
  delete waits[logicalStageKey];
  log.debug("infrastructure", "Agent interrupted while the host stays connected", {
    runId: pipeline.runId, stageKey: logicalStageKey, interruptions: nextCount, most: MAX_INFRASTRUCTURE_INTERRUPTIONS_PER_STAGE_KEY,
  });
  const replacement = nextCount <= MAX_INFRASTRUCTURE_INTERRUPTIONS_PER_STAGE_KEY
    ? spawnInfrastructureReplacementActions(pipeline, overlaidThreads, record, event.kind, event.error)
    : [];
  if (replacement.length > 0) {
    return [
      {
        type: "mark_status",
        infrastructureWaits: waits,
        infrastructureInterruptionCounts: counts,
        error: null,
      },
      ...replacement,
    ];
  }

  // Another agent of this stage still waits for the host, so the group is not finished.
  if (Object.values(waits).some(wait => wait.stage === pipeline.stage)) {
    return [{ type: "mark_status", infrastructureWaits: waits, infrastructureInterruptionCounts: counts }];
  }

  const ordinary = actionsForOrdinaryThreadEnd(
    { ...pipeline, infrastructureInterruptionCounts: counts, infrastructureWaits: waits },
    overlaidThreads,
    { type: "thread.failed", threadId: event.threadId, error: event.error },
    runtimeContext,
  );
  if (ordinary.length === 0) {
    return [];
  }
  return [
    {
      type: "mark_status",
      infrastructureWaits: waits,
      infrastructureInterruptionCounts: counts,
    },
    ...ordinary,
  ];
}
