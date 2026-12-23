import { describe, expect, it } from "vitest";
import { projectSettingsChangesSchema } from "@/src/contracts/pm-schemas";
import {
  buildDialogModeInstructions, docsLanguageOfRun, fixRoundsOf, languagePolicy, MOST_FIX_ROUNDS, SETTINGS_OF, settingsOfFixRounds, thoroughnessOf, withChanges,
} from "@/src/modules/pm-room";
import { resolveFixTierBudget } from "@/src/modules/execution-pool";
import { driverWithAgents } from "./fixtures/driver";
import { DEFAULT_COMPOSER_PREFS, DEFAULT_ORCHESTRATOR_SETTINGS as defaults } from "@/src/modules/pm-room/server";

describe("how thorough the work is", () => {
  it("starts at the usual", () => expect(thoroughnessOf(defaults)).toBe("normal"));

  it.each(["quick", "normal", "strict"] as const)("%s is read back from what it sets, and any project may set it for itself", (wanted) => {
    const changes = projectSettingsChangesSchema.parse(SETTINGS_OF[wanted]);
    for (const before of Object.values(SETTINGS_OF)) expect(thoroughnessOf(withChanges(withChanges(defaults, before), changes))).toBe(wanted);
  });

  it.each([[1, 1], [2, 2], [5, 5], [0, 1], [99, MOST_FIX_ROUNDS]])("asked for %i rounds of repairs, a run makes %i", async (wanted, rounds) => {
    const settings = withChanges(defaults, projectSettingsChangesSchema.parse(settingsOfFixRounds(wanted)));
    expect(fixRoundsOf(settings)).toBe(rounds);
    // What counts is what the run does with it: two other settings of that name once changed nothing.
    const env = driverWithAgents({ getSettings: async () => settings });
    await env.start();
    expect(env.pipeline().maxFixRounds).toBe(rounds);
    env.close();
  });

  it.each([[0, 0, 0, "quick"], [1, 0, 1, "quick"], [0, 1, 1, "quick"], [3, 1, 4, "normal"]] as const)(
    "%i attempts of the author and %i of another agent, as 1.21.1 let them be set, read as what a run does with them", async (coderFixAttempts, fixerEscalationAttempts, rounds, word) => {
      const settings = withChanges(defaults, { coderFixAttempts, fixerEscalationAttempts });
      expect([fixRoundsOf(settings), thoroughnessOf(settings)]).toEqual([rounds, word]);
      const env = driverWithAgents({ getSettings: async () => settings });
      await env.start();
      expect(resolveFixTierBudget(env.pipeline()).totalBudget).toBe(rounds);
      env.close();
    });
});

describe("languages", () => {
  it.each([
    ["translate", "everyday words"], ["mixed", "in brackets"], ["keep", "Keep the usual English"],
  ] as const)("terms: %s", (technicalTerms, words) => {
    expect(languagePolicy({ technicalTerms })).toContain(words);
    expect(buildDialogModeInstructions(DEFAULT_COMPOSER_PREFS, { technicalTerms })).toContain(words);
  });

  it.each([["en", "in English"], ["ru", "in Russian"], ["auto", "already uses"]] as const)("a run writes its documents as chosen: %s", (docsLanguage, words) => {
    expect(docsLanguageOfRun({ docsLanguage })).toContain(words);
  });

  it("the chat is not told how thorough to be: it would pass that on and overrule what the project has chosen", () => {
    expect(buildDialogModeInstructions(DEFAULT_COMPOSER_PREFS)).not.toContain("qualityLoop");
  });
});
