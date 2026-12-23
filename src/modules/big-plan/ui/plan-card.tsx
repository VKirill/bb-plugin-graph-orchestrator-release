import { experimental_Icon as BbIcon } from "@get-bb/plugin-sdk/app";
import type { PluginMessageDirectiveProps } from "@get-bb/plugin-sdk/app";
import { bigPlanGetInputSchema } from "@/src/contracts/big-plan-schemas";
import { useBigPlan } from "./big-plans";
import { PlanView } from "./plan-view";
import { PLAN_STATUS_WORDS } from "./plan-words";

/** `::graph-plan{id="…"}` in a message: the plan as it is now, not as it was when the message was written. */
export function GraphPlanDirectiveCard({ attributes, message }: PluginMessageDirectiveProps): React.JSX.Element {
  const asked = bigPlanGetInputSchema.safeParse({ planId: attributes["id"] });
  const { data, error, loading, refresh } = useBigPlan(asked.success ? asked.data.planId : null);
  const plan = data?.plan ?? null;
  const isMissing = !asked.success || (data !== null && plan === null);
  return (
    <div className="go-directive-card go-live-card" data-message-id={message.id} role="region" aria-label={plan === null ? "Большой план" : "Большой план: " + plan.title}>
      <div className="go-live-card-head">
        <div className="go-live-card-brand">
          <span className="go-live-card-mark" aria-hidden="true"><BbIcon name="Layers" className="go-sidebar-inline-icon" /></span>
          <div className="go-live-card-titles">
            <span className="go-live-card-kicker">Граф · Большой план</span>
            <strong className="go-live-card-title">{plan?.title ?? (isMissing ? "План не найден" : "Узнаём состояние плана…")}</strong>
          </div>
        </div>
        {plan === null ? null : <span className={"go-live-pill go-live-pill-" + plan.status}>{PLAN_STATUS_WORDS[plan.status]}</span>}
      </div>
      {!isMissing ? null : <p className="go-plan-says">{asked.success ? "Плана с таким номером нет." : "В сообщении нет верного номера плана, поэтому показать его нельзя."}</p>}
      {error === "" ? null : (
        <div className="go-plan-error" role="alert">
          {error}.{plan === null ? "" : " Показано то, что было известно раньше."}{" "}
          <button type="button" className="go-live-btn" disabled={loading} onClick={() => void refresh()}>Проверить ещё раз</button>
        </div>
      )}
      {plan === null ? null : (
        <PlanView plan={plan} refresh={refresh} threadId={message.threadId} buttonClass="go-live-btn" mainButtonClass="go-live-btn go-live-btn-primary" />
      )}
    </div>
  );
}
