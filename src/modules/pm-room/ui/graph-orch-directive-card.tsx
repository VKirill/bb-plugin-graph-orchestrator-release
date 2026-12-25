import { useCallback, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { PluginMessageDirectiveProps } from "@get-bb/plugin-sdk/app";
import { z } from "zod";
import type { rpcContract } from "@/src/contracts/rpc";
import type { V2GetRunOutput, V2RunRecord, V2RunStage, V2StageRecord } from "@/src/contracts/v2-schemas";
import { controlsOf, resultOfControl, type V2RunControl } from "./run-controls";
import { stateWordsOf } from "./run-words";
import { useAction, useTargetData } from "./target-data";
import { lengthInWords, useNow } from "./time";

const directiveAttributesSchema = z.object({
  run: z.string().min(1).optional(),
});

const FOUR_STEPS: readonly { id: string; label: string; stages: readonly V2RunStage[] }[] = [
  { id: "plan", label: "1. План", stages: ["plan_slices"] },
  { id: "code", label: "2. Код и тесты", stages: ["code_slices", "stage0_verify"] },
  { id: "review", label: "3. Проверка", stages: ["review_change"] },
  { id: "deliver", label: "4. Доставка", stages: ["deliver_run"] },
];

type StepState = "done" | "active" | "pending" | "blocked";

function stepIndexOf(stage: V2RunStage): number {
  return FOUR_STEPS.findIndex((step) => step.stages.includes(stage));
}

function stepStateOf(run: V2RunRecord, index: number): StepState {
  if (run.status === "completed") return "done";
  const current = stepIndexOf(run.stage);
  if (index < current) return "done";
  if (index > current) return "pending";
  return run.status === "awaiting_human" || run.status === "failed" ? "blocked" : "active";
}

export function V2RunCardView({ runId }: { runId: string }): React.JSX.Element {
  const rpc = useRpc<typeof rpcContract>();
  const reading = useTargetData<V2GetRunOutput>(
    "v2-run",
    runId,
    () => rpc.call("v2GetRun", { runId }),
    "Не удалось загрузить состояние запуска",
  );
  const action = useAction(runId, "Не удалось выполнить действие");
  const [answer, setAnswer] = useState("");
  const [confirmAction, setConfirmAction] = useState<V2RunControl | null>(null);
  const { hear, refresh } = reading;

  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    const rec = (payload ?? {}) as { type?: unknown; runId?: unknown };
    if (typeof rec.type === "string" && rec.type.startsWith("v2.") && (rec.runId === undefined || rec.runId === runId)) {
      hear(payload);
    }
  }, [hear, runId]));

  const isActive = reading.data?.kind === "v2" && reading.data.run.status === "running";
  const now = useNow(isActive);

  if (reading.loading && reading.data === null) {
    return <div className="go-card go-directive-card"><p className="go-muted">Загружаем запуск…</p></div>;
  }
  if (reading.error !== "" && reading.data === null) {
    return (
      <div className="go-card go-directive-card" role="alert">
        <p className="go-inline-error">{reading.error}</p>
        <button type="button" className="go-btn" onClick={() => void refresh()}>Обновить</button>
      </div>
    );
  }
  if (reading.data === null) {
    return <div className="go-card go-directive-card"><p className="go-muted">Запуск не найден.</p></div>;
  }
  if (reading.data.kind === "legacy_v1") {
    return (
      <div className="go-card go-directive-card go-directive-legacy" data-legacy-v1="true">
        <strong className="go-directive-title">Запуск прошлой версии — архив</strong>
        <p className="go-muted">Запуск <code className="go-mono">{reading.data.runId}</code> выполнен в версии 1.x и доступен только как архивная запись.</p>
      </div>
    );
  }

  const { run, stages }: { run: V2RunRecord; stages: V2StageRecord[] } = reading.data;
  const elapsed = lengthInWords((run.completedAt ?? now) - run.createdAt);
  const { decision, controls } = controlsOf(run);
  const completedSlices = run.status === "completed" || run.stage === "review_change" || run.stage === "deliver_run"
    ? run.slices.length
    : Math.min(run.currentSliceIndex, run.slices.length);

  const executeControl = (control: V2RunControl): void => {
    setConfirmAction(null);
    void action.run(control.action, async () => {
      const response = control.action === "release"
        ? await rpc.call("v2ReleaseRun", { runId: run.runId })
        : await rpc.call("v2ControlRun", {
            runId: run.runId,
            action: control.action,
            seenUpdatedAt: run.updatedAt,
            ...(control.action === "continue" && answer.trim() !== "" ? { answer: answer.trim() } : {}),
          });
      if (response.ok) {
        setAnswer("");
        void refresh();
      }
      return resultOfControl(control, response);
    });
  };

  return (
    <div className="go-card go-directive-card" data-run-id={run.runId} data-run-status={run.status}>
      <div className="go-directive-head">
        <div>
          <strong className="go-directive-title">{run.title}</strong>
          <div className="go-directive-meta">
            <span className={"go-runs-status go-runs-status-" + run.status}>{stateWordsOf(run)}</span>
            {elapsed === "" ? null : <span className="go-muted"> · {elapsed}</span>}
            {run.slices.length > 0 ? (
              <span className="go-muted"> · кусков: {completedSlices}/{run.slices.length}</span>
            ) : null}
            {run.reviewRound > 0 ? <span className="go-muted"> · проверка: круг {run.reviewRound}/2</span> : null}
          </div>
        </div>
      </div>

      <ol className="go-v2-steps" aria-label="Этапы выполнения">
        {FOUR_STEPS.map((step, index) => {
          const state = stepStateOf(run, index);
          return (
            <li key={step.id} className={"go-v2-step go-v2-step-" + state} data-step-state={state}>
              {step.label}
            </li>
          );
        })}
      </ol>

      {decision === null ? null : (
        <div className="go-directive-decision" role="region" aria-label={decision.heading}>
          <strong>{decision.heading}</strong>
          {decision.question === null ? null : <p>{decision.question}</p>}
          {decision.blockers.length === 0 ? null : (
            <ul>
              {decision.blockers.map((item, idx) => <li key={idx}>{item}</li>)}
            </ul>
          )}
          <textarea
            className="go-input"
            rows={2}
            placeholder="Комментарий или ответ для следующего шага (необязательно)…"
            value={answer}
            disabled={action.busy !== null}
            onChange={(event) => setAnswer(event.target.value)}
          />
        </div>
      )}

      {run.status === "completed" && run.data.lesson !== null ? (
        <div className="go-directive-lesson">
          <strong>Урок:</strong> {run.data.lesson}
        </div>
      ) : null}

      {run.delivery?.prUrl ? (
        <p className="go-muted">
          PR: <a href={run.delivery.prUrl} target="_blank" rel="noreferrer">{run.delivery.prUrl}</a>
        </p>
      ) : null}

      {stages.length > 0 ? (
        <details className="go-directive-stages">
          <summary>Шаги ({stages.length})</summary>
          <ul>
            {stages.map((st) => (
              <li key={st.stageKey}>
                <code className="go-mono">{st.stageKey}</code> · {st.status}
                {st.verdict ? " · " + st.verdict : ""}
                {st.model ? " · " + st.model : ""}
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      {controls.length === 0 ? null : confirmAction !== null && confirmAction.asks !== undefined ? (
        <div className="go-sidebar-question" role="group" aria-label={confirmAction.asks.question}>
          <p>{confirmAction.asks.question}</p>
          <div className="go-sidebar-actions-row">
            <button type="button" className="go-btn go-btn-primary" disabled={action.busy !== null} onClick={() => executeControl(confirmAction)}>
              {confirmAction.asks.yes}
            </button>
            <button type="button" className="go-btn" onClick={() => setConfirmAction(null)}>Отмена</button>
          </div>
        </div>
      ) : (
        <div className="go-sidebar-actions-row">
          {controls.map((control, idx) => (
            <button
              key={control.action}
              type="button"
              className={idx === 0 ? "go-btn go-btn-primary" : "go-btn"}
              title={control.says}
              disabled={action.busy !== null}
              onClick={() => (control.asks === undefined ? executeControl(control) : setConfirmAction(control))}
            >
              {control.label}
            </button>
          ))}
        </div>
      )}

      {action.error !== "" ? <p className="go-inline-error" role="alert">{action.error}</p> : null}
      {action.notice !== "" ? <p className="go-sidebar-notice" role="status">{action.notice}</p> : null}
    </div>
  );
}

export function GraphOrchDirectiveCard(props: PluginMessageDirectiveProps): React.JSX.Element {
  const parsed = directiveAttributesSchema.safeParse(props.attributes);
  const runId = parsed.success ? parsed.data.run : undefined;
  if (runId === undefined) {
    return (
      <div className="go-card go-directive-card">
        <p className="go-muted">Карточка запуска без идентификатора.</p>
      </div>
    );
  }
  return <V2RunCardView runId={runId} />;
}
