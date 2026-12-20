import { useCallback, useEffect, useRef, useState } from "react";
import { Markdown, useBbContext, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type {
  DiscoveryBriefRecord,
  GroundingReport,
  PmGetProjectPassportOutput,
  PmOnboardProjectOutput,
  PmSaveIdeaOrMilestoneOutput,
  TargetArchitecturePattern,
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

interface UntypedRpcCaller {
  call(method: string, input: unknown): Promise<unknown>;
}

async function callPmOnboardingRpc<T>(rpc: unknown, method: string, input: unknown): Promise<T> {
  return await (rpc as UntypedRpcCaller).call(method, input) as T;
}

const TARGET_ARCHITECTURE_OPTIONS: readonly { value: TargetArchitecturePattern; label: string }[] = [
  { value: "structured-modules", label: "Structured Modules" },
  { value: "feature-sliced", label: "Feature-Sliced" },
  { value: "clean-hexagonal", label: "Clean / Hexagonal" },
  { value: "modular-monolith", label: "Modular Monolith" },
  { value: "keep-existing", label: "Keep Existing" },
];

function parseListInput(value: string): string[] {
  return value
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter((item) => item !== "");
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
  const [passport, setPassport] = useState<PmGetProjectPassportOutput | null>(null);
  const [passportLoading, setPassportLoading] = useState(false);
  const [passportError, setPassportError] = useState("");
  const [onboardGoal, setOnboardGoal] = useState("");
  const [targetArchitecture, setTargetArchitecture] = useState<TargetArchitecturePattern>("structured-modules");
  const [importAiFactory, setImportAiFactory] = useState(true);
  const [noGosInput, setNoGosInput] = useState("");
  const [onboardingLoading, setOnboardingLoading] = useState(false);
  const [onboardingError, setOnboardingError] = useState("");
  const [planningKind, setPlanningKind] = useState<"idea" | "milestone">("idea");
  const [planningTitle, setPlanningTitle] = useState("");
  const [planningSummary, setPlanningSummary] = useState("");
  const [planningSaving, setPlanningSaving] = useState(false);
  const [planningError, setPlanningError] = useState("");
  const [notice, setNotice] = useState("");
  const projectTouchedRef = useRef(false);
  const contextProjectIdRef = useRef(context.projectId);

  useEffect(() => {
    if (context.projectId !== contextProjectIdRef.current) {
      contextProjectIdRef.current = context.projectId;
      if (!projectTouchedRef.current) {
        setProjectId(context.projectId ?? "");
        setWorkspaceRoot("");
        setHostId("");
        setPassport(null);
      }
      return;
    }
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

  const refreshPassport = useCallback(async () => {
    const trimmedProjectId = projectId.trim();
    if (trimmedProjectId === "") {
      setPassport(null);
      setPassportError("");
      setPassportLoading(false);
      return;
    }
    setPassportLoading(true);
    setPassportError("");
    try {
      const loaded = await callPmOnboardingRpc<PmGetProjectPassportOutput>(rpc, "pmGetProjectPassport", {
        projectId: trimmedProjectId,
        ...(context.threadId === null ? {} : { threadId: context.threadId }),
        ...(workspaceRoot.trim() === "" ? {} : { workspaceRoot: workspaceRoot.trim() }),
        ...(hostId.trim() === "" ? {} : { hostId: hostId.trim() }),
      });
      setPassport(loaded);
      if (loaded.connected) {
        if (loaded.workspaceRoot !== null) {
          setWorkspaceRoot(loaded.workspaceRoot);
        }
        if (loaded.hostId !== null) {
          setHostId(loaded.hostId);
        }
      }
    } catch (err) {
      const message = errorMessage(err, "Failed to load the project passport.");
      setPassportError(message);
      console.warn("[PmWorldModelTab.rpc]", { action: "pmGetProjectPassport", message });
    } finally {
      setPassportLoading(false);
    }
  }, [context.threadId, hostId, projectId, rpc, workspaceRoot]);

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
        ...(context.threadId === null ? {} : { threadId: context.threadId }),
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
  }, [context.threadId, hostId, projectId, rpc, workspaceRoot]);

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

  useEffect(() => {
    const timeout = setTimeout(() => {
      void refreshPassport();
    }, 180);
    return () => clearTimeout(timeout);
  }, [refreshPassport]);

  const handleRealtime = useCallback(
    (payload: unknown) => {
      if (!isPmRefreshPayload(payload)) {
        return;
      }
      void refreshBriefs();
      void refreshPassport();
      void refreshWorldModel();
    },
    [refreshBriefs, refreshPassport, refreshWorldModel],
  );
  useRealtime("graph-orchestrator", handleRealtime);

  const approveBrief = useCallback(
    async (brief: DiscoveryBriefRecord, startAutoHandoff: boolean = false) => {
      setApprovingBriefId(brief.briefId);
      setBriefsError("");
      setNotice("");
      const fallbackOption = brief.options.find((option) => option.recommended) ?? brief.options[0];
      const selectedOptionId = brief.selectedOptionId ?? fallbackOption?.id ?? null;
      const resolvedWorkspace = brief.workspaceRoot ?? (workspaceRoot.trim() === "" ? null : workspaceRoot.trim());
      const resolvedHost = brief.hostId ?? (hostId.trim() === "" ? null : hostId.trim());
      try {
        const result = await rpc.call("pmApproveDiscoveryBrief", {
          briefId: brief.briefId,
          approvedBriefSha: brief.briefSha,
          ...(selectedOptionId === null ? {} : { selectedOptionId }),
          ...(resolvedWorkspace === null ? {} : { workspaceRoot: resolvedWorkspace }),
          ...(resolvedHost === null ? {} : { hostId: resolvedHost }),
        });
        if (!result.ok) {
          const reason = result.blockingReasons.length > 0
            ? result.blockingReasons.join("; ")
            : result.reasonCode ?? "approval blocked";
          setBriefsError("G1 approval blocked: " + reason);
        } else {
          if (startAutoHandoff && result.handoffRun !== null) {
            await rpc.call("handoffStartPipeline", {
              runId: result.handoffRun.runId,
              projectId: brief.projectId,
              ...(resolvedWorkspace === null ? {} : { workspaceRoot: resolvedWorkspace }),
              ...(resolvedHost === null ? {} : { hostId: resolvedHost }),
              ...(brief.threadId === null ? {} : { parentThreadId: brief.threadId }),
              routeKind: brief.routeKind,
              title: brief.title,
              goal: brief.problemStatement !== "" ? brief.problemStatement : brief.title,
            });
            setNotice("G1 approved and autonomous handoff pipeline started for “" + brief.title + "”.");
          } else {
            setNotice("G1 approved for “" + brief.title + "”.");
          }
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
    [hostId, refreshBriefs, rpc, workspaceRoot],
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
        ...(context.threadId === null ? {} : { threadId: context.threadId }),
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
  }, [context.threadId, hostId, projectId, refreshWorldModel, rpc, workspaceRoot]);

  const onboardProject = useCallback(async () => {
    const trimmedProjectId = projectId.trim();
    if (trimmedProjectId === "") {
      setOnboardingError("Enter a project ID before connecting the project.");
      return;
    }
    if (onboardGoal.trim() === "") {
      setOnboardingError("Write the primary goal before connecting the project.");
      return;
    }
    setOnboardingLoading(true);
    setOnboardingError("");
    setNotice("");
    try {
      const result = await callPmOnboardingRpc<PmOnboardProjectOutput>(rpc, "pmOnboardProject", {
        projectId: trimmedProjectId,
        ...(context.threadId === null ? {} : { threadId: context.threadId }),
        ...(workspaceRoot.trim() === "" ? {} : { workspaceRoot: workspaceRoot.trim() }),
        ...(hostId.trim() === "" ? {} : { hostId: hostId.trim() }),
        productTitle: trimmedProjectId,
        primaryGoal: onboardGoal.trim(),
        targetArchitecture,
        noGos: parseListInput(noGosInput),
        importAiFactory,
      });
      setWorkspaceRoot(result.workspaceRoot);
      setHostId(result.hostId);
      setPassport(result.passport);
      setNotice("Project connected as " + result.mode + "; wrote " + String(result.writtenFiles.length) + " wiki files.");
      await refreshWorldModel();
    } catch (err) {
      const message = errorMessage(err, "Failed to connect and onboard the project.");
      setOnboardingError(message);
      console.warn("[PmWorldModelTab.rpc]", { action: "pmOnboardProject", message });
    } finally {
      setOnboardingLoading(false);
    }
  }, [
    context.threadId,
    hostId,
    importAiFactory,
    noGosInput,
    onboardGoal,
    projectId,
    refreshWorldModel,
    rpc,
    targetArchitecture,
    workspaceRoot,
  ]);

  const savePlanningItem = useCallback(async () => {
    const trimmedProjectId = projectId.trim();
    if (trimmedProjectId === "") {
      setPlanningError("Enter a project ID before saving planning items.");
      return;
    }
    if (planningTitle.trim() === "") {
      setPlanningError("Write a title before saving the item.");
      return;
    }
    setPlanningSaving(true);
    setPlanningError("");
    setNotice("");
    try {
      const result = await callPmOnboardingRpc<PmSaveIdeaOrMilestoneOutput>(rpc, "pmSaveIdeaOrMilestone", {
        projectId: trimmedProjectId,
        ...(context.threadId === null ? {} : { threadId: context.threadId }),
        ...(workspaceRoot.trim() === "" ? {} : { workspaceRoot: workspaceRoot.trim() }),
        ...(hostId.trim() === "" ? {} : { hostId: hostId.trim() }),
        kind: planningKind,
        title: planningTitle.trim(),
        ...(planningSummary.trim() === "" ? {} : { summary: planningSummary.trim() }),
      });
      setPlanningTitle("");
      setPlanningSummary("");
      setNotice((result.kind === "idea" ? "Idea" : "Milestone") + " saved to " + result.relPath + ".");
      await refreshPassport();
      await refreshWorldModel();
    } catch (err) {
      const message = errorMessage(err, "Failed to save the planning item.");
      setPlanningError(message);
      console.warn("[PmWorldModelTab.rpc]", { action: "pmSaveIdeaOrMilestone", message });
    } finally {
      setPlanningSaving(false);
    }
  }, [
    context.threadId,
    hostId,
    planningKind,
    planningSummary,
    planningTitle,
    projectId,
    refreshPassport,
    refreshWorldModel,
    rpc,
    workspaceRoot,
  ]);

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

      <section className="go-card go-onboarding-card" aria-label="1-click project onboarding">
        <div className="go-card-head-row">
          <div>
            <h3 className="go-section-title">1-Click Project Onboarding</h3>
            <p className="go-muted">
              Connect the workspace, write `.orchestrator/wiki/`, and set the brownfield Strangler Fig architecture rules.
            </p>
          </div>
          <span className={passport?.connected === true ? "go-badge go-badge-quality" : "go-badge"}>
            {passportLoading ? "checking…" : passport?.connected === true ? passport.mode : "not connected"}
          </span>
        </div>
        {passportError !== "" ? (
          <div className="go-error" role="alert">
            {passportError}
          </div>
        ) : null}
        {passport?.connected === true ? (
          <div className="go-passport-strip" role="status">
            <span>{passport.detectedStacks.length === 0 ? "No stack detected" : passport.detectedStacks.join(", ")}</span>
            <span>{passport.targetArchitecture ?? "no target architecture"}</span>
            <span>{passport.roadmapMilestones.length} milestones</span>
            <span>{passport.ideasCount} ideas</span>
          </div>
        ) : null}
        <div className="go-controls-grid">
          <div className="go-field go-field-wide">
            <label htmlFor="go-onboard-goal">Primary goal</label>
            <textarea
              id="go-onboard-goal"
              rows={2}
              value={onboardGoal}
              onChange={(event) => setOnboardGoal(event.target.value)}
              placeholder="What should this product achieve next?"
            />
          </div>
          <div className="go-field">
            <label htmlFor="go-onboard-architecture">Target Architecture</label>
            <select
              id="go-onboard-architecture"
              value={targetArchitecture}
              onChange={(event) => setTargetArchitecture(event.target.value as TargetArchitecturePattern)}
            >
              {TARGET_ARCHITECTURE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          </div>
          <div className="go-field">
            <label htmlFor="go-onboard-nogos">No-Gos</label>
            <input
              id="go-onboard-nogos"
              type="text"
              value={noGosInput}
              onChange={(event) => setNoGosInput(event.target.value)}
              placeholder="Comma-separated constraints"
              autoComplete="off"
            />
          </div>
        </div>
        <div className="go-onboarding-actions">
          <label className="go-checkbox-row" htmlFor="go-onboard-import-aif">
            <input
              id="go-onboard-import-aif"
              type="checkbox"
              checked={importAiFactory}
              onChange={(event) => setImportAiFactory(event.target.checked)}
            />
            <span>Import `.ai-factory/` context</span>
          </label>
          <button
            type="button"
            className="go-btn go-btn-primary"
            disabled={onboardingLoading || projectId.trim() === ""}
            onClick={() => void onboardProject()}
          >
            {onboardingLoading ? "Connecting…" : "Connect & Write `.orchestrator/wiki/`"}
          </button>
        </div>
        {onboardingError !== "" ? (
          <div className="go-error" role="alert">
            {onboardingError}
          </div>
        ) : null}
      </section>

      <section className="go-card go-planning-card" aria-label="Roadmap and Ideas">
        <div className="go-card-head-row">
          <div>
            <h3 className="go-section-title">Roadmap &amp; Ideas</h3>
            <p className="go-muted">
              Capture a brainstorm idea or roadmap milestone without launching implementation work.
            </p>
          </div>
          <span className="go-badge">
            {passport?.roadmapMilestones.length ?? 0} milestones · {passport?.ideasCount ?? 0} ideas
          </span>
        </div>
        <div className="go-planning-form">
          <div className="go-field go-planning-kind">
            <label htmlFor="go-planning-kind">Kind</label>
            <select
              id="go-planning-kind"
              value={planningKind}
              onChange={(event) => setPlanningKind(event.target.value as "idea" | "milestone")}
            >
              <option value="idea">Idea</option>
              <option value="milestone">Milestone</option>
            </select>
          </div>
          <div className="go-field">
            <label htmlFor="go-planning-title">Title</label>
            <input
              id="go-planning-title"
              type="text"
              value={planningTitle}
              onChange={(event) => setPlanningTitle(event.target.value)}
              autoComplete="off"
            />
          </div>
          <div className="go-field">
            <label htmlFor="go-planning-summary">Summary</label>
            <input
              id="go-planning-summary"
              type="text"
              value={planningSummary}
              onChange={(event) => setPlanningSummary(event.target.value)}
              autoComplete="off"
            />
          </div>
          <button
            type="button"
            className="go-btn go-btn-primary go-planning-save"
            disabled={planningSaving || projectId.trim() === "" || planningTitle.trim() === ""}
            onClick={() => void savePlanningItem()}
          >
            {planningSaving ? "Saving…" : planningKind === "idea" ? "Save Idea" : "Save Milestone"}
          </button>
        </div>
        {planningError !== "" ? (
          <div className="go-error" role="alert">
            {planningError}
          </div>
        ) : null}
        {passport !== null && passport.roadmapMilestones.length > 0 ? (
          <ul className="go-roadmap-preview">
            {passport.roadmapMilestones.slice(0, 4).map((milestone) => (
              <li key={milestone.id}>
                <span className="go-badge">{milestone.id}</span>
                <span>{milestone.title}</span>
                <span className="go-muted">{milestone.status.replace("_", " ")}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </section>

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
                  <div className="go-actions-inline">
                    <button
                      type="button"
                      className="go-btn go-btn-primary"
                      disabled={approvingBriefId !== null}
                      onClick={() => void approveBrief(brief, true)}
                    >
                      {approvingBriefId === brief.briefId ? "Starting…" : "Approve & Auto-Handoff"}
                    </button>
                    <button
                      type="button"
                      className="go-btn"
                      disabled={approvingBriefId !== null}
                      onClick={() => void approveBrief(brief, false)}
                    >
                      Approve G1 Only
                    </button>
                  </div>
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
                setWorkspaceRoot("");
                setHostId("");
                setPassport(null);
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
            <Markdown content={worldModel.productMapMarkdown || "_Empty_"} className="go-world-markdown-view" />
          </div>
          <div className="go-card">
            <h3 className="go-section-title">ARCHITECTURE.md</h3>
            <Markdown content={worldModel.architectureMarkdown || "_Empty_"} className="go-world-markdown-view" />
          </div>
          <div className="go-card">
            <h3 className="go-section-title">IN-FLIGHT.md</h3>
            <Markdown content={worldModel.inFlightMarkdown || "_Empty_"} className="go-world-markdown-view" />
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
