/**
 * What the screens know of a project. Its machine reads files and git for it, which takes a good part of a second, and a
 * screen is opened many times without anything having changed. So the last answer goes out at once, the machine is asked
 * again behind it, and the screens hear of it only when something is different. Agents and writes ask the machine itself.
 */
import type { PmGetProjectPassportInput, PmGetProjectPassportOutput } from "@/src/contracts/pm-schemas";

/** Several screens ask within a moment, and so does whoever was just told that something is different. */
const FRESH_MS = 2_000;
const MOST_KEPT = 60;

/** Events after which an earlier answer would show what the owner has just changed as it was before. */
const CHANGES = new Set(["project-onboarded", "wiki-synced", "setup-step-changed", "project-card-changed", "settings.updated"]);

export interface PassportForScreens {
  get(input: PmGetProjectPassportInput, signal?: AbortSignal): Promise<PmGetProjectPassportOutput>;
  /** Told of every event of this plugin. */
  hear(payload: unknown): void;
}

interface Kept { answer: PmGetProjectPassportOutput; at: number; isBeingRead: boolean }

export function createPassportForScreens(deps: {
  read(input: PmGetProjectPassportInput, signal?: AbortSignal): Promise<PmGetProjectPassportOutput>;
  tellScreens(event: { kind: "project-read-again"; projectId: string }): void;
  nowFn(): number;
}): PassportForScreens {
  const kept = new Map<string, Kept>();
  /** Grows with every change, so an answer that was begun before one is not kept. */
  let changes = 0;

  function keep(key: string, answer: PmGetProjectPassportOutput, begunAt: number): void {
    kept.delete(key);
    // A machine that did not answer may be back the next moment.
    if (begunAt !== changes || !answer.connected) return;
    kept.set(key, { answer, at: deps.nowFn(), isBeingRead: false });
    const [oldest] = kept.keys();
    if (kept.size > MOST_KEPT && oldest !== undefined) kept.delete(oldest);
  }

  async function lookAgain(key: string, input: PmGetProjectPassportInput, known: Kept): Promise<void> {
    const begunAt = changes;
    known.isBeingRead = true;
    try {
      const answer = await deps.read(input);
      keep(key, answer, begunAt);
      if (JSON.stringify(answer) !== JSON.stringify(known.answer)) deps.tellScreens({ kind: "project-read-again", projectId: input.projectId });
    } catch {
      // Whoever asks next reads it themselves and hears why.
      kept.delete(key);
    }
  }

  return {
    async get(input, signal) {
      const key = JSON.stringify(Object.entries(input).sort(([left], [right]) => (left < right ? -1 : 1)));
      const known = kept.get(key);
      if (known === undefined) {
        const begunAt = changes;
        const answer = await deps.read(input, signal);
        // Whoever has gone away cut short what was being read, and the rest looks like a project that lacks it.
        if (signal?.aborted !== true) keep(key, answer, begunAt);
        return answer;
      }
      if (!known.isBeingRead && deps.nowFn() - known.at > FRESH_MS) void lookAgain(key, input, known);
      return known.answer;
    },
    hear(payload) {
      const { kind, type } = (payload ?? {}) as { kind?: unknown; type?: unknown };
      if (![kind, type].some((name) => CHANGES.has(String(name)))) return;
      changes += 1;
      kept.clear();
    },
  };
}
