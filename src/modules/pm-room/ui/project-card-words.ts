/** The card of a project in the words of the owner. Pure. */
import type { CardLinkKind, CardRefusal, CardRule, CardRuleKind, ProjectCard } from "@/src/contracts/project-card-schemas";

export const LINK_KIND_WORDS: Record<CardLinkKind, string> = {
  site: "Сайт", telegram_bot: "Telegram-бот", telegram_channel: "Канал", admin: "Админка", analytics: "Статистика", code: "Код", design: "Дизайн", other: "Другое",
};
export const RULE_KIND_WORDS: Record<CardRuleKind, string> = { never: "Нельзя", ask_first: "Сначала спросить вас" };

/** The hub answers in English, for agents. */
export const CARD_REFUSALS: Record<CardRefusal["reasonCode"], string> = {
  not_an_address: "Это не похоже на адрес. Напишите его так: site.ru, site.ru/page или @my_bot.",
  holds_a_secret: "Похоже, здесь пароль или ключ. Карточку читает каждый агент, поэтому напишите без него, а сам ключ сохраните в каталоге ключей.",
  card_is_full: "На карточке больше нет места. Уберите то, что уже не нужно, или скажите несколько вещей одной строкой.",
  not_on_the_card: "Этой строки на карточке уже нет: её убрали в другом месте.",
  not_said_by_the_owner: "Агент не может изменить это без ваших слов. Напишите их в чате или исправьте карточку здесь.",
  taken_back_by_the_owner: "Вы уже сняли это правило. Вернуть его можно внизу карточки.",
  no_folder: "Папку проекта сейчас не удалось прочитать, поэтому ничего не записано. Попробуйте ещё раз, когда компьютер с проектом будет на связи.",
};

const DAY_MS = 86_400_000;

function dayOf(at: number, now: number): string {
  const isThisYear = new Date(at).getFullYear() === new Date(now).getFullYear();
  return new Date(at).toLocaleDateString("ru-RU", {
    day: "numeric", month: "long", ...(isThisYear ? {} : { year: "numeric" }),
    // A day out of git is its first moment in Greenwich. West of it the clock would show the day before.
    ...(at % DAY_MS === 0 ? { timeZone: "UTC" } : {}),
  }).replace(/\s?г\.$/, "");
}

/** Who said it and when: the reason the card is there. */
export function originWords({ state, origin: { by, at, words } }: Pick<CardRule, "state" | "origin">, now: number): string {
  const day = at === null ? "" : ", " + dayOf(at, now);
  if (words !== null) return (state === "proposed" ? "вы сказали" + day.replace(",", "") : "сказали вы" + day) + ": «" + words + "»";
  switch (by) {
    case "owner": return "добавили вы" + day;
    case "setup": return "согласовано при настройке" + day;
    case "notes": return "записано в файлах проекта, кто это решил, неизвестно";
    case "agent": return "придумал агент" + day + (state === "holds" ? ", оставили вы" : "");
  }
}

/** What the owner has not looked at yet. */
export const newOnCard = (card: ProjectCard | null): number =>
  card === null ? 0 : card.links.filter(({ isNew }) => isNew).length + card.rules.filter(({ state }) => state === "proposed").length;
