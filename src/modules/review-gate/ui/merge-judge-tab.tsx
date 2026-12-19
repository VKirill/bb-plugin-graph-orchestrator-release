import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type {
  HumanMergeDecision,
  MergeLane,
  ReviewCycleRecord,
  ReviewFindingRecord,
  ReviewGetRunCyclesOutput,
  Stage0CheckOutcome,
  Stage0GitleaksOutcome,
} from "@/src/contracts/review-schemas";
import type { m6RpcContract } from "@/src/contracts/rpc";

export interface MergeJudgeTabProps {
  runId: string | null;
  onRefreshRuns?: () => void;
}

type ReviewCycleBundle = ReviewGetRunCyclesOutput["cycles"][number];

const LANE_LABELS: Record<MergeLane, string> = {
  green_auto: "Green Auto-Advance",
  yellow_60s_card: "Yellow 60s Evidence Card",
  red_hard_escalation: "Red Hard Escalation",
  pending: "Pending Verdict",
};

const HUMAN_DECISION_LABELS: Record<HumanMergeDecision, string> = {
  approved: "Approve",
  returned: "Return for Fix",
  closed_in_words: "Close in Words",
};

const SEVERITY_ORDER: Record<ReviewFindingRecord["severity"], number> = {
  blocker: 0,
  major: 1,
  minor: 2,
  nit: 3,
};

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message !== "" ? error.message : fallback;
}

function formatTimestamp(timestamp: number): string {
  return timestamp === 0 ? "never" : new Date(timestamp).toISOString();
}

function formatPercent(value: number): string {
  return new Intl.NumberFormat("en-US", {
    maximumFractionDigits: 1,
    style: "percent",
  }).format(value);
}

function shortHash(hash: string, visibleCharacters = 8): string {
  if (hash === "") {
    return "none";
  }
  return hash.length <= visibleCharacters ? hash : hash.slice(0, visibleCharacters) + "…";
}

function shortAcceptanceKey(key: string): string {
  return key.slice(0, 12) + "…";
}

function laneClass(lane: MergeLane): string {
  if (lane === "green_auto") {
    return "go-lane-green";
  }
  if (lane === "yellow_60s_card") {
    return "go-lane-yellow";
  }
  if (lane === "red_hard_escalation") {
    return "go-lane-red";
  }
  return "go-lane-pending";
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

function isReviewRefreshPayload(payload: unknown, runId: string): boolean {
  const kind = payloadEventKind(payload);
  if (kind === null || !kind.startsWith("review.")) {
    return false;
  }
  return payloadStringField(payload, "runId") === runId;
}

function checkPresentation(check: Stage0CheckOutcome): { label: string; className: string } {
  if (!check.launched) {
    return { label: "not launched", className: "go-review-check-neutral" };
  }
  if (check.exitCode === 0) {
    return { label: "pass", className: "go-review-check-pass" };
  }
  return {
    label: "fail" + (check.exitCode === null ? "" : " · exit " + String(check.exitCode)),
    className: "go-review-check-fail",
  };
}

function gitleaksPresentation(check: Stage0GitleaksOutcome): { label: string; className: string } {
  if (!check.launched) {
    return { label: "not launched", className: "go-review-check-neutral" };
  }
  if (check.findingsCount === null) {
    return { label: "findings unknown", className: "go-review-check-warn" };
  }
  if (check.findingsCount === 0) {
    return { label: "pass", className: "go-review-check-pass" };
  }
  return { label: "secrets detected", className: "go-review-check-fail" };
}

function findingLocation(finding: ReviewFindingRecord): string {
  return finding.filePath + ":" + (finding.lineStart === null ? "ungrounded" : String(finding.lineStart));
}

function confirmedFindingSort(left: ReviewFindingRecord, right: ReviewFindingRecord): number {
  const severityDelta = SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity];
  if (severityDelta !== 0) {
    return severityDelta;
  }
  return left.createdAt - right.createdAt;
}

function trunkCarryPresentation(cycle: ReviewCycleRecord): {
  label: string;
  className: string;
  reason: string;
} {
  if (cycle.trunkCarryEligible === true) {
    return {
      label: "trunk-carry: eligible",
      className: "go-review-carry-eligible",
      reason: cycle.trunkCarryReason ?? "disjoint_trunk_carry_valid",
    };
  }
  if (cycle.trunkCarryEligible === false) {
    return {
      label: "trunk-carry: blocked",
      className: "go-review-carry-blocked",
      reason: cycle.trunkCarryReason ?? "trunk_carry_blocked",
    };
  }
  return {
    label: "trunk-carry: pending",
    className: "go-review-carry-pending",
    reason: cycle.trunkCarryReason ?? "trunk-carry state is pending verdict computation",
  };
}

function LaneVerdictBanner({ cycle }: { cycle: ReviewCycleRecord }): React.JSX.Element {
  const laneToneClass = laneClass(cycle.mergeLane);
  const trunkCarry = trunkCarryPresentation(cycle);
  return (
    <section
      className={"go-review-lane-banner " + laneToneClass}
      aria-label="3-lane merge verdict"
    >
      <div className="go-review-lane-head">
        <div>
          <span className={"go-review-lane-badge " + laneToneClass}>{LANE_LABELS[cycle.mergeLane]}</span>
          <h3 className="go-section-title">3-Lane Merge Verdict</h3>
        </div>
        <div className="go-review-lane-actions">
          <span
            className={"go-review-carry-badge " + trunkCarry.className}
            title={trunkCarry.reason}
          >
            {trunkCarry.label}
          </span>
          <code className="go-mono go-review-acceptance" title={cycle.acceptanceKey}>
            {shortAcceptanceKey(cycle.acceptanceKey)}
          </code>
        </div>
      </div>
      <dl className="go-review-verdict-grid">
        <div className="go-review-verdict-item">
          <dt>Acceptance key</dt>
          <dd>
            <code className="go-mono" title={cycle.acceptanceKey}>{shortAcceptanceKey(cycle.acceptanceKey)}</code>
          </dd>
        </div>
        <div className="go-review-verdict-item">
          <dt>Fix loop</dt>
          <dd>{cycle.fixLoopIndex} / 2</dd>
        </div>
        <div className="go-review-verdict-item">
          <dt>Author model family</dt>
          <dd>{cycle.authorModelFamily}</dd>
        </div>
        <div className="go-review-verdict-item">
          <dt>Contract</dt>
          <dd>
            v{cycle.contractVersion} · <code className="go-mono" title={cycle.contractSha}>{shortHash(cycle.contractSha)}</code>
          </dd>
        </div>
        <div className="go-review-verdict-item">
          <dt>Trunk SHA</dt>
          <dd><code className="go-mono" title={cycle.trunkSha}>{shortHash(cycle.trunkSha)}</code></dd>
        </div>
        <div className="go-review-verdict-item">
          <dt>Candidate tree SHA</dt>
          <dd><code className="go-mono" title={cycle.candidateTreeSha}>{shortHash(cycle.candidateTreeSha)}</code></dd>
        </div>
        <div className="go-review-verdict-item go-review-verdict-item-wide">
          <dt>Human decision</dt>
          <dd>
            {cycle.humanDecision !== null ? (
              <span className="go-review-human-pinned">
                <span className="go-badge go-review-badge-ok">{HUMAN_DECISION_LABELS[cycle.humanDecision]}</span>
                Human consent pinned (never carries)
                {cycle.humanDecidedAt !== null ? (
                  <span className="go-review-inline-muted"> · {formatTimestamp(cycle.humanDecidedAt)}</span>
                ) : null}
              </span>
            ) : (
              <span className="go-review-inline-muted">No human decision recorded</span>
            )}
          </dd>
        </div>
      </dl>
    </section>
  );
}

function CheckTile({
  title,
  outcome,
  children,
}: {
  title: string;
  outcome: Stage0CheckOutcome;
  children?: React.ReactNode;
}): React.JSX.Element {
  const presentation = checkPresentation(outcome);
  return (
    <div className={"go-review-check " + presentation.className}>
      <div className="go-review-check-head">
        <strong>{title}</strong>
        <span className="go-badge">{presentation.label}</span>
      </div>
      <div className="go-review-check-meta">
        <span>exit: {outcome.exitCode === null ? "—" : outcome.exitCode}</span>
        <span>{outcome.durationMs} ms</span>
      </div>
      {children}
    </div>
  );
}

function Stage0ReceiptPanel({ cycle }: { cycle: ReviewCycleRecord }): React.JSX.Element {
  const receipt = cycle.stage0Receipt;
  const gitleaks = gitleaksPresentation(receipt.checks.gitleaks);
  return (
    <section className="go-card go-review-section" aria-label="Stage-0 zero-LLM scratch-merge receipt">
      <div className="go-card-head-row">
        <div>
          <h3 className="go-section-title">Stage-0 Zero-LLM Receipt</h3>
          <p className="go-muted">
            Deterministic scratch-merge, mechanical checks, secret scan, and blast-radius evidence.
          </p>
        </div>
        <span className={cycle.stage0Passed ? "go-badge go-review-badge-ok" : "go-badge go-review-badge-danger"}>
          {cycle.stage0Passed ? "Stage-0 passed" : "Stage-0 failed"}
        </span>
      </div>

      <div className="go-review-stage0-grid">
        <div className={receipt.mergeClean ? "go-review-check go-review-check-pass" : "go-review-check go-review-check-fail"}>
          <div className="go-review-check-head">
            <strong>Scratch merge</strong>
            <span className="go-badge">{receipt.mergeClean ? "mergeClean" : "conflicted"}</span>
          </div>
          <div className="go-review-check-meta">
            <span>trunk <code className="go-mono">{shortHash(receipt.trunkSha)}</code></span>
            <span>candidate <code className="go-mono">{shortHash(receipt.candidateSha)}</code></span>
          </div>
          {receipt.conflictingPaths.length > 0 ? (
            <ul className="go-review-path-list" aria-label="Conflicting paths">
              {receipt.conflictingPaths.map((path) => (
                <li key={path}><code className="go-mono">{path}</code></li>
              ))}
            </ul>
          ) : (
            <span className="go-review-inline-muted">No conflicting paths.</span>
          )}
        </div>

        <CheckTile title="Build" outcome={receipt.checks.build} />

        <CheckTile title="Tests" outcome={receipt.checks.tests}>
          <span
            className={receipt.checks.tests.selfServingTestViolation
              ? "go-badge go-review-badge-danger"
              : "go-badge go-review-badge-ok"}
          >
            anti-self-serving-test: {receipt.checks.tests.selfServingTestViolation ? "violation" : "clean"}
          </span>
          {receipt.checks.tests.selfServingDetails.length > 0 ? (
            <ul className="go-review-detail-list">
              {receipt.checks.tests.selfServingDetails.map((detail) => (
                <li key={detail}><code className="go-mono">{detail}</code></li>
              ))}
            </ul>
          ) : null}
        </CheckTile>

        <CheckTile title="Lint" outcome={receipt.checks.lint} />

        <div className={"go-review-check " + gitleaks.className}>
          <div className="go-review-check-head">
            <strong>Gitleaks</strong>
            <span className="go-badge">{gitleaks.label}</span>
          </div>
          <div className="go-review-check-meta">
            <span>findingsCount: {receipt.checks.gitleaks.findingsCount === null ? "unknown" : receipt.checks.gitleaks.findingsCount}</span>
          </div>
        </div>
      </div>

      <div className="go-review-blast" aria-label="Blast radius metrics">
        <div className="go-review-blast-metric">
          <span>Touched files</span>
          <strong>{receipt.blastRadius.touchedFilesCount}</strong>
        </div>
        <div className="go-review-blast-metric">
          <span>Line delta</span>
          <strong>
            <span className="go-review-added">+{receipt.blastRadius.addedLines}</span>
            {" / "}
            <span className="go-review-deleted">-{receipt.blastRadius.deletedLines}</span>
          </strong>
        </div>
        <div className="go-review-blast-metric">
          <span>Out-of-scope paths</span>
          <strong>{receipt.blastRadius.outOfScopePaths.length}</strong>
        </div>
      </div>
      {receipt.blastRadius.outOfScopePaths.length > 0 ? (
        <ul className="go-review-path-list" aria-label="Out-of-scope paths">
          {receipt.blastRadius.outOfScopePaths.map((path) => (
            <li key={path}><code className="go-mono">{path}</code></li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function FindingCard({ finding }: { finding: ReviewFindingRecord }): React.JSX.Element {
  return (
    <article className="go-review-finding">
      <div className="go-review-finding-head">
        <span className={"go-badge go-review-ray go-review-ray-" + finding.ray}>{finding.ray}</span>
        <span className={"go-badge go-review-severity-" + finding.severity}>{finding.severity}</span>
        <code className="go-mono go-review-finding-location" title={finding.filePath}>
          {findingLocation(finding)}
        </code>
      </div>
      <p className="go-review-finding-claim">{finding.claim}</p>
      {finding.evidenceQuote === "" ? (
        <p className="go-review-inline-muted">No verbatim evidence quote supplied.</p>
      ) : (
        <pre className="go-review-evidence">{finding.evidenceQuote}</pre>
      )}
      <div className="go-review-finding-footer">
        <span>finder: <code className="go-mono">{finding.finderModel}</code></span>
        <span>verifier: {finding.verifierModel ?? "pending"}</span>
        {finding.verifierReason !== null ? <span>reason: {finding.verifierReason}</span> : null}
      </div>
    </article>
  );
}

function FindingsPanel({ findings }: { findings: readonly ReviewFindingRecord[] }): React.JSX.Element {
  const confirmedFindings = findings
    .filter((finding) => finding.verifierStatus === "confirmed")
    .sort(confirmedFindingSort);
  const suppressedNoiseCount = findings.filter((finding) => finding.verifierStatus === "suppressed_noise").length;
  const unverifiableCount = findings.filter((finding) => finding.verifierStatus === "unverifiable").length;
  const pendingCount = findings.filter((finding) => finding.verifierStatus === "pending").length;
  const noiseFindings = findings.filter((finding) =>
    finding.verifierStatus === "suppressed_noise" || finding.verifierStatus === "unverifiable"
  );
  const confirmedBlockers = confirmedFindings.filter((finding) => finding.severity === "blocker").length;
  const confirmedMajors = confirmedFindings.filter((finding) => finding.severity === "major").length;
  const confirmedMinors = confirmedFindings.filter((finding) => finding.severity === "minor").length;
  const noiseRatio = findings.length === 0
    ? 1
    : (suppressedNoiseCount + unverifiableCount) / findings.length;
  const targetMet = noiseRatio > 0.9;

  return (
    <section className="go-card go-review-section" aria-label="4-ray verified findings and noise filter">
      <div className="go-card-head-row">
        <div>
          <h3 className="go-section-title">4-Ray Verified Findings &amp; Verify-the-Finder Noise Filter</h3>
          <p className="go-muted">
            Confirmed deterministic evidence is separated from suppressed nitpick noise and unverifiable claims.
          </p>
        </div>
        <span className="go-badge">{findings.length} findings</span>
      </div>

      <div className="go-review-noise-summary">
        <div className="go-review-noise-counts">
          <span>
            confirmed: <strong>{confirmedBlockers}</strong> blockers · <strong>{confirmedMajors}</strong> majors ·{" "}
            <strong>{confirmedMinors}</strong> minors
          </span>
          <span>
            filtered: <strong>{suppressedNoiseCount}</strong> suppressed_noise +{" "}
            <strong>{unverifiableCount}</strong> unverifiable
          </span>
          {pendingCount > 0 ? <span>pending verification: <strong>{pendingCount}</strong></span> : null}
        </div>
        <div className="go-review-noise-target">
          <strong>{formatPercent(noiseRatio)} noise suppression</strong>
          <div className="go-review-noise-bar" aria-hidden="true">
            <span style={{ width: String(Math.min(100, Math.max(0, noiseRatio * 100))) + "%" }} />
          </div>
          <span className={targetMet ? "go-badge go-review-badge-ok" : "go-badge go-review-badge-warn"}>
            &gt;90% target {targetMet ? "met" : "missed"}
          </span>
        </div>
      </div>

      {confirmedFindings.length === 0 ? (
        <p className="go-empty">No confirmed blocker, major, or minor findings are currently verified.</p>
      ) : (
        <div className="go-review-finding-list" aria-label="Confirmed verified findings">
          {confirmedFindings.map((finding) => (
            <FindingCard key={finding.findingId} finding={finding} />
          ))}
        </div>
      )}

      <details className="go-review-noise-details">
        <summary>
          Suppressed / unverifiable noise findings ({noiseFindings.length})
        </summary>
        {noiseFindings.length === 0 ? (
          <p className="go-empty">No suppressed or unverifiable findings are attached to this cycle.</p>
        ) : (
          <div className="go-review-finding-list go-review-noise-list">
            {noiseFindings.map((finding) => (
              <FindingCard key={finding.findingId} finding={finding} />
            ))}
          </div>
        )}
      </details>
    </section>
  );
}

export function MergeJudgeTab({ runId, onRefreshRuns }: MergeJudgeTabProps): React.JSX.Element {
  const rpc = useRpc<typeof m6RpcContract>();
  const idPrefix = useId();
  const [cycles, setCycles] = useState<ReviewCycleBundle[]>([]);
  const [selectedReviewId, setSelectedReviewId] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string>("");
  const [notice, setNotice] = useState<string>("");
  const [conflictReason, setConflictReason] = useState<string | null>(null);
  const [submittingDecision, setSubmittingDecision] = useState<HumanMergeDecision | null>(null);
  const requestRef = useRef(0);

  const loadCycles = useCallback(
    async (options?: { silent?: boolean }) => {
      const requestId = ++requestRef.current;
      if (runId === null) {
        setCycles([]);
        setSelectedReviewId(null);
        setError("");
        setNotice("");
        setConflictReason(null);
        setLoading(false);
        return;
      }
      if (options?.silent !== true) {
        setCycles([]);
        setLoading(true);
      }
      setError("");
      try {
        const result = await rpc.call("reviewGetRunCycles", { runId });
        if (requestId === requestRef.current) {
          setCycles(result.cycles);
        }
      } catch (err) {
        if (requestId === requestRef.current) {
          const message = errorMessage(err, "Failed to load review cycles.");
          setError(message);
          console.warn("[MergeJudgeTab.rpc]", { action: "reviewGetRunCycles", message });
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
    setSelectedReviewId(null);
    setConflictReason(null);
    void loadCycles();
  }, [loadCycles, runId]);

  const handleRealtime = useCallback(
    (payload: unknown) => {
      if (runId !== null && isReviewRefreshPayload(payload, runId)) {
        void loadCycles({ silent: true });
      }
    },
    [loadCycles, runId],
  );
  useRealtime("graph-orchestrator", handleRealtime);

  const handleRefresh = useCallback(() => {
    setConflictReason(null);
    void loadCycles();
    onRefreshRuns?.();
  }, [loadCycles, onRefreshRuns]);

  const orderedCycles = useMemo(() => [...cycles].reverse(), [cycles]);
  const selectedBundle = useMemo(() => {
    if (cycles.length === 0) {
      return null;
    }
    if (selectedReviewId !== null) {
      const selected = cycles.find((bundle) => bundle.cycle.reviewId === selectedReviewId);
      if (selected !== undefined) {
        return selected;
      }
    }
    return cycles[cycles.length - 1];
  }, [cycles, selectedReviewId]);

  const handleHumanDecision = useCallback(
    (decision: HumanMergeDecision) => {
      if (selectedBundle === null || submittingDecision !== null) {
        return;
      }
      const cycle = selectedBundle.cycle;
      setSubmittingDecision(decision);
      setError("");
      setNotice("");
      setConflictReason(null);
      void (async () => {
        try {
          const result = await rpc.call("reviewSubmitHumanDecision", {
            reviewId: cycle.reviewId,
            expectedAcceptanceKey: cycle.acceptanceKey,
            decision,
          });
          if (!result.ok) {
            if (result.reasonCode === "acceptance_key_mismatch") {
              setConflictReason(result.reasonCode);
              setError("Acceptance key mismatch: trunk or contract drifted — refresh is required before retrying.");
            } else {
              setError("Human decision was not recorded: " + result.reasonCode + ".");
            }
            return;
          }
          setNotice("Human decision recorded: " + HUMAN_DECISION_LABELS[decision] + ".");
          await loadCycles({ silent: true });
        } catch (err) {
          const message = errorMessage(err, "Failed to submit the human merge decision.");
          setError(message);
          console.warn("[MergeJudgeTab.rpc]", { action: "reviewSubmitHumanDecision", message });
        } finally {
          setSubmittingDecision(null);
        }
      })();
    },
    [loadCycles, rpc, selectedBundle, submittingDecision],
  );

  const selectedCycle = selectedBundle?.cycle ?? null;
  const humanControlsArmed = selectedCycle !== null &&
    (selectedCycle.mergeLane === "yellow_60s_card" || selectedCycle.mergeLane === "red_hard_escalation");
  const decisionButtonsDisabled = selectedCycle === null ||
    submittingDecision !== null ||
    selectedCycle.humanDecision !== null ||
    !humanControlsArmed;

  return (
    <section className="go-review-merge-judge" aria-labelledby={idPrefix + "-title"}>
      <header className="go-review-header">
        <div className="go-card-head-row">
          <div>
            <h2 id={idPrefix + "-title"} className="go-card-title">
              Review Gate &amp; Merge Judge
            </h2>
            <p className="go-muted">
              Inspect Stage-0 receipts, cross-model verified findings, noise suppression, and pinned human merge consent.
            </p>
          </div>
          <button type="button" className="go-btn" onClick={handleRefresh} disabled={loading}>
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </header>

      {runId === null ? (
        <div className="go-card go-review-empty-state">
          <h3 className="go-section-title">No run selected</h3>
          <p className="go-empty">
            Select a run on the Runs &amp; Routes tab to inspect its review cycles and 3-lane merge verdicts.
          </p>
        </div>
      ) : (
        <>
          {error !== "" ? (
            <div className="go-error" role="alert">
              {error}
            </div>
          ) : null}
          {conflictReason === "acceptance_key_mismatch" ? (
            <div className="go-error go-review-conflict" role="alert">
              <strong>Acceptance key mismatch.</strong> Trunk or contract drifted — refresh is required before retrying
              the pinned human decision.
            </div>
          ) : null}
          {notice !== "" ? (
            <div className="go-review-notice" role="status">
              {notice}
            </div>
          ) : null}
          {loading ? <p className="go-loading">Loading review cycles…</p> : null}
          {!loading && cycles.length === 0 && error === "" ? (
            <div className="go-card go-review-empty-state">
              <h3 className="go-section-title">No review cycles yet</h3>
              <p className="go-empty">
                This run has no Stage-0 review cycles. Once execution reaches review, cycles and verdicts will appear here.
              </p>
            </div>
          ) : null}

          {selectedBundle !== null && selectedCycle !== null ? (
            <>
              <div className="go-review-cycle-picker">
                <label htmlFor={idPrefix + "-cycle"}>Review cycle</label>
                <select
                  id={idPrefix + "-cycle"}
                  value={selectedCycle.reviewId}
                  onChange={(event) => setSelectedReviewId(event.target.value)}
                >
                  {orderedCycles.map((bundle, index) => (
                    <option key={bundle.cycle.reviewId} value={bundle.cycle.reviewId}>
                      Cycle {orderedCycles.length - index} · fix loop {bundle.cycle.fixLoopIndex} ·{" "}
                      {LANE_LABELS[bundle.cycle.mergeLane]}
                    </option>
                  ))}
                </select>
                <span className="go-review-inline-muted">
                  created {formatTimestamp(selectedCycle.createdAt)} · review{" "}
                  <code className="go-mono">{selectedCycle.reviewId}</code>
                </span>
              </div>

              <LaneVerdictBanner cycle={selectedCycle} />
              <Stage0ReceiptPanel cycle={selectedCycle} />
              <FindingsPanel findings={selectedBundle.findings} />

              <section className="go-card go-review-section" aria-label="Yellow or red human decision controls">
                <div className="go-card-head-row">
                  <div>
                    <h3 className="go-section-title">Yellow / Red Human Decision Controls</h3>
                    <p className="go-muted" id={idPrefix + "-decision-help"}>
                      {humanControlsArmed
                        ? "The pinned acceptance key prevents consent from carrying across trunk or contract drift."
                        : "Human controls arm only for Yellow 60s Evidence Card or Red Hard Escalation verdicts."}
                    </p>
                  </div>
                  {selectedCycle.humanDecision !== null ? (
                    <span className="go-badge go-review-badge-ok">
                      {HUMAN_DECISION_LABELS[selectedCycle.humanDecision]} · pinned
                    </span>
                  ) : null}
                </div>
                <div className="go-review-decision-bar" aria-describedby={idPrefix + "-decision-help"}>
                  {(Object.keys(HUMAN_DECISION_LABELS) as HumanMergeDecision[]).map((decision) => (
                    <button
                      key={decision}
                      type="button"
                      className={"go-btn go-review-decision go-review-decision-" + decision}
                      disabled={decisionButtonsDisabled}
                      onClick={() => handleHumanDecision(decision)}
                    >
                      {submittingDecision === decision ? "Submitting…" : HUMAN_DECISION_LABELS[decision]}
                    </button>
                  ))}
                </div>
                <p className="go-review-inline-muted">
                  Acceptance key pinned to this decision:{" "}
                  <code className="go-mono" title={selectedCycle.acceptanceKey}>
                    {shortAcceptanceKey(selectedCycle.acceptanceKey)}
                  </code>
                </p>
              </section>
            </>
          ) : null}
        </>
      )}
    </section>
  );
}
