import { describe, expect, it } from "vitest";
import { projectSettingsChangesSchema } from "@/src/contracts/pm-schemas";
import { docsLanguageOfRun, languagePolicy, withChanges } from "@/src/modules/pm-room";
import { DEFAULT_ORCHESTRATOR_SETTINGS as defaults } from "@/src/modules/pm-room/server";
import { driverWithAgents } from "./fixtures/driver";

describe("v2 repair limits in settings", () => {
  it("applies separate buildFixAttempts, reviewFixAttempts, and strongFixAttempts to a started run", async () => {
    const changes = projectSettingsChangesSchema.parse({
      buildFixAttempts: 3,
      reviewFixAttempts: 1,
      strongFixAttempts: 1,
    });
    const settings = withChanges(defaults, changes);
    expect(settings).toMatchObject({ buildFixAttempts: 3, reviewFixAttempts: 1, strongFixAttempts: 1 });

    const env = driverWithAgents({ settings: { getSettings: async () => settings } });
    try {
      await env.start();
      expect(env.run().data.budgets).toEqual({ buildFixAttempts: 3, reviewFixAttempts: 1, strongFixAttempts: 1 });
    } finally {
      env.close();
    }
  });
});

describe("languages", () => {
  it.each([
    ["translate", "everyday words"],
    ["mixed", "in brackets"],
    ["keep", "Keep the usual English"],
  ] as const)("terms: %s", (technicalTerms, words) => {
    expect(languagePolicy({ technicalTerms })).toContain(words);
  });

  it.each([
    ["en", "in English"],
    ["ru", "in Russian"],
    ["auto", "already uses"],
  ] as const)("a run writes its documents as chosen: %s", (docsLanguage, words) => {
    expect(docsLanguageOfRun({ docsLanguage })).toContain(words);
  });
});
