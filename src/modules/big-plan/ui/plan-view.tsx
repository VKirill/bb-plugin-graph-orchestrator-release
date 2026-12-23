import { useId, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { z } from "zod";
import type { BigPlan, BigPlanChangeCallInput, PlanPart } from "@/src/contracts/big-plan-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import {
  type Action, answerProblem, MAIN_PAGE, ProgressBar, subPathOf, useAction, useFieldAboveKeyboard, useNow, useOptionalNavigate,
} from "@/src/modules/pm-room/ui";
import { keepDrafts } from "@/src/shared/kept-drafts";
import {
  howFar, idleWords, isOpenPlan, NEED_FORMS, needsOfOwner, NO_KEYS_HERE, type OwnerNeed, partsAtWork, PLAN_CONTROLS, planRefusal, progressOf,
  stateOfPart, takesWords, timeInWords,
} from "./plan-words";
import { PlanYes } from "./plan-yes";

/** What the owner has typed for a part, by the part and by what it asked. It goes once the hub has taken it. */
const typed = keepDrafts<string>({ blank: "", session: { prefix: "graph-orchestrator:plan-note:", schema: z.string() } });

type Change = Pick<BigPlanChangeCallInput, "action" | "partId" | "note">;
/** `done` is said once the hub has taken the change, and `onTaken` runs then. */
type PressPlan = (change: Change, done: string, onTaken?: () => void) => void;

/** Sends what the owner decided about a plan. What came of it stays with the action, also when the plan is read again right after. */
export function usePlanPress(action: Action, refresh: () => Promise<void>): (plan: BigPlan) => PressPlan {
  const rpc = useRpc<typeof rpcContract>();
  return (plan) => (change, says, onTaken) => {
    void action.run(change.partId ?? change.action, async () => {
      const answer = await rpc.call("bigPlanChange", { planId: plan.planId, seenUpdatedAt: plan.updatedAt, ...change });
      if (!answer.ok) return { ok: false, error: planRefusal(answer) };
      onTaken?.();
      return { ok: true, notice: says };
    }).then(refresh);
  };
}

interface PlanScreen {
  plan: BigPlan;
  buttonClass: string;
  mainButtonClass: string;
}

function PartMark({ part, plan }: { part: PlanPart; plan: BigPlan }): React.JSX.Element {
  const { words, look } = stateOfPart(part, plan);
  return <span className={"go-run-plan-state go-run-plan-" + look}>{words}</span>;
}

function AtWork({ plan, buttonClass }: Omit<PlanScreen, "mainButtonClass">): React.JSX.Element | null {
  const navigate = useOptionalNavigate();
  const parts = partsAtWork(plan);
  const idle = idleWords(plan);
  if (parts.length === 0) return idle === null ? null : <p className="go-plan-says">{idle}</p>;
  return (
    <section className="go-plan-now" aria-label="Что делается сейчас">
      <span className="go-plan-says">Сейчас</span>
      <ul>
        {parts.map((part) => (
          <li key={part.partId}>
            <span><strong>{part.title}</strong> <PartMark part={part} plan={plan} /></span>
            {part.runId === null || navigate === null ? null : (
              <button
                type="button" className={buttonClass}
                onClick={() => navigate.toPluginPanel(MAIN_PAGE, { subPath: subPathOf({ tab: "runs", runId: part.runId! }) })}
              >
                Открыть работу
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

export interface PlanNeedProps {
  plan: BigPlan;
  need: OwnerNeed;
  isBusy: boolean;
  onPress: PressPlan;
  buttonClass: string;
  /** Of the one button that does what is asked. */
  mainButtonClass: string;
  /** More buttons beside its own one. */
  children?: React.ReactNode;
}

/** One part that waits for the owner. What was half pressed for one run is no answer to the next one. */
export function PlanNeed(props: PlanNeedProps): React.JSX.Element {
  const { part, kind } = props.need;
  return kind === "approve" ? <PlanYes key={part.runId} {...props} /> : <PlanTask {...props} form={NEED_FORMS[kind]} />;
}

/** What to do, a few words, and the button that says it is done. */
function PlanTask({ plan, need, form, isBusy, onPress, mainButtonClass, children }: PlanNeedProps & { form: (typeof NEED_FORMS)[keyof typeof NEED_FORMS] }): React.JSX.Element {
  const id = useId();
  const field = useFieldAboveKeyboard();
  const { part, kind, says, details } = need;
  // Everything that was asked, as it stands on the screen: a new task or question begins with an empty field.
  const key = JSON.stringify([plan.planId, part.partId, says, details]);
  const text = typed.useDraft(key);
  const note = form.field === null ? "" : text.trim();
  const problem = answerProblem(note);
  return (
    <div className="go-plan-need" role="group" aria-label={part.title}>
      <strong>{part.title}</strong>
      <p className="go-run-stop-question">{says}</p>
      {details === null ? null : (
        <details className="go-run-stop-remarks">
          <summary>Подробности</summary>
          <p className="go-run-stop-question">{details}</p>
        </details>
      )}
      {form.field === null ? null : (
        <div className="go-run-answer">
          <label htmlFor={id}>{form.field}</label>
          <textarea
            ref={field} id={id} rows={1} value={text} aria-invalid={problem !== null} aria-describedby={problem === null ? undefined : id + "-problem"}
            onChange={(event) => typed.keep(key, event.target.value)}
          />
          {problem === null ? null : <small id={id + "-problem"} role="alert">{problem}</small>}
        </div>
      )}
      <div className="go-plan-buttons">
        <button
          type="button" className={mainButtonClass} disabled={isBusy || problem !== null || (kind === "answer" && note === "")}
          onClick={() => onPress(
            { action: form.action, partId: part.partId, ...(note === "" ? {} : { note }) }, form.done,
            // The owner may have typed on while it was sent.
            () => { if (typed.of(key) === text) typed.keep(key, null); },
          )}
        >
          {form.button}
        </button>
        {children}
      </div>
    </div>
  );
}

function NeededFromOwner({ plan, isBusy, onPress, buttonClass, mainButtonClass }: PlanScreen & { isBusy: boolean; onPress: PressPlan }): React.JSX.Element | null {
  const needs = needsOfOwner(plan);
  if (needs.length === 0) return null;
  return (
    <section className="go-run-stop go-run-stop-waiting" aria-label="Нужно от вас">
      <strong className="go-run-stop-heading">Нужно от вас</strong>
      {needs.some(takesWords) ? <p className="go-plan-says">{NO_KEYS_HERE}</p> : null}
      {needs.map((need, index) => (
        <PlanNeed
          key={need.part.partId} plan={plan} need={need} isBusy={isBusy} onPress={onPress}
          buttonClass={buttonClass} mainButtonClass={index === 0 ? mainButtonClass : buttonClass}
        />
      ))}
    </section>
  );
}

/** Pause or go on, close with a second yes, and the way to the chat of the plan from everywhere else. */
export function PlanButtons({ plan, isBusy, onPress, buttonClass, mainButtonClass, isInItsChat }: PlanScreen & {
  isBusy: boolean; onPress: PressPlan; isInItsChat: boolean;
}): React.JSX.Element {
  const navigate = useOptionalNavigate();
  const [asks, setAsks] = useState(false);
  const { parentThreadId } = plan;
  const next = PLAN_CONTROLS[plan.status === "paused" ? "resume" : "pause"];
  const { close } = PLAN_CONTROLS;
  return (
    <>
      <div className="go-plan-buttons">
        {!isOpenPlan(plan) ? null : (
          <>
            <button
              type="button" className={next.action === "resume" ? mainButtonClass : buttonClass} title={next.says} disabled={isBusy}
              onClick={() => onPress({ action: next.action }, next.done)}
            >
              {next.label}
            </button>
            <button type="button" className={buttonClass} aria-expanded={asks} disabled={isBusy} onClick={() => setAsks(!asks)}>{close.label}</button>
          </>
        )}
        {isInItsChat || parentThreadId === null || navigate === null ? null : (
          <button type="button" className={buttonClass} onClick={() => navigate.toThread(parentThreadId, { split: true })}>Открыть чат плана</button>
        )}
      </div>
      {!asks || !isOpenPlan(plan) ? null : (
        <div className="go-run-answer-old" role="alert">
          <span>{close.says}</span>
          <button type="button" className={buttonClass} disabled={isBusy} onClick={() => { setAsks(false); onPress({ action: "close" }, close.done); }}>Да, закрыть</button>
          <button type="button" className={buttonClass} onClick={() => setAsks(false)}>Нет</button>
        </div>
      )}
    </>
  );
}

/** Where a big plan stands and all the owner can do with it. The chat, the main page and the side panel show this one. */
export function PlanView({ refresh, threadId, ...screen }: PlanScreen & {
  refresh(): Promise<void>;
  /** The chat this stands in, null on a page of its own. */
  threadId: string | null;
}): React.JSX.Element {
  const { plan } = screen;
  const now = useNow(isOpenPlan(plan));
  const action = useAction(plan.planId, "Не удалось изменить план");
  const { done, total } = progressOf(plan);
  const onPress = usePlanPress(action, refresh)(plan);
  const pressing = { isBusy: action.busy !== null, onPress };
  return (
    <div className="go-plan">
      <div className="go-plan-progress">
        <strong>Сделано {howFar(plan)}</strong>
        <span className="go-plan-says">{timeInWords(plan, now)}</span>
      </div>
      <ProgressBar done={done} total={total} label="Сделано частей плана" />
      {action.error === "" ? null : <p className="go-plan-error" role="alert">{action.error}</p>}
      {action.notice === "" ? null : <p className="go-plan-says" role="status">{action.notice}</p>}
      <NeededFromOwner {...screen} {...pressing} />
      <AtWork plan={plan} buttonClass={screen.buttonClass} />
      <details className="go-run-stop-remarks go-run-plan">
        <summary>Все части плана: {plan.parts.length}</summary>
        <ol>
          {plan.parts.map((part) => <li key={part.partId}><strong>{part.title}</strong> <PartMark part={part} plan={plan} /></li>)}
        </ol>
      </details>
      <PlanButtons {...screen} {...pressing} isInItsChat={threadId !== null && threadId === plan.parentThreadId} />
    </div>
  );
}
