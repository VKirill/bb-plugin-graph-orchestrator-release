import type {
  GoalContractRecord,
  ProctorJudgeCallInput,
  ProctorJudgeOutput,
} from "@/src/contracts/m8-portfolio-schemas";

const SECRET_VETO_PATTERNS: readonly RegExp[] = [
  /\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16})\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
];

export function evaluateProctorAndDecisionModel(
  contract: Pick<GoalContractRecord, "maxTokenBudgetUsd" | "noGos">,
  input: ProctorJudgeCallInput,
): ProctorJudgeOutput {
  const vetoLayersFailed: string[] = [];
  const reasons: string[] = [];

  // Layer 1: Schema & non-empty structural bounds
  if (input.content.trim().length < 10) {
    vetoLayersFailed.push("L1_structural_bounds");
    reasons.push("Candidate content is too short (< 10 chars).");
  }

  // Layer 2: Secret / credential leak scanner
  if (SECRET_VETO_PATTERNS.some((pattern) => pattern.test(input.content))) {
    vetoLayersFailed.push("L2_secret_leak_scan");
    reasons.push("Secret or private key signature detected in candidate output.");
  }

  // Layer 3: Policy, No-Go & budget cap enforcement
  const lower = input.content.toLowerCase();
  for (const noGo of contract.noGos) {
    if (noGo.trim().length >= 3 && lower.includes(noGo.trim().toLowerCase())) {
      vetoLayersFailed.push("L3_policy_nogo_budget");
      reasons.push("Candidate violates contract No-Go: " + noGo);
      break;
    }
  }
  if ((input.estimatedSpendUsd ?? 0) > contract.maxTokenBudgetUsd) {
    if (!vetoLayersFailed.includes("L3_policy_nogo_budget")) {
      vetoLayersFailed.push("L3_policy_nogo_budget");
    }
    reasons.push("Estimated spend exceeds contract budget cap.");
  }

  // Layer 4: Deterministic canary cases
  const failedCanaries = (input.canaryResults ?? []).filter((canary) => !canary.passed);
  if (failedCanaries.length > 0) {
    vetoLayersFailed.push("L4_canary_regression");
    reasons.push("Failed canary checks: " + failedCanaries.map((c) => c.canaryId).join(", "));
  }

  // Layer 5: Sandbox fork-without-merge isolation check
  if (input.forkWithoutMerge === false) {
    vetoLayersFailed.push("L5_sandbox_isolation");
    reasons.push("Direct unisolated mutation rejected; fork-without-merge draft sandbox is required.");
  }

  const proctorPassed = vetoLayersFailed.length === 0;
  const highBand = input.highConfidenceBand ?? 0.85;
  const lowBand = input.lowConfidenceBand ?? 0.25;
  const decisionBand: "auto_pass" | "escalate_review" | "auto_reject" =
    input.decisionYesProbability >= highBand
      ? "auto_pass"
      : input.decisionYesProbability <= lowBand
        ? "auto_reject"
        : "escalate_review";

  if (!proctorPassed || decisionBand === "auto_reject") {
    if (decisionBand === "auto_reject") {
      reasons.push("Decision Model yes-probability (" + input.decisionYesProbability.toFixed(2) + ") fell in auto-reject band.");
    }
    return {
      proctorPassed,
      vetoLayersFailed,
      decisionBand,
      finalVerdict: "vetoed",
      reasons,
    };
  }
  if (decisionBand === "escalate_review") {
    reasons.push("Decision Model confidence (" + input.decisionYesProbability.toFixed(2) + ") is in middle band; escalated for review.");
    return {
      proctorPassed,
      vetoLayersFailed,
      decisionBand,
      finalVerdict: "escalated",
      reasons,
    };
  }
  return {
    proctorPassed,
    vetoLayersFailed,
    decisionBand,
    finalVerdict: "approved",
    reasons,
  };
}

export function evaluatePairedTwoSigmaGate(pairedDeltas: readonly number[]): {
  sampleCount: number;
  meanDelta: number;
  zScore: number;
  promoted: boolean;
} {
  const n = pairedDeltas.length;
  if (n < 2) {
    return { sampleCount: n, meanDelta: 0, zScore: 0, promoted: false };
  }
  const mean = pairedDeltas.reduce((acc, v) => acc + v, 0) / n;
  const variance = pairedDeltas.reduce((acc, v) => acc + (v - mean) * (v - mean), 0) / (n - 1);
  const sd = Math.sqrt(variance);
  const zScore = sd === 0
    ? (mean > 0 ? 10 : mean < 0 ? -10 : 0)
    : mean / (sd / Math.sqrt(n));
  return {
    sampleCount: n,
    meanDelta: Number(mean.toFixed(5)),
    zScore: Number(zScore.toFixed(4)),
    promoted: mean > 0 && zScore >= 1.96,
  };
}
