/** What the setup buttons write into the chat. The way itself is in skills/graph-project-setup. */
const SKILL = "по навыку graph-project-setup";

/** A project of BB may hold several repositories, so the text names the one the button was pressed for. The owner sees it before it is sent. */
export const inFolder = (prompt: string, folder: string | null): string => folder === null ? prompt : prompt + "\n\nПапка проекта: " + folder;

export const PROJECT_CONNECT_PROMPT =
  `Подключи этот проект к Graph Orchestrator ${SKILL}. Я не программист: изучи проект сам и спрашивай карточками с понятными вариантами. ` +
  "Скажи, как ты понял программу, спроси, где ошибка обойдётся дороже всего, и помоги выбрать, как разложить код: у каждого варианта объясни, что он значит в моём проекте. " +
  "Потом покажи одну сводку простыми словами. " +
  "Согласие спроси такой же карточкой и до моего ответа ничего не записывай.";

export const PROJECT_AUDIT_PROMPT =
  `Проверь настройку этого проекта в Graph Orchestrator ${SKILL}. Скажи простыми словами, что устарело, чего не хватает ` +
  "и сколько мест в коде не подходит под выбранную схему. Что исправлять, спроси карточкой с вариантами и до ответа ничего не меняй.";

export const PROJECT_ALIGN_PROMPT =
  `Помоги привести старый код этого проекта к выбранной схеме ${SKILL}. Предложи не больше трёх частей кода, с которых стоит начать, ` +
  "и скажи про каждую: что станет проще и что может сломаться. Дай мне выбрать на карточке и начинай только с выбранной.";
