/** Russian labels for v2 runs. Every screen takes its words from here. */
import type { V2RunRecord, V2RunStage, V2RunStatus, V2StopReason } from "@/src/contracts/v2-schemas";

export const STAGE_WORDS: Record<V2RunStage, string> = {
  plan_slices: "План",
  code_slices: "Код и тесты",
  stage0_verify: "Проверка сборки",
  review_change: "Проверка",
  deliver_run: "Доставка",
};

export const STATUS_WORDS: Record<V2RunStatus, string> = {
  running: "Работает",
  awaiting_human: "Ждёт решения",
  paused: "Пауза",
  completed: "Готово",
  failed: "Ошибка",
  closed: "Закрыта",
};

export const STOP_REASON_WORDS: Record<V2StopReason, string> = {
  plan_invalid: "План не прошёл проверку",
  stage0_failed: "Сборка или тесты не прошли",
  review_limit: "Достигнут лимит кругов проверки",
  review_unavailable: "Независимый проверяющий недоступен",
  owner_needed: "Нужен ваш ответ",
  agent_failed: "Агент завершился с ошибкой",
  workspace_failed: "Ошибка рабочей копии",
  delivery_failed: "Не удалось доставить изменения",
  delivery_approval: "Разрешить доставку изменений?",
};

export const WHERE_OWN_SETTINGS_STAY = "Там, где включены свои настройки, останутся только значения с отметкой «своё».";

export const waitsForRelease = (run: Pick<V2RunRecord, "status" | "delivery">): boolean =>
  run.status === "completed" && run.delivery?.pullRequest?.releasedAt === null;

export const stateWordsOf = (run: Pick<V2RunRecord, "status" | "delivery">): string =>
  waitsForRelease(run) ? "Готово, осталось выложить" : STATUS_WORDS[run.status];

const plurals = new Intl.PluralRules("ru");

export function plural(count: number, one: string, few: string, many: string): string {
  const form = plurals.select(count);
  return String(count) + " " + (form === "one" ? one : form === "few" ? few : many);
}

const REFUSAL_WORDS: Record<string, { text: string; details?: true }> = {
  run_not_found: { text: "Этой работы больше нет." },
  run_moved_on: { text: "Пока вы решали, работа ушла дальше. Посмотрите, что она спрашивает сейчас." },
  run_ended: { text: "Эта работа уже закончена." },
  run_not_running: { text: "Работа уже не идёт." },
  run_not_paused: { text: "Работа уже не на паузе." },
  run_not_awaiting_human: { text: "Работа уже не ждёт решения." },
  owner_gate_blocked: { text: "Нужен ответ владельца в чате или нажатие кнопки." },
  operator_caller_forbidden: { text: "Решать это может только владелец." },
  uncommitted_changes: { text: "В папке проекта есть несохранённые файлы.", details: true },
  source_folder_unknown: { text: "Неизвестно, в какой папке лежит проект." },
  source_folder_missing: { text: "Папки проекта нет на этом компьютере.", details: true },
  machine_unknown: { text: "Неизвестно, на каком компьютере лежит проект." },
  machine_unavailable: { text: "Компьютер с проектом не отвечает.", details: true },
  working_copy_failed: { text: "Не удалось создать отдельную копию проекта.", details: true },
  nothing_to_release: { text: "Выкладывать нечего: эта работа не ждёт вашего решения." },
  release_failed: { text: "Не удалось выложить на GitHub.", details: true },
};

export function hasRefusalWords(reasonCode: string): boolean {
  return Object.hasOwn(REFUSAL_WORDS, reasonCode);
}

export function refusalWords(answer: { reasonCode: string; message?: string | undefined }): string {
  const known = hasRefusalWords(answer.reasonCode) ? REFUSAL_WORDS[answer.reasonCode] : undefined;
  if (known === undefined) return "Не получилось. Причина: " + (answer.message ?? answer.reasonCode);
  return known.details && answer.message !== undefined ? known.text + " Подробности: " + answer.message : known.text;
}
