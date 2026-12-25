import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import {
  createCoreBridgeService,
  ORCHESTRATOR_ROLES,
  probeBbRuntime,
} from "@/src/modules/core-bridge/server";
import { createLogger, type LogEntry } from "@/src/shared/logger";

type FakeHost = ReturnType<typeof createFakePluginHost>;

const SECRET_API_KEY = "dummy-api-value-001";
const SECRET_TOKEN = "dummy-tok-value-002";

function captureServiceLogs(): {
  logger: ReturnType<typeof createLogger>;
  entries: LogEntry[];
  lines: () => string[];
} {
  const entries: LogEntry[] = [];
  const collected: string[] = [];
  const logger = createLogger("CoreBridgeService", {
    level: "debug",
    sink: (entry, line) => {
      entries.push(entry);
      collected.push(line);
    },
  });
  return { logger, entries, lines: () => [...collected] };
}

function exposeSdkThreads(host: FakeHost, threadsArea: Record<string, unknown>): void {
  Object.defineProperty(host.bb, "sdk", {
    value: { threads: threadsArea },
    configurable: true,
  });
}

function makeStockHost(): {
  dataDir: string;
  host: FakeHost;
  sent: unknown[];
  spawned: Array<Record<string, unknown>>;
} {
  const dataDir = mkdtempSync(join(tmpdir(), "bb-core-bridge-"));
  const sent: unknown[] = [];
  const spawned: Array<Record<string, unknown>> = [];
  const host = createFakePluginHost({ dataDir });
  exposeSdkThreads(host, {
    spawn: async (args: unknown) => {
      spawned.push(args as Record<string, unknown>);
      return { threadId: "thr_stock_1" };
    },
    get: async () => ({ id: "thr_stock_1" }),
    send: async (args: unknown) => {
      sent.push(args);
      return {};
    },
  });
  return { dataDir, host, sent, spawned };
}

async function disposeHost(dataDir: string, host: FakeHost): Promise<void> {
  try {
    await host.harness.lifecycle.dispose();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

describe("core-bridge stock-bb-0.52 runtime", () => {
  it("probes safely when bb.sdk access throws before binding", async () => {
    const { dataDir, host } = makeStockHost();
    try {
      const unbound = {
        agents: {},
        background: {},
        server: {},
        get sdk(): unknown {
          throw new Error("SDK not bound");
        },
      } as unknown as BbPluginApi;
      const probe = probeBbRuntime(unbound);
      expect(probe.sdkBound).toBe(false);
      expect(probe.runtimeMode).toBe("stock-bb-0.52");
      expect(createCoreBridgeService(host.bb).inspectRuntime().runtimeMode).toBe("stock-bb-0.52");
    } finally {
      await disposeHost(dataDir, host);
    }
  });

  it("recovers a lost stock spawn response and never duplicates a key on a read outage", async () => {
    const { dataDir, host, spawned } = makeStockHost();
    try {
      exposeSdkThreads(host, {
        spawn: async (args: Record<string, unknown>) => {
          spawned.push(args);
          throw new Error("lost response");
        },
        list: async () => [{ id: "thr_lost" }],
        experimental_listPluginMetadata: async () => ({
          threads: [{ threadId: "thr_lost", metadata: spawned[0]?.pluginMetadata }],
        }),
        get: async () => { throw new Error("read outage"); },
      });
      const spawn = () => createCoreBridgeService(host.bb).spawnRoleThread({
        threadKey: "worker-lost", role: "code-worker", projectId: "proj_stock", title: "Worker", prompt: "Fix.",
      });
      await expect(spawn()).rejects.toThrow("lost response");
      await expect(spawn()).resolves.toMatchObject({ threadId: "thr_lost", reused: true });
      await expect(spawn()).rejects.toThrow("read outage");
      expect(spawned).toHaveLength(1);
    } finally {
      await disposeHost(dataDir, host);
    }
  });

  it("registers stock advisory policies and reuses keyed threads from SQLite", async () => {
    const { logger, lines } = captureServiceLogs();
    const { dataDir, host, spawned } = makeStockHost();
    try {
      const service = createCoreBridgeService(host.bb, { logger });
      const policies = service.registerRolePolicies();
      expect(policies.mode).toBe("stock-advisory");
      expect(policies.registeredRoles).toEqual([...ORCHESTRATOR_ROLES]);
      const first = await service.spawnRoleThread({
        threadKey: "worker-stock-1",
        role: "code-worker",
        title: "Stock worker",
        prompt: "Do the slice.",
        projectId: "proj_stock",
      });
      expect(first.policyEnforcement).toBe("stock-advisory");
      expect(first.via).toBe("stock-sqlite-key");
      expect(first.reused).toBe(false);
      const second = await service.spawnRoleThread({
        threadKey: "worker-stock-1",
        role: "code-worker",
        title: "Stock worker",
        prompt: "Do the slice.",
        projectId: "proj_stock",
      });
      expect(second.reused).toBe(true);
      expect(second.threadId).toBe(first.threadId);
      expect(spawned).toHaveLength(1);
      for (const args of spawned) {
        expect(Object.keys(args).some((key) => key.startsWith("experimental_vk"))).toBe(false);
      }
      expect(lines().some((line) => line.includes("Stock SQLite keyed-thread fallback used"))).toBe(
        true,
      );
    } finally {
      await disposeHost(dataDir, host);
    }
  });

  it("gives a helper of another chat none of the plugin's tools", async () => {
    const { logger, lines } = captureServiceLogs();
    const { dataDir, host } = makeStockHost();
    try {
      let configure: (context: unknown) => { tools: string[] } = () => ({ tools: ["not registered"] });
      const agents = new Proxy(host.bb.agents, {
        get: (target, key) => (key === "configure" ? (provider: typeof configure) => { configure = provider; } : Reflect.get(target, key) as unknown),
      });
      const bb = new Proxy(host.bb, { get: (target, key) => (key === "agents" ? agents : Reflect.get(target, key) as unknown) });
      createCoreBridgeService(bb, { logger }).registerRolePolicies({
        pluginToolNames: ["graph_orchestrator_run_start"],
        resolveComposerConfig: (_threadId, context) => (context?.isChildThread === true ? null : { tools: ["graph_orchestrator_run_start"] }),
      });
      const chat = (parentThreadId: string | null) => configure({ thread: { id: "thr_chat", parentThreadId }, project: { id: "proj" }, pluginMetadata: {} });
      expect(chat("thr_other_parent").tools).toEqual([]);
      expect(chat(null).tools).toEqual(["graph_orchestrator_run_start"]);
      expect(lines().some((line) => line.includes("Unrelated child thread gets no tools"))).toBe(true);
    } finally {
      await disposeHost(dataDir, host);
    }
  });

  it("falls back to prefixed thread send and stock-noop detach", async () => {
    const { logger, lines } = captureServiceLogs();
    const { dataDir, host, sent } = makeStockHost();
    try {
      const service = createCoreBridgeService(host.bb, { logger });
      const notice = await service.notifyThread({
        threadId: "thr_stock_1",
        title: "Heads up",
        body: "Pilot closed.",
        shown: "Есть новости.",
      });
      expect(notice.via).toBe("stock-prefixed-send");
      expect(notice.delivered).toBe(true);
      expect(sent).toHaveLength(1);
      // The owner reads one line of their own language; what the agent has to do is for the agent.
      expect(sent[0]).toMatchObject({ input: [
        { type: "text", text: "Есть новости." }, { type: "text", text: "[Graph Orchestrator Notice · Heads up] Pilot closed.", visibility: "agent-only" },
      ] });
      expect(service.detachToolCall("call_1", "done")).toEqual({
        detached: false,
        via: "stock-noop",
      });
      expect(lines().some((line) => line.includes("Stock prefixed thread notice used"))).toBe(true);
    } finally {
      await disposeHost(dataDir, host);
    }
  });

  it("schedules isolated jobs on the stock scheduler with timeout and overlap guard", async () => {
    const { logger, lines } = captureServiceLogs();
    const { dataDir, host } = makeStockHost();
    try {
      const service = createCoreBridgeService(host.bb, { logger });
      let ran = false;
      const job = service.scheduleIsolatedJob({
        name: "nightly-stock",
        cron: "* * * * *",
        run: async () => {
          ran = true;
        },
      });
      expect(job.via).toBe("stock-schedule");
      await job.triggerNow?.();
      expect(ran).toBe(true);
      let aborted = false;
      const abortable = service.scheduleIsolatedJob({
        name: "abortable-stock",
        cron: "* * * * *",
        timeoutMs: 40,
        run: (signal) =>
          new Promise<void>((resolve) => {
            if (signal.aborted) {
              aborted = true;
              resolve();
              return;
            }
            signal.addEventListener(
              "abort",
              () => {
                aborted = true;
                resolve();
              },
              { once: true },
            );
          }),
      });
      await abortable.triggerNow?.();
      expect(aborted).toBe(true);
      let runs = 0;
      const guarded = service.scheduleIsolatedJob({
        name: "mutex-stock",
        cron: "* * * * *",
        run: async () => {
          runs += 1;
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 60);
          });
        },
      });
      await Promise.all([guarded.triggerNow?.(), guarded.triggerNow?.()]);
      expect(runs).toBe(1);
      await guarded.triggerNow?.();
      expect(runs).toBe(2);
      expect(lines().some((line) => line.includes("Stock background schedule used"))).toBe(true);
    } finally {
      await disposeHost(dataDir, host);
    }
  });

  it("drains active operations on dispose budget and redacts secrets from logs", async () => {
    const { logger, lines } = captureServiceLogs();
    const { dataDir, host } = makeStockHost();
    try {
      const service = createCoreBridgeService(host.bb, { logger });
      const end = service.beginOperation("lingering-op");
      expect(service.activeOperationCount()).toBe(1);
      const timedOut = await service.drainActiveOperations(40);
      expect(timedOut).toEqual({ drained: false, timedOut: true, remaining: 1 });
      end();
      const drained = await service.drainActiveOperations(500);
      expect(drained.drained).toBe(true);
      await service.spawnRoleThread({
        threadKey: "worker-secrets",
        role: "code-worker",
        title: "Secrets probe",
        prompt: "Handle with care.",
        projectId: "proj_stock",
        extraMetadata: {
          apiKey: SECRET_API_KEY,
          nested: { secretToken: SECRET_TOKEN },
        },
      });
      logger.info("spawnRoleThread", "metadata probe", {
        apiKey: SECRET_API_KEY,
        nested: { secretToken: SECRET_TOKEN },
      });
      const text = lines().join("\n");
      expect(text).not.toContain(SECRET_API_KEY);
      expect(text).not.toContain(SECRET_TOKEN);
      expect(text).toContain("[REDACTED]");
    } finally {
      await disposeHost(dataDir, host);
    }
  });
});

describe("core-bridge vk-fork-0.52 runtime", () => {
  function injectVkFork(host: FakeHost): {
    sessionPolicies: unknown[][];
    spawns: unknown[][];
    notices: unknown[][];
    detaches: unknown[][];
    schedules: unknown[][];
  } {
    const calls = {
      sessionPolicies: [] as unknown[][],
      spawns: [] as unknown[][],
      notices: [] as unknown[][],
      detaches: [] as unknown[][],
      schedules: [] as unknown[][],
    };
    const agents = host.bb.agents as unknown as Record<string, unknown>;
    const background = host.bb.background as unknown as Record<string, unknown>;
    const server = host.bb.server as unknown as Record<string, unknown>;
    agents["experimental_vkSessionPolicy"] = (...args: Array<unknown>) => {
      calls.sessionPolicies.push(args);
    };
    agents["experimental_vkRequiredSessionPolicy"] = (...args: Array<unknown>) => {
      calls.sessionPolicies.push(args);
      return { ok: true };
    };
    agents["experimental_vkDetachToolCall"] = (...args: Array<unknown>) => {
      calls.detaches.push(args);
      return true;
    };
    server["experimental_vkPluginLifecycle"] = true;
    background["experimental_vkSchedule"] = (...args: Array<unknown>) => {
      calls.schedules.push(args);
    };
    exposeSdkThreads(host, {
      spawn: async () => ({ threadId: "thr_vk_fallback" }),
      get: async () => ({ id: "thr_vk_fallback" }),
      send: async (...args: Array<unknown>) => {
        calls.notices.push(args);
        return {};
      },
      experimental_vkSpawnKeyed: (...args: Array<unknown>) => {
        calls.spawns.push(args);
        return Promise.resolve({ threadId: "thr_vk_1" });
      },
      experimental_vkSystemNotice: (...args: Array<unknown>) => {
        calls.notices.push(args);
        return Promise.resolve({});
      },
    });
    return calls;
  }

  it("enforces VK session policies and spawns through vk keyed threads", async () => {
    const { logger } = captureServiceLogs();
    const { dataDir, host } = makeStockHost();
    try {
      const calls = injectVkFork(host);
      const service = createCoreBridgeService(host.bb, { logger });
      expect(service.inspectRuntime().runtimeMode).toBe("vk-fork-0.52");
      const policies = service.registerRolePolicies();
      expect(policies.mode).toBe("vk-enforced");
      expect(policies.registeredRoles).toEqual([...ORCHESTRATOR_ROLES]);
      expect(calls.sessionPolicies.length).toBeGreaterThan(0);
      expect(typeof calls.sessionPolicies[0]?.[0]).toBe("function");
      const spawned = await service.spawnRoleThread({
        threadKey: "worker-vk-1",
        role: "code-worker",
        title: "VK worker",
        prompt: "Do the slice.",
        providerId: "devin",
        model: "swe-2-1-medium",
        reasoningLevel: "high",
      });
      expect(spawned.policyEnforcement).toBe("vk-enforced");
      expect(spawned.via).toBe("vk-spawn-keyed");
      expect(calls.spawns).toHaveLength(1);
      expect(calls.spawns[0]?.[0]).toMatchObject({
        providerId: "devin",
        model: "swe-2-1-medium",
        reasoningLevel: "high",
        experimental_vkRequiredSessionPolicy: {
          version: 1,
          policy: {
            bbPlugins: {
              mode: "allow",
              names: expect.arrayContaining(["graph-orchestrator", "bb-guide"]),
            },
          },
        },
      });
    } finally {
      await disposeHost(dataDir, host);
    }
  });

  describe("limits of a run's agents", () => {
    async function launch(
      { stage = "review_fanout", ...params }: { access?: "review" | "change" | "explore"; providerId: string; stage?: string | null },
      refuse: (payload: Record<string, unknown>) => string | null = () => null,
    ) {
      const { logger } = captureServiceLogs();
      const { dataDir, host } = makeStockHost();
      try {
        injectVkFork(host);
        (host.bb.agents as unknown as Record<string, unknown>)["experimental_vkCompiledMainAgent"] = () => ({ persist: true });
        const payloads: Array<Record<string, unknown>> = [];
        exposeSdkThreads(host, {
          spawn: async () => ({ threadId: "thr_unused" }),
          get: async () => ({ id: "thr_limits" }),
          send: async () => ({}),
          experimental_vkSpawnKeyed: async (payload: unknown) => {
            payloads.push(payload as Record<string, unknown>);
            const refusal = refuse(payload as Record<string, unknown>);
            if (refusal !== null) throw new Error(refusal);
            return { thread: { id: "thr_limits" }, reused: false };
          },
        });
        const spawned = await createCoreBridgeService(host.bb, { logger }).spawnRoleThread({
          projectId: "proj_test", threadKey: "limits", role: "critic", title: "Review", prompt: "Review it.", ...params,
          ...(stage === null ? {} : { extraMetadata: { stage } }),
        });
        return {
          spawned, payloads,
          policies: payloads.map((payload) =>
            (payload["experimental_vkRequiredSessionPolicy"] as { policy: unknown } | undefined)?.policy),
          agents: payloads.map((payload) => payload["experimental_vkCompiledMainAgent"] as Record<string, unknown> | undefined),
        };
      } finally {
        await disposeHost(dataDir, host);
      }
    }

    const nothing = { mode: "allow", names: [] };
    const onlyTheForm = { mode: "allow", names: ["graph-orchestrator"] };

    it("starts a Claude reviewer that can only read, signed the way BB checks it", async () => {
      const { agents, policies, spawned } = await launch({ access: "review", providerId: "claude-code" });
      expect(policies).toEqual([{ bbPlugins: onlyTheForm, mcpServers: nothing }]);
      const { sourceHash, ...source } = agents[0]!;
      expect(source).toMatchObject({ tools: ["Glob", "Grep", "Read"], mcpServers: [] });
      expect(source["disallowedTools"]).toEqual(expect.arrayContaining(["Bash", "Edit", "Write"]));
      expect(source).not.toHaveProperty("model");
      const sorted = Object.fromEntries(Object.entries(source).sort(([left], [right]) => left.localeCompare(right)));
      expect(sourceHash).toBe(createHash("sha256").update(JSON.stringify(sorted)).digest("hex"));
      expect(spawned.policyEnforcement).toBe("vk-enforced");
    });

    it("keeps code maps and other servers away from reviewers of other providers without a prepared agent", async () => {
      const { agents, policies } = await launch({ access: "review", providerId: "codex" });
      expect(agents).toEqual([undefined]);
      expect(policies).toEqual([{ bbPlugins: onlyTheForm, mcpServers: nothing }]);
    });

    it("takes the code maps from those who edit and leaves them to those who explore", async () => {
      const change = await launch({ access: "change", providerId: "claude-code" });
      const explore = await launch({ access: "explore", providerId: "claude-code" });
      const plugins = { mode: "allow", names: ["graph-orchestrator", "bb-guide", "env-catalog", "git"] };
      expect(change.policies).toEqual([{ bbPlugins: plugins, mcpServers: { mode: "deny", names: ["gitnexus", "repowise"] } }]);
      expect(explore.policies).toEqual([{ bbPlugins: plugins }]);
      expect([...change.agents, ...explore.agents]).toEqual([undefined, undefined]);
    });

    it("gives a limited agent outside a run none of the orchestrator's tools", async () => {
      const reviewer = await launch({ access: "review", providerId: "codex", stage: null });
      expect(reviewer.policies).toEqual([{ bbPlugins: nothing, mcpServers: nothing }]);
      const explorer = await launch({ access: "explore", providerId: "codex", stage: null });
      expect(explorer.policies).toEqual([{ bbPlugins: { mode: "allow", names: ["bb-guide", "env-catalog", "git"] } }]);
    });

    it("gives up one limit at a time when BB does not know it", async () => {
      const noAgent = await launch({ access: "review", providerId: "claude-code" }, (payload) =>
        "experimental_vkCompiledMainAgent" in payload ? "vk_compiled_main_agent_source_hash_mismatch" : null);
      expect(noAgent.agents.map((agent) => agent !== undefined)).toEqual([true, false]);
      expect(noAgent.policies[1]).toEqual({ bbPlugins: onlyTheForm, mcpServers: nothing });
      expect(noAgent.spawned.policyEnforcement).toBe("vk-enforced");

      const noPolicy = await launch({ access: "review", providerId: "invented-provider" }, (payload) =>
        "experimental_vkRequiredSessionPolicy" in payload ? "HTTP 500: Internal server error" : null);
      expect(noPolicy.payloads).toHaveLength(2);
      expect(noPolicy.spawned.policyEnforcement).toBe("stock-advisory");
    });

    it("does not take a short fault of BB for a refused limit", async () => {
      let attempts = 0;
      await expect(launch({ access: "review", providerId: "claude-code" }, () => {
        attempts += 1;
        return "HTTP 500: Internal server error";
      })).rejects.toThrow("HTTP 500");
      expect(attempts).toBe(1);
    });

    it("does not repeat a start that failed for another reason", async () => {
      await expect(launch({ access: "review", providerId: "claude-code" }, () => "Project not found"))
        .rejects.toThrow("Project not found");
    });
  });

  it("retries VK keyed spawn without experimental_vkRequiredSessionPolicy when target provider rejects it", async () => {
    const { logger } = captureServiceLogs();
    const { dataDir, host } = makeStockHost();
    try {
      injectVkFork(host);
      const seenPayloads: Array<Record<string, unknown>> = [];
      exposeSdkThreads(host, {
        spawn: async () => ({ threadId: "thr_vk_fallback" }),
        get: async () => ({ id: "thr_vk_fallback" }),
        send: async () => ({}),
        experimental_vkSpawnKeyed: async (payload: unknown) => {
          const rec = payload as Record<string, unknown>;
          seenPayloads.push(rec);
          if ("experimental_vkRequiredSessionPolicy" in rec) {
            throw new Error("HTTP 500: Internal server error");
          }
          return { thread: { id: "thr_vk_retry_ok" }, reused: false };
        },
      });
      const service = createCoreBridgeService(host.bb, { logger });
      const spawned = await service.spawnRoleThread({
        projectId: "proj_test",
        threadKey: "worker-vk-unsupported-provider",
        role: "critic",
        title: "Critic retry",
        prompt: "Review slice.",
        providerId: "invented-provider",
      });
      expect(spawned).toEqual({
        threadId: "thr_vk_retry_ok",
        reused: false,
        policyEnforcement: "stock-advisory",
        via: "vk-spawn-keyed",
      });
      expect(seenPayloads).toHaveLength(2);
      expect(seenPayloads[0]?.["experimental_vkRequiredSessionPolicy"]).toMatchObject({ version: 1 });
      expect(seenPayloads[1]?.["experimental_vkRequiredSessionPolicy"]).toBeUndefined();
    } finally {
      await disposeHost(dataDir, host);
    }
  });

  it.each([[1, "vk-enforced", 2], [2, "stock-advisory", 3]] as const)(
    "asks again with the same limits when BB picks the provider and answers %i time(s) with a bare 500",
    async (faults, policyEnforcement, calls) => {
      const { logger } = captureServiceLogs();
      const { dataDir, host } = makeStockHost();
      try {
        injectVkFork(host);
        const limits: boolean[] = [];
        exposeSdkThreads(host, {
          spawn: async () => ({ threadId: "thr_unused" }),
          get: async () => ({ id: "thr_unused" }),
          send: async () => ({}),
          experimental_vkSpawnKeyed: async (payload: unknown) => {
            limits.push("experimental_vkRequiredSessionPolicy" in (payload as object));
            if (limits.length <= faults) throw new Error("HTTP 500: Internal server error");
            return { thread: { id: "thr_vk_ok" }, reused: false };
          },
        });
        expect(await createCoreBridgeService(host.bb, { logger }).spawnRoleThread({
          projectId: "proj_test", threadKey: "critic-unbound", role: "critic", title: "Critic", prompt: "Review slice.",
        })).toMatchObject({ threadId: "thr_vk_ok", policyEnforcement });
        expect(limits).toEqual([true, true, false].slice(0, calls));
      } finally {
        await disposeHost(dataDir, host);
      }
    },
  );

  it("routes notices, detach, schedules, and lifecycle drain through VK hooks", async () => {
    const { logger, lines } = captureServiceLogs();
    const { dataDir, host } = makeStockHost();
    try {
      const calls = injectVkFork(host);
      const service = createCoreBridgeService(host.bb, { logger });
      const notice = await service.notifyThread({
        threadId: "thr_vk_1",
        title: "VK notice",
        body: "Pilot closed.",
      });
      expect(notice.via).toBe("vk-system-notice");
      expect(calls.notices).toHaveLength(1);
      expect(service.detachToolCall("call_vk_1", "done")).toEqual({
        detached: true,
        via: "vk",
      });
      expect(calls.detaches).toHaveLength(1);
      const job = service.scheduleIsolatedJob({
        name: "nightly-vk",
        cron: "* * * * *",
        run: async () => undefined,
      });
      expect(job.via).toBe("vk-schedule");
      expect(calls.schedules).toHaveLength(1);
      const handler = service.createLifecycleHandler();
      const end = service.beginOperation("vk-job");
      const draining = handler.drain({ timeoutMs: 2000 });
      end();
      const result = await draining;
      expect(result.drained).toBe(true);
      expect(lines().some((line) => line.includes("[CoreBridgeService.lifecycle]"))).toBe(true);
    } finally {
      await disposeHost(dataDir, host);
    }
  });
});
