// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HandoffPipelinePanel } from "@/src/modules/execution-pool/ui";
import { GraphOrchDirectiveCard, ThreadRightSidebarPanel } from "@/src/modules/pm-room/ui";
import { announce, bb, callsOf, pipeline, resetBb, slot, stageThread } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);

const field = () => screen.findByLabelText<HTMLTextAreaElement>("Ответ своими словами (необязательно)");
const type = async (text: string) => fireEvent.change(await field(), { target: { value: text } });
const press = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
/** It ends the run and delivers, so it is asked twice. */
const accept = async () => { await press("Принять и завершить"); await press("Да, принять"); };
const stageThreads = [stageThread("review_fanout", "code-critic"), stageThread("merge_judge", "judge")];

const card = (runId: string) => { render(slot(GraphOrchDirectiveCard, { attributes: { run: runId }, message: { id: "m" } })); };
const panel = (runId: string) => { render(<HandoffPipelinePanel runId={runId} />); };
const sidebar = () => {
  render(slot(ThreadRightSidebarPanel, { threadId: "A" }));
  fireEvent.click(screen.getByRole("tab", { name: "Сейчас" }));
};

/** Texts are kept by run for as long as the page lives, so every test has a run of its own. */
let runs = 0;
let runId = "";
beforeEach(() => {
  resetBb();
  runId = "run-" + String(++runs);
  bb.projectOfThread = { A: "P" };
  const run = pipeline({ runId });
  bb.answers["handoffListPipelines"] = ({ status }: { status: string }) => (status === run.status ? [run] : []);
  bb.answers["handoffGetStatus"] = { pipeline: run, stageThreads };
  bb.answers["handoffPauseOrResume"] = { ok: true, reasonCode: "continued", pipeline: pipeline({ runId, status: "running" }) };
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => { cleanup(); window.sessionStorage.clear(); });

describe.each([["chat card", card], ["full panel", panel], ["side panel", sidebar]])("an answer in words on the %s", (_name, open) => {
  it("goes along with the button and the state it answers, and is gone then", async () => {
    open(runId);
    await type("  Green, please.\nNot blue. ");
    await accept();
    await waitFor(() => expect(callsOf("handoffPauseOrResume")).toEqual([{ runId, action: "advance", seenUpdatedAt: 1, answer: "Green, please.\nNot blue." }]));
    await waitFor(async () => expect((await field()).value).toBe(""));
    expect(window.sessionStorage).toHaveLength(0);
  });

  it("stays when the state is read again, when it is refused and when the page is opened anew", async () => {
    bb.answers["handoffPauseOrResume"] = { ok: false, reasonCode: "run_moved_on", pipeline: null };
    open(runId);
    await type("Green");
    await announce({ type: "handoff.pipeline.updated", runId });
    expect((await field()).value).toBe("Green");
    await accept();
    await screen.findByText(/работа ушла дальше/);
    expect((await field()).value).toBe("Green");
    cleanup();
    open(runId);
    expect((await field()).value).toBe("Green");
  });

  it("is not needed", async () => {
    open(runId);
    await type("   ");
    await accept();
    await waitFor(() => expect(callsOf("handoffPauseOrResume")).toEqual([{ runId, action: "advance", seenUpdatedAt: 1 }]));
    await act(async () => undefined);
  });
});

it("outlives a reload of the page", async () => {
  card(runId);
  await type("Green");
  cleanup();
  vi.resetModules();
  const fresh = await import("@/src/modules/pm-room/ui");
  render(slot(fresh.GraphOrchDirectiveCard, { attributes: { run: runId }, message: { id: "m" } }));
  expect((await field()).value).toBe("Green");
});

it("is taken by a run that stops again at once", async () => {
  bb.answers["handoffPauseOrResume"] = { ok: true, reasonCode: "continued", pipeline: pipeline({ runId, ownerNeed: "And the size?" }) };
  card(runId);
  await type("Green");
  await accept();
  await screen.findByText(/остановилась снова/);
  expect((await field()).value).toBe("");
});

it("that is too long is said so instead of being cut", async () => {
  card(runId);
  await press("Принять и завершить");
  await type("я".repeat(4001));
  expect((await screen.findByRole<HTMLButtonElement>("button", { name: "Да, принять" })).disabled).toBe(true);
  expect((await screen.findByText(/можно не больше 4000 знаков, а сейчас 4001/)).getAttribute("role")).toBe("alert");
  expect((await screen.findByRole<HTMLButtonElement>("button", { name: "Принять и завершить" })).disabled).toBe(true);
  expect((await field()).value).toHaveLength(4001);
});

it("does not go with a run that is closed: nobody would read it", async () => {
  card(runId);
  await type("Green");
  await press("Закрыть, больше не нужно");
  await press("Да, закрыть");
  await waitFor(() => expect(callsOf("handoffPauseOrResume")).toEqual([{ runId, action: "close", seenUpdatedAt: 1 }]));
  expect((await field()).value).toBe("Green");
});

it("is asked for only while the run waits, and what was typed does not go with another button", async () => {
  card(runId);
  await type("Green");
  bb.answers["handoffGetStatus"] = { pipeline: pipeline({ runId, status: "paused", humanStopReason: null, ownerNeed: null }), stageThreads };
  await announce({ type: "handoff.pipeline.updated", runId });
  await press("Продолжить");
  expect(screen.queryByRole("textbox")).toBeNull();
  await waitFor(() => expect(callsOf("handoffPauseOrResume")).toEqual([{ runId, action: "resume", seenUpdatedAt: 1 }]));
  await act(async () => undefined);
});

it("leads to the button after which somebody reads it", async () => {
  card(runId);
  const main = async (name: string) => (await screen.findByRole("button", { name })).className.includes("primary");
  expect([await main("Принять и завершить"), await main("Доработать и проверить")]).toEqual([true, false]);
  await type("Green");
  expect([await main("Принять и завершить"), await main("Доработать и проверить")]).toEqual([false, true]);
  expect(screen.getByText(/ваш ответ не прочитает ни один агент/)).toBeTruthy();
});

it("comes into sight again when the keyboard of a phone takes its place", async () => {
  const viewport = new EventTarget();
  vi.stubGlobal("visualViewport", viewport);
  const moved = vi.fn();
  Element.prototype.scrollIntoView = moved;
  card(runId);
  const answer = await field();
  const resize = async (): Promise<void> => {
    viewport.dispatchEvent(new Event("resize"));
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done))));
  };
  await resize();
  expect(moved).not.toHaveBeenCalled();
  answer.focus();
  await resize();
  expect(moved.mock.contexts).toEqual([answer]);
  vi.unstubAllGlobals();
});

describe("a text that was typed under another question", () => {
  const asks = async (ownerNeed: string, updatedAt: number): Promise<void> => {
    bb.answers["handoffGetStatus"] = { pipeline: pipeline({ runId, ownerNeed, updatedAt }), stageThreads };
    await announce({ type: "handoff.pipeline.updated", runId });
  };

  it("does not go to the new one until the owner says so", async () => {
    card(runId);
    await type("Yes, go ahead.");
    // Somebody answered on another device, and the run has stopped again.
    await asks("Allow refunds without a receipt?", 9);
    expect((await field()).value).toBe("Yes, go ahead.");
    expect(screen.getByText(/Это вы писали к прошлому вопросу «Blue or green\?»/)).toBeTruthy();
    // Going on typing is no decision: the question may have changed in the middle of a word.
    await type("Yes, go ahead. Please");
    await accept();
    await waitFor(() => expect(callsOf("handoffPauseOrResume")).toEqual([{ runId, action: "advance", seenUpdatedAt: 9 }]));
    expect((await field()).value).toBe("Yes, go ahead. Please");
    await press("Ответить этим и на новый вопрос");
    await accept();
    await waitFor(() => expect(callsOf("handoffPauseOrResume").at(-1)).toEqual({ runId, action: "advance", seenUpdatedAt: 9, answer: "Yes, go ahead. Please" }));
  });

  it("is held back also when the agent asks the next question in the same words", async () => {
    card(runId);
    await type("June 1");
    bb.answers["handoffGetStatus"] = {
      pipeline: pipeline({ runId, updatedAt: 6, ownerAnswers: [{ question: "Blue or green?", answer: "June 1", stage: "merge_judge", answeredAt: 5 }] }), stageThreads,
    };
    await announce({ type: "handoff.pipeline.updated", runId });
    expect(screen.getByText(/к прошлому вопросу/)).toBeTruthy();
    await act(async () => undefined);
  });

  it("can be thrown away, and is still an answer when the run was only read again", async () => {
    card(runId);
    await type("Green");
    await asks("Blue or green?", 9);
    expect(screen.queryByText(/к прошлому вопросу/)).toBeNull();
    await asks("And the size?", 11);
    await press("Стереть");
    expect((await field()).value).toBe("");
    await type("Large");
    await accept();
    await waitFor(() => expect(callsOf("handoffPauseOrResume")).toEqual([{ runId, action: "advance", seenUpdatedAt: 11, answer: "Large" }]));
  });
});
