// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HandoffPipelinePanel } from "@/src/modules/execution-pool/ui";
import { GraphOrchDirectiveCard, GraphThreadHeaderRow } from "@/src/modules/pm-room/ui";
import { announce, bb, callsOf, later, pipeline, resetBb, slot, stageThread } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);

const card = () => render(slot(GraphOrchDirectiveCard, { attributes: { run: "run" }, message: { id: "m" } }));
const panel = () => render(<HandoffPipelinePanel runId="run" />);
const shown = () => document.body.textContent ?? "";
const judged = [stageThread("review_fanout", "code-critic"), stageThread("merge_judge", "judge", { verdict: "blocked", blockers: ["K1 loses a line"] })];

beforeEach(() => { resetBb(); vi.spyOn(console, "warn").mockImplementation(() => undefined); });
afterEach(cleanup);

describe.each([["chat card", card], ["full panel", panel]])("a stopped run on the %s", (_name, open) => {
  it("shows the whole question and what each button does", async () => {
    const question = "Blue or green? " + "It matters. ".repeat(100) + "Really.";
    bb.answers["handoffGetStatus"] = { pipeline: pipeline({ ownerNeed: question }), stageThreads: judged };
    open();
    await screen.findByRole("button", { name: "Принять и завершить" });
    expect(shown()).toContain(question);
    // Written for agents: in reach, and nothing the owner has to read.
    expect(screen.getByText("K1 loses a line").closest("details")?.open).toBe(false);
    expect(shown()).toContain("Разбираться в них вам не нужно.");
    expect(shown()).toContain("Замечания, которые вам показали, останутся");
  });

  it("closes a run only after a second yes", async () => {
    bb.answers["handoffGetStatus"] = { pipeline: pipeline(), stageThreads: judged };
    bb.answers["handoffPauseOrResume"] = { ok: true, reasonCode: "closed", pipeline: pipeline({ status: "closed", ownerNeed: null }) };
    open();
    const close = await screen.findByRole("button", { name: "Закрыть, больше не нужно" });
    fireEvent.click(close);
    fireEvent.click(screen.getByRole("button", { name: "Нет" }));
    expect(screen.queryByRole("button", { name: "Да, закрыть" })).toBeNull();
    fireEvent.click(close);
    expect(callsOf("handoffPauseOrResume")).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Да, закрыть" }));
    await screen.findByText("Работа закрыта.");
    expect(callsOf("handoffPauseOrResume")).toEqual([{ runId: "run", action: "close", seenUpdatedAt: 1 }]);
  });

  it("sends a yes for the state it was asked about, and not for a question that came since", async () => {
    const waiting = (updatedAt: number, ownerNeed: string) => pipeline({ runId: "run", status: "awaiting_human", humanStopReason: "owner_input", ownerNeed, updatedAt });
    bb.answers["handoffGetStatus"] = { pipeline: waiting(10, "Blue or green?"), stageThreads: [] };
    bb.answers["handoffPauseOrResume"] = { ok: false, reasonCode: "run_moved_on", pipeline: waiting(20, "May the old prices go?") };
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Закрыть, больше не нужно" }));
    bb.answers["handoffGetStatus"] = { pipeline: waiting(20, "May the old prices go?"), stageThreads: [] };
    vi.setSystemTime(20_000);
    await announce({ type: "handoff.pipeline.updated", runId: "run", projectId: "P" });
    await screen.findByText("May the old prices go?");
    fireEvent.click(screen.getByRole("button", { name: "Да, закрыть" }));
    await waitFor(() => expect(callsOf("handoffPauseOrResume")).toMatchObject([{ action: "close", seenUpdatedAt: 10 }]));
  });

  it("says that checks would be left out before anybody agrees to it", async () => {
    const blockers = ["[environment] no browser"];
    bb.answers["handoffGetStatus"] = {
      pipeline: pipeline({ stage: "stage0_verify", humanStopReason: "infrastructure_offline", ownerNeed: "Install a browser" }),
      stageThreads: [stageThread("stage0_verify", "host", { role: "host", verdict: "fail", blockers })],
    };
    bb.answers["handoffPauseOrResume"] = { ok: true, reasonCode: "continued", pipeline: pipeline({ status: "running" }) };
    open();
    expect(await screen.findByRole("button", { name: "Продолжить без этих проверок" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Повторить проверки" }));
    await screen.findByText("Проверки начинаются снова.");
    expect(callsOf("handoffPauseOrResume")).toEqual([{ runId: "run", action: "continue", seenUpdatedAt: 1 }]);
  });

  it("keeps a refusal while the state is read again", async () => {
    bb.answers["handoffGetStatus"] = { pipeline: pipeline(), stageThreads: judged };
    bb.answers["handoffPauseOrResume"] = { ok: false, reasonCode: "unchecked_edits", message: "src/a.ts", pipeline: null };
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Принять и завершить" }));
    expect(callsOf("handoffPauseOrResume")).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Да, принять" }));
    await screen.findByText(/изменились файлы/);
    await announce({ type: "handoff.pipeline.updated", runId: "run" });
    expect(callsOf("handoffGetStatus").length).toBeGreaterThan(2);
    expect(screen.getByRole("alert").textContent).toContain("src/a.ts");
  });

  it("tells a failed lookup from a run that is not there, and keeps what was known", async () => {
    bb.answers["handoffGetStatus"] = () => { throw new Error("offline"); };
    open();
    expect((await screen.findByRole("alert")).textContent).toContain("Не удалось узнать состояние работы: offline");
    expect(shown()).not.toContain("Согласование и план");
    bb.answers["handoffGetStatus"] = { pipeline: pipeline(), stageThreads: judged };
    await announce({ type: "handoff.pipeline.updated", runId: "run" });
    expect(screen.queryByRole("alert")).toBeNull();
    bb.answers["handoffGetStatus"] = () => { throw new Error("offline"); };
    await announce({ type: "handoff.pipeline.updated", runId: "run" });
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(shown()).toContain("Invented run");
    expect(screen.queryByRole("button", { name: "Принять и завершить" })).toBeNull();
    // The run waits, so no event will come: the owner has to be able to ask.
    bb.answers["handoffGetStatus"] = { pipeline: pipeline(), stageThreads: judged };
    fireEvent.click(screen.getByRole("button", { name: /Проверить ещё раз|Обновить/ }));
    expect(await screen.findByRole("button", { name: "Принять и завершить" })).toBeTruthy();
  });
});

it("the chats of a stage at work can be hidden and shown again", async () => {
  bb.answers["handoffGetStatus"] = {
    pipeline: pipeline({ stage: "review_fanout", status: "running", humanStopReason: null, ownerNeed: null }),
    stageThreads: [stageThread("review_fanout", "code-critic", { status: "running" }), stageThread("review_fanout", "spec-critic", { status: "running" })],
  };
  card();
  const chats = () => screen.queryByRole("group", { name: "Чаты этапа: Ревью" });
  await screen.findByText("Ревью");
  expect(chats()).not.toBeNull();
  fireEvent.click(screen.getByTitle("Скрыть чаты этапа"));
  expect(chats()).toBeNull();
  fireEvent.click(screen.getByTitle(/Показать все чаты/));
  expect(chats()).not.toBeNull();
});

it("the line above a chat is never about the chat before it", async () => {
  const answers = { A: later(), B: later() };
  bb.answers["handoffSidebarThreadStatuses"] = ({ keys }: { keys: ["A" | "B"] }) => answers[keys[0]].promise;
  const row = (threadId: string) => slot(GraphThreadHeaderRow, { threadId });
  const view = render(row("A"));
  view.rerender(row("B"));
  await answers.B.resolve({ B: null });
  await answers.A.resolve({ A: { stage: "wave_exec", status: "running" } });
  expect(view.container.textContent).toBe("");
  await act(async () => undefined);
});

it("the full panel shows what the run asks before what was ordered, and that folded", async () => {
  bb.answers["handoffGetStatus"] = { pipeline: pipeline({ goal: "Do it. ".repeat(200) }), stageThreads: judged };
  panel();
  const [asks, ordered] = [await screen.findByText("Blue or green?"), screen.getByText("Что заказано")];
  expect(asks.compareDocumentPosition(ordered) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(ordered.closest("details")!.open).toBe(false);
});
