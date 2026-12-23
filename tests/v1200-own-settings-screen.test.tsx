// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ProjectSettingsChanges, ProjectSettingsUpdateInput } from "@/src/contracts/pm-schemas";
import { orchestratorSettingsSchema, projectSettingsUpdateInputSchema } from "@/src/contracts/pm-schemas";
import { withChanges } from "@/src/modules/pm-room";
import { NewThreadRightSidebarPanel, OrchestratorSettingsSection, ThreadRightSidebarPanel } from "@/src/modules/pm-room/ui";
import { announce, bb, callsOf, composerOf, later, resetBb, slot } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);

const COMMON = orchestratorSettingsSchema.parse({
  roleModels: { "code-worker": { providerId: "p1", model: "m-common", reasoningLevel: "high" } }, autoEscalateFailures: 2,
  defaultQualityLoopMode: "blockers-only", maxFixRoundsBlockers: 2, maxFixRoundsZeroBug: 5, maxParallelWorkers: 3,
  allowGreenAutoAdvance: true, slopFreeZones: [], nightlyDistillerEnabled: true, repowiseUrl: "local", gitnexusUrl: "local",
  envCatalogBindings: [], gitDelivery: {},
});
/** What the hub keeps, by project. */
let kept: Record<string, { isOwn: boolean; changes: ProjectSettingsChanges }>;
const of = (projectId: string) => kept[projectId] ??= { isOwn: false, changes: {} };
const answer = (projectId: string) => ({ ...of(projectId), settings: of(projectId).isOwn ? withChanges(COMMON, of(projectId).changes) : COMMON });
const button = (name: string | RegExp) => screen.findByRole<HTMLButtonElement>("button", { name });
const workers = () => screen.getByText("Параллельные исполнители", { exact: false }).closest("div")!;

async function openSettings(threadId = "A") {
  render(slot(ThreadRightSidebarPanel, { threadId }));
  fireEvent.click(screen.getByRole("tab", { name: "Модели" }));
  await screen.findByText("Параллельные исполнители", { exact: false });
}

beforeEach(() => {
  resetBb();
  kept = {};
  bb.projectOfThread = { A: "P", B: "Q" };
  bb.providers = [{ id: "p1" }];
  Object.assign(bb.answers, {
    settingsGet: { ...COMMON, envCatalogStatus: {} },
    settingsUpdate: (changes: object) => withChanges(COMMON, changes),
    projectSettingsGet: ({ projectId }: { projectId: string }) => answer(projectId),
    projectSettingsUpdate: (input: ProjectSettingsUpdateInput) => {
      const { projectId, isOwn, changes, reset } = projectSettingsUpdateInputSchema.parse(input);
      const now = of(projectId);
      kept[projectId] = {
        isOwn: isOwn ?? now.isOwn,
        changes: { ...(reset ? {} : now.changes), ...changes, ...(changes?.gitDelivery ? { gitDelivery: { ...now.changes.gitDelivery, ...changes.gitDelivery } } : {}) },
      };
      return answer(projectId);
    },
  });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(cleanup);

it("a change goes where the switch says, and is marked there", async () => {
  await openSettings();
  expect((await button("Общие для всех проектов")).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(await button("Увеличить число исполнителей"));
  await screen.findByText("Сохранено для всех проектов.");
  expect(callsOf("settingsUpdate")).toEqual([{ maxParallelWorkers: 4 }]);

  fireEvent.click(await button("Свои для этого проекта"));
  await screen.findByText("Теперь здесь действуют свои настройки.");
  expect(screen.queryByText("своё")).toBeNull();
  fireEvent.click(await button("Увеличить число исполнителей"));
  await screen.findByText("Сохранено только для этого проекта.");
  expect(callsOf("settingsUpdate")).toHaveLength(1);
  expect(callsOf("projectSettingsUpdate")).toEqual([{ projectId: "P", isOwn: true }, { projectId: "P", changes: { maxParallelWorkers: 4 } }]);
  expect(within(workers()).getByText("своё")).toBeTruthy();
  expect(screen.getAllByText("своё")).toHaveLength(1);
});

it("shows only what a project can have of its own, and says where the rest is", async () => {
  await openSettings();
  expect(screen.getByRole("group", { name: "Режим качества" })).toBeTruthy();
  fireEvent.click(await button("Свои для этого проекта"));
  await screen.findByText(/Остальные настройки у всех проектов общие/);
  expect(screen.queryByRole("group", { name: "Режим качества" })).toBeNull();
});

it("the common ones hold again without losing the project's own", async () => {
  kept["P"] = { isOwn: true, changes: { maxParallelWorkers: 7, roleModels: { "code-worker": null } } };
  await openSettings();
  expect(workers().textContent).toContain("7");
  fireEvent.click(await button("Общие для всех проектов"));
  await screen.findByText(/Свои настройки этого проекта сохранены \(2 значения\)/);
  expect(workers().textContent).toContain("3");
  fireEvent.click(await button("Свои для этого проекта"));
  await waitFor(() => expect(workers().textContent).toContain("7"));
});

it("forgets the project's own only after a question", async () => {
  kept["P"] = { isOwn: true, changes: { maxParallelWorkers: 7 } };
  await openSettings();
  fireEvent.click(await button("Вернуть общие"));
  fireEvent.click(await button("Оставить свои"));
  expect(callsOf("projectSettingsUpdate")).toEqual([]);
  fireEvent.click(await button("Вернуть общие"));
  fireEvent.click(await button("Да, вернуть общие"));
  await screen.findByText(/Свои значения забыты/);
  expect(callsOf("projectSettingsUpdate")).toEqual([{ projectId: "P", reset: true }]);
  // Still the project's own page: the next change must not reach every project by surprise.
  expect((await button("Свои для этого проекта")).getAttribute("aria-pressed")).toBe("true");
  expect(workers().textContent).toContain("3");
});

it("nothing can be changed until it is known whose settings these are", async () => {
  bb.answers["projectSettingsGet"] = () => { throw new Error("offline"); };
  render(slot(ThreadRightSidebarPanel, { threadId: "A" }));
  fireEvent.click(screen.getByRole("tab", { name: "Модели" }));
  await screen.findByText(/Не удалось узнать, какие настройки действуют в этом проекте: offline/);
  expect(screen.queryByRole("button", { name: "Увеличить число исполнителей" })).toBeNull();
  bb.answers["projectSettingsGet"] = answer("P");
  fireEvent.click(await button("Загрузить ещё раз"));
  expect(await button("Увеличить число исполнителей")).toBeTruthy();
});

it("hears of changes made elsewhere, and only of those that matter here", async () => {
  await openSettings();
  kept["P"] = { isOwn: true, changes: { maxParallelWorkers: 9 } };
  await announce({ type: "settings.updated", projectId: "Q" });
  expect(callsOf("projectSettingsGet")).toHaveLength(1);
  await announce({ type: "settings.updated", projectId: "P" });
  await waitFor(() => expect(workers().textContent).toContain("9"));
  expect(callsOf("settingsGet")).toHaveLength(1);
});

it("an answer that comes late does not show the settings of another project", async () => {
  const saved = later();
  kept = { P: { isOwn: true, changes: { maxParallelWorkers: 7 } }, Q: { isOwn: true, changes: { maxParallelWorkers: 5 } } };
  bb.answers["projectSettingsUpdate"] = () => saved.promise;
  const view = render(slot(ThreadRightSidebarPanel, { threadId: "A" }));
  fireEvent.click(screen.getByRole("tab", { name: "Модели" }));
  fireEvent.click(await button("Увеличить число исполнителей"));
  view.rerender(slot(ThreadRightSidebarPanel, { threadId: "B" }));
  await waitFor(() => expect(workers().textContent).toContain("5"));
  await saved.resolve({ ...answer("P"), changes: { maxParallelWorkers: 8 } });
  expect(workers().textContent).toContain("5");
});

it("a refused change is taken back on the screen", async () => {
  kept["P"] = { isOwn: true, changes: {} };
  bb.answers["projectSettingsUpdate"] = () => { throw new Error("denied"); };
  await openSettings();
  fireEvent.click(await button("Увеличить число исполнителей"));
  await screen.findByText("Не удалось сохранить настройки: denied");
  expect(workers().textContent).toContain("3");
});

it("does not call the common main branch the one of this project", async () => {
  kept["P"] = { isOwn: true, changes: {} };
  await openSettings();
  const field = screen.getByLabelText<HTMLInputElement>(/Основная ветка/);
  expect(field.value).toBe("");
  expect(field.placeholder).toBe("какую назовёт проект");
  fireEvent.change(field, { target: { value: "main" } });
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(callsOf("projectSettingsUpdate")).toEqual([{ projectId: "P", changes: { gitDelivery: { baseBranch: "main" } } }]));
  await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>(/Основная ветка/).value).toBe("main"));
});

it("outside of a project there is nothing to choose", async () => {
  render(slot(NewThreadRightSidebarPanel, { projectId: null }));
  fireEvent.click(screen.getByRole("tab", { name: "Модели" }));
  await screen.findByText("Общие настройки");
  expect(screen.queryByRole("button", { name: "Свои для этого проекта" })).toBeNull();
  expect(callsOf("projectSettingsGet")).toEqual([]);
  await act(async () => undefined);
});

it("a branch name typed for this project is not saved for all when the scope changes under it", async () => {
  kept["P"] = { isOwn: true, changes: {} };
  await openSettings();
  fireEvent.change(screen.getByLabelText(/Основная ветка/), { target: { value: "develop" } });
  // Another device chooses the common settings for this project.
  kept["P"] = { isOwn: false, changes: {} };
  await announce({ type: "settings.updated", projectId: "P" });
  await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>(/Основная ветка/).value).toBe("main"));
  fireEvent.blur(screen.getByLabelText(/Основная ветка/));
  await act(async () => undefined);
  expect(callsOf("settingsUpdate")).toEqual([]);
});

it("nothing can be changed while a failed reading leaves open whose settings these are", async () => {
  await openSettings();
  bb.answers["projectSettingsGet"] = () => { throw new Error("offline"); };
  await announce({ type: "settings.updated", projectId: "P" });
  await screen.findByText(/Не удалось узнать, какие настройки/);
  expect((await button("Увеличить число исполнителей")).disabled).toBe(true);
  expect((await button("Свои для этого проекта")).disabled).toBe(true);
  bb.answers["projectSettingsGet"] = answer("P");
  fireEvent.click(await button("Загрузить ещё раз"));
  await waitFor(async () => expect((await button("Увеличить число исполнителей")).disabled).toBe(false));
});

it("the same when it is the common settings that could not be read", async () => {
  await openSettings();
  bb.answers["settingsGet"] = () => { throw new Error("offline"); };
  await announce({ type: "settings.updated" });
  await screen.findByText(/Не удалось загрузить общие настройки/);
  fireEvent.click(await button("Увеличить число исполнителей"));
  expect(callsOf("settingsUpdate")).toEqual([]);
  bb.answers["settingsGet"] = { ...COMMON, maxParallelWorkers: 8, envCatalogStatus: {} };
  fireEvent.click(await button("Загрузить ещё раз"));
  await waitFor(() => expect(workers().textContent).toContain("8"));
  fireEvent.click(await button("Увеличить число исполнителей"));
  await waitFor(() => expect(callsOf("settingsUpdate")).toEqual([{ maxParallelWorkers: 9 }]));
});

it("does not claim that a value holds when the answer says that the common ones do", async () => {
  kept["P"] = { isOwn: true, changes: {} };
  await openSettings();
  kept["P"] = { isOwn: false, changes: {} };
  fireEvent.click(await button("Увеличить число исполнителей"));
  expect(await screen.findByText(/сейчас здесь действуют общие настройки/)).toBeTruthy();
  expect(screen.queryByText("Сохранено только для этого проекта.")).toBeNull();
});

it("every screen of the common settings says that they reach projects with their own ones too", async () => {
  const says = /во всех проектах\. Там, где включены свои настройки, останутся только значения с отметкой «своё»|на все проекты\. Там, где включены свои настройки, останутся только значения с отметкой «своё»/;
  await openSettings();
  expect(document.body.textContent).toMatch(says);
  cleanup();
  render(slot(NewThreadRightSidebarPanel, { projectId: null }));
  fireEvent.click(screen.getByRole("tab", { name: "Модели" }));
  await screen.findByText("Общие настройки");
  expect(document.body.textContent).toMatch(says);
  cleanup();
  bb.answers["status"] = { runtimeMode: "stock", pluginVersion: "1", vkCapabilities: {} };
  render(<OrchestratorSettingsSection />);
  await screen.findByText(says);
});

describe("a chat whose project BB has not named yet", () => {
  it("takes the project of its own message field", async () => {
    bb.threadStatus = "loading";
    bb.page = { projectId: "Q", threadId: "B" };
    bb.composer = composerOf("A", "P");
    await openSettings();
    expect(callsOf("projectSettingsGet")).toEqual([{ projectId: "P" }]);
  });

  it.each([["loading", /^Узнаём, к какому проекту/], ["error", /^Не удалось узнать, к какому проекту/]] as const)("is no screen without a project: %s", async (status, says) => {
    bb.threadStatus = status;
    bb.page = { projectId: "Q", threadId: "B" };
    render(slot(ThreadRightSidebarPanel, { threadId: "A" }));
    for (const name of ["Проект", "В работе", "Модели", "План"]) {
      fireEvent.click(screen.getByRole("tab", { name }));
      expect(await screen.findByText(says)).toBeTruthy();
    }
    expect(screen.queryByText("Общие настройки")).toBeNull();
    expect(callsOf("handoffListPipelines")).toEqual([]);
  });
});
