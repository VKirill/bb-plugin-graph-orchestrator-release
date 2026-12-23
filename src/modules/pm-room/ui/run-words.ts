/** The Russian words for runs. Every screen takes them from here, so one thing has one name everywhere. */
import type { HandoffPipelineRecord, HandoffPipelineStatus, HandoffRouteKind, HandoffStage, HandoffWorkType } from "@/src/contracts/handoff-schemas";

export const STAGE_WORDS: Record<HandoffStage, string> = {
  research_fanout: "Исследование",
  spec_architect: "Архитектура и план",
  plan_critic: "Проверка плана",
  tdd_lock: "Тест до правок",
  wave_exec: "Выполнение",
  stage0_verify: "Проверка сборки",
  review_fanout: "Ревью",
  fixer: "Исправление замечаний",
  recovery_architect: "Спасатель-архитектор",
  merge_judge: "Решение о слиянии",
  content_draft: "Черновик текста",
  content_voice_review: "Проверка голоса",
  content_ai_detect: "Фильтр текста",
  content_revise: "Редактура текста",
  done: "Готово",
  failed: "Ошибка",
};

export const STATUS_WORDS: Record<HandoffPipelineStatus, string> = {
  running: "Работает",
  awaiting_human: "Ждёт решения",
  paused: "Пауза",
  completed: "Готово",
  failed: "Ошибка",
  closed: "Закрыта",
};

export const ROUTE_WORDS: Record<HandoffRouteKind, string> = {
  feature: "Функция",
  fix: "Исправление",
  docs: "Документы",
  research: "Исследование",
};

export const WORK_TYPE_WORDS: Record<HandoffWorkType, string> = {
  backend: "Сервер",
  "frontend-design": "Дизайн и экраны",
  "content-post": "Пост или текст",
  "marketing-ads": "Маркетинг",
  "research-docs": "Исследование",
};

/** For every screen of the common settings: a project with settings of its own still follows them in all it has not set itself. */
export const WHERE_OWN_SETTINGS_STAY = "Там, где включены свои настройки, останутся только значения с отметкой «своё».";

/** What a list says about a run. "Готово" alone would hide that the owner still has to release it. */
export const stateWordsOf = (run: Pick<HandoffPipelineRecord, "status" | "pullRequest">): string =>
  run.status === "completed" && run.pullRequest?.releasedAt === null ? "Готово, осталось выложить" : STATUS_WORDS[run.status];

const plurals = new Intl.PluralRules("ru");

/** plural(3, "задача", "задачи", "задач") is "3 задачи". */
export function plural(count: number, one: string, few: string, many: string): string {
  const form = plurals.select(count);
  return String(count) + " " + (form === "one" ? one : form === "few" ? few : many);
}

/**
 * What a refusal means for the owner. The answer of the server is English and partly written for agents; where it also
 * holds facts the owner needs, such as file names, it follows as `details`.
 */
const REFUSAL_WORDS: Record<string, { text: string; details?: true }> = {
  // An action on a run.
  run_moved_on: { text: "Пока вы решали, работа ушла дальше. Посмотрите, что она спрашивает сейчас." },
  another_question: { text: "Есть ещё один вопрос. Прочитайте его и решите снова." },
  pipeline_ended: { text: "Эта работа уже закончена." },
  working_copy_removed: { text: "Рабочей копии этого запуска уже нет, но его правки сохранены в отдельной ветке. Начните новый запуск.", details: true },
  advance_not_available: { text: "Отсюда так продолжить нельзя: этап не закончен или работа уже запустила столько агентов, сколько ей можно." },
  unchecked_edits: { text: "После последней проверки в рабочей копии изменились файлы. Отправьте работу на доработку, чтобы их проверили, или отмените эти правки.", details: true },
  working_copy_unavailable: { text: "Рабочая копия не читается, поэтому ничего не сдано.", details: true },
  belongs_to_plan: { text: "Эта работа была частью большого плана. Начните эту часть заново на карточке плана." },
  retry_not_available: { text: "Повторять нечего: у этой работы нет незаконченного этапа." },
  pipeline_not_found: { text: "Этой работы больше нет." },
  pipeline_not_running: { text: "Работа уже не идёт. Посмотрите её состояние." },
  pipeline_not_paused: { text: "Работа уже не на паузе. Посмотрите её состояние." },
  pipeline_not_failed: { text: "Работа уже не в ошибке. Посмотрите её состояние." },
  pipeline_not_awaiting_human: { text: "Работа уже не ждёт решения. Посмотрите её состояние." },
  // The release of finished work. GitHub's own words follow only where they name what the agent has to look for.
  nothing_to_release: { text: "Выкладывать нечего: эта работа не ждёт вашего решения." },
  release_changed: { text: "Не выложено: после проверки в эту работу добавили что-то ещё. Попросите агента в чате проверить добавленное." },
  release_closed: { text: "Не выложено: эту работу закрыли на GitHub. Если она ещё нужна, попросите агента в чате вернуть её." },
  release_elsewhere: { text: "Не выложено: на GitHub эту работу добавили не в основную версию проекта. Если она там нужна, попросите агента в чате добавить её." },
  release_other_branch: { text: "Не выложено: на GitHub эту работу направили не в основную версию проекта. Попросите агента в чате исправить это." },
  release_conflict: { text: "Не выложено: пока работа ждала, в проекте изменились те же места. Попросите агента в чате соединить их." },
  release_behind: { text: "Не выложено: проект ушёл вперёд, и сначала работу нужно соединить с ним. Попросите об этом агента в чате." },
  release_checks_failed: { text: "Не выложено: на GitHub не прошли проверки. Попросите агента в чате разобраться.", details: true },
  release_checks_running: { text: "Пока не выложено: проверки на GitHub ещё идут. Нажмите «Выложить» снова через несколько минут." },
  release_blocked: { text: "Не выложено: правила проекта на GitHub это запрещают. Попросите агента в чате узнать, чего не хватает." },
  release_unclear: { text: "Пока не выложено: GitHub ещё считает, можно ли это сделать. Нажмите «Выложить» снова через минуту." },
  release_queued: { text: "GitHub поставил работу в очередь и выложит её сам. Через несколько минут нажмите «Выложить» снова, чтобы это проверить." },
  release_failed: { text: "Не выложено: GitHub отказал. Попросите агента в чате разобраться.", details: true },
  release_unavailable: { text: "Неизвестно, выложена ли работа: компьютер с проектом или GitHub не ответил. Нажмите «Выложить» ещё раз.", details: true },
  // The start of a run.
  start_in_progress: { text: "Эта работа уже запускается." },
  uncommitted_changes: { text: "В папке проекта есть файлы, которые ещё не сохранены в git. Решите, нужны ли они этой работе." },
  source_folder_unknown: { text: "Неизвестно, в какой папке лежит проект. Откройте чат этого проекта и запустите оттуда." },
  source_folder_missing: { text: "Папки проекта нет на этом компьютере.", details: true },
  machine_unknown: { text: "Неизвестно, на каком компьютере лежит проект. Откройте чат этого проекта и запустите оттуда." },
  base_branch_missing: { text: "В настройках проекта указана основная ветка, которой в нём нет. Исправьте её в настройках проекта и запустите ещё раз.", details: true },
  machine_unavailable: { text: "Компьютер с проектом не отвечает. Включите его и запустите ещё раз.", details: true },
  paths_not_found: { text: "В проекте нет файлов, которые названы в задаче.", details: true },
  working_copy_failed: { text: "Не удалось создать отдельную копию проекта. Папка проекта не тронута.", details: true },
  working_copy_not_connected: { text: "BB не подключил отдельную копию проекта. Запустите ещё раз.", details: true },
  start_ref_needs_own_copy: { text: "Начать с другой ветки можно только в отдельной копии проекта." },
  cards_need_changes: { text: "Задачу нужно разделить иначе.", details: true },
  cards_not_for_this_route: { text: "Для такой работы нельзя передать готовые задачи.", details: true },
  costly_place_unclear: { text: "В задаче названо место, где ошибка обойдётся дорого, но не сказано, менять его или только прочитать. Напишите об этом агенту в чате, он запустит работу как надо." },
  // A decision about a lesson.
  proposal_not_found: { text: "Этого предложения больше нет. Обновите список." },
  proposal_already_decided: { text: "Это уже решено. Обновите список." },
  operator_caller_forbidden: { text: "Решать это может только владелец, а запрос пришёл не от него." },
  cards_or_wave_tasks: { text: "Задачи переданы двумя способами сразу.", details: true },
};

export function hasRefusalWords(reasonCode: string): boolean {
  return Object.hasOwn(REFUSAL_WORDS, reasonCode);
}

export function refusalWords(answer: { reasonCode: string; message?: string | undefined }): string {
  const known = hasRefusalWords(answer.reasonCode) ? REFUSAL_WORDS[answer.reasonCode] : undefined;
  if (known === undefined) return "Не получилось. Причина: " + (answer.message ?? answer.reasonCode);
  return known.details && answer.message !== undefined ? known.text + " Подробности: " + answer.message : known.text;
}
