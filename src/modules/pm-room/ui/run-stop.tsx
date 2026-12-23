import { useCallback, useId, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { useFieldAboveKeyboard } from "./field-above-keyboard";
import { type AnswerDraft, answerDrafts, answerProblem, questionOf } from "./owner-answer";
import { controlsOf, isAttemptOfPlan, resultOfControl, type RunControl } from "./run-controls";
import { plural } from "./run-words";
import type { Action } from "./target-data";

/** The state of a run whose buttons were on the screen. */
export type SeenRun = Pick<HandoffPipelineRecord, "runId" | "updatedAt">;

/** `answer` is what the owner has typed beside the button, or "". */
export type PressControl = (seen: SeenRun, control: RunControl, answer: string) => void;

/** Sends a button of a run and keeps what came of it, also when the screen is read again right after. */
export function useRunControl(action: Action, refresh: () => Promise<void>): PressControl {
  const rpc = useRpc<typeof rpcContract>();
  const { run } = action;
  return useCallback(({ runId, updatedAt }, control, answer) => {
    void run(runId, async () => {
      const result = control.action === "release" ? await rpc.call("handoffRelease", { runId }) : await rpc.call("handoffPauseOrResume", {
        runId, action: control.action, seenUpdatedAt: updatedAt, ...(answer.trim() === "" ? {} : { answer: answer.trim() }),
      });
      // The run may stop again at once; the answer has been taken all the same.
      if (result.ok && answerDrafts.of(runId).text === answer) answerDrafts.keep(runId, null);
      return resultOfControl(control, result);
    }).then(refresh);
  }, [refresh, rpc, run]);
}

export interface RunStopProps {
  pipeline: HandoffPipelineRecord;
  /** Null while they are not known for this state of the run: they decide what a button does, so none is offered then. */
  stageThreads: readonly HandoffStageThreadRecord[] | null;
  busy: boolean;
  onPress: PressControl;
  buttonClass: string;
  mainButtonClass: string;
}

const isForAnotherQuestion = (pipeline: HandoffPipelineRecord, { text, question }: AnswerDraft): boolean =>
  text.trim() !== "" && question !== questionOf(pipeline);

/** Enough to know the question again. It is not the one to be answered. */
const beginningOf = (text: string): string => (text.length <= 160 ? text : text.slice(0, 160).trimEnd() + "…");

function OwnerAnswer({ pipeline, draft, problem, buttonClass }: {
  pipeline: HandoffPipelineRecord;
  draft: AnswerDraft;
  problem: string | null;
  buttonClass: string;
}): React.JSX.Element {
  const id = useId();
  const { runId } = pipeline;
  const isOld = isForAnotherQuestion(pipeline, draft);
  const answerWith = (text: string): void => answerDrafts.keep(runId, { text, question: questionOf(pipeline), asked: pipeline.ownerNeed ?? null });
  const field = useFieldAboveKeyboard();
  return (
    <div className="go-run-answer">
      <label htmlFor={id}>Ответ своими словами (необязательно)</label>
      <textarea
        ref={field} id={id} rows={2} value={draft.text} aria-invalid={problem !== null} aria-describedby={id + "-note"}
        // The question may change under the hands of somebody who is typing, so typing alone does not move a text to it.
        onChange={(event) => (isOld ? answerDrafts.keep(runId, { ...draft, text: event.target.value }) : answerWith(event.target.value))}
      />
      {isOld ? (
        <div className="go-run-answer-old" id={id + "-note"} role="alert">
          Это вы писали к прошлому вопросу{draft.asked === null ? "" : " «" + beginningOf(draft.asked) + "»"}. Без вашего подтверждения текст никуда не уйдёт.
          <button type="button" className={buttonClass} onClick={() => answerWith(draft.text)}>Ответить этим и на новый вопрос</button>
          <button type="button" className={buttonClass} onClick={() => answerDrafts.keep(runId, null)}>Стереть</button>
        </div>
      ) : (
        <small id={id + "-note"} role={problem === null ? undefined : "alert"}>
          {problem ?? "Он уйдёт вместе с кнопкой, которую вы нажмёте. Его прочитает агент, который продолжит работу. Ответ остаётся в истории проекта, поэтому паролей в нём быть не должно."}
        </small>
      )}
    </div>
  );
}

/** The question of a run that waits, and its buttons with what each of them does. */
export function RunStop({ pipeline, stageThreads, busy, onPress, buttonClass, mainButtonClass }: RunStopProps): React.JSX.Element | null {
  const isWaiting = pipeline.status === "awaiting_human";
  const draft = answerDrafts.useDraft(pipeline.runId);
  const answer = isWaiting && !isForAnotherQuestion(pipeline, draft) ? draft.text : "";
  const problem = answerProblem(answer);
  /** The second question of a button, and the state of the run it was asked about: a yes to that is no answer to what came since. */
  const [asked, setAsked] = useState<{ effect: RunControl["effect"]; seen: SeenRun } | null>(null);
  const { decision, controls } = controlsOf(pipeline, stageThreads ?? []);
  const releasedAt = pipeline.pullRequest?.releasedAt ?? null;
  if (pipeline.status === "failed" && isAttemptOfPlan(pipeline)) {
    return <p className="go-run-stop-says">Это была одна из попыток сделать часть большого плана. Что с этой частью сейчас, видно на карточке плана.</p>;
  }
  if (controls.length === 0) {
    return releasedAt === null ? null : <p className="go-run-stop-says">Выложено {new Date(releasedAt).toLocaleDateString("ru-RU", { day: "numeric", month: "long" })}.</p>;
  }
  const isFinished = pipeline.status === "completed";
  const isAnswered = answer.trim() !== "";
  // Somebody who has written an answer wants an agent to read it.
  const main = isAnswered ? controls.find(({ effect }) => effect !== "finish") ?? controls[0] : controls[0];
  // Nobody reads it in a closed run, so there it stays with the owner.
  const send = (control: RunControl, seen: SeenRun = pipeline): void => onPress(seen, control, control.action === "close" ? "" : answer);
  return (
    <div className={isWaiting ? "go-run-stop go-run-stop-waiting" : "go-run-stop"} role="group" aria-label="Управление работой">
      {decision === null ? null : (
        <>
          <strong className="go-run-stop-heading">{decision.heading}</strong>
          {decision.question === null ? null : <p className="go-run-stop-question">{decision.question}</p>}
          {decision.remarks.length === 0 ? null : (
            <details className="go-run-stop-remarks">
              <summary>Осталось {plural(decision.remarks.length, "замечание", "замечания", "замечаний")}</summary>
              <p className="go-run-stop-says">Их написали проверяющие для агентов, обычно по-английски. Разбираться в них вам не нужно.</p>
              <ul>{decision.remarks.map((remark) => <li key={remark}>{remark}</li>)}</ul>
            </details>
          )}
        </>
      )}
      {isWaiting ? <OwnerAnswer pipeline={pipeline} draft={draft} problem={problem} buttonClass={buttonClass} /> : null}
      {isWaiting && stageThreads === null ? <p className="go-run-stop-says">Кнопки появятся, когда станет известно, на чём стоит работа.</p> : controls.map((control) => (
        <div key={control.label} className="go-run-stop-control">
          <button
            type="button"
            className={(isWaiting || isFinished) && control === main ? mainButtonClass : buttonClass}
            disabled={busy || problem !== null}
            title={control.says}
            onClick={() => (control.asks === undefined ? send(control) : setAsked(asked?.effect === control.effect ? null : { effect: control.effect, seen: pipeline }))}
          >
            {control.label}
          </button>
          {control.asks === undefined || asked?.effect !== control.effect ? null : (
            <div className="go-run-answer-old" role="alert">
              <span>{control.asks.question}</span>
              <button type="button" className={buttonClass} disabled={busy || problem !== null} onClick={() => { setAsked(null); send(control, asked.seen); }}>{control.asks.yes}</button>
              <button type="button" className={buttonClass} onClick={() => setAsked(null)}>Нет</button>
            </div>
          )}
          {isWaiting || isFinished || pipeline.status === "failed" ? (
            <span className="go-run-stop-says">
              {control.says}
              {isAnswered && control.effect === "finish" ? " Если работа на этом закончится, ваш ответ не прочитает ни один агент." : ""}
            </span>
          ) : null}
        </div>
      ))}
    </div>
  );
}
