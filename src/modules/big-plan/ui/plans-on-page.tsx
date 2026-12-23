import type { BigPlan } from "@/src/contracts/big-plan-schemas";
import { PlanView } from "./plan-view";
import { howFar, isOpenPlan, PLAN_STATUS_WORDS } from "./plan-words";

export interface PlansOnPageProps {
  plans: readonly BigPlan[];
  refresh(): Promise<void>;
  nameOfProject(projectId: string): string;
  /** `holdsChosen`: the run that is looked at is among them. It must not be the one thing nobody can see. */
  runsOf(plan: BigPlan): { count: number; holdsChosen: boolean; rows: React.ReactNode };
}

function PlanOnPage({ plan, refresh, nameOfProject, runsOf }: Omit<PlansOnPageProps, "plans"> & { plan: BigPlan }): React.JSX.Element {
  const { count, holdsChosen, rows } = runsOf(plan);
  return (
    <article className="go-card go-plan-on-page" aria-label={plan.title}>
      <header>
        <strong>{plan.title}</strong>
        <span className={"go-runs-status go-runs-status-" + plan.status}>{PLAN_STATUS_WORDS[plan.status]}</span>
        <span className="go-runs-facts">{nameOfProject(plan.projectId)}</span>
      </header>
      <PlanView plan={plan} refresh={refresh} threadId={null} buttonClass="go-btn go-btn-small" mainButtonClass="go-btn go-btn-small go-btn-primary" />
      {count === 0 ? null : (
        <details className="go-runs-forgotten" open={holdsChosen}>
          <summary>Работы этого плана: {count}</summary>
          {rows}
        </details>
      )}
    </article>
  );
}

/** The plans that go on stand open; what has ended is folded away behind its result. */
export function PlansOnPage({ plans, ...page }: PlansOnPageProps): React.JSX.Element | null {
  if (plans.length === 0) return null;
  const ended = plans.filter((plan) => !isOpenPlan(plan));
  return (
    <section className="go-runs-group go-plans" aria-label="Большие планы">
      <h2 className="go-section-title">Большие планы</h2>
      {plans.filter(isOpenPlan).map((plan) => <PlanOnPage key={plan.planId} plan={plan} {...page} />)}
      {ended.map((plan) => (
        <details key={plan.planId} className="go-runs-forgotten" open={page.runsOf(plan).holdsChosen}>
          <summary>{plan.title} · {PLAN_STATUS_WORDS[plan.status].toLowerCase()}, сделано {howFar(plan)}</summary>
          <PlanOnPage plan={plan} {...page} />
        </details>
      ))}
    </section>
  );
}
