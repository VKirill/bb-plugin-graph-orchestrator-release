/** What the roles and their groups are called. A role the program knows and this list does not is a compile error. */
import type { ModelRole, RoleGroup } from "../models/model-choice";

export const GROUP_WORDS: Record<RoleGroup, { name: string; says: string }> = {
  talk: { name: "Разговор и план", says: "Обсуждает задачу с вами, изучает проект и составляет план" },
  code: { name: "Код", says: "Пишет и исправляет" },
  check: { name: "Проверка", says: "Лучше другая компания: она не пропустит чужую ошибку" },
  texts: { name: "Тексты и реклама", says: "Посты, статьи, объявления" },
};

export const ROLE_WORDS: Record<ModelRole, string> = {
  "pm-readonly": "Разговор и идеи",
  "research-arch": "Изучает устройство проекта",
  "research-patterns": "Изучает стиль кода",
  "research-deps": "Изучает связи и риски",
  "spec-architect": "Составляет план",
  "code-worker": "Пишет код программы",
  "frontend-worker": "Делает экраны и дизайн",
  fixer: "Исправляет первым",
  "fixer-strong": "Исправляет сложное",
  "code-critic": "Проверяет код",
  "spec-critic": "Сверяет с заданием",
  "plan-critic": "Проверяет план",
  "security-critic": "Проверяет безопасность",
  "visual-critic": "Проверяет экраны",
  "content-writer": "Пишет тексты",
  "content-editor": "Редактирует тексты",
  "marketing-strategist": "Маркетинг и реклама",
};
