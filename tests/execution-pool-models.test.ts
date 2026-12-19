import { describe, expect, it } from "vitest";
import {
  DEFAULT_POOL_SCHEDULER_LIMITS,
  ORCH_WORKER_GATEWAY_ENV_PREFIX,
  ZERO_LEAK_ENV_ALLOWLIST,
  canResolveSpecDelta,
  computeAirlockSelectiveContainment,
  evaluateDispatchEligibility,
  evaluateWatchdogTick,
  isValidFencingToken,
  projectZeroLeakEnv,
  selectAsymmetricUcbProvider,
  validateSpecDeltaProposal,
  verifyFencingTokenMatch,
  type DispatchEligibilityInput,
} from "@/src/modules/execution-pool";
import type {
  ExecutionAttemptRecord,
  PoolSchedulerLimits,
  ProviderQuarantineRecord,
} from "@/src/contracts/execution-schemas";

const NOW_MS = 1_000_000;
const VALID_FENCING_TOKEN = "0123456789abcdef".repeat(2);

function makeLimits(overrides: Partial<PoolSchedulerLimits> = {}): PoolSchedulerLimits {
  return {
    ...DEFAULT_POOL_SCHEDULER_LIMITS,
    ...overrides,
  };
}

function makeDispatchInput(
  overrides: Partial<DispatchEligibilityInput> = {},
): DispatchEligibilityInput {
  return {
    nodeId: "node-b",
    waveIndex: 1,
    pilotNodeId: "node-a",
    pilotClosed: false,
    isTainted: false,
    activeWorkerSeats: 0,
    activeReviewSlots: 0,
    limits: makeLimits(),
    ...overrides,
  };
}

function makeProvider(
  providerGroup: string,
  overrides: Partial<ProviderQuarantineRecord> = {},
): ProviderQuarantineRecord {
  return {
    providerGroup,
    state: "healthy",
    failureReason: null,
    recentDelivered: 10,
    recentFailed: 0,
    quarantinedUntil: null,
    updatedAt: NOW_MS,
    ...overrides,
  };
}

function makeAttempt(
  overrides: Partial<ExecutionAttemptRecord> = {},
): ExecutionAttemptRecord {
  return {
    attemptId: "attempt-1",
    runId: "run-1",
    nodeId: "node-a",
    waveIndex: 0,
    attemptNumber: 1,
    fencingToken: VALID_FENCING_TOKEN,
    isPilot: false,
    providerGroup: "alpha",
    modelId: "model-alpha",
    worktreePath: "/tmp/orchestrator-worktree",
    branchName: "orchestrator/node-a",
    baseSha: "b".repeat(40),
    status: "running",
    lastHeartbeatAt: NOW_MS - 1_000,
    startedAt: NOW_MS - 2_000,
    endedAt: null,
    terminationReason: null,
    ...overrides,
  };
}

describe("pilot-first barrier and pool throttles", () => {
  it("holds a non-pilot wave slice behind the pilot-first barrier", () => {
    expect(evaluateDispatchEligibility(makeDispatchInput())).toEqual({
      allowed: false,
      reasonCode: "pilot_first_barrier_held",
    });
  });

  it("blocks a non-pilot node when no pilot exists yet even if pilot state is otherwise empty", () => {
    const result = evaluateDispatchEligibility(makeDispatchInput({
      pilotNodeId: null,
      isPilot: false,
    }));

    expect(result).toEqual({
      allowed: false,
      reasonCode: "pilot_first_barrier_held",
    });
  });

  it("allows the first explicitly designated pilot when no pilot exists yet", () => {
    const result = evaluateDispatchEligibility(makeDispatchInput({
      pilotNodeId: null,
      isPilot: true,
    }));

    expect(result).toEqual({
      allowed: true,
      reasonCode: "dispatch_allowed",
    });
  });

  it("allows the pilot node itself before the pilot is closed", () => {
    expect(evaluateDispatchEligibility(makeDispatchInput({ nodeId: "node-a" }))).toEqual({
      allowed: true,
      reasonCode: "dispatch_allowed",
    });
  });

  it("allows a non-pilot wave slice after the pilot is closed", () => {
    expect(evaluateDispatchEligibility(makeDispatchInput({ pilotClosed: true }))).toEqual({
      allowed: true,
      reasonCode: "dispatch_allowed",
    });
  });

  it("respects configurations where the pilot-first barrier is disabled", () => {
    const result = evaluateDispatchEligibility(makeDispatchInput({
      limits: makeLimits({ pilotFirstRequired: false }),
    }));

    expect(result).toEqual({
      allowed: true,
      reasonCode: "dispatch_allowed",
    });
  });

  it("blocks dispatch when all concurrent worker seats are occupied", () => {
    const result = evaluateDispatchEligibility(makeDispatchInput({
      pilotClosed: true,
      activeWorkerSeats: 4,
    }));

    expect(result).toEqual({
      allowed: false,
      reasonCode: "worker_seats_exhausted",
    });
  });

  it("throttles review slots even when worker seats remain available", () => {
    const result = evaluateDispatchEligibility(makeDispatchInput({
      pilotClosed: true,
      activeWorkerSeats: 1,
      activeReviewSlots: 2,
    }));

    expect(result).toEqual({
      allowed: false,
      reasonCode: "review_slots_throttled",
    });
  });

  it("quarantines tainted nodes before pilot, seat, or review throttling", () => {
    const result = evaluateDispatchEligibility(makeDispatchInput({
      isTainted: true,
      activeWorkerSeats: 4,
      activeReviewSlots: 2,
    }));

    expect(result).toEqual({
      allowed: false,
      reasonCode: "node_tainted_quarantined",
    });
  });
});

describe("fencing tokens", () => {
  it("accepts exactly 32 lowercase hexadecimal characters", () => {
    expect(VALID_FENCING_TOKEN).toHaveLength(32);
    expect(isValidFencingToken(VALID_FENCING_TOKEN)).toBe(true);
  });

  it("rejects uppercase, wrong-length, and non-hexadecimal tokens", () => {
    expect(isValidFencingToken("A".repeat(32))).toBe(false);
    expect(isValidFencingToken("a".repeat(31))).toBe(false);
    expect(isValidFencingToken("a".repeat(33))).toBe(false);
    expect(isValidFencingToken("g".repeat(32))).toBe(false);
  });

  it("accepts an exact token match and rejects mismatches or malformed inputs", () => {
    expect(verifyFencingTokenMatch(VALID_FENCING_TOKEN, VALID_FENCING_TOKEN)).toBe(true);
    expect(verifyFencingTokenMatch(VALID_FENCING_TOKEN, "f".repeat(32))).toBe(false);
    expect(verifyFencingTokenMatch("A".repeat(32), VALID_FENCING_TOKEN)).toBe(false);
    expect(verifyFencingTokenMatch(VALID_FENCING_TOKEN, "a".repeat(31))).toBe(false);
  });
});

describe("zero-leak environment projection", () => {
  it("defines exactly the 12 approved base environment variables", () => {
    expect(ZERO_LEAK_ENV_ALLOWLIST).toHaveLength(12);
    expect([...ZERO_LEAK_ENV_ALLOWLIST]).toEqual([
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
    ]);
  });

  it("preserves only whitelisted base variables and strips ambient secrets", () => {
    const result = projectZeroLeakEnv({
      PATH: "/usr/local/bin:/usr/bin",
      HOME: "/home/worker",
      USER: "worker",
      SHELL: "/bin/zsh",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      TZ: "UTC",
      TMPDIR: "/tmp",
      TERM: "xterm-256color",
      NODE_ENV: "test",
      CI: "true",
      GIT_TERMINAL_PROMPT: "0",
      OPENAI_API_KEY: "must-not-leak",
      ANTHROPIC_API_KEY: "must-not-leak",
      GITHUB_TOKEN: "must-not-leak",
      AWS_SECRET_ACCESS_KEY: "must-not-leak",
      RANDOM_AMBIENT_VALUE: "must-not-leak",
    });

    expect(result.env).toEqual({
      PATH: "/usr/local/bin:/usr/bin",
      HOME: "/home/worker",
      USER: "worker",
      SHELL: "/bin/zsh",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      TZ: "UTC",
      TMPDIR: "/tmp",
      TERM: "xterm-256color",
      NODE_ENV: "test",
      CI: "true",
      GIT_TERMINAL_PROMPT: "0",
    });
    expect(result.strippedKeys).toEqual([
      "ANTHROPIC_API_KEY",
      "AWS_SECRET_ACCESS_KEY",
      "GITHUB_TOKEN",
      "OPENAI_API_KEY",
      "RANDOM_AMBIENT_VALUE",
    ]);
    expect(result.exposedKeys).toEqual([
      "CI",
      "GIT_TERMINAL_PROMPT",
      "HOME",
      "LANG",
      "LC_ALL",
      "NODE_ENV",
      "PATH",
      "SHELL",
      "TERM",
      "TMPDIR",
      "TZ",
      "USER",
    ]);
  });

  it("allows only scoped worker gateway extras and never lets overrides replace base allowlist values", () => {
    const gatewayKey = ORCH_WORKER_GATEWAY_ENV_PREFIX + "API_KEY";
    const gatewayUrlKey = ORCH_WORKER_GATEWAY_ENV_PREFIX + "URL";
    const result = projectZeroLeakEnv({ PATH: "/safe/base-path" }, {
      [gatewayKey]: "scoped-gateway-credential-reference",
      [gatewayUrlKey]: "https://gateway.invalid",
      PATH: "/attacker-controlled-path",
      NODE_OPTIONS: "--require ./evil.js",
      LD_PRELOAD: "/tmp/evil.so",
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      CUSTOM_API_KEY: "must-not-leak",
      CUSTOM_NONSECRET_VALUE: "must-not-leak",
    });

    expect(ORCH_WORKER_GATEWAY_ENV_PREFIX).toBe("ORCH_WORKER_GATEWAY_");
    expect(result.env).toEqual({
      PATH: "/safe/base-path",
      [gatewayKey]: "scoped-gateway-credential-reference",
      [gatewayUrlKey]: "https://gateway.invalid",
    });
    expect(result.strippedKeys).toEqual([
      "CUSTOM_API_KEY",
      "CUSTOM_NONSECRET_VALUE",
      "DYLD_INSERT_LIBRARIES",
      "LD_PRELOAD",
      "NODE_OPTIONS",
      "PATH",
    ]);
    expect(result.exposedKeys).toEqual([gatewayKey, gatewayUrlKey, "PATH"]);
  });
});

describe("AsymmetricUCB provider selection", () => {
  it("excludes actively quarantined providers even when their historical reliability is high", () => {
    const result = selectAsymmetricUcbProvider({
      nowMs: NOW_MS,
      candidates: [
        makeProvider("alpha", {
          state: "quarantined",
          quarantinedUntil: NOW_MS + 1_000,
          recentDelivered: 1_000,
          recentFailed: 0,
        }),
        makeProvider("beta", {
          recentDelivered: 1,
          recentFailed: 10,
        }),
      ],
    });

    expect(result.selectedProviderGroup).toBe("beta");
    expect(result.promotedProbingGroups).toEqual([]);
    expect(result.scores.find(score => score.providerGroup === "alpha")?.eligible).toBe(false);
    expect(result.scores.find(score => score.providerGroup === "beta")?.eligible).toBe(true);
  });

  it("promotes expired quarantines into probing candidates and makes them eligible", () => {
    const result = selectAsymmetricUcbProvider({
      nowMs: NOW_MS,
      candidates: [
        makeProvider("alpha", {
          state: "quarantined",
          quarantinedUntil: NOW_MS,
          recentDelivered: 5,
          recentFailed: 0,
        }),
      ],
    });

    expect(result.promotedProbingGroups).toEqual(["alpha"]);
    expect(result.scores.find(score => score.providerGroup === "alpha")?.eligible).toBe(true);
    expect(result.selectedProviderGroup).toBe("alpha");
  });

  it("prefers a higher-reliability provider over a repeatedly failing provider", () => {
    const result = selectAsymmetricUcbProvider({
      nowMs: NOW_MS,
      candidates: [
        makeProvider("reliable", {
          recentDelivered: 100,
          recentFailed: 0,
        }),
        makeProvider("failing", {
          recentDelivered: 0,
          recentFailed: 10,
        }),
      ],
    });
    const reliableScore = result.scores.find(score => score.providerGroup === "reliable")?.score;
    const failingScore = result.scores.find(score => score.providerGroup === "failing")?.score;

    expect(result.selectedProviderGroup).toBe("reliable");
    expect(reliableScore).toBeDefined();
    expect(failingScore).toBeDefined();
    expect(reliableScore ?? Number.NEGATIVE_INFINITY).toBeGreaterThan(
      failingScore ?? Number.POSITIVE_INFINITY,
    );
  });

  it("returns null when every provider is actively quarantined or explicitly excluded", () => {
    const result = selectAsymmetricUcbProvider({
      nowMs: NOW_MS,
      candidates: [
        makeProvider("alpha", {
          state: "quarantined",
          quarantinedUntil: NOW_MS + 1_000,
        }),
        makeProvider("beta"),
      ],
      excludeProviderGroups: ["beta"],
    });

    expect(result.selectedProviderGroup).toBeNull();
    expect(result.scores.every(score => !score.eligible)).toBe(true);
  });
});

describe("watchdog failover evaluation", () => {
  it("renews the lease for a healthy running attempt", () => {
    const attempt = makeAttempt({
      attemptId: "attempt-live",
      nodeId: "node-live",
      providerGroup: "alpha",
      lastHeartbeatAt: NOW_MS - 10_000,
    });
    const result = evaluateWatchdogTick({
      attempts: [attempt],
      providers: [makeProvider("alpha")],
      nowMs: NOW_MS,
      limits: makeLimits(),
    });

    expect(result).toEqual({
      actions: [{
        attemptId: "attempt-live",
        nodeId: "node-live",
        providerGroup: "alpha",
        probeState: "alive_progressing",
        action: "renew_lease",
        failureReason: null,
        quarantinedUntil: null,
        failoverProviderGroup: null,
      }],
      quarantinedProviders: [],
      promotedProbingGroups: [],
    });
  });

  it("quarantines and fails over a running attempt at exactly 90 seconds of silence", () => {
    const attempt = makeAttempt({
      attemptId: "attempt-stalled",
      nodeId: "node-stalled",
      providerGroup: "alpha",
      lastHeartbeatAt: NOW_MS - 90_000,
    });
    const result = evaluateWatchdogTick({
      attempts: [attempt],
      providers: [
        makeProvider("alpha"),
        makeProvider("beta", { recentDelivered: 100, recentFailed: 0 }),
        makeProvider("gamma", { recentDelivered: 0, recentFailed: 10 }),
      ],
      nowMs: NOW_MS,
      limits: makeLimits(),
    });

    expect(result.actions).toEqual([{
      attemptId: "attempt-stalled",
      nodeId: "node-stalled",
      providerGroup: "alpha",
      probeState: "stalled_90s",
      action: "quarantine_and_failover",
      failureReason: "stall_90s",
      quarantinedUntil: NOW_MS + 900_000,
      failoverProviderGroup: "beta",
    }]);
    expect(result.quarantinedProviders).toEqual(["alpha"]);
  });

  it("treats an explicit quota_429 report as quota exhaustion with a 15-minute quarantine", () => {
    const attempt = makeAttempt({
      attemptId: "attempt-quota",
      nodeId: "node-quota",
      providerGroup: "alpha",
      lastHeartbeatAt: NOW_MS - 1_000,
    });
    const result = evaluateWatchdogTick({
      attempts: [attempt],
      providers: [makeProvider("alpha"), makeProvider("beta")],
      nowMs: NOW_MS,
      limits: makeLimits(),
      reportedFailures: [{ attemptId: "attempt-quota", reason: "quota_429" }],
    });

    expect(result.actions).toEqual([{
      attemptId: "attempt-quota",
      nodeId: "node-quota",
      providerGroup: "alpha",
      probeState: "quota_exhausted",
      action: "quarantine_and_failover",
      failureReason: "quota_429",
      quarantinedUntil: NOW_MS + 900_000,
      failoverProviderGroup: "beta",
    }]);
  });

  it.each([
    ["auth_error"],
    ["endpoint_down"],
  ] as const)("treats an explicit %s report as a gone process", reason => {
    const attempt = makeAttempt({
      attemptId: "attempt-" + reason,
      nodeId: "node-" + reason,
      providerGroup: "alpha",
      lastHeartbeatAt: NOW_MS - 1_000,
    });
    const result = evaluateWatchdogTick({
      attempts: [attempt],
      providers: [makeProvider("alpha"), makeProvider("beta")],
      nowMs: NOW_MS,
      limits: makeLimits(),
      reportedFailures: [{ attemptId: attempt.attemptId, reason }],
    });

    expect(result.actions[0]).toMatchObject({
      probeState: "process_gone",
      action: "quarantine_and_failover",
      failureReason: reason,
      quarantinedUntil: NOW_MS + 900_000,
      failoverProviderGroup: "beta",
    });
  });

  it("uses a two-pass failure scan so simultaneously failing alpha and beta both fail over to healthy gamma", () => {
    const attempts = [
      makeAttempt({
        attemptId: "attempt-alpha",
        nodeId: "node-alpha",
        providerGroup: "alpha",
        lastHeartbeatAt: NOW_MS - 90_000,
      }),
      makeAttempt({
        attemptId: "attempt-beta",
        nodeId: "node-beta",
        providerGroup: "beta",
        lastHeartbeatAt: NOW_MS - 90_000,
      }),
    ];
    const result = evaluateWatchdogTick({
      attempts,
      providers: [makeProvider("alpha"), makeProvider("beta"), makeProvider("gamma")],
      nowMs: NOW_MS,
      limits: makeLimits(),
    });

    expect(result.quarantinedProviders).toEqual(["alpha", "beta"]);
    expect(result.actions).toHaveLength(2);
    expect(result.actions.every(action => action.failoverProviderGroup === "gamma")).toBe(true);
  });

  it("returns null failover targets when every provider failing in the same tick is excluded", () => {
    const attempts = [
      makeAttempt({
        attemptId: "attempt-alpha",
        nodeId: "node-alpha",
        providerGroup: "alpha",
        lastHeartbeatAt: NOW_MS - 90_000,
      }),
      makeAttempt({
        attemptId: "attempt-beta",
        nodeId: "node-beta",
        providerGroup: "beta",
        lastHeartbeatAt: NOW_MS - 90_000,
      }),
    ];
    const result = evaluateWatchdogTick({
      attempts,
      providers: [makeProvider("alpha"), makeProvider("beta")],
      nowMs: NOW_MS,
      limits: makeLimits(),
    });

    expect(result.quarantinedProviders).toEqual(["alpha", "beta"]);
    expect(result.actions.map(action => action.failoverProviderGroup)).toEqual([null, null]);
  });

  it("surfaces expired provider quarantines as probing promotions during a tick", () => {
    const attempt = makeAttempt({ lastHeartbeatAt: NOW_MS - 1_000 });
    const result = evaluateWatchdogTick({
      attempts: [attempt],
      providers: [
        makeProvider("alpha"),
        makeProvider("recovered", {
          state: "quarantined",
          quarantinedUntil: NOW_MS - 1,
        }),
      ],
      nowMs: NOW_MS,
      limits: makeLimits(),
    });

    expect(result.promotedProbingGroups).toEqual(["recovered"]);
    expect(result.actions[0]?.action).toBe("renew_lease");
  });
});

describe("airlock selective containment", () => {
  it("quarantines the alert node and transitive forward consumers while preserving disjoint slices", () => {
    const result = computeAirlockSelectiveContainment({
      alertNodeId: "A",
      waveNodeIds: ["A", "B", "C", "D", "E"],
      edges: [
        { producerNodeId: "B", consumerNodeId: "C", artifactSha: "sha-bc" },
        { producerNodeId: "A", consumerNodeId: "B", artifactSha: "sha-ab" },
        { producerNodeId: "D", consumerNodeId: "E", artifactSha: "sha-de" },
      ],
    });

    expect(result.quarantinedNodeIds).toEqual(["A", "B", "C"]);
    expect(result.preservedHealthyNodeIds).toEqual(["D", "E"]);
    expect(result.taintedEdges).toEqual([
      { producerNodeId: "A", consumerNodeId: "B", artifactSha: "sha-ab" },
      { producerNodeId: "B", consumerNodeId: "C", artifactSha: "sha-bc" },
    ]);
    expect(result.summary).toContain("Airlock quarantined 3 node(s)");
  });

  it("handles cyclic forward provenance without revisiting nodes indefinitely", () => {
    const result = computeAirlockSelectiveContainment({
      alertNodeId: "A",
      waveNodeIds: ["A", "B", "C", "D"],
      edges: [
        { producerNodeId: "C", consumerNodeId: "A", artifactSha: "sha-ca" },
        { producerNodeId: "B", consumerNodeId: "C", artifactSha: "sha-bc" },
        { producerNodeId: "A", consumerNodeId: "B", artifactSha: "sha-ab" },
      ],
    });

    expect(result.quarantinedNodeIds).toEqual(["A", "B", "C"]);
    expect(result.preservedHealthyNodeIds).toEqual(["D"]);
    expect(result.taintedEdges).toEqual([
      { producerNodeId: "A", consumerNodeId: "B", artifactSha: "sha-ab" },
      { producerNodeId: "B", consumerNodeId: "C", artifactSha: "sha-bc" },
      { producerNodeId: "C", consumerNodeId: "A", artifactSha: "sha-ca" },
    ]);
  });
});

describe("spec delta validation and resolution authority", () => {
  const validRationale = "This rationale is long enough.";

  it("rejects rationales shorter than 10 non-whitespace characters", () => {
    const result = validateSpecDeltaProposal({
      deltaKind: "promise_clarification",
      rationale: "short",
      patch: { updatedPromises: ["Clarified promise"] },
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain("Rationale must be at least 10 non-whitespace characters.");
  });

  it("counts only non-whitespace rationale characters so interior whitespace cannot inflate length", () => {
    const result = validateSpecDeltaProposal({
      deltaKind: "promise_clarification",
      rationale: "a        b",
      patch: { updatedPromises: ["Clarified promise"] },
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain("Rationale must be at least 10 non-whitespace characters.");
  });

  it("accepts safe relative path expansions", () => {
    const result = validateSpecDeltaProposal({
      deltaKind: "path_expansion",
      rationale: validRationale,
      patch: { addedPaths: ["src/new-file.ts", "docs/nested/file.md"] },
    });

    expect(result).toEqual({ valid: true, errors: [] });
  });

  it("rejects traversal, absolute, drive-prefixed, and .git path expansions", () => {
    const unsafePaths = [
      "../escape.ts",
      "nested/../escape.ts",
      "/absolute.ts",
      "\\absolute.ts",
      "C:\\windows\\file.ts",
      "nested/.git/config",
    ];

    for (const unsafePath of unsafePaths) {
      const result = validateSpecDeltaProposal({
        deltaKind: "path_expansion",
        rationale: validRationale,
        patch: { addedPaths: [unsafePath] },
      });

      expect(result.valid).toBe(false);
      expect(result.errors.some(error => error.includes("without traversal segments"))).toBe(true);
    }
  });

  it("requires path_expansion addedPaths to be a non-empty string array", () => {
    const result = validateSpecDeltaProposal({
      deltaKind: "path_expansion",
      rationale: validRationale,
      patch: { addedPaths: [] },
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain(
      "path_expansion requires patch.addedPaths to be a non-empty array of strings.",
    );
  });

  it("accepts verified moot evidence only when the checked exit code is zero", () => {
    const validResult = validateSpecDeltaProposal({
      deltaKind: "moot_evidence",
      rationale: validRationale,
      patch: { checkCommand: "npm test -- slice", verifiedExitCode: 0 },
    });
    const invalidResult = validateSpecDeltaProposal({
      deltaKind: "moot_evidence",
      rationale: validRationale,
      patch: { checkCommand: "npm test -- slice", verifiedExitCode: 1 },
    });

    expect(validResult).toEqual({ valid: true, errors: [] });
    expect(invalidResult.valid).toBe(false);
    expect(invalidResult.errors).toContain("moot_evidence requires patch.verifiedExitCode to be 0.");
  });

  it("rejects moot evidence without a non-empty check command", () => {
    const result = validateSpecDeltaProposal({
      deltaKind: "moot_evidence",
      rationale: validRationale,
      patch: { checkCommand: "", verifiedExitCode: 0 },
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain(
      "moot_evidence requires patch.checkCommand to be a non-empty string or a non-empty array of non-empty strings.",
    );
  });

  it("validates promise_clarification updatedPromises", () => {
    const validResult = validateSpecDeltaProposal({
      deltaKind: "promise_clarification",
      rationale: validRationale,
      patch: { updatedPromises: ["The API shall preserve ordering."] },
    });
    const invalidResult = validateSpecDeltaProposal({
      deltaKind: "promise_clarification",
      rationale: validRationale,
      patch: { updatedPromises: [] },
    });

    expect(validResult).toEqual({ valid: true, errors: [] });
    expect(invalidResult.valid).toBe(false);
    expect(invalidResult.errors).toContain(
      "promise_clarification requires patch.updatedPromises to be a non-empty array of non-empty strings.",
    );
  });

  it("validates dependency_discovered addedDependencies", () => {
    const validResult = validateSpecDeltaProposal({
      deltaKind: "dependency_discovered",
      rationale: validRationale,
      patch: { addedDependencies: ["node-schema"] },
    });
    const invalidResult = validateSpecDeltaProposal({
      deltaKind: "dependency_discovered",
      rationale: validRationale,
      patch: { addedDependencies: [""] },
    });

    expect(validResult).toEqual({ valid: true, errors: [] });
    expect(invalidResult.valid).toBe(false);
    expect(invalidResult.errors).toContain(
      "dependency_discovered requires patch.addedDependencies to be a non-empty array of non-empty strings.",
    );
  });

  it("allows only pm_room and human resolvers to resolve spec deltas", () => {
    expect(canResolveSpecDelta("pm_room")).toBe(true);
    expect(canResolveSpecDelta("human")).toBe(true);
    expect(canResolveSpecDelta("worker")).toBe(false);
    expect(canResolveSpecDelta("admin")).toBe(false);
    expect(canResolveSpecDelta("")).toBe(false);
  });
});
