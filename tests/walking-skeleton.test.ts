import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { detectVkCapabilities, resolveRuntimeMode } from "@/src/modules/core-bridge";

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
