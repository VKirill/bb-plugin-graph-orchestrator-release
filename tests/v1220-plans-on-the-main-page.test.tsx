// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { BigPlan } from "@/src/contracts/big-plan-schemas";
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import { MainPage } from "@/src/modules/pm-room/ui";
import { announce, bb, bigPlan, inPlan, later, pipeline, planPart, resetBb, slot } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);

let plans: BigPlan[];
let runs: HandoffPipelineRecord[];
const openPage = (subPath = "") => { render(slot(MainPage, { subPath })); };
const plan = (name: string) => screen.findByRole("article", { name });
const rowsIn = (root: Element) => Array.from(root.querySelectorAll(".go-runs-row strong")).map(({ textContent }) => textContent);
const group = (name: string) => screen.queryByRole("region", { name });

beforeEach(() => {
  resetBb();
  bb.projects = [{ id: "P", name: "Касса" }];
  plans = [
    bigPlan({ planId: "blog", title: "Блог", status: "completed", endedAt: 5, parts: [planPart("P1", { status: "done" })] }),
    bigPlan({ planId: "shop", title: "Магазин билетов", parts: [planPart("P1", { status: "done" }), planPart("P2", { status: "working", runId: "shop-p2-1" })] }),
  ];
  runs = [
    pipeline({ runId: "shop-p2-1", title: "Корзина", ...inPlan("shop") }), pipeline({ runId: "shop-p1-1", title: "Каталог", status: "completed", completedAt: 3, ...inPlan("shop") }),
    pipeline({ runId: "blog-p1-1", title: "Статьи", status: "completed", completedAt: 4, ...inPlan("blog", "whole") }),
    pipeline({ runId: "alone", title: "Сама по себе" }), pipeline({ runId: "alone-done", title: "Сделана сама", status: "completed", completedAt: 2 }),
  ];
  bb.answers["bigPlanList"] = () => plans;
  bb.answers["handoffListPipelines"] = ({ status }: { status: string }) => runs.filter((run) => run.status === status);
  bb.answers["handoffGetStatus"] = ({ runId }: { runId: string }) => ({ pipeline: runs.find((run) => run.runId === runId) ?? null, stageThreads: [] });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(cleanup);

describe("big plans on the main page", () => {
  it("stand above the runs, the open ones first, and what has ended behind one line", async () => {
    openPage();
    const open = await plan("Магазин билетов");
    expect(screen.getAllByRole("region").map((region) => region.getAttribute("aria-label")).filter((name) => name !== "Что делается сейчас"))
      .toEqual(["Большие планы", "Ждут вас", "Законченные"]);
    expect(within(open).getByText("Сделано 1 из 2")).toBeTruthy();
    expect(within(open).getByText("Касса")).toBeTruthy();
    const ended = screen.getByText("Блог · готов, сделано 1 из 1").closest("details")!;
    expect(ended.open).toBe(false);
    expect(open.compareDocumentPosition(ended) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("hold their runs, which then stand nowhere else", async () => {
    openPage();
    const shop = await plan("Магазин билетов");
    expect(within(shop).getByText("Работы этого плана: 2")).toBeTruthy();
    expect(rowsIn(shop)).toEqual(["Корзина", "Каталог"]);
    expect(rowsIn(group("Ждут вас")!)).toEqual(["Сама по себе"]);
    expect(rowsIn(group("Законченные")!)).toEqual(["Сделана сама"]);
    expect(rowsIn(document.body)).toHaveLength(runs.length);
  });

  it("hold no run that is only called like one of theirs", async () => {
    runs.push(pipeline({ runId: "shop-invoice", title: "Счёт покупателю" }), pipeline({ runId: "shop-photos", title: "Снимки", status: "completed", completedAt: 1 }));
    openPage("runs/shop-invoice");
    const shop = await plan("Магазин билетов");
    expect(rowsIn(shop)).toEqual(["Корзина", "Каталог"]);
    expect(within(shop).getByText("Работы этого плана: 2").closest("details")!.open).toBe(false);
    expect(rowsIn(group("Ждут вас")!)).toEqual(["Сама по себе", "Счёт покупателю"]);
    expect(rowsIn(group("Законченные")!)).toEqual(["Сделана сама", "Снимки"]);
  });

  it.each([["shop-p1-1", true, false], ["blog-p1-1", false, true], ["alone", false, false]])(
    "open where the chosen run %s is", async (runId, shopIsOpen, blogIsOpen) => {
      openPage("runs/" + runId);
      const shop = within(await plan("Магазин билетов")).getByText("Работы этого плана: 2").closest("details")!;
      expect([shop.open, screen.getByText(/^Блог · /).closest("details")!.open]).toEqual([shopIsOpen, blogIsOpen]);
    });

  it.each([["part", "Попытка оплаты", false], [null, "Сама по себе", true]] as const)("repeat a failed attempt themselves: a run that is %s of one", async (ofPlan, title, canRepeat) => {
    runs = [pipeline({ runId: "shop-p3-1", title, status: "failed", humanStopReason: null, ownerNeed: null, completedAt: 1, ...(ofPlan === null ? {} : inPlan("shop")) })];
    openPage("runs/shop-p3-1");
    const detail = await screen.findByRole("region", { name: "Ход работы" });
    // The hub refuses it: beside the next attempt it would build the same, watched by nobody.
    expect(within(detail).queryByRole("button", { name: "Повторить этап" }) !== null).toBe(canRepeat);
    expect(detail.textContent!.includes("Это была одна из попыток")).toBe(!canRepeat);
  });

  it("are waited for, so that no run jumps from one place to another", async () => {
    const late = later<BigPlan[]>();
    bb.answers["bigPlanList"] = () => late.promise;
    openPage();
    await act(async () => undefined);
    expect(screen.getByText("Загружаем работы…")).toBeTruthy();
    expect(rowsIn(document.body)).toEqual([]);
    await late.resolve(plans);
    expect(rowsIn(group("Ждут вас")!)).toEqual(["Сама по себе"]);
  });

  it("that cannot be read hide no run", async () => {
    bb.answers["bigPlanList"] = () => { throw new Error("offline"); };
    openPage();
    expect((await screen.findByRole("alert")).textContent).toContain("Не удалось загрузить большие планы: offline");
    expect(rowsIn(group("Ждут вас")!)).toEqual(["Корзина", "Сама по себе"]);
    bb.answers["bigPlanList"] = plans;
    fireEvent.click(screen.getByRole("button", { name: "Загрузить ещё раз" }));
    await plan("Магазин билетов");
    expect(rowsIn(group("Ждут вас")!)).toEqual(["Сама по себе"]);
  });

  it("are no empty page also while they have no run, and follow what happens", async () => {
    runs = [];
    plans = [plans[1]!];
    openPage();
    const shop = await plan("Магазин билетов");
    expect(screen.queryByText("Работ пока нет")).toBeNull();
    expect(within(shop).queryByText(/Работы этого плана/)).toBeNull();
    plans = [{ ...plans[0]!, status: "paused" }];
    await announce({ type: "big-plan.updated", planId: "shop" });
    expect(within(shop).getByText("Пауза", { selector: "span" })).toBeTruthy();
  });
});
