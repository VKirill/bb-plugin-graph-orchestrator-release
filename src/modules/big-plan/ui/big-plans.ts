import { useCallback } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { BigPlan } from "@/src/contracts/big-plan-schemas";
import type { PmGetProjectPassportOutput } from "@/src/contracts/pm-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { type TargetData, useTargetData, useWork } from "@/src/modules/pm-room/ui";
import { isOpenPlan, plansOfPlace } from "./plan-words";

/** `plan` is null when there is none of this name. That nobody could tell is an error of the reading. */
export function useBigPlan(planId: string | null): TargetData<{ plan: BigPlan | null }> {
  const rpc = useRpc<typeof rpcContract>();
  const reading = useTargetData("plan", planId, async () => ({ plan: await rpc.call("bigPlanGet", { planId: planId! }) }), "Не удалось узнать состояние плана");
  const { hear } = reading;
  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    const event = (payload ?? {}) as { type?: unknown; planId?: unknown };
    if (event.type === "big-plan.updated" && event.planId === planId) hear(payload);
  }, [hear, planId]));
  return reading;
}

/** The open plans of the project or section a screen is about. */
export function usePlansHere(
  target: { projectId: string; threadId: string | null } | null, passport: Pick<PmGetProjectPassportOutput, "workspaceRoot" | "hostId"> | null,
): BigPlan[] {
  const { data } = useWork(target?.projectId);
  const place = { threadId: target?.threadId ?? null, workspaceRoot: passport?.workspaceRoot ?? null, hostId: passport?.hostId ?? null };
  return plansOfPlace((data?.plans ?? []).filter(isOpenPlan), place);
}
