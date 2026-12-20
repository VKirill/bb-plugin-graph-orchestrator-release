import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type {
  AttemptStatus,
  ExecGetPoolStatusOutput,
  ExecutionAttemptRecord,
  ProviderQuarantineRecord,
  SpecDeltaProposalRecord,
} from "@/src/contracts/execution-schemas";
import type { m5RpcContract } from "@/src/contracts/rpc";
import { HandoffPipelinePanel } from "./handoff-pipeline-panel";

export interface ExecutionPoolTabProps {
  runId: string | null;
  onRefreshRuns?: () => void;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message !== "" ? error.message : fallback;
}

function formatTimestamp(timestamp: number): string {
  return timestamp === 0 ? "never" : new Date(timestamp).toISOString();
}

function formatLimitMs(durationMs: number): string {
  if (durationMs % 60000 === 0) {
    return String(durationMs / 60000) + "m";
  }
  if (durationMs % 1000 === 0) {
    return String(durationMs / 1000) + "s";
  }
  return String(durationMs) + " ms";
}

function formatCountdownMs(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(durationMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return String(hours) + "h " + String(minutes) + "m " + String(seconds) + "s";
  }
  if (minutes > 0) {
    return String(minutes) + "m " + String(seconds) + "s";
  }
  return String(seconds) + "s";
}

function formatHeartbeatAge(timestamp: number, nowMs: number): string {
  if (timestamp === 0) {
    return "never";
  }
  return formatCountdownMs(Math.max(0, nowMs - timestamp)) + " ago";
}

function shortToken(token: string): string {
  return token.slice(0, 8) + "…";
}

function shortArtifactSha(sha: string): string {
  return sha.length <= 11 ? sha : sha.slice(0, 10) + "…";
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

function payloadEventKind(payload: unknown): string | null {
  return payloadStringField(payload, "type") ??
    payloadStringField(payload, "kind") ??
    payloadStringField(payload, "event");
}

function isExecRefreshPayload(payload: unknown, runId: string): boolean {
  const kind = payloadEventKind(payload);
  if (kind === null || !kind.startsWith("exec.")) {
    return false;
  }
  return payloadStringField(payload, "runId") === runId;
}

function attemptStatusBadgeClass(status: AttemptStatus): string {
  return "go-badge go-exec-status go-exec-status-" + status;
}

function providerStateBadgeClass(state: ProviderQuarantineRecord["state"]): string {
  return "go-badge go-exec-provider-state go-exec-provider-" + state;
}

function pilotStatusBadgeClass(pool: ExecGetPoolStatusOutput): string {
  if (pool.pilotNodeId === null) {
    return "go-badge go-exec-pilot go-exec-pilot-none";
  }
  return pool.pilotClosed
    ? "go-badge go-exec-pilot go-exec-pilot-closed"
    : "go-badge go-exec-pilot go-exec-pilot-held";
}

function pilotStatusLabel(pool: ExecGetPoolStatusOutput): string {
  if (pool.pilotNodeId === null) {
    return "No Pilot Yet";
  }
  return pool.pilotClosed ? "Pilot Closed" : "Pilot Held";
}

function isHealthyActiveAttempt(attempt: ExecutionAttemptRecord): boolean {
  return attempt.status === "running" || attempt.status === "queued";
}

function proposalStatusBadgeClass(status: SpecDeltaProposalRecord["status"]): string {
  return "go-badge go-exec-proposal-status go-exec-proposal-" + status;
}

function PoolCapacitySummary({
  pool,
  watchdogRunning,
  onWatchdogTick,
}: {
  pool: ExecGetPoolStatusOutput;
  watchdogRunning: boolean;
  onWatchdogTick: () => void;
}): React.JSX.Element {
  const workersAtCap = pool.activeSeats >= pool.limits.maxConcurrentWorkers;
  const reviewAtCap = pool.activeReviewSlots >= pool.limits.maxActiveReviewSlots;
  return (
    <section className="go-card go-exec-section" aria-label="Pool capacity and pilot-first summary">
      <div className="go-card-head-row">
        <div>
          <h3 className="go-section-title">Pool Capacity &amp; Pilot-First</h3>
          <p className="go-muted">
            Scheduler seats, review-slot throttle, and watchdog safety limits for this run.
          </p>
        </div>
        <button
          type="button"
          className="go-btn go-btn-small"
          onClick={onWatchdogTick}
          disabled={watchdogRunning}
        >
          {watchdogRunning ? "Running Watchdog…" : "Watchdog Tick"}
        </button>
      </div>
      <div className="go-exec-summary-grid">
        <div className={workersAtCap ? "go-exec-metric go-exec-metric-capped" : "go-exec-metric"}>
          <span className="go-exec-metric-label">Worker seats</span>
          <strong className="go-exec-metric-value">
            {pool.activeSeats}
            <span className="go-exec-metric-limit"> / {pool.limits.maxConcurrentWorkers}</span>
          </strong>
          <span className="go-exec-metric-hint">
            {workersAtCap ? "worker cap reached" : "worker capacity open"}
          </span>
        </div>
        <div className={reviewAtCap ? "go-exec-metric go-exec-metric-capped" : "go-exec-metric"}>
          <span className="go-exec-metric-label">Active review slots</span>
          <strong className="go-exec-metric-value">
            {pool.activeReviewSlots}
            <span className="go-exec-metric-limit"> / {pool.limits.maxActiveReviewSlots}</span>
          </strong>
          {reviewAtCap ? (
            <span className="go-badge go-exec-throttle-busy">busy throttle</span>
          ) : (
            <span className="go-exec-metric-hint">review slots open</span>
          )}
        </div>
        <div className="go-exec-metric">
          <span className="go-exec-metric-label">Pilot-first barrier</span>
          <span className={pilotStatusBadgeClass(pool)}>{pilotStatusLabel(pool)}</span>
          {pool.pilotNodeId !== null ? (
            <code className="go-mono go-exec-metric-code" title={pool.pilotNodeId}>
              {pool.pilotNodeId}
            </code>
          ) : (
            <span className="go-exec-metric-hint">waiting for pilot dispatch</span>
          )}
        </div>
        <div className="go-exec-metric">
          <span className="go-exec-metric-label">Watchdog limits</span>
          <strong className="go-exec-metric-value go-exec-metric-value-small">
            stall {formatLimitMs(pool.limits.stallTimeoutMs)} · quarantine {formatLimitMs(pool.limits.providerQuarantineMs)}
          </strong>
          <span className="go-exec-metric-hint">90s stall detection · 15m provider quarantine envelope</span>
        </div>
      </div>
    </section>
  );
}

function ExecutionAttemptsPanel({
  attempts,
  nowMs,
}: {
  attempts: readonly ExecutionAttemptRecord[];
  nowMs: number;
}): React.JSX.Element {
  return (
    <section className="go-card go-exec-section" aria-label="Execution attempts">
      <div className="go-card-head-row">
        <div>
          <h3 className="go-section-title">Execution Attempts</h3>
          <p className="go-muted">
            Fencing-token leases, pilot markers, provider routing, heartbeat freshness, and termination evidence.
          </p>
        </div>
        <span className="go-badge">{attempts.length} attempts</span>
      </div>
      {attempts.length === 0 ? (
        <p className="go-empty">No execution attempts have been dispatched for this run yet.</p>
      ) : (
        <div className="go-exec-table-wrap">
          <table className="go-exec-table">
            <caption>Execution attempts ordered by the pool ledger</caption>
            <thead>
              <tr>
                <th scope="col">Node</th>
                <th scope="col">Wave</th>
                <th scope="col">Attempt</th>
                <th scope="col">Fencing token</th>
                <th scope="col">Provider / model</th>
                <th scope="col">Status</th>
                <th scope="col">Heartbeat</th>
                <th scope="col">Termination</th>
              </tr>
            </thead>
            <tbody>
              {attempts.map((attempt) => (
                <tr
                  key={attempt.attemptId}
                  className={attempt.status === "quarantined_taint" ? "go-exec-row-tainted" : undefined}
                >
                  <td>
                    <code className="go-mono" title={attempt.nodeId}>{attempt.nodeId}</code>
                    {attempt.isPilot ? <span className="go-badge go-exec-pilot-badge">pilot</span> : null}
                  </td>
                  <td>{attempt.waveIndex}</td>
                  <td>#{attempt.attemptNumber}</td>
                  <td>
                    <code className="go-mono" title="Only the first 8 characters are shown">
                      {shortToken(attempt.fencingToken)}
                    </code>
                  </td>
                  <td>
                    <div className="go-exec-cell-stack">
                      <code className="go-mono">{attempt.providerGroup}</code>
                      <span className="go-exec-cell-subtle">{attempt.modelId}</span>
                    </div>
                  </td>
                  <td>
                    <span className={attemptStatusBadgeClass(attempt.status)}>{attempt.status}</span>
                  </td>
                  <td>
                    <div className="go-exec-cell-stack">
                      <span>{formatHeartbeatAge(attempt.lastHeartbeatAt, nowMs)}</span>
                      <span className="go-exec-cell-subtle">{formatTimestamp(attempt.lastHeartbeatAt)}</span>
                    </div>
                  </td>
                  <td>{attempt.terminationReason ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function ProviderHealthPanel({
  providers,
  nowMs,
}: {
  providers: readonly ProviderQuarantineRecord[];
  nowMs: number;
}): React.JSX.Element {
  return (
    <section className="go-card go-exec-section" aria-label="Provider quarantine and AsymmetricUCB health">
      <div className="go-card-head-row">
        <div>
          <h3 className="go-section-title">Provider Quarantine &amp; AsymmetricUCB Health</h3>
          <p className="go-muted">
            Reliability evidence and quarantine countdowns feed reliability-weighted provider failover.
          </p>
        </div>
        <span className="go-badge">{providers.length} provider groups</span>
      </div>
      {providers.length === 0 ? (
        <p className="go-empty">No provider groups have reported execution evidence yet.</p>
      ) : (
        <div className="go-exec-table-wrap">
          <table className="go-exec-table">
            <caption>Provider-group health and quarantine state</caption>
            <thead>
              <tr>
                <th scope="col">Provider group</th>
                <th scope="col">State</th>
                <th scope="col">Delivered / failed</th>
                <th scope="col">Failure reason</th>
                <th scope="col">Quarantine</th>
              </tr>
            </thead>
            <tbody>
              {providers.map((provider) => {
                const remainingMs = provider.quarantinedUntil === null
                  ? null
                  : provider.quarantinedUntil - nowMs;
                return (
                  <tr key={provider.providerGroup}>
                    <td><code className="go-mono">{provider.providerGroup}</code></td>
                    <td>
                      <span className={providerStateBadgeClass(provider.state)}>{provider.state}</span>
                    </td>
                    <td>
                      <span className="go-exec-health-count">{provider.recentDelivered}</span>
                      <span aria-hidden="true"> / </span>
                      <span className="go-exec-health-count go-exec-health-failed">{provider.recentFailed}</span>
                    </td>
                    <td>{provider.failureReason ?? "—"}</td>
                    <td>
                      {provider.quarantinedUntil === null ? (
                        "—"
                      ) : (
                        <div className="go-exec-cell-stack">
                          <span>
                            {remainingMs !== null && remainingMs > 0
                              ? formatCountdownMs(remainingMs) + " remaining"
                              : "expired"}
                          </span>
                          <span className="go-exec-cell-subtle">
                            until {formatTimestamp(provider.quarantinedUntil)}
                          </span>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function AirlockPanel({
  pool,
}: {
  pool: ExecGetPoolStatusOutput;
}): React.JSX.Element {
  const quarantinedAttempts = pool.attempts.filter(attempt => attempt.status === "quarantined_taint");
  const healthyActiveAttempts = pool.attempts.filter(isHealthyActiveAttempt);
  const quarantinedNodeIds = new Set(quarantinedAttempts.map(attempt => attempt.nodeId));
  return (
    <section className="go-card go-exec-section" aria-label="Airlock provenance and selective containment">
      <div className="go-card-head-row">
        <div>
          <h3 className="go-section-title">Airlock Provenance &amp; Selective Containment</h3>
          <p className="go-muted">
            Artifact-consumption edges show provenance while tainted attempts stay separated from healthy active slices.
          </p>
        </div>
        <span className="go-badge">{pool.artifactEdges.length} provenance edges</span>
      </div>
      <div className="go-exec-airlock-grid">
        <div className="go-exec-airlock-provenance">
          <h4 className="go-section-title">node_artifact_consumes edges</h4>
          {pool.artifactEdges.length === 0 ? (
            <p className="go-empty">No artifact provenance edges have been recorded.</p>
          ) : (
            <ul className="go-exec-edge-list">
              {pool.artifactEdges.map((edge) => {
                const taintedEdge = quarantinedNodeIds.has(edge.producerNodeId) ||
                  quarantinedNodeIds.has(edge.consumerNodeId);
                return (
                  <li
                    key={edge.edgeId}
                    className={taintedEdge ? "go-exec-edge go-exec-edge-tainted" : "go-exec-edge"}
                  >
                    <span className="go-exec-edge-route">
                      <code className="go-mono" title={edge.producerNodeId}>{edge.producerNodeId}</code>
                      <span aria-hidden="true">→</span>
                      <code className="go-mono" title={edge.consumerNodeId}>{edge.consumerNodeId}</code>
                    </span>
                    <code className="go-mono go-exec-edge-sha" title={edge.artifactSha}>
                      {shortArtifactSha(edge.artifactSha)}
                    </code>
                    {taintedEdge ? <span className="go-badge go-exec-status-quarantined_taint">tainted</span> : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <div className="go-exec-containment-grid">
          <div className="go-exec-containment-lane go-exec-containment-quarantined">
            <h4 className="go-section-title">Quarantined taint</h4>
            {quarantinedAttempts.length === 0 ? (
              <p className="go-empty">No attempts are currently quarantined by Airlock.</p>
            ) : (
              <ul className="go-exec-slice-list">
                {quarantinedAttempts.map(attempt => (
                  <li key={attempt.attemptId} className="go-exec-slice">
                    <code className="go-mono">{attempt.nodeId}</code>
                    <span className="go-exec-cell-subtle">
                      attempt #{attempt.attemptNumber} · {attempt.providerGroup}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="go-exec-containment-lane go-exec-containment-preserved">
            <h4 className="go-section-title">Preserved healthy active slices</h4>
            {healthyActiveAttempts.length === 0 ? (
              <p className="go-empty">No healthy queued or running slices are active.</p>
            ) : (
              <ul className="go-exec-slice-list">
                {healthyActiveAttempts.map(attempt => (
                  <li key={attempt.attemptId} className="go-exec-slice">
                    <code className="go-mono">{attempt.nodeId}</code>
                    <span className={attemptStatusBadgeClass(attempt.status)}>{attempt.status}</span>
                    <span className="go-exec-cell-subtle">
                      attempt #{attempt.attemptNumber} · {attempt.providerGroup}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

function SpecDeltaInbox({
  specDeltas,
  resolvingProposalId,
  onResolve,
}: {
  specDeltas: readonly SpecDeltaProposalRecord[];
  resolvingProposalId: string | null;
  onResolve: (proposal: SpecDeltaProposalRecord, status: "accepted_recompiled" | "rejected") => void;
}): React.JSX.Element {
  const orderedDeltas = [...specDeltas].sort((left, right) => {
    const leftPending = left.status === "pending" ? 0 : 1;
    const rightPending = right.status === "pending" ? 0 : 1;
    if (leftPending !== rightPending) {
      return leftPending - rightPending;
    }
    return right.createdAt - left.createdAt;
  });
  const pendingCount = specDeltas.filter(delta => delta.status === "pending").length;
  return (
    <section className="go-card go-exec-section" aria-label="Pending spec delta proposal inbox">
      <div className="go-card-head-row">
        <div>
          <h3 className="go-section-title">SPEC_DELTA_PROPOSAL Inbox</h3>
          <p className="go-muted">
            Worker-proposed living-spec changes wait here for PM-room acceptance or rejection.
          </p>
        </div>
        <span className="go-badge">{pendingCount} pending</span>
      </div>
      {orderedDeltas.length === 0 ? (
        <p className="go-empty">No spec delta proposals have been submitted for this run.</p>
      ) : (
        <ul className="go-exec-proposal-list">
          {orderedDeltas.map((proposal) => {
            const pending = proposal.status === "pending";
            const resolving = resolvingProposalId === proposal.proposalId;
            return (
              <li key={proposal.proposalId} className="go-exec-proposal">
                <div className="go-exec-proposal-head">
                  <code className="go-mono" title={proposal.proposalId}>{proposal.proposalId}</code>
                  <span className="go-badge go-exec-delta-kind">{proposal.deltaKind}</span>
                  <span className={proposalStatusBadgeClass(proposal.status)}>{proposal.status}</span>
                </div>
                <p className="go-kv">
                  <span>Node:</span> <code className="go-mono">{proposal.nodeId}</code>
                </p>
                <p className="go-exec-proposal-rationale">{proposal.rationale}</p>
                <p className="go-kv">
                  <span>Resolved by:</span>{" "}
                  <span>{proposal.resolvedBy ?? "—"}</span>
                  {proposal.resolvedAt !== null ? (
                    <span className="go-exec-cell-subtle"> · {formatTimestamp(proposal.resolvedAt)}</span>
                  ) : null}
                </p>
                {pending ? (
                  <div className="go-exec-proposal-actions">
                    <button
                      type="button"
                      className="go-btn go-btn-small go-exec-accept"
                      disabled={resolvingProposalId !== null}
                      onClick={() => onResolve(proposal, "accepted_recompiled")}
                    >
                      {resolving ? "Accepting…" : "Accept (PM)"}
                    </button>
                    <button
                      type="button"
                      className="go-btn go-btn-small go-exec-reject"
                      disabled={resolvingProposalId !== null}
                      onClick={() => onResolve(proposal, "rejected")}
                    >
                      {resolving ? "Rejecting…" : "Reject (PM)"}
                    </button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function ExecutionPoolTab(props: ExecutionPoolTabProps): React.JSX.Element {
  const { runId, onRefreshRuns } = props;
  const rpc = useRpc<typeof m5RpcContract>();
  const idPrefix = useId();
  const [pool, setPool] = useState<ExecGetPoolStatusOutput | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [watchdogRunning, setWatchdogRunning] = useState(false);
  const [resolvingProposalId, setResolvingProposalId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const requestRef = useRef(0);

  const loadPoolStatus = useCallback(
    async (options?: { silent?: boolean }) => {
      const requestId = ++requestRef.current;
      if (runId === null) {
        setPool(null);
        setError("");
        setNotice("");
        setLoading(false);
        return;
      }
      if (options?.silent !== true) {
        setPool(null);
        setLoading(true);
      }
      setError("");
      try {
        const result = await rpc.call("execGetPoolStatus", { runId });
        if (requestId === requestRef.current) {
          setPool(result);
        }
      } catch (err) {
        if (requestId === requestRef.current) {
          const message = errorMessage(err, "Failed to load execution pool status.");
          setError(message);
          console.warn("[ExecutionPoolTab.rpc]", { action: "execGetPoolStatus", message });
        }
      } finally {
        if (requestId === requestRef.current) {
          setLoading(false);
        }
      }
    },
    [runId, rpc],
  );

  useEffect(() => {
    void loadPoolStatus();
  }, [loadPoolStatus]);

  useEffect(() => {
    const interval = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(interval);
  }, []);

  const handleRealtime = useCallback(
    (payload: unknown) => {
      if (runId !== null && isExecRefreshPayload(payload, runId)) {
        void loadPoolStatus({ silent: true });
      }
    },
    [loadPoolStatus, runId],
  );
  useRealtime("graph-orchestrator", handleRealtime);

  const handleRefresh = useCallback(() => {
    void loadPoolStatus();
    onRefreshRuns?.();
  }, [loadPoolStatus, onRefreshRuns]);

  const handleWatchdogTick = useCallback(() => {
    if (runId === null) {
      return;
    }
    setWatchdogRunning(true);
    setError("");
    setNotice("");
    void (async () => {
      try {
        const result = await rpc.call("execWatchdogTick", { runId });
        const parts = ["evaluated " + String(result.evaluatedCount)];
        if (result.quarantinedProviders.length > 0) {
          parts.push("quarantined " + result.quarantinedProviders.join(", "));
        }
        if (result.promotedProbingGroups.length > 0) {
          parts.push("probing " + result.promotedProbingGroups.join(", "));
        }
        setNotice("Watchdog tick: " + parts.join(" · ") + ".");
        await loadPoolStatus({ silent: true });
      } catch (err) {
        const message = errorMessage(err, "Failed to run the execution watchdog tick.");
        setError(message);
        console.warn("[ExecutionPoolTab.rpc]", { action: "execWatchdogTick", message });
      } finally {
        setWatchdogRunning(false);
      }
    })();
  }, [loadPoolStatus, rpc, runId]);

  const handleResolveSpecDelta = useCallback(
    (proposal: SpecDeltaProposalRecord, status: "accepted_recompiled" | "rejected") => {
      setResolvingProposalId(proposal.proposalId);
      setError("");
      setNotice("");
      void (async () => {
        try {
          const result = await rpc.call("execResolveSpecDelta", {
            proposalId: proposal.proposalId,
            status,
            resolverRole: "pm_room",
            resolvedBy: "pm-ui",
          });
          if (!result.ok) {
            setError("Spec delta resolution failed: " + result.reasonCode + ".");
          } else {
            setNotice(
              status === "accepted_recompiled"
                ? "Spec delta accepted and marked for recompilation."
                : "Spec delta rejected.",
            );
          }
          await loadPoolStatus({ silent: true });
        } catch (err) {
          const message = errorMessage(err, "Failed to resolve the spec delta proposal.");
          setError(message);
          console.warn("[ExecutionPoolTab.rpc]", { action: "execResolveSpecDelta", message });
        } finally {
          setResolvingProposalId(null);
        }
      })();
    },
    [loadPoolStatus, rpc],
  );

  return (
    <section className="go-execution-pool" aria-labelledby={idPrefix + "-title"}>
      <header className="go-exec-header">
        <div className="go-card-head-row">
          <div>
            <h2 id={idPrefix + "-title"} className="go-card-title">
              Execution Pool &amp; Airlock
            </h2>
            <p className="go-muted">
              Inspect worker capacity, fencing-token attempts, provider failover health, selective taint containment,
              and living-spec delta proposals.
            </p>
          </div>
          <button type="button" className="go-btn" onClick={handleRefresh} disabled={loading}>
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </header>

      {runId === null ? (
        <div className="go-card go-exec-empty-state">
          <h3 className="go-section-title">No run selected</h3>
          <p className="go-empty">
            Select a run in the Runs &amp; Routes tab to inspect its execution pool, provider health, Airlock
            containment, and pending spec deltas.
          </p>
        </div>
      ) : (
        <>
          {error !== "" ? (
            <div className="go-error" role="alert">
              {error}
            </div>
          ) : null}
          {notice !== "" ? (
            <div className="go-exec-notice" role="status">
              {notice}
            </div>
          ) : null}
          {loading ? <p className="go-loading">Loading execution pool status…</p> : null}
          <HandoffPipelinePanel runId={runId} />
          {!loading && pool === null && error === "" ? (
            <p className="go-empty">No execution pool status is available for this run.</p>
          ) : null}
          {pool !== null ? (
            <>
              <PoolCapacitySummary
                pool={pool}
                watchdogRunning={watchdogRunning}
                onWatchdogTick={handleWatchdogTick}
              />
              <ExecutionAttemptsPanel attempts={pool.attempts} nowMs={nowMs} />
              <ProviderHealthPanel providers={pool.providers} nowMs={nowMs} />
              <AirlockPanel pool={pool} />
              <SpecDeltaInbox
                specDeltas={pool.specDeltas}
                resolvingProposalId={resolvingProposalId}
                onResolve={handleResolveSpecDelta}
              />
            </>
          ) : null}
        </>
      )}
    </section>
  );
}
