import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ComposerPrefs, orchestratorSettingsSchema, settingsUpdateInputSchema } from "@/src/contracts/pm-schemas";
import { createCoreBridgeService } from "@/src/modules/core-bridge/server";
import { createSettingsKvRepo, createSettingsService } from "@/src/modules/pm-room/server";

let dataDir: string;
let host: ReturnType<typeof createFakePluginHost>;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "go-chat-settings-"));
  host = createFakePluginHost({ dataDir, pluginId: "graph-orchestrator" });
});

afterEach(async () => {
  await host.harness.lifecycle.dispose();
  rmSync(dataDir, { recursive: true, force: true });
});

function pmRoom() {
  const coreBridgeService = createCoreBridgeService(host.bb);
  return { settings: createSettingsService({ settingsKvRepo: createSettingsKvRepo({ coreBridgeService }), coreBridgeService }) };
}

describe("a chat without settings of its own", () => {
  const prefs = (participationMode: ComposerPrefs["participationMode"]): ComposerPrefs =>
    ({ participationMode, routeOverride: "auto", qualityLoopMode: "blockers-only", appetitePreset: "medium" });

  it("follows the default at any time, and one with its own does not", async () => {
    const { settings } = pmRoom();
    await settings.getComposerPrefs("thr-plain");
    await settings.setComposerPrefs("thr-own", prefs("on-demand"));
    await settings.setComposerPrefs(null, prefs("plain-chat"));
    const mode = (threadId: string) => settings.resolveComposerPrefs({ threadId, allowDefault: false })?.participationMode ?? null;
    expect(mode("thr-plain")).toBe("plain-chat");
    expect(mode("thr-own")).toBe("on-demand");
    // Nobody has read this chat yet, so nothing is claimed about it.
    expect(mode("thr-unknown")).toBeNull();
  });

  it("tells the agent the quality loop of the settings, the only place where the owner sets it", async () => {
    const { settings } = pmRoom();
    await settings.setComposerPrefs("thr-own", prefs("pm-and-graph"));
    await settings.updateSettings({ ...await settings.getCommonSettings(), defaultQualityLoopMode: "zero-bug-hunt" });
    for (const request of [
      { threadId: "thr-own", allowDefault: false },
      { threadId: "", allowDefault: true },
      { threadId: "thr-new", allowDefault: false, metadataPrefs: prefs("on-demand") },
    ]) {
      expect(settings.resolveComposerPrefs(request)?.qualityLoopMode).toBe("zero-bug-hunt");
    }
  });
});

describe("a change of the settings", () => {
  it("names only what changes, and nothing is filled in for the rest", () => {
    expect(settingsUpdateInputSchema.parse({})).toEqual({});
    expect(settingsUpdateInputSchema.parse({ gitDelivery: { baseBranch: "release" } })).toEqual({ gitDelivery: { baseBranch: "release" } });
    expect(Object.keys(settingsUpdateInputSchema.shape)).toEqual(Object.keys(orchestratorSettingsSchema.shape));
  });

  it("leaves everything else as it is by then, also when two come at the same time", async () => {
    const { settings } = pmRoom();
    const model = { providerId: "p", model: "m", reasoningLevel: "high" };
    await settings.updateSettings({ maxParallelWorkers: 7, nightReviewerModel: "own-model", gitDelivery: { baseBranch: "release" } });
    await Promise.all([
      settings.updateSettings({ roleModels: { fixer: model } }), settings.updateSettings({ roleModels: { "code-worker": model } }),
      settings.updateSettings({ gitDelivery: { prDraft: true } }), settings.updateSettings({ slopFreeZones: ["src/pay/**"] }),
    ]);
    expect(await settings.getCommonSettings()).toMatchObject({
      maxParallelWorkers: 7, nightReviewerModel: "own-model", slopFreeZones: ["src/pay/**"],
      roleModels: { fixer: model, "code-worker": model }, gitDelivery: { baseBranch: "release", prDraft: true, branchPrefix: "feat/" },
    });
  });

  it("that is refused does not hold up the next one", async () => {
    const { settings } = pmRoom();
    await expect(settings.updateSettings({ maxParallelWorkers: 0 })).rejects.toThrow();
    expect((await settings.updateSettings({ maxParallelWorkers: 4 })).maxParallelWorkers).toBe(4);
  });
});
