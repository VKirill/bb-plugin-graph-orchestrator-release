import { describe, expect, it, vi } from "vitest";
import { composerPrefsSchema, type ComposerPrefs } from "@/src/contracts/pm-schemas";
import { buildDialogModeInstructions } from "@/src/modules/pm-room";
import "@/src/modules/memory-hub/server";
import {
  createSettingsService,
  DEFAULT_ORCHESTRATOR_SETTINGS,
  parseResilientComposerPrefs,
  parseResilientOrchestratorSettings,
} from "@/src/modules/pm-room/server";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";

const BASE_PREFS: ComposerPrefs = {
  participationMode: "pm-and-graph",
  routeOverride: "auto",
  qualityLoopMode: "blockers-only",
  appetitePreset: "medium",
};

describe("v0.4.0 composable cockpit prompt builder", () => {
  const combinations = [
    { grillMeEnabled: false, ideasEnabled: false },
    { grillMeEnabled: true, ideasEnabled: false },
    { grillMeEnabled: false, ideasEnabled: true },
    { grillMeEnabled: true, ideasEnabled: true },
  ] as const;

  for (const combination of combinations) {
    it(
      "composes grillMe=" + String(combination.grillMeEnabled) + " and ideas=" + String(combination.ideasEnabled),
      () => {
        const instructions = buildDialogModeInstructions({
          ...BASE_PREFS,
          dialogMode: "standard",
          ...combination,
        });

        expect(instructions).toContain("grillMe=" + String(combination.grillMeEnabled));
        expect(instructions).toContain("ideas=" + String(combination.ideasEnabled));
        expect(instructions).toContain("on a card of AskUserQuestion");
        expect(instructions).toContain("workType: backend | frontend-design | content-post | marketing-ads | research-docs");
        expect(instructions).toContain("graph_orchestrator_handoff_start");

        if (combination.grillMeEnabled) {
          expect(instructions).toContain("Grill-Me layer is ON");
          expect(instructions).toContain("1-2 high-leverage questions");
        } else {
          expect(instructions).not.toContain("Grill-Me layer is ON");
        }

        if (combination.ideasEnabled) {
          expect(instructions).toContain("Ideas layer is ON");
          expect(instructions).toContain("graph_orchestrator_pm_save_idea");
          expect(instructions).toContain("IDEAS.md");
        } else {
          expect(instructions).not.toContain("Ideas layer is ON");
        }

        if (combination.grillMeEnabled && combination.ideasEnabled) {
          expect(instructions).toContain("both ON simultaneously");
          expect(instructions).toContain("composable, not mutually exclusive");
        }
      },
    );
  }

  it("keeps roadmap guidance composable with both checkbox modes", () => {
    const instructions = buildDialogModeInstructions({
      ...BASE_PREFS,
      dialogMode: "roadmap",
      grillMeEnabled: true,
      ideasEnabled: true,
    });

    expect(instructions).toContain("Roadmap mode is ON");
    expect(instructions).toContain("ROADMAP.md");
    expect(instructions).toContain("next milestone");
    expect(instructions).toContain("Grill-Me layer is ON");
    expect(instructions).toContain("Ideas layer is ON");
    expect(instructions).toContain("both ON simultaneously");
  });

  it("keeps legacy grill-me and brainstorm dialog aliases active", () => {
    const grillInstructions = buildDialogModeInstructions({
      ...BASE_PREFS,
      dialogMode: "grill-me",
    });
    const brainstormInstructions = buildDialogModeInstructions({
      ...BASE_PREFS,
      dialogMode: "brainstorm",
    });

    expect(grillInstructions).toContain("grillMe=true");
    expect(grillInstructions).toContain("Grill-Me layer is ON");
    expect(brainstormInstructions).toContain("ideas=true");
    expect(brainstormInstructions).toContain("Ideas layer is ON");
  });

  it("lets plain-chat dominate stored checkbox modes while the master switch is off", () => {
    const instructions = buildDialogModeInstructions({
      ...BASE_PREFS,
      participationMode: "plain-chat",
      dialogMode: "standard",
      grillMeEnabled: true,
      ideasEnabled: true,
    });

    expect(instructions).toContain("plain-chat is active");
    expect(instructions).toContain("grillMe=false");
    expect(instructions).toContain("ideas=false");
    expect(instructions).not.toContain("Grill-Me layer is ON");
    expect(instructions).not.toContain("Ideas layer is ON");
  });

  it("explains the normal default mode and specialty routing in operator language", () => {
    const instructions = buildDialogModeInstructions({
      ...BASE_PREFS,
      dialogMode: "standard",
      grillMeEnabled: false,
      ideasEnabled: false,
    });

    expect(instructions).toContain("Default pm-and-graph mode");
    expect(instructions).toContain("chat naturally");
    expect(instructions).toContain("route tiny edits to fix");
    expect(instructions).toContain("route posts/copy to content-post");
    expect(instructions).toContain("plain, non-technical language");
    expect(instructions).toContain("on a card of AskUserQuestion");
  });
});

describe("v0.4.0 resilient composer preference storage", () => {
  it("preserves legacy 4-field prefs while schema defaults expose the new booleans", () => {
    const legacyPrefs = {
      participationMode: "pm-and-graph",
      routeOverride: "auto",
      qualityLoopMode: "blockers-only",
      appetitePreset: "medium",
    } as const;

    expect(parseResilientComposerPrefs(legacyPrefs)).toEqual(legacyPrefs);
    expect(parseResilientComposerPrefs(legacyPrefs).grillMeEnabled ?? false).toBe(false);
    expect(parseResilientComposerPrefs(legacyPrefs).ideasEnabled ?? false).toBe(false);
    expect(composerPrefsSchema.parse(legacyPrefs)).toMatchObject({
      dialogMode: "standard",
      grillMeEnabled: false,
      ideasEnabled: false,
    });
  });

  it("preserves legacy 5-field prefs and parses explicit checkbox values", () => {
    const legacyPrefs = {
      participationMode: "pm-and-graph",
      routeOverride: "auto",
      qualityLoopMode: "blockers-only",
      appetitePreset: "medium",
      dialogMode: "brainstorm",
    } as const;

    expect(parseResilientComposerPrefs(legacyPrefs)).toEqual(legacyPrefs);
    expect(parseResilientComposerPrefs({
      ...legacyPrefs,
      grillMeEnabled: true,
      ideasEnabled: true,
    })).toMatchObject({
      dialogMode: "brainstorm",
      grillMeEnabled: true,
      ideasEnabled: true,
    });
  });
});

describe("v0.4.0 specialty model matrix", () => {
  it("contains all 17 specialty role slots (including 3-ray researchers) and the AI detector env binding", () => {
    const expectedRoles = [
      "pm-readonly",
      "research-arch",
      "research-patterns",
      "research-deps",
      "spec-architect",
      "plan-critic",
      "code-worker",
      "frontend-worker",
      "content-writer",
      "content-editor",
      "marketing-strategist",
      "fixer",
      "fixer-strong",
      "spec-critic",
      "code-critic",
      "security-critic",
      "visual-critic",
    ];

    expect(Object.keys(DEFAULT_ORCHESTRATOR_SETTINGS.roleModels).sort()).toEqual([...expectedRoles].sort());
    expect(Object.keys(DEFAULT_ORCHESTRATOR_SETTINGS.roleModels)).toHaveLength(17);
    expect(DEFAULT_ORCHESTRATOR_SETTINGS.envCatalogBindings).toContain("AI_DETECT_API_KEY");
  });

  it("upgrades stored legacy role maps with the new null specialty slots", () => {
    const parsed = parseResilientOrchestratorSettings({
      ...DEFAULT_ORCHESTRATOR_SETTINGS,
      roleModels: {
        "code-worker": {
          providerId: "openai",
          model: "gpt-5.2-codex",
          reasoningLevel: "high",
        },
      },
    });

    expect(parsed.roleModels["code-worker"]).toEqual({
      providerId: "openai",
      model: "gpt-5.2-codex",
      reasoningLevel: "high",
    });
    expect(parsed.roleModels["frontend-worker"]).toBeNull();
    expect(parsed.roleModels["content-writer"]).toBeNull();
    expect(parsed.roleModels["content-editor"]).toBeNull();
    expect(parsed.roleModels["marketing-strategist"]).toBeNull();
    expect(parsed.roleModels["research-arch"]).toBeNull();
    expect(parsed.roleModels["research-patterns"]).toBeNull();
    expect(parsed.roleModels["research-deps"]).toBeNull();
    expect(Object.keys(parsed.roleModels)).toHaveLength(17);
  });

  it("broadcasts settings.updated globally when role models change", async () => {
    let stored: unknown = undefined;
    const publishRealtime = vi.fn();
    const settingsService = createSettingsService({
      settingsKvRepo: {
        async readRawSettings() {
          return stored;
        },
        async writeSettings(next) {
          stored = next;
        },
        readRawProjectSettings: async () => undefined,
        readRawSectionSettings: async () => undefined,
        readAllSectionSettings: async () => new Map(), readAllProjectSettings: async () => new Map(), readAllComposerPrefs: async () => new Map(), deleteComposerPrefs: async () => undefined,
        writeSectionSettings: async () => undefined,
        async readRawComposerPrefs() {
          return { own: false, value: undefined };
        },
        async writeComposerPrefs() {
          // no-op
        },
      },
      coreBridgeService: {
        publishRealtime,
        probeEnvCatalogKeys: vi.fn(async () => ({})),
      } as unknown as CoreBridgeService,
    });

    const updated = await settingsService.updateSettings({
      ...DEFAULT_ORCHESTRATOR_SETTINGS,
      roleModels: {
        ...DEFAULT_ORCHESTRATOR_SETTINGS.roleModels,
        "frontend-worker": {
          providerId: "codex",
          model: "gpt-6.3-astra",
          reasoningLevel: "high",
        },
      },
    });

    expect(updated.roleModels["frontend-worker"]).toEqual({
      providerId: "codex",
      model: "gpt-6.3-astra",
      reasoningLevel: "high",
    });
    expect(publishRealtime).toHaveBeenCalledWith("graph-orchestrator", {
      type: "settings.updated",
      changedFields: ["roleModels"],
    });
  });
});
