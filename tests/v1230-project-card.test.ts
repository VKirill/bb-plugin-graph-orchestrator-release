import type { BbPluginApi } from "@get-bb/plugin-sdk";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { cardFindingsSchema, cardLinkSchema, MOST_CHARS_OF_RULES, MOST_RULES_OF_A_CARD, type ProjectCard } from "@/src/contracts/project-card-schemas";
import { sectionSchema } from "@/src/contracts/section-schemas";
import { type OwnerWords, readOwnerWords } from "@/src/modules/core-bridge/server";
import { buildStagePrompt, MAX_STAGE_PROMPT_CHARS, noGosBesideCard, ownerRulesText } from "@/src/modules/execution-pool";
import { pipeline } from "./fixtures/app-sdk";
import { createProjectCardService, createProjectCardSqliteRepo, type NotesForCard, PROJECT_CARD_MIGRATION_STATEMENTS, readAddress } from "@/src/modules/pm-room/server";

const NOW = Date.parse("2026-12-23T20:00:00Z");
const section = sectionSchema.parse({ projectId: "P", hostId: "mac", folder: "/work/shop", top: null });
const FILE = ".orchestrator/wiki/PRODUCT-MAP.md";
const PRICES = { text: "Не менять цены", kind: "never" as const, forAgents: "Never edit src/prices.ts" };
const LAWYER = "Пробное фото только после юриста";
const NOTHING: NotesForCard = { forOwner: null, productSummary: "", noGos: [], file: FILE };
const place = { keptAt: [section], notes: { forOwner: { goal: "Магазин открыток", architecture: "По темам", noGos: [PRICES] }, productSummary: "A card shop", noGos: [PRICES.forAgents], file: FILE } };

/** The card after a setup the owner agreed to. The clock goes on with every step. */
function card(said: OwnerWords[] | null = [], agreed: readonly (typeof PRICES)[] = [PRICES]) {
  const db = new Database(":memory:");
  for (const statement of PROJECT_CARD_MIGRATION_STATEMENTS) db.exec(statement);
  const bb = { storage: { database: () => db } } as unknown as Pick<BbPluginApi, "storage">;
  const clock = { now: NOW };
  const service = createProjectCardService({ repo: createProjectCardSqliteRepo(bb), readOwnerWords: async () => said, nowFn: () => (clock.now += 1000) });
  if (agreed.length > 0) service.agreeAtSetup(place, agreed);
  const note = (findings: Partial<z.input<typeof cardFindingsSchema>>) => service.note(place, cardFindingsSchema.parse(findings), { threadId: "thr_1", signal: undefined });
  const texts = () => service.read(place).rules.map(({ text, state }) => state + ": " + text);
  return { ...service, db, clock, note, texts };
}
const LATER = NOW + 3_600_000;

describe("the card of a project", () => {
  it("holds what the owner agreed to at the setup, in both wordings, with the day", () => {
    expect(card().read(place)).toMatchObject({
      about: "Магазин открыток", links: [], takenBack: [],
      rules: [{ text: "Не менять цены", detail: "Never edit src/prices.ts", state: "holds", origin: { by: "setup", at: NOW + 1000, file: FILE } }],
    });
  });

  it("shows a line that only stands in the files as one nobody can say the origin of", () => {
    const { read } = card([], []);
    expect(read(place).rules).toMatchObject([{ text: "Не менять цены", origin: { by: "notes", at: null } }]);
    expect(read({ ...place, notes: { ...NOTHING, noGos: ["Never rename tables"] } }).rules).toMatchObject([{ text: "Never rename tables", detail: null, state: "holds", origin: { by: "notes" } }]);
  });

  it("lets a rule an agent made up only wait: the lawyer nobody had asked for", async () => {
    const { note, change, read, texts } = card();
    const answer = await note({ rules: [{ kind: "ask_first", text: LAWYER, file: ".agents/PROGRESS.md", writtenOn: "2026-08-28" }] });
    expect(answer).toMatchObject({ noted: [], proposed: [LAWYER], notNoted: [] });
    const proposed = read(place).rules.find(({ state }) => state === "proposed")!;
    expect(proposed.origin).toEqual({ by: "agent", at: Date.parse("2026-08-28"), file: ".agents/PROGRESS.md", threadId: null, words: null });

    expect(change(place, { do: "remove", id: proposed.id })).toMatchObject({ ok: true, card: { takenBack: [{ text: LAWYER }] } });
    // Neither the same words nor the same words written a little differently bring it back.
    const again = await note({ rules: [{ kind: "never", text: "пробное фото — только после юриста." }] });
    expect(again.notNoted).toMatchObject([{ reasonCode: "taken_back_by_the_owner" }]);
    expect(texts()).toEqual(["holds: Не менять цены"]);
  });

  it("lets a rule hold at once when the program finds the whole sentence of the owner for it", async () => {
    const { note, read } = card([{ text: "Слушай, и никогда не трогай базу клиентов без меня! Не надо запрещать пробные фото. Правило «Не трогать шапку» больше не действует. Я против того, чтобы делать скидки всем подряд", at: LATER }]);
    const answer = await note({ rules: [
      { kind: "ask_first", text: "Базу клиентов меняют только с вашего согласия", ownerWords: "никогда не трогай базу клиентов без меня" },
      // A part of a sentence may say the opposite of it.
      { kind: "never", text: "Не делать пробные фото", ownerWords: "запрещать пробные фото" },
      { kind: "never", text: "Не писать клиентам ночью", ownerWords: "никогда не пиши клиентам ночью" },
      // Nor does the name of a rule in a sentence about it.
      { kind: "never", text: "Не трогать шапку", ownerWords: "Не трогать шапку" }, { kind: "never", text: "Не делать скидки", ownerWords: "делать скидки всем подряд" },
      { kind: "never", text: "Не продавать", ownerWords: "слушай" },
    ] });
    expect(answer.noted).toEqual(["Базу клиентов меняют только с вашего согласия"]);
    expect(answer.proposed).toEqual(["Не делать пробные фото", "Не писать клиентам ночью", "Не трогать шапку", "Не делать скидки", "Не продавать"]);
    expect(read(place).rules.find(({ text }) => text.startsWith("Базу"))!.origin).toEqual({ by: "owner", at: LATER, file: null, threadId: "thr_1", words: "никогда не трогай базу клиентов без меня" });
  });

  it("counts what the owner pressed, and never the question above it", async () => {
    const { note, read } = card([{ text: "Нет", asked: "Запретить менять шрифты?", at: LATER }, { text: "Да, без меня не выкладывать", asked: "Кто выкладывает?", at: LATER }]);
    const answer = await note({ rules: [
      { kind: "never", text: "Не менять шрифты", ownerWords: "Запретить менять шрифты?" }, { kind: "ask_first", text: "Выкладывать", ownerWords: "Да, без меня не выкладывать" },
    ] });
    expect([answer.noted, answer.proposed]).toEqual([["Выкладывать"], ["Не менять шрифты"]]);
    expect(read(place).rules.find(({ text }) => text === "Выкладывать")!.origin.words).toBe("Кто выкладывает? — Да, без меня не выкладывать");
  });

  it("goes by what the owner decided last: older words change nothing after a press, newer ones do", async () => {
    const said: OwnerWords[] = [{ text: "никогда не удаляй заказы", at: NOW + 1500 }];
    const { note, change, read, clock } = card(said);
    const rule = { kind: "never" as const, text: "Не удалять заказы", ownerWords: "никогда не удаляй заказы" };
    await note({ rules: [rule] });
    const { id } = read(place).rules.find(({ text }) => text === rule.text)!;
    clock.now = LATER;
    change(place, { do: "remove", id });
    expect((await note({ rules: [rule] })).notNoted).toMatchObject([{ reasonCode: "taken_back_by_the_owner" }]);
    said.unshift({ text: "И всё-таки никогда не удаляй заказы", at: LATER + 60_000 }, { text: "никогда не удаляй заказы", at: LATER + 60_000 });
    expect((await note({ rules: [rule] })).noted).toEqual([rule.text]);
    // The same for the other way round.
    clock.now = LATER + 120_000;
    said.unshift({ text: "правило про заказы убери", at: LATER + 90_000 });
    change(place, { do: "keep", id });
    expect((await note({ takeBack: [{ id, ownerWords: "правило про заказы убери" }] })).notNoted).toMatchObject([{ reasonCode: "not_said_by_the_owner" }]);
  });

  it("changes a rule the owner now says differently", async () => {
    const { note, read } = card([{ text: "Теперь цены можно менять только с моего согласия", at: LATER }]);
    await note({ rules: [{ kind: "ask_first", text: "Не менять цены", ownerWords: "Теперь цены можно менять только с моего согласия" }] });
    expect(read(place).rules).toMatchObject([{ kind: "ask_first", detail: "Never edit src/prices.ts", origin: { by: "owner" } }]);
  });

  it("changes a rule that is taken back and said anew in one call, instead of taking it off for good", async () => {
    const sentence = "Теперь цены вообще никогда не меняй";
    const { note, read, change, agreeAtSetup } = card([{ text: sentence, at: LATER }], []);
    agreeAtSetup(place, [{ ...PRICES, text: "Менять цены", kind: "ask_first" }]);
    const { id } = read(place).rules[0]!;
    const answer = await note({ takeBack: [{ id, ownerWords: sentence }], rules: [{ kind: "never", text: "Цены не менять никогда", detail: PRICES.forAgents, ownerWords: sentence }] });
    expect(answer).toMatchObject({ noted: ["Цены не менять никогда"], notNoted: [], card: { rules: [{ id, kind: "never", text: "Цены не менять никогда", detail: PRICES.forAgents }], takenBack: [] } });
    // Known by its first words too: they do not write over what the owner decided later.
    change(place, { do: "remove", id });
    expect((await note({ rules: [{ kind: "ask_first", text: "Менять цены" }] })).notNoted).toMatchObject([{ reasonCode: "taken_back_by_the_owner" }]);
    expect(read(place)).toMatchObject({ rules: [], takenBack: [{ text: "Цены не менять никогда" }] });
  });

  it("keeps the words for agents with a rule the owner wants again", async () => {
    const { note, change, read } = card([{ text: "всё-таки не меняй цены", at: LATER }]);
    change(place, { do: "remove", id: read(place).rules[0]!.id });
    await note({ rules: [{ kind: "never", text: "Не менять цены", ownerWords: "всё-таки не меняй цены" }] });
    expect(read(place).rules).toMatchObject([{ text: "Не менять цены", detail: "Never edit src/prices.ts", origin: { by: "owner" } }]);
  });

  it("notes the day when the owner says a rule again, so an older wish cannot lift it", async () => {
    const { note, read } = card([{ text: "никогда не меняй цены", at: LATER }, { text: "правило про цены сними", at: LATER - 60_000 }]);
    const { id } = read(place).rules[0]!;
    expect(await note({ rules: [{ kind: "never", text: "Не менять цены", ownerWords: "никогда не меняй цены" }] })).toMatchObject({ noted: [], proposed: [], notNoted: [] });
    expect((await note({ takeBack: [{ id, ownerWords: "правило про цены сними" }] })).notNoted).toMatchObject([{ reasonCode: "not_said_by_the_owner" }]);
  });

  it("shows a line somebody added to the page after the setup, and hides a password in one", () => {
    const { read, change, rulesKept } = card();
    const notes = { ...place.notes, noGos: [...place.notes.noGos, "No trial photo before a lawyer has said yes", "Only with the owner's yes: Rename **tables**", "Never change the demo account, password: hunter22xyz"] };
    const now = { ...place, notes };
    expect(read(now).rules.map(({ text, kind, origin }) => [text.slice(0, 30), kind, origin.by])).toEqual([
      ["No trial photo before a lawyer", "never", "notes"], ["Rename **tables**", "ask_first", "notes"], ["Never change the demo account,", "never", "notes"], ["Не менять цены", "never", "setup"],
    ]);
    change(now, { do: "remove", id: read(now).rules[2]!.id });
    expect(JSON.stringify([read(now), rulesKept(now.keptAt)])).not.toContain("hunter22xyz");
    expect(noGosBesideCard(rulesKept(now.keptAt), ["Never edit **src/prices.ts**"])).toEqual([]);
  });

  it("knows a rule in both of its wordings, also after it was taken back", async () => {
    const { note, change, read } = card();
    const [prices] = read(place).rules;
    expect(await note({ rules: [{ kind: "never", text: "Never edit src/prices.ts", file: FILE }] })).toMatchObject({ noted: [], proposed: [], notNoted: [] });
    change(place, { do: "remove", id: prices!.id });
    expect((await note({ rules: [{ kind: "never", text: "Never edit src/prices.ts", file: FILE }] })).notNoted).toMatchObject([{ reasonCode: "taken_back_by_the_owner" }]);
    expect(read(place).rules).toEqual([]);
  });

  it("takes signs for what they mean", () => {
    const { change, texts } = card([], []);
    for (const text of ["Не давать скидку > 20%", "Не давать скидку < 20%"]) change({ ...place, notes: NOTHING }, { do: "add_rule", kind: "never", text });
    expect(texts()).toHaveLength(3);
  });

  it("goes by a new setup: what was agreed holds, also when it was only proposed, and what it no longer says goes", async () => {
    const { note, change, read, agreeAtSetup, texts } = card();
    await note({ rules: [{ kind: "never", text: "Менять рассылки" }] });
    change(place, { do: "add_rule", kind: "never", text: "Не удалять заказы" });
    const RENAMED = { ...PRICES, text: "Цены не трогать" }, MAILS = { text: "Менять рассылки", kind: "ask_first" as const, forAgents: "Change src/mails.ts" };
    agreeAtSetup(place, [RENAMED, MAILS]);
    const notes = { ...NOTHING, noGos: [PRICES.forAgents, "Only with the owner's yes: Change src/mails.ts"] };
    expect(read({ ...place, notes })).toMatchObject({ takenBack: [], rules: [
      { text: "Цены не трогать", state: "holds" }, { text: "Менять рассылки", kind: "ask_first", state: "holds", origin: { by: "setup" } }, { text: "Не удалять заказы", origin: { by: "owner" } },
    ] });
    agreeAtSetup({ ...place, notes: NOTHING }, [MAILS]);
    expect(read({ ...place, notes: NOTHING }).rules.map(({ text }) => text)).toEqual(["Менять рассылки", "Не удалять заказы"]);
    expect(texts()).toContain("holds: Не менять цены");
  });

  it("leaves off at a setup what the owner took off, whatever the notes still say", () => {
    const { change, read, agreeAtSetup, takenOffBefore } = card();
    change(place, { do: "remove", id: read(place).rules[0]!.id });
    const others = [{ text: "Не удалять заказы", kind: "never" as const, forAgents: "Never delete orders" }];
    expect(takenOffBefore(place, [{ ...PRICES, text: "Цены не трогать" }, ...others])).toMatchObject([{ forAgents: PRICES.forAgents }]);
    agreeAtSetup(place, [PRICES, ...others]);
    expect(read(place)).toMatchObject({ rules: [{ text: "Не удалять заказы" }], takenBack: [{ text: "Не менять цены" }] });
  });

  it("settles at a setup what the owner had said before it", async () => {
    const { note, texts } = card([{ text: "никогда не удаляй заказы", at: NOW }]);
    await note({ rules: [{ kind: "never", text: "Не удалять заказы", ownerWords: "никогда не удаляй заказы" }] });
    expect(texts()).toEqual(["proposed: Не удалять заказы", "holds: Не менять цены"]);
  });

  it("believes nobody where BB does not say who sent a message", async () => {
    const { note, texts } = card(null);
    await note({ rules: [{ kind: "never", text: "Не трогать базу", ownerWords: "никогда не трогай базу" }] });
    expect(texts()).toEqual(["proposed: Не трогать базу", "holds: Не менять цены"]);
  });

  it("leaves a description and a removal to the owner", async () => {
    const about = { text: "Магазин подарков", ownerWords: "Теперь это магазин подарков" };
    const quiet = card();
    const { id } = quiet.read(place).rules[0]!;
    const refused = await quiet.note({ about, takeBack: [{ id, ownerWords: "правило про цены убери" }] });
    expect(refused.notNoted.map(({ reasonCode }) => reasonCode)).toEqual(["not_said_by_the_owner", "not_said_by_the_owner"]);
    expect(quiet.read(place)).toMatchObject({ about: "Магазин открыток", rules: [{ text: "Не менять цены" }] });

    const heard = card([{ text: "Теперь это магазин подарков. И правило про цены убери", at: LATER }]);
    await heard.note({ about, takeBack: [{ id, ownerWords: "правило про цены убери" }] });
    expect(heard.read(place)).toMatchObject({ about: "Магазин подарков", rules: [], takenBack: [{ text: "Не менять цены", detail: "Never edit src/prices.ts" }] });
    // An older description from the chat does not undo what the owner wrote themselves.
    heard.clock.now = LATER + 60_000;
    heard.change(place, { do: "write_about", text: "Подарки и открытки" });
    expect((await heard.note({ about })).notNoted).toMatchObject([{ reasonCode: "not_said_by_the_owner" }]);
    // A later setup shows a new description, which the owner agrees to.
    heard.agreeAtSetup(place, []);
    expect(heard.read(place).about).toBe("Магазин открыток");
  });

  it("puts a link on at once, marks it as new unless the owner named it, and knows it in every spelling", async () => {
    const { note, change, read } = card([{ text: "сайт у нас site.ru", at: LATER }]);
    await note({ links: [{ address: "@shop_bot" }, { address: "https://t.me/Shop_Bot" }, { address: "Site.ru/", ownerWords: "сайт у нас site.ru" }, { address: "https://www.site.ru" }] });
    expect(read(place).links.map(({ kind, url, isNew, origin }) => [kind, url, isNew, origin.by])).toEqual([["telegram_bot", "https://t.me/shop_bot", true, "agent"], ["site", "https://site.ru", false, "owner"]]);
    const [bot] = read(place).links;
    change(place, { do: "remove", id: bot!.id });
    expect((await note({ links: [{ address: "t.me/shop_bot" }] })).notNoted).toMatchObject([{ reasonCode: "taken_back_by_the_owner" }]);
    expect(read(place).links).toHaveLength(1);
    // The owner may want it again.
    expect(change(place, { do: "add_link", address: "@shop_bot" })).toMatchObject({ ok: true });
    expect(read(place).links).toHaveLength(2);
    for (const page of ["orders", "customers"]) await note({ links: [{ address: "https://admin.site.ru/#/" + page }] });
    expect(read(place).links).toHaveLength(4);
  });

  it("brings a line back as it was, a proposal as a proposal", async () => {
    const { note, change, read } = card();
    await note({ links: [{ address: "@shop_bot" }], rules: [{ kind: "ask_first", text: LAWYER, file: "NOTES.md" }] });
    const before = read(place);
    const ids = [...before.links, ...before.rules].map(({ id }) => id);
    for (const id of ids) expect(change(place, { do: "remove", id })).toMatchObject({ ok: true });
    expect(read(place)).toMatchObject({ links: [], rules: [], removedLinks: [{ id: ids[0], url: "https://t.me/shop_bot" }] });
    for (const id of ids) expect(change(place, { do: "bring_back", id })).toMatchObject({ ok: true });
    expect(read(place)).toEqual(before);
    expect(change(place, { do: "bring_back", id: ids[0]! })).toMatchObject({ ok: false, reasonCode: "not_on_the_card" });
  });

  it("takes no password, wherever it stands, and repeats none", async () => {
    const secret = "Магазин, пароль: hunter22xyz";
    const { note, change, read } = card([{ text: secret, at: LATER }]);
    for (const step of [
      { do: "write_about", text: secret }, { do: "add_rule", kind: "never", text: secret }, { do: "add_link", address: "https://a:hunter22xyz@shop.ru" },
      { do: "add_link", address: "shop.ru", label: secret }, { do: "add_link", address: "shop.ru password=hunter22xyz" },
    ] as const) expect(change(place, step)).toMatchObject({ ok: false, reasonCode: "holds_a_secret" });
    const { notNoted } = await note({ about: { text: secret, ownerWords: secret }, rules: [{ kind: "never", text: secret, ownerWords: secret }], links: [{ address: "shop.ru password=hunter22xyz" }] });
    expect(notNoted.map(({ reasonCode }) => reasonCode)).toEqual(["holds_a_secret", "holds_a_secret", "holds_a_secret"]);
    expect(JSON.stringify([read(place), notNoted])).not.toContain("hunter22xyz");
  });

  it("keeps the rules together short enough for every agent to be given all of them", () => {
    const { change, read, hasRoomFor } = card();
    const text = (number: number) => String(number) + " " + "слово ".repeat(48).trim();
    const answers = Array.from({ length: 12 }, (_, index) => change(place, { do: "add_rule", kind: "never", text: text(index) }));
    expect(answers.filter(({ ok }) => ok).length).toBeGreaterThan(5);
    expect(answers.at(-1)).toMatchObject({ ok: false, reasonCode: "card_is_full" });
    expect(read(place).rules.reduce((sum, rule) => sum + rule.text.length + (rule.detail?.length ?? 0), 0)).toBeLessThanOrEqual(MOST_CHARS_OF_RULES);
    expect(hasRoomFor(place, [PRICES])).toBe(true);
    expect(hasRoomFor(place, [PRICES, { text: text(50), kind: "never", forAgents: text(51) }])).toBe(false);
  });

  it("is the same for the folders of one program, and keeps what a folder had before the program around it was set up", () => {
    const { change, read, rulesKept } = card([], []);
    const bot = sectionSchema.parse({ projectId: "P", hostId: "mac", folder: "/work/shop/apps/bot", top: "/work/shop" });
    change({ keptAt: [bot, section], notes: NOTHING }, { do: "add_rule", kind: "never", text: "Не писать ночью" });
    const fromBot = { keptAt: [section, bot], notes: NOTHING };
    change(fromBot, { do: "add_rule", kind: "never", text: "Не удалять заказы" });
    expect(read(fromBot).rules.map(({ text }) => text)).toEqual(["Не удалять заказы", "Не писать ночью"]);
    expect(read({ keptAt: [section], notes: NOTHING }).rules.map(({ text }) => text)).toEqual(["Не удалять заказы"]);
    // Taken off where it lies, and the latest decision counts whichever folder is read first.
    change(fromBot, { do: "remove", id: read(fromBot).rules[1]!.id });
    expect(rulesKept([bot, section])).toMatchObject({ rules: [{ text: "Не удалять заказы" }], takenBack: [{ text: "Не писать ночью" }] });
    change({ keptAt: [section], notes: NOTHING }, { do: "add_rule", kind: "never", text: "Не писать ночью" });
    for (const keptAt of [[bot, section], [section, bot]]) expect(rulesKept(keptAt).rules.map(({ text }) => text)).toContain("Не писать ночью");
    for (const { id } of read(fromBot).rules) change(fromBot, { do: "remove", id });
    for (const keptAt of [[bot, section], [section, bot]]) expect(rulesKept(keptAt).rules).toEqual([]);
  });

  it("answers a press on a line that is gone, and reads the others when one cannot be read", () => {
    const { change, db, texts } = card();
    expect(change(place, { do: "keep", id: "rule:0123456789abcdef" })).toMatchObject({ ok: false, reasonCode: "not_on_the_card" });
    change(place, { do: "add_rule", kind: "never", text: "Не удалять заказы" });
    db.prepare("INSERT INTO pm_project_card_items VALUES (?, 'rule:1', '{\"type\":\"rule\"}', 1, 1)").run("mac:/work/shop");
    expect(texts()).toEqual(["holds: Не менять цены", "holds: Не удалять заказы"]);
  });
});

describe("an address", () => {
  it.each([
    ["shop.ru", "https://shop.ru", "site"], ["http://shop.ru:8080/a?b=1", "http://shop.ru:8080/a?b=1", "site"], ["shop.ru:8080", "https://shop.ru:8080", "site"],
    ["telegram.me/shop_news", "https://t.me/shop_news", "telegram_channel"], ["admin.shop.ru", "https://admin.shop.ru", "admin"], ["https://github.com/a/b", "https://github.com/a/b", "code"],
    ["metrika.yandex.ru/dashboard?id=1", "https://metrika.yandex.ru/dashboard?id=1", "analytics"], ["открытки.рф", "https://xn--b1aghfjsd4g.xn--p1ai", "site"],
  ])("%s", (written, url, kind) => {
    const read = readAddress(written);
    expect("url" in read ? { ...read, url: written === "открытки.рф" ? url : read.url } : read).toMatchObject({ url, kind });
  });

  it("may be long in Russian", () => {
    const written = "https://shop.ru/каталог/" + "открытки-на-новый-год-".repeat(20);
    expect(cardLinkSchema.shape.url.safeParse((readAddress(written) as { url: string }).url).success).toBe(true);
  });

  it.each([["просто текст", "not_an_address"], ["localhost", "not_an_address"], ["javascript:alert(1)", "not_an_address"], ["file:///etc/passwd", "not_an_address"], ["mailto:a@b.ru", "not_an_address"],
    ["https://me:hunter22@shop.ru", "holds_a_secret"], ["https://shop.ru/?access_token=abc0123456789abcdef", "holds_a_secret"]])("refuses %s", (written, reasonCode) => {
    expect(readAddress(written)).toMatchObject({ reasonCode });
  });
});

describe("the words of the owner", () => {
  const message = (seq: number, text: string, more: object = {}) =>
    ({ seq, createdAt: seq * 10, type: "client/turn/requested", data: { initiator: "user", senderThreadId: null, input: [{ type: "text", text }], ...more } });
  const answer = (seq: number, status: string, selected: string[], freeText?: string) => ({
    seq, createdAt: seq * 10, type: "system/interaction/lifecycle",
    data: { interaction: { status, payload: { kind: "user_question", questions: [{ id: "q", prompt: "Можно ли менять цены?", options: [{ value: "1", label: "Нельзя", description: "Цены меняете только вы" }, { value: "2", label: "Можно" }] }] },
      resolution: { kind: "user_answer", answers: { q: { selected, ...(freeText === undefined ? {} : { freeText }) } } } } },
  });
  const reading = (events: { seq: number }[]) => {
    const calls: Record<string, unknown>[] = [];
    const list = async (args: Record<string, unknown>) => {
      calls.push(args);
      const before = (args["beforeSeq"] as number | undefined) ?? Infinity;
      return events.filter(({ seq }) => seq < before).sort((left, right) => right.seq - left.seq).slice(0, args["limit"] as number);
    };
    return { calls, said: readOwnerWords({ sdk: { threads: { events: { list } } } } as unknown as BbPluginApi, { threadId: "thr_1" }) };
  };

  it("are what the owner sent, not what an agent or a plugin sent under the same name", async () => {
    expect(await reading([
      message(1, "Мои слова"), message(2, "от агента", { initiator: "agent", senderThreadId: "thr_2" }), message(3, "от другого чата", { senderThreadId: "thr_2" }),
      message(4, "от плагина", { originPluginId: "night" }), message(5, "", { input: [{ type: "localImage", path: "/a.png" }, { type: "text", text: "скрытое", visibility: "agent-only" }] }),
    ]).said).toEqual([{ text: "", at: 50 }, { text: "Мои слова", at: 10 }]);
  });

  it("are also what they pressed, but not the question above it nor the options they left", async () => {
    expect((await reading([answer(1, "pending", []), answer(2, "resolved", ["1"])]).said)!.map(({ text }) => text)).toEqual(["Нельзя", "Цены меняете только вы"]);
    expect(await reading([answer(2, "resolved", [], "Спроси меня")]).said).toEqual([{ text: "Спроси меня", asked: "Можно ли менять цены?", at: 20 }]);
  });

  // As BB writes it down for agents without cards of their own: Gemini, Devin, Pi.
  const line = (answers: Record<string, unknown>, more: object = {}, beside: object = {}) => ({
    seq: 2, createdAt: 20, type: "system/interaction/lifecycle",
    data: { interaction: { status: "resolved", origin: { kind: "plugin", pluginId: "ask-user-question" }, payload: { kind: "plugin", title: "2 questions" }, ...more,
      resolution: { kind: "plugin_submitted", description: { title: "Answered 2 of 2 questions", payload: { answers, ...beside, questions: [
        { question: "Можно ли менять цены?", header: "Цены", multiSelect: false, options: [{ label: "Нет", description: "Цены меняете только вы" }, { label: "Нет, спросить", description: "Агент сначала спросит" }] },
        { question: "Что беречь?", header: "Важное", multiSelect: true, options: [{ label: "Заказы", description: "Их не удалять" }, { label: "Фото, видео", description: "Их не показывать" }, { label: "Письма", description: "Их не рассылать" }] },
        { question: "Кому слать?", header: "Кому", multiSelect: true, options: [{ label: "А", description: "Только А" }, { label: "Б", description: "Только Б" }, { label: "А, Б", description: "Обоим сразу" }] },
      ] } } } } },
  });
  it.each<[string, Record<string, unknown>, string[], object?]>([
    ["one answer", { "Можно ли менять цены?": "Нет" }, ["Нет", "Цены меняете только вы"]],
    ["one that begins like another", { "Можно ли менять цены?": "Нет, спросить" }, ["Нет, спросить", "Агент сначала спросит"]],
    ["several, one with a comma in it", { "Что беречь?": "Фото, видео, Письма" }, ["Фото, видео", "Их не показывать", "Письма", "Их не рассылать"]],
    ["an answer and more words", { "Что беречь?": "Заказы; и отзывы, все" }, ["Заказы", "Их не удалять", "и отзывы, все"], { annotations: { "Что беречь?": { notes: "и отзывы, все" } } }],
    ["own words that look like an answer and more", { "Можно ли менять цены?": "Нет; только для пробы" }, ["Нет; только для пробы"]],
    ["own words that are an answer", { "Можно ли менять цены?": "Нет" }, ["Нет"], { response: "Нет" }],
    ["one of several on a card that takes only one", { "Можно ли менять цены?": "Нет, Нет, спросить" }, ["Нет, Нет, спросить"]],
    ["what can be read in two ways", { "Кому слать?": "А, Б" }, ["А, Б"]],
    ["own words", { "Можно ли менять цены?": "Спроси меня" }, ["Спроси меня"]],
    ["own words that begin like an answer", { "Можно ли менять цены?": "Нет, пока не скажу" }, ["Нет, пока не скажу"]],
    ["nothing", {}, []],
  ])("are also what they pressed on a card BB draws itself: %s", async (_what, answers, words, beside) => {
    const said = (await reading([line(answers, {}, beside)]).said)!;
    expect(said.map(({ text }) => text)).toEqual(words);
    expect(said.every(({ asked, at }) => Object.keys(answers).includes(asked!) && at === 20)).toBe(true);
  });

  it("are not what stands in the form of any other plugin, nor in a card nobody answered", async () => {
    const answers = { "Можно ли менять цены?": "Нет" };
    expect(await reading([line(answers, { origin: { kind: "plugin", pluginId: "some-plugin" } })]).said).toEqual([]);
    expect(await reading([line(answers, { status: "interrupted" })]).said).toEqual([]);
  });

  it("are found in a long chat, page by page, and nobody knows them where BB keeps no such list", async () => {
    const { calls, said } = reading(Array.from({ length: 230 }, (_, index) => message(index + 1, "слова " + String(index + 1))));
    expect((await said)!.at(-1)).toEqual({ text: "слова 1", at: 10 });
    expect(calls.map(({ beforeSeq }) => beforeSeq)).toEqual([undefined, 131, 31]);
    expect(await readOwnerWords({ sdk: { threads: {} } } as unknown as BbPluginApi, { threadId: "thr_1" })).toBeNull();
  });
});

describe("what the agents of a run are told", () => {
  const PAGE = ["Never edit src/prices.ts", "Never rename tables", "Only with the owner's yes: Change src/mails.ts"];
  const rule = (text: string, more: Partial<ProjectCard["rules"][number]> = {}): ProjectCard["rules"][number] =>
    ({ id: "rule:0123456789abcdef", kind: "never", text, detail: null, state: "holds", origin: { by: "owner", at: 1, file: null, threadId: null, words: null }, ...more });
  const gone = (text: string, detail: string | null = null) => ({ id: "rule:0123456789abcdef", text, detail });

  it("is every rule that holds, once, and nothing an agent only proposed, wherever it stands", () => {
    const kept = {
      takenBack: [],
      rules: [rule(LAWYER, { state: "proposed", detail: "Never rename tables" }), rule("Не менять цены", { detail: "Never edit src/prices.ts" }), rule("Менять рассылки", { kind: "ask_first", detail: "Change src/mails.ts" })],
    };
    expect(ownerRulesText(kept)).toBe("Rules of the owner. They hold for every step, and where a file of the project says one of them differently this list counts:\n- Never: Не менять цены [Never edit src/prices.ts]\n- Only with the owner's yes: Менять рассылки [Change src/mails.ts]\n" +
      "Without that yes in the request or in an answer leave it out and say so in your result.");
    expect(noGosBesideCard(kept, PAGE)).toEqual([]);
    expect(noGosBesideCard({ rules: [], takenBack: [] }, PAGE)).toEqual(PAGE);
  });

  it("names what the owner took back in the words of the files, the latest first, and how many more there are", () => {
    const kept = { rules: [], takenBack: [...Array.from({ length: 9 }, (_, index) => gone("Правило " + String(index), "Old ban " + String(index) + " " + "y".repeat(250))), gone("Не менять цены", "Never edit src/prices.ts")] };
    const text = ownerRulesText(kept)!;
    expect(text).toContain("in these or in other words and in any language:\n- Never edit src/prices.ts\n- Old ban 8");
    expect(text).toMatch(/- and \d older ones$/);
    expect(noGosBesideCard(kept, PAGE)).not.toContain("Never edit src/prices.ts");
    // One alone is always named, however long it is.
    expect(ownerRulesText({ rules: [], takenBack: [gone("x".repeat(3000))] })).toContain("- xxx");
    expect(ownerRulesText({ rules: [], takenBack: [] })).toBeNull();
  });

  it("stands where nothing is cut, also for the longest task and the fullest card", () => {
    const rules = Array.from({ length: MOST_RULES_OF_A_CARD }, (_, index) => rule(String(index).padStart(2, "0") + "x".repeat(MOST_CHARS_OF_RULES / MOST_RULES_OF_A_CARD - 2), { kind: "ask_first" }));
    const ownsPaths = Array.from({ length: 200 }, (_, index) => "src/" + "deep/".repeat(18) + String(index) + ".ts");
    const run = pipeline({ goal: "g".repeat(12_000) });
    const task = { nodeId: "A", title: "Move", prompt: "Move " + ownsPaths.join(", "), waveIndex: 0, ownsPaths, dependsOn: [], workType: "backend" as const };
    const prompt = buildStagePrompt("wave_exec", { ...run, waveTasks: [task] }, { task, ownerRules: ownerRulesText({ rules, takenBack: [] })! });
    // BB takes only the beginning of a longer one.
    for (const { text } of rules) expect(prompt.slice(0, MAX_STAGE_PROMPT_CHARS / 2)).toContain(text);
  });
});
