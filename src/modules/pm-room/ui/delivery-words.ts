/** What happens with finished work, by the setting. The settings explain the choice with it, and the yes of the owner says what follows from it. */
import type { GitDeliverySettings } from "@/src/contracts/pm-schemas";

export interface DeliveryWords {
  name: string;
  says: string;
  /** What the yes to a finished plan leads to. True also for a project that is not on GitHub. */
  afterYes: string;
  /** The button, the question that is asked before it counts, and what is said once the hub has taken it. */
  yes: { button: string; question: string; sure: string; done: string };
}

/** Nothing reaches the main version by these, so they must not sound like a release. */
const ACCEPT: DeliveryWords["yes"] = { button: "Принять работу", question: "Принять работу?", sure: "Да, принять", done: "Принято. Программа сохраняет работу." };

export const DELIVERY_WORDS: Record<GitDeliverySettings["deliveryTarget"], DeliveryWords> = {
  "open-pr": {
    name: "Ждёт вашей кнопки", says: "Когда всё проверено, появится кнопка «Выложить». Без GitHub работа останется на компьютере", yes: ACCEPT,
    afterYes: "После вашего «да» в основную версию проекта ещё ничего не попадёт. Работа сохранится отдельно, а если проект есть на GitHub, появится кнопка «Выложить».",
  },
  "merge-to-main-and-push": {
    name: "Выкладывается сама", says: "Сразу входит в основную версию проекта. Если сайт обновляется из неё, изменения сразу увидят люди",
    afterYes: "После вашего «да» работа сразу войдёт в основную версию проекта, если ничего не помешает. Если сайт или приложение обновляется из неё, изменения сразу увидят люди.",
    yes: { button: "Выложить", question: "Выложить прямо сейчас?", sure: "Да, выложить", done: "Принято. Программа выкладывает работу." },
  },
  "push-branch": {
    name: "Только на GitHub", says: "Отправляется на GitHub отдельно, в основную версию не входит", yes: ACCEPT,
    afterYes: "После вашего «да» работа сохранится отдельно, на GitHub, если проект там есть. В основную версию проекта она не войдёт.",
  },
  "commit-only": {
    name: "Только на компьютере", says: "Сохраняется в проекте отдельно и никуда не отправляется", yes: ACCEPT,
    afterYes: "После вашего «да» работа сохранится на компьютере отдельно. В основную версию проекта она не войдёт и никуда не отправится.",
  },
};
