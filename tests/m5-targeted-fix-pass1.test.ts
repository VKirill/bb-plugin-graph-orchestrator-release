import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import {
  execDispatchNodeToolInputSchema,
  execHeartbeatInputSchema,
  execWatchdogTickToolInputSchema,
  type AttemptStatus,
  type ExecDispatchNodeCallInput,
  type ExecResolveSpecDeltaOutput,
  type ExecutionAttemptRecord,
  type PoolSchedulerLimits,
} from "@/src/contracts/execution-schemas";
import { execRpcContract } from "@/src/contracts/rpc";
import {
  createCoreBridgeService,
  type CoreBridgeService,
} from "@/src/modules/core-bridge/server";
import {
  createDagRunService,
  createDagSqliteRepo,
  createHostClientRepo,
} from "@/src/modules/dag-engine/server";
import {
  createExecutionHostClientRepo,
  createExecutionPoolService,
  createExecutionPoolSqliteRepo,
  createExecutionRpcHandlers,
  type ExecutionPoolService,
  type ExecutionPoolSqliteRepo,
} from "@/src/modules/execution-pool/server";

type FakeHost = ReturnType<typeof createFakePluginHost>;

const TEST_NOW_MS = 1_770_000_000_000;
const BASE_SHA = "a".repeat(40);

interface TargetedEnv {
  dataDir: string;
  workspaceRoot: string;
  host: FakeHost;
  coreBridgeService: CoreBridgeService;
  sqliteRepo: ExecutionPoolSqliteRepo;
  executionPoolService: ExecutionPoolService;
  setNow(nowMs: number): void;
  now(): number;
}

function createTargetedEnv(options?: {
  defaultLimits?: Partial<PoolSchedulerLimits>;
}): TargetedEnv {
  const dataDir = mkdtempSync(join(tmpdir(), "go-m5-targeted-data-"));
  const workspaceRoot = mkdtempSync(join(tmpdir(), "go-m5-targeted-workspace-"));
  const host = createFakePluginHost({
    dataDir,
    pluginId: "graph-orchestrator",
  });
  let currentNow = TEST_NOW_MS;
  const coreBridgeService = createCoreBridgeService(host.bb);
  const sqliteRepo = createExecutionPoolSqliteRepo(host.bb, {
    nowFn: () => currentNow,
  });
  sqliteRepo.migrate();
  const dagSqliteRepo = createDagSqliteRepo(host.bb);
  const dagRunService = createDagRunService({
    sqliteRepo: dagSqliteRepo,
    hostClientRepo: createHostClientRepo(host.bb),
  });
  const executionPoolService = createExecutionPoolService({
    sqliteRepo,
    hostCaller: createExecutionHostClientRepo(host.bb, { allowLocalHostFallback: true }),
    coreBridgeService,
    nowFn: () => currentNow,
    ...(options?.defaultLimits === undefined ? {} : { defaultLimits: options.defaultLimits }),
  });
  host.bb.rpc.register(execRpcContract, createExecutionRpcHandlers({
    executionPoolService,
    coreBridgeService,
  }));

  return {
    dataDir,
    workspaceRoot,
    host,
    coreBridgeService,
    sqliteRepo,
    executionPoolService,
    setNow(nowMs: number) {
      currentNow = nowMs;
    },
    now() {
      return currentNow;
    },
  };
}

async function disposeTargetedEnv(env: TargetedEnv): Promise<void> {
  try {
    await env.host.harness.lifecycle.dispose();
  } finally {
    rmSync(env.dataDir, { recursive: true, force: true });
    rmSync(env.workspaceRoot, { recursive: true, force: true });
  }
}

function createRun(env: TargetedEnv, runId: string): void {
  const database = env.host.bb.storage.database();
  const now = env.now();
  database
    .prepare(
      "INSERT INTO dag_runs (run_id, project_id, title, route_kind, project_mode, status, contract_version, " +
        "contract_sha, created_at, updated_at) VALUES (?, ?, ?, 'fix', 'brownfield', 'active', 0, NULL, ?, ?)",
    )
    .run(runId, "proj-" + runId, "Targeted regression " + runId, now, now);
}

function makeDispatchInput(
  env: TargetedEnv,
  runId: string,
  nodeId: string,
  overrides: Partial<ExecDispatchNodeCallInput> = {},
): ExecDispatchNodeCallInput {
  return {
    runId,
    nodeId,
    waveIndex: 0,
    modelId: "model-" + nodeId,
    worktreePath: join(env.workspaceRoot, nodeId),
    branchName: "orchestrator/" + nodeId,
    baseSha: BASE_SHA,
    candidateProviders: ["alpha", "beta", "gamma"],
    ...overrides,
  };
}

function requireAttempt(output: { attempt: ExecutionAttemptRecord | null }, label: string): ExecutionAttemptRecord {
  if (output.attempt === null) {
    throw new Error(label + " did not create an attempt");
  }
  return output.attempt;
}

function completeAttempt(env: TargetedEnv, attempt: ExecutionAttemptRecord): void {
  const completed = env.executionPoolService.heartbeatOrComplete({
    attemptId: attempt.attemptId,
    fencingToken: attempt.fencingToken,
    nextStatus: "completed",
  });
  expect(completed).toMatchObject({ ok: true, reasonCode: "status_updated" });
}

function insertCompiledWave(
  env: TargetedEnv,
  runId: string,
  waveIndex: number,
  pilotNodeId: string,
  nodeIds: readonly string[],
): void {
  const database = env.host.bb.storage.database();
  database
    .prepare(
      "INSERT INTO dag_waves (run_id, wave_index, status, pilot_node_id, fanout_held, node_ids_json) " +
        "VALUES (?, ?, 'active', ?, 1, ?)",
    )
    .run(runId, waveIndex, pilotNodeId, JSON.stringify(nodeIds));
  const insertNode = database.prepare(
    "INSERT INTO dag_nodes (run_id, node_id, title, wave_index, tracer, status, attempt_count, closed_contract_sha, " +
      "depends_on_json, owns_paths_json, related_paths_json, spec_promise_ids_json) " +
      "VALUES (?, ?, ?, ?, 0, 'prepared', 0, NULL, '[]', '[]', '[]', '[]')",
  );
  for (const nodeId of nodeIds) {
    insertNode.run(runId, nodeId, "Compiled node " + nodeId, waveIndex);
  }
}

function insertVerifiedReceipt(env: TargetedEnv, input: {
  runId: string;
  nodeId: string;
  createdAt: number;
  superseded: boolean;
}): void {
  env.host.bb.storage.database()
    .prepare(
      "INSERT INTO artifact_receipts (receipt_id, run_id, node_id, contract_version, contract_sha, status, " +
        "can_close_file, superseded, blocking_reasons_json, missing_paths_json, mismatched_paths_json, " +
        "scope_violating_paths_json, stripped_authority_keys_json, declared_files_json, checks_json, created_at) " +
        "VALUES (?, ?, ?, 1, ?, 'verified', 1, ?, '[]', '[]', '[]', '[]', '[]', '[]', '[]', ?)",
    )
    .run(
      "receipt-" + input.runId + "-" + input.nodeId,
      input.runId,
      input.nodeId,
      BASE_SHA,
      input.superseded ? 1 : 0,
      input.createdAt,
    );
}

function providerRow(env: TargetedEnv, providerGroup: string) {
  const provider = env.executionPoolService.getPoolStatus({ runId: "unused" })
    .providers.find(entry => entry.providerGroup === providerGroup);
  if (provider === undefined) {
    throw new Error("Missing provider row " + providerGroup);
  }
  return provider;
}

describe("m5 targeted fix pass 1 regressions", () => {
  it("B1 ignores caller scheduling overrides, assigns only one uncompiled pilot, and fails closed outside the compiled DAG", async () => {
    const env = createTargetedEnv();
    try {
      createRun(env, "run-b1");
      const cleanToolDispatch = {
        runId: "run-b1",
        nodeId: "N",
        waveIndex: 0,
        modelId: "model-N",
        worktreePath: join(env.workspaceRoot, "N"),
        branchName: "orchestrator/N",
        baseSha: BASE_SHA,
      };
      expect(execDispatchNodeToolInputSchema.safeParse(cleanToolDispatch).success).toBe(true);
      expect(execDispatchNodeToolInputSchema.safeParse({
        ...cleanToolDispatch,
        pilotClosed: true,
        limits: { pilotFirstRequired: false },
      }).success).toBe(false);

      const spoofedBeforePilot = env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-b1", "N", {
        providerGroup: "alpha",
        pilotNodeId: "N",
        pilotClosed: true,
        activeReviewSlots: 0,
        limits: { pilotFirstRequired: false, maxConcurrentWorkers: 32, maxActiveReviewSlots: 8, providerQuarantineMs: 1000 },
      }));
      expect(spoofedBeforePilot).toMatchObject({ ok: false, reasonCode: "pilot_first_barrier_held" });

      const pilot = env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-b1", "P", {
        isPilot: true,
        providerGroup: "alpha",
        pilotClosed: true,
      }));
      expect(pilot).toMatchObject({ ok: true, reasonCode: "dispatched" });
      expect(pilot.attempt?.isPilot).toBe(true);

      const spoofedSecondPilot = env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-b1", "N", {
        isPilot: true,
        providerGroup: "beta",
      }));
      expect(spoofedSecondPilot).toMatchObject({ ok: false, reasonCode: "pilot_already_assigned" });
      const spoofedClosed = env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-b1", "N", {
        providerGroup: "beta",
        pilotNodeId: "N",
        pilotClosed: true,
      }));
      expect(spoofedClosed).toMatchObject({ ok: false, reasonCode: "pilot_first_barrier_held" });

      createRun(env, "run-b1-compiled");
      insertCompiledWave(env, "run-b1-compiled", 0, "P", ["P", "N"]);
      const outsideCompiled = env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-b1-compiled", "X", {
        isPilot: true,
        providerGroup: "alpha",
        pilotClosed: true,
      }));
      expect(outsideCompiled).toMatchObject({ ok: false, reasonCode: "node_not_in_compiled_dag" });
      const spoofedCompiledFanout = env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-b1-compiled", "N", {
        isPilot: true,
        providerGroup: "beta",
        pilotClosed: true,
      }));
      expect(spoofedCompiledFanout).toMatchObject({ ok: false, reasonCode: "pilot_first_barrier_held" });
      const authoritativePilot = env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-b1-compiled", "P", {
        isPilot: false,
        providerGroup: "alpha",
      }));
      expect(authoritativePilot).toMatchObject({ ok: true, reasonCode: "dispatched" });
      expect(authoritativePilot.attempt?.isPilot).toBe(true);
    } finally {
      await disposeTargetedEnv(env);
    }
  });

  it("B2 scopes pilot-first state to the exact wave and never leaks wave zero closure into wave one", async () => {
    const env = createTargetedEnv({ defaultLimits: { maxActiveReviewSlots: 3 } });
    try {
      createRun(env, "run-b2");
      const waveZeroPilot = requireAttempt(env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-b2", "P0", {
        waveIndex: 0,
        isPilot: true,
        providerGroup: "alpha",
      })), "wave zero pilot");
      completeAttempt(env, waveZeroPilot);

      const waveOnePilot = requireAttempt(env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-b2", "P2", {
        waveIndex: 1,
        isPilot: true,
        providerGroup: "beta",
      })), "wave one pilot");
      const heldWaveOneFanout = env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-b2", "N2", {
        waveIndex: 1,
        providerGroup: "gamma",
        pilotClosed: true,
      }));
      expect(heldWaveOneFanout).toMatchObject({ ok: false, reasonCode: "pilot_first_barrier_held" });
      const runningSnapshot = env.executionPoolService.getPoolStatus({ runId: "run-b2" });
      expect(runningSnapshot.pilotNodeId).toBe("P2");
      expect(runningSnapshot.pilotClosed).toBe(false);

      completeAttempt(env, waveOnePilot);
      const allowedWaveOneFanout = env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-b2", "N2", {
        waveIndex: 1,
        providerGroup: "gamma",
      }));
      expect(allowedWaveOneFanout).toMatchObject({ ok: true, reasonCode: "dispatched" });
      const closedSnapshot = env.executionPoolService.getPoolStatus({ runId: "run-b2" });
      expect(closedSnapshot.pilotNodeId).toBe("P2");
      expect(closedSnapshot.pilotClosed).toBe(true);
    } finally {
      await disposeTargetedEnv(env);
    }
  });

  it("B3 supersedes a concurrent attempt atomically and rejects its old fencing token", async () => {
    const env = createTargetedEnv({ defaultLimits: { maxConcurrentWorkers: 1 } });
    try {
      createRun(env, "run-b3");
      const first = requireAttempt(env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-b3", "A", {
        isPilot: true,
        providerGroup: "alpha",
      })), "first attempt");
      const second = requireAttempt(env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-b3", "A", {
        providerGroup: "alpha",
      })), "replacement attempt");
      expect(second.attemptNumber).toBe(first.attemptNumber + 1);

      const attempts = env.sqliteRepo.listAttempts("run-b3").filter(attempt => attempt.nodeId === "A");
      expect(attempts).toHaveLength(2);
      expect(attempts.filter(attempt => attempt.status === "running")).toHaveLength(1);
      expect(env.sqliteRepo.getAttempt(first.attemptId)).toMatchObject({
        status: "failover",
        terminationReason: "superseded_by_new_attempt",
      });
      const staleToken = env.executionPoolService.heartbeatOrComplete({
        attemptId: first.attemptId,
        fencingToken: first.fencingToken,
        nextStatus: "completed",
      });
      expect(staleToken).toMatchObject({ ok: false, reasonCode: "attempt_already_terminal" });
      expect(env.sqliteRepo.getAttempt(second.attemptId)?.status).toBe("running");
    } finally {
      await disposeTargetedEnv(env);
    }
  });

  it("B4 rejects queued as a heartbeat next status in both schema and repository enforcement", async () => {
    const env = createTargetedEnv();
    try {
      createRun(env, "run-b4");
      const attempt = requireAttempt(env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-b4", "A", {
        isPilot: true,
        providerGroup: "alpha",
      })), "heartbeat fixture");
      expect(execHeartbeatInputSchema.safeParse({
        attemptId: attempt.attemptId,
        fencingToken: attempt.fencingToken,
        nextStatus: "queued",
      }).success).toBe(false);
      expect(execHeartbeatInputSchema.safeParse({
        attemptId: attempt.attemptId,
        fencingToken: attempt.fencingToken,
        nextStatus: "completed",
      }).success).toBe(true);

      const rejected = env.sqliteRepo.updateAttemptWithFencingToken({
        attemptId: attempt.attemptId,
        fencingToken: attempt.fencingToken,
        nextStatus: "queued" as AttemptStatus,
        heartbeatAt: env.now(),
      });
      expect(rejected).toMatchObject({ ok: false, reason: "invalid_status_transition" });
      expect(env.sqliteRepo.getAttempt(attempt.attemptId)?.status).toBe("running");
    } finally {
      await disposeTargetedEnv(env);
    }
  });

  it("B5 does not recount a completed attempt after its file-closing receipt is superseded", async () => {
    const env = createTargetedEnv();
    try {
      createRun(env, "run-b5");
      const attempt = requireAttempt(env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-b5", "A", {
        isPilot: true,
        providerGroup: "alpha",
      })), "review fixture");
      completeAttempt(env, attempt);
      expect(env.executionPoolService.getPoolStatus({ runId: "run-b5" }).activeReviewSlots).toBe(1);

      insertVerifiedReceipt(env, {
        runId: "run-b5",
        nodeId: "A",
        createdAt: env.now() + 1,
        superseded: false,
      });
      expect(env.executionPoolService.getPoolStatus({ runId: "run-b5" }).activeReviewSlots).toBe(0);

      env.host.bb.storage.database()
        .prepare("UPDATE artifact_receipts SET superseded = 1 WHERE run_id = ? AND node_id = ?")
        .run("run-b5", "A");
      expect(env.executionPoolService.getPoolStatus({ runId: "run-b5" }).activeReviewSlots).toBe(0);
    } finally {
      await disposeTargetedEnv(env);
    }
  });

  it("B6 preserves an active provider quarantine when a late running attempt completes", async () => {
    const env = createTargetedEnv();
    try {
      createRun(env, "run-b6");
      const pilot = requireAttempt(env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-b6", "P", {
        isPilot: true,
        providerGroup: "alpha",
      })), "pilot");
      completeAttempt(env, pilot);
      const stalled = requireAttempt(env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-b6", "B", {
        providerGroup: "alpha",
      })), "stalled alpha worker");
      const late = requireAttempt(env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-b6", "C", {
        providerGroup: "alpha",
      })), "late alpha worker");

      env.setNow(TEST_NOW_MS + 80_000);
      const renewedLate = env.executionPoolService.heartbeatOrComplete({
        attemptId: late.attemptId,
        fencingToken: late.fencingToken,
      });
      expect(renewedLate.ok).toBe(true);
      const stallTickAt = TEST_NOW_MS + 95_000;
      env.setNow(stallTickAt);
      const tick = env.executionPoolService.runWatchdogTick({ runId: "run-b6" });
      expect(tick.quarantinedProviders).toEqual(["alpha"]);
      expect(env.sqliteRepo.getAttempt(stalled.attemptId)?.status).toBe("stalled");
      const quarantinedUntil = stallTickAt + 900_000;
      expect(providerRow(env, "alpha")).toMatchObject({
        state: "quarantined",
        quarantinedUntil,
      });

      env.setNow(stallTickAt + 1_000);
      const completedLate = env.executionPoolService.heartbeatOrComplete({
        attemptId: late.attemptId,
        fencingToken: late.fencingToken,
        nextStatus: "completed",
      });
      expect(completedLate.ok).toBe(true);
      expect(providerRow(env, "alpha")).toMatchObject({
        state: "quarantined",
        quarantinedUntil,
        recentDelivered: 2,
      });
    } finally {
      await disposeTargetedEnv(env);
    }
  });

  it("B8 ignores caller clock and limit overrides so future RPC time cannot release quarantine early", async () => {
    const env = createTargetedEnv();
    try {
      createRun(env, "run-b8");
      expect(execWatchdogTickToolInputSchema.safeParse({ runId: "run-b8" }).success).toBe(true);
      expect(execWatchdogTickToolInputSchema.safeParse({
        runId: "run-b8",
        nowMs: TEST_NOW_MS + 999_000,
        limits: { providerQuarantineMs: 1_000 },
      }).success).toBe(false);

      const attempt = requireAttempt(env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-b8", "P", {
        isPilot: true,
        providerGroup: "alpha",
      })), "clock fixture");
      expect(attempt.status).toBe("running");
      const quarantinedUntil = TEST_NOW_MS + 900_000;
      env.host.bb.storage.database()
        .prepare(
          "UPDATE provider_quarantine SET state = 'quarantined', failure_reason = 'quota_429', quarantined_until = ?, " +
            "updated_at = ? WHERE provider_group = 'alpha'",
        )
        .run(quarantinedUntil, TEST_NOW_MS);

      const tick = env.executionPoolService.runWatchdogTick({
        runId: "run-b8",
        nowMs: quarantinedUntil + 1_000,
        limits: { providerQuarantineMs: 1_000, stallTimeoutMs: 1_000 },
      });
      expect(tick.promotedProbingGroups).toEqual([]);
      expect(providerRow(env, "alpha")).toMatchObject({
        state: "quarantined",
        quarantinedUntil,
      });
      expect(tick.actions.find(action => action.attemptId === attempt.attemptId)).toMatchObject({
        action: "renew_lease",
        probeState: "alive_progressing",
      });
    } finally {
      await disposeTargetedEnv(env);
    }
  });

  it("B9 durably taints completed producers and never-dispatched forward consumers without exposing sentinel edges", async () => {
    const env = createTargetedEnv({ defaultLimits: { maxActiveReviewSlots: 3 } });
    try {
      createRun(env, "run-b9");
      const pilot = requireAttempt(env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-b9", "P", {
        isPilot: true,
        providerGroup: "alpha",
      })), "wave pilot");
      completeAttempt(env, pilot);
      const producer = requireAttempt(env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-b9", "A", {
        providerGroup: "alpha",
      })), "completed producer");
      completeAttempt(env, producer);
      const edge = env.executionPoolService.reportArtifactConsumption({
        runId: "run-b9",
        consumerNodeId: "Z",
        producerNodeId: "A",
        artifactSha: "artifact-a-z",
      });
      expect(edge.ok).toBe(true);

      const containment = env.executionPoolService.runAirlockTaintContainment({
        runId: "run-b9",
        alertNodeId: "A",
        waveNodeIds: ["A", "Z", "C"],
        reason: "targeted-airlock-alert",
      });
      expect(containment.containment.quarantinedNodeIds).toEqual(["A", "Z"]);
      expect(containment.quarantinedAttemptIds).toEqual([]);
      expect(env.sqliteRepo.listTaintedNodeIds("run-b9")).toEqual(["A", "Z"]);

      const blockedConsumer = env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-b9", "Z", {
        providerGroup: "beta",
      }));
      expect(blockedConsumer).toMatchObject({ ok: false, reasonCode: "node_tainted_quarantined" });
      const disjoint = env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-b9", "C", {
        providerGroup: "beta",
      }));
      expect(disjoint).toMatchObject({ ok: true, reasonCode: "dispatched" });
      const status = env.executionPoolService.getPoolStatus({ runId: "run-b9" });
      expect(status.artifactEdges).toHaveLength(1);
      expect(status.artifactEdges[0]).toMatchObject({
        producerNodeId: "A",
        consumerNodeId: "Z",
        artifactSha: "artifact-a-z",
      });
    } finally {
      await disposeTargetedEnv(env);
    }
  });

  it("B10 binds spec proposals to their run and node and enforces trusted resolver caller context", async () => {
    const env = createTargetedEnv();
    try {
      createRun(env, "run-b10-a");
      createRun(env, "run-b10-b");
      const attempt = requireAttempt(env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-b10-a", "A", {
        isPilot: true,
        providerGroup: "alpha",
      })), "spec delta source");
      const validPatch = { addedPaths: ["src/additional-owned-file.ts"] };
      const validRationale = "The worker needs one more owned path.";

      const crossRun = env.executionPoolService.submitSpecDelta({
        runId: "run-b10-b",
        sourceAttemptId: attempt.attemptId,
        nodeId: "A",
        baseContractSha: BASE_SHA,
        deltaKind: "path_expansion",
        rationale: validRationale,
        patch: validPatch,
      });
      expect(crossRun).toEqual({
        ok: false,
        errors: ["sourceAttemptId does not belong to the specified runId and nodeId."],
        proposal: null,
      });
      const wrongNode = env.executionPoolService.submitSpecDelta({
        runId: "run-b10-a",
        sourceAttemptId: attempt.attemptId,
        nodeId: "other-node",
        baseContractSha: BASE_SHA,
        deltaKind: "path_expansion",
        rationale: validRationale,
        patch: validPatch,
      });
      expect(wrongNode.ok).toBe(false);
      expect(env.sqliteRepo.listSpecDeltaProposals("run-b10-a")).toEqual([]);
      expect(env.sqliteRepo.listSpecDeltaProposals("run-b10-b")).toEqual([]);

      const submitValid = () => {
        const submitted = env.executionPoolService.submitSpecDelta({
          runId: "run-b10-a",
          sourceAttemptId: attempt.attemptId,
          nodeId: "A",
          baseContractSha: BASE_SHA,
          deltaKind: "path_expansion",
          rationale: validRationale,
          patch: validPatch,
        });
        expect(submitted).toMatchObject({ ok: true, errors: [] });
        const proposalId = submitted.proposal?.proposalId;
        if (proposalId === undefined) {
          throw new Error("valid spec delta did not insert");
        }
        return proposalId;
      };

      const untrustedProposalId = submitValid();
      const untrustedCaller = { kind: "agent", role: "worker" } as unknown as { kind: "client" };
      const untrustedResolution = await env.host.harness.behavior.callRpc("execResolveSpecDelta", {
        proposalId: untrustedProposalId,
        status: "accepted_recompiled",
        resolverRole: "pm_room",
        resolvedBy: "spoofed-pm",
      }, { experimental_caller: untrustedCaller }) as ExecResolveSpecDeltaOutput;
      expect(untrustedResolution).toMatchObject({ ok: false, reasonCode: "resolver_role_forbidden" });
      expect(env.sqliteRepo.getSpecDeltaProposal(untrustedProposalId)?.status).toBe("pending");

      const vkPmCaller = { kind: "agent", role: "pm_room" } as unknown as { kind: "client" };
      const vkPmResolution = await env.host.harness.behavior.callRpc("execResolveSpecDelta", {
        proposalId: untrustedProposalId,
        status: "accepted_recompiled",
        resolverRole: "pm_room",
        resolvedBy: "trusted-pm-role",
      }, { experimental_caller: vkPmCaller }) as ExecResolveSpecDeltaOutput;
      expect(vkPmResolution).toMatchObject({ ok: true, reasonCode: "resolved" });

      const clientProposalId = submitValid();
      const clientResolution = await env.host.harness.behavior.callRpc("execResolveSpecDelta", {
        proposalId: clientProposalId,
        status: "rejected",
        resolverRole: "human",
        resolvedBy: "owner-ui",
      }) as ExecResolveSpecDeltaOutput;
      expect(clientResolution).toMatchObject({ ok: true, reasonCode: "resolved" });
      expect(env.sqliteRepo.getSpecDeltaProposal(clientProposalId)?.status).toBe("rejected");
    } finally {
      await disposeTargetedEnv(env);
    }
  });
});
