import { useCallback } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import type { Work } from "@/src/contracts/work-schemas";
import { waitsForRelease } from "./run-controls";
import { readAhead } from "./shelves";
import { type TargetData, useTargetData } from "./target-data";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

const FORGOTTEN_AFTER_MS = 3 * 24 * 60 * 60_000;
/** Stopped for days, so nobody waits for it either. It stays in reach without asking for attention. */
export const isForgotten = (run: Pick<HandoffPipelineRecord, "status" | "updatedAt" | "pullRequest">, now: number): boolean =>
  (run.status === "awaiting_human" || run.status === "paused" || waitsForRelease(run)) && now - run.updatedAt > FORGOTTEN_AFTER_MS;

const partsOf = (payload: unknown) => (payload ?? {}) as { type?: unknown; kind?: unknown; projectId?: unknown };

/** Whether an event is about a proposal. */
export function changesProposals(payload: unknown): boolean {
  const { kind } = partsOf(payload);
  return kind === "brief-updated" || kind === "g1-approved";
}

/** Whether an event may have changed a list of runs or of proposals. */
export function changesWork(payload: unknown): boolean {
  const { type } = partsOf(payload);
  return (typeof type === "string" && type.startsWith("handoff.")) || changesProposals(payload);
}

type Known = Work & { version: string };
const WORK_FAILED = "Не удалось загрузить список работ";
const PART_FAILED: Record<Work["unread"][number]["what"], string> = {
  runs: WORK_FAILED, plans: "Не удалось загрузить большие планы", proposals: "Не удалось загрузить предложения",
};

async function readWork(rpc: Rpc, projectId: string | null, last: Known | null): Promise<Known> {
  const { version, work } = await rpc.call("workGet", { projectId, ...(last === null ? {} : { known: last.version }) });
  if (work !== null) return { version, ...work };
  if (last === null) throw new Error("The list is missing in the answer");
  return last;
}

/**
 * All work of one project, or of all of them (null): runs, big plans and proposals. Undefined where no project is chosen. One request for every list on the screens,
 * and an answer of a few bytes when nothing has changed.
 */
export function useWork(projectId: string | null | undefined): TargetData<Known> {
  const rpc = useRpc<typeof rpcContract>();
  const reading = useTargetData<Known>("work", projectId === undefined ? null : projectId ?? "", (last) => readWork(rpc, projectId ?? null, last), WORK_FAILED);
  const { hear } = reading;
  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    const { projectId: changed } = partsOf(payload);
    if (typeof projectId === "string" && typeof changed === "string" && changed !== projectId) return;
    if (changesWork(payload) || partsOf(payload).type === "big-plan.updated") hear(payload);
  }, [hear, projectId]));
  const { data, error } = reading;
  const problems = error !== "" ? [error] : (data?.unread ?? []).map(({ what, why }) => PART_FAILED[what] + ": " + why);
  return { ...reading, error: problems.join(" ") };
}

/** What the panel and the page of the plugin show first. Read while nobody waits for it, so it is there when they are. */
export const readWorkAhead = (rpc: Rpc, projectId: string | null): void => readAhead<Known>("work", projectId ?? "", (last) => readWork(rpc, projectId, last), WORK_FAILED);
