import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { experimental_vkLifecycle, hostWorker, registerServer } from "@/src/modules/dag-engine/server";
import hostEntry from "@/host";
import registerPluginServer from "@/server";
import type { OrchestratorStatus, RerouteRunOutput } from "@/src/contracts/rpc";
import type { AuthorizeDagNodeOutput, CompiledWaveDagOutput, DagRunDetail, DagRunSummary, SubmitArtifactReceiptOutput } from "@/src/contracts/dag-schemas";

type FakeHost = ReturnType<typeof createFakePluginHost>;
type HostHarness = ReturnType<typeof experimental_createHostEntryHarness>;

const ENROLLED_HOST_ID = "host_e2e_1";

function sha256Bytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sha256File(filePath: string): string {
  return sha256Bytes(readFileSync(filePath));
}

function parseToolJson(result: unknown): Record<string, unknown> {
  if (typeof result === "string") {
    return JSON.parse(result) as Record<string, unknown>;
  }
  if (typeof result === "object" && result !== null && "content" in result) {
    const parts = (result as { content: Array<{ type: string; text?: string }> }).content;
    const text = parts.filter((part) => part.type === "text").map((part) => part.text ?? "").join("");
    return JSON.parse(text) as Record<string, unknown>;
  }
  throw new Error("Unexpected agent tool result shape");
}

interface E2EEnv {
  dataDir: string;
  scratchDir: string;
  host: FakeHost;
  hostHarness: HostHarness;
}

type HostRpcInterceptor = (
  call: { method: string; input: unknown },
  next: () => Promise<unknown>,
) => Promise<unknown>;

function createE2EEnv(): E2EEnv {
  const dataDir = mkdtempSync(join(tmpdir(), "bb-dag-e2e-data-"));
  const scratchDir = mkdtempSync(join(tmpdir(), "bb-dag-e2e-scratch-"));
  const hostHarness = experimental_createHostEntryHarness(hostWorker, {
    experimental_paths: { dataDir: scratchDir, tempDir: scratchDir },
  });
  const forward = hostHarness as unknown as {
    experimental_call: (method: string, input: unknown) => Promise<unknown>;
  };
  const host = createFakePluginHost({
    dataDir,
    experimental_callHostRpc: async (call: { method: string; input: unknown }) => {
      return forward.experimental_call(call.method, call.input);
    },
  });
  registerServer(host.bb);
  return { dataDir, scratchDir, host, hostHarness };
}

async function disposeE2EEnv(env: E2EEnv, extraDirs: string[]): Promise<void> {
  try {
    await env.host.harness.lifecycle.dispose();
  } finally {
    try {
      await env.hostHarness.experimental_dispose();
    } finally {
      rmSync(env.dataDir, { recursive: true, force: true });
      rmSync(env.scratchDir, { recursive: true, force: true });
      for (const dir of extraDirs) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
}

function createComposedE2EEnv(options?: { interceptHostRpc?: HostRpcInterceptor }): E2EEnv {
  const dataDir = mkdtempSync(join(tmpdir(), "bb-dag-composed-data-"));
  const scratchDir = mkdtempSync(join(tmpdir(), "bb-dag-composed-scratch-"));
  const hostHarness = experimental_createHostEntryHarness(hostEntry, {
    experimental_paths: { dataDir: scratchDir, tempDir: scratchDir },
  });
  const forward = hostHarness as unknown as {
    experimental_call: (method: string, input: unknown) => Promise<unknown>;
  };
  const host = createFakePluginHost({
    dataDir,
    pluginId: "graph-orchestrator",
    experimental_callHostRpc: async (call: { method: string; input: unknown }) => {
      const next = () => forward.experimental_call(call.method, call.input);
      if (options?.interceptHostRpc !== undefined) {
        return options.interceptHostRpc(call, next);
      }
      return next();
    },
  });
  registerPluginServer(host.bb);
  return { dataDir, scratchDir, host, hostHarness };
}

describe("dag-engine e2e server-to-host bridge", () => {
  it("routes enrolled host calls to the host worker and reports status", async () => {
    const env = createE2EEnv();
    const workspaceRoot = mkdtempSync(join(tmpdir(), "bb-dag-e2e-"));
    try {
      writeFileSync(join(workspaceRoot, "hello.txt"), "hello e2e\n");
      const status = (await env.host.harness.behavior.callRpc("status", null)) as unknown as OrchestratorStatus;
      expect(typeof status.pluginVersion).toBe("string");
      expect(status.pluginVersion.length).toBeGreaterThan(0);
      expect(status.runtimeMode).toBe("stock-bb-0.52");
      expect(Object.keys(status.vkCapabilities)).toHaveLength(11);
      for (const flag of Object.values(status.vkCapabilities)) {
        expect(typeof flag).toBe("boolean");
      }
      expect(status.routes).toHaveLength(4);
      expect(status.routes.map((route) => route.kind).sort()).toEqual(["docs", "feature", "fix", "research"]);
      for (const route of status.routes) {
        expect(Array.isArray(route.stages)).toBe(true);
        expect(route.stages.length).toBeGreaterThan(0);
        expect(typeof route.allowsAnyRepoWrites).toBe("boolean");
      }
      expect(status.connectedHosts).toBeGreaterThanOrEqual(0);
      expect(status.activeRunCount).toBe(0);
      const created = (await env.host.harness.behavior.callRpc("createRun", {
        projectId: "p-e2e-bridge",
        title: "Bridge probe",
        routeKind: "fix",
      })) as unknown as DagRunSummary;
      expect(created.runId.length).toBeGreaterThan(0);
      const statusAfterCreate = (await env.host.harness.behavior.callRpc("status", null)) as unknown as OrchestratorStatus;
      expect(statusAfterCreate.activeRunCount).toBe(1);
      const compiledEnrolled = (await env.host.harness.behavior.callRpc("compileWaveDag", {
        runId: created.runId,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        nodes: [{ nodeId: "n1", title: "Hello slice", dependsOn: [], ownsPaths: ["hello.txt"] }],
      })) as unknown as CompiledWaveDagOutput;
      expect(compiledEnrolled.ok).toBe(true);
      expect(compiledEnrolled.contractRef).not.toBeNull();
      const createdLocal = (await env.host.harness.behavior.callRpc("createRun", {
        projectId: "p-e2e-bridge",
        title: "Local probe",
        routeKind: "fix",
      })) as unknown as DagRunSummary;
      const compiledLocal = (await env.host.harness.behavior.callRpc("compileWaveDag", {
        runId: createdLocal.runId,
        workspaceRoot,
        hostId: "local",
        nodes: [{ nodeId: "n1", title: "Hello slice", dependsOn: [], ownsPaths: ["hello.txt"] }],
      })) as unknown as CompiledWaveDagOutput;
      expect(compiledLocal.ok).toBe(true);
      const hostCalls = env.host.harness.inspection.experimental_hostRpcCalls;
      expect(hostCalls.some((call) => call.hostId === ENROLLED_HOST_ID)).toBe(true);
      const drain = await experimental_vkLifecycle.drain();
      expect(drain).toEqual({ drained: true, remaining: 0, timedOut: false });
    } finally {
      await disposeE2EEnv(env, [workspaceRoot]);
    }
  });

  it("verifies real repository artifacts across docs and research routes with reroute audit", async () => {
    const env = createE2EEnv();
    const workspaceRoot = mkdtempSync(join(tmpdir(), "bb-dag-e2e-"));
    try {
      const repoRoot = process.cwd();
      copyFileSync(join(repoRoot, "README.md"), join(workspaceRoot, "README.md"));
      copyFileSync(join(repoRoot, "package.json"), join(workspaceRoot, "package.json"));
      copyFileSync(join(repoRoot, "vk-requires.json"), join(workspaceRoot, "vk-requires.json"));
      const docsRun = (await env.host.harness.behavior.callRpc("createRun", {
        projectId: "p-e2e-docs",
        title: "Docs allowed run",
        routeKind: "docs",
      })) as unknown as DagRunSummary;
      const docsCompiled = (await env.host.harness.behavior.callRpc("compileWaveDag", {
        runId: docsRun.runId,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        nodes: [{ nodeId: "docs-1", title: "Edit readme", dependsOn: [], ownsPaths: ["README.md"] }],
      })) as unknown as CompiledWaveDagOutput;
      expect(docsCompiled.ok).toBe(true);
      expect(docsCompiled.contractRef).not.toBeNull();
      const docsContract = docsCompiled.contractRef as NonNullable<typeof docsCompiled.contractRef>;
      const docsAuth = (await env.host.harness.behavior.callRpc("authorizeNode", {
        runId: docsRun.runId,
        nodeId: "docs-1",
      })) as unknown as AuthorizeDagNodeOutput;
      expect(docsAuth.allowed).toBe(true);
      writeFileSync(join(workspaceRoot, "README.md"), readFileSync(join(workspaceRoot, "README.md"), "utf8") + "\n<!-- e2e docs probe -->\n");
      const readmeSha = sha256File(join(workspaceRoot, "README.md"));
      const docsReceipt = (await env.host.harness.behavior.callRpc("submitArtifactReceipt", {
        runId: docsRun.runId,
        nodeId: "docs-1",
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        contractRef: { version: docsContract.version, sha: docsContract.sha },
        declaredFiles: [{ path: "README.md", sha256: readmeSha }],
        modifiedPaths: ["README.md"],
        checks: [],
        claims: [],
      })) as unknown as SubmitArtifactReceiptOutput;
      expect(docsReceipt.receipt.status).toBe("verified");
      expect(docsReceipt.receipt.canCloseFile).toBe(true);
      expect(docsReceipt.nodeStatus).toBe("file_closed");
      expect(docsReceipt.runStatus).toBe("completed");
      const scopeRun = (await env.host.harness.behavior.callRpc("createRun", {
        projectId: "p-e2e-docs",
        title: "Docs scope violation run",
        routeKind: "docs",
      })) as unknown as DagRunSummary;
      const scopeCompiled = (await env.host.harness.behavior.callRpc("compileWaveDag", {
        runId: scopeRun.runId,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        nodes: [{ nodeId: "docs-2", title: "Touch manifest", dependsOn: [], ownsPaths: ["package.json"] }],
      })) as unknown as CompiledWaveDagOutput;
      expect(scopeCompiled.ok).toBe(true);
      const scopeContract = scopeCompiled.contractRef as NonNullable<typeof scopeCompiled.contractRef>;
      const scopeAuth = (await env.host.harness.behavior.callRpc("authorizeNode", {
        runId: scopeRun.runId,
        nodeId: "docs-2",
      })) as unknown as AuthorizeDagNodeOutput;
      expect(scopeAuth.allowed).toBe(true);
      writeFileSync(join(workspaceRoot, "package.json"), readFileSync(join(workspaceRoot, "package.json"), "utf8") + "\n");
      const packageSha = sha256File(join(workspaceRoot, "package.json"));
      const scopeReceipt = (await env.host.harness.behavior.callRpc("submitArtifactReceipt", {
        runId: scopeRun.runId,
        nodeId: "docs-2",
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        contractRef: { version: scopeContract.version, sha: scopeContract.sha },
        declaredFiles: [{ path: "package.json", sha256: packageSha }],
        modifiedPaths: ["package.json"],
        checks: [],
        claims: [],
      })) as unknown as SubmitArtifactReceiptOutput;
      expect(scopeReceipt.receipt.status).toBe("scope_violation");
      expect(scopeReceipt.receipt.canCloseFile).toBe(false);
      expect(scopeReceipt.nodeStatus).toBe("blocked");
      const researchRun = (await env.host.harness.behavior.callRpc("createRun", {
        projectId: "p-e2e-research",
        title: "Research zero-write run",
        routeKind: "research",
      })) as unknown as DagRunSummary;
      const researchCompiled = (await env.host.harness.behavior.callRpc("compileWaveDag", {
        runId: researchRun.runId,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        nodes: [{ nodeId: "res-1", title: "Grounding", dependsOn: [], ownsPaths: ["README.md"] }],
      })) as unknown as CompiledWaveDagOutput;
      expect(researchCompiled.ok).toBe(true);
      const researchContract = researchCompiled.contractRef as NonNullable<typeof researchCompiled.contractRef>;
      const researchAuth = (await env.host.harness.behavior.callRpc("authorizeNode", {
        runId: researchRun.runId,
        nodeId: "res-1",
      })) as unknown as AuthorizeDagNodeOutput;
      expect(researchAuth.allowed).toBe(true);
      const researchReceipt = (await env.host.harness.behavior.callRpc("submitArtifactReceipt", {
        runId: researchRun.runId,
        nodeId: "res-1",
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        contractRef: { version: researchContract.version, sha: researchContract.sha },
        declaredFiles: [{ path: "README.md", sha256: readmeSha }],
        modifiedPaths: ["README.md"],
        checks: [],
        claims: [],
      })) as unknown as SubmitArtifactReceiptOutput;
      expect(researchReceipt.receipt.status).toBe("scope_violation");
      expect(researchReceipt.receipt.canCloseFile).toBe(false);
      expect(researchReceipt.nodeStatus).toBe("blocked");
      const rerouteRun = (await env.host.harness.behavior.callRpc("createRun", {
        projectId: "p-e2e-docs",
        title: "Docs reroute run",
        routeKind: "docs",
      })) as unknown as DagRunSummary;
      const rerouted = (await env.host.harness.behavior.callRpc("rerouteRun", {
        runId: rerouteRun.runId,
        toRoute: "feature",
        reason: "Scope expanded to code changes",
      })) as unknown as RerouteRunOutput;
      expect(rerouted.ok).toBe(true);
      expect(rerouted.event?.fromRoute).toBe("docs");
      expect(rerouted.event?.toRoute).toBe("feature");
      expect(rerouted.summary?.routeKind).toBe("feature");
      const reroutedDetail = (await env.host.harness.behavior.callRpc("getRun", {
        runId: rerouteRun.runId,
      })) as unknown as DagRunDetail;
      expect(reroutedDetail?.routeEvents).toHaveLength(1);
      expect(reroutedDetail?.routeEvents[0]?.fromRoute).toBe("docs");
      expect(reroutedDetail?.routeEvents[0]?.toRoute).toBe("feature");
      const downgrade = (await env.host.harness.behavior.callRpc("rerouteRun", {
        runId: rerouteRun.runId,
        toRoute: "fix",
        reason: "Narrow the scope",
      })) as unknown as RerouteRunOutput;
      expect(downgrade.ok).toBe(false);
      expect(downgrade.reasonCode).toBe("feature_cannot_downgrade");
    } finally {
      await disposeE2EEnv(env, [workspaceRoot]);
    }
  });

  it("enforces Pilot-First and mechanical exemptions through agent tools", async () => {
    const env = createE2EEnv();
    const workspaceRoot = mkdtempSync(join(tmpdir(), "bb-dag-e2e-"));
    try {
      writeFileSync(join(workspaceRoot, "README.md"), "# e2e workspace\n");
      mkdirSync(join(workspaceRoot, "src"), { recursive: true });
      writeFileSync(join(workspaceRoot, "src", "pilot.ts"), "export const pilot = 1;\n");
      writeFileSync(join(workspaceRoot, "src", "sibling.ts"), "export const sibling = 1;\n");
      writeFileSync(join(workspaceRoot, "src", "wave2.ts"), "export const wave2 = 1;\n");
      const run = (await env.host.harness.behavior.callRpc("createRun", {
        projectId: "p-e2e-feature",
        title: "Fix two-wave run",
        routeKind: "fix",
        projectMode: "brownfield",
      })) as unknown as DagRunSummary;
      const compiled = (await env.host.harness.behavior.callRpc("compileWaveDag", {
        runId: run.runId,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        projectMode: "brownfield",
        nodes: [
          { nodeId: "n1-pilot", title: "Pilot slice", dependsOn: [], ownsPaths: ["src/pilot.ts", "README.md"], tracer: true },
          { nodeId: "n1-sibling", title: "Sibling slice", dependsOn: [], ownsPaths: ["src/sibling.ts", "README.md"] },
          { nodeId: "n2-final", title: "Final slice", dependsOn: ["n1-pilot", "n1-sibling"], ownsPaths: ["src/wave2.ts"] },
        ],
      })) as unknown as CompiledWaveDagOutput;
      expect(compiled.ok).toBe(true);
      expect(compiled.exemptedOverlapsCount).toBeGreaterThanOrEqual(1);
      expect(compiled.waves).toHaveLength(2);
      expect(compiled.waves[0]?.pilotNodeId).toBe("n1-pilot");
      expect(compiled.waves[0]?.fanoutHeld).toBe(true);
      const contract = compiled.contractRef as NonNullable<typeof compiled.contractRef>;
      const siblingBlocked = (await env.host.harness.behavior.callRpc("authorizeNode", {
        runId: run.runId,
        nodeId: "n1-sibling",
      })) as unknown as AuthorizeDagNodeOutput;
      expect(siblingBlocked.allowed).toBe(false);
      expect(siblingBlocked.reasonCode).toBe("pilot_fanout_held");
      expect(siblingBlocked.blockingNodeIds).toContain("n1-pilot");
      const wave2Blocked = (await env.host.harness.behavior.callRpc("authorizeNode", {
        runId: run.runId,
        nodeId: "n2-final",
      })) as unknown as AuthorizeDagNodeOutput;
      expect(wave2Blocked.allowed).toBe(false);
      expect(wave2Blocked.reasonCode).toBe("prior_wave_incomplete");
      const pilotAuth = (await env.host.harness.behavior.callRpc("authorizeNode", {
        runId: run.runId,
        nodeId: "n1-pilot",
      })) as unknown as AuthorizeDagNodeOutput;
      expect(pilotAuth.allowed).toBe(true);
      expect(pilotAuth.nodeStatus).toBe("authorized");
      const pilotSha = sha256File(join(workspaceRoot, "src", "pilot.ts"));
      const readmeSha = sha256File(join(workspaceRoot, "README.md"));
      const measuredCheck = { checkId: "typecheck", command: "npm run typecheck", required: true, outcome: "measured_zero" as const, exitCode: 0 };
      const assumedRaw = {
        runId: run.runId,
        nodeId: "n1-pilot",
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        contractRef: { version: contract.version, sha: contract.sha },
        declaredFiles: [
          { path: "src/pilot.ts", sha256: pilotSha },
          { path: "README.md", sha256: readmeSha },
        ],
        modifiedPaths: ["src/pilot.ts", "README.md"],
        checks: [measuredCheck],
        claims: [{ claimId: "c1", statement: "Schema is safe", classification: "assumed" as const, requiredInvariant: true }],
        status: "verified",
        verified: true,
        acceptedBy: "worker",
      };
      const assumedResult = await env.host.harness.behavior.callAgentTool("graph_orchestrator_submit_receipt", assumedRaw);
      const assumedParsed = parseToolJson(assumedResult) as unknown as SubmitArtifactReceiptOutput;
      expect(assumedParsed.receipt.strippedAuthorityKeys).toContain("status");
      expect(assumedParsed.receipt.strippedAuthorityKeys).toContain("verified");
      expect(assumedParsed.receipt.strippedAuthorityKeys).toContain("acceptedBy");
      expect(assumedParsed.receipt.canCloseFile).toBe(false);
      expect(assumedParsed.receipt.blockingReasons).toContain("claim_unproven");
      expect(assumedParsed.nodeStatus).toBe("rework_required");
      expect(assumedParsed.fanoutHeld).toBe(true);
      const pilotReauth = (await env.host.harness.behavior.callRpc("authorizeNode", {
        runId: run.runId,
        nodeId: "n1-pilot",
      })) as unknown as AuthorizeDagNodeOutput;
      expect(pilotReauth.allowed).toBe(true);
      const measuredRaw = {
        runId: run.runId,
        nodeId: "n1-pilot",
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        contractRef: { version: contract.version, sha: contract.sha },
        declaredFiles: [
          { path: "src/pilot.ts", sha256: pilotSha },
          { path: "README.md", sha256: readmeSha },
        ],
        modifiedPaths: ["src/pilot.ts", "README.md"],
        checks: [measuredCheck],
        claims: [{ claimId: "c1", statement: "Schema is safe", classification: "measured" as const, requiredInvariant: true, evidenceRef: "check:typecheck" }],
      };
      const measuredResult = await env.host.harness.behavior.callAgentTool("graph_orchestrator_submit_receipt", measuredRaw);
      const measuredParsed = parseToolJson(measuredResult) as unknown as SubmitArtifactReceiptOutput;
      expect(measuredParsed.receipt.status).toBe("verified");
      expect(measuredParsed.receipt.canCloseFile).toBe(true);
      expect(measuredParsed.nodeStatus).toBe("file_closed");
      expect(measuredParsed.fanoutHeld).toBe(false);
      expect(measuredParsed.eligibleNodeIds).toContain("n1-sibling");
      const siblingAuth = (await env.host.harness.behavior.callRpc("authorizeNode", {
        runId: run.runId,
        nodeId: "n1-sibling",
      })) as unknown as AuthorizeDagNodeOutput;
      expect(siblingAuth.allowed).toBe(true);
      const siblingSha = sha256File(join(workspaceRoot, "src", "sibling.ts"));
      const siblingReadmeSha = sha256File(join(workspaceRoot, "README.md"));
      const siblingResult = await env.host.harness.behavior.callAgentTool("graph_orchestrator_submit_receipt", {
        runId: run.runId,
        nodeId: "n1-sibling",
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        contractRef: { version: contract.version, sha: contract.sha },
        declaredFiles: [
          { path: "src/sibling.ts", sha256: siblingSha },
          { path: "README.md", sha256: siblingReadmeSha },
        ],
        modifiedPaths: ["src/sibling.ts", "README.md"],
        checks: [measuredCheck],
        claims: [],
      });
      const siblingParsed = parseToolJson(siblingResult) as unknown as SubmitArtifactReceiptOutput;
      expect(siblingParsed.receipt.status).toBe("verified");
      expect(siblingParsed.nodeStatus).toBe("file_closed");
      expect(siblingParsed.waveStatus).toBe("completed");
      expect(siblingParsed.eligibleNodeIds).toContain("n2-final");
      const finalAuth = (await env.host.harness.behavior.callRpc("authorizeNode", {
        runId: run.runId,
        nodeId: "n2-final",
      })) as unknown as AuthorizeDagNodeOutput;
      expect(finalAuth.allowed).toBe(true);
      const wave2Sha = sha256File(join(workspaceRoot, "src", "wave2.ts"));
      const finalResult = await env.host.harness.behavior.callAgentTool("graph_orchestrator_submit_receipt", {
        runId: run.runId,
        nodeId: "n2-final",
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        contractRef: { version: contract.version, sha: contract.sha },
        declaredFiles: [{ path: "src/wave2.ts", sha256: wave2Sha }],
        modifiedPaths: ["src/wave2.ts"],
        checks: [measuredCheck],
        claims: [],
      });
      const finalParsed = parseToolJson(finalResult) as unknown as SubmitArtifactReceiptOutput;
      expect(finalParsed.nodeStatus).toBe("file_closed");
      expect(finalParsed.runStatus).toBe("completed");
      const statusResult = await env.host.harness.behavior.callAgentTool("graph_orchestrator_dag_status", { runId: run.runId });
      const statusParsed = parseToolJson(statusResult) as unknown as { runId: string; detail: DagRunDetail };
      expect(statusParsed.detail.summary.status).toBe("completed");
      expect(statusParsed.detail.waves).toHaveLength(2);
      expect(statusParsed.detail.nodes).toHaveLength(3);
      for (const node of statusParsed.detail.nodes) {
        expect(node.status).toBe("file_closed");
      }
      expect(statusParsed.detail.receipts.filter((receipt) => receipt.nodeId === "n1-pilot")).toHaveLength(2);
      const listResult = await env.host.harness.behavior.callAgentTool("graph_orchestrator_dag_status", {});
      const listParsed = parseToolJson(listResult) as unknown as { activeRunCount: number; runs: DagRunSummary[] };
      expect(typeof listParsed.activeRunCount).toBe("number");
      expect(Array.isArray(listParsed.runs)).toBe(true);
    } finally {
      await disposeE2EEnv(env, [workspaceRoot]);
    }
  });

  it("rejects compileWaveDag when a spec promise has no owning DAG node", async () => {
    const env = createE2EEnv();
    const workspaceRoot = mkdtempSync(join(tmpdir(), "bb-dag-e2e-"));
    try {
      mkdirSync(join(workspaceRoot, "src"), { recursive: true });
      writeFileSync(join(workspaceRoot, "src", "schema.ts"), "export const schema = true;\n");
      const run = (await env.host.harness.behavior.callRpc("createRun", {
        projectId: "p-e2e-spec-promises",
        title: "Promise coverage run",
        routeKind: "feature",
        projectMode: "brownfield",
      })) as unknown as DagRunSummary;
      const compiled = (await env.host.harness.behavior.callRpc("compileWaveDag", {
        runId: run.runId,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        projectMode: "brownfield",
        specPromises: ["data-schema", "api-rpc"],
        nodes: [
          {
            nodeId: "n1-schema",
            title: "Schema slice",
            dependsOn: [],
            ownsPaths: ["src/schema.ts"],
            tracer: true,
            specPromiseIds: ["data-schema"],
          },
        ],
      })) as unknown as CompiledWaveDagOutput;
      expect(compiled.ok).toBe(false);
      expect(compiled.contractRef).toBeNull();
      expect(compiled.issues.some((issue) => issue.code === "uncovered_spec_promise")).toBe(true);
      expect(compiled.issues.find((issue) => issue.code === "uncovered_spec_promise")?.promiseIds).toEqual(["api-rpc"]);
    } finally {
      await disposeE2EEnv(env, [workspaceRoot]);
    }
  });

  it("denies feature authorizeNode before M4 gates have server-side evidence", async () => {
    const env = createComposedE2EEnv();
    const workspaceRoot = mkdtempSync(join(tmpdir(), "bb-dag-e2e-"));
    try {
      mkdirSync(join(workspaceRoot, "src"), { recursive: true });
      writeFileSync(join(workspaceRoot, "src", "pilot.ts"), "export const pilot = true;\n");
      const run = (await env.host.harness.behavior.callRpc("createRun", {
        projectId: "p-e2e-m4-gate",
        title: "M4-gated feature run",
        routeKind: "feature",
        projectMode: "brownfield",
      })) as unknown as DagRunSummary;
      const compiled = (await env.host.harness.behavior.callRpc("compileWaveDag", {
        runId: run.runId,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        projectMode: "brownfield",
        nodes: [
          { nodeId: "n1-pilot", title: "Pilot slice", dependsOn: [], ownsPaths: ["src/pilot.ts"], tracer: true },
        ],
      })) as unknown as CompiledWaveDagOutput;
      expect(compiled.ok).toBe(true);
      const denied = (await env.host.harness.behavior.callRpc("authorizeNode", {
        runId: run.runId,
        nodeId: "n1-pilot",
      })) as unknown as AuthorizeDagNodeOutput;
      expect(denied.allowed).toBe(false);
      expect(denied.reasonCode).toBe("g2_spec_missing");
      expect(denied.nodeStatus).toBe("prepared");
    } finally {
      await disposeE2EEnv(env, [workspaceRoot]);
    }
  });

  it("R08 resets prior fix authorization after rerouting to feature and denies authorization until M4 gates pass", async () => {
    const env = createComposedE2EEnv();
    const workspaceRoot = mkdtempSync(join(tmpdir(), "bb-dag-e2e-"));
    try {
      mkdirSync(join(workspaceRoot, "src"), { recursive: true });
      writeFileSync(join(workspaceRoot, "src", "reroute.ts"), "export const rerouteProbe = true;\n");
      const run = (await env.host.harness.behavior.callRpc("createRun", {
        projectId: "p-e2e-r08-reroute",
        title: "Fix run rerouted into feature scope",
        routeKind: "fix",
        projectMode: "brownfield",
      })) as unknown as DagRunSummary;
      const compiled = (await env.host.harness.behavior.callRpc("compileWaveDag", {
        runId: run.runId,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        projectMode: "brownfield",
        nodes: [
          { nodeId: "n1-reroute", title: "Reroute probe slice", dependsOn: [], ownsPaths: ["src/reroute.ts"], tracer: true },
        ],
      })) as unknown as CompiledWaveDagOutput;
      expect(compiled.ok).toBe(true);
      const authorizedAsFix = (await env.host.harness.behavior.callRpc("authorizeNode", {
        runId: run.runId,
        nodeId: "n1-reroute",
      })) as unknown as AuthorizeDagNodeOutput;
      expect(authorizedAsFix).toMatchObject({
        allowed: true,
        nodeStatus: "authorized",
      });

      const rerouted = (await env.host.harness.behavior.callRpc("rerouteRun", {
        runId: run.runId,
        toRoute: "feature",
        reason: "The fix expanded into feature behavior",
      })) as unknown as RerouteRunOutput;
      expect(rerouted.ok).toBe(true);
      expect(rerouted.summary?.routeKind).toBe("feature");
      const detail = (await env.host.harness.behavior.callRpc("getRun", {
        runId: run.runId,
      })) as unknown as DagRunDetail;
      expect(detail.nodes.find(node => node.nodeId === "n1-reroute")?.status).toBe("prepared");
      const artifacts = (await env.host.harness.behavior.callRpc("specGetRunArtifacts", {
        runId: run.runId,
      })) as unknown as { gateStatus?: { executionUnlocked: boolean; blockingReasons: string[] } };
      expect(artifacts.gateStatus?.executionUnlocked).toBe(false);
      expect(artifacts.gateStatus?.blockingReasons).toContain("g2_spec_missing");

      const deniedAsFeature = (await env.host.harness.behavior.callRpc("authorizeNode", {
        runId: run.runId,
        nodeId: "n1-reroute",
      })) as unknown as AuthorizeDagNodeOutput;
      expect(deniedAsFeature).toMatchObject({
        allowed: false,
        reasonCode: "g2_spec_missing",
        nodeStatus: "prepared",
      });
    } finally {
      await disposeE2EEnv(env, [workspaceRoot]);
    }
  });

  it("B08 revalidates a paused receipt after reroute and keeps the feature node open", async () => {
    let markHostVerificationStarted!: () => void;
    let releaseHostVerification!: () => void;
    const hostVerificationStarted = new Promise<void>(resolve => {
      markHostVerificationStarted = resolve;
    });
    const hostVerificationRelease = new Promise<void>(resolve => {
      releaseHostVerification = resolve;
    });
    let pauseVerification = true;
    const env = createComposedE2EEnv({
      interceptHostRpc: async (call, next) => {
        if (call.method === "verifyArtifactReceipt" && pauseVerification) {
          pauseVerification = false;
          markHostVerificationStarted();
          await hostVerificationRelease;
        }
        return next();
      },
    });
    const workspaceRoot = mkdtempSync(join(tmpdir(), "bb-dag-e2e-"));
    try {
      mkdirSync(join(workspaceRoot, "src"), { recursive: true });
      writeFileSync(join(workspaceRoot, "src", "paused-receipt.ts"), "export const pausedReceipt = true;\n");
      const run = (await env.host.harness.behavior.callRpc("createRun", {
        projectId: "p-e2e-b08-receipt-race",
        title: "Paused receipt reroute regression",
        routeKind: "fix",
        projectMode: "brownfield",
      })) as unknown as DagRunSummary;
      const compiled = (await env.host.harness.behavior.callRpc("compileWaveDag", {
        runId: run.runId,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        projectMode: "brownfield",
        nodes: [{
          nodeId: "n1-paused-receipt",
          title: "Paused receipt slice",
          dependsOn: [],
          ownsPaths: ["src/paused-receipt.ts"],
          tracer: true,
        }],
      })) as unknown as CompiledWaveDagOutput;
      expect(compiled.ok).toBe(true);
      const contract = compiled.contractRef as NonNullable<typeof compiled.contractRef>;
      const authorized = (await env.host.harness.behavior.callRpc("authorizeNode", {
        runId: run.runId,
        nodeId: "n1-paused-receipt",
      })) as unknown as AuthorizeDagNodeOutput;
      expect(authorized).toMatchObject({ allowed: true, nodeStatus: "authorized" });
      const fileSha = sha256File(join(workspaceRoot, "src", "paused-receipt.ts"));
      const receiptPromise = env.host.harness.behavior.callRpc("submitArtifactReceipt", {
        runId: run.runId,
        nodeId: "n1-paused-receipt",
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        contractRef: { version: contract.version, sha: contract.sha },
        declaredFiles: [{ path: "src/paused-receipt.ts", sha256: fileSha }],
        modifiedPaths: ["src/paused-receipt.ts"],
        checks: [],
        claims: [],
      }) as unknown as Promise<SubmitArtifactReceiptOutput>;
      await hostVerificationStarted;

      const rerouted = (await env.host.harness.behavior.callRpc("rerouteRun", {
        runId: run.runId,
        toRoute: "feature",
        reason: "The receipt race expanded the fix into feature scope",
      })) as unknown as RerouteRunOutput;
      expect(rerouted.ok).toBe(true);
      releaseHostVerification();
      const receipt = await receiptPromise;
      expect(receipt.receipt.status).toBe("rejected");
      expect(receipt.receipt.blockingReasons).toContain("m4_gate_locked");
      expect(receipt.receipt.blockingReasons).toContain("node_not_authorized");
      expect(receipt.nodeStatus).toBe("prepared");
      expect(receipt.runStatus).toBe("active");
      const detail = (await env.host.harness.behavior.callRpc("getRun", {
        runId: run.runId,
      })) as unknown as DagRunDetail;
      expect(detail.summary.status).toBe("active");
      expect(detail.nodes.find(node => node.nodeId === "n1-paused-receipt")?.status).toBe("prepared");
    } finally {
      await disposeE2EEnv(env, [workspaceRoot]);
    }
  });

  it("emits structured logs across the RPC pipeline", async () => {
    const env = createE2EEnv();
    const workspaceRoot = mkdtempSync(join(tmpdir(), "bb-dag-e2e-"));
    const captured: string[] = [];
    const originalDebug = console.debug;
    const originalInfo = console.info;
    const originalWarn = console.warn;
    const captureLine = (...args: Array<unknown>): void => {
      captured.push(args.map((arg) => String(arg)).join(" "));
    };
    console.debug = captureLine as typeof console.debug;
    console.info = captureLine as typeof console.info;
    console.warn = captureLine as typeof console.warn;
    try {
      writeFileSync(join(workspaceRoot, "notes.md"), "# log probe\n");
      const run = (await env.host.harness.behavior.callRpc("createRun", {
        projectId: "p-e2e-logs",
        title: "Log probe run",
        routeKind: "docs",
      })) as unknown as DagRunSummary;
      const compiled = (await env.host.harness.behavior.callRpc("compileWaveDag", {
        runId: run.runId,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        nodes: [{ nodeId: "log-1", title: "Log slice", dependsOn: [], ownsPaths: ["notes.md"] }],
      })) as unknown as CompiledWaveDagOutput;
      expect(compiled.ok).toBe(true);
      const contract = compiled.contractRef as NonNullable<typeof compiled.contractRef>;
      await env.host.harness.behavior.callRpc("authorizeNode", { runId: run.runId, nodeId: "log-1" });
      const notesSha = sha256File(join(workspaceRoot, "notes.md"));
      await env.host.harness.behavior.callRpc("submitArtifactReceipt", {
        runId: run.runId,
        nodeId: "log-1",
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        contractRef: { version: contract.version, sha: contract.sha },
        declaredFiles: [{ path: "notes.md", sha256: notesSha }],
        modifiedPaths: ["notes.md"],
        checks: [],
        claims: [],
      });
      const text = captured.join("\n");
      expect(text).toContain("[RegisterServer.rpc]");
      expect(text).toContain("[DagRunService.");
      expect(text).toContain("[HostFilesystemRepo.");
      expect(text).toContain("[DagSqliteRepo.");
    } finally {
      console.debug = originalDebug;
      console.info = originalInfo;
      console.warn = originalWarn;
      await disposeE2EEnv(env, [workspaceRoot]);
    }
  });
});

