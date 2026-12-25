import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import hostEntry from "@/host";
import registerPluginServer, { experimental_vkLifecycle } from "@/server";
import { createCoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger } from "@/src/shared/logger";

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

describe("roles of agents and the end of the plugin", () => {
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

    const hostHarness = experimental_createHostEntryHarness(hostEntry, {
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
      registerPluginServer(host.bb);
      const syncPromise = host.harness.behavior.callRpc("projectSettingsGet", { projectId: "proj-w4", workspaceRoot: workspace, hostId: "host_slow" });

      await hostEntered;
      const timedOutDrain = await experimental_vkLifecycle.drain({ timeoutMs: 30 });
      expect(timedOutDrain.drained).toBe(false);
      expect(timedOutDrain.timedOut).toBe(true);
      expect(timedOutDrain.remaining).toBeGreaterThanOrEqual(1);

      releaseHost();
      await syncPromise;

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
        pluginToolNames: ["graph_orchestrator_handoff_status", "graph_orchestrator_memory_search"],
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
        "graph_orchestrator_handoff_status",
        "graph_orchestrator_memory_search",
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
});
