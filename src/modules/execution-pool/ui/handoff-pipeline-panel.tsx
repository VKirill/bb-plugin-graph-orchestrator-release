import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { ModelDisplayChip, resolveModelDisplay, useOptionalProviderCatalog } from "@/src/modules/pm-room/ui";
import {
  handoffGetStatusInputSchema,
  handoffGetStatusOutputSchema,
  handoffPauseOrResumeInputSchema,
  handoffPauseOrResumeOutputSchema,
  type HandoffGetStatusOutput,
  type HandoffPipelineRecord,
  type HandoffStage,
  type HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import { leftOutOfRun } from "../models/set-aside";

const handoffPanelRpcContract = {
  handoffGetStatus: {
    input: handoffGetStatusInputSchema,
    output: handoffGetStatusOutputSchema,
  },
  handoffPauseOrResume: {
    input: handoffPauseOrResumeInputSchema,
    output: handoffPauseOrResumeOutputSchema,
  },
} as const;

export interface HandoffPipelinePanelProps {
  runId: string;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message !== "" ? error.message : fallback;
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

function stageOrderForPipeline(pipeline: HandoffPipelineRecord): HandoffStage[] {
  const withResearch = pipeline.parallelResearchEnabled === true || pipeline.stage === "research_fanout";
  if (pipeline.routeKind === "feature") {
    return [
      ...(withResearch ? (["research_fanout"] as const) : []),
      "spec_architect",
      "plan_critic",
      "wave_exec",
      "stage0_verify",
      "review_fanout",
      "fixer",
      "merge_judge",
      "done",
    ];
  }
  if (pipeline.routeKind === "fix") {
    return ["wave_exec", "stage0_verify", "review_fanout", "fixer", "merge_judge", "done"];
  }
  if (pipeline.routeKind === "docs") {
    return ["wave_exec", "review_fanout", "merge_judge", "done"];
  }
  return [...(withResearch ? (["research_fanout"] as const) : []), "wave_exec", "done"];
}

function stageLabel(stage: HandoffStage): string {
  return stage.replace(/_/g, " ");
}

function progressPercent(pipeline: HandoffPipelineRecord): number {
  if (pipeline.status === "completed") {
    return 100;
  }
  if (pipeline.status === "failed") {
    return 100;
  }
  const order = stageOrderForPipeline(pipeline);
  const index = Math.max(0, order.indexOf(pipeline.stage));
  if (order.length <= 1) {
    return 0;
  }
  return Math.round((index / (order.length - 1)) * 100);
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
  return timestamp === null ? "—" : new Date(timestamp).toISOString();
}

function StageThreadTable({ stageThreads }: { stageThreads: readonly HandoffStageThreadRecord[] }): React.JSX.Element {
  const providers = useOptionalProviderCatalog();
  return (
    <section className="go-card go-exec-section" aria-label="Autonomous handoff child threads">
      <div className="go-card-head-row">
        <div>
          <h3 className="go-section-title">Child Stage Threads</h3>
          <p className="go-muted">
            Isolated BB threads spawned by the server-side handoff driver, with model routing and verdict state.
          </p>
        </div>
        <span className="go-badge">{stageThreads.length} threads</span>
      </div>
      {stageThreads.length === 0 ? (
        <p className="go-empty">No child stage threads have been spawned yet.</p>
      ) : (
        <div className="go-exec-table-wrap">
          <table className="go-exec-table">
            <caption>Autonomous handoff stage threads ordered by creation time</caption>
            <thead>
              <tr>
                <th scope="col">Stage</th>
                <th scope="col">Role</th>
                <th scope="col">Model role</th>
                <th scope="col">Provider / model</th>
                <th scope="col">Status</th>
                <th scope="col">Verdict</th>
                <th scope="col">Completed</th>
              </tr>
            </thead>
            <tbody>
              {stageThreads.map(thread => (
                <tr key={thread.stageThreadId}>
                  <td>
                    <div className="go-exec-cell-stack">
                      <span>{stageLabel(thread.stage)}</span>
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
                  <td><span className={threadStatusBadgeClass(thread.status)}>{thread.status}</span></td>
                  <td>
                    <div className="go-exec-cell-stack">
                      <span>{thread.verdict ?? "—"}</span>
                      {thread.mergeLane !== null ? (
                        <span className="go-exec-cell-subtle">{thread.mergeLane} lane</span>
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
    <section className="go-card go-exec-section" aria-label="Not delivered">
      <h3 className="go-section-title">Not delivered</h3>
      <ul className="go-list">
        {entries.map(entry => (
          <li key={entry.tasks.map(task => task.nodeId).join(" ")} className="go-list-item">
            <div className="go-exec-cell-stack">
              {entry.tasks.map(task => (
                <span key={task.nodeId}>
                  <code className="go-mono">{task.nodeId}</code> {task.title}
                  {entry.stuck.includes(task.nodeId) ? <span className="go-badge">stuck</span> : null}
                </span>
              ))}
              <span className="go-exec-cell-subtle">findings: {entry.findingCount}</span>
              <span className="go-exec-cell-subtle">
                {entry.branchName === null ? "being taken out" : <>branch <code className="go-mono">{entry.branchName}</code></>}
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
  const [status, setStatus] = useState<HandoffGetStatusOutput | null>(null);
  const [loading, setLoading] = useState(false);
  const [actionPending, setActionPending] = useState<"pause" | "resume" | "advance" | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const requestRef = useRef(0);

  const loadStatus = useCallback(
    async (options?: { silent?: boolean }) => {
      const requestId = ++requestRef.current;
      if (options?.silent !== true) {
        setLoading(true);
      }
      setError("");
      try {
        const result = await rpc.call("handoffGetStatus", { runId });
        if (requestId === requestRef.current) {
          setStatus(result);
        }
      } catch (err) {
        if (requestId === requestRef.current) {
          const message = errorMessage(err, "Failed to load autonomous handoff status.");
          setError(message);
          console.warn("[HandoffPipelinePanel.rpc]", { action: "handoffGetStatus", message });
        }
      } finally {
        if (requestId === requestRef.current) {
          setLoading(false);
        }
      }
    },
    [rpc, runId],
  );

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const handleRealtime = useCallback(
    (payload: unknown) => {
      if (isHandoffRefreshPayload(payload, runId)) {
        void loadStatus({ silent: true });
      }
    },
    [loadStatus, runId],
  );
  useRealtime("graph-orchestrator", handleRealtime);

  const runAction = useCallback(
    (action: "pause" | "resume" | "advance") => {
      setActionPending(action);
      setError("");
      setNotice("");
      void (async () => {
        try {
          const result = await rpc.call("handoffPauseOrResume", { runId, action });
          if (!result.ok) {
            setError("Handoff action failed: " + (result.message ?? result.reasonCode + "."));
          } else {
            setNotice("Handoff action completed: " + result.reasonCode + ".");
          }
          await loadStatus({ silent: true });
        } catch (err) {
          const message = errorMessage(err, "Failed to update the autonomous handoff pipeline.");
          setError(message);
          console.warn("[HandoffPipelinePanel.rpc]", { action: "handoffPauseOrResume", message });
        } finally {
          setActionPending(null);
        }
      })();
    },
    [loadStatus, rpc, runId],
  );

  const pipeline = status?.pipeline ?? null;
  const percent = pipeline === null ? 0 : progressPercent(pipeline);
  const order = pipeline === null ? [] : stageOrderForPipeline(pipeline);
  const currentStageIndex = pipeline === null ? -1 : order.indexOf(pipeline.stage);

  return (
    <section className="go-execution-pool" aria-labelledby={idPrefix + "-title"}>
      <header className="go-exec-header">
        <div className="go-card-head-row">
          <div>
            <h2 id={idPrefix + "-title"} className="go-card-title">Autonomous Handoff</h2>
            <p className="go-muted">
              Live server-driven BB thread graph for run <code className="go-mono">{runId}</code>.
            </p>
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
            <button type="button" className="go-btn" onClick={() => void loadStatus()} disabled={loading}>
              {loading ? "Refreshing…" : "Refresh"}
            </button>
            <button
              type="button"
              className="go-btn go-btn-small"
              onClick={() => runAction("pause")}
              disabled={pipeline?.status !== "running" || actionPending !== null}
            >
              {actionPending === "pause" ? "Pausing…" : "Pause"}
            </button>
            <button
              type="button"
              className="go-btn go-btn-small"
              onClick={() => runAction("resume")}
              disabled={pipeline?.status !== "paused" || actionPending !== null}
            >
              {actionPending === "resume" ? "Resuming…" : "Resume"}
            </button>
            <button
              type="button"
              className="go-btn go-btn-small"
              onClick={() => runAction("advance")}
              disabled={pipeline?.status !== "awaiting_human" || actionPending !== null}
            >
              {actionPending === "advance" ? "Advancing…" : "Advance"}
            </button>
          </div>
        </div>
      </header>

      {error !== "" ? <div className="go-error" role="alert">{error}</div> : null}
      {notice !== "" ? <div className="go-exec-notice" role="status">{notice}</div> : null}
      {loading && status === null ? <p className="go-loading">Loading autonomous handoff status…</p> : null}
      {!loading && pipeline === null && error === "" ? (
        <div className="go-card go-exec-empty-state">
          <h3 className="go-section-title">No autonomous handoff</h3>
          <p className="go-empty">No server-side handoff pipeline exists for this run yet.</p>
        </div>
      ) : null}

      {pipeline !== null ? (
        <>
          <section className="go-card go-exec-section" aria-label="Autonomous handoff pipeline progress">
            <div className="go-card-head-row">
              <div>
                <h3 className="go-section-title">{pipeline.title}</h3>
                <p className="go-muted">{pipeline.goal}</p>
              </div>
              <span className={statusBadgeClass(pipeline.status)}>{pipeline.status}</span>
            </div>
            <div className="go-exec-summary-grid">
              <div className="go-exec-metric">
                <span className="go-exec-metric-label">Current stage</span>
                <strong className="go-exec-metric-value go-exec-metric-value-small">
                  {stageLabel(pipeline.stage)}
                </strong>
                <span className="go-exec-metric-hint">
                  route {pipeline.routeKind}
                  {pipeline.routePlan ? ` · ${pipeline.routePlan.size}` : ""}
                </span>
              </div>
              <div className="go-exec-metric">
                <span className="go-exec-metric-label">Fix loop</span>
                <strong className="go-exec-metric-value">
                  {pipeline.fixRound}
                  <span className="go-exec-metric-limit"> / {pipeline.maxFixRounds}</span>
                </strong>
                <span className="go-exec-metric-hint">
                  {pipeline.coderFixAttempts !== undefined || pipeline.fixerEscalationAttempts !== undefined
                    ? `coder ${pipeline.coderFixAttempts ?? 0} -> fixer ${pipeline.fixerEscalationAttempts ?? 0}`
                    : `strong escalation at round ${pipeline.autoEscalateFailures}`}
                </span>
              </div>
              <div className="go-exec-metric">
                <span className="go-exec-metric-label">Parallel workers</span>
                <strong className="go-exec-metric-value">{pipeline.maxParallelWorkers}</strong>
                <span className="go-exec-metric-hint">
                  {pipeline.pilotFirstRequired ? "Pilot-First required" : "Pilot-First disabled"}
                </span>
              </div>
              <div className="go-exec-metric">
                <span className="go-exec-metric-label">Created</span>
                <strong className="go-exec-metric-value go-exec-metric-value-small">
                  {formatTimestamp(pipeline.createdAt)}
                </strong>
                <span className="go-exec-metric-hint">updated {formatTimestamp(pipeline.updatedAt)}</span>
              </div>
            </div>
            <div
              aria-label={"Handoff progress " + String(percent) + " percent"}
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
              aria-label="Handoff stage order"
              style={{ display: "flex", flexWrap: "wrap", gap: 8, listStyle: "none", margin: 0, padding: 0 }}
            >
              {order.map((stage, index) => {
                const state = pipeline.stage === "done" || index < currentStageIndex
                  ? "done"
                  : index === currentStageIndex
                    ? "current"
                    : "pending";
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
                    <span>{stageLabel(stage)}</span>
                  </li>
                );
              })}
            </ol>
            {pipeline.error !== null ? (
              <div className="go-error" role="alert">{pipeline.error}</div>
            ) : null}
          </section>
          <NotDelivered pipeline={pipeline} />
          <StageThreadTable stageThreads={status?.stageThreads ?? []} />
        </>
      ) : null}
    </section>
  );
}
