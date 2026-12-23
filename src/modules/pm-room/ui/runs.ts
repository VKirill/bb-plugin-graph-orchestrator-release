import { useCallback } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { ENDED_STATUSES, type HandoffPipelineRecord, type HandoffPipelineStatus } from "@/src/contracts/handoff-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { type TargetData, useTargetData } from "./target-data";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

/** What an owner may still act on, the waiting runs first. Every list of runs has this order. */
const OPEN_STATUSES: readonly HandoffPipelineStatus[] = ["awaiting_human", "running", "paused"];
const FINISHED_STATUSES: readonly HandoffPipelineStatus[] = ENDED_STATUSES;
/** The most one call of the list returns. */
const OPEN_PER_STATUS = 200;
const FINISHED_PER_STATUS = 50;

/** Asked by status: a list cut to the newest runs would lose an older one that still waits. */
async function readRuns(
  rpc: Rpc, statuses: readonly HandoffPipelineStatus[], limit: number, projectId: string | null,
): Promise<HandoffPipelineRecord[][]> {
  return Promise.all(statuses.map((status) =>
    rpc.call("handoffListPipelines", { status, limit, ...(projectId === null ? {} : { projectId }) })));
}

export async function readOpenRuns(rpc: Rpc, projectId: string | null): Promise<HandoffPipelineRecord[]> {
  return (await readRuns(rpc, OPEN_STATUSES, OPEN_PER_STATUS, projectId)).flat();
}

const FORGOTTEN_AFTER_MS = 3 * 24 * 60 * 60_000;
/** Stopped for days, so nobody waits for it either. It stays in reach without asking for attention. */
export const isForgotten = ({ status, updatedAt }: Pick<HandoffPipelineRecord, "status" | "updatedAt">, now: number): boolean =>
  (status === "awaiting_human" || status === "paused") && now - updatedAt > FORGOTTEN_AFTER_MS;

/** Whether an event may have changed a list of runs or of proposals. */
export function changesWork(payload: unknown): boolean {
  const { type, kind } = (payload ?? {}) as { type?: unknown; kind?: unknown };
  return (typeof type === "string" && type.startsWith("handoff.")) || kind === "brief-updated" || kind === "g1-approved";
}

export interface EveryRun {
  open: HandoffPipelineRecord[];
  /** The latest first. */
  finished: HandoffPipelineRecord[];
  /** There are finished runs that are not in the list. */
  isCut: boolean;
}

export function useEveryRun(): TargetData<EveryRun> {
  const rpc = useRpc<typeof rpcContract>();
  const reading = useTargetData<EveryRun>("every run", async () => {
    const [open, finished] = await Promise.all([readOpenRuns(rpc, null), readRuns(rpc, FINISHED_STATUSES, FINISHED_PER_STATUS, null)]);
    return {
      open,
      finished: finished.flat().sort((left, right) => (right.completedAt ?? right.updatedAt) - (left.completedAt ?? left.updatedAt)),
      isCut: finished.some((list) => list.length === FINISHED_PER_STATUS),
    };
  }, "Не удалось загрузить список работ");
  const { refresh } = reading;
  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    if (changesWork(payload)) void refresh();
  }, [refresh]));
  return reading;
}
