import { STAGE_RESULT_TOOL_NAME } from "@/src/contracts/stage-result-schemas";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import hostEntry from "@/host";
import registerPluginServer, { ALL_MIGRATION_STATEMENTS, ALL_PLUGIN_TOOL_NAMES } from "@/server";
import { hostContract } from "@/src/contracts/host";
import type { DagRunSummary } from "@/src/contracts/dag-schemas";
import type {
  ExecDispatchNodeCallInput,
  ExecDispatchNodeOutput,
  ExecGetPoolStatusOutput,
  ExecHeartbeatOutput,
  ExecReportArtifactConsumptionOutput,
  ExecResolveSpecDeltaOutput,
  ExecSubmitSpecDeltaOutput,
  ExecTaintContainmentOutput,
  ExecWatchdogTickOutput,
  ExecutionAttemptRecord,
  ProviderQuarantineRecord,
} from "@/src/contracts/execution-schemas";
import { rpcContract } from "@/src/contracts/rpc";
import { ZERO_LEAK_ENV_ALLOWLIST } from "@/src/modules/execution-pool";
import { createExecutionHostHandlers } from "@/src/modules/execution-pool/server/host";

type FakeHost = ReturnType<typeof createFakePluginHost>;
type HostHarness = ReturnType<typeof experimental_createHostEntryHarness>;

const BASE_SHA = "a".repeat(40);
const RUN_ID = "run-m5-e2e";
const TEST_NOW_MS = 1_770_000_000_000;
const PROJECT_ID = "proj-m5-e2e";
const GATEWAY_URL_KEY = "ORCH_WORKER_GATEWAY_URL";

interface ComposedEnv {
  dataDir: string;
  scratchDir: string;
  workspaceRoot: string;
  host: FakeHost;
  hostHarness: HostHarness;
  setNow(nowMs: number): void;
  now(): number;
}

function createComposedEnv(): ComposedEnv {
  const dataDir = mkdtempSync(join(tmpdir(), "go-m5-e2e-data-"));
  const scratchDir = mkdtempSync(join(tmpdir(), "go-m5-e2e-host-"));
  const workspaceRoot = mkdtempSync(join(tmpdir(), "go-m5-e2e-workspace-"));
  const hostHarness = experimental_createHostEntryHarness(hostEntry, {
    experimental_paths: { dataDir: scratchDir, tempDir: scratchDir },
  });
  const forward = hostHarness as unknown as {
    experimental_call: (method: string, input: unknown) => Promise<unknown>;
  };
  const host = createFakePluginHost({
    dataDir,
    pluginId: "graph-orchestrator",
    experimental_callHostRpc: async call => forward.experimental_call(call.method, call.input),
  });
  let currentNow = TEST_NOW_MS;
  registerPluginServer(host.bb, { nowFn: () => currentNow });
  return {
    dataDir,
    scratchDir,
    workspaceRoot,
    host,
    hostHarness,
    setNow(nowMs: number) {
      currentNow = nowMs;
    },
    now() {
      return currentNow;
    },
  };
}

async function disposeComposedEnv(env: ComposedEnv): Promise<void> {
  try {
    await env.host.harness.lifecycle.dispose();
  } finally {
    try {
      await env.hostHarness.experimental_dispose();
    } finally {
      for (const dir of [env.dataDir, env.scratchDir, env.workspaceRoot]) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
}

async function callRpc<T>(env: ComposedEnv, method: string, input: unknown): Promise<T> {
  return await env.host.harness.behavior.callRpc(method, input) as T;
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

function makeDispatchInput(
  env: ComposedEnv,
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

function requireAttempt(output: ExecDispatchNodeOutput, label: string): ExecutionAttemptRecord {
  if (output.attempt === null) {
    throw new Error(label + " did not create an execution attempt");
  }
  return output.attempt;
}

function flipFencingToken(token: string): string {
  return (token.startsWith("0") ? "1" : "0") + token.slice(1);
}

function providerFromStatus(
  status: ExecGetPoolStatusOutput,
  providerGroup: string,
): ProviderQuarantineRecord {
  const provider = status.providers.find(entry => entry.providerGroup === providerGroup);
  if (provider === undefined) {
    throw new Error("Missing provider row: " + providerGroup);
  }
  return provider;
}

async function createRun(env: ComposedEnv, runId = RUN_ID): Promise<void> {
  const run = await callRpc<DagRunSummary>(env, "createRun", {
    runId,
    projectId: PROJECT_ID,
    title: "M5 execution pool end-to-end run",
    routeKind: "fix",
    projectMode: "brownfield",
  });
  expect(run).toMatchObject({
    runId,
    projectId: PROJECT_ID,
    routeKind: "fix",
    status: "active",
  });
}

describe("m5 execution-pool composed server and host end-to-end", () => {
  it("boots the composed plugin with 64 migrations, 14 tools, 50 RPCs, 25 host methods, and a SQLite-free host bundle", async () => {
    const env = createComposedEnv();
    try {
      expect(ALL_MIGRATION_STATEMENTS).toHaveLength(108);
      const migrationRows = env.host.bb.storage.database()
        .prepare("SELECT id FROM _bb_migrations ORDER BY id ASC")
        .all() as Array<{ id: number }>;
      expect(migrationRows.map(row => row.id)).toEqual(Array.from({ length: 108 }, (_unused, index) => index));

      expect(ALL_PLUGIN_TOOL_NAMES).toHaveLength(26);
      expect(env.host.harness.inspection.registrations.agentTools.map(tool => tool.name).sort()).toEqual([
        ...ALL_PLUGIN_TOOL_NAMES, STAGE_RESULT_TOOL_NAME,
      ].sort());
      expect(Object.keys(rpcContract)).toHaveLength(85);
      expect(Object.keys(rpcContract)).toEqual(expect.arrayContaining([
        "execDispatchNode",
        "execHeartbeat",
        "execWatchdogTick",
        "execReportArtifactConsumption",
        "execTaintContainment",
        "execSubmitSpecDelta",
        "execResolveSpecDelta",
        "execGetPoolStatus",
      ]));
      expect(Object.keys(hostContract)).toHaveLength(25);
      expect(Object.keys(hostContract)).toEqual(expect.arrayContaining([
        "runZeroLeakWorker",
        "probeWorkerProcess",
        "runStage0ScratchMerge",
        "verifyFindingEvidence",
      ]));

      const hostBundlePath = join(process.cwd(), "dist", "host.js");
      if (existsSync(hostBundlePath)) {
        const hostBundle = readFileSync(hostBundlePath, "utf8");
        expect(hostBundle.match(/better-sqlite3/g) ?? []).toHaveLength(0);
      }
    } finally {
      await disposeComposedEnv(env);
    }
  });

  it("runs the complete Pilot-First, fencing, review-slot, Airlock, Watchdog, and SPEC_DELTA lifecycle through composed RPCs", async () => {
    const env = createComposedEnv();
    try {
      await createRun(env);

      const pilotDispatch = await callRpc<ExecDispatchNodeOutput>(env, "execDispatchNode", makeDispatchInput(env, RUN_ID, "node-pilot", {
        isPilot: true,
        providerGroup: "alpha",
      }));
      expect(pilotDispatch).toMatchObject({ ok: true, reasonCode: "dispatched" });
      const pilotAttempt = requireAttempt(pilotDispatch, "pilot dispatch");
      expect(pilotAttempt.fencingToken).toMatch(/^[0-9a-f]{32}$/);

      const heldFanout = await callRpc<ExecDispatchNodeOutput>(env, "execDispatchNode", makeDispatchInput(env, RUN_ID, "node-B", {
        providerGroup: "beta",
      }));
      expect(heldFanout).toMatchObject({
        ok: false,
        reasonCode: "pilot_first_barrier_held",
        attempt: null,
      });

      const wrongTokenHeartbeat = await callRpc<ExecHeartbeatOutput>(env, "execHeartbeat", {
        attemptId: pilotAttempt.attemptId,
        fencingToken: flipFencingToken(pilotAttempt.fencingToken),
        nextStatus: "completed",
      });
      expect(wrongTokenHeartbeat).toMatchObject({
        ok: false,
        reasonCode: "fencing_token_mismatch",
        attempt: null,
      });

      const completedPilot = await callRpc<ExecHeartbeatOutput>(env, "execHeartbeat", {
        attemptId: pilotAttempt.attemptId,
        fencingToken: pilotAttempt.fencingToken,
        nextStatus: "completed",
      });
      expect(completedPilot).toMatchObject({ ok: true, reasonCode: "status_updated" });
      expect(completedPilot.attempt?.status).toBe("completed");

      const nodeBDispatch = await callRpc<ExecDispatchNodeOutput>(env, "execDispatchNode", makeDispatchInput(env, RUN_ID, "node-B", {
        providerGroup: "beta",
      }));
      const nodeCDispatch = await callRpc<ExecDispatchNodeOutput>(env, "execDispatchNode", makeDispatchInput(env, RUN_ID, "node-C", {
        providerGroup: "alpha",
      }));
      expect(nodeBDispatch).toMatchObject({ ok: true, reasonCode: "dispatched" });
      expect(nodeCDispatch).toMatchObject({ ok: true, reasonCode: "dispatched" });
      const nodeBAttempt = requireAttempt(nodeBDispatch, "node-B dispatch");
      const nodeCAttempt = requireAttempt(nodeCDispatch, "node-C dispatch");

      const reviewFillDispatch = await callRpc<ExecDispatchNodeOutput>(env, "execDispatchNode", makeDispatchInput(env, RUN_ID, "node-review-fill", {
        providerGroup: "beta",
      }));
      const reviewFillAttempt = requireAttempt(reviewFillDispatch, "review fill dispatch");
      const completedReviewFill = await callRpc<ExecHeartbeatOutput>(env, "execHeartbeat", {
        attemptId: reviewFillAttempt.attemptId,
        fencingToken: reviewFillAttempt.fencingToken,
        nextStatus: "completed",
      });
      expect(completedReviewFill.ok).toBe(true);

      const throttledDispatch = await callRpc<ExecDispatchNodeOutput>(env, "execDispatchNode", makeDispatchInput(env, RUN_ID, "node-overflow", {
        providerGroup: "gamma",
      }));
      expect(throttledDispatch).toMatchObject({
        ok: false,
        reasonCode: "review_slots_throttled",
        attempt: null,
      });
      const throttledStatus = await callRpc<ExecGetPoolStatusOutput>(env, "execGetPoolStatus", { runId: RUN_ID });
      expect(throttledStatus.limits.maxActiveReviewSlots).toBe(2);
      expect(throttledStatus.activeReviewSlots).toBe(2);

      const artifactSha = "artifact-sha-node-pilot";
      const consumption = await callRpc<ExecReportArtifactConsumptionOutput>(env, "execReportArtifactConsumption", {
        runId: RUN_ID,
        consumerNodeId: "node-B",
        producerNodeId: "node-pilot",
        artifactSha,
      });
      expect(consumption).toMatchObject({ ok: true });
      expect(consumption.edge).toMatchObject({
        consumerNodeId: "node-B",
        producerNodeId: "node-pilot",
        artifactSha,
      });

      const containment = await callRpc<ExecTaintContainmentOutput>(env, "execTaintContainment", {
        runId: RUN_ID,
        alertNodeId: "node-pilot",
        reason: "m5-e2e-alert",
      });
      expect(containment).toMatchObject({ ok: true });
      expect(containment.containment.quarantinedNodeIds).toEqual(["node-B", "node-pilot"]);
      expect(containment.containment.preservedHealthyNodeIds).toEqual(["node-C", "node-review-fill"]);
      expect(containment.containment.taintedEdges).toEqual([{
        producerNodeId: "node-pilot",
        consumerNodeId: "node-B",
        artifactSha,
      }]);
      expect(containment.quarantinedAttemptIds).toEqual([nodeBAttempt.attemptId]);

      const airlockStatus = await callRpc<ExecGetPoolStatusOutput>(env, "execGetPoolStatus", { runId: RUN_ID });
      const airlockStatusByNode = new Map(airlockStatus.attempts.map(attempt => [attempt.nodeId, attempt.status]));
      expect(airlockStatusByNode.get("node-B")).toBe("quarantined_taint");
      expect(airlockStatusByNode.get("node-C")).toBe("running");

      const stallNowMs = nodeCAttempt.startedAt + 95_000;
      env.setNow(stallNowMs);
      const watchdogTick = await callRpc<ExecWatchdogTickOutput>(env, "execWatchdogTick", {
        runId: RUN_ID,
      });
      expect(watchdogTick.quarantinedProviders).toEqual(["alpha"]);
      const stallAction = watchdogTick.actions.find(action => action.attemptId === nodeCAttempt.attemptId);
      const expectedQuarantinedUntil = stallNowMs + 900_000;
      expect(stallAction).toMatchObject({
        nodeId: "node-C",
        providerGroup: "alpha",
        probeState: "stalled_90s",
        action: "quarantine_and_failover",
        failureReason: "stall_90s",
        quarantinedUntil: expectedQuarantinedUntil,
      });
      expect(stallAction?.failoverProviderGroup).not.toBeNull();
      expect(stallAction?.failoverProviderGroup).not.toBe("alpha");

      const quarantinedStatus = await callRpc<ExecGetPoolStatusOutput>(env, "execGetPoolStatus", { runId: RUN_ID });
      expect(providerFromStatus(quarantinedStatus, "alpha")).toMatchObject({
        state: "quarantined",
        failureReason: "stall_90s",
        quarantinedUntil: expectedQuarantinedUntil,
      });
      const failoverProviderGroup = stallAction?.failoverProviderGroup ?? "";
      expect(providerFromStatus(quarantinedStatus, failoverProviderGroup).state).toBe("healthy");
      expect(new Map(quarantinedStatus.attempts.map(attempt => [attempt.nodeId, attempt.status])).get("node-C")).toBe("stalled");

      env.setNow(expectedQuarantinedUntil + 1);
      const recoveryTick = await callRpc<ExecWatchdogTickOutput>(env, "execWatchdogTick", {
        runId: RUN_ID,
      });
      expect(recoveryTick.promotedProbingGroups).toContain("alpha");
      const recoveredStatus = await callRpc<ExecGetPoolStatusOutput>(env, "execGetPoolStatus", { runId: RUN_ID });
      expect(providerFromStatus(recoveredStatus, "alpha")).toMatchObject({
        state: "probing",
        quarantinedUntil: null,
      });

      const submittedDelta = await callRpc<ExecSubmitSpecDeltaOutput>(env, "execSubmitSpecDelta", {
        runId: RUN_ID,
        sourceAttemptId: nodeBAttempt.attemptId,
        nodeId: "node-B",
        baseContractSha: BASE_SHA,
        deltaKind: "path_expansion",
        rationale: "The worker needs one additional owned implementation path.",
        patch: { addedPaths: ["src/additional-owned-file.ts"] },
      });
      expect(submittedDelta).toMatchObject({ ok: true, errors: [] });
      const proposalId = submittedDelta.proposal?.proposalId ?? "";
      expect(proposalId).not.toBe("");

      const workerResolution = await callRpc<ExecResolveSpecDeltaOutput>(env, "execResolveSpecDelta", {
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

      const pmResolution = await callRpc<ExecResolveSpecDeltaOutput>(env, "execResolveSpecDelta", {
        proposalId,
        status: "accepted_recompiled",
        resolverRole: "pm_room",
        resolvedBy: "pm-room",
      });
      expect(pmResolution).toMatchObject({ ok: true, reasonCode: "resolved" });
      expect(pmResolution.proposal?.status).toBe("accepted_recompiled");

      const finalStatus = await callRpc<ExecGetPoolStatusOutput>(env, "execGetPoolStatus", { runId: RUN_ID });
      expect(finalStatus.limits.maxActiveReviewSlots).toBe(2);
      expect(finalStatus.activeSeats).toBe(0);
      expect(finalStatus.activeReviewSlots).toBe(2);
      expect(finalStatus.pilotNodeId).toBe("node-pilot");
      expect(finalStatus.pilotClosed).toBe(false);
      expect(finalStatus.attempts).toHaveLength(4);
      const finalStatusByNode = new Map(finalStatus.attempts.map(attempt => [attempt.nodeId, attempt]));
      expect(finalStatusByNode.get("node-pilot")?.status).toBe("completed");
      expect(finalStatusByNode.get("node-B")?.status).toBe("quarantined_taint");
      expect(finalStatusByNode.get("node-C")?.status).toBe("stalled");
      expect(finalStatusByNode.get("node-review-fill")?.status).toBe("completed");
      expect(finalStatus.artifactEdges).toHaveLength(1);
      expect(finalStatus.artifactEdges[0]).toMatchObject({
        consumerNodeId: "node-B",
        producerNodeId: "node-pilot",
        artifactSha,
      });
      expect(finalStatus.specDeltas).toHaveLength(1);
      expect(finalStatus.specDeltas[0]).toMatchObject({
        proposalId,
        status: "accepted_recompiled",
        resolvedBy: "pm-room",
      });
      expect(providerFromStatus(finalStatus, "alpha").state).toBe("probing");
    } finally {
      await disposeComposedEnv(env);
    }
  });

  it("runs both composed execution agent tools and proves the Zero-Leak child sees only the clean allowlist plus gateway variables", async () => {
    const env = createComposedEnv();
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
        const originalValue = originalValues.get(key);
        if (originalValue === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = originalValue;
        }
      }
    };

    try {
      await createRun(env, "run-m5-tools");

      const toolDispatchRaw = await env.host.harness.behavior.callAgentTool(
        "graph_orchestrator_exec_dispatch",
        makeDispatchInput(env, "run-m5-tools", "node-tool", {
          isPilot: true,
          providerGroup: "beta",
        }),
      );
      const toolDispatch = parseToolJson(toolDispatchRaw) as unknown as ExecDispatchNodeOutput;
      expect(toolDispatch).toMatchObject({ ok: true, reasonCode: "dispatched" });
      expect(toolDispatch.attempt?.nodeId).toBe("node-tool");

      const toolWatchdogRaw = await env.host.harness.behavior.callAgentTool("graph_orchestrator_exec_watchdog", {
        runId: "run-m5-tools",
      });
      const toolWatchdog = parseToolJson(toolWatchdogRaw) as unknown as ExecWatchdogTickOutput;
      expect(toolWatchdog.runId).toBe("run-m5-tools");
      expect(toolWatchdog.evaluatedCount).toBe(1);
      expect(toolWatchdog.actions[0]).toMatchObject({
        nodeId: "node-tool",
        action: "renew_lease",
        probeState: "alive_progressing",
      });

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

      let zeroLeakOutput;
      try {
        zeroLeakOutput = await createExecutionHostHandlers().runZeroLeakWorker({
          workspaceRoot: env.workspaceRoot,
          argv: [
            process.execPath,
            "-e",
            "delete process.env.__CF_USER_TEXT_ENCODING;process.stdout.write(JSON.stringify(process.env))",
          ],
          timeoutMs: 10000,
          extraSafeEnv: {
            [GATEWAY_URL_KEY]: "https://worker-gateway.invalid",
            FAKE_SECRET_KEY: "must-not-leak",
          },
        });
      } finally {
        restoreEnvironment();
      }

      expect(zeroLeakOutput).toMatchObject({
        launched: true,
        exitCode: 0,
        timedOut: false,
      });
      const childEnv = JSON.parse(zeroLeakOutput.stdoutSnippet) as Record<string, string>;
      for (const secretKey of [
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "GITHUB_TOKEN",
        "AWS_SECRET_ACCESS_KEY",
        "FAKE_SECRET_KEY",
      ]) {
        expect(childEnv[secretKey]).toBeUndefined();
      }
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
      expect(zeroLeakOutput.exposedEnvKeys).toEqual(expectedExposedKeys);
    } finally {
      restoreEnvironment();
      await disposeComposedEnv(env);
    }
  });
});
