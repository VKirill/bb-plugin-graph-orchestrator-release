// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { asParts, PmComposerControls, PROJECT_CONNECT_PROMPT } from "@/src/modules/pm-room/ui";
import { announce, bb, bigPlan, callsOf, composerOf, later, passport, planPart, resetBb, setConnection } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);

const prefs = (participationMode: string) => ({ participationMode, routeOverride: "auto", qualityLoopMode: "blockers-only", appetitePreset: "small" });
const icon = () => document.querySelector<HTMLElement>(".go-composer-trigger")!;
const button = (name: string) => screen.findByRole<HTMLButtonElement>("button", { name, hidden: true });
const graphSwitch = () => screen.findByRole("switch", { name: "Граф-менеджер в этом чате", hidden: true });
let chat = 0;

async function open(): Promise<void> {
  render(<PmComposerControls />);
  await waitFor(() => expect(icon().dataset["stateOfGraph"]).toBe("on"));
  fireEvent.click(icon());
}

beforeEach(() => {
  resetBb();
  chat += 1;
  bb.composer = composerOf("field-" + String(chat), "P");
  bb.answers["pmGetComposerPrefs"] = prefs("pm-and-graph");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(cleanup);

describe("the settings of a chat", () => {
  it("go back to what is saved when a change is refused", async () => {
    bb.answers["pmSetComposerPrefs"] = () => { throw new Error("denied"); };
    await open();
    fireEvent.click(await graphSwitch());
    await screen.findByText(/Настройки не сохранились: denied/);
    expect(icon().dataset["stateOfGraph"]).toBe("on");
    expect((await graphSwitch()).getAttribute("aria-checked")).toBe("true");
  });

  it("say that a running agent sees a change only later, and only after a change", async () => {
    bb.composer = composerOf("field-" + String(chat), "P", { isRunning: true });
    bb.answers["pmSetComposerPrefs"] = prefs("plain-chat");
    await open();
    await graphSwitch();
    expect(screen.queryByText(/Агент ещё отвечает/)).toBeNull();
    fireEvent.click(await graphSwitch());
    await screen.findByText("Агент ещё отвечает. Перемену он увидит, когда закончит и получит ваше следующее сообщение.");
  });

  const withModel = (providerId: string, mode: string) => {
    bb.composer = composerOf("field-" + String(chat), "P", { selection: { providerId } });
    bb.answers["pmGetComposerPrefs"] = prefs(mode);
    bb.answers["pmSetComposerPrefs"] = prefs(mode);
    bb.answers["pmGetProjectPassport"] = passport("P", { onboarded: false });
  };
  const openWith = async (mode: string) => {
    render(<PmComposerControls />);
    await waitFor(() => expect(icon().dataset["stateOfGraph"]).toBe(mode === "plain-chat" ? "off" : "on"));
    fireEvent.click(icon());
  };

  it("cannot be changed in the middle of a chat with Codex, which would not hear of it", async () => {
    withModel("codex", "plain-chat");
    await openWith("plain-chat");
    expect(((await graphSwitch()) as HTMLButtonElement).disabled).toBe(true);
    screen.getByText(/Эта модель узнаёт об оркестраторе только в начале чата/);
    // The request goes to a chat that can still learn of it.
    fireEvent.click(await button("Подключить проект"));
    expect(bb.navigate.toCompose).toHaveBeenCalledWith(expect.objectContaining({ projectId: "P", initialPrompt: asParts(PROJECT_CONNECT_PROMPT + "\n\nПапка проекта: /work/P") }));
    expect(bb.composer!.replace).not.toHaveBeenCalled();
  });

  it("leave the setup in the chat when Codex has the orchestrator from the start", async () => {
    withModel("codex", "pm-and-graph");
    await openWith("pm-and-graph");
    fireEvent.click(await button("Подключить проект"));
    expect(bb.composer!.replace).toHaveBeenCalledOnce();
    expect(bb.navigate.toCompose).not.toHaveBeenCalled();
  });

  it.each([["devin", true], ["claude-code", false]])("say what %s hears of a change of its manner", async (providerId, isSaid) => {
    withModel(providerId, "pm-and-graph");
    await openWith("pm-and-graph");
    expect(screen.queryByText(/узнаёт об оркестраторе только/)).toBeNull();
    fireEvent.click(await screen.findByRole("checkbox", { name: /Прожарка/, hidden: true }));
    await waitFor(() => expect(callsOf("pmSetComposerPrefs")).toHaveLength(1));
    expect(screen.queryByText(/эта модель узнает о перемене только в новом чате/) !== null).toBe(isSaid);
  });

  it("are read again when the hub switches the orchestrator on for this chat, not for another", async () => {
    bb.answers["pmGetComposerPrefs"] = prefs("plain-chat");
    render(<PmComposerControls />);
    await waitFor(() => expect(icon().dataset["stateOfGraph"]).toBe("off"));
    bb.answers["pmGetComposerPrefs"] = prefs("pm-and-graph");
    await announce({ type: "composer-prefs.updated", threadId: "field-of-another" });
    expect(icon().dataset["stateOfGraph"]).toBe("off");
    await announce({ type: "composer-prefs.updated", threadId: "field-" + String(chat) });
    await waitFor(() => expect(icon().dataset["stateOfGraph"]).toBe("on"));
  });

  it("are read again when BB is reached again: they may have been changed on another device", async () => {
    await open();
    await setConnection("reconnecting");
    bb.answers["pmGetComposerPrefs"] = prefs("plain-chat");
    await setConnection("connected");
    await waitFor(() => expect(icon().dataset["stateOfGraph"]).toBe("off"));
  });

  it("are not undone on the screen by a reading that started before the change", async () => {
    const late = later();
    await open();
    await graphSwitch();
    bb.answers["pmGetComposerPrefs"] = () => late.promise;
    bb.answers["pmSetComposerPrefs"] = prefs("plain-chat");
    // A second field of the same chat reads the settings too.
    render(<PmComposerControls />);
    fireEvent.click((await screen.findAllByRole("switch", { hidden: true }))[0]!);
    await waitFor(() => expect(icon().dataset["stateOfGraph"]).toBe("off"));
    await late.resolve(prefs("pm-and-graph"));
    expect(icon().dataset["stateOfGraph"]).toBe("off");
  });
});

it("a view that was closed does not bring back what its reading found", async () => {
  const early = later();
  bb.answers["pmGetComposerPrefs"] = () => early.promise;
  render(<PmComposerControls />).unmount();
  bb.answers["pmGetComposerPrefs"] = prefs("plain-chat");
  render(<PmComposerControls />);
  await waitFor(() => expect(icon().dataset["stateOfGraph"]).toBe("off"));
  await early.resolve(prefs("pm-and-graph"));
  expect(icon().dataset["stateOfGraph"]).toBe("off");
});

describe("the project button", () => {
  it("waits until it is known whether the project is connected", async () => {
    const answer = later();
    bb.answers["pmGetProjectPassport"] = () => answer.promise;
    await open();
    expect((await button("Проверяем проект…")).disabled).toBe(true);
    await answer.resolve(passport("P", { connected: false }));
    expect((await button("Подключить проект")).disabled).toBe(false);
  });

  it("offers to look again when nobody could tell", async () => {
    bb.answers["pmGetProjectPassport"] = () => { throw new Error("offline"); };
    await open();
    const again = await button("Проверить проект ещё раз");
    expect(screen.queryByRole("button", { name: "Подключить проект", hidden: true })).toBeNull();
    bb.answers["pmGetProjectPassport"] = passport("P");
    fireEvent.click(again);
    await button("Проверить настройку");
  });

  it("says beside the field that BB did not take the request", async () => {
    bb.composer!.submit.mockImplementation(async () => { bb.composer!.isEmpty = false; throw new Error("an upload failed"); });
    await open();
    fireEvent.click(await button("Проверить настройку"));
    const note = await screen.findByText("Не отправлено");
    expect(note.title).toBe("Запрос не отправлен, он остался в поле ввода: an upload failed");
    fireEvent.click(icon());
    expect(await screen.findByText(note.title)).toBeTruthy();
  });

  it("asks about the project and place of its own field, not of the page around it", async () => {
    bb.page = { projectId: "Q", threadId: "thr-q" };
    await open();
    await button("Проверить настройку");
    const threadId = "field-" + String(chat);
    expect(callsOf("pmGetProjectPassport")[0]).toEqual({ projectId: "P", threadId, environmentId: "env-" + threadId });
    await announce({ kind: "wiki-synced" });
    expect(callsOf("pmGetProjectPassport")).toHaveLength(2);
  });
});

describe("a big plan of this project", () => {
  const parts = [planPart("P1", { status: "done" }), planPart("P2", { status: "working" }), planPart("P3")];

  it("stands in one line that follows it and opens the panel", async () => {
    bb.answers["bigPlanList"] = [bigPlan({ parts })];
    await open();
    const line = await button("План: сделано 1 из 3");
    expect(callsOf("workGet")).toEqual([{ projectId: "P" }]);
    bb.answers["bigPlanList"] = [bigPlan({ parts: parts.map((part) => ({ ...part, status: "done" })) })];
    await announce({ type: "big-plan.updated", planId: "shop" });
    expect(line.textContent).toBe("План: сделано 3 из 3");
    fireEvent.click(line);
    expect(bb.panel.openTab).toHaveBeenCalledWith({ tab: { id: "graph-orchestrator-panel", context: { kind: "thread" }, availability: "fixed" } });
  });

  it("is not mentioned when there is none, or only one of another section", async () => {
    bb.answers["bigPlanList"] = [bigPlan({ parts, parentThreadId: "elsewhere", workspaceRoot: "/work/blog" })];
    await open();
    await button("Проверить настройку");
    expect(screen.queryByText(/План: сделано/)).toBeNull();
  });
});

it("no tap in the window takes the focus from the message field", async () => {
  await open();
  await button("Проверить настройку");
  const controls = Array.from(document.querySelectorAll(".go-composer-mini-popover :is(button, input, label)"));
  expect(controls.length).toBeGreaterThan(6);
  // False means prevented, as for the icon itself.
  for (const control of controls) expect(fireEvent.mouseDown(control), control.textContent ?? "").toBe(false);
  await act(async () => undefined);
});
