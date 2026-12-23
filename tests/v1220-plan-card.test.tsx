// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { BigPlan } from "@/src/contracts/big-plan-schemas";
import { PART_NOTES } from "@/src/modules/big-plan";
import { GraphPlanDirectiveCard } from "@/src/modules/big-plan/ui";
import { announce, bb, bigPlan, callsOf, inPlan, pipeline, planPart, resetBb, slot } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);

let plan: BigPlan;
const card = (id = plan.planId, threadId = "A") => render(slot(GraphPlanDirectiveCard, { attributes: { id }, message: { id: "m", threadId } }));
const button = (name: string) => screen.findByRole<HTMLButtonElement>("button", { name });
const PAY = planPart("pay", { title: "Оплатить домен", kind: "owner", task: "Откройте кабинет и оплатите.", status: "working", waitsFor: "owner" });

/** Texts are kept by plan for as long as the page lives, so every test has a plan of its own. */
let plans = 0;
beforeEach(() => {
  resetBb();
  plan = bigPlan({
    planId: "shop-" + String(++plans), updatedAt: 7,
    parts: [
      planPart("P1", { title: "Каталог", status: "done" }), planPart("P2", { title: "Корзина", status: "working", runId: "shop-p2-1" }), PAY,
      planPart("P4", { title: "Письма" }),
    ],
  });
  bb.answers["bigPlanGet"] = ({ planId }: { planId: string }) => (planId === plan.planId ? plan : null);
  bb.answers["bigPlanChange"] = { ok: true, reasonCode: "reported", plan: null };
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(cleanup);

describe("the card of a big plan", () => {
  it("says how far it is and what is being done, with the way to its run", async () => {
    card();
    await screen.findByText("Магазин билетов");
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("1");
    expect(screen.getByText("Сделано 1 из 4")).toBeTruthy();
    const now = screen.getByRole("region", { name: "Что делается сейчас" });
    expect(within(now).getByText("Корзина")).toBeTruthy();
    expect(within(now).queryByText("Оплатить домен")).toBeNull();
    fireEvent.click(within(now).getByRole("button", { name: "Открыть работу" }));
    expect(bb.navigate.toPluginPanel).toHaveBeenCalledWith("graph-orchestrator", { subPath: "runs/shop-p2-1" });
  });

  it("keeps all parts folded away, each with its state in words", async () => {
    card();
    const all = (await screen.findByText("Все части плана: 4")).closest("details")!;
    expect(all.open).toBe(false);
    expect(within(all).getAllByRole("listitem", { hidden: true }).map(({ textContent }) => textContent))
      .toEqual(["Каталог сделано", "Корзина в работе", "Оплатить домен нужно от вас", "Письма впереди"]);
  });

  it("follows its own plan, and time also when nothing happens", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"], now: 60_000 });
    card();
    await screen.findByText("Идёт 1 мин");
    plan = { ...plan, parts: plan.parts.map((part) => ({ ...part, status: "done", waitsFor: null })) };
    await announce({ type: "big-plan.updated", planId: "another" });
    expect(screen.getByText("Сделано 1 из 4")).toBeTruthy();
    await announce({ type: "big-plan.updated", planId: plan.planId });
    expect(screen.getByText("Сделано 4 из 4")).toBeTruthy();
    act(() => { vi.advanceTimersByTime(3 * 60 * 60_000); });
    expect(screen.getByText("Идёт 3 ч")).toBeTruthy();
    vi.useRealTimers();
  });

  it("asks nothing and offers nothing once the plan has ended", async () => {
    plan = { ...plan, status: "closed", endedAt: 9 };
    card();
    await screen.findByText("Закрыт");
    expect(screen.queryByText("Нужно от вас")).toBeNull();
    expect(screen.queryAllByRole("button")).toEqual([]);
  });

  it("tells a plan that is not there from one nobody could ask for", async () => {
    card("gone");
    await screen.findByText("Плана с таким номером нет.");
    cleanup();
    card("");
    await screen.findByText(/нет верного номера плана/);
    expect(callsOf("bigPlanGet")).toEqual([{ planId: "gone" }]);
    cleanup();
    bb.answers["bigPlanGet"] = () => { throw new Error("offline"); };
    card();
    expect((await screen.findByRole("alert")).textContent).toContain("Не удалось узнать состояние плана: offline");
    bb.answers["bigPlanGet"] = plan;
    fireEvent.click(await button("Проверить ещё раз"));
    await screen.findByText("Магазин билетов");
  });

  it("leads to the chat of the plan from everywhere else", async () => {
    card(plan.planId, "B");
    fireEvent.click(await button("Открыть чат плана"));
    expect(bb.navigate.toThread).toHaveBeenCalledWith("A", { split: true });
    cleanup();
    card();
    await screen.findByText("Магазин билетов");
    expect(screen.queryByRole("button", { name: "Открыть чат плана" })).toBeNull();
  });
});

describe("what is needed from the owner", () => {
  const need = async (title = "Оплатить домен") => within(await screen.findByRole("group", { name: title }));

  it("stands with what to do, and goes back with a few words and the state it was seen in", async () => {
    card();
    const pay = await need();
    expect(pay.getByText("Откройте кабинет и оплатите.")).toBeTruthy();
    expect(screen.getByText(/Ключи и пароли сюда не пишите/)).toBeTruthy();
    fireEvent.change(pay.getByRole("textbox"), { target: { value: " Адрес shop.example " } });
    fireEvent.click(pay.getByRole("button", { name: "Сделано" }));
    await screen.findByText("Записано, спасибо.");
    expect(callsOf("bigPlanChange")).toEqual([{ planId: plan.planId, action: "report", partId: "pay", note: "Адрес shop.example", seenUpdatedAt: 7 }]);
    expect(pay.getByRole<HTMLTextAreaElement>("textbox").value).toBe("");
  });

  it("needs no words where something was done, but an answer needs one", async () => {
    plan = { ...plan, parts: [PAY, planPart("P2", { title: "Корзина", status: "stuck", waitsFor: "owner", note: "Какая валюта?" })] };
    card();
    const asked = await need("Корзина");
    const answer = asked.getByRole<HTMLButtonElement>("button", { name: "Ответить" });
    expect(asked.getByText("Какая валюта?")).toBeTruthy();
    expect(answer.disabled).toBe(true);
    fireEvent.change(asked.getByLabelText("Ваш ответ"), { target: { value: "Рубли" } });
    expect(answer.disabled).toBe(false);
    fireEvent.click((await need()).getByRole("button", { name: "Сделано" }));
    await waitFor(() => expect(callsOf("bigPlanChange")).toEqual([{ planId: plan.planId, action: "report", partId: "pay", seenUpdatedAt: 7 }]));
    await act(async () => undefined);
  });

  it("offers another try instead of calling finished what is not there", async () => {
    plan = { ...plan, parts: [planPart("P2", { title: "Корзина", status: "stuck", waitsFor: "owner", note: "Its run failed twice." })] };
    card();
    const stuck = await need("Корзина");
    expect(stuck.queryByRole("textbox")).toBeNull();
    expect(stuck.queryByRole("button", { name: "Сделано" })).toBeNull();
    fireEvent.click(stuck.getByRole("button", { name: "Попробовать ещё раз" }));
    await screen.findByText("Эта часть начнётся снова.");
    expect(callsOf("bigPlanChange")).toEqual([{ planId: plan.planId, action: "again", partId: "P2", seenUpdatedAt: 7 }]);
  });

  it("keeps the words when the plan has moved on, and shows it anew", async () => {
    bb.answers["bigPlanChange"] = () => { plan = { ...plan, updatedAt: 8 }; return { ok: false, reasonCode: "plan_moved_on", message: "The plan has changed.", plan: null }; };
    card();
    const pay = await need();
    fireEvent.change(pay.getByRole("textbox"), { target: { value: "Оплатил" } });
    fireEvent.click(pay.getByRole("button", { name: "Сделано" }));
    expect((await screen.findByRole("alert")).textContent).toContain("план ушёл дальше");
    expect(pay.getByRole<HTMLTextAreaElement>("textbox").value).toBe("Оплатил");
    fireEvent.click(pay.getByRole("button", { name: "Сделано" }));
    await waitFor(() => expect(callsOf("bigPlanChange").at(-1)).toMatchObject({ seenUpdatedAt: 8 }));
    await act(async () => undefined);
  });

  it("does not send a text to another task of the same part", async () => {
    const asks = (task: string) => { plan = { ...plan, parts: [{ ...PAY, task }] }; };
    asks("Пришлите адрес.");
    card();
    fireEvent.change((await need()).getByRole("textbox"), { target: { value: "old.example" } });
    asks("Пришлите новый адрес.");
    await announce({ type: "big-plan.updated", planId: plan.planId });
    expect((await need()).getByText("Пришлите новый адрес.")).toBeTruthy();
    expect((await need()).getByRole<HTMLTextAreaElement>("textbox").value).toBe("");
  });

  it("does not send a text to another question of the same part", async () => {
    const asks = (note: string) => { plan = { ...plan, parts: [planPart("P2", { title: "Корзина", status: "stuck", waitsFor: "owner", note })] }; };
    asks("Какая валюта?");
    card();
    fireEvent.change((await need("Корзина")).getByRole("textbox"), { target: { value: "Рубли" } });
    asks("Сколько товаров?");
    await announce({ type: "big-plan.updated", planId: plan.planId });
    expect((await need("Корзина")).getByRole<HTMLTextAreaElement>("textbox").value).toBe("");
  });
});

describe("the yes to a finished plan", () => {
  const whole = (deliveryTarget: Parameters<typeof inPlan>[2]) => pipeline({ runId: "shop-whole-1", ...inPlan(plan.planId, "whole", deliveryTarget) });
  const waits = () => within(screen.getByRole("group", { name: "Магазин билетов" }));
  beforeEach(() => {
    plan = {
      ...plan, branch: "plan/" + plan.planId,
      parts: [planPart("whole", { title: "Проверка всего целиком", status: "stuck", waitsFor: "owner", runId: "shop-whole-1", note: PART_NOTES.needs_yes })],
    };
    bb.answers["handoffGetStatus"] = () => ({ pipeline: whole("merge-to-main-and-push"), stageThreads: [] });
    bb.answers["bigPlanChange"] = { ok: true, reasonCode: "approved", plan: null };
  });

  it("is given only by a second press, and says before that people may see it at once", async () => {
    card();
    const first = await button("Выложить");
    expect(waits().getByText(/Если сайт или приложение обновляется из неё, изменения сразу увидят люди/)).toBeTruthy();
    expect(waits().queryByRole("textbox")).toBeNull();
    fireEvent.click(first);
    // Only what is asked for stands out. A "no" that looked like it was easily taken for the yes.
    expect([first, await button("Да, выложить"), await button("Нет")].map(({ className }) => className.includes("primary"))).toEqual([true, false, false]);
    fireEvent.click(await button("Нет"));
    expect(screen.queryByRole("button", { name: "Да, выложить" })).toBeNull();
    fireEvent.click(first);
    expect(callsOf("bigPlanChange")).toEqual([]);
    fireEvent.click(await button("Да, выложить"));
    await waitFor(() => expect(callsOf("bigPlanChange")).toEqual([{ planId: plan.planId, action: "approve", partId: "whole", seenUpdatedAt: 7 }]));
    await act(async () => undefined);
  });

  it.each([
    // Without GitHub no button follows, so none is promised.
    ["open-pr", /в основную версию проекта ещё ничего не попадёт.*если проект есть на GitHub, появится кнопка «Выложить»/],
    ["push-branch", /В основную версию проекта она не войдёт/],
    ["commit-only", /В основную версию проекта она не войдёт и никуда не отправится/],
  ] as const)("does not sound like a release where nothing is released: %s", async (target, follows) => {
    bb.answers["handoffGetStatus"] = { pipeline: whole(target), stageThreads: [] };
    card();
    fireEvent.click(await button("Принять работу"));
    expect(waits().getByText(follows)).toBeTruthy();
    expect(await button("Да, принять")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Выложить|выложить/ })).toBeNull();
  });

  it("cannot be given while nobody can say what follows", async () => {
    bb.answers["handoffGetStatus"] = () => { throw new Error("offline"); };
    card();
    await screen.findByText(/Не удалось узнать, что будет после вашего «да»: offline/);
    expect(screen.queryByRole("button", { name: /Выложить|Принять/ })).toBeNull();
    // Another run that only has the name of this one says nothing about the plan.
    bb.answers["handoffGetStatus"] = { pipeline: pipeline({ runId: "shop-whole-1" }), stageThreads: [] };
    fireEvent.click(await button("Проверить ещё раз"));
    await act(async () => undefined);
    expect(screen.queryByRole("button", { name: /Выложить|Принять/ })).toBeNull();
    bb.answers["handoffGetStatus"] = { pipeline: whole("commit-only"), stageThreads: [] };
    fireEvent.click(await button("Проверить ещё раз"));
    expect(await button("Принять работу")).toBeTruthy();
  });

  it("has to be asked for anew when the work was done anew", async () => {
    card();
    fireEvent.click(await button("Выложить"));
    plan = { ...plan, parts: [{ ...plan.parts[0]!, runId: "shop-whole-2" }] };
    await announce({ type: "big-plan.updated", planId: plan.planId });
    await button("Выложить");
    expect(screen.queryByRole("button", { name: "Да, выложить" })).toBeNull();
  });
});

describe("the buttons of the whole plan", () => {
  it("pause and go on", async () => {
    card();
    fireEvent.click(await button("Пауза"));
    await waitFor(() => expect(callsOf("bigPlanChange").at(-1)).toMatchObject({ action: "pause" }));
    plan = { ...plan, status: "paused" };
    await announce({ type: "big-plan.updated", planId: plan.planId });
    fireEvent.click(await button("Продолжить"));
    await waitFor(() => expect(callsOf("bigPlanChange").at(-1)).toMatchObject({ action: "resume" }));
    await act(async () => undefined);
  });

  it("close it only after a second yes", async () => {
    card();
    fireEvent.click(await button("Закрыть план"));
    fireEvent.click(await button("Нет"));
    expect(screen.queryByRole("button", { name: "Да, закрыть" })).toBeNull();
    expect(callsOf("bigPlanChange")).toEqual([]);
    fireEvent.click(await button("Закрыть план"));
    fireEvent.click(await button("Да, закрыть"));
    await screen.findByText("План закрыт.");
    expect(callsOf("bigPlanChange")).toEqual([{ planId: plan.planId, action: "close", seenUpdatedAt: 7 }]);
  });
});
