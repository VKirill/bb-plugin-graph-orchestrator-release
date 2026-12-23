// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import { HandoffPipelinePanel } from "@/src/modules/execution-pool/ui";
import { controlsOf, GraphOrchDirectiveCard, MainPage, ThreadRightSidebarPanel } from "@/src/modules/pm-room/ui";
import { bb, bigPlan, callsOf, inPlan, pipeline, planPart, resetBb, slot } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);
beforeEach(resetBb);
afterEach(cleanup);

const pullRequest = { url: "https://github.com/invented/shop/pull/7", commit: "a".repeat(40), baseBranch: "main", goesLive: false, releasedAt: null };
const waiting = (extra: Partial<HandoffPipelineRecord> = {}) =>
  pipeline({ stage: "done", status: "completed", humanStopReason: null, ownerNeed: null, completedAt: 1, pullRequest, ...extra });
const shown = () => document.body.textContent ?? "";

function openSidebar(): void {
  bb.projectOfThread = { A: "P" };
  render(slot(ThreadRightSidebarPanel, { threadId: "A" }));
}

describe.each([
  ["chat card", () => { render(slot(GraphOrchDirectiveCard, { attributes: { run: "run" }, message: { id: "m" } })); }],
  ["full panel", () => { render(<HandoffPipelinePanel runId="run" />); }],
  ["side panel", openSidebar],
])("finished work that waits, on the %s", (_name, open) => {
  beforeEach(() => {
    const run = waiting();
    bb.answers["handoffListPipelines"] = ({ waitsForRelease }: { waitsForRelease?: true }) => (waitsForRelease ? [run] : []);
    bb.answers["handoffGetStatus"] = { pipeline: run, stageThreads: [] };
  });

  it("is released after a second yes, and by its own call", async () => {
    bb.answers["handoffRelease"] = { ok: true, reasonCode: "released", pipeline: waiting({ pullRequest: { ...pullRequest, releasedAt: 1 } }) };
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Выложить" }));
    expect(shown()).toContain("Она войдёт в основную версию проекта.");
    expect(callsOf("handoffRelease")).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Да, выложить" }));
    await screen.findByText("Выложено. Работа теперь в основной версии проекта.");
    expect(callsOf("handoffRelease")).toEqual([{ runId: "run" }]);
    expect(callsOf("handoffPauseOrResume")).toEqual([]);
  });

  it("says in Russian why it was not", async () => {
    bb.answers["handoffRelease"] = { ok: false, reasonCode: "release_checks_failed", message: "tests on Windows", pipeline: null };
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Выложить" }));
    fireEvent.click(screen.getByRole("button", { name: "Да, выложить" }));
    expect((await screen.findByRole("alert")).textContent).toContain("на GitHub не прошли проверки");
    expect(shown()).toContain("tests on Windows");
    expect(await screen.findByRole("button", { name: "Выложить" })).toBeTruthy();
  });
});

describe("the sentence beside the button", () => {
  const says = (extra: Partial<HandoffPipelineRecord>) => controlsOf(waiting(extra), []).controls.map((control) => control.says).join();
  const delivery = (ofPlan: "whole" | null) => ({ runWorkspace: { mode: "own", sourcePath: "/p", delivery: { settings: {}, defaultBranch: "main", ofPlan } } as HandoffPipelineRecord["runWorkspace"] });

  it("says that people will see it only where the project goes online from there", () => {
    expect(says({})).not.toContain("к людям");
    expect(says({ pullRequest: { ...pullRequest, goesLive: true } })).toContain("изменения выйдут к людям");
  });

  it("speaks of the whole plan after its last run", () => {
    expect(says(delivery("whole"))).toContain("Весь план сделан и проверен.");
    expect(says(delivery(null))).toContain("Работа сделана и проверена.");
  });

  it("is not there for a run that has nothing to release", () => {
    for (const run of [waiting({ pullRequest: null }), waiting({ pullRequest: { ...pullRequest, releasedAt: 5 } }), waiting({ status: "closed" })]) {
      expect(controlsOf(run, []).controls).toEqual([]);
    }
  });
});

it("the main page keeps it apart until it is released", async () => {
  const runs = [waiting({ runId: "ready", title: "Ready" }), waiting({ runId: "out", title: "Out", pullRequest: { ...pullRequest, releasedAt: 1 } })];
  bb.answers["handoffListPipelines"] = ({ status }: { status: string }) => runs.filter((run) => run.status === status);
  render(slot(MainPage, { subPath: "" }));
  const group = await screen.findByRole("region", { name: "Осталось выложить" });
  expect(group.textContent).toContain("Ready");
  expect(group.textContent).toContain("Готово, осталось выложить");
  expect(group.textContent).not.toContain("Out");
  expect(screen.getByRole("region", { name: "Законченные" }).textContent).toContain("Out");
});

it.each([
  ["main page", "Осталось выложить", () => { render(slot(MainPage, { subPath: "" })); }], ["side panel", "Нужно от вас", openSidebar],
])("on the %s what a finished plan has built is in sight, under the name of the plan", async (_name, heading, open) => {
  const last = waiting({ runId: "shop-whole-1", title: "Проверка всего целиком", ...inPlan("shop", "whole") });
  const alone = waiting({ runId: "shop-tax-fix", title: "Налог в чеке", pipelineId: "hp-tax" });
  bb.answers["bigPlanList"] = [bigPlan({ status: "completed", endedAt: 1, parts: [planPart("P1", { status: "done" }), planPart("whole", { status: "done", runId: "shop-whole-1" })] })];
  bb.answers["handoffListPipelines"] = ({ waitsForRelease }: { waitsForRelease?: true }) => (waitsForRelease ? [last, alone] : []);
  bb.answers["handoffGetStatus"] = ({ runId }: { runId: string }) => ({ pipeline: [last, alone].find((run) => run.runId === runId) ?? null, stageThreads: [] });
  open();
  const group = await screen.findByRole("region", { name: heading });
  expect(group.textContent!.split("Магазин билетов")).toHaveLength(2);
  // A press beside the name of the plan would have released this one.
  expect(group.textContent).toContain("Налог в чеке");
  expect(shown()).not.toContain("Проверка всего целикомГотово");
});
