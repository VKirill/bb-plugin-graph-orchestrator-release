import { useCallback, useId } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import {
  ModelDisplayChip,
  placeOfRun,
  resolveModelDisplay,
  ROUTE_WORDS,
  RunPlan,
  RunStop,
  STAGE_WORDS,
  stagesOfRun,
  STATUS_WORDS,
  useAction,
  useOptionalProviderCatalog,
  useRunControl,
  useTargetData,
} from "@/src/modules/pm-room/ui";
import {
  handoffGetStatusInputSchema,
  handoffGetStatusOutputSchema,
  type HandoffPipelineRecord,
  type HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import { leftOutOfRun } from "../models/set-aside";

const handoffPanelRpcContract = {
  handoffGetStatus: {
    input: handoffGetStatusInputSchema,
    output: handoffGetStatusOutputSchema,
  },
} as const;

export interface HandoffPipelinePanelProps {
  runId: string;
}

function payloadRecords(payload: unknown): readonly Record<string, unknown>[] {
  if (typeof payload !== "object" || payload === null) {
    return [];
  }
  const root = payload as Record<string, unknown>;
  const records = [root];
  for (const field of ["payload", "data"] as const) {
    const nested = root[field];
    if (typeof nested === "object" && nested !== null) {
      records.push(nested as Record<string, unknown>);
    }
  }
  return records;
}

function payloadStringField(payload: unknown, field: string): string | null {
  for (const record of payloadRecords(payload)) {
    const value = record[field];
    if (typeof value === "string" && value !== "") {
      return value;
    }
  }
  return null;
}

function isHandoffRefreshPayload(payload: unknown, runId: string): boolean {
  const type = payloadStringField(payload, "type");
  return type === "handoff.pipeline.updated" && payloadStringField(payload, "runId") === runId;
}

type RunStages = ReturnType<typeof stagesOfRun>;

const RECORD_STATUS_WORDS: Record<HandoffStageThreadRecord["status"], string> = {
  running: "работает",
  completed: "закончил",
  failed: "сломался",
  archived: "убран",
};
const VERDICT_WORDS: Record<NonNullable<HandoffStageThreadRecord["verdict"]>, string> = {
  pass: "принято",
  fail: "есть замечания",
  blocked: "остановлен",
};
const SIZE_WORDS: Record<NonNullable<HandoffPipelineRecord["routePlan"]>["size"], string> = {
  tiny: "совсем маленькая",
  normal: "обычная",
  large: "большая",
  unclear: "объём пока неясен",
};
const LANE_WORDS: Record<NonNullable<HandoffStageThreadRecord["mergeLane"]>, string> = {
  green: "можно сдавать",
  yellow: "есть сомнения",
  red: "сдавать нельзя",
};

function progressPercent(pipeline: HandoffPipelineRecord, stages: RunStages): number {
  if (pipeline.status === "completed") {
    return 100;
  }
  const place = stages.findIndex(({ stage }) => stage === placeOfRun(pipeline));
  return stages.length === 0 ? 0 : Math.round((Math.max(0, place) / stages.length) * 100);
}

function statusBadgeClass(status: HandoffPipelineRecord["status"]): string {
  const statusClass = status === "running"
    ? "running"
    : status === "completed"
      ? "completed"
      : status === "failed"
        ? "failed"
        : "stalled";
  return "go-badge go-exec-status go-exec-status-" + statusClass;
}

function threadStatusBadgeClass(status: HandoffStageThreadRecord["status"]): string {
  const statusClass = status === "archived" ? "moot" : status;
  return "go-badge go-exec-status go-exec-status-" + statusClass;
}

function formatTimestamp(timestamp: number | null): string {
  return timestamp === null ? "—" : new Date(timestamp).toLocaleString("ru-RU");
}

function StageThreadTable({ stageThreads }: { stageThreads: readonly HandoffStageThreadRecord[] }): React.JSX.Element {
  const providers = useOptionalProviderCatalog();
  return (
    <section className="go-card go-exec-section" aria-label="Чаты этапов">
      <div className="go-card-head-row">
        <div>
          <h3 className="go-section-title">Чаты этапов</h3>
          <p className="go-muted">
            Каждый агент работает в своём чате. Здесь видно, на какой он модели и чем закончил.
          </p>
        </div>
        <span className="go-badge">{stageThreads.length}</span>
      </div>
      {stageThreads.length === 0 ? (
        <p className="go-empty">Пока не запущен ни один агент.</p>
      ) : (
        <div className="go-exec-table-wrap">
          <table className="go-exec-table">
            <caption>Чаты этапов в том порядке, в котором они начались</caption>
            <thead>
              <tr>
                <th scope="col">Этап</th>
                <th scope="col">Роль</th>
                <th scope="col">Роль модели</th>
                <th scope="col">Модель</th>
                <th scope="col">Состояние</th>
                <th scope="col">Итог</th>
                <th scope="col">Закончен</th>
              </tr>
            </thead>
            <tbody>
              {stageThreads.map(thread => (
                <tr key={thread.stageThreadId}>
                  <td>
                    <div className="go-exec-cell-stack">
                      <span>{STAGE_WORDS[thread.stage]}</span>
                      <code className="go-mono go-exec-cell-subtle" title={thread.stageKey}>{thread.stageKey}</code>
                    </div>
                  </td>
                  <td><code className="go-mono">{thread.role}</code></td>
                  <td><code className="go-mono">{thread.modelRole}</code></td>
                  <td>
                    <div className="go-exec-cell-stack">
                      {(() => {
                        const entry = resolveModelDisplay(thread, providers);
                        return entry !== null ? (
                          <ModelDisplayChip entry={entry} showCount={false} />
                        ) : (
                          <span className="go-exec-cell-subtle">по умолчанию</span>
                        );
                      })()}
                    </div>
                  </td>
                  <td><span className={threadStatusBadgeClass(thread.status)}>{RECORD_STATUS_WORDS[thread.status]}</span></td>
                  <td>
                    <div className="go-exec-cell-stack">
                      <span>{thread.verdict === null ? "—" : VERDICT_WORDS[thread.verdict]}</span>
                      {thread.mergeLane !== null ? (
                        <span className="go-exec-cell-subtle">{LANE_WORDS[thread.mergeLane]}</span>
                      ) : null}
                    </div>
                  </td>
                  <td>{formatTimestamp(thread.completedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function NotDelivered({ pipeline }: { pipeline: HandoffPipelineRecord }): React.JSX.Element | null {
  const entries = leftOutOfRun(pipeline);
  if (entries.length === 0) {
    return null;
  }
  return (
    <section className="go-card go-exec-section" aria-label="Не сдано">
      <h3 className="go-section-title">Не сдано</h3>
      <ul className="go-list">
        {entries.map(entry => (
          <li key={entry.tasks.map(task => task.nodeId).join(" ")} className="go-list-item">
            <div className="go-exec-cell-stack">
              {entry.tasks.map(task => (
                <span key={task.nodeId}>
                  <code className="go-mono">{task.nodeId}</code> {task.title}
                  {entry.stuck.includes(task.nodeId) ? <span className="go-badge">застряла</span> : null}
                </span>
              ))}
              <span className="go-exec-cell-subtle">замечаний: {entry.findingCount}</span>
              <span className="go-exec-cell-subtle">
                {entry.branchName === null ? "убираем из работы" : <>ветка <code className="go-mono">{entry.branchName}</code></>}
              </span>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function HandoffPipelinePanel(props: HandoffPipelinePanelProps): React.JSX.Element {
  const { runId } = props;
  const rpc = useRpc<typeof handoffPanelRpcContract>();
  const idPrefix = useId();
  const reading = useTargetData("run", runId, () => rpc.call("handoffGetStatus", { runId }), "Не удалось узнать состояние работы");
  const { refresh, hear } = reading;
  const action = useAction(runId, "Не удалось выполнить действие");
  const press = useRunControl(action, refresh);

  const handleRealtime = useCallback(
    (payload: unknown) => {
      if (isHandoffRefreshPayload(payload, runId)) {
        hear(payload);
      }
    },
    [hear, runId],
  );
  useRealtime("graph-orchestrator", handleRealtime);

  const pipeline = reading.data?.pipeline ?? null;
  const stageThreads = reading.data?.stageThreads ?? [];
  const stages = pipeline === null ? [] : stagesOfRun(pipeline, stageThreads);
  const percent = pipeline === null ? 0 : progressPercent(pipeline, stages);

  return (
    <section className="go-execution-pool" aria-labelledby={idPrefix + "-title"}>
      <header className="go-exec-header">
        <div className="go-card-head-row">
          <div>
            <h2 id={idPrefix + "-title"} className="go-card-title">Автономная работа</h2>
            <p className="go-muted">Номер работы: <code className="go-mono">{runId}</code></p>
          </div>
          <button type="button" className="go-btn" onClick={() => void refresh()} disabled={reading.loading}>
            {reading.loading ? "Обновляем…" : "Обновить"}
          </button>
        </div>
      </header>

      {action.error !== "" ? <div className="go-error" role="alert">{action.error}</div> : null}
      {action.notice !== "" ? <div className="go-exec-notice" role="status">{action.notice}</div> : null}
      {reading.error !== "" ? <div className="go-error" role="alert">{reading.error}</div> : null}
      {reading.loading && reading.data === null ? <p className="go-loading">Узнаём состояние работы…</p> : null}
      {reading.data !== null && pipeline === null ? (
        <div className="go-card go-exec-empty-state">
          <h3 className="go-section-title">Автономной работы нет</h3>
          <p className="go-empty">По этому номеру автономная работа не запускалась.</p>
        </div>
      ) : null}

      {pipeline !== null ? (
        <>
          <section className="go-card go-exec-section" aria-label="Ход работы">
            <div className="go-card-head-row">
              <h3 className="go-section-title">{pipeline.title}</h3>
              <span className={statusBadgeClass(pipeline.status)}>{STATUS_WORDS[pipeline.status]}</span>
            </div>
            <RunStop
              pipeline={pipeline}
              stageThreads={reading.error === "" ? stageThreads : null}
              busy={action.busy !== null}
              onPress={press}
              buttonClass="go-btn go-btn-small"
              mainButtonClass="go-btn go-btn-small go-btn-primary"
            />
            <details className="go-run-stop-remarks">
              <summary>Что заказано</summary>
              <p className="go-muted">{pipeline.goal}</p>
            </details>
            <RunPlan pipeline={pipeline} stageThreads={stageThreads} />
            <div className="go-exec-summary-grid">
              <div className="go-exec-metric">
                <span className="go-exec-metric-label">Текущий этап</span>
                <strong className="go-exec-metric-value go-exec-metric-value-small">
                  {STAGE_WORDS[pipeline.stage]}
                </strong>
                <span className="go-exec-metric-hint">
                  {ROUTE_WORDS[pipeline.routeKind]}
                  {pipeline.routePlan ? " · " + SIZE_WORDS[pipeline.routePlan.size] : ""}
                </span>
              </div>
              <div className="go-exec-metric">
                <span className="go-exec-metric-label">Круги исправлений</span>
                <strong className="go-exec-metric-value">
                  {pipeline.fixRound}
                  <span className="go-exec-metric-limit"> / {pipeline.maxFixRounds}</span>
                </strong>
                <span className="go-exec-metric-hint">
                  {pipeline.coderFixAttempts !== undefined || pipeline.fixerEscalationAttempts !== undefined
                    ? `автор: ${pipeline.coderFixAttempts ?? 0}, потом другая модель: ${pipeline.fixerEscalationAttempts ?? 0}`
                    : `другая модель с круга ${pipeline.autoEscalateFailures}`}
                </span>
              </div>
              <div className="go-exec-metric">
                <span className="go-exec-metric-label">Одновременно работают</span>
                <strong className="go-exec-metric-value">{pipeline.maxParallelWorkers}</strong>
                <span className="go-exec-metric-hint">
                  {pipeline.pilotFirstRequired ? "сначала одна пробная задача" : "без пробной задачи"}
                </span>
              </div>
              <div className="go-exec-metric">
                <span className="go-exec-metric-label">Начата</span>
                <strong className="go-exec-metric-value go-exec-metric-value-small">
                  {formatTimestamp(pipeline.createdAt)}
                </strong>
                <span className="go-exec-metric-hint">обновлена {formatTimestamp(pipeline.updatedAt)}</span>
              </div>
            </div>
            <div
              aria-label={"Готово " + String(percent) + "%"}
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
              style={{
                height: 10,
                overflow: "hidden",
                border: "1px solid var(--go-exec-border)",
                borderRadius: 999,
                background: "var(--go-exec-hover)",
              }}
            >
              <div
                style={{
                  width: String(percent) + "%",
                  height: "100%",
                  background: pipeline.status === "failed" ? "var(--go-exec-danger)" : "var(--go-exec-primary)",
                  transition: "width 180ms ease-out",
                }}
              />
            </div>
            <ol
              aria-label="Этапы работы"
              style={{ display: "flex", flexWrap: "wrap", gap: 8, listStyle: "none", margin: 0, padding: 0 }}
            >
              {stages.map(({ stage, label, state: step }) => {
                const state = step === "active" || step === "blocked" ? "current" : step;
                return (
                  <li
                    key={stage}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      padding: "5px 9px",
                      border: "1px solid " + (state === "current" ? "var(--go-exec-primary)" : "var(--go-exec-border)"),
                      borderRadius: 999,
                      background: state === "done" ? "var(--go-success-bg-token)" : state === "current" ? "var(--go-info-bg-token)" : "var(--go-exec-canvas)",
                      color: state === "pending" ? "var(--go-exec-muted)" : "var(--go-exec-ink)",
                      fontSize: "0.76rem",
                    }}
                  >
                    <span
                      aria-hidden="true"
                      style={{
                        width: 7,
                        height: 7,
                        borderRadius: 999,
                        background: state === "done" ? "var(--go-ok)" : state === "current" ? "var(--go-info)" : "var(--go-exec-border)",
                      }}
                    />
                    <span>{label}</span>
                  </li>
                );
              })}
            </ol>
            {pipeline.error !== null ? (
              <div className="go-error" role="alert">{pipeline.error}</div>
            ) : null}
          </section>
          <NotDelivered pipeline={pipeline} />
          <StageThreadTable stageThreads={stageThreads} />
        </>
      ) : null}
    </section>
  );
}
