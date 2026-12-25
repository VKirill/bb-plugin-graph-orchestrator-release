import { describe, expect, it } from "vitest";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import {
  createSettingsKvRepo,
  createSettingsService,
  parseResilientOrchestratorSettings,
  SETTINGS_KV_KEY,
} from "@/src/modules/pm-room/server";
import { sectionFrom } from "@/src/shared/sections";

describe("v2 settings migration and tolerant v1 KV compatibility", () => {
  it("hydrates retired v1 keys, role aliases, and legacy budgets without failing", () => {
    const hydrated = parseResilientOrchestratorSettings({
      // Retired v1 keys that must be ignored cleanly
      nightlyDistillerEnabled: true,
      nightReviewerModel: "claude-opus-5-6",
      shadowDecisionsEnabled: true,
      repowiseUrl: "http://10.8.0.2:7339",
      gitnexusUrl: "http://10.8.0.2:7340",
      slopFreeZones: ["src/core"],
      parallelResearchEnabled: true,
      // Legacy budgets translated into reviewFixAttempts / strongFixAttempts (buildFixAttempts stays default 2)
      coderFixAttempts: 1,
      fixerEscalationAttempts: 0,
      // Legacy role names mapped to v2 roles
      roleModels: {
        "spec-architect": { providerId: "claude-code", model: "claude-opus-5-6", reasoningLevel: "high" },
        "code-worker": { providerId: "google", model: "gemini-4-hydrogen", reasoningLevel: "medium" },
        "code-critic": { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "medium" },
        fixer: { providerId: "claude-code", model: "claude-sonnet-4-6", reasoningLevel: "high" },
        "content-writer": { providerId: "codex", model: "gpt-5", reasoningLevel: "low" },
      },
    });

    expect(hydrated.buildFixAttempts).toBe(2);
    expect(hydrated.reviewFixAttempts).toBe(1);
    expect(hydrated.strongFixAttempts).toBe(0);
    expect(hydrated.roleModels.planner?.model).toBe("claude-opus-5-6");
    expect(hydrated.roleModels.coder?.model).toBe("gemini-4-hydrogen");
    expect(hydrated.roleModels.critic?.model).toBe("gpt-6.3-astra");
    expect(hydrated.roleModels["fixer-strong"]?.model).toBe("claude-sonnet-4-6");
  });

  it("lets explicit v2 fields override translated legacy fields and preserves carefulPaths and isOwn on section round-trip", async () => {
    const kv = new Map<string, unknown>([
      [
        SETTINGS_KV_KEY,
        {
          coderFixAttempts: 0,
          reviewFixAttempts: 1,
          buildFixAttempts: 3,
          nightlyDistillerEnabled: false,
        },
      ],
      [
        "settings:project:v1:proj-1",
        {
          isOwn: true,
          changes: {
            allowGreenAutoAdvance: false,
            coderFixAttempts: 1,
            roleModels: {
              "code-worker": { providerId: "google", model: "gemini-4-hydrogen", reasoningLevel: "medium" },
            },
          },
          carefulPaths: ["src/payments/", "migrations/"],
        },
      ],
    ]);

    const coreBridgeService = {
      kvGet: async (key: string) => kv.get(key) ?? null,
      kvSet: async (key: string, value: unknown) => {
        kv.set(key, value);
      },
      kvDelete: async (key: string) => {
        kv.delete(key);
      },
      kvList: async (prefix: string) => [...kv.keys()].filter((k) => k.startsWith(prefix)),
      publishRealtime: () => undefined,
      chatSettingsChanged: () => undefined,
      chatForgotten: () => undefined,
    } as unknown as CoreBridgeService;

    const settingsKvRepo = createSettingsKvRepo({ coreBridgeService });
    const service = createSettingsService({ settingsKvRepo, coreBridgeService });

    const common = await service.getCommonSettings();
    expect(common.buildFixAttempts).toBe(3);
    expect(common.reviewFixAttempts).toBe(1);

    const section = sectionFrom("proj-1", "host-1", { folder: "/work/proj-1", top: "/work/proj-1" });
    const before = await service.getProjectSettings(section);
    expect(before.isOwn).toBe(true);
    expect(before.carefulPaths).toEqual(["src/payments/", "migrations/"]);
    expect(before.changes.roleModels?.coder?.model).toBe("gemini-4-hydrogen");

    const updated = await service.updateProjectSettings({
      section: section as never,
      changes: { buildFixAttempts: 4 },
    });
    expect(updated.isOwn).toBe(true);
    expect(updated.carefulPaths).toEqual(["src/payments/", "migrations/"]);
    expect(updated.settings.buildFixAttempts).toBe(4);
    expect((await service.getSettings(section)).allowGreenAutoAdvance).toBe(false);
    expect(updated.settings.roleModels.coder?.model).toBe("gemini-4-hydrogen");
  });

  it("verify-v2-explicit-null-role-precedence: keeps explicit v2 role null instead of falling back to legacy v1 role binding", async () => {
    const hydrated = parseResilientOrchestratorSettings({
      roleModels: {
        coder: null,
        "code-worker": { providerId: "google", model: "gemini-4-hydrogen", reasoningLevel: "medium" },
        planner: null,
        "spec-architect": { providerId: "claude-code", model: "claude-opus-5-6", reasoningLevel: "high" },
        critic: { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "medium" },
        "code-critic": { providerId: "claude-code", model: "claude-sonnet-4-6", reasoningLevel: "high" },
      },
    });

    expect(hydrated.roleModels.coder).toBeNull();
    expect(hydrated.roleModels.planner).toBeNull();
    expect(hydrated.roleModels.critic?.model).toBe("gpt-6.3-astra");

    const kv = new Map<string, unknown>([
      [
        SETTINGS_KV_KEY,
        {
          roleModels: {
            coder: { providerId: "google", model: "gemini-4-hydrogen", reasoningLevel: "medium" },
          },
        },
      ],
      [
        "settings:project:v1:proj-explicit-null",
        {
          isOwn: true,
          changes: {
            roleModels: {
              coder: null,
              "code-worker": { providerId: "google", model: "gemini-4-hydrogen", reasoningLevel: "medium" },
            },
          },
          carefulPaths: [],
        },
      ],
    ]);

    const coreBridgeService = {
      kvGet: async (key: string) => kv.get(key) ?? null,
      kvSet: async (key: string, value: unknown) => {
        kv.set(key, value);
      },
      kvDelete: async (key: string) => {
        kv.delete(key);
      },
      kvList: async (prefix: string) => [...kv.keys()].filter((k) => k.startsWith(prefix)),
      publishRealtime: () => undefined,
      chatSettingsChanged: () => undefined,
      chatForgotten: () => undefined,
    } as unknown as CoreBridgeService;

    const settingsKvRepo = createSettingsKvRepo({ coreBridgeService });
    const service = createSettingsService({ settingsKvRepo, coreBridgeService });
    const section = sectionFrom("proj-explicit-null", "host-1", { folder: "/work/null", top: "/work/null" });
    const effective = await service.getSettings(section);
    expect(effective.roleModels.coder).toBeNull();
  });
});
