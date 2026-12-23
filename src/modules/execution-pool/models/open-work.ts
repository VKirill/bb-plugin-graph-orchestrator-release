import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { cardsOfRepair } from "@/src/contracts/stage-keys";
import { repairedWaveNodeIds } from "@/src/contracts/task-progress";
import { idsOfSetAside } from "./set-aside";

/** A stage chat that still matters, with the task of the plan it worked on. */
export interface OpenWork {
  record: HandoffStageThreadRecord;
  nodeId: string | null;
}

/** The task a chat worked on. The row of a closing fixer does not name it, the ledger of the rounds does. */
function taskOf(pipeline: HandoffPipelineRecord, { stage, stageKey, nodeId }: HandoffStageThreadRecord): string | null {
  if (stage !== "wave_exec" && stage !== "fixer" && stage !== "recovery_architect") return null;
  if (nodeId !== null) return nodeId;
  const round = stage === "fixer" ? /^fixer:c(\d+)/.exec(stageKey)?.[1] : undefined;
  const entry = (pipeline.closingHistory ?? []).find((candidate) => String(candidate.round) === round);
  return entry?.originStage === "wave_exec" ? entry.originNodeId ?? null : null;
}

/** The chats of a run without tasks that left or were put right, and of every other task only the latest attempt. */
export function openWork(pipeline: HandoffPipelineRecord, stageThreads: readonly HandoffStageThreadRecord[]): OpenWork[] {
  const left = new Set(idsOfSetAside(pipeline));
  const settled = new Set([...left, ...repairedWaveNodeIds(pipeline, stageThreads)]);
  const ofLeftCards = ({ stageKey }: HandoffStageThreadRecord): boolean =>
    cardsOfRepair(stageKey)?.nodeIds.every((nodeId) => left.has(nodeId)) === true;
  const all = stageThreads.filter((record) => !ofLeftCards(record)).map((record) => ({ record, nodeId: taskOf(pipeline, record) }));
  const latest = new Map(all.filter(({ nodeId }) => nodeId !== null).map((work) => [work.nodeId, work.record]));
  return all.filter(({ record, nodeId }) => nodeId === null || (!settled.has(nodeId) && latest.get(nodeId) === record));
}

/**
 * What a stopped run waits for: the chat that asked the owner, then the task of the closing round, then whatever
 * failed last. To be read before the questions are settled, because nobody can tell who asked after that.
 */
export function stoppedWork(pipeline: HandoffPipelineRecord, stageThreads: readonly HandoffStageThreadRecord[]): OpenWork | undefined {
  const open = openWork(pipeline, stageThreads);
  const here = open.filter(({ record, nodeId }) =>
    record.stage === pipeline.stage || (pipeline.stage === "wave_exec" && nodeId !== null));
  const asking = (["no_go", "owner_input"] as const)
    .map((reason) => here.find(({ record }) => record.ownerStop?.reason === reason))
    .find((work) => work !== undefined);
  if (asking !== undefined) return asking;
  const round = (pipeline.closingHistory ?? []).find((entry) => entry.round === (pipeline.closingRound ?? 0));
  const ofRound = round?.originStage === "wave_exec" && round.originNodeId !== undefined
    ? here.find(({ nodeId }) => nodeId === round.originNodeId)
    : undefined;
  const failed = ({ record }: OpenWork): boolean => record.blockers.length > 0 || record.status === "failed" ||
    record.status === "archived" || (record.status === "completed" && (record.verdict === "fail" || record.verdict === "blocked"));
  return ofRound ?? here.filter(failed).at(-1) ?? open.filter(({ record }) => record.blockers.length > 0).at(-1);
}
