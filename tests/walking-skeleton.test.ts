import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { detectVkCapabilities, resolveRuntimeMode } from "@/src/modules/core-bridge";
import { canReroute, EXECUTION_ROUTES } from "@/src/modules/dag-engine";
import { hostWorker } from "@/src/modules/dag-engine/server";

describe("core-bridge runtime detection (stock BB 0.52 vs VK fork)", () => {
  it("falls back cleanly to stock-bb-0.52 when no experimental VK hooks exist", () => {
    const caps = detectVkCapabilities({});
    expect(resolveRuntimeMode(caps)).toBe("stock-bb-0.52");
    expect(Object.values(caps).every(flag => flag === false)).toBe(true);
  });

  it("detects vk-fork-0.52 capabilities when VK core hooks are present", () => {
    const caps = detectVkCapabilities({
      agents: {
        experimental_vkSessionPolicy: () => undefined,
        experimental_vkRequiredSessionPolicy: () => undefined,
      },
      sdk: {
        threads: {
          experimental_vkSpawnKeyed: () => undefined,
        },
      },
      server: {
        experimental_vkPluginLifecycle: true,
      },
    });

    expect(resolveRuntimeMode(caps)).toBe("vk-fork-0.52");
    expect(caps.sessionPolicy).toBe(true);
    expect(caps.requiredSessionPolicy).toBe(true);
    expect(caps.keyedThreadSpawn).toBe(true);
    expect(caps.pluginLifecycle).toBe(true);
    expect(caps.isolatedSchedules).toBe(false);
  });
});

describe("dag-engine execution routes & escalation rules", () => {
  it("exposes all four right-sized routes with strict code-edit and TDD invariants", () => {
    expect(EXECUTION_ROUTES.map(r => r.kind)).toEqual(["feature", "fix", "docs", "research"]);
    const docsRoute = EXECUTION_ROUTES.find(r => r.kind === "docs");
    const featureRoute = EXECUTION_ROUTES.find(r => r.kind === "feature");
    expect(docsRoute?.allowsCodeEdits).toBe(false);
    expect(featureRoute?.requiresSpecAndTddLock).toBe(true);
  });

  it("allows escalating fix/docs/research to feature while blocking downward bypass", () => {
    expect(canReroute("fix", "feature")).toBe(true);
    expect(canReroute("docs", "feature")).toBe(true);
    expect(canReroute("research", "feature")).toBe(true);
    expect(canReroute("feature", "fix")).toBe(false);
    expect(canReroute("fix", "fix")).toBe(false);
  });
});

describe("host environment probe", () => {
  it("initializes an isolated temporary data directory cleanly", async () => {
    const sandboxRoot = mkdtempSync(join(tmpdir(), "bb-graph-orch-"));
    const targetDir = join(sandboxRoot, "plugin-data");
    const harness = experimental_createHostEntryHarness(hostWorker, {
      experimental_paths: { dataDir: targetDir, tempDir: sandboxRoot },
    });
    try {
      const probe = await harness.experimental_call("probe", null);
      expect(probe.dataDirReady).toBe(true);
      expect(probe.platform).toBe(process.platform);
    } finally {
      await harness.experimental_dispose();
      rmSync(sandboxRoot, { recursive: true, force: true });
    }
  });
});
