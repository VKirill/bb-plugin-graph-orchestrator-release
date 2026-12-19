import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import {
  CORE_BRIDGE_MIGRATION_STATEMENTS,
  createBbRuntimeRepo,
} from "@/src/modules/core-bridge/server";
import { createDagSqliteRepo } from "@/src/modules/dag-engine/server";
import {
  evaluateArtifactReceipt,
  evaluateClaimLedger,
} from "@/src/modules/dag-engine";

type FakeHost = ReturnType<typeof createFakePluginHost>;

const SHA_A = "aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899";
const SHA_B = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff00";

function makeHost(): { dataDir: string; host: FakeHost } {
  const dataDir = mkdtempSync(join(tmpdir(), "bb-dag-sqlite-"));
  const host = createFakePluginHost({ dataDir });
  return { dataDir, host };
}

async function disposeHost(dataDir: string, host: FakeHost): Promise<void> {
  try {
    await host.harness.lifecycle.dispose();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

function pilotWaveFixture() {
  return {
    waves: [
      {
        waveIndex: 0,
        status: "pending" as const,
        pilotNodeId: "pilot",
        fanoutHeld: true,
        nodeIds: ["pilot", "side"],
      },
    ],
    nodes: [
      {
        nodeId: "pilot",
        title: "Pilot node",
        waveIndex: 0,
        tracer: true,
        status: "prepared" as const,
        attemptCount: 0,
        closedContractSha: null as string | null,
        dependsOn: [] as string[],
        ownsPaths: ["src/pilot"],
        relatedPaths: [] as string[],
        specPromiseIds: [] as string[],
      },
      {
        nodeId: "side",
        title: "Side node",
        waveIndex: 0,
        tracer: false,
        status: "prepared" as const,
        attemptCount: 0,
        closedContractSha: null as string | null,
        dependsOn: ["pilot"],
        ownsPaths: ["src/side"],
        relatedPaths: [] as string[],
        specPromiseIds: [] as string[],
      },
    ],
  };
}

function verifiedEvaluations(contractVersion: number, contractSha: string) {
  const evaluation = evaluateArtifactReceipt({
    route: "fix",
    nodeOwnsPaths: ["src/pilot"],
    declaredFiles: [],
    observedDiskFiles: [],
    modifiedRepoPaths: [],
    checks: [],
    activeContractRef: { version: contractVersion, sha: contractSha },
    receiptContractRef: { version: contractVersion, sha: contractSha },
  });
  const claimEvaluation = evaluateClaimLedger([], evaluation);
  return { evaluation, claimEvaluation };
}

describe("dag-sqlite-repo co-initialization", () => {
  it("initializes core-bridge thread keys before the DAG tables without migration collision", async () => {
    const { dataDir, host } = makeHost();
    try {
      expect(CORE_BRIDGE_MIGRATION_STATEMENTS.length).toBe(1);
      const runtime = createBbRuntimeRepo(host.bb);
      expect(runtime.ensureThreadKeyTable()).not.toBeNull();
      const dag = createDagSqliteRepo(host.bb);
      expect(() => dag.migrate()).not.toThrow();
      runtime.saveThreadKey({
        threadKey: "worker-1",
        threadId: "thr_1",
        role: "code-worker",
        policyEnforcement: "stock-advisory",
        createdAt: Date.now(),
      });
      expect(runtime.lookupThreadKey("worker-1")?.threadId).toBe("thr_1");
      const run = dag.createRun({
        projectId: "p1",
        title: "Co-init run",
        routeKind: "fix",
        projectMode: "brownfield",
      });
      expect(run.runId.length).toBeGreaterThan(0);
      expect(dag.countActiveRuns()).toBe(1);
      expect(dag.listRunSummaries()).toHaveLength(1);
    } finally {
      await disposeHost(dataDir, host);
    }
  });

  it("initializes the DAG tables before core-bridge thread keys without migration collision", async () => {
    const { dataDir, host } = makeHost();
    try {
      const dag = createDagSqliteRepo(host.bb);
      expect(() => dag.migrate()).not.toThrow();
      const runtime = createBbRuntimeRepo(host.bb);
      expect(runtime.ensureThreadKeyTable()).not.toBeNull();
      expect(runtime.lookupThreadKey("missing-key")).toBeNull();
      runtime.saveThreadKey({
        threadKey: "worker-9",
        threadId: "thr_9",
        role: "critic",
        policyEnforcement: "stock-advisory",
        createdAt: Date.now(),
      });
      expect(runtime.lookupThreadKey("worker-9")?.role).toBe("critic");
      const run = dag.createRun({
        projectId: "p2",
        title: "Reverse order run",
        routeKind: "fix",
        projectMode: "brownfield",
      });
      expect(dag.getRunDetail(run.runId)?.summary.title).toBe("Reverse order run");
    } finally {
      await disposeHost(dataDir, host);
    }
  });
});

describe("dag-sqlite-repo durability", () => {
  it("survives database close and reopen with runs, route events, waves, and nodes intact", async () => {
    const { dataDir, host } = makeHost();
    let active: FakeHost = host;
    try {
      const dag = createDagSqliteRepo(active.bb);
      dag.migrate();
      const run = dag.createRun({
        projectId: "p1",
        title: "Durability run",
        routeKind: "fix",
        projectMode: "brownfield",
      });
      const fixture = pilotWaveFixture();
      dag.saveCompiledWaveDag({
        runId: run.runId,
        contractSha: SHA_A,
        waves: fixture.waves,
        nodes: fixture.nodes,
      });
      dag.recordReroute({
        runId: run.runId,
        eventId: "evt_durable_1",
        fromRoute: "fix",
        toRoute: "feature",
        reason: "needs full pipeline",
      });
      const reopened = await active.harness.lifecycle.reload(() => undefined);
      active = reopened;
      const dag2 = createDagSqliteRepo(reopened.bb);
      const detail = dag2.getRunDetail(run.runId);
      expect(detail).not.toBeNull();
      expect(detail?.summary.routeKind).toBe("feature");
      expect(detail?.summary.contractSha).toBe(SHA_A);
      expect(detail?.routeEvents).toHaveLength(1);
      expect(detail?.routeEvents[0]?.priorContractSha).toBe(SHA_A);
      expect(detail?.waves).toHaveLength(1);
      expect(detail?.nodes).toHaveLength(2);
      expect(detail?.nodes.map((node) => node.nodeId).sort()).toEqual(["pilot", "side"]);
    } finally {
      await disposeHost(dataDir, active);
    }
  });
});

describe("dag-sqlite-repo reroute", () => {
  it("persists fix -> feature route events with priorContractSha and replays duplicate eventIds", async () => {
    const { dataDir, host } = makeHost();
    try {
      const dag = createDagSqliteRepo(host.bb);
      dag.migrate();
      const run = dag.createRun({
        projectId: "p1",
        title: "Reroute run",
        routeKind: "fix",
        projectMode: "brownfield",
      });
      const fixture = pilotWaveFixture();
      dag.saveCompiledWaveDag({
        runId: run.runId,
        contractSha: SHA_A,
        waves: fixture.waves,
        nodes: fixture.nodes,
      });
      const first = dag.recordReroute({
        runId: run.runId,
        eventId: "evt_reroute_1",
        fromRoute: "fix",
        toRoute: "feature",
        reason: "escalate to full pipeline",
      });
      expect(first.event.priorContractSha).toBe(SHA_A);
      expect(first.summary.routeKind).toBe("feature");
      expect(first.idempotentReplay).toBe(false);
      const replay = dag.recordReroute({
        runId: run.runId,
        eventId: "evt_reroute_1",
        fromRoute: "fix",
        toRoute: "feature",
        reason: "escalate to full pipeline",
      });
      expect(replay.idempotentReplay).toBe(true);
      expect(replay.event.eventId).toBe("evt_reroute_1");
      expect(dag.getRunDetail(run.runId)?.routeEvents).toHaveLength(1);
    } finally {
      await disposeHost(dataDir, host);
    }
  });
});

describe("dag-sqlite-repo contract versions", () => {
  it("marks prior receipts superseded on contract bump without deleting rows", async () => {
    const { dataDir, host } = makeHost();
    try {
      const dag = createDagSqliteRepo(host.bb);
      dag.migrate();
      const run = dag.createRun({
        projectId: "p1",
        title: "Version run",
        routeKind: "fix",
        projectMode: "brownfield",
      });
      const fixture = pilotWaveFixture();
      const firstSave = dag.saveCompiledWaveDag({
        runId: run.runId,
        contractSha: SHA_A,
        waves: fixture.waves,
        nodes: fixture.nodes,
      });
      expect(firstSave.contractRef.version).toBe(1);
      const { evaluation, claimEvaluation } = verifiedEvaluations(1, SHA_A);
      dag.recordReceiptAndTransition({
        receiptId: "rc_version_1",
        runId: run.runId,
        nodeId: "pilot",
        contractVersion: 1,
        contractSha: SHA_A,
        evaluation,
        claimEvaluation,
        declaredFiles: [],
        checks: [],
        nextNodeStatus: "file_closed",
        nextWaveStatus: "active",
        nextFanoutHeld: false,
        nextAttemptCount: 2,
        closedContractSha: SHA_A,
        nextRunStatus: "active",
      });
      const bumped = dag.saveCompiledWaveDag({
        runId: run.runId,
        contractSha: SHA_B,
        waves: fixture.waves,
        nodes: fixture.nodes,
      });
      expect(bumped.contractRef.version).toBe(2);
      expect(bumped.supersededReceipts).toBe(1);
      const detail = dag.getRunDetail(run.runId);
      expect(detail?.receipts).toHaveLength(1);
      expect(detail?.receipts[0]?.superseded).toBe(true);
      expect(detail?.receipts[0]?.receiptId).toBe("rc_version_1");
      const pilot = detail?.nodes.find((node) => node.nodeId === "pilot");
      expect(pilot?.waveIndex).toBe(0);
      expect(pilot?.attemptCount).toBe(2);
      const same = dag.saveCompiledWaveDag({
        runId: run.runId,
        contractSha: SHA_B,
        waves: fixture.waves,
        nodes: fixture.nodes,
      });
      expect(same.contractRef.version).toBe(2);
      expect(same.supersededReceipts).toBe(0);
    } finally {
      await disposeHost(dataDir, host);
    }
  });

  it("replays duplicate receiptIds idempotently without extra rows", async () => {
    const { dataDir, host } = makeHost();
    try {
      const dag = createDagSqliteRepo(host.bb);
      dag.migrate();
      const run = dag.createRun({
        projectId: "p1",
        title: "Replay run",
        routeKind: "fix",
        projectMode: "brownfield",
      });
      const fixture = pilotWaveFixture();
      dag.saveCompiledWaveDag({
        runId: run.runId,
        contractSha: SHA_A,
        waves: fixture.waves,
        nodes: fixture.nodes,
      });
      const { evaluation, claimEvaluation } = verifiedEvaluations(1, SHA_A);
      const input = {
        receiptId: "rc_dup_1",
        runId: run.runId,
        nodeId: "pilot",
        contractVersion: 1,
        contractSha: SHA_A,
        evaluation,
        claimEvaluation,
        declaredFiles: [],
        checks: [],
        nextNodeStatus: "file_closed" as const,
        nextWaveStatus: "active" as const,
        nextFanoutHeld: false,
        nextAttemptCount: 0,
        closedContractSha: SHA_A as string | null,
        nextRunStatus: "active" as const,
      };
      const first = dag.recordReceiptAndTransition(input);
      expect(first.idempotentReplay).toBe(false);
      const replay = dag.recordReceiptAndTransition(input);
      expect(replay.idempotentReplay).toBe(true);
      expect(replay.receipt.receiptId).toBe("rc_dup_1");
      expect(dag.getRunDetail(run.runId)?.receipts).toHaveLength(1);
    } finally {
      await disposeHost(dataDir, host);
    }
  });
});

describe("dag-sqlite-repo pilot-first progression", () => {
  it("releases fanout hold on pilot file_closed and completes wave and run", async () => {
    const { dataDir, host } = makeHost();
    try {
      const dag = createDagSqliteRepo(host.bb);
      dag.migrate();
      const run = dag.createRun({
        projectId: "p1",
        title: "Pilot run",
        routeKind: "fix",
        projectMode: "brownfield",
      });
      const fixture = pilotWaveFixture();
      dag.saveCompiledWaveDag({
        runId: run.runId,
        contractSha: SHA_A,
        waves: fixture.waves,
        nodes: fixture.nodes,
      });
      const authorized = dag.updateNodeAuthorization({ runId: run.runId, nodeId: "pilot" });
      expect(authorized.updated).toBe(true);
      expect(authorized.nodeStatus).toBe("authorized");
      const { evaluation, claimEvaluation } = verifiedEvaluations(1, SHA_A);
      const pilotClose = dag.recordReceiptAndTransition({
        receiptId: "rc_pilot_close",
        runId: run.runId,
        nodeId: "pilot",
        contractVersion: 1,
        contractSha: SHA_A,
        evaluation,
        claimEvaluation,
        declaredFiles: [],
        checks: [],
        nextNodeStatus: "file_closed",
        nextWaveStatus: "active",
        nextFanoutHeld: false,
        nextAttemptCount: 0,
        closedContractSha: SHA_A,
        nextRunStatus: "active",
      });
      expect(pilotClose.fanoutHeld).toBe(false);
      expect(pilotClose.nodeStatus).toBe("file_closed");
      expect(dag.getRunDetail(run.runId)?.waves[0]?.fanoutHeld).toBe(false);
      const sideClose = dag.recordReceiptAndTransition({
        receiptId: "rc_side_close",
        runId: run.runId,
        nodeId: "side",
        contractVersion: 1,
        contractSha: SHA_A,
        evaluation,
        claimEvaluation,
        declaredFiles: [],
        checks: [],
        nextNodeStatus: "file_closed",
        nextWaveStatus: "completed",
        nextFanoutHeld: false,
        nextAttemptCount: 0,
        closedContractSha: SHA_A,
        nextRunStatus: "completed",
      });
      expect(sideClose.waveStatus).toBe("completed");
      expect(sideClose.runStatus).toBe("completed");
      expect(dag.getRunDetail(run.runId)?.summary.status).toBe("completed");
    } finally {
      await disposeHost(dataDir, host);
    }
  });

  it("keeps retried nodes in their original wave while incrementing attemptCount", async () => {
    const { dataDir, host } = makeHost();
    try {
      const dag = createDagSqliteRepo(host.bb);
      dag.migrate();
      const run = dag.createRun({
        projectId: "p1",
        title: "Retry run",
        routeKind: "fix",
        projectMode: "brownfield",
      });
      const fixture = pilotWaveFixture();
      dag.saveCompiledWaveDag({
        runId: run.runId,
        contractSha: SHA_A,
        waves: fixture.waves,
        nodes: fixture.nodes,
      });
      const { evaluation, claimEvaluation } = verifiedEvaluations(1, SHA_A);
      const rework = dag.recordReceiptAndTransition({
        receiptId: "rc_rework_1",
        runId: run.runId,
        nodeId: "pilot",
        contractVersion: 1,
        contractSha: SHA_A,
        evaluation,
        claimEvaluation,
        declaredFiles: [],
        checks: [],
        nextNodeStatus: "rework_required",
        nextWaveStatus: "active",
        nextFanoutHeld: true,
        nextAttemptCount: 1,
        closedContractSha: null,
        nextRunStatus: "active",
      });
      expect(rework.nodeStatus).toBe("rework_required");
      const pilot = dag.getRunDetail(run.runId)?.nodes.find((node) => node.nodeId === "pilot");
      expect(pilot?.waveIndex).toBe(0);
      expect(pilot?.attemptCount).toBe(1);
      expect(pilot?.status).toBe("rework_required");
    } finally {
      await disposeHost(dataDir, host);
    }
  });
});
