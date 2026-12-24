/** What the buttons of the screens write into the chat. The way of the setup itself is in skills/graph-project-setup. */
import type { SetupStepId } from "@/src/contracts/pm-schemas";
import type { CardRule } from "@/src/contracts/project-card-schemas";

/** The skill of this plugin, by the name in skills/<name>/SKILL.md. BB offers it to an agent only where the plugin names it. */
export const SETUP_SKILL = "graph-project-setup";

/** How a message calls it. The screens make a pill of it, and BB hands that to every model in the model's own way. */
export const SETUP_SKILL_CALL = "/" + SETUP_SKILL;

export const PROJECT_CONNECT_PROMPT =
  `${SETUP_SKILL_CALL} Подключи этот проект к Graph Orchestrator. Я не программист: изучи проект сам и спрашивай карточками с понятными вариантами. ` +
  "Скажи, как ты понял программу, спроси, где ошибка обойдётся дороже всего, и помоги выбрать, как разложить код: у каждого варианта объясни, что он значит в моём проекте. " +
  "Проверь, что в проекте запускается хотя бы одна автоматическая проверка, без неё подключение не запишется: недостающие команды назови в .orchestrator/checks.json. " +
  "Потом покажи одну сводку простыми словами. " +
  "Согласие спроси такой же карточкой и до моего ответа ничего не записывай.";

export const PROJECT_AUDIT_PROMPT =
  `${SETUP_SKILL_CALL} Проверь настройку этого проекта в Graph Orchestrator. Скажи простыми словами, что устарело, чего не хватает ` +
  "и сколько мест в коде не подходит под выбранную схему. Что исправлять, спроси карточкой с вариантами и до ответа ничего не меняй.";

export const PROJECT_ALIGN_PROMPT =
  `${SETUP_SKILL_CALL} Помоги привести старый код этого проекта к выбранной схеме. Предложи не больше трёх частей кода, с которых стоит начать, ` +
  "и скажи про каждую: что станет проще и что может сломаться. Дай мне выбрать на карточке и начинай только с выбранной.";

/** The button for the next step, wherever a screen has one. The way is in references/next-step.md of the skill. */
export const NEXT_STEP_PROMPT =
  `${SETUP_SKILL_CALL} Посоветуй следующий шаг по плану этого проекта, раздел «Choose the next step». Посмотри план, список идей и работы, которые уже идут. ` +
  "Скажи простыми словами, что это даст и почему именно сейчас, и предложи варианты карточкой. До моего ответа ничего не начинай.";

const oneStep = (what: string): string =>
  `${SETUP_SKILL_CALL} Сделай один шаг настройки этого проекта: ${what} Я не программист, поэтому говори простыми словами. ` +
  "Согласие спроси карточкой и до моего ответа ничего не меняй. Остальные шаги не трогай.";

/** One request for every step of models/setup-steps.ts. */
export const SETUP_STEP_PROMPTS: Record<SetupStepId, string> = {
  known: oneStep("изучи проект, скажи, что это за программа и для кого она, и запиши это для агентов."),
  saved: oneStep("включи историю изменений (git) и сохрани в ней то, что есть сейчас. Сначала проверь, что туда не попадут пароли, ключи и личные данные."),
  layout: oneStep("помоги выбрать, как разложить код, и запиши выбранное. У каждого варианта объясни, что он значит в моём проекте."),
  checks: oneStep("посмотри, какие автоматические проверки подойдут этому проекту, и убедись, что хотя бы одна запускается. Команды, которых нет в файлах проекта, запиши в .orchestrator/checks.json, а если запускать нечего, предложи самые нужные проверки и добавь их отдельной работой."),
  rules: oneStep("сделай так, чтобы программа сама следила за тем, как разложен код. Скажи, сколько мест не подходит уже сейчас."),
  careful: oneStep("найди места, где ошибка обойдётся дороже всего, дай мне выбрать и отметь их, чтобы программа проверяла там правки строже."),
  map: oneStep("составь короткую памятку для агентов, файл AGENTS.md: что где лежит и чего нельзя делать."),
  server: oneStep("сохрани основную версию проекта на GitHub, в закрытом хранилище, которое видно только мне. Сначала проверь, что в истории изменений нет паролей и ключей."),
};

export const CARD_SEARCH_PROMPT =
  "Поищи в этом проекте его публичные адреса (сайт, боты, каналы, админка) и правила для агентов: в заметках, документах и AGENTS.md. " +
  "Найденное занеси на карточку проекта инструментом graph_orchestrator_pm_card. Дату правила возьми из истории git: день, когда оно появилось в файле. " +
  "Пароли и ключи не заноси, файлы не меняй. Потом скажи простыми словами, что нашлось.";

/** A rule that was taken back binds nobody, but the next agent may read it in a file and write it down again. */
export const cleanupPrompt = ({ text, detail, origin: { file } }: Pick<CardRule, "text" | "detail" | "origin">): string =>
  `Правило «${text}» больше не действует. Найди его в заметках и документах этого проекта, в том числе сказанное другими словами, и убери оттуда. ` +
  (detail === null ? "" : `Для агентов оно записано так: «${detail}». `) + (file === null ? "" : `Одно из мест: ${file}. `) +
  "Код не меняй. Потом покажи, что изменилось.";

/** Ends every request to begin something of the list of the project. */
export const ASK_FIRST = " Сначала скажи простыми словами, что получится, и спроси, если чего-то не хватает.";

const NEEDS_ORCHESTRATOR = [
  PROJECT_CONNECT_PROMPT, PROJECT_AUDIT_PROMPT, PROJECT_ALIGN_PROMPT, NEXT_STEP_PROMPT, CARD_SEARCH_PROMPT, ASK_FIRST, ...Object.values(SETUP_STEP_PROMPTS),
];

/**
 * Whether a message holds the text of a button that cannot be carried out without the tools of the orchestrator. Only a
 * whole text counts: whoever writes about the orchestrator has not asked for it. Clearing the files needs no tool of it.
 */
export const asksForOrchestrator = (message: string): boolean => NEEDS_ORCHESTRATOR.some((request) => message.includes(request));
