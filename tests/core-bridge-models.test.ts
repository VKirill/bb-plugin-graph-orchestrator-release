import { describe, expect, it } from "vitest";
import {
  buildRoleSessionPolicy,
  buildRoleSpawnOptions,
  detectVkCapabilities,
  extractVkCaller,
  extractVkLastTurn,
  resolveRuntimeMode,
  summarizeCapabilityProbe,
  type OrchestratorRole,
  type VkCapabilityFlags,
} from "@/src/modules/core-bridge";

const ALL_FLAGS: Array<keyof VkCapabilityFlags> = [
  "sessionPolicy",
  "requiredSessionPolicy",
  "contextContributions",
  "keyedThreadSpawn",
  "findByKey",
  "findByPluginMetadata",
  "systemNotice",
  "detachedToolCall",
  "isolatedSchedules",
  "pluginLifecycle",
  "threadInstructions",
];

function probeFor(flag: keyof VkCapabilityFlags): Record<string, unknown> {
  switch (flag) {
    case "sessionPolicy":
      return { agents: { experimental_vkSessionPolicy: () => undefined } };
    case "requiredSessionPolicy":
      return { agents: { experimental_vkRequiredSessionPolicy: () => undefined } };
    case "contextContributions":
      return { agents: { experimental_vkContextContributions: () => undefined } };
    case "keyedThreadSpawn":
      return { sdk: { threads: { experimental_vkSpawnKeyed: () => undefined } } };
    case "findByKey":
      return { sdk: { threads: { experimental_vkFindByKey: () => undefined } } };
    case "findByPluginMetadata":
      return { sdk: { threads: { experimental_vkFindByPluginMetadata: () => undefined } } };
    case "systemNotice":
      return { sdk: { threads: { experimental_vkSystemNotice: () => undefined } } };
    case "detachedToolCall":
      return { agents: { experimental_vkDetachToolCall: () => undefined } };
    case "isolatedSchedules":
      return { background: { experimental_vkSchedule: () => undefined } };
    case "pluginLifecycle":
      return { server: { experimental_vkPluginLifecycle: true } };
    case "threadInstructions":
      return { agents: { experimental_vkThreadInstructions: () => undefined } };
  }
}

function fullVkFlags(): VkCapabilityFlags {
  return {
    sessionPolicy: true,
    requiredSessionPolicy: true,
    contextContributions: true,
    keyedThreadSpawn: true,
    findByKey: true,
    findByPluginMetadata: true,
    systemNotice: true,
    detachedToolCall: true,
    isolatedSchedules: true,
    pluginLifecycle: true,
    threadInstructions: true,
  };
}

function stockFlags(): VkCapabilityFlags {
  return {
    sessionPolicy: false,
    requiredSessionPolicy: false,
    contextContributions: false,
    keyedThreadSpawn: false,
    findByKey: false,
    findByPluginMetadata: false,
    systemNotice: false,
    detachedToolCall: false,
    isolatedSchedules: false,
    pluginLifecycle: false,
    threadInstructions: false,
  };
}

const ROLES: OrchestratorRole[] = ["pm-readonly", "research-readonly", "docs-writer", "code-worker", "critic"];

describe("detectVkCapabilities", () => {
  it("detects each flag individually", () => {
    for (const flag of ALL_FLAGS) {
      const caps = detectVkCapabilities(probeFor(flag) as never);
      expect(caps[flag]).toBe(true);
    }
  });

  it("detects all flags together and resolves vk-fork mode", () => {
    const caps = detectVkCapabilities({
      agents: {
        experimental_vkSessionPolicy: () => undefined,
        experimental_vkRequiredSessionPolicy: () => undefined,
        experimental_vkContextContributions: () => undefined,
        experimental_vkDetachToolCall: () => undefined,
        experimental_vkThreadInstructions: () => undefined,
      },
      sdk: {
        threads: {
          experimental_vkSpawnKeyed: () => undefined,
          experimental_vkFindByKey: () => undefined,
          experimental_vkFindByPluginMetadata: () => undefined,
          experimental_vkSystemNotice: () => undefined,
        },
      },
      background: { experimental_vkSchedule: () => undefined },
      server: { experimental_vkPluginLifecycle: true },
    });
    for (const flag of ALL_FLAGS) {
      expect(caps[flag]).toBe(true);
    }
    expect(resolveRuntimeMode(caps)).toBe("vk-fork-0.52");
  });

  it("falls back to stock when nothing is probed", () => {
    const caps = detectVkCapabilities({});
    expect(Object.values(caps).every((v) => v === false)).toBe(true);
    expect(resolveRuntimeMode(caps)).toBe("stock-bb-0.52");
  });

  it("summarizes detected and missing flags", () => {
    const summary = summarizeCapabilityProbe(fullVkFlags());
    expect(summary.detectedFlags.sort()).toEqual([...ALL_FLAGS].sort());
    expect(summary.missingFlags).toEqual([]);
    expect(summary.runtimeMode).toBe("vk-fork-0.52");
    const stock = summarizeCapabilityProbe(stockFlags());
    expect(stock.detectedFlags).toEqual([]);
    expect(stock.missingFlags.sort()).toEqual([...ALL_FLAGS].sort());
    expect(stock.runtimeMode).toBe("stock-bb-0.52");
  });
});

describe("extractVkCaller", () => {
  it("handles vk object and string callers", () => {
    expect(
      extractVkCaller({ experimental_vkCaller: { kind: "agent", threadId: "t1" } }),
    ).toEqual({ kind: "agent", threadId: "t1", source: "vk" });
    expect(extractVkCaller({ experimental_vkCaller: "agent" })).toEqual({
      kind: "agent",
      source: "vk",
    });
  });

  it("falls back to stock caller", () => {
    expect(extractVkCaller({ experimental_caller: { kind: "tool" } })).toEqual({
      kind: "tool",
      source: "stock",
    });
    expect(extractVkCaller({ experimental_caller: "tool" })).toEqual({
      kind: "tool",
      source: "stock",
    });
  });

  it("handles null, primitive and missing inputs safely", () => {
    expect(extractVkCaller(null)).toEqual({ kind: "unknown", source: "unknown" });
    expect(extractVkCaller(undefined)).toEqual({ kind: "unknown", source: "unknown" });
    expect(extractVkCaller("nope")).toEqual({ kind: "unknown", source: "unknown" });
    expect(extractVkCaller(42)).toEqual({ kind: "unknown", source: "unknown" });
    expect(extractVkCaller({})).toEqual({ kind: "unknown", source: "unknown" });
  });
});

describe("extractVkLastTurn", () => {
  it("handles object and string last turns", () => {
    expect(
      extractVkLastTurn({ experimental_vkLastTurn: { turnId: "t1", text: "done" } }),
    ).toEqual({ source: "vk", turnId: "t1", text: "done" });
    expect(extractVkLastTurn({ experimental_vkLastTurn: "hello" })).toEqual({
      source: "vk",
      text: "hello",
    });
  });

  it("handles null and missing inputs safely", () => {
    expect(extractVkLastTurn(null)).toBe(null);
    expect(extractVkLastTurn(undefined)).toBe(null);
    expect(extractVkLastTurn("nope")).toBe(null);
    expect(extractVkLastTurn({})).toBe(null);
    expect(extractVkLastTurn({ experimental_vkLastTurn: null })).toBe(null);
    expect(extractVkLastTurn({ experimental_vkLastTurn: 42 })).toBe(null);
  });
});

describe("role session policy vk-enforced", () => {
  it("enforces vk policy for every role when requiredSessionPolicy is true", () => {
    for (const role of ROLES) {
      const policy = buildRoleSessionPolicy(role, fullVkFlags());
      expect(policy.policyEnforcement).toBe("vk-enforced");
      expect(policy.runtimeMode).toBe("vk-fork-0.52");
      expect(policy.requiredSessionPolicy).toBeDefined();
      expect(policy.diagnostics.detectedFlags).toContain("requiredSessionPolicy");
    }
  });

  it("disallows write tools on read-only roles", () => {
    for (const role of ["pm-readonly", "research-readonly", "critic"] as const) {
      const policy = buildRoleSessionPolicy(role, fullVkFlags());
      expect(policy.fallbackToolFilter).toContain("Write");
      expect(policy.fallbackToolFilter).toContain("Edit");
      expect(policy.requiredSessionPolicy?.readOnly).toBe(true);
    }
    const worker = buildRoleSessionPolicy("code-worker", fullVkFlags());
    expect(worker.fallbackToolFilter).toEqual([]);
    const docs = buildRoleSessionPolicy("docs-writer", fullVkFlags());
    expect(docs.requiredSessionPolicy?.allowRepoWrites).toBe(true);
    expect(docs.requiredSessionPolicy?.allowCodeEdits).toBe(false);
  });

  it("includes vk-only spawn keys", () => {
    for (const role of ROLES) {
      const result = buildRoleSpawnOptions({
        role,
        capabilities: fullVkFlags(),
        title: "title",
        prompt: "prompt",
        threadKey: "key",
      });
      expect(result.policyEnforcement).toBe("vk-enforced");
      expect("experimental_vkRequiredSessionPolicy" in result.spawnOptions).toBe(true);
      expect("experimental_vkQuietChild" in result.spawnOptions).toBe(true);
      expect("experimental_vkLaunchTuning" in result.spawnOptions).toBe(true);
    }
  });
});

describe("role session policy stock-advisory", () => {
  it("falls back on stock runtime for every role", () => {
    for (const role of ROLES) {
      const policy = buildRoleSessionPolicy(role, stockFlags());
      expect(policy.policyEnforcement).toBe("stock-advisory");
      expect(policy.requiredSessionPolicy).toBe(undefined);
      expect(policy.fallbackInstructions.length).toBeGreaterThan(0);
      const result = buildRoleSpawnOptions({
        role,
        capabilities: stockFlags(),
        title: "title",
        prompt: "prompt",
        threadKey: "key",
      });
      expect(result.policyEnforcement).toBe("stock-advisory");
      const keys = Object.keys(result.spawnOptions);
      expect(keys.filter((k) => k.startsWith("experimental_vk")).length).toBe(0);
      expect(Object.keys((result.spawnOptions as { metadata: Record<string, unknown> }).metadata).filter((k) => k.startsWith("experimental_vk")).length).toBe(0);
    }
  });

  it("falls back when vk fork lacks requiredSessionPolicy", () => {
    const caps: VkCapabilityFlags = { ...fullVkFlags(), requiredSessionPolicy: false };
    const policy = buildRoleSessionPolicy("code-worker", caps);
    expect(policy.runtimeMode).toBe("vk-fork-0.52");
    expect(policy.policyEnforcement).toBe("stock-advisory");
  });

  it("strips experimental_vk keys from extraMetadata on stock", () => {
    const result = buildRoleSpawnOptions({
      role: "code-worker",
      capabilities: stockFlags(),
      title: "title",
      prompt: "prompt",
      threadKey: "key",
      extraMetadata: { team: "pm", experimental_vkQuietChild: true, experimental_vkCustom: 1 },
    });
    const metadata = (result.spawnOptions as { metadata: Record<string, unknown> }).metadata;
    expect(metadata["team"]).toBe("pm");
    expect("experimental_vkQuietChild" in metadata).toBe(false);
    expect("experimental_vkCustom" in metadata).toBe(false);
    expect(metadata["fallbackInstructions"]).toBeDefined();
    expect(metadata["fallbackToolFilter"]).toBeDefined();
  });
});
