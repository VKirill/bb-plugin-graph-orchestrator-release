/** Asks Gemini Decision: it writes no text, it picks one of the given answers and says how sure it is. */
import { decisionAnswersSchema, type DecisionAnswers, type DecisionQuestion } from "../../models/shadow-decisions";

const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/decisions";
const MODEL = "gemini-decision-2";
/** For the key and the answer together: a run would go on with today's rules after that. */
const ANSWER_TIMEOUT_MS = 3000;

export type DecisionResult = { ok: true; answers: DecisionAnswers } | { ok: false; error: string };

export interface GeminiDecisionsRepo {
  ask(input: string, questions: Record<string, DecisionQuestion>): Promise<DecisionResult>;
}

export function createGeminiDecisionsRepo(deps: {
  getKey: (signal: AbortSignal) => Promise<string | null>;
  fetchFn?: typeof fetch;
}): GeminiDecisionsRepo {
  const fetchFn = deps.fetchFn ?? fetch;
  return {
    async ask(input, questions) {
      const signal = AbortSignal.timeout(ANSWER_TIMEOUT_MS);
      const key = await deps.getKey(signal).catch(() => null);
      if (signal.aborted) return { ok: false, error: "TimeoutError" };
      if (key === null || key === "") return { ok: false, error: "no key" };
      try {
        const response = await fetchFn(ENDPOINT, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify({ model: MODEL, input, questions }),
          signal,
        });
        // The text of an error may repeat what was sent; the number says enough.
        if (!response.ok) return { ok: false, error: "HTTP " + String(response.status) };
        const parsed = decisionAnswersSchema.safeParse(await response.json());
        return parsed.success ? { ok: true, answers: parsed.data.answers } : { ok: false, error: "answer of an unknown shape" };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.name : "unknown error" };
      }
    },
  };
}
