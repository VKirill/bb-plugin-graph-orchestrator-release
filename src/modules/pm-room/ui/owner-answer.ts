/** What the owner types as an answer to a run that waits. It belongs to the question it was typed under, not to the run alone. */
import { z } from "zod";
import { handoffPauseOrResumeInputSchema, type HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import { keepDrafts } from "@/src/shared/kept-drafts";

const answerSchema = handoffPauseOrResumeInputSchema.shape.answer.unwrap();

const answerDraftSchema = z.strictObject({
  text: z.string(),
  /** From `questionOf`. */
  question: z.string(),
  /** The words of that question. Null when the run stopped without any. */
  asked: z.string().nullable(),
});
export type AnswerDraft = z.infer<typeof answerDraftSchema>;

/** By run. It goes once the hub has taken the text. */
export const answerDrafts = keepDrafts<AnswerDraft>({
  blank: { text: "", question: "", asked: null }, session: { prefix: "graph-orchestrator:answer:", schema: answerDraftSchema },
});

/**
 * Tells one stop of a run from another. An agent may ask the same words again, so the answers so far count too.
 * `updatedAt` would not do: it changes while the question stays.
 */
export function questionOf(
  { stage, ownerNeed, fixRound, closingRound, ownerAnswers }: Pick<HandoffPipelineRecord, "stage" | "ownerNeed" | "fixRound" | "closingRound" | "ownerAnswers">,
): string {
  return JSON.stringify([stage, ownerNeed ?? null, fixRound, closingRound ?? 0, (ownerAnswers ?? []).length]);
}

/** Said before anything is sent: a text is never cut on its way to an agent. */
export function answerProblem(text: string): string | null {
  return text.trim() === "" || answerSchema.safeParse(text).success
    ? null : "Ответ слишком длинный: можно не больше " + String(answerSchema.maxLength) + " знаков, а сейчас " + String(text.trim().length) + ".";
}
