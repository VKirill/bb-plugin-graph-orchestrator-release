// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CardChange, cardRefusalSchema, type CardRule } from "@/src/contracts/project-card-schemas";
import { sectionSchema } from "@/src/contracts/section-schemas";
import type { ProjectCardService } from "@/src/modules/pm-room/server";
import { CARD_REFUSALS, CARD_SEARCH_PROMPT, originWords, PmWorldModelTab, ThreadRightSidebarPanel } from "@/src/modules/pm-room/ui";
import { announce, bb, callsOf, composerOf, later, passport, resetBb, slot } from "./fixtures/app-sdk";
import { cardInMemory } from "./support/project-card";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);

const NOW = Date.parse("2026-12-23T12:00:00Z");
const MAP = ".orchestrator/wiki/PRODUCT-MAP.md";
const LAWYER = "Пробное фото только после юриста";
const PRICES = { text: "Не менять цены", kind: "never" as const, forAgents: "Never edit src/prices.ts" };
const AGREED = { goal: "Магазин открыток", architecture: "По темам", noGos: [PRICES] };
const section = sectionSchema.parse({ projectId: "P", hostId: "host-P", folder: "/work/P", top: null });

/** The real card behind the call, so the screens are tested with what the hub answers. */
let hub: ProjectCardService;
let forOwner: typeof AGREED | null;
const place = () => ({ keptAt: [section], notes: { forOwner, productSummary: "", noGos: [], file: MAP } });
const byOwner = (change: CardChange) => { expect(hub.change(place(), change).ok).toBe(true); };
const byAgent = async (findings: { links?: object[]; rules?: object[] }) => {
  await hub.note(place(), { links: [], rules: [], takeBack: [], ...findings } as never, { threadId: "thr_1", signal: undefined });
};
/** A project nobody has set up. */
const asNew = () => { forOwner = null; hub = cardInMemory({ nowFn: () => NOW }); };
const changed = () => announce({ kind: "project-card-changed", projectId: "P" });
const changes = () => callsOf("pmChangeProjectCard").map(({ change }) => change);

const panel = async () => {
  bb.projectOfThread = { A: "P" };
  bb.composer = composerOf("A", "P");
  render(slot(ThreadRightSidebarPanel, { threadId: "A" }));
  fireEvent.click(screen.getByRole("tab", { name: /^Проект/ }));
  return within(await screen.findByRole("region", { name: "О проекте" }));
};
const page = async () => {
  bb.page = { projectId: "P", threadId: null };
  render(<PmWorldModelTab />);
  return within(await screen.findByRole("region", { name: "О проекте" }));
};
type Card = Awaited<ReturnType<typeof panel>>;
const SCREENS = [["side panel", panel], ["project page", page]] as const;
const press = (card: Card, name: string | RegExp) => fireEvent.click(card.getByRole("button", { name }));
const type = (card: Card, label: string, value: string) => fireEvent.change(card.getByLabelText(label), { target: { value } });
const group = (card: Card, name: string) => card.getByRole("group", { name });

beforeEach(() => {
  resetBb();
  vi.setSystemTime(NOW);
  forOwner = AGREED;
  // The setup was earlier than what the owner said later in a chat.
  let now = Date.parse("2026-12-10T09:00:00Z");
  hub = cardInMemory({ nowFn: () => now, said: [{ text: "и никогда не трогай базу клиентов без меня", at: Date.parse("2026-12-12T09:00:00Z") }] });
  hub.agreeAtSetup(place(), AGREED.noGos);
  now = NOW;
  bb.answers["pmGetProjectPassport"] = () => passport("P", { forOwner, card: hub.read(place()) });
  bb.answers["pmChangeProjectCard"] = ({ change }: { change: CardChange }) => hub.change(place(), change);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(cleanup);

describe.each(SCREENS)("the card of a project in the %s", (name, open) => {
  it("says what the project is, where it is found, and who made every rule and when", async () => {
    byOwner({ do: "add_link", address: "shop.ru/catalog" });
    byOwner({ do: "add_link", address: "@shop_bot", label: "Бот для заказов" });
    byOwner({ do: "add_rule", kind: "never", text: "Не удалять заказы" });
    await byAgent({ rules: [{ kind: "ask_first", text: "Базу клиентов менять вместе", ownerWords: "никогда не трогай базу клиентов без меня" }] });
    const card = await open();
    expect(card.getByText("Магазин открыток")).toBeTruthy();
    const link = card.getByRole("link", { name: "shop.ru/catalog" });
    expect([link.getAttribute("href"), link.closest("li")!.textContent]).toEqual(["https://shop.ru/catalog", "Сайтshop.ru/catalogубрать"]);
    expect(card.getByRole("link", { name: "t.me/shop_bot" }).closest("li")!.textContent).toContain("Бот для заказов");
    const never = group(card, "Нельзя"), ask = group(card, "Сначала спросить вас");
    expect(Array.from(never.querySelectorAll("li")).map(({ textContent }) => textContent)).toEqual(["Не менять ценысогласовано при настройке, 10 декабряубрать", "Не удалять заказыдобавили вы, 23 декабряубрать"]);
    expect(ask.querySelector("li")!.textContent).toBe("Базу клиентов менять вместесказали вы, 12 декабря: «никогда не трогай базу клиентов без меня»убрать");
    // Words for agents, and lines of which there are none.
    expect(document.body.textContent).not.toMatch(/Never edit|Предлагает агент|Снятые правила|нашёл агент/);
  });

  it("asks about what an agent made up before it holds: the lawyer nobody had asked for", async () => {
    await byAgent({ rules: [{ kind: "ask_first", text: LAWYER, file: ".agents/PROGRESS.md", writtenOn: "2026-08-28" }] });
    const card = await open();
    const proposed = group(card, "Предлагает агент");
    expect(proposed.textContent).toContain("никого не останавливают");
    expect(proposed.querySelector("li")!.textContent).toBe(LAWYER + "Сначала спросить вас · придумал агент, 28 августа · .agents/PROGRESS.mdОставитьУбрать");
    expect(proposed.compareDocumentPosition(group(card, "Нельзя")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    press(card, "Оставить: " + LAWYER);
    await waitFor(() => expect(group(card, "Сначала спросить вас").textContent).toContain("придумал агент, 28 августа, оставили вы"));
    expect(card.queryByRole("group", { name: "Предлагает агент" })).toBeNull();
    expect(changes()).toEqual([{ do: "keep", id: hub.read(place()).rules.find(({ text }) => text === LAWYER)!.id }]);
  });

  it("takes a rule off, and offers to take it out of the files that may still say it", async () => {
    byOwner({ do: "add_rule", kind: "never", text: "Не удалять заказы" });
    const card = await open();
    press(card, "Убрать: Не менять цены");
    const line = await card.findByText(/Правило больше не действует\. В файлах оно ещё может остаться\./);
    // In its place: before the rule that stood below it.
    expect(line.closest("li")!.nextElementSibling!.textContent).toContain("Не удалять заказы");
    expect(line.closest("li")!.textContent).toContain("Не менять цены");
    await changed();
    press(card, "Вычистить из файлов: Не менять цены");
    const text = name === "side panel" ? await waitFor(() => bb.composer!.replace.mock.calls[0]![0].text as string) : bb.navigate.toCompose.mock.calls[0]![0].initialPrompt as string;
    for (const part of ["«Не менять цены»", "Never edit src/prices.ts", MAP, "другими словами", "Код не меняй", "Папка проекта: /work/P"]) expect(text).toContain(part);
    if (name === "side panel") await waitFor(() => expect(bb.composer!.submit).toHaveBeenCalledTimes(1));
    expect(card.queryByText(/больше не действует/)).toBeNull();
    // A rule that never stood in a file needs no cleaning.
    press(card, "Убрать: Не удалять заказы");
    await waitFor(() => expect(card.queryByRole("group", { name: "Нельзя" })).toBeNull());
    expect(card.queryByText(/больше не действует/)).toBeNull();
  });

  it("keeps rules that were taken back folded away at the end, and brings one back as it was", async () => {
    await byAgent({ rules: [{ kind: "ask_first", text: "Базу клиентов менять вместе", ownerWords: "никогда не трогай базу клиентов без меня" }] });
    const { id } = hub.read(place()).rules.find(({ kind }) => kind === "ask_first")!;
    byOwner({ do: "remove", id });
    const card = await open();
    const fold = card.getByText("Снятые правила: 1").closest("details")!;
    expect(fold.open).toBe(false);
    fireEvent.click(within(fold).getByRole("button", { name: "Вернуть: Базу клиентов менять вместе" }));
    await waitFor(() => expect(group(card, "Сначала спросить вас").textContent).toContain("Базу клиентов менять вместесказали вы, 12 декабря: «никогда не трогай базу клиентов без меня»"));
    expect(changes()).toEqual([{ do: "bring_back", id }]);
    expect(card.queryByText(/Снятые правила/)).toBeNull();
  });

  it("brings back a link that was taken off", async () => {
    byOwner({ do: "add_link", address: "@shop_bot", label: "Бот для заказов" });
    const { id } = hub.read(place()).links[0]!;
    const card = await open();
    press(card, "Убрать: t.me/shop_bot");
    const fold = (await card.findByText("Убранные ссылки: 1")).closest("details")!;
    fireEvent.click(within(fold).getByRole("button", { name: "Вернуть: t.me/shop_bot" }));
    await waitFor(() => expect(card.getByRole("link", { name: "t.me/shop_bot" }).closest("li")!.textContent).toContain("Бот для заказов"));
    expect(changes()).toEqual([{ do: "remove", id }, { do: "bring_back", id }]);
    expect(card.queryByText(/Убранные ссылки/)).toBeNull();
  });

  it("says beside a rule that was taken back why it cannot return", async () => {
    byOwner({ do: "remove", id: hub.read(place()).rules[0]!.id });
    bb.answers["pmChangeProjectCard"] = { ok: false, reasonCode: "card_is_full", message: "The card holds as many rules as every agent can be given." };
    const card = await open();
    press(card, "Вернуть: Не менять цены");
    const alert = await card.findByRole("alert");
    expect([alert.textContent, alert.closest("li")!.textContent!.startsWith("Не менять цены")]).toEqual([CARD_REFUSALS.card_is_full, true]);
  });

  it("takes an address as people write it, and asks for nothing else", async () => {
    const card = await open();
    press(card, "+ добавить ссылку");
    const kind = card.getByLabelText<HTMLSelectElement>("Что это");
    expect([kind.selectedOptions[0]!.textContent, kind.options.length]).toEqual(["Определить самому", 9]);
    type(card, "Адрес", " @shop_bot ");
    fireEvent.submit(card.getByLabelText("Адрес").closest("form")!);
    expect((await card.findByRole("link", { name: "t.me/shop_bot" })).closest("li")!.textContent).toContain("Telegram-бот");
    expect(changes()).toEqual([{ do: "add_link", address: "@shop_bot" }]);
    expect(card.queryByLabelText("Адрес")).toBeNull();
    press(card, "+ добавить ссылку");
    expect(card.getByLabelText<HTMLInputElement>("Адрес").value).toBe("");
    type(card, "Адрес", "shop.ru/office");
    fireEvent.change(card.getByLabelText("Что это"), { target: { value: "admin" } });
    press(card, "Добавить");
    await card.findByText("Админка");
    expect(changes().at(-1)).toEqual({ do: "add_link", address: "shop.ru/office", kind: "admin" });
  });

  it("says beside the field why an address was not taken, and keeps what was typed", async () => {
    const card = await open();
    press(card, "+ добавить ссылку");
    type(card, "Адрес", "просто текст");
    press(card, "Добавить");
    const alert = await card.findByRole("alert");
    expect(alert.textContent).toBe(CARD_REFUSALS.not_an_address);
    expect(alert.closest("form")).toBe(card.getByLabelText("Адрес").closest("form"));
    expect(card.getByLabelText<HTMLInputElement>("Адрес").value).toBe("просто текст");
    press(card, "Отмена");
  });

  it("marks a link an agent has found until the owner has looked at it", async () => {
    await byAgent({ links: [{ address: "shop.ru" }, { address: "@shop_news" }] });
    const card = await open();
    expect(card.getAllByText("нашёл агент")).toHaveLength(2);
    press(card, "Верно: shop.ru");
    await waitFor(() => expect(card.getAllByText("нашёл агент")).toHaveLength(1));
    press(card, "Убрать: t.me/shop_news");
    await waitFor(() => expect(card.queryByText("нашёл агент")).toBeNull());
    expect(card.getAllByRole("link").map(({ textContent }) => textContent)).toEqual(["shop.ru"]);
  });

  it("takes a rule in one sentence, and which of the two it is", async () => {
    const card = await open();
    press(card, "+ добавить правило");
    type(card, "Правило", "Не писать клиентам ночью");
    fireEvent.change(card.getByLabelText("Как понимать"), { target: { value: "ask_first" } });
    press(card, "Добавить");
    await waitFor(() => expect(group(card, "Сначала спросить вас").textContent).toContain("Не писать клиентам ночьюдобавили вы, 23 декабря"));
    expect(changes()).toEqual([{ do: "add_rule", kind: "ask_first", text: "Не писать клиентам ночью" }]);
  });

  it("lets the owner correct what the project is", async () => {
    const card = await open();
    press(card, "изменить");
    expect(card.getByLabelText<HTMLTextAreaElement>("Что это за проект").value).toBe("Магазин открыток");
    type(card, "Что это за проект", "Другое");
    press(card, "Отмена");
    expect(card.getByText("Магазин открыток")).toBeTruthy();
    press(card, "изменить");
    expect(card.getByLabelText<HTMLTextAreaElement>("Что это за проект").value).toBe("Магазин открыток");
    type(card, "Что это за проект", "я".repeat(401));
    expect(card.getByRole("alert").textContent).toBe("Слишком длинно: можно не больше 400 знаков, а сейчас 401.");
    expect(card.getByRole<HTMLButtonElement>("button", { name: "Сохранить" }).disabled).toBe(true);
    type(card, "Что это за проект", "Магазин подарков");
    press(card, "Сохранить");
    await card.findByText("Магазин подарков", { selector: "p" });
    expect(changes()).toEqual([{ do: "write_about", text: "Магазин подарков" }]);
  });

  it("keeps what is being typed while something else changes, and while the screen is away", async () => {
    let card = await open();
    press(card, "+ добавить правило");
    type(card, "Правило", "Не писать");
    press(card, "изменить");
    type(card, "Что это за проект", "Магазин и");
    await byAgent({ links: [{ address: "shop.ru" }] });
    await changed();
    await card.findByRole("link", { name: "shop.ru" });
    expect([card.getByLabelText<HTMLTextAreaElement>("Правило").value, card.getByLabelText<HTMLTextAreaElement>("Что это за проект").value]).toEqual(["Не писать", "Магазин и"]);
    cleanup();
    card = await open();
    expect(card.getByLabelText<HTMLTextAreaElement>("Правило").value).toBe("Не писать");
    for (const button of card.getAllByRole("button", { name: "Отмена" })) fireEvent.click(button);
  });

  it("switches its buttons off while a change is being saved, and shows a refusal at the line it is about", async () => {
    const answer = later();
    bb.answers["pmChangeProjectCard"] = () => answer.promise;
    const card = await open();
    press(card, "Убрать: Не менять цены");
    for (const button of card.getAllByRole<HTMLButtonElement>("button", { name: /^(?:Убрать|изменить|\+ добавить)/ })) expect(button.disabled, button.textContent!).toBe(true);
    await answer.resolve({ ok: false, reasonCode: "no_folder", message: "The machine sleeps." });
    expect(card.getByRole("alert").textContent).toBe(CARD_REFUSALS.no_folder);
    expect(card.getByRole("alert").closest("li")!.textContent).toContain("Не менять цены");
    expect(card.getByRole<HTMLButtonElement>("button", { name: "Убрать: Не менять цены" }).disabled).toBe(false);
  });

  it("says it above when the line is gone by now, and reads the card again", async () => {
    await byAgent({ rules: [{ kind: "never", text: LAWYER }] });
    const card = await open();
    byOwner({ do: "remove", id: hub.read(place()).rules.find(({ text }) => text === LAWYER)!.id });
    press(card, "Оставить: " + LAWYER);
    expect((await card.findByRole("alert")).textContent).toBe(CARD_REFUSALS.not_on_the_card);
    await waitFor(() => expect(card.queryByRole("group", { name: "Предлагает агент" })).toBeNull());
    expect(card.getByRole("alert").closest("li")).toBeNull();
  });

  it("is friendly while it is empty, and can be filled by an agent", async () => {
    asNew();
    const card = await open();
    for (const sentence of [/Пока не написано, что это за проект/, /Ссылок пока нет/, /Правил пока нет/]) expect(card.getByText(sentence)).toBeTruthy();
    press(card, "Поискать в проекте");
    const text = CARD_SEARCH_PROMPT + "\n\nПапка проекта: /work/P";
    if (name === "side panel") {
      await waitFor(() => expect(bb.composer!.replace.mock.calls).toEqual([[{ text, mentions: [] }]]));
      await act(async () => undefined);
      expect(bb.composer!.submit).not.toHaveBeenCalled();
    } else expect(bb.navigate.toCompose.mock.calls[0]![0]).toMatchObject({ initialPrompt: text });
  });

  it("says when it is the card of the whole program around the folder", async () => {
    const above = { inheritedFrom: "/work", wikiPaths: { ...passport("P").wikiPaths, productMap: "../.orchestrator/wiki/PRODUCT-MAP.md" } };
    bb.answers["pmGetProjectPassport"] = passport("P", above);
    expect((await open()).getByText(/Карточка общая для всей программы/).textContent).toContain("/work");
  });
});

describe("the number on the tab", () => {
  const tab = () => screen.getByRole("tab", { name: /^Проект/ });
  it("counts what is new, says so in words, and is not there for nothing", async () => {
    const card = await panel();
    expect([tab().textContent, tab().getAttribute("aria-label")]).toEqual(["Проект", null]);
    await byAgent({ links: [{ address: "shop.ru" }], rules: [{ kind: "never", text: LAWYER }] });
    await changed();
    await waitFor(() => expect(tab().textContent).toBe("Проект2"));
    expect(screen.getByRole("tab", { name: "Проект, новых записей: 2" })).toBe(tab());
    press(card, "Верно: shop.ru");
    press(card, "Убрать: " + LAWYER);
    await waitFor(() => expect(tab().textContent).toBe("Проект1"));
  });

  it("stands there while another tab is open", async () => {
    await byAgent({ links: [{ address: "shop.ru" }] });
    bb.projectOfThread = { A: "P" };
    render(slot(ThreadRightSidebarPanel, { threadId: "A" }));
    expect(await screen.findByRole("tab", { name: "Проект, новых записей: 1" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Сейчас" }).getAttribute("aria-selected")).toBe("true");
  });
});

it("offers no request where there is no chat to write it into", async () => {
  asNew();
  bb.projectOfThread = { A: "P" };
  render(slot(ThreadRightSidebarPanel, { threadId: "A" }));
  fireEvent.click(screen.getByRole("tab", { name: "Проект" }));
  await screen.findByText(/Правил пока нет/);
  expect(screen.queryByRole("button", { name: /Поискать|Вычистить/ })).toBeNull();
});

describe("where a rule comes from", () => {
  const origin = (more: Partial<CardRule["origin"]>, state: CardRule["state"] = "holds") => ({ state, origin: { by: "owner" as const, at: null, file: null, threadId: null, words: null, ...more } });
  it.each([
    ["сказали вы, 12 декабря: «нет»", origin({ at: Date.parse("2026-12-12T09:00:00Z"), words: "нет" })],
    ["сказали вы: «нет»", origin({ words: "нет" })],
    ["добавили вы, 23 декабря", origin({ at: NOW })],
    ["добавили вы, 5 марта 2025", origin({ at: Date.parse("2025-03-05T09:00:00Z") })],
    ["согласовано при настройке", origin({ by: "setup", file: MAP })],
    // The day out of git is midnight in Greenwich and stays that day everywhere.
    ["придумал агент, 28 августа", origin({ by: "agent", at: Date.parse("2026-08-28") }, "proposed")],
    ["придумал агент", origin({ by: "agent" }, "proposed")],
    ["придумал агент, 28 августа, оставили вы", origin({ by: "agent", at: Date.parse("2026-08-28") })],
    ["вы сказали 23 декабря: «нет»", origin({ at: NOW, words: "нет" }, "proposed")],
    ["вы сказали: «нет»", origin({ words: "нет" }, "proposed")],
  ])("%s", (words, rule) => {
    expect(originWords(rule, NOW)).toBe(words);
  });
});

it("every refusal of the card has Russian words of its own", () => {
  const words = cardRefusalSchema.shape.reasonCode.options.map((code) => CARD_REFUSALS[code]);
  expect(words.filter((text) => !/^[А-Я].*\.$/.test(text) || /[a-z]_[a-z]/.test(text.replace("@my_bot", "")))).toEqual([]);
  expect(new Set(words).size).toBe(words.length);
});
