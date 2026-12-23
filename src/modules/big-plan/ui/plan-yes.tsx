import { useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { BigPlan } from "@/src/contracts/big-plan-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { DELIVERY_WORDS, type DeliveryWords, useTargetData } from "@/src/modules/pm-room/ui";
import { belongsToPlan } from "../models/runs-of-plan";
import type { PlanNeedProps } from "./plan-view";

/** How the work of a plan is delivered was settled when its last run began, and only that run knows it. */
function useDeliveryOf(plan: BigPlan, runId: string | null) {
  const rpc = useRpc<typeof rpcContract>();
  return useTargetData<DeliveryWords>("yes of a plan", runId, async () => {
    const { pipeline } = await rpc.call("handoffGetStatus", { runId: runId! });
    const delivery = pipeline !== null && belongsToPlan(plan, pipeline) ? pipeline.runWorkspace?.delivery : null;
    if (delivery?.ofPlan !== "whole") throw new Error("последней работы этого плана не видно");
    return DELIVERY_WORDS[delivery.settings.deliveryTarget];
  }, "Не удалось узнать, что будет после вашего «да»");
}

/**
 * The yes to a finished plan. It can put a product before people at once, so it says what follows, the button carries that in
 * its name, and it counts only when it was pressed twice, like «Выложить». Nobody is asked while what follows is unknown.
 */
export function PlanYes({ plan, need: { part, says }, isBusy, onPress, buttonClass, mainButtonClass, children }: PlanNeedProps): React.JSX.Element {
  const { data: words, error, loading, refresh } = useDeliveryOf(plan, part.runId);
  const [asks, setAsks] = useState(false);
  const isKnown = words !== null && error === "";
  return (
    <div className="go-plan-need" role="group" aria-label={plan.title}>
      <strong>{plan.title}: всё готово</strong>
      <p className="go-run-stop-question">{says}</p>
      {error === "" ? <p className="go-run-stop-question">{words?.afterYes ?? "Узнаём, что будет после вашего «да»…"}</p> : (
        <p className="go-plan-error" role="alert">
          {error}.{" "}
          <button type="button" className={buttonClass} disabled={loading} onClick={() => void refresh()}>Проверить ещё раз</button>
        </p>
      )}
      <div className="go-plan-buttons">
        {!isKnown ? null : <button type="button" className={mainButtonClass} aria-expanded={asks} disabled={isBusy} onClick={() => setAsks(!asks)}>{words.yes.button}</button>}
        {children}
      </div>
      {!isKnown || !asks ? null : (
        <div className="go-run-answer-old" role="alert">
          <span>{words.yes.question}</span>
          <button type="button" className={buttonClass} disabled={isBusy} onClick={() => { setAsks(false); onPress({ action: "approve", partId: part.partId }, words.yes.done); }}>{words.yes.sure}</button>
          <button type="button" className={buttonClass} onClick={() => setAsks(false)}>Нет</button>
        </div>
      )}
    </div>
  );
}
