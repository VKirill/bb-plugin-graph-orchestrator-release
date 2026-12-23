// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { BigPlan } from "@/src/contracts/big-plan-schemas";
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { PART_NOTES } from "@/src/modules/big-plan";
import { NewThreadRightSidebarPanel, ThreadRightSidebarPanel } from "@/src/modules/pm-room/ui";
import { announce, bb, bigPlan, brief, callsOf, composerOf, inPlan, passport, pipeline, planPart, resetBb, slot, stageThread, unfold } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);

let plans: BigPlan[];
let runs: HandoffPipelineRecord[];
let records: Record<string, HandoffStageThreadRecord[]>;
const HOUR = 60 * 60_000;
const NOW = 100 * HOUR;
const group = (name: string) => screen.findByRole("region", { name });
const button = (name: string | RegExp) => screen.findByRole<HTMLButtonElement>("button", { name });
const open = (threadId = "A") => render(slot(ThreadRightSidebarPanel, { threadId }));
const task = (nodeId: string, title: string) => ({ nodeId, title, description: "", waveIndex: 0, dependsOn: [], files: [], doneWhen: [] }) as unknown as HandoffPipelineRecord["waveTasks"][number];
const PAY = planPart("pay", { title: "Ключ для оплаты", kind: "owner", task: "Создайте ключ.", status: "working", waitsFor: "owner" });

beforeEach(() => {
  resetBb();
  vi.setSystemTime(NOW);
  bb.projectOfThread = { A: "P" };
  bb.projects = [{ id: "P", name: "Клиенты" }];
  bb.composer = composerOf("A", "P");
  plans = [];
  runs = [];
  records = {};
  bb.answers["bigPlanList"] = () => plans;
  bb.answers["bigPlanChange"] = { ok: true, reasonCode: "reported", plan: null };
  bb.answers["handoffListPipelines"] = ({ status }: { status: string }) => runs.filter((run) => run.status === status);
  bb.answers["handoffGetStatus"] = ({ runId }: { runId: string }) => ({ pipeline: runs.find((run) => run.runId === runId) ?? null, stageThreads: records[runId] ?? [] });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(cleanup);

/** A shop of ten parts, two hours under way, whose cart is being written. */
function shopIsBuilt(): void {
  const done = ["Каталог", "Корзина", "Вход"].map((title) => planPart(title, { title, status: "done" }));
  const ahead = ["Письма", "Отзывы", "Поиск", "Скидки", "Проверка всего целиком"].map((title) => planPart(title, { title }));
  plans = [bigPlan({ createdAt: NOW - 2 * HOUR, parts: [...done, planPart("P4", { title: "Личный кабинет", status: "working", runId: "shop-p4-1" }), PAY, ...ahead] })];
  runs = [pipeline({ runId: "shop-p4-1", title: "Личный кабинет", stage: "wave_exec", status: "running", createdAt: NOW - HOUR, ...inPlan("shop") })];
  records = { "shop-p4-1": [
    stageThread("spec_architect", "architect"),
    stageThread("wave_exec", "coder", { status: "running", verdict: null, model: "claude-opus-5-6", createdAt: NOW - 4 * 60_000 }),
  ] };
}

describe("the panel opens at what is going on", () => {
  it("with the plan of this chat: how far, at which stage, who works on it, what is done and what comes", async () => {
    shopIsBuilt();
    open();
    expect(screen.getByRole("tab", { name: "Сейчас" }).getAttribute("aria-selected")).toBe("true");
    const here = within(await group("В этом чате"));
    expect(here.getByText("идёт 2 ч")).toBeTruthy();
    expect(here.getByText("3 из 10")).toBeTruthy();
    expect(here.getByText("Сейчас: Личный кабинет")).toBeTruthy();
    expect((await here.findByRole("list", { name: "Этапы" })).textContent).toBe("✓ ПланКодТестыПроверкаГотово");
    expect(here.getByRole("list", { name: "Этапы" }).querySelector("[aria-current]")!.textContent).toBe("Код");
    expect(here.getByRole("list", { name: "Кто работает" }).textContent).toContain("Пишет код · Claude Opus 5.6 · 4 мин");
    fireEvent.click(here.getByRole("button", { name: /^Открыть чат: Пишет код/ }));
    expect(bb.navigate.toThread).toHaveBeenCalledWith("thr_coder", { split: true });
    const marks = here.getAllByRole("img").map((mark) => mark.textContent! + mark.nextElementSibling!.textContent!);
    expect(marks.slice(0, 7)).toEqual(["✓Каталог", "✓Корзина", "✓Вход", "●Личный кабинет", "○Ключ для оплаты — нужно от вас", "○Письма", "○Отзывы"]);
    expect(here.getByText("и ещё 3 части впереди").closest("details")!.open).toBe(false);
  });

  it("with what is needed from the owner on top, which is not there when nothing is", async () => {
    shopIsBuilt();
    const view = open();
    const asked = await group("Нужно от вас");
    expect(asked.compareDocumentPosition(await group("В этом чате")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(within(asked).getByRole("button", { name: "Спросить в чате" }));
    await waitFor(() => expect(bb.composer!.replace.mock.calls[0]![0].text).toContain("Помоги мне с шагом «Ключ для оплаты»"));
    expect(bb.composer!.submit).not.toHaveBeenCalled();
    fireEvent.click(within(asked).getByRole("button", { name: "Сделано" }));
    // The card is gone once the plan was read again; what came of the press stays.
    plans = [{ ...plans[0]!, parts: plans[0]!.parts.filter(({ partId }) => partId !== "pay") }];
    await screen.findByText("Записано, спасибо.");
    await waitFor(() => expect(screen.queryByRole("region", { name: "Нужно от вас" })).toBeNull());
    expect(screen.getByText("Записано, спасибо.")).toBeTruthy();
    expect(callsOf("bigPlanChange")).toEqual([{ planId: "shop", action: "report", partId: "pay", seenUpdatedAt: 1 }]);
    view.unmount();
  });

  it("with a run by itself in the same way, its tasks as the list", async () => {
    runs = [pipeline({ runId: "cart", title: "Корзина", stage: "wave_exec", status: "running", parentThreadId: "A", waveTasks: [task("K1", "Кнопка"), task("K2", "Сумма"), task("K3", "Письмо")] })];
    records = { cart: [stageThread("wave_exec", "one", { nodeId: "K1" }), stageThread("wave_exec", "two", { nodeId: "K2", status: "running", verdict: null })] };
    open();
    const card = within(await screen.findByRole("article", { name: "Корзина" }));
    await card.findByText("1 из 3");
    expect(card.getAllByRole("img").map((mark) => mark.textContent! + mark.nextElementSibling!.textContent!)).toEqual(["✓Кнопка", "●Сумма", "○Письмо"]);
    expect(card.getByRole("button", { name: "Пауза" })).toBeTruthy();
    // Every chat of every round is for whoever asks for it.
    expect(card.queryByRole("group", { name: "Чаты этапов" })).toBeNull();
    unfold("Подробнее");
    expect(within(card.getByRole("group", { name: "Чаты этапов" })).getAllByRole("button")).toHaveLength(2);
  });

  it("with the question of a run above, and beside its progress no second set of buttons", async () => {
    runs = [pipeline({ runId: "cart", title: "Корзина", parentThreadId: "A", updatedAt: NOW })];
    records = { cart: [stageThread("review_fanout", "code-critic"), stageThread("merge_judge", "judge")] };
    open();
    expect((await group("Нужно от вас")).textContent).toContain("Blue or green?");
    await button("Принять и завершить");
    expect((await group("В этом чате")).textContent).toContain("вопрос выше");
    expect(screen.getAllByRole("button", { name: "Закрыть, больше не нужно" })).toHaveLength(1);
  });

  it("with the yes to a finished plan under the name of the plan, and a way to look at it first", async () => {
    plans = [bigPlan({ parts: [planPart("whole", { title: "Проверка всего целиком", status: "stuck", waitsFor: "owner", runId: "shop-whole-1", note: PART_NOTES.needs_yes })] })];
    runs = [pipeline({ runId: "shop-whole-1", updatedAt: NOW, ...inPlan("shop", "whole") })];
    open();
    const asked = await group("Нужно от вас");
    expect(within(asked).getByText("Магазин билетов: всё готово")).toBeTruthy();
    expect(await within(asked).findByRole("button", { name: "Принять работу" })).toBeTruthy();
    fireEvent.click(within(asked).getByRole("button", { name: "Спросить в чате" }));
    await waitFor(() => expect(bb.composer!.replace.mock.calls[0]![0].text).toContain("где посмотреть, что получилось"));
    await act(async () => undefined);
  });

  it("with a proposal, and counts everything that is asked", async () => {
    shopIsBuilt();
    bb.answers["pmListDiscoveryBriefs"] = [brief()];
    open();
    expect((await group("Нужно от вас")).querySelector(".go-panel-group-head span")!.textContent).toBe("2");
    expect(await button("Одобрить и запустить")).toBeTruthy();
  });
});

describe("what goes on elsewhere", () => {
  it("is one line each and leads to its chat", async () => {
    plans = [bigPlan({ parentThreadId: "B", createdAt: NOW - HOUR })];
    runs = [pipeline({ runId: "head", title: "Шапка сайта", stage: "review_fanout", status: "running", parentThreadId: "C", createdAt: NOW - 6 * 60_000 })];
    open();
    const lines = within(await group("В других чатах проекта")).getAllByRole("button");
    expect(lines.map(({ textContent }) => textContent)).toEqual(["Магазин билетовПлан, сделано 0 из 2 · 1 ч›", "Шапка сайтаПроверка · 6 мин›"]);
    for (const line of lines) fireEvent.click(line);
    expect(bb.navigate.toThread.mock.calls.map(([thread]) => thread)).toEqual(["B", "C"]);
  });

  it("that has ended is folded, and what stands still for days beside it", async () => {
    runs = [
      pipeline({ runId: "old", title: "Старая", status: "paused", updatedAt: 1 }),
      ...Array.from({ length: 12 }, (_, index) => pipeline({ runId: "r" + String(index), title: "Работа " + String(index), status: "completed", completedAt: NOW - index })),
    ];
    open();
    await screen.findByText("Закончено");
    expect(screen.getByText("12 работ")).toBeTruthy();
    expect(screen.queryByText("Работа 0")).toBeNull();
    unfold("Закончено");
    expect(screen.getAllByText(/^Работа \d+$/)).toHaveLength(10);
    fireEvent.click(await button("Показать ещё 2"));
    expect(screen.getAllByText(/^Работа \d+$/)).toHaveLength(12);
    unfold("Давно без движения");
    expect(screen.getByText("Старая")).toBeTruthy();
  });
});

describe("a chat in which nothing goes on", () => {
  const ideas = ["Промокоды", "Отзывы", "Рассылка", "Поиск"].map((title, index) => ({ id: "IDEA-000" + String(index), title, summary: "", status: "backlog" as const }));

  it("offers the first three things to do, which write a sentence and send nothing", async () => {
    bb.answers["pmGetProjectPassport"] = passport("P", { ideas });
    open();
    const here = within(await group("В этом чате"));
    expect(here.getByText(/Здесь сейчас ничего не делается/)).toBeTruthy();
    const offers = await here.findAllByRole("button", { name: /^Взять в работу/ });
    expect(offers.map((offer) => offer.getAttribute("aria-label"))).toEqual(["Взять в работу: Промокоды", "Взять в работу: Отзывы", "Взять в работу: Рассылка"]);
    fireEvent.click(offers[0]!);
    await screen.findByText("Текст вставлен в поле ввода.");
    expect(bb.composer!.replace.mock.calls[0]![0].text).toContain("Возьми в работу идею «Промокоды»");
    expect(bb.composer!.submit).not.toHaveBeenCalled();
  });

  it("does not say so before it is known", async () => {
    bb.answers["bigPlanList"] = () => new Promise(() => undefined);
    open();
    await act(async () => undefined);
    expect(screen.getByText("Узнаём, что сейчас происходит…")).toBeTruthy();
    expect(screen.queryByText(/ничего не делается/)).toBeNull();
  });

  it("and that could not be read says that instead", async () => {
    bb.answers["handoffListPipelines"] = () => { throw new Error("offline"); };
    open();
    expect((await screen.findByRole("alert")).textContent).toContain("Не удалось загрузить список работ: offline");
    expect(screen.queryByText(/ничего не делается/)).toBeNull();
  });
});

describe("the project", () => {
  it("is named with its folder, and has all things to do in one list with a way to add one", async () => {
    bb.answers["pmGetProjectPassport"] = passport("P", {
      workspaceRoot: "/work/cakekeeper.ru",
      roadmapMilestones: [{ id: "M1", title: "Корзина", status: "done", rawLine: "-" }, { id: "M2", title: "Письма", status: "pending", rawLine: "-" }],
      ideas: [{ id: "IDEA-0001", title: "Промокоды", summary: "", status: "backlog" }],
    });
    open();
    fireEvent.click(screen.getByRole("tab", { name: "Проект" }));
    await screen.findByText("Клиенты / cakekeeper.ru");
    const list = within(await group("Список дел"));
    expect(list.getAllByRole("button", { name: /^Взять в работу/ }).map((offer) => offer.getAttribute("aria-label"))).toEqual(["Взять в работу: Письма", "Взять в работу: Промокоды"]);
    expect(list.getByText("Уже сделано: 1")).toBeTruthy();
    expect(screen.queryByLabelText("Название")).toBeNull();
    fireEvent.click(list.getByRole("button", { name: "+ добавить" }));
    expect(screen.getByLabelText("Название")).toBeTruthy();
    fireEvent.click(list.getByRole("button", { name: "Что лучше сделать дальше?" }));
    await screen.findByText("Текст вставлен в поле ввода.");
    expect(bb.composer!.submit).not.toHaveBeenCalled();
  });
});

it("a project that is not set up yet has one way to begin, not nine", async () => {
  bb.answers["pmGetProjectPassport"] = passport("P", { onboarded: false });
  open();
  fireEvent.click(screen.getByRole("tab", { name: "Проект" }));
  await screen.findByRole("button", { name: "Подключить проект" });
  expect(screen.getByText(/Агент сам изучит проект/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Сделать/ })).toBeNull();
});

it("without a project it asks for one, and the settings are there all the same", async () => {
  bb.answers["settingsGet"] = null;
  render(slot(NewThreadRightSidebarPanel, { projectId: null }));
  await screen.findByText("Проект не выбран");
  expect(callsOf("handoffListPipelines")).toEqual([]);
  fireEvent.click(screen.getByRole("tab", { name: "Настройки" }));
  await screen.findByText("Утренняя сводка");
  expect(callsOf("dreamerGetDigest")).toEqual([]);
  unfold("Утренняя сводка");
  await screen.findByText(/Новых предложений пока нет/);
});

it("does not say that a paused plan is going on", async () => {
  shopIsBuilt();
  plans = [{ ...plans[0]!, status: "paused" }];
  open();
  expect(await screen.findByText("начато 2 ч назад")).toBeTruthy();
});

it("follows the plan and its run", async () => {
  shopIsBuilt();
  open();
  await screen.findByText("Сейчас: Личный кабинет");
  runs = [{ ...runs[0]!, stage: "stage0_verify", updatedAt: 2 }];
  await announce({ type: "handoff.pipeline.updated", runId: "shop-p4-1" });
  expect(screen.getByRole("list", { name: "Этапы" }).querySelector("[aria-current]")!.textContent).toBe("Тесты");
  plans = [{ ...plans[0]!, parts: plans[0]!.parts.map((part) => ({ ...part, status: "done", waitsFor: null })) }];
  await announce({ type: "big-plan.updated", planId: "shop" });
  expect(screen.getByText("10 из 10")).toBeTruthy();
});

it.each(["big plan", "panel"])("nothing of the %s needs more than a narrow phone", (name) => {
  const [, styles = ""] = readFileSync("app.css", "utf8").split(new RegExp("/\\* " + name + ": (?:start|end) \\*/"));
  const lengths = [...styles.matchAll(/(?:size|width|columns|basis|flex)\s*:[^;]*?(\d+)px/g)].map(([, length]) => Number(length));
  expect(lengths.length).toBeGreaterThan(1);
  expect(Math.max(...lengths)).toBeLessThanOrEqual(200);
});
