/** One word for how much is checked and repaired. It is read from the settings behind it, so the two never disagree. */
import type { OrchestratorSettings, ProjectSettingsChanges } from "@/src/contracts/pm-schemas";

export type Thoroughness = "quick" | "normal" | "strict";
type Repairs = Pick<OrchestratorSettings, "defaultQualityLoopMode" | "coderFixAttempts" | "fixerEscalationAttempts">;

export const MOST_FIX_ROUNDS = 9;

/** How often findings are repaired and read again before somebody else decides: first by the author, then with more thought. 1.21.1 let it be none. */
export function fixRoundsOf({ coderFixAttempts = 1, fixerEscalationAttempts = 1 }: Repairs): number {
  return coderFixAttempts + fixerEscalationAttempts;
}

/** The author knows the code, so an odd round is his. */
export function settingsOfFixRounds(rounds: number): Pick<ProjectSettingsChanges, "coderFixAttempts" | "fixerEscalationAttempts"> {
  const kept = Math.min(MOST_FIX_ROUNDS, Math.max(1, rounds));
  return { coderFixAttempts: Math.ceil(kept / 2), fixerEscalationAttempts: Math.floor(kept / 2) };
}

export function thoroughnessOf(settings: Repairs): Thoroughness {
  if (settings.defaultQualityLoopMode === "zero-bug-hunt") return "strict";
  return fixRoundsOf(settings) <= 1 ? "quick" : "normal";
}

export const SETTINGS_OF: Readonly<Record<Thoroughness, ProjectSettingsChanges>> = {
  quick: { defaultQualityLoopMode: "blockers-only", ...settingsOfFixRounds(1) },
  normal: { defaultQualityLoopMode: "blockers-only", ...settingsOfFixRounds(2) },
  strict: { defaultQualityLoopMode: "zero-bug-hunt", ...settingsOfFixRounds(5) },
};
