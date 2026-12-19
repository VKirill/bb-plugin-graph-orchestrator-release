import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type {
  ExecDispatchNodeCallInput,
  ExecDispatchNodeOutput,
  ExecGetPoolStatusOutput,
  ExecHeartbeatOutput,
  ExecResolveSpecDeltaOutput,
  ExecSubmitSpecDeltaOutput,
  ExecWatchdogTickOutput,
  PoolSchedulerLimits,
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
  type DagRunService,
} from "@/src/modules/dag-engine/server";
import { ZERO_LEAK_ENV_ALLOWLIST } from "@/src/modules/execution-pool";
import {
  EXECUTION_POOL_MIGRATION_STATEMENTS,
  EXECUTION_POOL_TOOL_NAMES,
  createExecutionHostClientRepo,
  createExecutionPoolService,
  createExecutionPoolSqliteRepo,
  createExecutionRpcHandlers,
  registerExecutionTools,
  type ExecutionHostCaller,
  type ExecutionPoolService,
  type ExecutionPoolSqliteRepo,
} from "@/src/modules/execution-pool/server";

type FakeHost = ReturnType<typeof createFakePluginHost>;

const TEST_NOW_MS = 1_770_000_000_000;
const BASE_SHA = "a".repeat(40);
const GATEWAY_URL_KEY = "ORCH_WORKER_GATEWAY_URL";

interface ExecutionIntegrationEnv {
  dataDir: string;
  workspaceRoot: string;
  host: FakeHost;
  coreBridgeService: CoreBridgeService;
  dagRunService: DagRunService;
  sqliteRepo: ExecutionPoolSqliteRepo;
  hostCaller: ExecutionHostCaller;
  executionPoolService: ExecutionPoolService;
  setNow(nowMs: number): void;
  now(): number;
}

function createExecutionIntegrationEnv(options?: {
  defaultLimits?: Partial<PoolSchedulerLimits>;
}): ExecutionIntegrationEnv {
  const dataDir = mkdtempSync(join(tmpdir(), "go-exec-int-data-"));
  const workspaceRoot = mkdtempSync(join(tmpdir(), "go-exec-int-workspace-"));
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
  const hostCaller = createExecutionHostClientRepo(host.bb, {
    allowLocalHostFallback: true,
  });
  const executionPoolService = createExecutionPoolService({
    sqliteRepo,
    hostCaller,
    coreBridgeService,
    nowFn: () => currentNow,
    defaultLimits: options?.defaultLimits ?? { pilotFirstRequired: false },
  });

  host.bb.rpc.register(execRpcContract, createExecutionRpcHandlers({
    executionPoolService,
    coreBridgeService,
  }));
  registerExecutionTools(host.bb, {
    executionPoolService,
    coreBridgeService,
  });

  return {
    dataDir,
    workspaceRoot,
    host,
    coreBridgeService,
    dagRunService,
    sqliteRepo,
    hostCaller,
    executionPoolService,
    setNow(nowMs: number) {
      currentNow = nowMs;
    },
    now() {
      return currentNow;
    },
  };
}

async function disposeExecutionIntegrationEnv(env: ExecutionIntegrationEnv): Promise<void> {
  try {
    await env.host.harness.lifecycle.dispose();
  } finally {
    rmSync(env.dataDir, { recursive: true, force: true });
    rmSync(env.workspaceRoot, { recursive: true, force: true });
  }
}

function createRun(env: ExecutionIntegrationEnv, runId: string): void {
  env.dagRunService.createRun({
    runId,
    projectId: "proj-" + runId,
    title: "Execution integration run " + runId,
    routeKind: "feature",
    projectMode: "brownfield",
  });
}

function makeDispatchInput(
  env: ExecutionIntegrationEnv,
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

function flipFencingToken(token: string): string {
  return (token.startsWith("0") ? "1" : "0") + token.slice(1);
}

function parseToolJson(result: unknown): Record<string, unknown> {
  if (typeof result === "string") {
    return JSON.parse(result) as Record<string, unknown>;
  }
  if (typeof result === "object" && result !== null && "content" in result) {
    const parts = (result as { content: Array<{ type: string; text?: string }> }).content;
    const text = parts.filter(part => part.type === "text").map(part => part.text ?? "").join("");
    return JSON.parse(text) as Record<string, unknown>;
  }
  throw new Error("Unexpected agent tool result shape");
}

function providerFromStatus(
  status: ExecGetPoolStatusOutput,
  providerGroup: string,
) {
  const provider = status.providers.find(entry => entry.providerGroup === providerGroup);
  if (provider === undefined) {
    throw new Error("Missing provider row: " + providerGroup);
  }
  return provider;
}

describe("execution-pool SQLite migration and service integration", () => {
  it("installs execution-pool DDL at append-only migration indices 48..54 in a real temp-file SQLite database", async () => {
    const env = createExecutionIntegrationEnv();
    try {
      expect(EXECUTION_POOL_MIGRATION_STATEMENTS).toHaveLength(7);
      const database = env.host.bb.storage.database();
      expect(database.name).not.toBe(":memory:");
      expect(database.name).toContain(tmpdir());
      const rows = database
        .prepare("SELECT id FROM _bb_migrations ORDER BY id ASC")
        .all() as Array<{ id: number }>;
      expect(rows.map(row => row.id)).toEqual(Array.from({ length: 55 }, (_unused, index) => index));
    } finally {
      await disposeExecutionIntegrationEnv(env);
    }
  });

  it("holds non-pilot fanout behind Pilot-First, then throttles at two active review slots with worker seats open", async () => {
    const env = createExecutionIntegrationEnv({ defaultLimits: { pilotFirstRequired: true } });
    try {
      createRun(env, "run-pilot-first");
      expect(env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-missing", "node-x")).reasonCode).toBe("run_not_found");

      const pilot = env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-pilot-first", "node-a", {
        isPilot: true,
        providerGroup: "alpha",
      }));
      expect(pilot.ok).toBe(true);
      expect(pilot.attempt?.isPilot).toBe(true);
      expect(env.host.harness.inspection.realtimeSignals.some(signal =>
        signal.channel === "graph-orchestrator" &&
        typeof signal.payload === "object" &&
        signal.payload !== null &&
        (signal.payload as { type?: unknown }).type === "exec.attempt.dispatched"
      )).toBe(true);

      const held = env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-pilot-first", "node-b", {
        providerGroup: "alpha",
      }));
      expect(held).toMatchObject({
        ok: false,
        reasonCode: "pilot_first_barrier_held",
        attempt: null,
      });

      const completedPilot = env.executionPoolService.heartbeatOrComplete({
        attemptId: pilot.attempt?.attemptId ?? "",
        fencingToken: pilot.attempt?.fencingToken ?? "",
        nextStatus: "completed",
      });
      expect(completedPilot).toMatchObject({ ok: true, reasonCode: "status_updated" });

      const fanout = env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-pilot-first", "node-b", {
        providerGroup: "alpha",
      }));
      expect(fanout).toMatchObject({ ok: true, reasonCode: "dispatched" });
      const completedFanout = env.executionPoolService.heartbeatOrComplete({
        attemptId: fanout.attempt?.attemptId ?? "",
        fencingToken: fanout.attempt?.fencingToken ?? "",
        nextStatus: "completed",
      });
      expect(completedFanout.ok).toBe(true);

      const throttled = env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-pilot-first", "node-c", {
        providerGroup: "alpha",
      }));
      expect(throttled).toMatchObject({
        ok: false,
        reasonCode: "review_slots_throttled",
        attempt: null,
      });
      const status = env.executionPoolService.getPoolStatus({ runId: "run-pilot-first" });
      expect(status.activeSeats).toBe(0);
      expect(status.activeReviewSlots).toBe(2);
      expect(status.pilotNodeId).toBe("node-a");
      expect(status.pilotClosed).toBe(true);
    } finally {
      await disposeExecutionIntegrationEnv(env);
    }
  });

  it("renews and completes with the exact cryptographic fencing token while rejecting wrong and stale tokens without mutation", async () => {
    const env = createExecutionIntegrationEnv();
    try {
      createRun(env, "run-fencing");
      const dispatched = env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-fencing", "node-a", {
        providerGroup: "alpha",
      }));
      const attempt = dispatched.attempt;
      if (attempt === null) {
        throw new Error("dispatch did not create an attempt");
      }

      const renewed = env.executionPoolService.heartbeatOrComplete({
        attemptId: attempt.attemptId,
        fencingToken: attempt.fencingToken,
      });
      expect(renewed).toMatchObject({ ok: true, reasonCode: "heartbeat_renewed" });
      expect(renewed.attempt?.lastHeartbeatAt).toBe(env.now());

      const wrongToken = flipFencingToken(attempt.fencingToken);
      const rejected = env.executionPoolService.heartbeatOrComplete({
        attemptId: attempt.attemptId,
        fencingToken: wrongToken,
        nextStatus: "completed",
      });
      expect(rejected).toMatchObject({
        ok: false,
        reasonCode: "fencing_token_mismatch",
        attempt: null,
      });
      const unchanged = env.sqliteRepo.getAttempt(attempt.attemptId);
      expect(unchanged?.status).toBe("running");
      expect(unchanged?.endedAt).toBeNull();

      const completed = env.executionPoolService.heartbeatOrComplete({
        attemptId: attempt.attemptId,
        fencingToken: attempt.fencingToken,
        nextStatus: "completed",
      });
      expect(completed).toMatchObject({ ok: true, reasonCode: "status_updated" });
      expect(completed.attempt?.endedAt).toBe(env.now());

      const stale = env.executionPoolService.heartbeatOrComplete({
        attemptId: attempt.attemptId,
        fencingToken: attempt.fencingToken,
      });
      expect(stale).toMatchObject({
        ok: false,
        reasonCode: "attempt_already_terminal",
      });
      expect(env.sqliteRepo.getAttempt(attempt.attemptId)?.status).toBe("completed");
    } finally {
      await disposeExecutionIntegrationEnv(env);
    }
  });

  it("runs a Zero-Leak child through process.execPath with only the 12 allowlisted variables plus the safe gateway variable", async () => {
    const env = createExecutionIntegrationEnv();
    const managedKeys = [
      ...ZERO_LEAK_ENV_ALLOWLIST,
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "GITHUB_TOKEN",
      "AWS_SECRET_ACCESS_KEY",
    ];
    const originalValues = new Map<string, string | undefined>(
      managedKeys.map(key => [key, process.env[key]]),
    );
    const restoreEnvironment = () => {
      for (const key of managedKeys) {
        const value = originalValues.get(key);
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    };

    try {
      process.env.PATH = process.platform === "win32" ? "C:\\Windows\\System32" : "/usr/bin:/bin";
      process.env.HOME = env.workspaceRoot;
      process.env.USER = "zero-leak-test";
      process.env.SHELL = process.platform === "win32" ? "C:\\Windows\\System32\\cmd.exe" : "/bin/sh";
      process.env.LANG = "C.UTF-8";
      process.env.LC_ALL = "C.UTF-8";
      process.env.TZ = "UTC";
      process.env.TMPDIR = env.workspaceRoot;
      process.env.TERM = "xterm-256color";
      process.env.NODE_ENV = "test";
      process.env.CI = "true";
      process.env.GIT_TERMINAL_PROMPT = "0";
      process.env.OPENAI_API_KEY = "openai-secret";
      process.env.ANTHROPIC_API_KEY = "anthropic-secret";
      process.env.GITHUB_TOKEN = "github-secret";
      process.env.AWS_SECRET_ACCESS_KEY = "aws-secret";

      const output = await env.executionPoolService.runZeroLeakWorker({
        workspaceRoot: env.workspaceRoot,
        argv: [process.execPath, "-e", "delete process.env.__CF_USER_TEXT_ENCODING;process.stdout.write(JSON.stringify(process.env))"],
        timeoutMs: 10000,
        extraSafeEnv: {
          [GATEWAY_URL_KEY]: "https://worker-gateway.invalid",
          FAKE_SECRET_KEY: "must-not-leak",
        },
      }, { hostId: "local" });

      expect(output).toMatchObject({
        launched: true,
        exitCode: 0,
        timedOut: false,
      });
      const childEnv = JSON.parse(output.stdoutSnippet) as Record<string, string>;
      expect(childEnv.OPENAI_API_KEY).toBeUndefined();
      expect(childEnv.ANTHROPIC_API_KEY).toBeUndefined();
      expect(childEnv.GITHUB_TOKEN).toBeUndefined();
      expect(childEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(childEnv.FAKE_SECRET_KEY).toBeUndefined();
      expect(childEnv[GATEWAY_URL_KEY]).toBe("https://worker-gateway.invalid");
      const expectedExposedKeys = [...ZERO_LEAK_ENV_ALLOWLIST, GATEWAY_URL_KEY].sort();
      const win32OsInjectedEnvKeys = new Set([
        "COMSPEC",
        "HOMEDRIVE",
        "HOMEPATH",
        "PATHEXT",
        "SYSTEMDRIVE",
        "SYSTEMROOT",
        "TEMP",
        "TMP",
        "USERDOMAIN",
        "USERNAME",
        "USERPROFILE",
        "WINDIR",
      ]);
      const observedKeys = Object.keys(childEnv)
        .filter(key => process.platform !== "win32" || !win32OsInjectedEnvKeys.has(key.toUpperCase()))
        .sort();
      expect(observedKeys).toEqual(expectedExposedKeys);
      expect(output.exposedEnvKeys).toEqual(expectedExposedKeys);

      const currentProcess = await env.executionPoolService.probeWorkerProcess({
        pid: process.pid,
      }, { hostId: "local" });
      expect(currentProcess).toEqual({ pid: process.pid, alive: true });
      const missingProcess = await env.executionPoolService.probeWorkerProcess({
        pid: 999999,
      }, { hostId: "local" });
      expect(missingProcess).toEqual({ pid: 999999, alive: false });
    } finally {
      restoreEnvironment();
      await disposeExecutionIntegrationEnv(env);
    }
  });

  it("quarantines stalled and quota-failed providers for 15 minutes, fails over through AsymmetricUCB, and promotes expired quarantines to probing", async () => {
    const env = createExecutionIntegrationEnv();
    try {
      createRun(env, "run-watchdog");
      const stalledDispatch = env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-watchdog", "node-stall", {
        providerGroup: "alpha",
      }));
      const stalledAttempt = stalledDispatch.attempt;
      if (stalledAttempt === null) {
        throw new Error("stalled fixture dispatch failed");
      }

      const stallTickAt = TEST_NOW_MS + 95_000;
      env.setNow(stallTickAt);
      const stallTick = env.executionPoolService.runWatchdogTick({
        runId: "run-watchdog",
      });
      const stallAction = stallTick.actions.find(action => action.attemptId === stalledAttempt.attemptId);
      expect(stallAction).toMatchObject({
        probeState: "stalled_90s",
        action: "quarantine_and_failover",
        failureReason: "stall_90s",
        failoverProviderGroup: "beta",
      });
      const alphaQuarantinedUntil = stallTickAt + 900_000;
      expect(stallAction?.quarantinedUntil).toBe(alphaQuarantinedUntil);
      expect(stallTick.quarantinedProviders).toEqual(["alpha"]);
      expect(env.sqliteRepo.getAttempt(stalledAttempt.attemptId)?.status).toBe("stalled");
      let status = env.executionPoolService.getPoolStatus({ runId: "run-watchdog" });
      expect(providerFromStatus(status, "alpha")).toMatchObject({
        state: "quarantined",
        failureReason: "stall_90s",
        quarantinedUntil: alphaQuarantinedUntil,
      });

      env.setNow(stallTickAt);
      const quotaDispatch = env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-watchdog", "node-quota", {
        providerGroup: "beta",
      }));
      const quotaAttempt = quotaDispatch.attempt;
      if (quotaAttempt === null) {
        throw new Error("quota fixture dispatch failed");
      }
      const quotaTickAt = stallTickAt + 1_000;
      env.setNow(quotaTickAt);
      const quotaTick = env.executionPoolService.runWatchdogTick({
        runId: "run-watchdog",
        reportedFailures: [{
          attemptId: quotaAttempt.attemptId,
          reason: "quota_429",
        }],
      });
      const quotaAction = quotaTick.actions.find(action => action.attemptId === quotaAttempt.attemptId);
      expect(quotaAction).toMatchObject({
        probeState: "quota_exhausted",
        action: "quarantine_and_failover",
        failureReason: "quota_429",
        failoverProviderGroup: "gamma",
      });
      expect(quotaAction?.quarantinedUntil).toBe(quotaTickAt + 900_000);
      expect(env.sqliteRepo.getAttempt(quotaAttempt.attemptId)?.status).toBe("failover");
      status = env.executionPoolService.getPoolStatus({ runId: "run-watchdog" });
      expect(providerFromStatus(status, "beta")).toMatchObject({
        state: "quarantined",
        failureReason: "quota_429",
        quarantinedUntil: quotaTickAt + 900_000,
      });
      expect(env.host.harness.inspection.realtimeSignals.some(signal =>
        typeof signal.payload === "object" &&
        signal.payload !== null &&
        (signal.payload as { type?: unknown }).type === "exec.watchdog.quarantined"
      )).toBe(true);

      env.setNow(alphaQuarantinedUntil + 1);
      const recoveryTick = env.executionPoolService.runWatchdogTick({
        runId: "run-watchdog",
      });
      expect(recoveryTick.promotedProbingGroups).toContain("alpha");
      status = env.executionPoolService.getPoolStatus({ runId: "run-watchdog" });
      expect(providerFromStatus(status, "alpha")).toMatchObject({
        state: "probing",
        quarantinedUntil: null,
      });
    } finally {
      await disposeExecutionIntegrationEnv(env);
    }
  });

  it("contains Airlock taint selectively across A -> B while preserving disjoint healthy C as running", async () => {
    const env = createExecutionIntegrationEnv();
    try {
      createRun(env, "run-airlock");
      for (const nodeId of ["node-a", "node-b", "node-c"]) {
        const dispatched = env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-airlock", nodeId, {
          providerGroup: "alpha",
        }));
        expect(dispatched.ok).toBe(true);
      }
      const edge = env.executionPoolService.reportArtifactConsumption({
        runId: "run-airlock",
        consumerNodeId: "node-b",
        producerNodeId: "node-a",
        artifactSha: "artifact-sha-1",
      });
      expect(edge.ok).toBe(true);

      const contained = env.executionPoolService.runAirlockTaintContainment({
        runId: "run-airlock",
        alertNodeId: "node-a",
      });
      expect(contained.ok).toBe(true);
      expect(contained.containment.quarantinedNodeIds).toEqual(["node-a", "node-b"]);
      expect(contained.containment.preservedHealthyNodeIds).toEqual(["node-c"]);
      expect(contained.containment.taintedEdges).toEqual([{
        producerNodeId: "node-a",
        consumerNodeId: "node-b",
        artifactSha: "artifact-sha-1",
      }]);
      expect(contained.quarantinedAttemptIds).toHaveLength(2);

      const status = env.executionPoolService.getPoolStatus({ runId: "run-airlock" });
      const statusByNode = new Map(status.attempts.map(attempt => [attempt.nodeId, attempt.status]));
      expect(statusByNode.get("node-a")).toBe("quarantined_taint");
      expect(statusByNode.get("node-b")).toBe("quarantined_taint");
      expect(statusByNode.get("node-c")).toBe("running");
      expect(env.host.harness.inspection.realtimeSignals.some(signal =>
        typeof signal.payload === "object" &&
        signal.payload !== null &&
        (signal.payload as { type?: unknown }).type === "exec.airlock.contained"
      )).toBe(true);
    } finally {
      await disposeExecutionIntegrationEnv(env);
    }
  });

  it("validates SPEC_DELTA_PROPOSAL patches, fails worker self-resolution closed, and enforces one-shot pm_room resolution", async () => {
    const env = createExecutionIntegrationEnv();
    try {
      createRun(env, "run-spec-delta");
      const dispatched = env.executionPoolService.dispatchNode(makeDispatchInput(env, "run-spec-delta", "node-a", {
        providerGroup: "alpha",
      }));
      const attempt = dispatched.attempt;
      if (attempt === null) {
        throw new Error("spec delta fixture dispatch failed");
      }

      const invalid = env.executionPoolService.submitSpecDelta({
        runId: "run-spec-delta",
        sourceAttemptId: attempt.attemptId,
        nodeId: "node-a",
        baseContractSha: BASE_SHA,
        deltaKind: "path_expansion",
        rationale: "The worker needs one more owned path.",
        patch: { addedPaths: ["../outside.ts"] },
      });
      expect(invalid.ok).toBe(false);
      expect(invalid.errors.join("\n")).toContain("path_expansion patch.addedPaths");
      expect(invalid.proposal).toBeNull();

      const submitted = env.executionPoolService.submitSpecDelta({
        runId: "run-spec-delta",
        sourceAttemptId: attempt.attemptId,
        nodeId: "node-a",
        baseContractSha: BASE_SHA,
        deltaKind: "path_expansion",
        rationale: "The worker needs one more owned path.",
        patch: { addedPaths: ["src/additional-owned-file.ts"] },
      });
      expect(submitted).toMatchObject({ ok: true, errors: [] });
      expect(submitted.proposal?.status).toBe("pending");
      const proposalId = submitted.proposal?.proposalId ?? "";

      const workerResolution = env.executionPoolService.resolveSpecDelta({
        proposalId,
        status: "accepted_recompiled",
        resolverRole: "worker",
        resolvedBy: "worker-self",
      });
      expect(workerResolution).toMatchObject({
        ok: false,
        reasonCode: "resolver_role_forbidden",
        proposal: null,
      });
      expect(env.sqliteRepo.getSpecDeltaProposal(proposalId)?.status).toBe("pending");

      const pmResolution = env.executionPoolService.resolveSpecDelta({
        proposalId,
        status: "accepted_recompiled",
        resolverRole: "pm_room",
        resolvedBy: "pm-room",
      });
      expect(pmResolution).toMatchObject({ ok: true, reasonCode: "resolved" });
      expect(pmResolution.proposal?.status).toBe("accepted_recompiled");
      expect(pmResolution.proposal?.resolvedBy).toBe("pm-room");

      const secondResolution = env.executionPoolService.resolveSpecDelta({
        proposalId,
        status: "rejected",
        resolverRole: "human",
        resolvedBy: "owner",
      });
      expect(secondResolution).toMatchObject({
        ok: false,
        reasonCode: "proposal_already_resolved",
      });
      expect(secondResolution.proposal?.status).toBe("accepted_recompiled");
      expect(env.host.harness.inspection.realtimeSignals.some(signal =>
        typeof signal.payload === "object" &&
        signal.payload !== null &&
        (signal.payload as { type?: unknown }).type === "exec.spec_delta.proposed"
      )).toBe(true);
      expect(env.host.harness.inspection.realtimeSignals.some(signal =>
        typeof signal.payload === "object" &&
        signal.payload !== null &&
        (signal.payload as { type?: unknown }).type === "exec.spec_delta.resolved"
      )).toBe(true);
    } finally {
      await disposeExecutionIntegrationEnv(env);
    }
  });

  it("serves all eight exec RPC endpoints and both graph_orchestrator_exec_* agent tools end-to-end", async () => {
    const env = createExecutionIntegrationEnv();
    try {
      createRun(env, "run-rpc-tools");
      expect(Object.keys(execRpcContract)).toHaveLength(8);
      expect(env.host.harness.inspection.registrations.agentTools.map(tool => tool.name)).toEqual([
        ...EXECUTION_POOL_TOOL_NAMES,
      ]);

      const rpcDispatch = await env.host.harness.behavior.callRpc("execDispatchNode", makeDispatchInput(env, "run-rpc-tools", "node-rpc", {
        providerGroup: "alpha",
      })) as ExecDispatchNodeOutput;
      expect(rpcDispatch).toMatchObject({ ok: true, reasonCode: "dispatched" });
      const rpcAttempt = rpcDispatch.attempt;
      if (rpcAttempt === null) {
        throw new Error("RPC dispatch did not create an attempt");
      }

      const rpcHeartbeat = await env.host.harness.behavior.callRpc("execHeartbeat", {
        attemptId: rpcAttempt.attemptId,
        fencingToken: rpcAttempt.fencingToken,
      }) as ExecHeartbeatOutput;
      expect(rpcHeartbeat).toMatchObject({ ok: true, reasonCode: "heartbeat_renewed" });

      const rpcWatchdog = await env.host.harness.behavior.callRpc("execWatchdogTick", {
        runId: "run-rpc-tools",
      }) as ExecWatchdogTickOutput;
      expect(rpcWatchdog.evaluatedCount).toBe(1);
      expect(rpcWatchdog.quarantinedProviders).toEqual([]);

      const rpcEdge = await env.host.harness.behavior.callRpc("execReportArtifactConsumption", {
        runId: "run-rpc-tools",
        consumerNodeId: "node-rpc-child",
        producerNodeId: "node-rpc",
        artifactSha: "rpc-artifact-sha",
      }) as { ok: boolean };
      expect(rpcEdge.ok).toBe(true);

      const rpcContainment = await env.host.harness.behavior.callRpc("execTaintContainment", {
        runId: "run-rpc-tools",
        alertNodeId: "node-rpc",
        waveNodeIds: ["node-rpc", "node-rpc-child", "node-untouched"],
      }) as { ok: boolean; containment: { quarantinedNodeIds: string[]; preservedHealthyNodeIds: string[] } };
      expect(rpcContainment.ok).toBe(true);
      expect(rpcContainment.containment.quarantinedNodeIds).toEqual(["node-rpc", "node-rpc-child"]);
      expect(rpcContainment.containment.preservedHealthyNodeIds).toEqual(["node-untouched"]);

      const invalidDelta = await env.host.harness.behavior.callRpc("execSubmitSpecDelta", {
        runId: "run-rpc-tools",
        sourceAttemptId: rpcAttempt.attemptId,
        nodeId: "node-rpc",
        baseContractSha: BASE_SHA,
        deltaKind: "path_expansion",
        rationale: "The worker needs one more owned path.",
        patch: { addedPaths: ["../escape.ts"] },
      }) as ExecSubmitSpecDeltaOutput;
      expect(invalidDelta.ok).toBe(false);

      const statusBeforeDelta = env.executionPoolService.getPoolStatus({ runId: "run-rpc-tools" });
      expect(statusBeforeDelta.specDeltas).toEqual([]);

      const toolDispatchRaw = await env.host.harness.behavior.callAgentTool("graph_orchestrator_exec_dispatch", makeDispatchInput(env, "run-rpc-tools", "node-tool", {
        providerGroup: "beta",
      }));
      const toolDispatch = parseToolJson(toolDispatchRaw) as unknown as ExecDispatchNodeOutput;
      expect(toolDispatch).toMatchObject({ ok: true, reasonCode: "dispatched" });
      const toolAttempt = toolDispatch.attempt;
      if (toolAttempt === null) {
        throw new Error("tool dispatch did not create an attempt");
      }

      const toolDeltaRaw = await env.host.harness.behavior.callRpc("execSubmitSpecDelta", {
        runId: "run-rpc-tools",
        sourceAttemptId: toolAttempt.attemptId,
        nodeId: "node-tool",
        baseContractSha: BASE_SHA,
        deltaKind: "dependency_discovered",
        rationale: "The implementation discovered a real dependency.",
        patch: { addedDependencies: ["node-rpc"] },
      });
      const toolDelta = toolDeltaRaw as ExecSubmitSpecDeltaOutput;
      expect(toolDelta.ok).toBe(true);
      const proposalId = toolDelta.proposal?.proposalId ?? "";

      const resolved = await env.host.harness.behavior.callRpc("execResolveSpecDelta", {
        proposalId,
        status: "accepted_recompiled",
        resolverRole: "human",
        resolvedBy: "owner",
      }) as ExecResolveSpecDeltaOutput;
      expect(resolved).toMatchObject({ ok: true, reasonCode: "resolved" });

      const toolWatchdogRaw = await env.host.harness.behavior.callAgentTool("graph_orchestrator_exec_watchdog", {
        runId: "run-rpc-tools",
      });
      const toolWatchdog = parseToolJson(toolWatchdogRaw) as unknown as ExecWatchdogTickOutput;
      expect(toolWatchdog.runId).toBe("run-rpc-tools");
      expect(toolWatchdog.evaluatedCount).toBe(1);

      const poolStatus = await env.host.harness.behavior.callRpc("execGetPoolStatus", {
        runId: "run-rpc-tools",
      }) as ExecGetPoolStatusOutput;
      expect(poolStatus.attempts.map(attempt => attempt.nodeId)).toEqual(expect.arrayContaining(["node-rpc", "node-tool"]));
      expect(poolStatus.specDeltas).toHaveLength(1);
      expect(env.coreBridgeService.activeOperationCount()).toBe(0);
    } finally {
      await disposeExecutionIntegrationEnv(env);
    }
  });
});
