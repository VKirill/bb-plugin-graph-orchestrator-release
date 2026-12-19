import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type {
  AggregateRankEntry,
  ChairmanScopeTiers,
  CouncilSessionStatus,
  CouncilSessionSummary,
  SpecDocumentRecord,
  SpecForkRecord,
  SpecGetRunArtifactsOutput,
  TddLockStatus,
  ValidationPromise,
} from "@/src/contracts/spec-schemas";
import type { m4RpcContract } from "@/src/contracts/rpc";

export interface SpecPlannerTabProps {
  runId: string | null;
  onRefreshRuns?: () => void;
}

const PAGE_SIZE = 50;
const COUNCIL_GATE_STAGES: readonly CouncilSessionSummary["gateStage"][] = ["G2_spec", "G3_dag", "G4_critic"];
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

function formatTimestamp(timestamp: number): string {
  return timestamp === 0 ? "never" : new Date(timestamp).toISOString();
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(value);
}

function formatPercent(value: number): string {
  return new Intl.NumberFormat("en-US", {
    maximumFractionDigits: 1,
    style: "percent",
  }).format(value);
}

function formatHitRate(hitCount: number, entryCount: number): string {
  if (entryCount <= 0) {
    return "—";
  }
  return formatPercent(hitCount / entryCount);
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
  return payloadStringField(payload, "kind") ??
    payloadStringField(payload, "type") ??
    payloadStringField(payload, "event");
}

function isSpecRefreshPayload(payload: unknown, runId: string): boolean {
  const kind = payloadEventKind(payload);
  const specEvent = kind !== null && (
    SPEC_REALTIME_REFRESH_KINDS.has(kind) ||
    kind.startsWith("spec.") ||
    kind.startsWith("spec-")
  );
  if (kind !== "g1-approved" && !specEvent) {
    return false;
  }
  const payloadRunId = payloadStringField(payload, "runId");
  return payloadRunId === null || payloadRunId === runId;
}

async function copyWithNavigatorClipboard(text: string): Promise<boolean> {
  if (typeof navigator === "undefined" || navigator.clipboard === undefined) {
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function copyWithTextareaFallback(text: string): boolean {
  if (typeof document === "undefined") {
    return false;
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "true");
  textarea.style.position = "fixed";
  textarea.style.insetInlineStart = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (await copyWithNavigatorClipboard(text)) {
    return true;
  }
  return copyWithTextareaFallback(text);
}

function isNewerSession(candidate: CouncilSessionSummary, current: CouncilSessionSummary): boolean {
  if (candidate.updatedAt !== current.updatedAt) {
    return candidate.updatedAt > current.updatedAt;
  }
  if (candidate.createdAt !== current.createdAt) {
    return candidate.createdAt > current.createdAt;
  }
  return candidate.sessionId > current.sessionId;
}

function latestSession(
  sessions: readonly CouncilSessionSummary[],
  gateStage?: CouncilSessionSummary["gateStage"],
): CouncilSessionSummary | null {
  let latest: CouncilSessionSummary | null = null;
  for (const session of sessions) {
    if (gateStage !== undefined && session.gateStage !== gateStage) {
      continue;
    }
    if (latest === null || isNewerSession(session, latest)) {
      latest = session;
    }
  }
  return latest;
}

function latestSynthesis(sessions: readonly CouncilSessionSummary[]): ChairmanScopeTiers | null {
  let latest: CouncilSessionSummary | null = null;
  for (const session of sessions) {
    if (session.synthesis === null) {
      continue;
    }
    if (latest === null || isNewerSession(session, latest)) {
      latest = session;
    }
  }
  return latest?.synthesis ?? null;
}

function activeCouncilSessions(
  artifacts: SpecGetRunArtifactsOutput,
): readonly CouncilSessionSummary[] {
  return artifacts.latestCouncilSessions ?? artifacts.sessions;
}

function latestArtifactFork(artifacts: SpecGetRunArtifactsOutput): SpecForkRecord | null {
  return artifacts.latestFork !== undefined
    ? artifacts.latestFork
    : artifacts.forks[artifacts.forks.length - 1] ?? null;
}

function councilStatusBadgeClass(status: CouncilSessionStatus): string {
  if (status === "completed") {
    return "go-badge go-spec-council-status go-spec-council-completed go-badge-outcome-pass";
  }
  if (status === "failed") {
    return "go-badge go-spec-council-status go-spec-council-failed go-badge-outcome-fail";
  }
  return "go-badge go-spec-council-status go-spec-council-running go-badge-claim-checked";
}

function tddStatusBadgeClass(status: TddLockStatus): string {
  if (status === "red_confirmed") {
    return "go-badge go-spec-tdd-status go-spec-tdd-red-confirmed go-badge-outcome-pass";
  }
  if (status === "pending") {
    return "go-badge go-spec-tdd-status go-spec-tdd-pending go-badge-needs-reverification";
  }
  if (status === "green_violation") {
    return "go-badge go-spec-tdd-status go-spec-tdd-green_violation go-badge-outcome-fail";
  }
  return "go-badge go-spec-tdd-status go-spec-tdd-error go-badge-outcome-fail";
}

function criticVerdictBadgeClass(status: SpecDocumentRecord["criticVerdict"]): string {
  if (status === "approved") {
    return "go-badge go-spec-critic-verdict go-spec-critic-approved go-badge-outcome-pass";
  }
  if (status === "rejected") {
    return "go-badge go-spec-critic-verdict go-spec-critic-rejected go-badge-outcome-fail";
  }
  return "go-badge go-spec-critic-verdict go-spec-critic-pending go-badge-needs-reverification";
}

function serverGateBadgeClass(passed: boolean): string {
  return passed
    ? "go-badge go-spec-server-gate go-badge-outcome-pass"
    : "go-badge go-spec-server-gate go-badge-needs-reverification";
}

function ServerGateStatusRow({
  gateStatus,
}: {
  gateStatus: NonNullable<SpecGetRunArtifactsOutput["gateStatus"]>;
}): React.JSX.Element {
  const items = [
    { key: "g2", label: "G2 spec", passed: gateStatus.g2SpecReady, passedText: "ready", pendingText: "pending" },
    { key: "g3", label: "G3 DFA", passed: gateStatus.g3DfaPassed, passedText: "passed", pendingText: "pending" },
    { key: "g4", label: "G4 critic", passed: gateStatus.g4CriticApproved, passedText: "approved", pendingText: "pending" },
    { key: "tdd", label: "TDD lock", passed: gateStatus.tddRedConfirmed, passedText: "red confirmed", pendingText: "pending" },
    { key: "execution", label: "Execution", passed: gateStatus.executionUnlocked, passedText: "unlocked", pendingText: "locked" },
  ] as const;
  return (
    <div className="go-spec-server-gates" aria-label="Server authorization gate statuses">
      <div className="go-badge-row">
        {items.map(item => (
          <span key={item.key} className={serverGateBadgeClass(item.passed)}>
            {item.label}: {item.passed ? item.passedText : item.pendingText}
          </span>
        ))}
      </div>
      {gateStatus.blockingReasons.length > 0 ? (
        <p className="go-muted">Blocking: {gateStatus.blockingReasons.join("; ")}</p>
      ) : null}
    </div>
  );
}

function riskTagBadgeClass(riskTag: ValidationPromise["riskTag"]): string {
  if (riskTag === "standard") {
    return "go-badge go-spec-risk go-spec-risk-standard";
  }
  if (riskTag === "high_risk") {
    return "go-badge go-spec-risk go-spec-risk-high-risk go-risk-high";
  }
  return "go-badge go-spec-risk go-spec-risk-" + riskTag + " go-risk-medium";
}

function CouncilStatusBadge({ status }: { status: CouncilSessionStatus }): React.JSX.Element {
  return <span className={councilStatusBadgeClass(status)}>{status}</span>;
}

function TddStatusPill({ status }: { status: TddLockStatus }): React.JSX.Element {
  return <span className={tddStatusBadgeClass(status)}>{status}</span>;
}

function BlindedRankTable({
  ranks,
  weaverTopK,
}: {
  ranks: readonly AggregateRankEntry[];
  weaverTopK: number;
}): React.JSX.Element {
  return (
    <div className="go-spec-table-wrap">
      <table className="go-spec-table">
        <caption>Response A..T blinded Stage-2 council rank table</caption>
        <thead>
          <tr>
            <th scope="col">anonLabel</th>
            <th scope="col">modelRef</th>
            <th scope="col">averageRank</th>
            <th scope="col">bordaScore</th>
            <th scope="col">voteCount</th>
          </tr>
        </thead>
        <tbody>
          {ranks.map((entry, index) => {
            const inWeaverTopK = index < weaverTopK;
            return (
              <tr key={entry.anonLabel} className={inWeaverTopK ? "go-spec-weaver-topk" : undefined}>
                <td>
                  <span className="go-badge-row">
                    <span className="go-badge go-spec-response-label">{entry.anonLabel}</span>
                    {inWeaverTopK ? (
                      <span className="go-badge go-badge-quality go-spec-weaver-badge">
                        Weaver Top-{weaverTopK}
                      </span>
                    ) : null}
                  </span>
                </td>
                <td>
                  <code className="go-mono">{entry.modelRef}</code>
                </td>
                <td>{formatNumber(entry.averageRank)}</td>
                <td>{formatNumber(entry.bordaScore)}</td>
                <td>{entry.voteCount}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function CouncilSummarySection({
  artifacts,
  activeSessions,
  session,
}: {
  artifacts: SpecGetRunArtifactsOutput;
  activeSessions: readonly CouncilSessionSummary[];
  session: CouncilSessionSummary | null;
}): React.JSX.Element {
  if (session === null) {
    return (
      <section className="go-card go-spec-section" aria-label="Stratified Product Council summary">
        <h3 className="go-section-title">Stratified Product Council</h3>
        <p className="go-empty">No council sessions are recorded for this run yet.</p>
      </section>
    );
  }

  return (
    <section className="go-card go-spec-section" aria-label="Stratified Product Council summary">
      <div className="go-card-head-row">
        <div>
          <h3 className="go-section-title">Stratified Product Council</h3>
          <p className="go-muted">
            Latest session <code className="go-mono">{session.sessionId}</code> · {session.gateStage} · updated{" "}
            {formatTimestamp(session.updatedAt)}
          </p>
        </div>
        <CouncilStatusBadge status={session.status} />
      </div>

      <div className="go-badge-row" aria-label="Council gate statuses">
        {COUNCIL_GATE_STAGES.map((gateStage) => {
          const gateSession = latestSession(activeSessions, gateStage);
          return gateSession === null ? (
            <span key={gateStage} className="go-badge go-spec-gate-pending">
              {gateStage}: pending
            </span>
          ) : (
            <span key={gateStage} className={councilStatusBadgeClass(gateSession.status)}>
              {gateStage}: {gateSession.status}
            </span>
          );
        })}
      </div>

      {artifacts.gateStatus !== undefined ? <ServerGateStatusRow gateStatus={artifacts.gateStatus} /> : null}

      <details className="go-spec-council-layers">
        <summary>Stratified council layers ({session.pipelineConfig.layers.length})</summary>
        <ol className="go-list">
          {session.pipelineConfig.layers.map((layer, layerIndex) => (
            <li key={"layer-" + String(layerIndex)} className="go-list-item">
              <strong>Layer {layerIndex + 1}:</strong>{" "}
              <span className="go-badge-row">
                {layer.map((component, componentIndex) => (
                  <span key={component.role + "-" + String(componentIndex)} className="go-badge go-spec-council-component">
                    {component.role} · <code className="go-mono">{component.providerGroup}/{component.model}</code> ·{" "}
                    {component.samples} sample{component.samples === 1 ? "" : "s"}
                  </span>
                ))}
              </span>
            </li>
          ))}
        </ol>
      </details>

      <div className="go-matrix go-spec-metrics-grid" aria-label="Council configuration and cache metrics">
        <div className="go-matrix-cell go-spec-metric">
          <span className="go-matrix-label go-spec-metric-label">Proposers</span>
          <strong>{session.pipelineConfig.proposerCount}</strong>
        </div>
        <div className="go-matrix-cell go-spec-metric">
          <span className="go-matrix-label go-spec-metric-label">Weaver Top-K</span>
          <strong>{session.pipelineConfig.weaverTopK}</strong>
        </div>
        <div className="go-matrix-cell go-spec-metric">
          <span className="go-matrix-label go-spec-metric-label">Chairman</span>
          <strong className="go-mono">{session.chairmanModel}</strong>
        </div>
        <div className="go-matrix-cell go-spec-metric">
          <span className="go-matrix-label go-spec-metric-label">llm_prefix_cache hit rate</span>
          <strong>{formatHitRate(session.cacheHitCount, session.entryCount)}</strong>
          <span className="go-muted">
            cacheHitCount / entryCount: {session.cacheHitCount}/{session.entryCount}
          </span>
        </div>
      </div>

      <p className="go-kv">
        <span>Global prefixCacheStats:</span>{" "}
        <span>
          {artifacts.prefixCacheStats.totalEntries} entries · {artifacts.prefixCacheStats.totalInputTokens} input tokens ·{" "}
          {artifacts.prefixCacheStats.totalOutputTokens} output tokens
        </span>
      </p>

      {session.aggregateRanks.length === 0 ? (
        <p className="go-empty">No blinded council rankings are available for this session.</p>
      ) : (
        <BlindedRankTable ranks={session.aggregateRanks} weaverTopK={session.pipelineConfig.weaverTopK} />
      )}
    </section>
  );
}

function ScopeTierCard({
  title,
  tier,
  selected,
}: {
  title: string;
  tier: ChairmanScopeTiers["s1Mvp"];
  selected: boolean;
}): React.JSX.Element {
  return (
    <article className={"go-card go-spec-scope-card" + (selected ? " go-spec-scope-card-selected" : "")}>
      <div className="go-node-head">
        <h4 className="go-section-title">{title}</h4>
        {selected ? <span className="go-badge go-badge-quality">selected tier</span> : null}
      </div>
      <div className="go-badge-row" aria-label={title + " scope metrics"}>
        <span className="go-badge go-spec-promise-count">{tier.promiseIds.length} promises</span>
        <span className="go-badge go-spec-appetite">{tier.appetiteTurns} appetite turns</span>
      </div>
      <p className="go-spec-scope-summary">{tier.summary}</p>
      {tier.promiseIds.length > 0 ? (
        <details className="go-spec-promise-details">
          <summary>Promise IDs</summary>
          <ul className="go-list">
            {tier.promiseIds.map((promiseId) => (
              <li key={promiseId} className="go-list-item">
                <code className="go-mono">{promiseId}</code>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </article>
  );
}

function ScopeLadderSection({
  synthesis,
  selectedScopeTier,
}: {
  synthesis: ChairmanScopeTiers | null;
  selectedScopeTier: SpecDocumentRecord["scopeTier"] | null;
}): React.JSX.Element {
  return (
    <section className="go-card go-spec-section" aria-label="Scope Maturity Ladder">
      <h3 className="go-section-title">Scope Maturity Ladder</h3>
      {synthesis === null ? (
        <p className="go-empty">The Chairman maturity ladder is not available yet.</p>
      ) : (
        <>
          <div className="go-grid go-spec-scope-grid">
            <ScopeTierCard title="S1 MVP" tier={synthesis.s1Mvp} selected={selectedScopeTier === "S1_MVP"} />
            <ScopeTierCard title="S2 V1" tier={synthesis.s2V1} selected={selectedScopeTier === "S2_V1"} />
            <ScopeTierCard title="S3 Full DoD" tier={synthesis.s3FullDod} selected={selectedScopeTier === "S3_FULL"} />
          </div>
          <div className="go-spec-nogos">
            <h4 className="go-section-title">No-Gos</h4>
            {synthesis.noGos.length === 0 ? (
              <p className="go-empty">No No-Gos recorded.</p>
            ) : (
              <ul className="go-list">
                {synthesis.noGos.map((noGo, index) => (
                  <li key={noGo + ":" + String(index)} className="go-list-item">
                    <span className="go-badge go-badge-nogo">No-Go</span> {noGo}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </section>
  );
}

function ValidationContractTable({
  promises,
}: {
  promises: readonly ValidationPromise[];
}): React.JSX.Element {
  return (
    <div className="go-spec-table-wrap">
      <table className="go-spec-table">
        <caption>Validation Contract promises</caption>
        <thead>
          <tr>
            <th scope="col">Promise</th>
            <th scope="col">EARS / GWT</th>
            <th scope="col">Check command</th>
            <th scope="col">Risk tag</th>
            <th scope="col">mustFailBeforeWork</th>
          </tr>
        </thead>
        <tbody>
          {promises.map((promise) => (
            <tr key={promise.promiseId}>
              <td>
                <code className="go-mono">{promise.promiseId}</code>
              </td>
              <td>{promise.earsOrGwt}</td>
              <td>
                <code className="go-mono">{[promise.checkCommand, ...promise.checkArgv].join(" ")}</code>
              </td>
              <td>
                <span className={riskTagBadgeClass(promise.riskTag)}>{promise.riskTag}</span>
              </td>
              <td>
                <span className={promise.mustFailBeforeWork ? "go-badge go-spec-must-fail go-risk-high" : "go-badge"}>
                  {promise.mustFailBeforeWork ? "must fail first" : "not required"}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SpecDocumentSection({
  spec,
  gateStatus,
  copyState,
  onCopySha,
  copyFeedback,
}: {
  spec: SpecDocumentRecord | null;
  gateStatus: SpecGetRunArtifactsOutput["gateStatus"] | undefined;
  copyState: "idle" | "copied" | "failed";
  onCopySha: () => void;
  copyFeedback: string;
}): React.JSX.Element {
  const tddStatus: SpecDocumentRecord["tddLockStatus"] = spec !== null && gateStatus !== undefined
    ? gateStatus.tddRedConfirmed
      ? "red_confirmed"
      : spec.tddLockStatus === "green_violation" || spec.tddLockStatus === "error"
        ? spec.tddLockStatus
        : "pending"
    : spec?.tddLockStatus ?? "pending";
  return (
    <section className="go-card go-spec-section" aria-label="Executable Spec G2 and ADRs">
      <div className="go-card-head-row">
        <h3 className="go-section-title">Executable Spec (G2) &amp; ADRs</h3>
        {spec !== null ? (
          <span className="go-badge-row">
            <span className="go-badge go-badge-quality">{spec.scopeTier}</span>
            <TddStatusPill status={tddStatus} />
          </span>
        ) : null}
      </div>
      {spec === null ? (
        <p className="go-empty">No executable spec document is recorded for this run yet.</p>
      ) : (
        <>
          <p className="go-kv">
            <span>specMarkdownPath:</span> <code className="go-mono">{spec.specMarkdownPath}</code>
          </p>
          <p className="go-kv">
            <span>specSha256:</span>{" "}
            <code className="go-mono go-sha" title={spec.specSha256}>
              {spec.specSha256.slice(0, 12)}
            </code>{" "}
            <button type="button" className="go-btn go-btn-small" onClick={onCopySha}>
              Copy SHA
            </button>{" "}
            <span className="go-muted go-spec-copy-feedback" role="status" aria-live="polite">
              {copyState === "idle" ? "" : copyFeedback}
            </span>
          </p>
          <details className="go-spec-sha-details">
            <summary>Full specSha256</summary>
            <code className="go-mono go-sha">{spec.specSha256}</code>
          </details>
          <div className="go-spec-adrs">
            <h4 className="go-section-title">ADR IDs</h4>
            {spec.adrIds.length === 0 ? (
              <p className="go-empty">No ADRs are linked to this spec.</p>
            ) : (
              <div className="go-badge-row" aria-label="Linked ADR IDs">
                {spec.adrIds.map((adrId) => (
                  <span key={adrId} className="go-badge go-spec-adr-id">
                    {adrId}
                  </span>
                ))}
              </div>
            )}
          </div>
          <div className="go-spec-validation-contract">
            <h4 className="go-section-title">Validation Contract</h4>
            {spec.validationContract.length === 0 ? (
              <p className="go-empty">The spec has no validation promises.</p>
            ) : (
              <ValidationContractTable promises={spec.validationContract} />
            )}
          </div>
        </>
      )}
    </section>
  );
}

function ForkHistorySection({
  latestFork,
  g3Session,
  gateStatus,
}: {
  latestFork: SpecForkRecord | null;
  g3Session: CouncilSessionSummary | null;
  gateStatus: SpecGetRunArtifactsOutput["gateStatus"] | undefined;
}): React.JSX.Element {
  const gateLabel = gateStatus !== undefined
    ? "G3 gate " + (gateStatus.g3DfaPassed ? "passed" : "pending")
    : g3Session !== null
      ? "G3 gate " + g3Session.status
      : latestFork !== null
        ? "G3 evidence recorded"
        : "G3 gate pending";
  const gateBadgeClass = gateStatus !== undefined
    ? serverGateBadgeClass(gateStatus.g3DfaPassed)
    : g3Session !== null
      ? councilStatusBadgeClass(g3Session.status)
      : "go-badge go-spec-gate-pending";
  return (
    <section className="go-card go-spec-section" aria-label="SMART Fork-and-Diff and Agentproof DFA G3">
      <div className="go-card-head-row">
        <div>
          <h3 className="go-section-title">SMART Fork-and-Diff &amp; Agentproof DFA (G3)</h3>
          <p className="go-muted">Latest SMART mutation summary and G3 gate state.</p>
        </div>
        <span className={gateBadgeClass}>{gateLabel}</span>
      </div>

      {latestFork !== null ? (
        <div className="go-spec-latest-fork-summary" aria-label="Latest DAG fork summary">
          <h4 className="go-section-title">Latest DAG fork</h4>
          <div className="go-badge-row">
            <code className="go-mono" title={latestFork.forkId}>{latestFork.forkId}</code>
            <span className="go-badge go-spec-mutation-op">{latestFork.mutationOp}</span>
            <span className="go-badge">seq {latestFork.forkedAtSeq}</span>
            <span className="go-badge">
              reusable prefix {formatPercent(latestFork.diffSummary.reusablePrefixRatio)}
            </span>
          </div>
          <p className="go-kv">
            <span>resultingContractSha:</span>{" "}
            <code className="go-mono" title={latestFork.resultingContractSha}>
              {latestFork.resultingContractSha.slice(0, 12)}
            </code>{" "}
            <span className="go-muted">· {formatTimestamp(latestFork.createdAt)}</span>
          </p>
          <p className="go-muted go-spec-fork-reason">{latestFork.mutationPayload.reason}</p>
        </div>
      ) : null}

    </section>
  );
}

function CouncilSessionHistoryCard({
  sessions,
  total,
}: {
  sessions: readonly CouncilSessionSummary[];
  total: number;
}): React.JSX.Element {
  return (
    <article className="go-card go-spec-history-card" aria-label="Council Session History">
      <div className="go-card-head-row">
        <h4 className="go-section-title">Council Session History</h4>
        <span className="go-badge">{sessions.length} shown · total {total}</span>
      </div>
      {sessions.length === 0 ? (
        <p className="go-empty">No council sessions are recorded on this artifact page.</p>
      ) : (
        <ol className="go-node-list">
          {sessions.map((session) => (
            <li key={session.sessionId} className="go-node">
              <div className="go-node-head">
                <code className="go-mono" title={session.sessionId}>{session.sessionId}</code>
                <span className="go-badge">{session.gateStage}</span>
                <CouncilStatusBadge status={session.status} />
                <span className="go-run-meta">{formatTimestamp(session.updatedAt)}</span>
              </div>
            </li>
          ))}
        </ol>
      )}
    </article>
  );
}

function SpecVersionHistoryCard({
  specs,
  total,
}: {
  specs: readonly SpecDocumentRecord[];
  total: number;
}): React.JSX.Element {
  return (
    <article className="go-card go-spec-history-card" aria-label="Spec Version History">
      <div className="go-card-head-row">
        <h4 className="go-section-title">Spec Version History</h4>
        <span className="go-badge">{specs.length} shown · total {total}</span>
      </div>
      {specs.length === 0 ? (
        <p className="go-empty">No spec versions are recorded on this artifact page.</p>
      ) : (
        <ol className="go-node-list">
          {specs.map((spec) => (
            <li key={spec.specId} className="go-node">
              <div className="go-node-head">
                <span className="go-badge go-badge-quality">v{spec.version}</span>
                <code className="go-mono" title={spec.specId}>{spec.specId}</code>
                <span className={criticVerdictBadgeClass(spec.criticVerdict)}>
                  critic {spec.criticVerdict}
                </span>
                <TddStatusPill status={spec.tddLockStatus} />
              </div>
              <p className="go-kv">
                <span>specSha256:</span>{" "}
                <code className="go-mono" title={spec.specSha256}>
                  {spec.specSha256.slice(0, 12)}
                </code>{" "}
                <span className="go-run-meta">{formatTimestamp(spec.createdAt)}</span>
              </p>
            </li>
          ))}
        </ol>
      )}
    </article>
  );
}

function SmartForkHistoryCard({
  forks,
  total,
}: {
  forks: readonly SpecForkRecord[];
  total: number;
}): React.JSX.Element {
  return (
    <article className="go-card go-spec-history-card" aria-label="SMART Fork History">
      <div className="go-card-head-row">
        <h4 className="go-section-title">SMART Fork History</h4>
        <span className="go-badge">{forks.length} shown · total {total}</span>
      </div>
      {forks.length === 0 ? (
        <p className="go-empty">No SMART forks are recorded on this artifact page.</p>
      ) : (
        <ol className="go-node-list">
          {forks.map((fork) => (
            <li key={fork.forkId} className="go-node">
              <div className="go-node-head">
                <code className="go-mono" title={fork.forkId}>{fork.forkId}</code>
                <span className="go-badge go-spec-mutation-op">{fork.mutationOp}</span>
                <span className="go-badge">seq {fork.forkedAtSeq}</span>
                <span className="go-run-meta">{formatTimestamp(fork.createdAt)}</span>
              </div>
              <p className="go-kv">
                <span>resultingContractSha:</span>{" "}
                <code className="go-mono" title={fork.resultingContractSha}>
                  {fork.resultingContractSha.slice(0, 12)}
                </code>
              </p>
            </li>
          ))}
        </ol>
      )}
    </article>
  );
}

function PaginatedArtifactHistorySection({
  artifacts,
  totalSessions,
  totalSpecs,
  totalForks,
}: {
  artifacts: SpecGetRunArtifactsOutput;
  totalSessions: number;
  totalSpecs: number;
  totalForks: number;
}): React.JSX.Element {
  return (
    <section className="go-card go-spec-section" aria-label="Complete paginated artifact history">
      <div>
        <h3 className="go-section-title">Complete Artifact History</h3>
        <p className="go-muted">
          Compact rows for the current shared artifact page. The latest summaries above stay pinned to the newest
          council decision, spec, and fork on every page.
        </p>
      </div>
      <div className="go-grid">
        <CouncilSessionHistoryCard sessions={artifacts.sessions} total={totalSessions} />
        <SpecVersionHistoryCard specs={artifacts.specs} total={totalSpecs} />
        <SmartForkHistoryCard forks={artifacts.forks} total={totalForks} />
      </div>
    </section>
  );
}

function ModelFamilyInversion({
  spec,
}: {
  spec: SpecDocumentRecord;
}): React.JSX.Element {
  const report = spec.criticReport;
  if (report === null) {
    return <p className="go-empty">No Plan Critic report is recorded yet.</p>;
  }
  return (
    <div className="go-spec-model-inversion">
      <h4 className="go-section-title">Model-family inversion</h4>
      <div className="go-matrix go-spec-model-pair">
        <div className="go-matrix-cell go-spec-model-card">
          <span className="go-matrix-label go-spec-metric-label">chairmanModel</span>
          <code className="go-mono">{report.chairmanModel}</code>
          <span className="go-muted">chairmanProviderGroup: {report.chairmanProviderGroup}</span>
        </div>
        <div className="go-matrix-cell go-spec-model-card">
          <span className="go-matrix-label go-spec-metric-label">criticModel</span>
          <code className="go-mono">{report.criticModel}</code>
          <span className="go-muted">criticProviderGroup: {report.criticProviderGroup}</span>
        </div>
      </div>
      <span className={report.modelFamilyInverted ? "go-badge go-spec-inverted go-badge-outcome-pass" : "go-badge go-spec-not-inverted go-badge-outcome-fail"}>
        {report.modelFamilyInverted ? "model family inverted" : "model family collision"}
      </span>
    </div>
  );
}

function PlanCriticDetails({
  spec,
}: {
  spec: SpecDocumentRecord;
}): React.JSX.Element {
  const report = spec.criticReport;
  if (report === null) {
    return <p className="go-empty">The G4 Plan Critic has not produced a verdict yet.</p>;
  }
  const simplicity = report.simplicityAssessment;
  return (
    <>
      <h4 className="go-section-title">Karpathy Simplicity</h4>
      <div className="go-matrix go-spec-metrics-grid" aria-label="Karpathy Simplicity metrics">
        <div className="go-matrix-cell go-spec-metric">
          <span className="go-matrix-label go-spec-metric-label">estimatedLocDelta</span>
          <strong>{simplicity.estimatedLocDelta}</strong>
        </div>
        <div className="go-matrix-cell go-spec-metric">
          <span className="go-matrix-label go-spec-metric-label">promiseCount</span>
          <strong>{simplicity.promiseCount}</strong>
        </div>
        <div className="go-matrix-cell go-spec-metric">
          <span className="go-matrix-label go-spec-metric-label">locPerPromise</span>
          <strong>{formatNumber(simplicity.locPerPromise)}</strong>
        </div>
        <div className="go-matrix-cell go-spec-metric">
          <span className="go-matrix-label go-spec-metric-label">simplicityPass</span>
          <span className={simplicity.simplicityPass ? "go-badge go-badge-outcome-pass" : "go-badge go-badge-outcome-fail"}>
            {simplicity.simplicityPass ? "pass" : "fail"}
          </span>
        </div>
      </div>

      <div className="go-spec-findings">
        <h4 className="go-section-title">Anti-Bloat findings</h4>
        {report.antiBloatFindings.length === 0 ? (
          <p className="go-empty">No Anti-Bloat findings.</p>
        ) : (
          <ul className="go-list">
            {report.antiBloatFindings.map((finding, index) => (
              <li key={finding.code + ":" + String(index)} className="go-list-item">
                <span className="go-badge go-spec-finding-code">{finding.code}</span> {finding.detail}
              </li>
            ))}
          </ul>
        )}
      </div>

      {simplicity.simplificationSuggestions.length > 0 ? (
        <div className="go-spec-suggestions">
          <h4 className="go-section-title">Simplification suggestions</h4>
          <ul className="go-list">
            {simplicity.simplificationSuggestions.map((suggestion, index) => (
              <li key={suggestion + ":" + String(index)} className="go-list-item">
                {suggestion}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {report.blockingReasons.length > 0 ? (
        <p className="go-kv">
          <span>Blocking reasons:</span> <span className="go-blockers">{report.blockingReasons.join("; ")}</span>
        </p>
      ) : null}
    </>
  );
}

function TddLockDetails({
  spec,
}: {
  spec: SpecDocumentRecord;
}): React.JSX.Element {
  const receipt = spec.tddReceipt;
  return (
    <div className="go-spec-tdd-lock">
      <div className="go-card-head-row">
        <h4 className="go-section-title">TDD Fail-First Lock</h4>
        <TddStatusPill status={spec.tddLockStatus} />
      </div>
      {receipt === null ? (
        <p className="go-empty">No fail-first receipt is recorded yet.</p>
      ) : (
        <>
          <p className="go-kv">
            <span>Receipt:</span> <span><strong>{receipt.status}</strong> — {receipt.summary}</span>
          </p>
          <p className="go-kv">
            <span>Base commit:</span> <code className="go-mono">{receipt.baseCommitSha}</code>
          </p>
          {receipt.promiseChecks.length === 0 ? (
            <p className="go-empty">No per-promise checks were launched.</p>
          ) : (
            <div className="go-spec-table-wrap">
              <table className="go-spec-table">
                <caption>Per-promise fail-first checks</caption>
                <thead>
                  <tr>
                    <th scope="col">Promise</th>
                    <th scope="col">Command</th>
                    <th scope="col">Exit code</th>
                    <th scope="col">Duration</th>
                    <th scope="col">Timeout</th>
                  </tr>
                </thead>
                <tbody>
                  {receipt.promiseChecks.map((check, index) => (
                    <tr key={check.promiseId + ":" + check.command + ":" + String(index)}>
                      <td>
                        <code className="go-mono">{check.promiseId}</code>
                      </td>
                      <td>
                        <code className="go-mono">{check.command}</code>
                      </td>
                      <td>{check.exitCode === null ? "—" : check.exitCode}</td>
                      <td>{check.durationMs} ms</td>
                      <td>{check.timedOut ? "yes" : "no"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="go-spec-regression-summary">
            <h5 className="go-section-title">Regression check summary</h5>
            {receipt.regressionChecks.length === 0 ? (
              <p className="go-empty">No regression checks were configured.</p>
            ) : (
              <ul className="go-list">
                {receipt.regressionChecks.map((check, index) => (
                  <li key={check.label + ":" + check.command + ":" + String(index)} className="go-list-item">
                    <strong>{check.label}</strong> — exit {check.exitCode === null ? "—" : check.exitCode} · {check.durationMs} ms
                    {check.timedOut ? " · timed out" : ""} · <code className="go-mono">{check.command}</code>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function PlanCriticAndTddSection({
  spec,
  gateStatus,
}: {
  spec: SpecDocumentRecord | null;
  gateStatus: SpecGetRunArtifactsOutput["gateStatus"] | undefined;
}): React.JSX.Element {
  const authoritativeSpec = spec !== null && gateStatus !== undefined
    ? {
      ...spec,
      criticVerdict: gateStatus.g4CriticApproved
        ? "approved" as const
        : spec.criticVerdict === "rejected"
          ? "rejected" as const
          : "pending" as const,
      tddLockStatus: gateStatus.tddRedConfirmed
        ? "red_confirmed" as const
        : spec.tddLockStatus === "green_violation" || spec.tddLockStatus === "error"
          ? spec.tddLockStatus
          : "pending" as const,
    }
    : spec;
  return (
    <section className="go-card go-spec-section" aria-label="Plan Critic G4 and TDD Fail-First Lock">
      <div className="go-card-head-row">
        <h3 className="go-section-title">Plan Critic (G4) &amp; TDD Fail-First Lock</h3>
        {authoritativeSpec !== null ? (
          <span className={criticVerdictBadgeClass(authoritativeSpec.criticVerdict)}>
            critic {authoritativeSpec.criticVerdict}
          </span>
        ) : null}
      </div>
      {authoritativeSpec === null ? (
        <p className="go-empty">G4 critic and TDD lock evidence will appear after an executable spec is generated.</p>
      ) : (
        <>
          <ModelFamilyInversion spec={authoritativeSpec} />
          <PlanCriticDetails spec={authoritativeSpec} />
          <TddLockDetails spec={authoritativeSpec} />
        </>
      )}
    </section>
  );
}

export function SpecPlannerTab(props: SpecPlannerTabProps): React.JSX.Element {
  const { runId, onRefreshRuns } = props;
  const rpc = useRpc<typeof m4RpcContract>();
  const idPrefix = useId();
  const [artifacts, setArtifacts] = useState<SpecGetRunArtifactsOutput | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [offset, setOffset] = useState(0);
  const [offsetRunId, setOffsetRunId] = useState(runId);
  if (offsetRunId !== runId) {
    setOffsetRunId(runId);
    setOffset(0);
  }
  const requestRef = useRef(0);
  const copyResetRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadArtifacts = useCallback(async () => {
    const requestId = ++requestRef.current;
    if (runId === null) {
      setArtifacts(null);
      setError("");
      setLoading(false);
      return;
    }
    setArtifacts(null);
    setError("");
    setLoading(true);
    try {
      const result = await rpc.call("specGetRunArtifacts", { runId, limit: PAGE_SIZE, offset });
      if (requestId === requestRef.current) {
        setArtifacts(result);
      }
    } catch (err) {
      if (requestId === requestRef.current) {
        const message = errorMessage(err, "Failed to load spec planner artifacts.");
        setError(message);
        console.warn("[SpecPlannerTab.rpc]", { action: "specGetRunArtifacts", message });
      }
    } finally {
      if (requestId === requestRef.current) {
        setLoading(false);
      }
    }
  }, [runId, rpc, offset]);

  useEffect(() => {
    void loadArtifacts();
  }, [loadArtifacts]);

  useEffect(() => {
    return () => {
      if (copyResetRef.current !== null) {
        clearTimeout(copyResetRef.current);
      }
    };
  }, []);

  useEffect(() => {
    setCopyState("idle");
  }, [artifacts?.latestSpec?.specSha256]);

  const handleRealtime = useCallback(
    (payload: unknown) => {
      if (runId !== null && isSpecRefreshPayload(payload, runId)) {
        void loadArtifacts();
      }
    },
    [loadArtifacts, runId],
  );
  useRealtime("graph-orchestrator", handleRealtime);

  const handleRefresh = useCallback(() => {
    void loadArtifacts();
    onRefreshRuns?.();
  }, [loadArtifacts, onRefreshRuns]);

  const latestSessions = useMemo(
    () => (artifacts === null ? [] : activeCouncilSessions(artifacts)),
    [artifacts],
  );
  const latestCouncilSession = useMemo(
    () => latestSession(latestSessions),
    [latestSessions],
  );
  const synthesis = useMemo(
    () => latestSynthesis(latestSessions),
    [latestSessions],
  );
  const g3Session = useMemo(
    () => latestSession(latestSessions, "G3_dag"),
    [latestSessions],
  );
  const latestFork = useMemo(
    () => (artifacts === null ? null : latestArtifactFork(artifacts)),
    [artifacts],
  );
  const latestSpec = artifacts?.latestSpec ?? null;
  const totalSessions = artifacts?.totals?.sessions ?? artifacts?.sessions.length ?? 0;
  const totalSpecs = artifacts?.totals?.specs ?? artifacts?.specs.length ?? 0;
  const totalForks = artifacts?.totals?.forks ?? artifacts?.forks.length ?? 0;
  const maxTotal = Math.max(totalSessions, totalSpecs, totalForks);
  const hasNextPage = artifacts !== null && (
    artifacts.totals !== undefined
      ? offset + PAGE_SIZE < maxTotal
      : artifacts.sessions.length === PAGE_SIZE || artifacts.specs.length === PAGE_SIZE || artifacts.forks.length === PAGE_SIZE
  );
  const showPagination = artifacts !== null && (
    maxTotal > PAGE_SIZE ||
    offset > 0 ||
    (artifacts.totals === undefined && hasNextPage)
  );
  const paginationStart = maxTotal === 0 ? 0 : Math.min(offset + 1, maxTotal);
  const paginationEnd = Math.min(offset + PAGE_SIZE, maxTotal);
  const copyFeedback = copyState === "copied" ? "Copied to clipboard." : "Copy unavailable; the full SHA remains selectable.";

  const handleCopySpecSha = useCallback(() => {
    if (latestSpec === null) {
      return;
    }
    void copyTextToClipboard(latestSpec.specSha256).then((copied) => {
      setCopyState(copied ? "copied" : "failed");
      if (copyResetRef.current !== null) {
        clearTimeout(copyResetRef.current);
      }
      copyResetRef.current = setTimeout(() => setCopyState("idle"), 2400);
    });
  }, [latestSpec]);

  return (
    <section className="go-memory-hub go-spec-planner" aria-labelledby={idPrefix + "-title"}>
      <header className="go-memory-header go-spec-header">
        <div className="go-card-head-row">
          <div>
            <h2 id={idPrefix + "-title"} className="go-card-title">
              Spec Planner &amp; Product Council
            </h2>
            <p className="go-muted">
              Inspect council deliberation, executable specs, SMART DAG forks, G4 criticism, and fail-first evidence.
            </p>
          </div>
          <button type="button" className="go-btn" onClick={handleRefresh} disabled={loading}>
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </header>

      {runId === null ? (
        <div className="go-card go-spec-empty-state">
          <h3 className="go-section-title">No run selected</h3>
          <p className="go-empty">
            Select a run in the Runs &amp; Routes tab to inspect its Product Council, executable spec, fork history,
            critic verdict, and TDD lock.
          </p>
        </div>
      ) : (
        <>
          {error !== "" ? (
            <div className="go-error" role="alert">
              {error}
            </div>
          ) : null}
          {loading ? <p className="go-loading">Loading spec planner artifacts…</p> : null}
          {!loading && artifacts === null && error === "" ? (
            <p className="go-empty">No spec planner artifacts are available for this run.</p>
          ) : null}
          {artifacts !== null ? (
            <>
              <CouncilSummarySection
                artifacts={artifacts}
                activeSessions={latestSessions}
                session={latestCouncilSession}
              />
              <ScopeLadderSection synthesis={synthesis} selectedScopeTier={latestSpec?.scopeTier ?? null} />
              <SpecDocumentSection
                spec={latestSpec}
                gateStatus={artifacts.gateStatus}
                copyState={copyState}
                copyFeedback={copyFeedback}
                onCopySha={handleCopySpecSha}
              />
              <ForkHistorySection
                latestFork={latestFork}
                g3Session={g3Session}
                gateStatus={artifacts.gateStatus}
              />
              <PlanCriticAndTddSection spec={latestSpec} gateStatus={artifacts.gateStatus} />
              <PaginatedArtifactHistorySection
                artifacts={artifacts}
                totalSessions={totalSessions}
                totalSpecs={totalSpecs}
                totalForks={totalForks}
              />
              {showPagination ? (
                <nav className="go-card go-spec-section go-spec-artifact-pagination" aria-label="Spec artifact history pagination">
                  <div className="go-card-head-row">
                    <div>
                      <span className="go-badge">
                        Showing {paginationStart}–{paginationEnd} of {maxTotal}
                      </span>{" "}
                      <span className="go-muted">
                        sessions {totalSessions} · specs {totalSpecs} · forks {totalForks}
                      </span>
                    </div>
                    <div className="go-badge-row">
                      <button
                        type="button"
                        className="go-btn go-btn-small"
                        disabled={loading || offset === 0}
                        onClick={() => setOffset(current => Math.max(0, current - PAGE_SIZE))}
                      >
                        Previous
                      </button>
                      <button
                        type="button"
                        className="go-btn go-btn-small"
                        disabled={loading || !hasNextPage}
                        onClick={() => setOffset(current => current + PAGE_SIZE)}
                      >
                        Next
                      </button>
                    </div>
                  </div>
                </nav>
              ) : null}
            </>
          ) : null}
        </>
      )}
    </section>
  );
}
