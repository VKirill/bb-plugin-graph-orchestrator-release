import type { BigPlan } from "@/src/contracts/big-plan-schemas";
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";

/**
 * Whether a run works for this plan, by what was written down when it began. Its name says nothing: agents choose names
 * freely, and a repair after a finished plan is easily called after it.
 */
export function belongsToPlan({ branch }: Pick<BigPlan, "branch">, { runWorkspace }: Pick<HandoffPipelineRecord, "runWorkspace">): boolean {
  const { delivery, startBranch } = runWorkspace ?? {};
  return delivery?.ofPlan === "part" ? delivery.settings.baseBranch === branch : delivery?.ofPlan === "whole" && startBranch === branch;
}
