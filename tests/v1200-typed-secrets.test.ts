import { describe, expect, it } from "vitest";
import { redactForProject } from "@/src/shared/redaction";

/** Every line with what is left of it. The second column is missing where the whole line stays. */
const TABLE: ReadonlyArray<readonly [text: string, left?: string]> = [
  // It does not look like a word: a capital inside, a sign, a digit, or Latin letters behind a Russian name.
  ["Логин ivan, пароль: InventedMarker, зайди и проверь цену.", "Логин ivan, пароль: [redacted], зайди и проверь цену."],
  ["password: InventedMarker and the login is ivan", "password: [redacted] and the login is ivan"],
  ["password: invented!marker works", "password: [redacted] works"],
  ["Use password: marker77 and try again.", "Use password: [redacted] and try again."],
  ["Войди с паролем: inventedmarker и нажми кнопку", "Войди с паролем: [redacted] и нажми кнопку"],
  ["пароль — inventedmarker", "пароль — [redacted]"],
  ["пароль:\ninventedmarker\nПотом зайди", "пароль:\n[redacted]\nПотом зайди"],
  ["api key: InventedMarker", "api key: [redacted]"],
  // It looks like a word, so it stays, whether it is one or not. Nobody but a person can tell these from each other.
  ["Use password: sunshine and try again."],
  ["password: sunshine"],
  ["Пароль: солнышко и нажми вход"],
  ["Пароль: скрывать; телефон: показывать"],
  ["Пароль: показывать."],
  ["Пароль — спрятать"],
  ["Восстановление пароля: сломано"],
  ["Токен: сначала проверить срок, потом роль"],
  ["Show password: unchecked"],
  ["Forgot password: redirect, then show confirmation."],
  ["Password: hidden"],
  ["The form says password: required."],
  ["password: see the settings"],
  ["src/a.ts:3 declares password: string; make it a type of its own"],
  // Names of fields, code and files.
  ["password: hashedPassword, token: accessToken"],
  ["token: getToken() is called twice"],
  ["Токен: TELEGRAM_BOT_TOKEN в каталоге"],
  ["password: src/authForm.ts, line twelve"],
  ["Ключ: projectId"],
  ["tokenBudget: unlimited"],
  ['{"tokenBudget": 4096, "scope": "two pages"}'],
  ["Use only the theme tokens: background, border and text."],
  ["OWNER AUTHORIZATION: the owner"],
  ["The skill personal-secretary-tg-call: writes to the calendar."],
  ["passwordless: enabled by default"],
  // The same in the forms of Markdown and YAML. In quotes everything is a value.
  ["**Password:** InventedMarker", "**Password:** [redacted]"],
  ["**Password**: marker77", "**Password**: [redacted]"],
  ["- __Пароль:__ `inventedmarker`", "- __Пароль:__ [redacted]"],
  ["**Password:** `sunshine beach`, login ivan", "**Password:** [redacted], login ivan"],
  ["| Login | ivan |\n| **Password** | InventedMarker |", "| Login | ivan |\n| **Password** | [redacted] |"],
  ["account:\n  password: |\n    InventedMarker\n  login: ivan", "account:\n  password: |\n    [redacted]\n  login: ivan"],
  ["**Password:** hidden until the eye is pressed"],
  ["| Password | hidden | required |"],
  ["type Field = password | InputField"],
];

describe("what counts as a typed password", () => {
  for (const [text, left = text] of TABLE) {
    it(JSON.stringify(text), () => {
      expect(redactForProject(text)).toBe(left);
      expect(redactForProject(left)).toBe(left);
    });
  }
});
