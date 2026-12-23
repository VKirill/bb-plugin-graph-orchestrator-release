import type { BigPlan, PlanPart } from "@/src/contracts/big-plan-schemas";
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import { type Action, RunMore, RunNow, useOptionalNavigate, useRunDetail, WorkCard } from "@/src/modules/pm-room/ui";
import { belongsToPlan } from "../models/runs-of-plan";
import { PlanButtons, PlanNeed, usePlanPress } from "./plan-view";
import { idleWords, needsOfOwner, NO_KEYS_HERE, type OwnerNeed, partsAtWork, requestAbout, stateOfPart, stepsOfPlan, takesWords } from "./plan-words";

interface PanelPlan {
  plan: BigPlan;
  /** One for the whole tab: what came of a press has to outlive the card it was made on. */
  action: Action;
  refresh(): Promise<void>;
  threadId: string | null;
}

/** What a plan asks of the owner, one card for each. */
export function PlanNeedsInPanel({ plan, action, refresh, threadId, onPrompt }: PanelPlan & {
  /** Writes into the message field of this chat. Null when there is none. */
  onPrompt: ((text: string) => void) | null;
}): React.JSX.Element {
  const navigate = useOptionalNavigate();
  const press = usePlanPress(action, refresh);
  const { parentThreadId } = plan;
  const isHere = threadId !== null && parentThreadId === threadId;
  const ask = (need: OwnerNeed): (() => void) | null => (isHere
    ? onPrompt === null ? null : () => onPrompt(requestAbout(need, plan))
    : parentThreadId === null || navigate === null ? null : () => navigate.toThread(parentThreadId, { split: true }));
  return (
    <>
      {needsOfOwner(plan).map((need) => {
        const onAsk = ask(need);
        return (
          <div key={need.part.partId} className="go-panel-card go-panel-need">
            <PlanNeed plan={plan} need={need} isBusy={action.busy !== null} onPress={press(plan)} buttonClass="go-sidebar-small-btn" mainButtonClass="go-sidebar-small-btn go-panel-main-btn">
              {onAsk === null ? null : <button type="button" className="go-sidebar-small-btn" onClick={onAsk}>{isHere ? "Спросить в чате" : "Открыть чат"}</button>}
            </PlanNeed>
            {takesWords(need) ? <p className="go-plan-says">{NO_KEYS_HERE}</p> : null}
          </div>
        );
      })}
    </>
  );
}

function PartNow({ plan, part, listed }: { plan: BigPlan; part: PlanPart; listed: HandoffPipelineRecord | null }): React.JSX.Element {
  const { words } = stateOfPart(part, plan);
  return (
    <div className="go-panel-now">
      <strong>{plan.status === "paused" ? "На паузе" : "Сейчас"}: {part.title}</strong>
      {part.runId === null || part.status === "stuck" ? <p className="go-plan-says">{words}</p> : null}
      {part.runId === null ? null : <RunOfPart plan={plan} runId={part.runId} listed={listed} />}
    </div>
  );
}

function RunOfPart({ plan, runId, listed }: { plan: BigPlan; runId: string; listed: HandoffPipelineRecord | null }): React.JSX.Element | null {
  const detail = useRunDetail(runId, listed);
  // Somebody else's run may have taken the name before this part could begin. The part says by itself that it is stuck.
  if (detail.run !== null && !belongsToPlan(plan, detail.run)) return null;
  return <><RunNow detail={detail} /><RunMore detail={detail} /></>;
}

/** A plan in the panel of its chat: what is done now, by whom, and every part of it. */
export function PlanInPanel({ plan, action, refresh, threadId, runs }: PanelPlan & {
  /** The runs that are known. The one of a part may not be among them yet. */
  runs: readonly HandoffPipelineRecord[];
}): React.JSX.Element {
  const press = usePlanPress(action, refresh);
  const idle = idleWords(plan);
  return (
    <WorkCard
      title={plan.title} steps={stepsOfPlan(plan)} stepsAre={["часть", "части", "частей"]}
      foot={(
        <PlanButtons
          plan={plan} isBusy={action.busy !== null} onPress={press(plan)} buttonClass="go-sidebar-small-btn" mainButtonClass="go-sidebar-small-btn go-panel-main-btn"
          isInItsChat={threadId !== null && plan.parentThreadId === threadId}
        />
      )}
    >
      {partsAtWork(plan).map((part) => <PartNow key={part.partId} plan={plan} part={part} listed={runs.find(({ runId }) => runId === part.runId) ?? null} />)}
      {idle === null ? null : <p className="go-plan-says">{idle}</p>}
    </WorkCard>
  );
}
