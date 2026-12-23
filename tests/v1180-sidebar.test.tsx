// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  baseBranchProblem, branchPrefixProblem, composerBelongsTo, NewThreadRightSidebarPanel, targetOfScreen, ThreadRightSidebarPanel,
} from "@/src/modules/pm-room/ui";
import { withChanges } from "@/src/modules/pm-room";
import { announce, bb, callsOf, composerOf, later, passport, pipeline, resetBb, slot, stageThread, unfold } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);

const SETTINGS = {
  roleModels: { "code-worker": { providerId: "gone", model: "m-old", reasoningLevel: "high" } }, maxParallelWorkers: 2, defaultQualityLoopMode: "blockers-only",
  envCatalogStatus: {}, slopFreeZones: [], envCatalogBindings: [],
};
const sidebar = (threadId: string) => slot(ThreadRightSidebarPanel, { threadId });
const openTab = (name: string) => fireEvent.click(screen.getByRole("tab", { name }));
const button = (name: string | RegExp) => screen.findByRole<HTMLButtonElement>("button", { name });

beforeEach(() => {
  resetBb();
  bb.projectOfThread = { A: "P", B: "Q" };
  bb.answers["settingsGet"] = SETTINGS;
  bb.answers["settingsUpdate"] = (changes: object) => withChanges(SETTINGS as never, changes);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(cleanup);

describe("the panel of chat A while the caret is in chat B", () => {
  it("asks about A only and does not write into B", async () => {
    bb.activeComposer = composerOf("B", "Q");
    render(sidebar("A"));
    openTab("Проект");
    expect((await button("Проверить настройку")).disabled).toBe(true);
    expect(callsOf("pmGetProjectPassport")).toEqual([{ projectId: "P", threadId: "A" }]);
  });

  it("writes into the field of A when BB hands it over", async () => {
    bb.activeComposer = composerOf("B", "Q");
    bb.composer = composerOf("A", "P");
    render(sidebar("A"));
    openTab("Проект");
    fireEvent.click(await button("Проверить настройку"));
    await screen.findByText("Запрос отправлен в чат.");
    expect(bb.composer.submit).toHaveBeenCalledOnce();
    expect(bb.activeComposer.replace).not.toHaveBeenCalled();
    expect(callsOf("pmGetProjectPassport")).toEqual([{ projectId: "P", threadId: "A", environmentId: "env-A" }]);
  });

  it("does not take the field of a chat for the one of a new chat", async () => {
    bb.activeComposer = composerOf("B", "Q");
    render(slot(NewThreadRightSidebarPanel, { projectId: "P" }));
    openTab("Проект");
    expect((await button("Проверить настройку")).disabled).toBe(true);
    expect(callsOf("pmGetProjectPassport")).toEqual([{ projectId: "P" }]);
  });
});

it("a project that cannot be read says why", async () => {
  bb.answers["pmGetProjectPassport"] = passport("P", { connected: false, workspaceRoot: null, hostId: null, problem: "The folder /work/P does not exist." });
  render(sidebar("A"));
  openTab("Проект");
  await screen.findByText(/Папку проекта не удалось прочитать.*\/work\/P does not exist/);
});

it("a field belongs to one chat, or to one project of the new-chat page", () => {
  const fields = { chat: composerOf("A", "P"), other: composerOf("B", "P"), fresh: composerOf(null, "P"), queued: composerOf("A", "P", { scope: { kind: "queued-message", threadId: "A" } }) };
  const owned = (screenOf: { projectId: string | null; threadId: string | null }) =>
    Object.entries(fields).flatMap(([name, field]) => (composerBelongsTo(screenOf, field as never) ? [name] : []));
  expect(owned({ projectId: "P", threadId: "A" })).toEqual(["chat"]);
  expect(owned({ projectId: "P", threadId: null })).toEqual(["fresh"]);
  expect(owned({ projectId: "Q", threadId: null })).toEqual([]);
  expect(targetOfScreen({ projectId: null, threadId: null }, fields.chat as never)).toBeNull();
});

describe("a request to the chat", () => {
  it("is called sent only once BB has taken it", async () => {
    const taken = later<undefined>();
    bb.composer = composerOf("A", "P", { submit: vi.fn(() => taken.promise) });
    render(sidebar("A"));
    openTab("Проект");
    fireEvent.click(await button("Проверить настройку"));
    await waitFor(() => expect(bb.composer!.submit).toHaveBeenCalled());
    expect(screen.queryByText(/отправлен/)).toBeNull();
    await taken.reject(new Error("the agent waits for an answer"));
    expect(screen.getByRole("alert").textContent).toBe("Запрос не отправлен, он остался в поле ввода: the agent waits for an answer");
  });

  it("does not send a text the owner had begun", async () => {
    bb.composer = composerOf("A", "P", { isEmpty: false });
    render(sidebar("A"));
    openTab("Проект");
    fireEvent.click(await button("Проверить настройку"));
    await screen.findByText(/уже был ваш текст/);
    expect(bb.composer.submit).not.toHaveBeenCalled();
  });
});

describe("a plan item", () => {
  it("cannot be saved into the project of the chat before", async () => {
    const ofQ = later();
    bb.answers["pmGetProjectPassport"] = ({ projectId }: { projectId: string }) => (projectId === "Q" ? ofQ.promise : passport(projectId));
    bb.answers["pmSaveIdeaOrMilestone"] = { kind: "idea", relPath: "IDEAS.md" };
    const view = render(sidebar("A"));
    openTab("Проект");
    await screen.findByText(/Список пока пуст/);
    fireEvent.click(await button("+ добавить"));
    view.rerender(sidebar("B"));
    expect(screen.getByLabelText<HTMLInputElement>("Название").disabled).toBe(true);
    expect((await button("Сохранить идею")).disabled).toBe(true);
    await ofQ.resolve(passport("Q"));
    fireEvent.change(screen.getByLabelText("Название"), { target: { value: "New idea" } });
    fireEvent.click(await button("Сохранить идею"));
    await screen.findByText(/Идея сохранена/);
    expect(callsOf("pmSaveIdeaOrMilestone")).toEqual([{ projectId: "Q", threadId: "B", workspaceRoot: "/work/Q", hostId: "host-Q", kind: "idea", title: "New idea" }]);
  });
});

describe("the work of a project", () => {
  it("shows a run that waits, however many newer ones there are", async () => {
    const waiting = pipeline({ runId: "old", title: "Old and waiting" });
    const running = Array.from({ length: 20 }, (_, index) => pipeline({ runId: "r" + String(index), title: "Newer " + String(index), status: "running" }));
    const all = [...running, waiting];
    bb.answers["handoffListPipelines"] = ({ status, limit }: { status?: string; limit: number }) => all.filter((run) => run.status === status).slice(0, limit);
    bb.answers["handoffGetStatus"] = ({ runId }: { runId: string }) => ({ pipeline: all.find((run) => run.runId === runId), stageThreads: [] });
    render(sidebar("A"));
    const asked = await screen.findByRole("region", { name: "Нужно от вас" });
    expect(asked.textContent).toContain("Old and waiting");
    expect(asked.textContent).toContain("Blue or green?");
    expect(screen.getByRole("region", { name: "В других чатах проекта" }).textContent).toContain("Newer 19");
  });

  it("keeps a run that stopped days ago folded away until it is asked for", async () => {
    vi.setSystemTime(4 * 24 * 60 * 60_000);
    const old = pipeline({ runId: "old", title: "Old and waiting" });
    bb.answers["handoffListPipelines"] = ({ status }: { status?: string }) => (status === old.status ? [old] : []);
    render(sidebar("A"));
    await screen.findByText("Давно без движения");
    expect(screen.queryByText("Нужно от вас")).toBeNull();
    expect(screen.queryByText("Old and waiting")).toBeNull();
    unfold("Давно без движения");
    fireEvent.click(await button(/Old and waiting/));
    // There it can be closed or taken up again.
    expect(bb.navigate.toPluginPanel).toHaveBeenCalledWith("graph-orchestrator", { subPath: "runs/old" });
  });

  it("offers to accept a text or to work on it, and keeps a refusal", async () => {
    const run = pipeline({ stage: "content_voice_review", workType: "content-post", humanStopReason: "no_progress", ownerNeed: null });
    bb.answers["handoffListPipelines"] = ({ status }: { status: string }) => (status === run.status ? [run] : []);
    bb.answers["handoffGetStatus"] = { pipeline: run, stageThreads: [stageThread("content_voice_review", "editor", { verdict: "fail", blockers: ["dull opening"] })] };
    bb.answers["handoffPauseOrResume"] = { ok: false, reasonCode: "advance_not_available", pipeline: null };
    render(sidebar("A"));
    openTab("Сейчас");
    expect(await button("Принять текст как есть")).toBeTruthy();
    fireEvent.click(await button("Доработать текст"));
    await screen.findByText(/Отсюда так продолжить нельзя/);
    await announce({ type: "handoff.pipeline.updated", runId: run.runId });
    expect(screen.getByText(/Отсюда так продолжить нельзя/)).toBeTruthy();
    expect(callsOf("handoffPauseOrResume")).toEqual([{ runId: run.runId, action: "continue", seenUpdatedAt: 1 }]);
  });
});

describe("the buttons of a run that has moved on", () => {
  const task = pipeline({ stage: "wave_exec", updatedAt: 5, waveTasks: [] });
  const checks = pipeline({ stage: "stage0_verify", humanStopReason: "infrastructure_offline", ownerNeed: "Install a browser", updatedAt: 9 });

  it.each(["is late", "fails"])("are gone while the reading of its stages %s", async (how) => {
    let run = task;
    bb.answers["handoffListPipelines"] = ({ status }: { status: string }) => (status === run.status ? [run] : []);
    bb.answers["handoffGetStatus"] = () => ({ pipeline: run, stageThreads: [] });
    render(sidebar("A"));
    openTab("Сейчас");
    await button("Принять эту часть и идти дальше");
    run = checks;
    bb.answers["handoffGetStatus"] = () => { if (how === "fails") throw new Error("offline"); return new Promise(() => undefined); };
    await announce({ type: "handoff.pipeline.updated", runId: run.runId });
    await screen.findByText("Install a browser");
    expect(screen.queryByRole("button", { name: /Принять|Доработать|без этих проверок/ })).toBeNull();
    bb.answers["handoffGetStatus"] = { pipeline: checks, stageThreads: [stageThread("stage0_verify", "host", { role: "host", blockers: ["[environment] no browser"] })] };
    bb.answers["handoffPauseOrResume"] = { ok: false, reasonCode: "run_moved_on", pipeline: null };
    await announce({ type: "handoff.pipeline.updated", runId: run.runId });
    fireEvent.click(await button("Продолжить без этих проверок"));
    await screen.findByText(/работа ушла дальше/);
    // The server is told which state was answered, for a screen that has missed the news altogether.
    expect(callsOf("handoffPauseOrResume")).toEqual([{ runId: run.runId, action: "advance", seenUpdatedAt: 9 }]);
  });
});

it("a card that missed its event reads its stages again once the list knows more", async () => {
  let run = pipeline({ stage: "wave_exec", updatedAt: 5 });
  bb.answers["handoffListPipelines"] = ({ status }: { status: string }) => (status === run.status ? [run] : []);
  bb.answers["handoffGetStatus"] = () => ({ pipeline: run, stageThreads: [] });
  bb.answers["handoffPauseOrResume"] = () => ({ ok: false, reasonCode: "run_moved_on", pipeline: run });
  render(sidebar("A"));
  openTab("Сейчас");
  const old = await button("Принять эту часть и идти дальше");
  // No event reaches this device. The answer to the press is the first news.
  run = pipeline({ stage: "plan_critic", ownerNeed: "Another question", updatedAt: 9 });
  fireEvent.click(old);
  await screen.findByText("Another question");
  expect(await button("Запустить план как есть")).toBeTruthy();
});

describe("the models and branches", () => {
  it("stop loading when a newer reading overtakes the first", async () => {
    const first = later(), second = later();
    const queue = [first, second];
    bb.answers["settingsGet"] = () => queue.shift()!.promise;
    render(sidebar("A"));
    openTab("Настройки");
    await announce({ type: "settings.updated" });
    await second.resolve(SETTINGS);
    await first.resolve(SETTINGS);
    expect(screen.queryByText("Загружаем модели…")).toBeNull();
  });

  it("keep the old model until another one is chosen", async () => {
    bb.providers = [{ id: "p1" }];
    render(sidebar("A"));
    openTab("Настройки");
    await screen.findByText("Модели");
    unfold("Все роли по отдельности: 17");
    // Its provider is gone from BB, so its name is all there is to show.
    const role = screen.getByText("Пишет код программы").closest("details")!;
    expect(role.querySelector("summary")!.textContent).toContain("M Old");
    role.open = true;
    fireEvent(role, new Event("toggle"));
    fireEvent.click(await within(role).findByRole("button", { name: "Выбор модели p1", hidden: true }));
    expect(callsOf("settingsUpdate")).toEqual([]);
    fireEvent.click(await within(role).findByRole("button", { name: "Выбрать M New", hidden: true }));
    await waitFor(() => expect(callsOf("settingsUpdate")).toHaveLength(1));
    expect(callsOf("settingsUpdate")[0]).toEqual({ roleModels: { "code-worker": { providerId: "p1", model: "m-new", reasoningLevel: "high" } } });
  });

  it("save a branch name when it is finished and valid", async () => {
    render(sidebar("A"));
    openTab("Настройки");
    await screen.findByText("Дополнительно");
    unfold("Дополнительно");
    const field = await screen.findByLabelText("Основная ветка");
    for (const value of ["r", "release", "release 2"]) fireEvent.change(field, { target: { value } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(screen.getByRole("alert").textContent).toContain("Без пробелов");
    expect(callsOf("settingsUpdate")).toEqual([]);
    fireEvent.change(field, { target: { value: "release-2" } });
    fireEvent.blur(field);
    await waitFor(() => expect(callsOf("settingsUpdate")).toHaveLength(1));
    expect(callsOf("settingsUpdate")[0]).toEqual({ gitDelivery: { baseBranch: "release-2" } });
    await act(async () => undefined);
  });
});

it("names git refuses are caught before they are saved", () => {
  expect(["main", "release/2.x", "задача"].map(baseBranchProblem)).toEqual([null, null, null]);
  for (const name of ["", "a b", "-x", "a..b", "a.lock", "/a", "feat/", "a~1", "x".repeat(81)]) expect(baseBranchProblem(name), name).not.toBeNull();
  expect(branchPrefixProblem("feat/")).toBeNull();
});

it("a new scenario never replaces one that is there, not even a switched-off one", async () => {
  bb.answers["playbookList"] = ({ status }: { status?: string }) => (status === "active" ? [] : [{ slug: "backend-feature", title: "Функция сервера" }]);
  render(sidebar("A"));
  openTab("Настройки");
  unfold("Сценарии-плейбуки");
  fireEvent.click(await button("+ Добавить сценарий"));
  fireEvent.change(screen.getByLabelText("Код латиницей"), { target: { value: "Backend Feature" } });
  fireEvent.change(screen.getByLabelText("Название сценария"), { target: { value: "Mine" } });
  fireEvent.click(await button("Сохранить"));
  await screen.findByText(/уже занят сценарием «Функция сервера»/);
  expect(callsOf("playbookUpsert")).toEqual([]);
});
