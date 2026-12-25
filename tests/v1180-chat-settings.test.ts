import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ComposerPrefs, orchestratorSettingsSchema, settingsUpdateInputSchema } from "@/src/contracts/pm-schemas";
import { createCoreBridgeService } from "@/src/modules/core-bridge/server";
import { createSettingsKvRepo, createSettingsService } from "@/src/modules/pm-room/server";
import { sectionAt } from "./fixtures/sections";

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
  return { coreBridgeService, settings: createSettingsService({ settingsKvRepo: createSettingsKvRepo({ coreBridgeService }), coreBridgeService }) };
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
    await settings.updateSettings({ buildFixAttempts: 7, chatLanguage: "en", gitDelivery: { baseBranch: "release" } });
    await Promise.all([
      settings.updateSettings({ roleModels: { critic: model } }), settings.updateSettings({ roleModels: { coder: model } }),
      settings.updateSettings({ gitDelivery: { prDraft: true } }), settings.updateSettings({ strongFixAttempts: 3 }),
    ]);
    expect(await settings.getCommonSettings()).toMatchObject({
      buildFixAttempts: 7, chatLanguage: "en", strongFixAttempts: 3,
      roleModels: { critic: model, coder: model }, gitDelivery: { baseBranch: "release", prDraft: true, branchPrefix: "feat/" },
    });
  });

  it("that is refused does not hold up the next one", async () => {
    const { settings } = pmRoom();
    await expect(settings.updateSettings({ buildFixAttempts: -1 })).rejects.toThrow();
    expect((await settings.updateSettings({ buildFixAttempts: 4 })).buildFixAttempts).toBe(4);
  });
});

describe("settings stored by v1", () => {
  const model = (name: string) => ({ providerId: "p", model: name, reasoningLevel: "high" });
  const retired = {
    autoEscalateFailures: 2, parentChatNotifications: "all", parallelResearchEnabled: true, defaultQualityLoopMode: "zero-bug-hunt",
    maxParallelWorkers: 3, slopFreeZones: ["src/pay/**"], nightlyDistillerEnabled: true,
    nightReviewerModel: "m", shadowDecisionsEnabled: true, repowiseUrl: "u", gitnexusUrl: "u", envCatalogBindings: ["X"],
  };
  const v1 = {
    ...retired, allowGreenAutoAdvance: false, coderFixAttempts: 3, fixerEscalationAttempts: 0, chatLanguage: "en", gitDelivery: { baseBranch: "develop" },
    roleModels: {
      "spec-architect": model("plan"), "code-worker": model("code"), "frontend-worker": model("front"), "code-critic": model("read"),
      fixer: model("fix"), "fixer-strong": null, "pm-readonly": model("talk"), "spec-critic": null,
    },
  };

  it("are read in the names of v2, and saving drops what nothing reads", async () => {
    const { settings, coreBridgeService } = pmRoom();
    await coreBridgeService.kvSet("settings:v1", v1);
    const read = await settings.getCommonSettings();
    expect(read).toEqual({
      roleModels: { planner: model("plan"), coder: model("code"), critic: model("read"), "fixer-strong": model("fix") },
      gitDelivery: expect.objectContaining({ baseBranch: "develop", branchPrefix: "feat/" }),
      allowGreenAutoAdvance: false, buildFixAttempts: 2, reviewFixAttempts: 3, strongFixAttempts: 0, docsLanguage: "en", chatLanguage: "en", technicalTerms: "translate",
    });
    await settings.updateSettings({ roleModels: { coder: null } });
    const stored = await coreBridgeService.kvGet<Record<string, unknown>>("settings:v1");
    expect(stored).toEqual({ ...read, roleModels: { ...read.roleModels, coder: null } });
  });

  it.each([
    ["a budget of v2 wins over the old one, also with none at all", { coderFixAttempts: 3, reviewFixAttempts: 0 }, { reviewFixAttempts: 0 }],
    ["a model of v2 wins over the old one", { roleModels: { coder: model("new"), "code-worker": model("old") } }, { roleModels: { coder: model("new") } }],
    ["the screen writer counts where nobody chose a coder", { roleModels: { "code-worker": null, "frontend-worker": model("front") } }, { roleModels: { coder: model("front") } }],
    ["one unreadable value costs only itself", { buildFixAttempts: "many", reviewFixAttempts: 4, gitDelivery: { baseBranch: 7, prDraft: true } }, { buildFixAttempts: 2, reviewFixAttempts: 4, gitDelivery: { baseBranch: "main", prDraft: true } }],
  ])("%s", async (_name, stored, expected) => {
    const { settings, coreBridgeService } = pmRoom();
    await coreBridgeService.kvSet("settings:v1", stored);
    expect(await settings.getCommonSettings()).toMatchObject(expected);
  });

  it("of a section go on top of the common ones, and keep what a setup marked", async () => {
    const { settings, coreBridgeService } = pmRoom();
    const section = sectionAt("/work/cakes");
    const key = "settings:section:v1:host:/work/cakes";
    await coreBridgeService.kvSet("settings:v1", { roleModels: { "code-worker": model("common"), "code-critic": model("read") } });
    await coreBridgeService.kvSet(key, { isOwn: true, changes: { roleModels: { "code-worker": null }, fixerEscalationAttempts: 2 }, carefulPaths: ["src/pay"] });
    expect(await settings.getSettings(section)).toMatchObject({ roleModels: { coder: null, critic: model("read") }, strongFixAttempts: 2 });
    await settings.updateProjectSettings({ section, isOwn: false, changes: { buildFixAttempts: 5 } });
    expect(await coreBridgeService.kvGet(key)).toEqual({
      isOwn: false, changes: { roleModels: { coder: null }, strongFixAttempts: 2, buildFixAttempts: 5 }, carefulPaths: ["src/pay"],
    });
    expect(await settings.getSettings(section)).toMatchObject({ roleModels: { coder: model("common") }, buildFixAttempts: 2, strongFixAttempts: 1 });
  });
});
