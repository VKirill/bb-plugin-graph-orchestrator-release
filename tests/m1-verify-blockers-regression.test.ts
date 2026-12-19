import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { createCoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger } from "@/src/shared/logger";
import {
  createDagRunService,
  createDagSqliteRepo,
  createHostClientRepo,
  experimental_vkLifecycle,
  hostWorker,
  registerServer,
  type HostClientRepo,
} from "@/src/modules/dag-engine/server";

function sha256Of(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function makeFakeHost() {
  const dir = mkdtempSync(join(tmpdir(), "bb-m1-fix-reg-"));
  const host = createFakePluginHost({ pluginId: "bb-plugin-graph-orchestrator" });
  return { dir, host };
}

async function cleanupHost(dir: string, host: ReturnType<typeof createFakePluginHost>) {
  try {
    await host.harness.lifecycle.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("M1 verify blocker regressions (B1, B2, W1, W3, W4)", () => {
  it("B1: concurrent sibling receipts via Promise.all still mark wave and run completed", async () => {
    const { dir, host } = makeFakeHost();
    try {
      const workspace = join(dir, "repo");
      mkdirSync(join(workspace, "src"), { recursive: true });
      writeFileSync(join(workspace, "src", "pilot.ts"), "export const p = 1;\n");
      writeFileSync(join(workspace, "src", "s1.ts"), "export const s1 = 1;\n");
      writeFileSync(join(workspace, "src", "s2.ts"), "export const s2 = 2;\n");

      const sqliteRepo = createDagSqliteRepo(host.bb);
      sqliteRepo.migrate();

      // Introduce an async tick before host receipt verification so both concurrent calls
      // read the exact same pre-await DB snapshot before entering the SQLite transaction.
      const baseHostClient = createHostClientRepo(host.bb);
      const delayedHostClient: HostClientRepo = {
        probe: baseHostClient.probe,
        canonicalizePaths: baseHostClient.canonicalizePaths,
        async verifyArtifactReceipt(hostId, input, opts) {
          await new Promise((resolve) => setTimeout(resolve, 25));
          return baseHostClient.verifyArtifactReceipt(hostId, input, opts);
        },
      };

      const service = createDagRunService({ sqliteRepo, hostClientRepo: delayedHostClient });
      const run = service.createRun({
        projectId: "proj-b1",
        title: "Concurrent sibling receipts",
        routeKind: "feature",
        projectMode: "brownfield",
      });

      const compiled = await service.compileWaveDag({
        runId: run.runId,
        workspaceRoot: workspace,
        hostId: "local",
        nodes: [
          { nodeId: "n-pilot", title: "Pilot", dependsOn: [], ownsPaths: ["src/pilot.ts"], tracer: true },
          { nodeId: "n-s1", title: "Sibling 1", dependsOn: [], ownsPaths: ["src/s1.ts"] },
          { nodeId: "n-s2", title: "Sibling 2", dependsOn: [], ownsPaths: ["src/s2.ts"] },
        ],
      });
      expect(compiled.ok).toBe(true);
      const contractRef = compiled.contractRef!;

      expect(service.authorizeNode({ runId: run.runId, nodeId: "n-pilot" }).allowed).toBe(true);
      const pilotOut = await service.submitArtifactReceipt({
        runId: run.runId,
        nodeId: "n-pilot",
        workspaceRoot: workspace,
        hostId: "local",
        contractRef,
        declaredFiles: [{ path: "src/pilot.ts", sha256: sha256Of("export const p = 1;\n") }],
        modifiedPaths: ["src/pilot.ts"],
        checks: [{ checkId: "typecheck", command: "tsc --noEmit", required: true, outcome: "measured_zero", exitCode: 0 }],
        claims: [],
      });
      expect(pilotOut.fanoutHeld).toBe(false);

      expect(service.authorizeNode({ runId: run.runId, nodeId: "n-s1" }).allowed).toBe(true);
      expect(service.authorizeNode({ runId: run.runId, nodeId: "n-s2" }).allowed).toBe(true);

      await Promise.all([
        service.submitArtifactReceipt({
          runId: run.runId,
          nodeId: "n-s1",
          workspaceRoot: workspace,
          hostId: "local",
          contractRef,
          declaredFiles: [{ path: "src/s1.ts", sha256: sha256Of("export const s1 = 1;\n") }],
          modifiedPaths: ["src/s1.ts"],
          checks: [{ checkId: "typecheck", command: "tsc --noEmit", required: true, outcome: "measured_zero", exitCode: 0 }],
          claims: [],
        }),
        service.submitArtifactReceipt({
          runId: run.runId,
          nodeId: "n-s2",
          workspaceRoot: workspace,
          hostId: "local",
          contractRef,
          declaredFiles: [{ path: "src/s2.ts", sha256: sha256Of("export const s2 = 2;\n") }],
          modifiedPaths: ["src/s2.ts"],
          checks: [{ checkId: "typecheck", command: "tsc --noEmit", required: true, outcome: "measured_zero", exitCode: 0 }],
          claims: [],
        }),
      ]);

      const finalDetail = service.getRun(run.runId);
      expect(finalDetail?.summary.closedNodeCount).toBe(3);
      expect(finalDetail?.waves[0]?.status).toBe("completed");
      expect(finalDetail?.summary.status).toBe("completed");
    } finally {
      await cleanupHost(dir, host);
    }
  });

  it("W1: rejects a receipt forged against a different workspaceRoot or hostId than compiled", async () => {
    const { dir, host } = makeFakeHost();
    try {
      const realWorkspace = join(dir, "real-repo");
      const forgedWorkspace = join(dir, "forged-repo");
      mkdirSync(join(realWorkspace, "src"), { recursive: true });
      mkdirSync(join(forgedWorkspace, "src"), { recursive: true });
      writeFileSync(join(realWorkspace, "src", "a.ts"), "export const a = 1;\n");
      writeFileSync(join(forgedWorkspace, "src", "a.ts"), "export const forged = true;\n");

      const sqliteRepo = createDagSqliteRepo(host.bb);
      sqliteRepo.migrate();
      const hostClientRepo = createHostClientRepo(host.bb);
      const service = createDagRunService({ sqliteRepo, hostClientRepo });

      const run = service.createRun({
        projectId: "proj-w1",
        title: "Workspace binding check",
        routeKind: "fix",
        projectMode: "brownfield",
      });

      const compiled = await service.compileWaveDag({
        runId: run.runId,
        workspaceRoot: realWorkspace,
        hostId: "local",
        nodes: [{ nodeId: "n1", title: "Fix A", dependsOn: [], ownsPaths: ["src/a.ts"] }],
      });
      expect(compiled.ok).toBe(true);
      const contractRef = compiled.contractRef!;

      expect(service.authorizeNode({ runId: run.runId, nodeId: "n1" }).allowed).toBe(true);

      const forgedReceipt = await service.submitArtifactReceipt({
        runId: run.runId,
        nodeId: "n1",
        workspaceRoot: forgedWorkspace,
        hostId: "local",
        contractRef,
        declaredFiles: [{ path: "src/a.ts", sha256: sha256Of("export const forged = true;\n") }],
        modifiedPaths: ["src/a.ts"],
        checks: [{ checkId: "typecheck", command: "tsc --noEmit", required: true, outcome: "measured_zero", exitCode: 0 }],
        claims: [],
      });

      expect(forgedReceipt.receipt.status).toBe("scope_violation");
      expect(forgedReceipt.receipt.canCloseFile).toBe(false);
      expect(forgedReceipt.nodeStatus).toBe("blocked");
      expect(forgedReceipt.receipt.blockingReasons).toContain("workspace_root_mismatch");
    } finally {
      await cleanupHost(dir, host);
    }
  });

  it("B2: stock contributeInstructions returns null for unrelated threads and role instructions for spawned role threads", async () => {
    const { dir, host } = makeFakeHost();
    try {
      const providers: Array<(ctx: { threadId: string; projectId: string }) => string | null> = [];
      let spawnCount = 0;
      const fakeBb = {
        ...host.bb,
        storage: host.bb.storage,
        onDispose: host.bb.onDispose,
        agents: {
          contributeInstructions(fn: (ctx: { threadId: string; projectId: string }) => string | null) {
            if (providers.length > 0) {
              throw new Error("contributeInstructions may only be registered once");
            }
            providers.push(fn);
          },
        },
        sdk: {
          threads: {
            async spawn() {
              spawnCount += 1;
              return { id: "thr_role_" + String(spawnCount) };
            },
            async get() {
              return { id: "thr_role_1", deletedAt: null, archivedAt: null };
            },
          },
        },
      } as unknown as BbPluginApi;

      const bridge = createCoreBridgeService(fakeBb);
      bridge.registerRolePolicies();
      expect(providers).toHaveLength(1);

      const provider = providers[0]!;
      // Unrelated user thread MUST NOT receive pm-readonly instructions.
      expect(provider({ threadId: "thr_any_user_thread", projectId: "proj_other" })).toBeNull();

      // Spawn a code-worker thread and verify it receives code-worker instructions (not pm-readonly).
      const worker = await bridge.spawnRoleThread({
        threadKey: "key-code-worker-1",
        role: "code-worker",
        title: "Code worker",
        prompt: "Implement slice",
        projectId: "proj_other",
      });
      const workerInstructions = provider({ threadId: worker.threadId, projectId: "proj_other" });
      expect(workerInstructions).toContain("Code worker");
      expect(workerInstructions).not.toContain("Do not edit files");
    } finally {
      await cleanupHost(dir, host);
    }
  });

  it("W3: registerRolePolicies reports stock-advisory when VK hook fails or requiredSessionPolicy is absent", async () => {
    const { dir, host } = makeFakeHost();
    try {
      const fakeBb = {
        ...host.bb,
        storage: host.bb.storage,
        onDispose: host.bb.onDispose,
        agents: {
          experimental_vkSessionPolicy() {
            throw new Error("VK policy registration rejected");
          },
          experimental_vkRequiredSessionPolicy() {
            return undefined;
          },
        },
      } as unknown as BbPluginApi;

      const bridge = createCoreBridgeService(fakeBb);
      const result = bridge.registerRolePolicies();
      expect(result.mode).toBe("stock-advisory");
    } finally {
      await cleanupHost(dir, host);
    }
  });

  it("W4: experimental_vkLifecycle.drain waits for in-flight RPC host calls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bb-m1-fix-w4-"));
    const workspace = join(dir, "drain-repo");
    mkdirSync(join(workspace, "src"), { recursive: true });
    writeFileSync(join(workspace, "src", "x.ts"), "export const x = 1;\n");

    let releaseHost!: () => void;
    const hostGate = new Promise<void>((resolve) => {
      releaseHost = resolve;
    });
    let enteredHost!: () => void;
    const hostEntered = new Promise<void>((resolve) => {
      enteredHost = resolve;
    });

    const hostHarness = experimental_createHostEntryHarness(hostWorker, {
      experimental_paths: { dataDir: dir, tempDir: dir },
    });
    const forward = hostHarness as unknown as {
      experimental_call: (method: string, input: unknown) => Promise<unknown>;
    };
    const host = createFakePluginHost({
      pluginId: "bb-plugin-graph-orchestrator",
      experimental_callHostRpc: async (call: { method: string; input: unknown }) => {
        enteredHost();
        await hostGate;
        return forward.experimental_call(call.method, call.input);
      },
    });
    try {
      registerServer(host.bb);
      const run = (await host.harness.behavior.callRpc("createRun", {
        projectId: "proj-w4",
        title: "Drain tracking",
        routeKind: "fix",
        projectMode: "brownfield",
      })) as unknown as { runId: string };

      const compilePromise = host.harness.behavior.callRpc("compileWaveDag", {
        runId: run.runId,
        workspaceRoot: workspace,
        hostId: "host_slow",
        nodes: [{ nodeId: "n1", title: "Slow compile", dependsOn: [], ownsPaths: ["src/x.ts"] }],
      });

      await hostEntered;
      const timedOutDrain = await experimental_vkLifecycle.drain({ timeoutMs: 30 });
      expect(timedOutDrain.drained).toBe(false);
      expect(timedOutDrain.timedOut).toBe(true);
      expect(timedOutDrain.remaining).toBeGreaterThanOrEqual(1);

      releaseHost();
      await compilePromise;

      const cleanDrain = await experimental_vkLifecycle.drain({ timeoutMs: 200 });
      expect(cleanDrain.drained).toBe(true);
      expect(cleanDrain.remaining).toBe(0);
    } finally {
      releaseHost();
      await hostHarness.experimental_dispose();
      await cleanupHost(dir, host);
    }
  });

  it("V1: stock threads.spawn conforms to SDK CreateThreadRequest (environment union + required projectId, no flat environmentId)", async () => {
    const { dir, host } = makeFakeHost();
    try {
      const capturedArgs: Array<Record<string, unknown>> = [];
      let seq = 0;
      const fakeBb = {
        ...host.bb,
        storage: host.bb.storage,
        onDispose: host.bb.onDispose,
        agents: {},
        sdk: {
          threads: {
            async spawn(args: Record<string, unknown>) {
              capturedArgs.push(args);
              seq += 1;
              return { id: "thr_v1_" + String(seq) };
            },
            async get() {
              return { id: "thr_v1_1", deletedAt: null, archivedAt: null };
            },
          },
        },
      } as unknown as BbPluginApi;

      const bridge = createCoreBridgeService(fakeBb);
      await bridge.spawnRoleThread({
        threadKey: "key-v1-reuse",
        role: "code-worker",
        title: "Worker reuse env",
        prompt: "Implement feature",
        projectId: "proj_v1",
        environmentId: "env_123",
      });
      await bridge.spawnRoleThread({
        threadKey: "v1-default",
        role: "critic",
        title: "Critic default env",
        prompt: "Review diff",
        projectId: "proj_v1",
      });

      expect(capturedArgs).toHaveLength(2);
      expect(capturedArgs[0]?.["projectId"]).toBe("proj_v1");
      expect(capturedArgs[0]?.["environment"]).toEqual({ type: "reuse", environmentId: "env_123" });
      expect("environmentId" in (capturedArgs[0] ?? {})).toBe(false);

      expect(capturedArgs[1]?.["projectId"]).toBe("proj_v1");
      expect(capturedArgs[1]?.["environment"]).toEqual({ type: "project-default" });
      expect("environmentId" in (capturedArgs[1] ?? {})).toBe(false);

      await expect(
        bridge.spawnRoleThread({
          threadKey: "v1-missing",
          role: "pm-readonly",
          title: "Missing project",
          prompt: "Check",
        }),
      ).rejects.toThrow(/projectId/i);
    } finally {
      await cleanupHost(dir, host);
    }
  });

  it("W-A & W-B: configure resolves role from pluginMetadata/thread.id during spawn and preserves plugin tools on unrelated threads", async () => {
    const { dir, host } = makeFakeHost();
    try {
      let configureProvider:
        | ((ctx: {
            thread: { id: string; title: string | null; parentThreadId: string | null; sourceThreadId: string | null };
            project: { id: string; kind: "personal" | "standard"; name: string; gitRemoteUrl: string | null };
            pluginMetadata: Record<string, unknown>;
          }) => { tools: unknown[]; skills: string[]; instructions?: string })
        | null = null;
      let instructionsDuringSpawn: string | undefined;

      const fakeBb = {
        ...host.bb,
        storage: host.bb.storage,
        onDispose: host.bb.onDispose,
        agents: {
          configure(fn: NonNullable<typeof configureProvider>) {
            configureProvider = fn;
          },
          contributeInstructions() {
            // Also present on real BB 0.52; configure should be preferred for deterministic metadata-based scoping.
          },
        },
        sdk: {
          threads: {
            async spawn(args: Record<string, unknown>) {
              const newId = "thr_wa_1";
              if (configureProvider !== null) {
                const res = configureProvider({
                  thread: { id: newId, title: String(args["title"] ?? ""), parentThreadId: null, sourceThreadId: null },
                  project: { id: "proj_wa", kind: "standard", name: "Demo", gitRemoteUrl: null },
                  pluginMetadata: (args["pluginMetadata"] as Record<string, unknown>) ?? {},
                });
                instructionsDuringSpawn = res.instructions;
              }
              return { id: newId };
            },
            async get() {
              return { id: "thr_wa_1", deletedAt: null, archivedAt: null };
            },
          },
        },
      } as unknown as BbPluginApi;

      const bridge = createCoreBridgeService(fakeBb);
      bridge.registerRolePolicies({
        pluginToolNames: ["graph_orchestrator_dag_status", "graph_orchestrator_submit_receipt"],
      });
      expect(configureProvider).not.toBeNull();

      // Unrelated thread must NOT receive role instructions AND must retain plugin tools.
      const unrelated = configureProvider!({
        thread: { id: "thr_unrelated", title: "User chat", parentThreadId: null, sourceThreadId: null },
        project: { id: "proj_other", kind: "standard", name: "Other", gitRemoteUrl: null },
        pluginMetadata: {},
      });
      expect(unrelated.instructions).toBeUndefined();
      expect(unrelated.tools).toEqual([
        "graph_orchestrator_dag_status",
        "graph_orchestrator_submit_receipt",
      ]);

      // Spawn a pm-readonly role thread; instructions MUST be resolved immediately inside spawn.
      await bridge.spawnRoleThread({
        threadKey: "key-wa-pm",
        role: "pm-readonly",
        title: "PM Room",
        prompt: "Inspect repo",
        projectId: "proj_wa",
      });
      expect(instructionsDuringSpawn).toContain("Read-only coordinator");

      // Subsequent turn resolution without pluginMetadata falls back to SQLite lookup via context.thread.id.
      const followUp = configureProvider!({
        thread: { id: "thr_wa_1", title: "PM Room", parentThreadId: null, sourceThreadId: null },
        project: { id: "proj_wa", kind: "standard", name: "Demo", gitRemoteUrl: null },
        pluginMetadata: {},
      });
      expect(followUp.instructions).toContain("Read-only coordinator");
    } finally {
      await cleanupHost(dir, host);
    }
  });

  it("W-A fallback: contributeInstructions resolves in-flight spawn role while returning null for other projects", async () => {
    const { dir, host } = makeFakeHost();
    try {
      let provider: ((ctx: { threadId: string; projectId: string }) => string | null) | null = null;
      let duringSpawnRoleText: string | null = null;
      let duringSpawnOtherProjectText: string | null = "unexpected";

      const fakeBb = {
        ...host.bb,
        storage: host.bb.storage,
        onDispose: host.bb.onDispose,
        agents: {
          contributeInstructions(fn: NonNullable<typeof provider>) {
            provider = fn;
          },
        },
        sdk: {
          threads: {
            async spawn() {
              const newId = "thr_wa_ci_1";
              if (provider !== null) {
                duringSpawnRoleText = provider({ threadId: newId, projectId: "proj_ci" });
                duringSpawnOtherProjectText = provider({ threadId: "thr_other", projectId: "proj_else" });
              }
              return { id: newId };
            },
            async get() {
              return { id: "thr_wa_ci_1", deletedAt: null, archivedAt: null };
            },
          },
        },
      } as unknown as BbPluginApi;

      const bridge = createCoreBridgeService(fakeBb);
      bridge.registerRolePolicies();
      await bridge.spawnRoleThread({
        threadKey: "key-wa-ci",
        role: "docs-writer",
        title: "Docs worker",
        prompt: "Update README",
        projectId: "proj_ci",
      });
      expect(duringSpawnRoleText).toContain("Documentation writer");
      expect(duringSpawnOtherProjectText).toBeNull();
      expect(provider!({ threadId: "thr_unknown_after", projectId: "proj_ci" })).toBeNull();
    } finally {
      await cleanupHost(dir, host);
    }
  });

  it("W-D: structured logger preserves threadKey while redacting secret keys", () => {
    const lines: string[] = [];
    const logger = createLogger("CoreBridgeService", {
      level: "debug",
      sink: (_entry, line) => {
        lines.push(line);
      },
    });
    logger.info("spawnRoleThread", "Role thread spawned", {
      threadKey: "worker-wave-1-pilot",
      apiKey: "val-aaa",
      secretKey: "val-bbb",
      token: "val-ccc",
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("worker-wave-1-pilot");
    expect(lines[0]).not.toContain("val-aaa");
    expect(lines[0]).not.toContain("val-bbb");
    expect(lines[0]).not.toContain("val-ccc");
  });

  it("W3: hostId local fallback is rejected when disabled by option or GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST=0", async () => {
    const { dir, host } = makeFakeHost();
    const prevEnv = process.env["GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST"];
    try {
      const workspace = join(dir, "local-gate-repo");
      mkdirSync(join(workspace, "src"), { recursive: true });
      writeFileSync(join(workspace, "src", "a.ts"), "export const a = 1;\n");

      const restrictedRepo = createHostClientRepo(host.bb, {
        allowLocalHostFallback: false,
      });

      await expect(restrictedRepo.probe("local")).rejects.toThrow(/local host fallback is disabled/i);
      await expect(
        restrictedRepo.canonicalizePaths("local", { workspaceRoot: workspace, paths: ["src/a.ts"] }),
      ).rejects.toThrow(/local host fallback is disabled/i);
      await expect(
        restrictedRepo.verifyArtifactReceipt("local", {
          workspaceRoot: workspace,
          declaredFiles: [{ path: "src/a.ts", sha256: sha256Of("export const a = 1;\n") }],
          modifiedPaths: ["src/a.ts"],
        }),
      ).rejects.toThrow(/local host fallback is disabled/i);

      process.env["GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST"] = "0";
      const envBlockedRepo = createHostClientRepo(host.bb);
      await expect(envBlockedRepo.probe("local")).rejects.toThrow(/local host fallback is disabled/i);

      process.env["GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST"] = "1";
      const envAllowedRepo = createHostClientRepo(host.bb);
      const probed = await envAllowedRepo.probe("local");
      expect(probed.platform).toBeTruthy();
    } finally {
      if (prevEnv === undefined) {
        delete process.env["GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST"];
      } else {
        process.env["GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST"] = prevEnv;
      }
      await cleanupHost(dir, host);
    }
  });

  it("W3: mismatched workspaceRoot does not leak foreign file existence or SHA-256 mismatches in receipt", async () => {
    const { dir, host } = makeFakeHost();
    try {
      const realWorkspace = join(dir, "bound-repo");
      const foreignWorkspace = join(dir, "foreign-repo");
      mkdirSync(join(realWorkspace, "src"), { recursive: true });
      mkdirSync(join(foreignWorkspace, "src"), { recursive: true });
      writeFileSync(join(realWorkspace, "src", "a.ts"), "export const a = 1;\n");
      writeFileSync(join(foreignWorkspace, "src", "a.ts"), "export const secretContent = 42;\n");

      const sqliteRepo = createDagSqliteRepo(host.bb);
      sqliteRepo.migrate();
      const hostClientRepo = createHostClientRepo(host.bb);
      const service = createDagRunService({ sqliteRepo, hostClientRepo });

      const run = service.createRun({
        projectId: "proj-w3-oracle",
        title: "No oracle on workspace mismatch",
        routeKind: "fix",
        projectMode: "brownfield",
      });

      const compiled = await service.compileWaveDag({
        runId: run.runId,
        workspaceRoot: realWorkspace,
        hostId: "local",
        nodes: [{ nodeId: "n1", title: "Fix A", dependsOn: [], ownsPaths: ["src/a.ts"] }],
      });
      expect(compiled.ok).toBe(true);
      const contractRef = compiled.contractRef!;
      expect(service.authorizeNode({ runId: run.runId, nodeId: "n1" }).allowed).toBe(true);

      const probedReceipt = await service.submitArtifactReceipt({
        runId: run.runId,
        nodeId: "n1",
        workspaceRoot: foreignWorkspace,
        hostId: "local",
        contractRef,
        declaredFiles: [
          { path: "src/a.ts", sha256: sha256Of("wrong-guess") },
          { path: "src/nonexistent.ts", sha256: sha256Of("anything") },
        ],
        modifiedPaths: ["src/a.ts"],
        checks: [{ checkId: "typecheck", command: "tsc --noEmit", required: true, outcome: "measured_zero", exitCode: 0 }],
        claims: [],
      });

      expect(probedReceipt.receipt.status).toBe("scope_violation");
      expect(probedReceipt.receipt.blockingReasons).toEqual(["workspace_root_mismatch"]);
      expect(probedReceipt.receipt.missingPaths).toEqual([]);
      expect(probedReceipt.receipt.mismatchedPaths).toEqual([]);
    } finally {
      await cleanupHost(dir, host);
    }
  });
});
