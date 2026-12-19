import { useCallback, useEffect, useRef, useState } from "react";
import { useBbContext, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type {
  DiscoveryBriefRecord,
  GroundingReport,
  WorldModelSnapshot,
} from "@/src/contracts/pm-schemas";
import type { rpcContract } from "@/src/contracts/rpc";

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message !== "" ? error.message : fallback;
}

function isPmRefreshPayload(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null) {
    return false;
  }
  const kind = (payload as { kind?: unknown }).kind;
  return kind === "brief-updated" || kind === "g1-approved";
}

function formatTimestamp(timestamp: number): string {
  return timestamp === 0 ? "never" : new Date(timestamp).toISOString();
}

export function PmWorldModelTab(): React.JSX.Element {
  const rpc = useRpc<typeof rpcContract>();
  const context = useBbContext();
  const [projectId, setProjectId] = useState(context.projectId ?? "");
  const [workspaceRoot, setWorkspaceRoot] = useState("");
  const [hostId, setHostId] = useState("");
  const [briefs, setBriefs] = useState<DiscoveryBriefRecord[]>([]);
  const [briefsLoading, setBriefsLoading] = useState(false);
  const [briefsError, setBriefsError] = useState("");
  const [approvingBriefId, setApprovingBriefId] = useState<string | null>(null);
  const [worldModel, setWorldModel] = useState<WorldModelSnapshot | null>(null);
  const [worldLoading, setWorldLoading] = useState(false);
  const [worldError, setWorldError] = useState("");
  const [grounding, setGrounding] = useState<GroundingReport | null>(null);
  const [groundingLoading, setGroundingLoading] = useState(false);
  const [notice, setNotice] = useState("");
  const projectTouchedRef = useRef(false);

  useEffect(() => {
    if (!projectTouchedRef.current && context.projectId !== null && projectId.trim() === "") {
      setProjectId(context.projectId);
    }
  }, [context.projectId, projectId]);

  const refreshBriefs = useCallback(async () => {
    setBriefsLoading(true);
    setBriefsError("");
    try {
      const trimmedProjectId = projectId.trim();
      const loaded = await rpc.call("pmListDiscoveryBriefs", {
        status: "awaiting_approval",
        ...(trimmedProjectId === "" ? {} : { projectId: trimmedProjectId }),
      });
      setBriefs(loaded);
    } catch (err) {
      const message = errorMessage(err, "Failed to load discovery briefs awaiting G1 approval.");
      setBriefsError(message);
      console.warn("[PmWorldModelTab.rpc]", { action: "pmListDiscoveryBriefs", message });
    } finally {
      setBriefsLoading(false);
    }
  }, [projectId, rpc]);

  const refreshWorldModel = useCallback(async () => {
    const trimmedProjectId = projectId.trim();
    if (trimmedProjectId === "") {
      setWorldModel(null);
      return;
    }
    setWorldLoading(true);
    setWorldError("");
    try {
      const loaded = await rpc.call("pmGetWorldModel", {
        projectId: trimmedProjectId,
        ...(workspaceRoot.trim() === "" ? {} : { workspaceRoot: workspaceRoot.trim() }),
        ...(hostId.trim() === "" ? {} : { hostId: hostId.trim() }),
      });
      setWorldModel(loaded);
    } catch (err) {
      const message = errorMessage(err, "Failed to load the PM world model.");
      setWorldError(message);
      console.warn("[PmWorldModelTab.rpc]", { action: "pmGetWorldModel", message });
    } finally {
      setWorldLoading(false);
    }
  }, [hostId, projectId, rpc, workspaceRoot]);

  useEffect(() => {
    const timeout = setTimeout(() => {
      void refreshBriefs();
    }, 250);
    return () => clearTimeout(timeout);
  }, [refreshBriefs]);

  useEffect(() => {
    const timeout = setTimeout(() => {
      void refreshWorldModel();
    }, 450);
    return () => clearTimeout(timeout);
  }, [refreshWorldModel]);

  const handleRealtime = useCallback(
    (payload: unknown) => {
      if (!isPmRefreshPayload(payload)) {
        return;
      }
      void refreshBriefs();
      void refreshWorldModel();
    },
    [refreshBriefs, refreshWorldModel],
  );
  useRealtime("graph-orchestrator", handleRealtime);

  const approveBrief = useCallback(
    async (brief: DiscoveryBriefRecord) => {
      setApprovingBriefId(brief.briefId);
      setBriefsError("");
      setNotice("");
      const fallbackOption = brief.options.find((option) => option.recommended) ?? brief.options[0];
      const selectedOptionId = brief.selectedOptionId ?? fallbackOption?.id ?? null;
      try {
        const result = await rpc.call("pmApproveDiscoveryBrief", {
          briefId: brief.briefId,
          approvedBriefSha: brief.briefSha,
          ...(selectedOptionId === null ? {} : { selectedOptionId }),
          ...(brief.workspaceRoot === null ? {} : { workspaceRoot: brief.workspaceRoot }),
          ...(brief.hostId === null ? {} : { hostId: brief.hostId }),
        });
        if (!result.ok) {
          const reason = result.blockingReasons.length > 0
            ? result.blockingReasons.join("; ")
            : result.reasonCode ?? "approval blocked";
          setBriefsError("G1 approval blocked: " + reason);
        } else {
          setNotice("G1 approved for “" + brief.title + "”.");
          await refreshBriefs();
        }
      } catch (err) {
        const message = errorMessage(err, "Failed to approve the discovery brief.");
        setBriefsError(message);
        console.warn("[PmWorldModelTab.rpc]", { action: "pmApproveDiscoveryBrief", message });
      } finally {
        setApprovingBriefId(null);
      }
    },
    [refreshBriefs, rpc],
  );

  const groundRepository = useCallback(async () => {
    const trimmedProjectId = projectId.trim();
    if (trimmedProjectId === "") {
      setWorldError("Enter a project ID before grounding the repository.");
      return;
    }
    setGroundingLoading(true);
    setWorldError("");
    setNotice("");
    try {
      const report = await rpc.call("pmGroundProject", {
        projectId: trimmedProjectId,
        candidateTitle: "Repository grounding",
        candidateKeywords: [],
        candidatePaths: [],
        seedWorldModel: true,
        ...(workspaceRoot.trim() === "" ? {} : { workspaceRoot: workspaceRoot.trim() }),
        ...(hostId.trim() === "" ? {} : { hostId: hostId.trim() }),
      });
      setGrounding(report);
      setNotice("Repository grounding completed with the " + report.groundingTier + " tier.");
      await refreshWorldModel();
    } catch (err) {
      const message = errorMessage(err, "Failed to ground the repository.");
      setWorldError(message);
      console.warn("[PmWorldModelTab.rpc]", { action: "pmGroundProject", message });
    } finally {
      setGroundingLoading(false);
    }
  }, [hostId, projectId, refreshWorldModel, rpc, workspaceRoot]);

  return (
    <section className="go-pm-world" aria-label="PM Room and World Model">
      <header className="go-memory-header">
        <h2 className="go-card-title">PM Room &amp; Inbox</h2>
        <p className="go-muted">
          Review G1 discovery decisions, inspect the read-only product world model, and ground the repository without exposing secrets.
        </p>
      </header>

      {notice !== "" ? (
        <p className="go-save-notice" role="status">
          {notice}
        </p>
      ) : null}

      <section className="go-card" aria-label="G1 approval inbox">
        <div className="go-card-head-row">
          <h3 className="go-section-title">Inbox · Awaiting G1 Approval</h3>
          <button type="button" className="go-btn go-btn-small" onClick={() => void refreshBriefs()} disabled={briefsLoading}>
            {briefsLoading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
        {briefsError !== "" ? (
          <div className="go-error" role="alert">
            {briefsError}
          </div>
        ) : null}
        {briefsLoading ? <p className="go-loading">Loading pending discovery briefs…</p> : null}
        {!briefsLoading && briefs.length === 0 ? <p className="go-empty">No discovery briefs are waiting for approval.</p> : null}
        {briefs.length > 0 ? (
          <ul className="go-inbox-list">
            {briefs.map((brief) => {
              const recommended = brief.options.find((option) => option.recommended) ?? brief.options[0];
              return (
                <li key={brief.briefId} className="go-inbox-item">
                  <div className="go-inbox-copy">
                    <div className="go-node-head">
                      <span className={"go-badge go-badge-route-" + brief.routeKind}>{brief.routeKind}</span>
                      <strong>{brief.title}</strong>
                    </div>
                    <p className="go-muted">
                      {brief.projectId} · appetite {brief.appetite.preset} · {brief.appetite.maxMinutes}m ·{" "}
                      {brief.appetite.maxWaves} waves
                    </p>
                    {recommended !== undefined ? (
                      <p className="go-kv">
                        <span>Recommended:</span> <span>{recommended.id} — {recommended.title}</span>
                      </p>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    className="go-btn go-btn-primary"
                    disabled={approvingBriefId !== null}
                    onClick={() => void approveBrief(brief)}
                  >
                    {approvingBriefId === brief.briefId ? "Approving…" : "Approve G1"}
                  </button>
                </li>
              );
            })}
          </ul>
        ) : null}
      </section>

      <section className="go-card" aria-label="World model controls">
        <h3 className="go-section-title">World Model Viewer</h3>
        {worldError !== "" ? (
          <div className="go-error" role="alert">
            {worldError}
          </div>
        ) : null}
        <div className="go-controls-grid">
          <div className="go-field">
            <label htmlFor="go-pm-project-id">Project ID</label>
            <input
              id="go-pm-project-id"
              type="text"
              value={projectId}
              onChange={(event) => {
                projectTouchedRef.current = true;
                setProjectId(event.target.value);
              }}
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
          </div>
          <div className="go-field">
            <label htmlFor="go-pm-workspace-root">Workspace root</label>
            <input
              id="go-pm-workspace-root"
              type="text"
              value={workspaceRoot}
              onChange={(event) => setWorkspaceRoot(event.target.value)}
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
          </div>
          <div className="go-field">
            <label htmlFor="go-pm-host-id">Host ID</label>
            <input
              id="go-pm-host-id"
              type="text"
              value={hostId}
              onChange={(event) => setHostId(event.target.value)}
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
          </div>
        </div>
        <div className="go-action-row">
          <button type="button" className="go-btn" onClick={() => void refreshWorldModel()} disabled={worldLoading || groundingLoading}>
            {worldLoading ? "Loading…" : "Load World Model"}
          </button>
          <button type="button" className="go-btn go-btn-primary" onClick={() => void groundRepository()} disabled={groundingLoading}>
            {groundingLoading ? "Grounding…" : "Ground Repository"}
          </button>
        </div>

        {grounding !== null ? (
          <div className="go-grounding-summary" role="status">
            <span className="go-badge go-badge-quality">{grounding.mode}</span>
            <span className="go-badge">{grounding.groundingTier}</span>
            <span className="go-muted">
              {grounding.inspectedFileCount} files · {grounding.detectedStacks.length} stacks ·{" "}
              {grounding.inFlightCollisions.length} collisions
            </span>
          </div>
        ) : null}
      </section>

      {worldLoading ? <p className="go-loading">Loading world model…</p> : null}
      {worldModel !== null ? (
        <section className="go-world-grid" aria-label="World model documents">
          <div className="go-card">
            <h3 className="go-section-title">PRODUCT-MAP.md</h3>
            <pre className="go-mono go-world-markdown">{worldModel.productMapMarkdown}</pre>
          </div>
          <div className="go-card">
            <h3 className="go-section-title">ARCHITECTURE.md</h3>
            <pre className="go-mono go-world-markdown">{worldModel.architectureMarkdown}</pre>
          </div>
          <div className="go-card">
            <h3 className="go-section-title">IN-FLIGHT.md</h3>
            <pre className="go-mono go-world-markdown">{worldModel.inFlightMarkdown}</pre>
          </div>
          <div className="go-card">
            <h3 className="go-section-title">Decisions &amp; Constraints</h3>
            <p className="go-kv">
              <span>Initialized:</span> <strong>{worldModel.initialized ? "yes" : "no"}</strong>
            </p>
            <p className="go-kv">
              <span>Synced:</span> <span>{formatTimestamp(worldModel.syncedAt)}</span>
            </p>
            <p className="go-kv">
              <span>Features:</span> <span className="go-paths">{worldModel.featureIds.join(", ") || "—"}</span>
            </p>
            <p className="go-kv">
              <span>No-Gos:</span> <span className="go-paths">{worldModel.noGos.join(", ") || "—"}</span>
            </p>
            <p className="go-kv">
              <span>Slop-Free Zones:</span>{" "}
              <span className="go-paths">{worldModel.slopFreeZonePatterns.join(", ") || "—"}</span>
            </p>
            {worldModel.adrSummaries.length === 0 ? (
              <p className="go-empty">No ADR documents indexed.</p>
            ) : (
              <ul className="go-list">
                {worldModel.adrSummaries.map((adr) => (
                  <li key={adr.adrId} className="go-list-item">
                    <strong>{adr.adrId}</strong> — {adr.title} <span className="go-muted">({adr.status})</span>
                    <br />
                    <code className="go-mono">{adr.relPath}</code>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      ) : null}
    </section>
  );
}
