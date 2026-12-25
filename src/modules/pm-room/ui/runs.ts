import { useCallback } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "@/src/contracts/rpc";
import type { V2LessonRecord, V2RunRecord } from "@/src/contracts/v2-schemas";
import { readAhead } from "./shelves";
import { type TargetData, useTargetData } from "./target-data";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

const RUNS_FAILED = "Не удалось загрузить список работ";
const LESSONS_FAILED = "Не удалось загрузить уроки проекта";

function eventParts(payload: unknown): { type?: unknown; projectId?: unknown; runId?: unknown } {
  return (payload ?? {}) as { type?: unknown; projectId?: unknown; runId?: unknown };
}

export function changesV2Runs(payload: unknown): boolean {
  const { type } = eventParts(payload);
  return typeof type === "string" && (type.startsWith("v2.") || type.startsWith("handoff."));
}

export function useV2Runs(projectId: string | null | undefined): TargetData<V2RunRecord[]> {
  const rpc = useRpc<typeof rpcContract>();
  const key = projectId === undefined ? null : (projectId ?? "");
  const reading = useTargetData<V2RunRecord[]>(
    "v2-runs",
    key,
    () => rpc.call("v2ListRuns", { ...(projectId ? { projectId } : {}), limit: 100 }),
    RUNS_FAILED,
  );
  const { hear } = reading;
  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    const { projectId: changed } = eventParts(payload);
    if (typeof projectId === "string" && typeof changed === "string" && changed !== projectId) return;
    if (changesV2Runs(payload)) hear(payload);
  }, [hear, projectId]));
  return reading;
}

export function useV2Lessons(projectId: string | null | undefined): TargetData<V2LessonRecord[]> {
  const rpc = useRpc<typeof rpcContract>();
  const key = typeof projectId === "string" && projectId !== "" ? projectId : null;
  const reading = useTargetData<V2LessonRecord[]>(
    "v2-lessons",
    key,
    () => rpc.call("v2ListLessons", { projectId: projectId!, limit: 50 }),
    LESSONS_FAILED,
  );
  const { hear } = reading;
  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    if (changesV2Runs(payload)) hear(payload);
  }, [hear]));
  return reading;
}

export function readV2RunsAhead(rpc: Rpc, projectId: string | null): void {
  readAhead<V2RunRecord[]>(
    "v2-runs",
    projectId ?? "",
    () => rpc.call("v2ListRuns", { ...(projectId ? { projectId } : {}), limit: 100 }),
    RUNS_FAILED,
  );
}
