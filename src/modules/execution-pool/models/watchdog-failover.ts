import type {
  ExecReportedFailure,
  ExecutionAttemptRecord,
  PoolSchedulerLimits,
  ProviderQuarantineRecord,
  WatchdogTickAction,
} from "@/src/contracts/execution-schemas";

export const ZERO_LEAK_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TZ",
  "TMPDIR",
  "TERM",
  "NODE_ENV",
  "CI",
  "GIT_TERMINAL_PROMPT",
] as const;

export const ORCH_WORKER_GATEWAY_ENV_PREFIX = "ORCH_WORKER_GATEWAY_";

const ZERO_LEAK_ENV_ALLOWLIST_KEYS = new Set<string>(ZERO_LEAK_ENV_ALLOWLIST);

export interface ZeroLeakEnvProjectionResult {
  env: Record<string, string>;
  strippedKeys: string[];
  exposedKeys: string[];
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

function isValidExplicitEnvKey(key: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !key.includes("=") && !key.includes("\0");
}

function isAllowedExplicitEnvKey(key: string): boolean {
  return isValidExplicitEnvKey(key) && key.startsWith(ORCH_WORKER_GATEWAY_ENV_PREFIX);
}

export function projectZeroLeakEnv(
  sourceEnv: Readonly<Record<string, string | undefined>>,
  explicitExtras?: Readonly<Record<string, string>>,
): ZeroLeakEnvProjectionResult {
  const env: Record<string, string> = {};
  const stripped = new Set<string>();

  for (const key of Object.keys(sourceEnv)) {
    const value = sourceEnv[key];
    if (ZERO_LEAK_ENV_ALLOWLIST_KEYS.has(key) && typeof value === "string") {
      env[key] = value;
    } else {
      stripped.add(key);
    }
  }

  if (explicitExtras !== undefined) {
    for (const [key, value] of Object.entries(explicitExtras)) {
      if (isAllowedExplicitEnvKey(key)) {
        env[key] = value;
      } else {
        stripped.add(key);
      }
    }
  }

  return {
    env,
    strippedKeys: sortedUnique(stripped),
    exposedKeys: Object.keys(env).sort(),
  };
}

export interface AsymmetricUcbScore {
  providerGroup: string;
  score: number;
  eligible: boolean;
}

export interface AsymmetricUcbSelectionResult {
  selectedProviderGroup: string | null;
  promotedProbingGroups: string[];
  scores: AsymmetricUcbScore[];
}

function compareUcbScores(left: AsymmetricUcbScore, right: AsymmetricUcbScore): number {
  if (left.score !== right.score) {
    return right.score - left.score;
  }
  if (left.providerGroup === right.providerGroup) {
    return 0;
  }
  return left.providerGroup < right.providerGroup ? -1 : 1;
}

function isExpiredQuarantine(provider: ProviderQuarantineRecord, nowMs: number): boolean {
  return provider.state === "quarantined" &&
    provider.quarantinedUntil !== null &&
    provider.quarantinedUntil <= nowMs;
}

function isActiveQuarantine(provider: ProviderQuarantineRecord, nowMs: number): boolean {
  return provider.state === "quarantined" &&
    provider.quarantinedUntil !== null &&
    provider.quarantinedUntil > nowMs;
}

export function selectAsymmetricUcbProvider(params: {
  candidates: readonly ProviderQuarantineRecord[];
  nowMs: number;
  explorationC?: number;
  excludeProviderGroups?: readonly string[];
}): AsymmetricUcbSelectionResult {
  const excludedProviderGroups = new Set(params.excludeProviderGroups ?? []);
  const explorationC = params.explorationC ?? 0.5;
  const totalPoolTrials = params.candidates.reduce(
    (sum, candidate) => sum + candidate.recentDelivered + candidate.recentFailed,
    0,
  );
  const promotedProbingGroups: string[] = [];
  const promotedSeen = new Set<string>();

  const scores = params.candidates.map(candidate => {
    const total = candidate.recentDelivered + candidate.recentFailed;
    const empiricalRate = (candidate.recentDelivered + 1) / (total + 2);
    const asymmetricPenalty = -0.25 * (candidate.recentFailed / (total + 1));
    const explorationBonus = explorationC * Math.sqrt(Math.log(totalPoolTrials + 2) / (total + 1));
    const score = empiricalRate + asymmetricPenalty + explorationBonus;
    const expiredQuarantine = isExpiredQuarantine(candidate, params.nowMs);

    if (expiredQuarantine && !promotedSeen.has(candidate.providerGroup)) {
      promotedSeen.add(candidate.providerGroup);
      promotedProbingGroups.push(candidate.providerGroup);
    }

    const eligible = !excludedProviderGroups.has(candidate.providerGroup) &&
      !isActiveQuarantine(candidate, params.nowMs);

    return {
      providerGroup: candidate.providerGroup,
      score,
      eligible,
    };
  });

  const eligibleScores = scores.filter(score => score.eligible).sort(compareUcbScores);

  return {
    selectedProviderGroup: eligibleScores.length > 0 ? eligibleScores[0].providerGroup : null,
    promotedProbingGroups,
    scores,
  };
}

export interface EvaluateWatchdogTickResult {
  actions: WatchdogTickAction[];
  quarantinedProviders: string[];
  promotedProbingGroups: string[];
}

export function evaluateWatchdogTick(params: {
  attempts: readonly ExecutionAttemptRecord[];
  providers: readonly ProviderQuarantineRecord[];
  nowMs: number;
  limits: PoolSchedulerLimits;
  reportedFailures?: readonly ExecReportedFailure[];
}): EvaluateWatchdogTickResult {
  const reportedFailuresByAttemptId = new Map<string, ExecReportedFailure>();
  for (const reportedFailure of params.reportedFailures ?? []) {
    reportedFailuresByAttemptId.set(reportedFailure.attemptId, reportedFailure);
  }

  const newlyQuarantinedProviderGroups = new Set<string>();
  const promotedProbingProviderGroups = new Set<string>();
  for (const provider of params.providers) {
    if (isExpiredQuarantine(provider, params.nowMs)) {
      promotedProbingProviderGroups.add(provider.providerGroup);
    }
  }

  const failingAttempts: Array<{
    attempt: ExecutionAttemptRecord;
    reportedFailure: ExecReportedFailure | undefined;
  }> = [];
  const failingProviderGroups = new Set<string>();

  for (const attempt of params.attempts) {
    if (attempt.status !== "running") {
      continue;
    }
    const reportedFailure = reportedFailuresByAttemptId.get(attempt.attemptId);
    const isStalled = params.nowMs - attempt.lastHeartbeatAt >= params.limits.stallTimeoutMs;
    if (reportedFailure !== undefined || isStalled) {
      failingAttempts.push({ attempt, reportedFailure });
      failingProviderGroups.add(attempt.providerGroup);
      newlyQuarantinedProviderGroups.add(attempt.providerGroup);
    }
  }

  const failingAttemptIds = new Set(failingAttempts.map(entry => entry.attempt.attemptId));
  const failoverSelections = new Map<string, string | null>();
  for (const failingAttempt of failingAttempts) {
    const failoverSelection = selectAsymmetricUcbProvider({
      candidates: params.providers,
      nowMs: params.nowMs,
      excludeProviderGroups: [...failingProviderGroups],
    });
    failoverSelections.set(failingAttempt.attempt.attemptId, failoverSelection.selectedProviderGroup);
  }

  const actions: WatchdogTickAction[] = [];

  for (const attempt of params.attempts) {
    if (attempt.status !== "running") {
      continue;
    }

    if (failingAttemptIds.has(attempt.attemptId)) {
      const failingAttempt = failingAttempts.find(entry => entry.attempt.attemptId === attempt.attemptId);
      const reportedFailure = failingAttempt?.reportedFailure;
      actions.push({
        attemptId: attempt.attemptId,
        nodeId: attempt.nodeId,
        providerGroup: attempt.providerGroup,
        probeState: reportedFailure !== undefined
          ? reportedFailure.reason === "quota_429" ? "quota_exhausted" : "process_gone"
          : "stalled_90s",
        action: "quarantine_and_failover",
        failureReason: reportedFailure !== undefined ? reportedFailure.reason : "stall_90s",
        quarantinedUntil: params.nowMs + params.limits.providerQuarantineMs,
        failoverProviderGroup: failoverSelections.get(attempt.attemptId) ?? null,
      });
    } else {
      actions.push({
        attemptId: attempt.attemptId,
        nodeId: attempt.nodeId,
        providerGroup: attempt.providerGroup,
        probeState: "alive_progressing",
        action: "renew_lease",
        failureReason: null,
        quarantinedUntil: null,
        failoverProviderGroup: null,
      });
    }
  }

  return {
    actions,
    quarantinedProviders: sortedUnique(newlyQuarantinedProviderGroups),
    promotedProbingGroups: sortedUnique(promotedProbingProviderGroups),
  };
}
