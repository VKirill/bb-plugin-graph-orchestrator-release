import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { PluginMessageDirectiveProps } from "@get-bb/plugin-sdk/app";
import { z } from "zod";
import type { DagRunDetail } from "@/src/contracts/dag-schemas";
import type { DiscoveryBriefRecord, QualityLoopMode } from "@/src/contracts/pm-schemas";
import type { m4RpcContract } from "@/src/contracts/rpc";
import type {
  ChairmanScopeTiers,
  CouncilGateStage,
  CouncilSessionSummary,
  SpecCriticVerdictStatus,
  SpecDocumentRecord,
  SpecForkRecord,
  SpecGetRunArtifactsOutput,
  TddLockStatus,
} from "@/src/contracts/spec-schemas";

const directiveAttributesSchema = z.object({
  run: z.string().min(1).optional(),
  brief: z.string().min(1).optional(),
  quality: z.enum(["blockers-only", "zero-bug-hunt"]).optional(),
});

const PIPELINE_STAGES = [
  {
    id: "discovery",
    label: "Discovery G1",
    subtitle: "Brief, appetite, and No-Gos approved before planning.",
  },
  {
    id: "spec",
    label: "Spec & Council G2",
    subtitle: "Stratified council seals the executable spec and ADRs.",
  },
  {
    id: "smart-dfa",
    label: "SMART/DFA G3",
    subtitle: "SMART DAG mutations pass Agentproof policy checks.",
  },
  {
    id: "critic",
    label: "Plan Critic G4",
    subtitle: "Cross-family critic rejects bloat before execution.",
  },
  {
    id: "tdd",
    label: "TDD Lock",
    subtitle: "Fail-first tests are red on the pre-change workspace.",
  },
  {
    id: "execution",
    label: "Execution",
    subtitle: "Waves run only after the required gates are green.",
  },
] as const;

type PipelineStageId = (typeof PIPELINE_STAGES)[number]["id"];
type StepState = "done" | "active" | "pending" | "blocked";

const SPEC_REALTIME_REFRESH_KINDS: ReadonlySet<string> = new Set([
  "spec.council.completed",
  "spec.tdd.started",
  "spec.tdd.verified",
  "spec.tdd.failed",
  "spec.doc.failed",
  "spec.doc.generated",
  "spec.critic.submitted",
  "spec.dag.forked",
]);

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

function readPayloadId(payload: unknown, key: "runId" | "briefId"): string | null {
  for (const record of payloadRecords(payload)) {
    const value = record[key];
    if (typeof value === "string" && value !== "") {
      return value;
    }
  }
  return null;
}

function payloadEventKind(payload: unknown): string | null {
  for (const record of payloadRecords(payload)) {
    for (const field of ["kind", "type", "event"] as const) {
      const value = record[field];
      if (typeof value === "string" && value !== "") {
        return value;
      }
    }
  }
  return null;
}

function isSpecRealtimeRefreshEvent(payload: unknown): boolean {
  const kind = payloadEventKind(payload);
  return kind !== null && (
    SPEC_REALTIME_REFRESH_KINDS.has(kind) ||
    kind.startsWith("spec.") ||
    kind.startsWith("spec-")
  );
}

function realtimeMatches(payload: unknown, runId: string | undefined, briefId: string | undefined): boolean {
  const payloadRunId = readPayloadId(payload, "runId");
  const payloadBriefId = readPayloadId(payload, "briefId");
  return (
    (runId !== undefined && payloadRunId === runId) ||
    (briefId !== undefined && payloadBriefId === briefId) ||
    (runId !== undefined && payloadRunId === null && isSpecRealtimeRefreshEvent(payload))
  );
}

function isNewerCouncilSession(candidate: CouncilSessionSummary, current: CouncilSessionSummary): boolean {
  if (candidate.updatedAt !== current.updatedAt) {
    return candidate.updatedAt > current.updatedAt;
  }
  if (candidate.createdAt !== current.createdAt) {
    return candidate.createdAt > current.createdAt;
  }
  return candidate.sessionId > current.sessionId;
}

function latestCouncilSession(
  sessions: readonly CouncilSessionSummary[],
): CouncilSessionSummary | null {
  let latest: CouncilSessionSummary | null = null;
  for (const session of sessions) {
    if (latest === null || isNewerCouncilSession(session, latest)) {
      latest = session;
    }
  }
  return latest;
}

function latestGateSession(
  sessions: readonly CouncilSessionSummary[],
  gateStage: CouncilGateStage,
): CouncilSessionSummary | null {
  let latest: CouncilSessionSummary | null = null;
  for (const session of sessions) {
    if (session.gateStage !== gateStage) {
      continue;
    }
    if (latest === null || isNewerCouncilSession(session, latest)) {
      latest = session;
    }
  }
  return latest;
}

function latestCouncilSynthesis(
  sessions: readonly CouncilSessionSummary[],
): ChairmanScopeTiers | null {
  let latest: CouncilSessionSummary | null = null;
  for (const session of sessions) {
    if (session.synthesis === null) {
      continue;
    }
    if (latest === null || isNewerCouncilSession(session, latest)) {
      latest = session;
    }
  }
  return latest?.synthesis ?? null;
}

function artifactCouncilSessions(
  artifacts: SpecGetRunArtifactsOutput,
): readonly CouncilSessionSummary[] {
  return artifacts.latestCouncilSessions ?? artifacts.sessions;
}

function artifactLatestFork(artifacts: SpecGetRunArtifactsOutput): SpecForkRecord | null {
  return artifacts.latestFork ?? (artifacts.forks[artifacts.forks.length - 1] ?? null);
}

function chairmanDecisionSummary(
  synthesis: ChairmanScopeTiers,
  scopeTier: SpecDocumentRecord["scopeTier"] | undefined,
): string {
  if (scopeTier === "S2_V1") {
    return synthesis.s2V1.summary;
  }
  if (scopeTier === "S3_FULL") {
    return synthesis.s3FullDod.summary;
  }
  return synthesis.s1Mvp.summary;
}

function pipelineStepStates(
  run: DagRunDetail | null,
  brief: DiscoveryBriefRecord | null,
  artifacts: SpecGetRunArtifactsOutput | null,
  specVerificationUnavailable: boolean,
): StepState[] {
  const spec = artifacts?.latestSpec ?? null;
  const gateStatus = artifacts?.gateStatus ?? null;
  const featureRoute = run?.summary.routeKind === "feature" || (run === null && brief?.routeKind === "feature");
  const featureGateUnavailable = featureRoute && (specVerificationUnavailable || gateStatus === null);
  const councilSessions = artifacts === null ? [] : artifactCouncilSessions(artifacts);
  const latestFork = artifacts === null ? null : artifactLatestFork(artifacts);
  const g2Session = latestGateSession(councilSessions, "G2_spec");
  const g3Session = latestGateSession(councilSessions, "G3_dag");
  const g4Session = latestGateSession(councilSessions, "G4_critic");
  const discoveryDone = run !== null || brief?.status === "approved";
  const g2Done = gateStatus?.g2SpecReady ?? spec !== null;
  const g3Done = gateStatus?.g3DfaPassed ?? (
    artifacts !== null && (latestFork !== null || g3Session?.status === "completed")
  );
  const g4Done = gateStatus?.g4CriticApproved ?? spec?.criticVerdict === "approved";
  const tddDone = gateStatus?.tddRedConfirmed ?? spec?.tddLockStatus === "red_confirmed";

  const discoveryState: StepState = discoveryDone ? "done" : brief !== null ? "active" : "pending";
  const specState: StepState = g2Done
    ? "done"
    : g2Session?.status === "failed"
      ? "blocked"
      : g2Session?.status === "running" || discoveryDone
        ? "active"
        : "pending";
  const g3State: StepState = g3Done
    ? "done"
    : g3Session?.status === "failed"
      ? "blocked"
      : g3Session?.status === "running" || g2Done
        ? "active"
        : "pending";
  const g4State: StepState = g4Done
    ? "done"
    : spec?.criticVerdict === "rejected" || g4Session?.status === "failed"
      ? "blocked"
      : g4Session?.status === "running" || g3Done
        ? "active"
        : "pending";
  const tddState: StepState = tddDone
    ? "done"
    : spec?.tddLockStatus === "green_violation" || spec?.tddLockStatus === "error"
      ? "blocked"
      : g4Done
        ? "active"
        : "pending";

  let executionState: StepState = "pending";
  if (run !== null) {
    if (featureGateUnavailable) {
      executionState = "blocked";
    } else if (run.summary.status === "completed") {
      executionState = "done";
    } else if (run.summary.status === "failed" || run.summary.status === "cancelled") {
      executionState = "blocked";
    } else if (gateStatus !== null) {
      executionState = gateStatus.executionUnlocked ? "active" : "pending";
    } else {
      const fastPath = run.summary.routeKind !== "feature";
      const hasExecutionEvidence = run.summary.contractVersion > 0 || run.summary.nodeCount > 0 || run.summary.closedNodeCount > 0;
      executionState = fastPath && hasExecutionEvidence ? "active" : "pending";
    }
  }

  return [discoveryState, specState, g3State, g4State, tddState, executionState];
}

function shortId(value: string): string {
  return value.length <= 14 ? value : value.slice(0, 8) + "…" + value.slice(-4);
}

function specShaBadgeClass(ready: boolean): string {
  return ready
    ? "go-badge go-pipeline-step-gate go-pipeline-step-gate-pass"
    : "go-badge go-pipeline-step-gate go-pipeline-step-gate-pending";
}

function booleanGateBadgeClass(passed: boolean): string {
  return passed
    ? "go-badge go-pipeline-step-gate go-pipeline-step-gate-pass"
    : "go-badge go-pipeline-step-gate go-pipeline-step-gate-pending";
}

function criticBadgeClass(verdict: SpecCriticVerdictStatus): string {
  if (verdict === "approved") {
    return "go-badge go-pipeline-step-gate go-pipeline-step-gate-pass";
  }
  if (verdict === "rejected") {
    return "go-badge go-pipeline-step-gate go-pipeline-step-gate-fail";
  }
  return "go-badge go-pipeline-step-gate go-pipeline-step-gate-pending";
}

function tddBadgeClass(status: TddLockStatus): string {
  if (status === "red_confirmed") {
    return "go-badge go-pipeline-step-gate go-pipeline-step-gate-pass";
  }
  if (status === "green_violation" || status === "error") {
    return "go-badge go-pipeline-step-gate go-pipeline-step-gate-fail";
  }
  return "go-badge go-pipeline-step-gate go-pipeline-step-gate-pending";
}

function StageGateBadges({
  stageId,
  spec,
  gateStatus,
  verificationUnavailable,
}: {
  stageId: PipelineStageId;
  spec: SpecDocumentRecord | null;
  gateStatus: SpecGetRunArtifactsOutput["gateStatus"] | undefined;
  verificationUnavailable: boolean;
}): React.JSX.Element | null {
  if (stageId === "spec") {
    const ready = gateStatus?.g2SpecReady ?? spec !== null;
    return (
      <span className="go-pipeline-step-gates">
        <span className={specShaBadgeClass(ready)}>
          G2 Spec SHA{" "}
          {!ready || spec === null ? "pending" : <code className="go-mono" title={spec.specSha256}>{spec.specSha256.slice(0, 12)}</code>}
        </span>
      </span>
    );
  }
  if (stageId === "smart-dfa" && gateStatus !== undefined) {
    return (
      <span className="go-pipeline-step-gates">
        <span className={booleanGateBadgeClass(gateStatus.g3DfaPassed)}>
          G3 DFA {gateStatus.g3DfaPassed ? "passed" : "pending"}
        </span>
      </span>
    );
  }
  if (stageId === "critic") {
    const verdict: SpecCriticVerdictStatus = gateStatus !== undefined
      ? gateStatus.g4CriticApproved
        ? "approved"
        : spec?.criticVerdict === "rejected"
          ? "rejected"
          : "pending"
      : spec?.criticVerdict ?? "pending";
    return (
      <span className="go-pipeline-step-gates">
        <span className={criticBadgeClass(verdict)}>G4 Critic {verdict}</span>
      </span>
    );
  }
  if (stageId === "tdd") {
    const status: TddLockStatus = gateStatus !== undefined
      ? gateStatus.tddRedConfirmed
        ? "red_confirmed"
        : spec?.tddLockStatus === "green_violation" || spec?.tddLockStatus === "error"
          ? spec.tddLockStatus
          : "pending"
      : spec?.tddLockStatus ?? "pending";
    return (
      <span className="go-pipeline-step-gates">
        <span className={tddBadgeClass(status)}>TDD {status}</span>
      </span>
    );
  }
  if (stageId === "execution") {
    if (verificationUnavailable) {
      return (
        <span className="go-pipeline-step-gates">
          <span className="go-badge go-pipeline-step-gate go-pipeline-step-gate-fail">
            Verification unavailable
          </span>
        </span>
      );
    }
    if (gateStatus !== undefined) {
      return (
        <span className="go-pipeline-step-gates">
          <span className={booleanGateBadgeClass(gateStatus.executionUnlocked)}>
            Execution {gateStatus.executionUnlocked ? "unlocked" : "locked"}
          </span>
        </span>
      );
    }
  }
  return null;
}

export function GraphOrchDirectiveCard(props: PluginMessageDirectiveProps): React.JSX.Element {
  const rpc = useRpc<typeof m4RpcContract>();
  const parsed = useMemo(() => directiveAttributesSchema.safeParse(props.attributes), [props.attributes]);
  const hasTarget = parsed.success && (parsed.data.run !== undefined || parsed.data.brief !== undefined);
  const runId = parsed.success ? parsed.data.run : undefined;
  const briefId = parsed.success ? parsed.data.brief : undefined;
  const qualityLoop: QualityLoopMode | null = parsed.success ? (parsed.data.quality ?? null) : null;
  const [run, setRun] = useState<DagRunDetail | null>(null);
  const [brief, setBrief] = useState<DiscoveryBriefRecord | null>(null);
  const [specArtifacts, setSpecArtifacts] = useState<SpecGetRunArtifactsOutput | null>(null);
  const [specArtifactsError, setSpecArtifactsError] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [fileNotice, setFileNotice] = useState("");
  const [composerQualityLoop, setComposerQualityLoop] = useState<QualityLoopMode | null>(null);
  const requestRef = useRef(0);

  const refresh = useCallback(async () => {
    if (!hasTarget) {
      return;
    }
    const requestId = ++requestRef.current;
    setLoading(true);
    setError("");
    const errors: string[] = [];
    let nextRun: DagRunDetail | null = null;
    let nextBrief: DiscoveryBriefRecord | null = null;
    let nextSpecArtifacts: SpecGetRunArtifactsOutput | null = null;
    let nextSpecArtifactsError = "";
    if (runId !== undefined) {
      try {
        nextRun = await rpc.call("getRun", { runId });
      } catch (err) {
        const message = errorMessage(err, "Failed to load the DAG run.");
        errors.push(message);
        console.warn("[GraphOrchDirectiveCard.rpc]", { action: "getRun", message });
      }
    }
    if (briefId !== undefined) {
      try {
        const briefs = await rpc.call("pmListDiscoveryBriefs", {});
        nextBrief = briefs.find((candidate) => candidate.briefId === briefId) ?? null;
      } catch (err) {
        const message = errorMessage(err, "Failed to load the discovery brief.");
        errors.push(message);
        console.warn("[GraphOrchDirectiveCard.rpc]", { action: "pmListDiscoveryBriefs", message });
      }
    }
    if (runId !== undefined) {
      try {
        nextSpecArtifacts = await rpc.call("specGetRunArtifacts", { runId, limit: 50 });
      } catch (err) {
        nextSpecArtifactsError = errorMessage(err, "Spec artifacts are unavailable.");
        console.warn("[GraphOrchDirectiveCard.rpc]", {
          action: "specGetRunArtifacts",
          message: nextSpecArtifactsError,
        });
      }
    }
    let nextComposerQualityLoop: QualityLoopMode | null = null;
    try {
      const prefs = await rpc.call("pmGetComposerPrefs", { threadId: props.message.threadId });
      nextComposerQualityLoop = prefs.qualityLoopMode;
    } catch (err) {
      console.warn("[GraphOrchDirectiveCard.rpc]", {
        action: "pmGetComposerPrefs",
        message: errorMessage(err, "Failed to load composer quality loop."),
      });
    }
    if (requestId === requestRef.current) {
      setRun(nextRun);
      setBrief(nextBrief);
      setSpecArtifacts(nextSpecArtifacts);
      setSpecArtifactsError(nextSpecArtifactsError);
      setComposerQualityLoop(nextComposerQualityLoop);
      setError(errors.join(" "));
      setLoading(false);
    }
  }, [briefId, hasTarget, props.message.threadId, rpc, runId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleRealtime = useCallback(
    (payload: unknown) => {
      if (realtimeMatches(payload, runId, briefId)) {
        void refresh();
      }
    },
    [briefId, refresh, runId],
  );
  useRealtime("graph-orchestrator", handleRealtime);

  if (!hasTarget) {
    return (
      <span className="go-badge go-directive-fallback" title={props.source}>
        Graph Orchestrator handoff unavailable
      </span>
    );
  }

  const openWorkspacePath = (path: string): void => {
    setFileNotice("");
    if (props.openWorkspaceFile === null) {
      setFileNotice("Workspace file preview is unavailable for this message.");
      return;
    }
    const accepted = props.openWorkspaceFile(path);
    if (!accepted) {
      setFileNotice("BB could not open " + path + " in the workspace viewer.");
    }
  };

  const routeKind = run?.summary.routeKind ?? brief?.routeKind ?? null;
  const specVerificationUnavailable = runId !== undefined &&
    routeKind === "feature" &&
    (specArtifactsError !== "" || specArtifacts?.gateStatus === undefined);
  const states = pipelineStepStates(run, brief, specArtifacts, specVerificationUnavailable);
  const latestSpec = specArtifacts?.latestSpec ?? null;
  const councilSessions = specArtifacts === null ? [] : artifactCouncilSessions(specArtifacts);
  const latestCouncil = latestCouncilSession(councilSessions);
  const chairmanSynthesis = latestCouncilSynthesis(councilSessions);
  const chairmanSummary = chairmanSynthesis === null
    ? null
    : chairmanDecisionSummary(chairmanSynthesis, latestSpec?.scopeTier);
  const latestFork = specArtifacts === null ? null : artifactLatestFork(specArtifacts);
  const totalCouncilSessions = specArtifacts?.totals?.sessions ?? councilSessions.length;
  const totalForks = specArtifacts?.totals?.forks ?? specArtifacts?.forks.length ?? 0;
  const title = run?.summary.title ?? brief?.title ?? "Graph Orchestrator handoff";
  const qualityLabel = qualityLoop ?? composerQualityLoop ?? "default quality loop";
  const briefBasePath = briefId === undefined ? null : ".orchestrator/discovery/" + briefId;
  const briefMarkdownPath = briefBasePath === null ? null : briefBasePath + "/01-discovery-brief.md";
  const sketchPath = briefBasePath === null ? null : briefBasePath + "/sketch.html";

  return (
    <article className="go-directive-card" data-message-id={props.message.id} aria-label="Graph Orchestrator live handoff">
      <header className="go-directive-head">
        <div>
          <p className="go-directive-kicker">Live handoff</p>
          <h3 className="go-directive-title">{title}</h3>
        </div>
        <div className="go-badge-row">
          {routeKind !== null ? (
            <span className={"go-badge go-badge-route-" + routeKind}>{routeKind}</span>
          ) : (
            <span className="go-badge">route pending</span>
          )}
          <span className="go-badge go-badge-quality">{qualityLabel}</span>
        </div>
      </header>

      {error !== "" ? (
        <div className="go-error" role="alert">
          {error}
        </div>
      ) : null}

      <ol className="go-pipeline-step-list" aria-label="Orchestrator pipeline progress">
        {PIPELINE_STAGES.map((stage, index) => {
          const state = states[index];
          return (
            <li key={stage.id} className={"go-pipeline-step go-pipeline-step-" + state}>
              <span className="go-pipeline-step-marker" aria-hidden="true">
                {state === "done" ? "✓" : index + 1}
              </span>
              <div className="go-pipeline-step-copy">
                <div className="go-pipeline-step-head">
                  <strong className="go-pipeline-step-title">{stage.label}</strong>
                  <span className="go-pipeline-step-state">{state}</span>
                </div>
                <span className="go-pipeline-step-subtitle">{stage.subtitle}</span>
                <StageGateBadges
                  stageId={stage.id}
                  spec={latestSpec}
                  gateStatus={specArtifacts?.gateStatus}
                  verificationUnavailable={stage.id === "execution" && specVerificationUnavailable}
                />
              </div>
            </li>
          );
        })}
      </ol>

      <dl className="go-directive-meta">
        {runId !== undefined ? (
          <div>
            <dt>Run</dt>
            <dd>
              <code className="go-mono" title={runId}>{shortId(runId)}</code>
              {run !== null ? <span> · {run.summary.closedNodeCount}/{run.summary.nodeCount} nodes closed</span> : null}
            </dd>
          </div>
        ) : null}
        {briefId !== undefined ? (
          <div>
            <dt>Brief</dt>
            <dd>
              <code className="go-mono" title={briefId}>{shortId(briefId)}</code>
              {brief !== null ? <span> · {brief.status}</span> : null}
            </dd>
          </div>
        ) : null}
        {latestCouncil !== null ? (
          <div>
            <dt>Council</dt>
            <dd>
              <code className="go-mono" title={latestCouncil.sessionId}>{shortId(latestCouncil.sessionId)}</code>
              <span> · {latestCouncil.gateStage} · {latestCouncil.status} · {totalCouncilSessions} sessions</span>
              {chairmanSynthesis !== null ? (
                <span>
                  {" "}· Chairman: {chairmanSummary} ({chairmanSynthesis.s1Mvp.promiseIds.length}/
                  {chairmanSynthesis.s2V1.promiseIds.length}/{chairmanSynthesis.s3FullDod.promiseIds.length} promises,{" "}
                  {chairmanSynthesis.noGos.length} No-Gos)
                </span>
              ) : null}
            </dd>
          </div>
        ) : null}
        {latestFork !== null ? (
          <div>
            <dt>Fork</dt>
            <dd>
              <code className="go-mono" title={latestFork.forkId}>{shortId(latestFork.forkId)}</code>
              <span> · {latestFork.mutationOp} · seq {latestFork.forkedAtSeq}</span>{" "}
              <code className="go-mono" title={latestFork.resultingContractSha}>
                {latestFork.resultingContractSha.slice(0, 12)}
              </code>
              <span> · {totalForks} forks</span>
            </dd>
          </div>
        ) : null}
      </dl>

      {loading ? <p className="go-loading">Refreshing live handoff…</p> : null}
      {!loading && runId !== undefined && run === null && error === "" ? (
        <p className="go-empty">The run is not available yet; the card will refresh when BB publishes it.</p>
      ) : null}

      <div className="go-directive-actions">
        {briefMarkdownPath !== null ? (
          <button
            type="button"
            className="go-btn go-btn-primary"
            onClick={() => openWorkspacePath(briefMarkdownPath)}
          >
            Open Discovery Brief
          </button>
        ) : (
          <button type="button" className="go-btn go-btn-primary" onClick={() => void refresh()} disabled={loading}>
            Refresh Live Card
          </button>
        )}
        {sketchPath !== null ? (
          <button type="button" className="go-btn" onClick={() => openWorkspacePath(sketchPath)}>
            Open Screen Sketch
          </button>
        ) : null}
      </div>
      {fileNotice !== "" ? (
        <p className="go-inline-error" role="alert">
          {fileNotice}
        </p>
      ) : null}
    </article>
  );
}
