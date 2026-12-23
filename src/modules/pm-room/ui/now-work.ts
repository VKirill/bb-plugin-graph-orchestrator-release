/** Which work stands under which heading of the panel. Pure. */
import type { BigPlan } from "@/src/contracts/big-plan-schemas";
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import { bigPlanOfRun, isOpenPlan, needsOfOwner } from "@/src/modules/big-plan/ui";
import { waitsForRelease } from "./run-controls";
import { isForgotten } from "./runs";

export type Work = { plan: BigPlan; run?: undefined } | { run: HandoffPipelineRecord; plan?: undefined };

export interface NowWork {
  /** Each of these asks something of the owner, those of this chat first. */
  needs: Work[];
  here: Work[];
  elsewhere: Work[];
  ended: Work[];
  forgotten: HandoffPipelineRecord[];
}

const asksOwner = ({ status }: HandoffPipelineRecord): boolean => status === "awaiting_human";
const endOf = ({ plan, run }: Work): number => (plan === undefined ? run.completedAt ?? run.updatedAt : plan.endedAt ?? plan.updatedAt);

/**
 * The runs of a plan stand nowhere by themselves: when one of them asks something, the agent of the chat answers it first.
 * Only what it has finished is released by the owner, like any other work.
 */
export function sortWork({ open, finished }: { open: readonly HandoffPipelineRecord[]; finished: readonly HandoffPipelineRecord[] }, plans: readonly BigPlan[], threadId: string | null, now: number): NowWork {
  const loose = (runs: readonly HandoffPipelineRecord[]): HandoffPipelineRecord[] => runs.filter((run) => bigPlanOfRun(run, plans) === null);
  const forgotten = loose(open).filter((run) => isForgotten(run, now));
  const live = loose(open).filter((run) => !forgotten.includes(run));
  const isHere = ({ parentThreadId }: Pick<BigPlan, "parentThreadId">): boolean => threadId !== null && parentThreadId === threadId;
  const openPlans = plans.filter(isOpenPlan);
  const toRelease = finished.filter((run) => waitsForRelease(run) && !isForgotten(run, now));
  const asAll = (ofPlans: readonly BigPlan[], ofRuns: readonly HandoffPipelineRecord[]): Work[] => [...ofPlans.map((plan) => ({ plan })), ...ofRuns.map((run) => ({ run }))];
  const hereFirst = (work: Work[]): Work[] => [true, false].flatMap((wanted) => work.filter((item) => isHere(item.plan ?? item.run) === wanted));
  return {
    needs: hereFirst(asAll(openPlans.filter((plan) => needsOfOwner(plan).length > 0), [...live.filter(asksOwner), ...toRelease])),
    here: asAll(openPlans.filter(isHere), live.filter(isHere)),
    // Whoever is asked something by a run of another chat has it above already.
    elsewhere: asAll(openPlans.filter((plan) => !isHere(plan)), live.filter((run) => !isHere(run) && !asksOwner(run))),
    ended: asAll(plans.filter((plan) => !isOpenPlan(plan)), loose(finished).filter((run) => !toRelease.includes(run))).sort((one, other) => endOf(other) - endOf(one)),
    forgotten,
  };
}
