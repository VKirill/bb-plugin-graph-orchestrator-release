import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type {
  CandidateStatus,
  DistillerFailureRegime,
  DistillerGetOverviewOutput,
  DistillerRegimeHistogram,
  DistillerRegimeRunRecord,
  DistillerSourceKind,
  DistillerTrainingEventRecord,
  RepairSeamKind,
  SkillEvolutionCandidateRecord,
} from "@/src/contracts/distiller-schemas";
import type { m7RpcContract } from "@/src/contracts/rpc";
import { NightLessonsCard } from "@/src/modules/night-reviewer/ui";

export interface SleepDistillerTabProps {
  onRefreshRuns?: () => void;
}

type RouteFilter = "all" | "feature" | "fix" | "docs" | "research";
type BudgetTone = "ok" | "near" | "over";

const ROUTE_FILTER_OPTIONS: readonly { value: RouteFilter; label: string }[] = [
  { value: "all", label: "All routes" },
  { value: "feature", label: "feature" },
  { value: "fix", label: "fix" },
  { value: "docs", label: "docs" },
  { value: "research", label: "research" },
];

const FAILURE_REGIMES: readonly DistillerFailureRegime[] = [
  "skill_gap",
  "prompt_ambiguity",
  "context_crowding",
  "judge_wrong",
  "rubric_wrong",
  "env_wall",
];

const REGIME_REACHABILITY: Readonly<Record<DistillerFailureRegime, readonly RepairSeamKind[]>> = {
  skill_gap: ["evolve_block_skill"],
  prompt_ambiguity: ["evolve_block_skill"],
  context_crowding: ["context_packer_rule"],
  judge_wrong: ["critic_rubric"],
  rubric_wrong: ["critic_rubric"],
  env_wall: [],
};

const EMPTY_HISTOGRAM: DistillerRegimeHistogram = {
  skill_gap: 0,
  prompt_ambiguity: 0,
  context_crowding: 0,
  judge_wrong: 0,
  rubric_wrong: 0,
  env_wall: 0,
};

const SOURCE_KIND_LABELS: Record<DistillerSourceKind, string> = {
  owner_pushback: "owner_pushback",
  editorial_correction: "editorial_correction",
  run_pass: "run_pass",
  run_fail: "run_fail",
  review_return: "review_return",
};

const STATUS_LABELS: Record<CandidateStatus, string> = {
  promoted: "promoted",
  withheld_split_required: "withheld_split_required",
  confirm_rejected: "confirm_rejected",
  discarded: "discarded",
  retired_saturated: "retired_saturated",
  static_rejected: "static_rejected",
  draft: "draft",
};

const EVOLVE_BLOCK_MAX_CHARS = 8000;
const NAMS_MIN_GROUNDING_SCORE = 0.9;
const CONFIRM_NOISE_FLOOR = 0.02;

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message !== "" ? error.message : fallback;
}

function formatTimestamp(timestamp: number): string {
  return new Date(timestamp).toISOString();
}

function formatScore(value: number): string {
  return value.toFixed(3);
}

function formatSignedNumber(value: number, digits = 3): string {
  return (value >= 0 ? "+" : "") + value.toFixed(digits);
}

function formatNullableDelta(value: number | null): string {
  return value === null ? "not measured" : formatSignedNumber(value);
}

function formatNullableIntegerDelta(value: number | null): string {
  return value === null ? "not measured" : formatSignedNumber(value, 0);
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

function isDistillerRealtimePayload(payload: unknown): boolean {
  const kind = payloadEventKind(payload);
  return kind !== null && kind.startsWith("distiller.");
}

function budgetTone(charCount: number): BudgetTone {
  if (charCount > EVOLVE_BLOCK_MAX_CHARS) {
    return "over";
  }
  if (charCount >= EVOLVE_BLOCK_MAX_CHARS * 0.9) {
    return "near";
  }
  return "ok";
}

function budgetWidth(charCount: number): string {
  return String(Math.min(100, Math.max(0, (charCount / EVOLVE_BLOCK_MAX_CHARS) * 100))) + "%";
}

function latestRegimeRun(runs: readonly DistillerRegimeRunRecord[]): DistillerRegimeRunRecord | null {
  let latest: DistillerRegimeRunRecord | null = null;
  for (const run of runs) {
    if (latest === null || run.createdAt >= latest.createdAt) {
      latest = run;
    }
  }
  return latest;
}

function RegimeHistogramPanel({
  histogram,
  latestRun,
}: {
  histogram: DistillerRegimeHistogram;
  latestRun: DistillerRegimeRunRecord | null;
}): React.JSX.Element {
  const maxCount = Math.max(1, ...FAILURE_REGIMES.map((regime) => histogram[regime]));
  return (
    <section className="go-card go-distiller-section" aria-label="Failure-regime histogram and named walls">
      <div className="go-card-head-row">
        <div>
          <h3 className="go-section-title">Failure-Regime Histogram &amp; Named Walls</h3>
          <p className="go-muted">
            Six failure regimes are routed only into explicitly reachable repair seams; environment walls remain named, non-reachable walls.
          </p>
        </div>
        <span className="go-badge">6 regimes</span>
      </div>

      <div className="go-distiller-histogram-grid">
        {FAILURE_REGIMES.map((regime) => {
          const count = histogram[regime];
          const seams = REGIME_REACHABILITY[regime];
          const width = String((count / maxCount) * 100) + "%";
          return (
            <article key={regime} className={"go-distiller-regime-card go-distiller-regime-" + regime}>
              <div className="go-distiller-regime-head">
                <strong>{regime}</strong>
                <span className="go-distiller-count" aria-label={String(count) + " captured events"}>
                  {count}
                </span>
              </div>
              <div
                className="go-distiller-histogram-bar"
                role="img"
                aria-label={regime + " count " + String(count)}
              >
                <span style={{ width }} />
              </div>
              <div className="go-distiller-seams" aria-label={"Repair seams for " + regime}>
                {seams.length === 0 ? (
                  <span className="go-distiller-wall-pill">Non-reachable / Named Wall</span>
                ) : (
                  seams.map((seam) => (
                    <span key={seam} className={"go-distiller-reach-pill go-distiller-seam-" + seam}>
                      {seam}
                    </span>
                  ))
                )}
              </div>
            </article>
          );
        })}
      </div>

      <aside className="go-distiller-run-summary" aria-label="Latest distiller regime run summary">
        <div className="go-distiller-run-summary-head">
          <h4 className="go-section-title">Latest distiller_regime_runs summary</h4>
          {latestRun !== null ? (
            <span className="go-badge">{latestRun.routeKind}</span>
          ) : null}
        </div>
        {latestRun === null ? (
          <p className="go-empty">No distiller regime runs have been recorded for this filter yet.</p>
        ) : (
          <dl className="go-distiller-run-grid">
            <div>
              <dt>stopReason</dt>
              <dd><code className="go-mono">{latestRun.stopReason}</code></dd>
            </div>
            <div>
              <dt>namedWall</dt>
              <dd><code className="go-mono">{latestRun.namedWall}</code></dd>
            </div>
            <div>
              <dt>score</dt>
              <dd>
                <strong>{formatScore(latestRun.baselineScore)}</strong>
                <span aria-hidden="true"> → </span>
                <strong>{formatScore(latestRun.finalScore)}</strong>
              </dd>
            </div>
            <div>
              <dt>promotions</dt>
              <dd>
                <strong>{latestRun.promotionsCount} / {latestRun.maxPromotionsCap}</strong>
              </dd>
            </div>
            <div>
              <dt>createdAt</dt>
              <dd>{formatTimestamp(latestRun.createdAt)}</dd>
            </div>
            <div>
              <dt>distillRunId</dt>
              <dd><code className="go-mono">{latestRun.distillRunId}</code></dd>
            </div>
          </dl>
        )}
      </aside>
    </section>
  );
}

function EditorialTriple({ event }: { event: DistillerTrainingEventRecord }): React.JSX.Element | null {
  const hasTriple = event.badExample !== null || event.whyExplanation !== null || event.goodExample !== null;
  if (!hasTriple) {
    return null;
  }
  return (
    <div className="go-distiller-editorial-triple" aria-label="Bad why good editorial triple">
      <div className="go-distiller-editorial-cell go-distiller-editorial-bad">
        <strong>Bad:</strong>
        <pre>{event.badExample ?? "—"}</pre>
      </div>
      <div className="go-distiller-editorial-cell go-distiller-editorial-why">
        <strong>Why:</strong>
        <pre>{event.whyExplanation ?? "—"}</pre>
      </div>
      <div className="go-distiller-editorial-cell go-distiller-editorial-good">
        <strong>Good:</strong>
        <pre>{event.goodExample ?? "—"}</pre>
      </div>
    </div>
  );
}

function TrainingEventCard({ event }: { event: DistillerTrainingEventRecord }): React.JSX.Element {
  return (
    <article className="go-distiller-event">
      <div className="go-distiller-event-head">
        <span className={"go-badge go-distiller-source-" + event.sourceKind}>
          {SOURCE_KIND_LABELS[event.sourceKind]}
        </span>
        <span className="go-badge">{event.routeKind}</span>
        <span className={"go-badge go-distiller-regime-pill go-distiller-regime-pill-" + event.failureRegime}>
          {event.failureRegime}
        </span>
        <time dateTime={formatTimestamp(event.createdAt)}>{formatTimestamp(event.createdAt)}</time>
      </div>
      <div className="go-distiller-event-meta">
        <span>event <code className="go-mono">{event.eventId}</code></span>
        {event.runId !== null ? <span>run <code className="go-mono">{event.runId}</code></span> : null}
      </div>
      <EditorialTriple event={event} />
    </article>
  );
}

function RejectionReasons({ reasons }: { reasons: readonly string[] }): React.JSX.Element | null {
  if (reasons.length === 0) {
    return null;
  }
  return (
    <div className="go-distiller-rejections">
      <strong>Rejection reasons</strong>
      <ul>
        {reasons.map((reason) => (
          <li key={reason}><code className="go-mono">{reason}</code></li>
        ))}
      </ul>
    </div>
  );
}

function CandidateCard({ candidate }: { candidate: SkillEvolutionCandidateRecord }): React.JSX.Element {
  const tone = budgetTone(candidate.charCount);
  const factScore = candidate.factscore2x2;
  const withheld = candidate.status === "withheld_split_required";
  return (
    <article className={"go-distiller-candidate go-distiller-candidate-" + candidate.status}>
      <div className="go-distiller-candidate-head">
        <div className="go-distiller-candidate-title">
          <span className="go-muted">Target skill</span>
          <code className="go-mono">{candidate.targetSkillPath}</code>
        </div>
        <div className="go-distiller-pill-row">
          <span className={"go-badge go-distiller-scope-" + candidate.poolScope}>{candidate.poolScope}</span>
          <span className="go-badge">{candidate.routeKind}</span>
          <span className={"go-badge go-distiller-regime-pill go-distiller-regime-pill-" + candidate.targetRegime}>
            {candidate.targetRegime}
          </span>
          <span className={"go-badge go-distiller-seam-badge go-distiller-seam-" + candidate.seamKind}>
            {candidate.seamKind}
          </span>
          <span className={"go-badge go-distiller-status-" + candidate.status}>
            {STATUS_LABELS[candidate.status]}
          </span>
        </div>
      </div>

      <div className={"go-distiller-budget go-distiller-budget-" + tone}>
        <div className="go-distiller-budget-head">
          <span>EVOLVE-BLOCK char budget</span>
          <strong>{candidate.charCount} / {EVOLVE_BLOCK_MAX_CHARS}</strong>
        </div>
        <div
          className="go-distiller-budget-track"
          role="progressbar"
          aria-label="EVOLVE-BLOCK character budget"
          aria-valuemin={0}
          aria-valuemax={EVOLVE_BLOCK_MAX_CHARS}
          aria-valuenow={Math.min(candidate.charCount, EVOLVE_BLOCK_MAX_CHARS)}
        >
          <span style={{ width: budgetWidth(candidate.charCount) }} />
        </div>
        {tone !== "ok" ? (
          <p className="go-distiller-budget-warning">
            {tone === "over"
              ? "Budget exceeded: the candidate must be pruned before promotion."
              : "Near budget: keep only novel, holdout-useful claims."}
          </p>
        ) : null}
      </div>

      <div className="go-distiller-candidate-grid">
        <div className="go-distiller-factscore" aria-label="Intel 2 by 2 FActScore counts">
          <span className="go-distiller-metric-label">Intel 2×2 FActScore</span>
          <div className="go-distiller-factscore-cells">
            <div className="go-distiller-kept">
              <span>kept</span>
              <strong>{factScore.keptClaimCount}</strong>
            </div>
            <div className="go-distiller-pruned">
              <span>pruned</span>
              <strong>{factScore.prunedClaimCount}</strong>
            </div>
          </div>
        </div>

        <div className="go-distiller-deltas" aria-label="Promotion deltas and noise floor">
          <div>
            <span className="go-distiller-metric-label">confirmDelta vs +{CONFIRM_NOISE_FLOOR.toFixed(2)} noise floor</span>
            <strong>
              {formatNullableDelta(candidate.confirmDelta)} vs {formatSignedNumber(candidate.confirmThreshold)} floor
            </strong>
          </div>
          <div>
            <span className="go-distiller-metric-label">optimizeDelta</span>
            <strong>{formatNullableDelta(candidate.optimizeDelta)}</strong>
          </div>
          <div>
            <span className="go-distiller-metric-label">targetRegimeDelta</span>
            <strong>{formatNullableIntegerDelta(candidate.targetRegimeDelta)}</strong>
          </div>
        </div>
      </div>

      {withheld ? (
        <div className="go-distiller-nams-banner" role="status">
          <div>
            <strong>NAMS Withheld — split required</strong>
            <p>
              Split this broad skill into focused route-scoped sub-skills with grounding ≥ {NAMS_MIN_GROUNDING_SCORE.toFixed(2)},
              coverage ≥ 0.60, and at least 3 grounded steps.
            </p>
          </div>
          <RejectionReasons reasons={candidate.rejectionReasons} />
        </div>
      ) : null}

      {!withheld ? <RejectionReasons reasons={candidate.rejectionReasons} /> : null}

      <div className="go-distiller-candidate-footer">
        <span>candidate <code className="go-mono">{candidate.candidateId}</code></span>
        <span>created {formatTimestamp(candidate.createdAt)}</span>
        {candidate.parentCandidateId !== null ? (
          <span>parent <code className="go-mono">{candidate.parentCandidateId}</code></span>
        ) : null}
      </div>
    </article>
  );
}

export function SleepDistillerTab({ onRefreshRuns }: SleepDistillerTabProps): React.JSX.Element {
  const rpc = useRpc<typeof m7RpcContract>();
  const idPrefix = useId();
  const [routeFilter, setRouteFilter] = useState<RouteFilter>("all");
  const [lessonsRefresh, setLessonsRefresh] = useState(0);
  const [overview, setOverview] = useState<DistillerGetOverviewOutput | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string>("");
  const requestRef = useRef(0);

  const loadOverview = useCallback(
    async (options?: { silent?: boolean }) => {
      const requestId = ++requestRef.current;
      if (options?.silent !== true) {
        setLoading(true);
      }
      setError("");
      try {
        const result = await rpc.call("distillerGetOverview", {
          limit: 50,
          ...(routeFilter === "all" ? {} : { routeKind: routeFilter }),
        });
        if (requestId === requestRef.current) {
          setOverview(result);
        }
      } catch (err) {
        if (requestId === requestRef.current) {
          const message = errorMessage(err, "Failed to load the sleep distiller overview.");
          setError(message);
          console.warn("[SleepDistillerTab.rpc]", { action: "distillerGetOverview", message });
        }
      } finally {
        if (requestId === requestRef.current) {
          setLoading(false);
        }
      }
    },
    [routeFilter, rpc],
  );

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const handleRealtime = useCallback(
    (payload: unknown) => {
      if (isDistillerRealtimePayload(payload)) {
        void loadOverview({ silent: true });
      }
    },
    [loadOverview],
  );
  useRealtime("graph-orchestrator", handleRealtime);

  const handleRefresh = useCallback(() => {
    setLessonsRefresh((value) => value + 1);
    void loadOverview();
    onRefreshRuns?.();
  }, [loadOverview, onRefreshRuns]);

  const histogram = overview?.histogram ?? EMPTY_HISTOGRAM;
  const latestRun = useMemo(() => latestRegimeRun(overview?.runs ?? []), [overview?.runs]);
  const events = useMemo(
    () => [...(overview?.events ?? [])].sort((left, right) => right.createdAt - left.createdAt),
    [overview?.events],
  );
  const candidates = useMemo(
    () => [...(overview?.candidates ?? [])].sort((left, right) => right.createdAt - left.createdAt),
    [overview?.candidates],
  );

  return (
    <section className="go-distiller" aria-labelledby={idPrefix + "-title"}>
      <header className="go-distiller-header">
        <div className="go-card-head-row">
          <div>
            <h2 id={idPrefix + "-title"} className="go-card-title">
              Sleep-Time Skill Distiller
            </h2>
            <p className="go-muted">
              Inspect Pass + Fail training events, regime reachability, editorial corrections, and strict EVOLVE-BLOCK promotion evidence.
            </p>
          </div>
          <div className="go-distiller-toolbar">
            <label htmlFor={idPrefix + "-route-filter"}>Route filter</label>
            <select
              id={idPrefix + "-route-filter"}
              value={routeFilter}
              onChange={(event) => setRouteFilter(event.target.value as RouteFilter)}
            >
              {ROUTE_FILTER_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
            <button type="button" className="go-btn" onClick={handleRefresh} disabled={loading}>
              {loading ? "Refreshing…" : "Refresh"}
            </button>
          </div>
        </div>
      </header>

      {error !== "" ? (
        <div className="go-error" role="alert">
          {error}
        </div>
      ) : null}
      {loading && overview === null ? <p className="go-loading">Loading sleep distiller overview…</p> : null}

      <NightLessonsCard refreshKey={lessonsRefresh} />
      <RegimeHistogramPanel histogram={histogram} latestRun={latestRun} />

      <section className="go-card go-distiller-section" aria-label="Distiller training events">
        <div className="go-card-head-row">
          <div>
            <h3 className="go-section-title">Training Events (Pass + Fail &amp; owner_pushback)</h3>
            <p className="go-muted">
              Captured correction-as-data events keep owner pushback, editorial triples, route outcomes, and review returns auditable.
            </p>
          </div>
          <span className="go-badge">{events.length} events</span>
        </div>
        {events.length === 0 ? (
          <p className="go-empty">No training events have been captured for this route filter yet.</p>
        ) : (
          <div className="go-distiller-event-list">
            {events.map((event) => (
              <TrainingEventCard key={event.eventId} event={event} />
            ))}
          </div>
        )}
      </section>

      <section className="go-card go-distiller-section" aria-label="Skill evolution candidates">
        <div className="go-card-head-row">
          <div>
            <h3 className="go-section-title">Skill Evolution Candidates (general / env_specific)</h3>
            <p className="go-muted">
              Every candidate carries its target seam, FActScore pruning evidence, confirm noise floor, and promotion or rejection status.
            </p>
          </div>
          <span className="go-badge">{candidates.length} candidates</span>
        </div>
        {candidates.length === 0 ? (
          <p className="go-empty">No skill evolution candidates are available for this route filter yet.</p>
        ) : (
          <div className="go-distiller-candidate-list">
            {candidates.map((candidate) => (
              <CandidateCard key={candidate.candidateId} candidate={candidate} />
            ))}
          </div>
        )}
      </section>
    </section>
  );
}
