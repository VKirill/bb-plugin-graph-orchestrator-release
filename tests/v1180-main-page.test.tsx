// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import { forgetWhatIsKnown, GraphOrchDirectiveCard, MainPage, placeInMainPage, subPathOf } from "@/src/modules/pm-room/ui";
import { announce, bb, brief, callsOf, pipeline, resetBb, slot } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);

let runs: HandoffPipelineRecord[];
/** BB as it is: going somewhere changes the address, and the page gets it encoded. */
function openPage(subPath = ""): void {
  const view = render(slot(MainPage, { subPath }));
  bb.navigate.toPluginPanel.mockImplementation((_path: string, options?: { subPath?: string }) => {
    view.rerender(slot(MainPage, { subPath: (options?.subPath ?? "").split("/").map(encodeURIComponent).join("/") }));
  });
}
const rows = () => screen.queryAllByRole("button").filter((button) => button.classList.contains("go-runs-row"));
const titles = () => rows().map((row) => row.querySelector("strong")!.textContent);

beforeEach(() => {
  resetBb();
  bb.projects = [{ id: "P", name: "Магазин" }];
  runs = [
    pipeline({ runId: "done-old", title: "Old done", status: "completed", completedAt: 10, projectId: "Q" }),
    pipeline({ runId: "failed", title: "Failed", status: "failed", updatedAt: 20 }),
    pipeline({ runId: "done-new", title: "New done", status: "completed", completedAt: 30 }),
    pipeline({ runId: "paused", title: "Paused", status: "paused" }),
    pipeline({ runId: "at-work", title: "At work", status: "running" }),
    pipeline({ runId: "waits", title: "Waits", status: "awaiting_human" }),
  ];
  bb.answers["handoffListPipelines"] = ({ status, limit }: { status: string; limit: number }) => runs.filter((run) => run.status === status).slice(0, limit);
  bb.answers["handoffGetStatus"] = ({ runId }: { runId: string }) => ({ pipeline: runs.find((run) => run.runId === runId) ?? null, stageThreads: [] });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(cleanup);

describe("the runs of every project", () => {
  it("stand in the order in which the owner is needed, each with its project", async () => {
    openPage();
    await screen.findByText("Waits");
    expect(titles()).toEqual(["Waits", "At work", "Paused", "New done", "Failed", "Old done"]);
    expect(screen.getAllByRole("region").map((group) => group.getAttribute("aria-label"))).toEqual(["Ждут вас", "Идут сейчас", "Законченные"]);
    expect(rows()[0]!.textContent).toContain("Магазин");
    // BB does not know this one by name.
    expect(rows()[5]!.textContent).toContain("Q · ");
    expect(callsOf("handoffListPipelines").every((input) => !("projectId" in input))).toBe(true);
  });

  it("that stopped days ago wait folded away and ask for nothing", async () => {
    vi.setSystemTime(4 * 24 * 60 * 60_000);
    openPage();
    await screen.findByText("Давно без движения: 2");
    expect(screen.queryByRole("region", { name: "Ждут вас" })).toBeNull();
    expect(screen.getByText("Waits").closest("details")?.open).toBe(false);
    expect(screen.getByText("Paused").closest("details")?.open).toBe(false);
    // One that is at work is never forgotten: its agents may think for long.
    expect(screen.getByText("At work").closest("details")).toBeNull();
  });

  it("show the chosen one with its question, and the way back", async () => {
    openPage();
    fireEvent.click((await screen.findByText("Waits")).closest("button")!);
    expect(await screen.findByText("Blue or green?")).toBeTruthy();
    expect(rows().find((row) => row.getAttribute("aria-current") === "true")?.textContent).toContain("Waits");
    expect(document.querySelector(".go-runs-chosen")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "← Все работы" }));
    expect(screen.queryByText("Blue or green?")).toBeNull();
    expect(document.querySelector(".go-runs-chosen")).toBeNull();
  });

  it.each([[-431, 1], [120, 0]])("open with their beginning in sight: a run that begins at %i is scrolled to %i time(s)", async (top, times) => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    const measured = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return { top: this.classList.contains("go-runs-detail") ? top : 60 } as DOMRect;
    });
    openPage();
    fireEvent.click((await screen.findByText("Old done")).closest("button")!);
    await screen.findByRole("button", { name: "← Все работы" });
    expect(scrolled.mock.calls).toEqual(Array.from({ length: times }, () => [{ block: "start" }]));
    measured.mockRestore();
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  });

  it("follow what happens, and say when older ones are left out", async () => {
    openPage();
    await screen.findByText("Waits");
    runs = Array.from({ length: 60 }, (_, index) => pipeline({ runId: "r" + String(index), title: "Run " + String(index), status: "completed", completedAt: 100 - index }));
    await announce({ type: "handoff.pipeline.updated", runId: "waits" });
    expect(titles()).toHaveLength(20);
    fireEvent.click(screen.getByRole("button", { name: "Показать ещё 30" }));
    expect(titles()).toHaveLength(50);
    expect(screen.getByText("Более старые работы здесь не показаны.")).toBeTruthy();
  });

  it("say how one begins when there is none, and a failed reading is not taken for that", async () => {
    runs = [];
    openPage();
    await screen.findByText("Работ пока нет");
    fireEvent.click(screen.getByRole("button", { name: "Посмотреть предложения" }));
    expect(await screen.findByText("Ждут вашего одобрения")).toBeTruthy();
    cleanup();
    forgetWhatIsKnown();
    bb.answers["handoffListPipelines"] = () => { throw new Error("offline"); };
    openPage();
    expect((await screen.findByRole("alert")).textContent).toContain("Не удалось загрузить список работ: offline");
    expect(screen.queryByText("Работ пока нет")).toBeNull();
  });
});

describe("the address of the page", () => {
  it("leads to a tab or a run and back, and an unknown one to the list", () => {
    for (const place of [{ tab: "runs" }, { tab: "runs", runId: "run 1é" }, { tab: "runs", runId: "feature/cart" }, { tab: "project" }, { tab: "memory" }, { tab: "night" }] as const) {
      const encoded = subPathOf(place).split("/").map((part, index) => (index === 0 ? part : encodeURIComponent(part))).join("/");
      expect(placeInMainPage(encoded)).toEqual(place);
    }
    for (const unknown of ["", "spec-planner", "runs/", "runs/%E0%A4%A", "runs/feature/%E0%A4%A", "review-gate/x"]) expect(placeInMainPage(unknown)).toEqual({ tab: "runs" });
  });

  it("opens the tab it names, and the tabs change it", async () => {
    openPage("night");
    const tab = (name: string) => screen.getByRole("tab", { name });
    expect(tab("Ночной разбор").getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(tab("Ночной разбор"), { key: "Home" });
    expect(tab("Работы").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab("Работы"));
    expect(bb.navigate.toPluginPanel).toHaveBeenLastCalledWith("graph-orchestrator", { subPath: "runs" });
    await screen.findByText("Waits");
  });

  it("is the one the chat card uses for its run", async () => {
    render(slot(GraphOrchDirectiveCard, { attributes: { run: "waits" }, message: { id: "m" } }));
    fireEvent.click(await screen.findByRole("button", { name: "Полная панель" }));
    const [path, { subPath }] = bb.navigate.toPluginPanel.mock.calls[0] as [string, { subPath: string }];
    expect(path).toBe("graph-orchestrator");
    cleanup();
    openPage(subPath);
    expect(await screen.findByText("Blue or green?")).toBeTruthy();
  });

  it("is the one with the start button when the chat card sends the owner there for it", async () => {
    bb.answers["pmListDiscoveryBriefs"] = [brief({ briefId: "b1", status: "approved", startPending: true })];
    render(slot(GraphOrchDirectiveCard, { attributes: { run: "not-begun", brief: "b1" }, message: { id: "m" } }));
    await screen.findByText(/Причина и кнопка запуска в панели/);
    fireEvent.click(screen.getByRole("button", { name: "Открыть панель" }));
    expect(bb.navigate.toPluginPanel).toHaveBeenLastCalledWith("graph-orchestrator", { subPath: "project" });
  });

  it("an old card with an approved proposal does not claim that nobody ever worked on it", async () => {
    bb.answers["pmListDiscoveryBriefs"] = [brief({ briefId: "b1", status: "approved" })];
    render(slot(GraphOrchDirectiveCard, { attributes: { run: "by-hand", brief: "b1" }, message: { id: "m" } }));
    expect((await screen.findByText(/Предложение одобрено/)).textContent).toContain("работы по нему здесь нет");
  });
});

it("nothing the page adds needs more than a narrow phone", () => {
  const [, styles = ""] = readFileSync("app.css", "utf8").split(/\/\* main page: (?:start|end) \*\//);
  expect(styles).toContain(".go-runs-row");
  // Two columns only where the container is wide; the condition itself is no width of anything.
  const lengths = [...styles.replace(/@container \([^)]*\)/g, "").matchAll(/(?:size|width|columns|basis|flex)\s*:[^;]*?(\d+)px/g)].map((match) => Number(match[1]));
  expect(Math.max(...lengths)).toBeLessThanOrEqual(360);
  expect(styles.replace(/@container[\s\S]*?\n\}\n/g, "")).not.toMatch(/fr\) minmax/);
});

it("the page is what BB opens", async () => {
  openPage();
  await waitFor(() => expect(within(screen.getByRole("tablist")).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Работы", "Проект и предложения", "Память", "Ночной разбор"]));
  expect(readFileSync("app.tsx", "utf8")).toContain("component: MainPage");
});
