/** What an agreed lesson turns into: a request the owner reads and sends. Nothing is changed without that. */
import type { NightLessonRecord } from "@/src/contracts/night-reviewer-schemas";

/** One case may be chance. A rule costs every agent attention for ever, so it needs a second one. */
const RUNS_BEFORE_A_RULE = 2;

const BUTTONS = { structure: "Исключить ошибку", check: "Добавить проверку", rule: "Предложить правило" } as const;

const TASKS = {
  structure: "Сделай так, чтобы такая ошибка стала невозможной.",
  check: "Добавь автоматическую проверку, которая поймает такую ошибку заранее.",
  rule: "Предложи короткое правило для агентов в AGENTS.md. Сначала покажи мне точный текст и место. Согласие спроси карточкой с вариантами и до ответа файл не меняй.",
} as const;

export interface LessonRequest {
  button: string;
  prompt: string;
}

/** Null while there is nothing to do for this lesson yet. */
export function lessonRequest(lesson: NightLessonRecord): LessonRequest | null {
  const prevention = lesson.prevention ?? null;
  if (prevention === null || (prevention.stage === "rule" && lesson.runCount < RUNS_BEFORE_A_RULE)) return null;
  return {
    button: BUTTONS[prevention.stage],
    prompt: [
      TASKS[prevention.stage],
      "Что случилось: " + lesson.ownerRu,
      ...(lesson.target === "orchestrator" ? ["Ошибся сам Graph Orchestrator, поэтому правка нужна в проекте его плагина."] : []),
      "Сначала проверь по коду, что это ещё не сделано и что ошибку нельзя исключить на более раннем этапе." +
        (prevention.stage === "rule" ? "" : " Потом сделай через Graph Orchestrator."),
      [
        "Подробности для агента:",
        "- Mistake: " + lesson.title,
        "- Cause: " + lesson.cause,
        "- Prevention: " + prevention.how,
        ...(prevention.whyNotEarlier === undefined ? [] : ["- Why not earlier: " + prevention.whyNotEarlier]),
        "- Runs: " + lesson.runIds.slice(-5).join(", "),
      ].join("\n"),
    ].join("\n\n"),
  };
}
