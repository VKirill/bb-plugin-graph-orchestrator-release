/** What the four v2 roles are called. A role the program knows and this list does not is a compile error. */
import type { ModelRole } from "@/src/contracts/pm-schemas";

export const ROLE_WORDS: Record<ModelRole, { name: string; says: string }> = {
  planner: { name: "План", says: "Делит задачу на 1–3 крупных куска" },
  coder: { name: "Кодер", says: "Пишет код, чинит сборку и замечания первого круга" },
  critic: { name: "Проверяющий", says: "Независимая модель другой компании, ищет реальные баги" },
  "fixer-strong": { name: "Сильный ремонт", says: "Второй круг правок, если замечания остались" },
};
