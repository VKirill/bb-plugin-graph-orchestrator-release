import { useCallback } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { BigPlan } from "@/src/contracts/big-plan-schemas";
import type { PmGetProjectPassportOutput } from "@/src/contracts/pm-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { type TargetData, useTargetData } from "@/src/modules/pm-room/ui";
import { plansOfPlace } from "./plan-words";

/** Reads again whenever a plan has changed: the one named, or any. */
function useFreshPlans<T>(reading: TargetData<T>, planId?: string): TargetData<T> {
  const { refresh } = reading;
  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    const event = (payload ?? {}) as { type?: unknown; planId?: unknown };
    if (event.type === "big-plan.updated" && (planId === undefined || event.planId === planId)) void refresh();
  }, [planId, refresh]));
  return reading;
}

/** `plan` is null when there is none of this name. That nobody could tell is an error of the reading. */
export function useBigPlan(planId: string | null): TargetData<{ plan: BigPlan | null }> {
  const rpc = useRpc<typeof rpcContract>();
  return useFreshPlans(
    useTargetData(planId, async () => ({ plan: await rpc.call("bigPlanGet", { planId: planId! }) }), "Не удалось узнать состояние плана"), planId ?? undefined,
  );
}

/** Of one project or of all of them, the latest first. */
export function useEveryBigPlan(projectId: string | null = null): TargetData<BigPlan[]> {
  const rpc = useRpc<typeof rpcContract>();
  return useFreshPlans(useTargetData(
    projectId ?? "every plan", () => rpc.call("bigPlanList", projectId === null ? {} : { projectId }), "Не удалось загрузить большие планы",
  ));
}

/** The open plans of the project or section a screen is about. */
export function usePlansHere(
  target: { projectId: string; threadId: string | null } | null, passport: Pick<PmGetProjectPassportOutput, "workspaceRoot" | "hostId"> | null,
): BigPlan[] {
  const rpc = useRpc<typeof rpcContract>();
  const { data } = useFreshPlans(useTargetData(
    target?.projectId ?? null, () => rpc.call("bigPlanList", { projectId: target!.projectId, isOpen: true }), "Не удалось узнать, идёт ли большой план",
  ));
  const place = { threadId: target?.threadId ?? null, workspaceRoot: passport?.workspaceRoot ?? null, hostId: passport?.hostId ?? null };
  return plansOfPlace(data ?? [], place);
}
