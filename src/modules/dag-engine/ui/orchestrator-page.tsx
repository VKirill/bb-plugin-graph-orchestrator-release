import { useCallback, useEffect, useRef, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type {
  ArtifactReceiptRecord,
  ClaimLedgerRecord,
  CompiledWave,
  CompiledWaveNode,
  DagRunDetail,
  DagRunSummary,
} from "@/src/contracts/dag-schemas";
import type { OrchestratorStatus, RouteDescriptor, VkCapabilities, rpcContract } from "@/src/contracts/rpc";
import { SleepDistillerTab, WikiGraphTab } from "@/src/modules/memory-hub/ui";
import { PmWorldModelTab } from "@/src/modules/pm-room/ui";
import { SpecPlannerTab } from "@/src/modules/spec-planner/ui";
import { ExecutionPoolTab } from "@/src/modules/execution-pool/ui";
import { MergeJudgeTab } from "@/src/modules/review-gate/ui";

type VkHookKey = keyof VkCapabilities;

const VK_HOOK_KEYS: readonly VkHookKey[] = [
  "sessionPolicy",
  "requiredSessionPolicy",
  "contextContributions",
  "keyedThreadSpawn",
  "findByKey",
  "findByPluginMetadata",
  "systemNotice",
  "detachedToolCall",
  "isolatedSchedules",
  "pluginLifecycle",
  "threadInstructions",
];

const VK_HOOK_LABELS: Record<VkHookKey, string> = {
  sessionPolicy: "Session Policy",
  requiredSessionPolicy: "Required Session Policy",
  contextContributions: "Context Contributions",
  keyedThreadSpawn: "Keyed Thread Spawn",
  findByKey: "Find by Key",
  findByPluginMetadata: "Find by Plugin Metadata",
  systemNotice: "System Notice",
  detachedToolCall: "Detached Tool Call",
  isolatedSchedules: "Isolated Schedules",
  pluginLifecycle: "Plugin Lifecycle",
  threadInstructions: "Thread Instructions",
};

const ROUTE_KINDS: readonly RouteDescriptor["kind"][] = ["feature", "fix", "docs", "research"];

type OrchestratorTabId = "runs" | "pm-room" | "spec-planner" | "execution-pool" | "review-gate" | "memory" | "distiller";

const ORCHESTRATOR_TABS: readonly { id: OrchestratorTabId; label: string }[] = [
  { id: "runs", label: "Runs & Routes" },
  { id: "pm-room", label: "PM Room & Inbox" },
  { id: "spec-planner", label: "Spec & Council" },
  { id: "execution-pool", label: "Execution Pool" },
  { id: "review-gate", label: "Review & Merge" },
  { id: "memory", label: "Wiki-Graph & Memory" },
  { id: "distiller", label: "Sleep Distiller" },
];

function shortSha(sha: string | null): string {
  if (sha === null || sha === "") {
    return "none";
  }
  return sha.slice(0, 8);
}

function latestReceiptForNode(
  receipts: readonly ArtifactReceiptRecord[],
  nodeId: string,
): ArtifactReceiptRecord | null {
  let latest: ArtifactReceiptRecord | null = null;
  for (const receipt of receipts) {
    if (receipt.nodeId !== nodeId || receipt.superseded) {
      continue;
    }
    if (latest === null || receipt.createdAt >= latest.createdAt) {
      latest = receipt;
    }
  }
  return latest;
}

function nodesForWave(wave: CompiledWave, nodes: readonly CompiledWaveNode[]): CompiledWaveNode[] {
  const inWave = nodes.filter((node) => wave.nodeIds.includes(node.nodeId));
  if (inWave.length > 0) {
    return inWave;
  }
  return nodes.filter((node) => node.waveIndex === wave.waveIndex);
}

function copyText(text: string): void {
  try {
    const clipboard = navigator.clipboard;
    if (clipboard !== undefined) {
      void clipboard.writeText(text).catch(() => undefined);
    }
  } catch {
    // Clipboard is best-effort; the full SHA stays selectable in the UI.
  }
}

function ClaimBadges({ claims }: { claims: readonly ClaimLedgerRecord[] }): React.JSX.Element {
  if (claims.length === 0) {
    return <span className="go-muted">No claims</span>;
  }
  return (
    <span className="go-badge-row">
      {claims.map((claim) => (
        <span
          key={claim.id}
          className={"go-badge go-badge-claim-" + claim.effectiveClassification}
          title={claim.statement}
        >
          {claim.effectiveClassification}
          {claim.blocking ? " · blocking" : ""}
        </span>
      ))}
    </span>
  );
}

export function OrchestratorPage() {
  const rpc = useRpc<typeof rpcContract>();
  const [status, setStatus] = useState<OrchestratorStatus | null>(null);
  const [runs, setRuns] = useState<DagRunSummary[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [detail, setDetail] = useState<DagRunDetail | null>(null);
  const [error, setError] = useState<string>("");
  const [detailError, setDetailError] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(false);
  const [detailLoading, setDetailLoading] = useState<boolean>(false);
  const selectedRef = useRef<string | null>(null);
  const [activeTab, setActiveTab] = useState<OrchestratorTabId>("runs");
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const loadDetail = useCallback(
    async (runId: string) => {
      setDetailError("");
      setDetailLoading(true);
      try {
        const next = await rpc.call("getRun", { runId });
        if (next === null) {
          setDetail(null);
          setDetailError('Run "' + runId + '" was not found.');
        } else {
          setDetail(next);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : "Failed to load run detail.";
        setDetailError(message);
        console.warn("[OrchestratorPage.rpc]", { action: "getRun", message });
      } finally {
        setDetailLoading(false);
      }
    },
    [rpc],
  );

  const refresh = useCallback(async () => {
    setError("");
    setLoading(true);
    try {
      const nextStatus = await rpc.call("status", null);
      setStatus(nextStatus);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to load Graph Orchestrator status.";
      setError(message);
      console.warn("[OrchestratorPage.rpc]", { action: "status", message });
      setLoading(false);
      return;
    }
    try {
      const nextRuns = await rpc.call("listRuns", {});
      setRuns(nextRuns);
      if (nextRuns.length > 0) {
        const current = selectedRef.current;
        const stillThere = current !== null && nextRuns.some((run) => run.runId === current);
        const target = stillThere && current !== null ? current : nextRuns[0].runId;
        selectedRef.current = target;
        setSelectedRunId(target);
        await loadDetail(target);
      } else {
        selectedRef.current = null;
        setSelectedRunId(null);
        setDetail(null);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to load DAG runs.";
      setError(message);
      console.warn("[OrchestratorPage.rpc]", { action: "listRuns", message });
    } finally {
      setLoading(false);
    }
  }, [rpc, loadDetail]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleSelectRun = useCallback(
    (runId: string) => {
      selectedRef.current = runId;
      setSelectedRunId(runId);
      void loadDetail(runId);
    },
    [loadDetail],
  );

  const liveRoutes: RouteDescriptor[] = status !== null ? status.routes : [];
  const routesByKind = new Map<string, RouteDescriptor>(liveRoutes.map((route) => [route.kind, route]));
  const orderedRoutes: RouteDescriptor[] = ROUTE_KINDS.map((kind) => routesByKind.get(kind)).filter(
    (route): route is RouteDescriptor => route !== undefined,
  );
  const extraRoutes: RouteDescriptor[] = liveRoutes.filter((route) => !ROUTE_KINDS.includes(route.kind));
  const allRoutes: RouteDescriptor[] = [...orderedRoutes, ...extraRoutes];

  const selectedSummary: DagRunSummary | null =
    selectedRunId !== null ? (runs.find((run) => run.runId === selectedRunId) ?? null) : null;

  const selectTab = useCallback((tabId: OrchestratorTabId, focus: boolean) => {
    setActiveTab(tabId);
    if (focus) {
      const index = ORCHESTRATOR_TABS.findIndex((tab) => tab.id === tabId);
      tabRefs.current[index]?.focus();
    }
  }, []);

  const handleTabKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
      let nextIndex: number | null = null;
      if (event.key === "ArrowRight") {
        nextIndex = (index + 1) % ORCHESTRATOR_TABS.length;
      } else if (event.key === "ArrowLeft") {
        nextIndex = (index - 1 + ORCHESTRATOR_TABS.length) % ORCHESTRATOR_TABS.length;
      } else if (event.key === "Home") {
        nextIndex = 0;
      } else if (event.key === "End") {
        nextIndex = ORCHESTRATOR_TABS.length - 1;
      }
      if (nextIndex !== null) {
        event.preventDefault();
        selectTab(ORCHESTRATOR_TABS[nextIndex].id, true);
      }
    },
    [selectTab],
  );

  return (
    <div className="go-root">
      <header className="go-header">
        <div>
          <h1 className="go-title">Graph Orchestrator</h1>
          <p className="go-subtitle">
            Cross-project AI PM, Wiki-Graph memory, and gated 4-route wave orchestration on BB 0.52+
          </p>
        </div>
        <button
          type="button"
          className="go-btn"
          onClick={() => void refresh()}
          disabled={loading || detailLoading}
        >
          {loading ? "Refreshing…" : "Refresh"}
        </button>
      </header>

      {error !== "" ? (
        <div className="go-error" role="alert">
          {error}
        </div>
      ) : null}
      {detailError !== "" ? (
        <div className="go-error" role="alert">
          {detailError}
        </div>
      ) : null}

      <div className="go-orchestrator-tabs" role="tablist" aria-label="Graph Orchestrator sections">
        {ORCHESTRATOR_TABS.map((tab, index) => {
          const selected = tab.id === activeTab;
          return (
            <button
              key={tab.id}
              ref={(element) => {
                tabRefs.current[index] = element;
              }}
              type="button"
              role="tab"
              id={"go-orchestrator-tab-" + tab.id}
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              className={selected ? "go-seg go-seg-selected" : "go-seg"}
              onClick={() => selectTab(tab.id, false)}
              onKeyDown={(event) => handleTabKeyDown(event, index)}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      <div
        role="tabpanel"
        id="go-orchestrator-panel-runs"
        aria-labelledby="go-orchestrator-tab-runs"
        hidden={activeTab !== "runs"}
      >
      {status !== null ? (
        <section className="go-grid" aria-label="Runtime and routes">
          <div className="go-card">
            <h2 className="go-card-title">Runtime &amp; VK Capability Matrix</h2>
            <p className="go-kv">
              <span>Version:</span> <code className="go-mono">{status.pluginVersion}</code>
            </p>
            <p className="go-kv">
              <span>Mode:</span>{" "}
              <span
                className={
                  status.runtimeMode === "vk-fork-0.52"
                    ? "go-badge go-badge-runtime-vk"
                    : "go-badge go-badge-runtime-stock"
                }
              >
                {status.runtimeMode}
              </span>
            </p>
            <p className="go-kv">
              <span>Connected hosts:</span> <strong>{status.connectedHosts}</strong>
            </p>
            <p className="go-kv">
              <span>Active runs:</span> <strong>{status.activeRunCount}</strong>
            </p>
            <div className="go-matrix" aria-label="VK capability matrix">
              {VK_HOOK_KEYS.map((key) => {
                const active = status.vkCapabilities[key];
                return (
                  <div key={key} className="go-matrix-cell">
                    <span className="go-matrix-label">{VK_HOOK_LABELS[key]}</span>
                    <span
                      className={
                        active ? "go-badge go-badge-vk-active" : "go-badge go-badge-vk-fallback"
                      }
                    >
                      {active ? "VK active" : "stock fallback"}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="go-card">
            <h2 className="go-card-title">Execution Routes</h2>
            <ul className="go-route-list">
              {allRoutes.map((route) => (
                <li key={route.kind} className="go-route-item">
                  <div className="go-route-head">
                    <span className={"go-badge go-badge-route-" + route.kind}>{route.kind}</span>
                    <strong>{route.label}</strong>
                  </div>
                  <div className="go-badge-row" aria-label={route.kind + " stages"}>
                    {route.stages.map((stage) => (
                      <span key={stage} className="go-badge go-badge-stage">
                        {stage}
                      </span>
                    ))}
                  </div>
                  <div className="go-badge-row" aria-label={route.kind + " locks"}>
                    <span
                      className={
                        route.allowsCodeEdits
                          ? "go-badge go-badge-lock-allow"
                          : "go-badge go-badge-lock-deny"
                      }
                    >
                      {route.allowsCodeEdits ? "Code allowed" : "Code locked"}
                    </span>
                    <span
                      className={
                        route.allowsAnyRepoWrites
                          ? "go-badge go-badge-lock-allow"
                          : "go-badge go-badge-lock-deny"
                      }
                    >
                      {route.allowsAnyRepoWrites ? "Repo writes allowed" : "Read-only"}
                    </span>
                    <span
                      className={
                        route.requiresSpecAndTddLock
                          ? "go-badge go-badge-lock-spec"
                          : "go-badge go-badge-lock-fast"
                      }
                    >
                      {route.requiresSpecAndTddLock ? "Spec + TDD required" : "Fast path"}
                    </span>
                    <span
                      className={
                        route.canEscalateToFeature
                          ? "go-badge go-badge-lock-escalate"
                          : "go-badge go-badge-lock-top"
                      }
                    >
                      {route.canEscalateToFeature ? "Can reroute -> feature" : "Top route"}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </section>
      ) : (
        <p className="go-loading">Loading orchestrator runtime status…</p>
      )}

      <section className="go-card" aria-label="DAG runs and waves inspector">
        <h2 className="go-card-title">DAG Runs &amp; Waves Inspector</h2>
        {runs.length === 0 ? (
          <p className="go-empty">
            No DAG runs yet. Create one from the agent tools or RPC, then press Refresh.
          </p>
        ) : (
          <div className="go-runs-layout">
            <ul className="go-run-list" aria-label="DAG runs">
              {runs.map((run) => {
                const selected = run.runId === selectedRunId;
                return (
                  <li key={run.runId}>
                    <button
                      type="button"
                      className={selected ? "go-run-item go-run-item-selected" : "go-run-item"}
                      onClick={() => handleSelectRun(run.runId)}
                      aria-pressed={selected}
                    >
                      <span className="go-run-title">{run.title}</span>
                      <span className="go-run-meta">
                        <code className="go-mono">{run.runId}</code>
                      </span>
                      <span className="go-badge-row">
                        <span className={"go-badge go-badge-route-" + run.routeKind}>
                          {run.routeKind}
                        </span>
                        <span className="go-badge go-badge-project-mode">{run.projectMode}</span>
                        <span className={"go-badge go-badge-run-" + run.status}>{run.status}</span>
                      </span>
                      <span className="go-run-meta">
                        Nodes {run.closedNodeCount}/{run.nodeCount} · Contract v
                        {run.contractVersion} · {shortSha(run.contractSha)}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>

            <div className="go-run-detail">
              {detailLoading ? <p className="go-loading">Loading run detail…</p> : null}
              {detail !== null && !detailLoading ? (
                <div>
                  <div className="go-detail-head">
                    <h3 className="go-detail-title">{detail.summary.title}</h3>
                    <p className="go-kv">
                      <span>Run:</span> <code className="go-mono">{detail.summary.runId}</code>
                    </p>
                    <p className="go-kv">
                      <span>Route:</span>{" "}
                      <span className={"go-badge go-badge-route-" + detail.summary.routeKind}>
                        {detail.summary.routeKind}
                      </span>{" "}
                      <span className="go-badge go-badge-project-mode">
                        {detail.summary.projectMode}
                      </span>{" "}
                      <span className={"go-badge go-badge-run-" + detail.summary.status}>
                        {detail.summary.status}
                      </span>
                    </p>
                    <p className="go-kv">
                      <span>Contract:</span> <span>v{detail.summary.contractVersion}</span>{" "}
                      <code
                        className="go-mono go-sha"
                        title={detail.summary.contractSha ?? "no contract yet"}
                      >
                        {detail.summary.contractSha ?? "none"}
                      </code>{" "}
                      {detail.summary.contractSha !== null ? (
                        <button
                          type="button"
                          className="go-btn go-btn-small"
                          onClick={() => copyText(detail.summary.contractSha ?? "")}
                        >
                          Copy SHA
                        </button>
                      ) : null}
                    </p>
                    {selectedSummary !== null ? (
                      <p className="go-kv">
                        <span>Progress:</span>{" "}
                        <span>
                          {selectedSummary.closedNodeCount}/{selectedSummary.nodeCount} nodes closed
                        </span>
                      </p>
                    ) : null}
                  </div>

                  {detail.routeEvents.length > 0 ? (
                    <div className="go-section">
                      <h4 className="go-section-title">Reroute History</h4>
                      <ol className="go-timeline">
                        {detail.routeEvents.map((event) => (
                          <li key={event.eventId} className="go-timeline-item">
                            <span className="go-badge-row">
                              <span className={"go-badge go-badge-route-" + event.fromRoute}>
                                {event.fromRoute}
                              </span>
                              <span aria-hidden="true">→</span>
                              <span className={"go-badge go-badge-route-" + event.toRoute}>
                                {event.toRoute}
                              </span>
                            </span>
                            <span className="go-timeline-reason">{event.reason}</span>
                            <span className="go-run-meta">
                              prior SHA:{" "}
                              <code className="go-mono">{shortSha(event.priorContractSha)}</code>
                            </span>
                          </li>
                        ))}
                      </ol>
                    </div>
                  ) : null}

                  <div className="go-section">
                    <h4 className="go-section-title">Waves &amp; Pilot-First Inspector</h4>
                    {detail.waves.length === 0 ? (
                      <p className="go-empty">No waves compiled for this run yet.</p>
                    ) : (
                      detail.waves.map((wave) => {
                        const waveNodes = nodesForWave(wave, detail.nodes);
                        return (
                          <div key={wave.waveIndex} className="go-wave">
                            <div className="go-wave-head">
                              <strong>Wave {wave.waveIndex}</strong>
                              <span className={"go-badge go-badge-wave-" + wave.status}>
                                {wave.status}
                              </span>
                              <span className="go-run-meta">
                                Pilot: <code className="go-mono">{wave.pilotNodeId}</code>
                              </span>
                              <span
                                className={
                                  wave.fanoutHeld
                                    ? "go-badge go-badge-fanout-held"
                                    : "go-badge go-badge-fanout-open"
                                }
                              >
                                {wave.fanoutHeld ? "Fanout Held" : "Fanout Open"}
                              </span>
                            </div>
                            {waveNodes.length === 0 ? (
                              <p className="go-empty">No nodes assigned to this wave.</p>
                            ) : (
                              <ul className="go-node-list">
                                {waveNodes.map((node) => {
                                  const receipt = latestReceiptForNode(detail.receipts, node.nodeId);
                                  return (
                                    <li key={node.nodeId} className="go-node">
                                      <div className="go-node-head">
                                        <code className="go-mono">{node.nodeId}</code>
                                        <strong>{node.title}</strong>
                                        {node.tracer ? (
                                          <span className="go-badge go-badge-tracer">tracer</span>
                                        ) : null}
                                        <span className={"go-badge go-badge-node-" + node.status}>
                                          {node.status}
                                        </span>
                                      </div>
                                      <p className="go-kv">
                                        <span>Attempts:</span> <span>{node.attemptCount}</span>
                                      </p>
                                      <p className="go-kv">
                                        <span>Owns:</span>{" "}
                                        <span className="go-paths">
                                          {node.ownsPaths.length > 0
                                            ? node.ownsPaths.join(", ")
                                            : "—"}
                                        </span>
                                      </p>
                                      <p className="go-kv">
                                        <span>Depends on:</span>{" "}
                                        <span className="go-paths">
                                          {node.dependsOn.length > 0
                                            ? node.dependsOn.join(", ")
                                            : "—"}
                                        </span>
                                      </p>
                                      <p className="go-kv">
                                        <span>Receipt:</span>{" "}
                                        {receipt !== null ? (
                                          <span
                                            className={
                                              "go-badge go-badge-receipt-" + receipt.status
                                            }
                                          >
                                            {receipt.status}
                                          </span>
                                        ) : (
                                          <span className="go-badge go-badge-receipt-none">
                                            no receipt
                                          </span>
                                        )}
                                      </p>
                                      {receipt !== null && receipt.blockingReasons.length > 0 ? (
                                        <p className="go-kv">
                                          <span>Blocking:</span>{" "}
                                          <span className="go-blockers">
                                            {receipt.blockingReasons.join("; ")}
                                          </span>
                                        </p>
                                      ) : null}
                                      <p className="go-kv">
                                        <span>Claims:</span>{" "}
                                        <ClaimBadges
                                          claims={receipt !== null ? receipt.claims : []}
                                        />
                                      </p>
                                    </li>
                                  );
                                })}
                              </ul>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>

                  <div className="go-section">
                    <h4 className="go-section-title">Receipts Audit</h4>
                    {detail.receipts.length === 0 ? (
                      <p className="go-empty">No artifact receipts submitted yet.</p>
                    ) : (
                      <ul className="go-receipt-list">
                        {detail.receipts.map((receipt) => (
                          <li key={receipt.receiptId} className="go-receipt">
                            <div className="go-node-head">
                              <code className="go-mono">{receipt.receiptId}</code>
                              <span className={"go-badge go-badge-receipt-" + receipt.status}>
                                {receipt.status}
                              </span>
                              {receipt.superseded ? (
                                <span className="go-badge go-badge-superseded">superseded</span>
                              ) : null}
                              <span
                                className={
                                  receipt.canCloseFile
                                    ? "go-badge go-badge-lock-allow"
                                    : "go-badge go-badge-lock-deny"
                                }
                              >
                                {receipt.canCloseFile ? "can close file" : "cannot close file"}
                              </span>
                            </div>
                            <p className="go-kv">
                              <span>Node:</span>{" "}
                              <code className="go-mono">{receipt.nodeId}</code> <span>·</span>{" "}
                              <span>
                                Contract v{receipt.contractVersion} · {shortSha(receipt.contractSha)}
                              </span>
                            </p>
                            {receipt.blockingReasons.length > 0 ? (
                              <p className="go-kv">
                                <span>Blocking:</span>{" "}
                                <span className="go-blockers">
                                  {receipt.blockingReasons.join("; ")}
                                </span>
                              </p>
                            ) : null}
                            {receipt.strippedAuthorityKeys.length > 0 ? (
                              <p className="go-kv">
                                <span>Stripped authority keys:</span>{" "}
                                <span className="go-paths">
                                  {receipt.strippedAuthorityKeys.join(", ")}
                                </span>
                              </p>
                            ) : null}
                            <p className="go-kv">
                              <span>Claims:</span> <ClaimBadges claims={receipt.claims} />
                            </p>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              ) : null}
              {detail === null && !detailLoading && selectedRunId !== null ? (
                <p className="go-empty">Select a run to inspect its waves and receipts.</p>
              ) : null}
            </div>
          </div>
        )}
      </section>
      </div>

      <div
        role="tabpanel"
        id="go-orchestrator-panel-pm-room"
        aria-labelledby="go-orchestrator-tab-pm-room"
        hidden={activeTab !== "pm-room"}
      >
        {activeTab === "pm-room" ? <PmWorldModelTab /> : null}
      </div>

      <div
        role="tabpanel"
        id="go-orchestrator-panel-spec-planner"
        aria-labelledby="go-orchestrator-tab-spec-planner"
        hidden={activeTab !== "spec-planner"}
      >
        {activeTab === "spec-planner" ? <SpecPlannerTab runId={selectedRunId} onRefreshRuns={refresh} /> : null}
      </div>

      <div
        role="tabpanel"
        id="go-orchestrator-panel-execution-pool"
        aria-labelledby="go-orchestrator-tab-execution-pool"
        hidden={activeTab !== "execution-pool"}
      >
        {activeTab === "execution-pool" ? <ExecutionPoolTab runId={selectedRunId} onRefreshRuns={refresh} /> : null}
      </div>

      <div
        role="tabpanel"
        id="go-orchestrator-panel-review-gate"
        aria-labelledby="go-orchestrator-tab-review-gate"
        hidden={activeTab !== "review-gate"}
      >
        {activeTab === "review-gate" ? <MergeJudgeTab runId={selectedRunId} onRefreshRuns={refresh} /> : null}
      </div>

      <div
        role="tabpanel"
        id="go-orchestrator-panel-memory"
        aria-labelledby="go-orchestrator-tab-memory"
        hidden={activeTab !== "memory"}
      >
        {activeTab === "memory" ? <WikiGraphTab /> : null}
      </div>

      <div
        role="tabpanel"
        id="go-orchestrator-panel-distiller"
        aria-labelledby="go-orchestrator-tab-distiller"
        hidden={activeTab !== "distiller"}
      >
        {activeTab === "distiller" ? <SleepDistillerTab onRefreshRuns={refresh} /> : null}
      </div>
    </div>
  );
}
