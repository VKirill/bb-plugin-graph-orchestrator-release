import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import {
  createCoreBridgeService,
  KV_PAYLOAD_MAX_BYTES,
  KvPayloadTooLargeError,
} from "@/src/modules/core-bridge/server";
import { createLogger, type LogEntry } from "@/src/shared/logger";

type FakeHost = ReturnType<typeof createFakePluginHost>;

function makeHost(): { dataDir: string; host: FakeHost } {
  const dataDir = mkdtempSync(join(tmpdir(), "bb-core-bridge-m2-m3-"));
  return { dataDir, host: createFakePluginHost({ dataDir, pluginId: "graph-orchestrator" }) };
}

async function disposeHost(dataDir: string, host: FakeHost): Promise<void> {
  try {
    await host.harness.lifecycle.dispose();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 1000;
  while (!condition() && Date.now() < deadline) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  expect(condition()).toBe(true);
}

function interactionRequest(threadId = "thr_pm_1"): Parameters<
  ReturnType<typeof createCoreBridgeService>["requestUserInput"]
>[0] {
  return {
    threadId,
    rendererId: "pm-abc-choice",
    title: "Choose a direction",
    payload: { options: ["A", "B"] },
  };
}

describe("core-bridge M2/M3 runtime extensions", () => {
  it("round-trips KV values and rejects serialized payloads over 256 KiB", async () => {
    const { dataDir, host } = makeHost();
    try {
      const service = createCoreBridgeService(host.bb);
      await service.kvSet("memory:alpha", { nested: [1, true, "x"] });
      await service.kvSet("memory:beta", "beta");
      await service.kvSet("pm:alpha", { enabled: true });

      expect(await service.kvGet("memory:alpha")).toEqual({ nested: [1, true, "x"] });
      expect((await service.kvList("memory:")).sort()).toEqual(["memory:alpha", "memory:beta"]);
      await service.kvDelete("memory:beta");
      expect(await service.kvGet("memory:beta")).toBeUndefined();
      expect(await service.kvList("memory:")).toEqual(["memory:alpha"]);
      expect(service.activeOperationCount()).toBe(0);

      const oversized = "x".repeat(KV_PAYLOAD_MAX_BYTES);
      await expect(service.kvSet("memory:oversized", oversized)).rejects.toBeInstanceOf(
        KvPayloadTooLargeError,
      );
      expect(await service.kvGet("memory:oversized")).toBeUndefined();
    } finally {
      await disposeHost(dataDir, host);
    }
  });

  it("publishes realtime signals through the BB runtime channel", async () => {
    const { dataDir, host } = makeHost();
    try {
      const service = createCoreBridgeService(host.bb);
      const payload = { runId: "run_1", seq: 2 };
      service.publishRealtime("graph-orchestrator", payload);
      expect(host.harness.realtimeSignals).toEqual([
        { channel: "graph-orchestrator", payload },
      ]);
    } finally {
      await disposeHost(dataDir, host);
    }
  });

  it("resolves submitted user input through the fake host interaction harness", async () => {
    const { dataDir, host } = makeHost();
    try {
      const service = createCoreBridgeService(host.bb);
      const pending = service.requestUserInput<{ choice: string }>(interactionRequest());
      await waitFor(() => host.harness.pendingInteractions.length === 1);
      const interaction = host.harness.pendingInteractions[0];
      expect(interaction?.rendererId).toBe("pm-abc-choice");
      host.harness.submitInteraction(interaction?.id ?? "", { choice: "B" });
      await expect(pending).resolves.toEqual({ outcome: "submitted", value: { choice: "B" } });

      const cancelled = service.requestUserInput(interactionRequest("thr_cancelled"));
      await waitFor(() => host.harness.pendingInteractions.length === 1);
      host.harness.cancelInteraction(host.harness.pendingInteractions[0]?.id ?? "");
      await expect(cancelled).resolves.toEqual({ outcome: "cancelled", reason: "user" });
      expect(service.activeOperationCount()).toBe(0);
    } finally {
      await disposeHost(dataDir, host);
    }
  });

  it("cancels pending user input on dispose without blocking lifecycle drain", async () => {
    const { dataDir, host } = makeHost();
    try {
      const service = createCoreBridgeService(host.bb);
      const pending = service.requestUserInput(interactionRequest("thr_waiting"));
      await waitFor(() => host.harness.pendingInteractions.length === 1);

      const dispose = host.harness.lifecycle.dispose();
      const result = await pending;
      expect(result.outcome).toBe("cancelled");
      if (result.outcome === "cancelled") {
        expect(result.reason.length).toBeGreaterThan(0);
      }
      await dispose;
      await expect(service.drainActiveOperations(100)).resolves.toEqual({
        drained: true,
        remaining: 0,
        timedOut: false,
      });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("resolves thread workspaces and degrades hostless threads to null environment fields", async () => {
    const { dataDir, host } = makeHost();
    try {
      const workspacePath = join(dataDir, "workspace");
      host.harness.sdk.stub("threads.get", async (args: { threadId: string }) => {
        if (args.threadId === "thr_hostless") {
          return {
            id: "thr_hostless",
            projectId: "proj_hostless",
            environmentId: null,
          };
        }
        return {
          id: args.threadId,
          projectId: "proj_1",
          environmentId: "env_1",
        };
      });
      host.harness.sdk.stub("environments.get", async (args: { environmentId: string }) => ({
        id: args.environmentId,
        path: workspacePath,
        hostId: "host_1",
        isGitRepo: true,
        branchName: "feature/m2-m3",
      }));

      const service = createCoreBridgeService(host.bb);
      await expect(service.resolveThreadWorkspace({ threadId: "thr_1" })).resolves.toEqual({
        threadId: "thr_1",
        projectId: "proj_1",
        environmentId: "env_1",
        workspacePath,
        hostId: "host_1",
        isGitRepo: true,
        branchName: "feature/m2-m3",
      });
      await expect(service.resolveThreadWorkspace({ threadId: "thr_hostless" })).resolves.toEqual({
        threadId: "thr_hostless",
        projectId: "proj_hostless",
        environmentId: null,
        workspacePath: null,
        hostId: null,
        isGitRepo: false,
        branchName: null,
      });
    } finally {
      await disposeHost(dataDir, host);
    }
  });

  it("updates thread plugin metadata when the SDK method is available and degrades when absent", async () => {
    const { dataDir, host } = makeHost();
    try {
      const metadataCalls: unknown[] = [];
      host.harness.sdk.stub("threads.updatePluginMetadata", async (args: unknown) => {
        metadataCalls.push(args);
        return {};
      });
      const service = createCoreBridgeService(host.bb);
      await expect(
        service.updateThreadPluginMetadata({
          threadId: "thr_1",
          patch: { pmRoomState: "ready" },
        }),
      ).resolves.toBe(true);
      expect(metadataCalls).toHaveLength(1);
      expect(metadataCalls[0]).toMatchObject({
        threadId: "thr_1",
        set: { pmRoomState: "ready" },
      });

      const minimal = makeHost();
      try {
        const minimalService = createCoreBridgeService(minimal.host.bb);
        await expect(
          minimalService.updateThreadPluginMetadata({
            threadId: "thr_1",
            patch: { pmRoomState: "ready" },
          }),
        ).resolves.toBe(false);
      } finally {
        await disposeHost(minimal.dataDir, minimal.host);
      }
    } finally {
      await disposeHost(dataDir, host);
    }
  });

  it("probes env-catalog key presence without requesting secret values", async () => {
    const { dataDir, host } = makeHost();
    try {
      const rpcMethods: string[] = [];
      host.harness.sdk.stub("plugins.callRpc", async (args: { method: string }) => {
        rpcMethods.push(args.method);
        if (args.method !== "env_list") {
          throw new Error("secret reads are forbidden");
        }
        return {
          variables: [{ name: "OPENAI_API_KEY" }, { name: "GITHUB_TOKEN" }],
        };
      });
      const service = createCoreBridgeService(host.bb);
      await expect(
        service.probeEnvCatalogKeys({ keyNames: ["OPENAI_API_KEY", "MISSING_KEY"] }),
      ).resolves.toEqual({
        OPENAI_API_KEY: { present: true, source: "env-catalog" },
        MISSING_KEY: { present: false, source: "env-catalog" },
      });
      expect(rpcMethods).toEqual(["env_list"]);
      expect(rpcMethods).not.toContain("env_get");
      expect(rpcMethods).not.toContain("env_get_value");
    } finally {
      await disposeHost(dataDir, host);
    }
  });

  it("returns unavailable env-catalog statuses without throwing on a clean-slate host", async () => {
    const { dataDir, host } = makeHost();
    try {
      const service = createCoreBridgeService(host.bb);
      await expect(
        service.probeEnvCatalogKeys({ keyNames: ["OPENAI_API_KEY", "MISSING_KEY"] }),
      ).resolves.toEqual({
        OPENAI_API_KEY: { present: false, source: "unavailable" },
        MISSING_KEY: { present: false, source: "unavailable" },
      });
    } finally {
      await disposeHost(dataDir, host);
    }
  });

  it("keeps structural key names cleartext while redacting secret-shaped log values", () => {
    const entries: LogEntry[] = [];
    const lines: string[] = [];
    const logger = createLogger("LoggerRegression", {
      level: "debug",
      sink: (entry, line) => {
        entries.push(entry);
        lines.push(line);
      },
    });
    logger.info("probe", "redaction probe", {
      entityKey: "entity-clear",
      projectKey: "project-clear",
      pageKey: "page-clear",
      aliasKey: "alias-clear",
      settingKey: "setting-clear",
      composerKey: "composer-clear",
      meshToken: "mesh-secret-value",
      apiKey: "api-secret-value",
      secretKey: "secret-key-value",
    });
    expect(entries).toHaveLength(1);
    const line = lines.join("\n");
    for (const cleartext of [
      "entity-clear",
      "project-clear",
      "page-clear",
      "alias-clear",
      "setting-clear",
      "composer-clear",
    ]) {
      expect(line).toContain(cleartext);
    }
    for (const secret of ["mesh-secret-value", "api-secret-value", "secret-key-value"]) {
      expect(line).not.toContain(secret);
    }
    expect(line).toContain('"meshToken":"[REDACTED]"');
    expect(line).toContain('"apiKey":"[REDACTED]"');
    expect(line).toContain('"secretKey":"[REDACTED]"');
  });
});
