import { describe, expect, it } from "vitest";
import {
  buildDefaultProjectRulesMarkdown,
  buildDialogModeInstructions,
  generateOnboardingArtifacts,
} from "@/src/modules/pm-room";
import "@/src/modules/memory-hub/server";
import { parseResilientOrchestratorSettings } from "@/src/modules/pm-room/server";

describe("v1.1.1 language policy (English system docs / Russian chat) and AIF-grade onboarding", () => {
  it("defaults docsLanguage to English and chatLanguage to Russian and injects language policy into PM instructions", () => {
    const defaults = parseResilientOrchestratorSettings({});
    expect(defaults.docsLanguage).toBe("en");
    expect(defaults.chatLanguage).toBe("ru");

    const instructions = buildDialogModeInstructions(
      {
        participationMode: "pm-and-graph",
        routeOverride: "auto",
        qualityLoopMode: "blockers-only",
        appetitePreset: "medium",
      },
      { docsLanguage: "en", chatLanguage: "ru" },
    );
    expect(instructions).toContain("strictly in concise English");
    expect(instructions).toContain("Never create or change AGENTS.md without the owner's yes");
    expect(instructions).toContain("plain Russian");
  });

  it("leads to the description of AI Factory, or names the declared commands when there is none, and cuts no excerpt inside a word", () => {
    const longDescription = [
      "# Project: FeedGen",
      "",
      "## Overview",
      "",
      "FeedGen turns product feeds into banner images and exportable XML.",
      "",
      "## Core Features",
      ...Array.from({ length: 40 }, (_, i) => `- **Feature ${i + 1}** — detailed description line for feature number ${i + 1}.`),
    ].join("\n");

    const aiFactoryArch = [
      "# Architecture: Structured Modules",
      "",
      "## Overview",
      "",
      "Structured Modules — Technical Layers fits this codebase.",
    ].join("\n");

    const setUp = (described: string | null) => generateOnboardingArtifacts({
      projectId: "proj_feedgen_test",
      productTitle: "FeedGen",
      primaryGoal: "Grow recurring revenue via reliable feed-to-banner generation",
      mode: "brownfield",
      importAiFactory: true,
      aiFactoryDescriptionMarkdown: longDescription,
      aiFactoryArchitectureMarkdown: described,
      inspection: {
        canonicalWorkspaceRoot: "/tmp/feedgen",
        section: { folder: "/tmp/feedgen", top: null },
        above: null,
        hasSourceFiles: true,
        hasPackageOrBuildManifest: true,
        detectedStacks: ["next", "typescript", "vitest"],
        entryPoints: ["src/instrumentation.ts"],
        inspectedFileCount: 2,
        astGrepAvailable: false,
        symbols: [],
        productMapMarkdown: null,
        architectureMarkdown: null,
        roadmapMarkdown: null,
        ideasMarkdown: null,
        inFlightMarkdown: null,
        rulesMarkdown: null,
        aiFactoryRules: [],
        forOwner: null,
        architectureRulesText: null,
        hasAgentsFile: false,
        repositoriesInside: [],
        packageJsonRaw: JSON.stringify({
          scripts: {
            dev: "next dev",
            build: "next build",
            lint: "eslint .",
            test: "vitest run",
          },
        }),
        aiFactoryDescriptionMarkdown: longDescription,
        aiFactoryArchitectureMarkdown: described,
        aiFactoryRoadmapMarkdown: null, aiFactoryConfig: null,
        adrFiles: [],
      },
      nowMs: 1_797_845_000_000,
    });
    const artifacts = setUp(aiFactoryArch);

    expect(artifacts.architectureMarkdown).toContain("](../../.ai-factory/ARCHITECTURE.md)");
    const undescribed = setUp(null).architectureMarkdown;
    expect(undescribed).toContain("`npm test` — `vitest run`");
    expect(undescribed).toContain("`npm run build` — `next build`");
    // Excerpt must end on a clean line boundary and point to full source (no mid-word ellipsis).
    expect(artifacts.productMapMarkdown).toContain("_Full source: `.ai-factory/DESCRIPTION.md` (read on demand)._");
    expect(artifacts.productMapMarkdown).not.toMatch(/Feature \d+\*\* — [^\n]*…/);

    const rules = buildDefaultProjectRulesMarkdown({
      productTitle: "FeedGen",
      detectedStacks: ["next", "typescript"],
      noGos: ["No manual production deploys over SSH"],
    });
    expect(rules).toContain("concise English to minimize token spend");
  });
});
