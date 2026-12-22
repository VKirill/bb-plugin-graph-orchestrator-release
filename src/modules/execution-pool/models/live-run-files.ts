import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import { idsOfSetAside, pathRootsOf } from "./set-aside";

/** How long a run that waits, paused or for the owner, still counts as work on its files. */
const WAITING_RUN_COUNTS_MS = 3 * 24 * 60 * 60 * 1000;

export interface LiveRunFiles {
  runId: string;
  nodeId: string;
  ownsPaths: string[];
}

/** The tasks, with their files, of the runs that are at work now. */
export function liveRunFiles(
  pipelines: readonly HandoffPipelineRecord[],
  nowMs: number,
): LiveRunFiles[] {
  return pipelines.flatMap(pipeline => {
    const waiting = pipeline.status === "paused" || pipeline.status === "awaiting_human";
    if (pipeline.status !== "running" && !(waiting && nowMs - pipeline.updatedAt <= WAITING_RUN_COUNTS_MS)) return [];
    const left = new Set(idsOfSetAside(pipeline));
    return pipeline.waveTasks
      .filter(task => !left.has(task.nodeId))
      .map(task => ({ runId: pipeline.runId, nodeId: task.nodeId, ownsPaths: pathRootsOf([task]) }));
  });
}
