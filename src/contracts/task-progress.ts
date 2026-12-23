/** What became of the tasks of a plan. The planner starts the next ones by it, and the screens show it. */
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "./handoff-schemas";
import { isSameStageWork, STAGES_THAT_CHANGE_FILES } from "./stage-keys";

type Rounds = Pick<HandoffPipelineRecord, "closingHistory">;
type Work = Pick<HandoffStageThreadRecord, "stage" | "stageKey" | "nodeId" | "status" | "verdict" | "blockers">;

/** The repairs of a closing round, by the task they were about. Their own rows do not name it. */
function closingRepairs<Row extends Work>(pipeline: Rounds, stageThreads: readonly Row[]): { nodeId: string; repair: Row }[] {
  return (pipeline.closingHistory ?? []).flatMap(({ originStage, originNodeId, round }) => {
    const repair = originStage === "wave_exec"
      ? stageThreads.filter(({ stageKey }) => isSameStageWork(stageKey, "fixer:c" + String(round))).at(-1) : undefined;
    return repair === undefined || originNodeId === undefined ? [] : [{ nodeId: originNodeId, repair }];
  });
}

/** Whoever worked on a task last: its coder, or somebody who repaired it. */
export function lastWorkOnTask<Row extends Work>(pipeline: Rounds, stageThreads: readonly Row[], nodeId: string): Row | undefined {
  const closing = new Set(closingRepairs(pipeline, stageThreads).filter((entry) => entry.nodeId === nodeId).map(({ repair }) => repair));
  return stageThreads.filter((record) => STAGES_THAT_CHANGE_FILES.has(record.stage) && (record.nodeId === nodeId || closing.has(record))).at(-1);
}

const isPassed = ({ status, verdict }: Work): boolean => status === "completed" && verdict === "pass";

export function repairedWaveNodeIds(pipeline: Rounds, stageThreads: readonly Work[]): string[] {
  const isClean = (record: Work): boolean => isPassed(record) && record.blockers.length === 0;
  return [...new Set([
    ...closingRepairs(pipeline, stageThreads).flatMap(({ nodeId, repair }) => (isClean(repair) ? [nodeId] : [])),
    ...stageThreads.flatMap((record) =>
      (record.stage === "fixer" || record.stage === "recovery_architect") && record.nodeId !== null && isClean(record) ? [record.nodeId] : []),
  ])];
}

/** Tasks whose coder passed, or whose repair did. Only on these can others build. */
export function finishedTaskIds(pipeline: Rounds, stageThreads: readonly Work[]): string[] {
  return [...new Set([
    ...stageThreads.flatMap((record) => (record.stage === "wave_exec" && record.nodeId !== null && isPassed(record) ? [record.nodeId] : [])),
    ...repairedWaveNodeIds(pipeline, stageThreads),
  ])];
}
