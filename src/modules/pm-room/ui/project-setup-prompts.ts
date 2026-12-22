/** What the buttons "connect" and "audit" write into the chat. */
const RULES_FILE_STEP =
  "AGENTS.md сам не создавай и не правь: покажи мне черновик или список правок простыми словами и дождись моего «да».";

export const PROJECT_AUDIT_PROMPT =
  "Проведи аудит этого проекта через Graph Orchestrator: проверь AGENTS.md, .ai-factory/, package.json и структуру кода, исправь устаревшее в .orchestrator/wiki/ на лаконичном английском. " +
  RULES_FILE_STEP + " Затем ответь мне на русском с главным риском и следующим шагом.";

export const PROJECT_CONNECT_PROMPT =
  "Подключи этот проект к Graph Orchestrator. Сначала изучи структуру репозитория, команды сборки и тестов, существующий AGENTS.md и .ai-factory/. Системную документацию (.orchestrator/wiki/*, primaryGoal, noGos, initialMilestones, RULES.md, локальные навыки в .agents/skills/) пиши на лаконичном английском. " +
  RULES_FILE_STEP + " Мне в чат отвечай на русском.";
