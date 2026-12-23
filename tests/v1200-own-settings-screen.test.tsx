// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ProjectSettingsChanges, ProjectSettingsUpdateInput } from "@/src/contracts/pm-schemas";
import { orchestratorSettingsSchema, projectSettingsUpdateInputSchema } from "@/src/contracts/pm-schemas";
import { sectionSchema } from "@/src/contracts/section-schemas";
import { MODEL_ROLES, ROLE_GROUPS, withChanges } from "@/src/modules/pm-room";
import { forgetWhatIsKnown, NewThreadRightSidebarPanel, OrchestratorSettingsSection, ThreadRightSidebarPanel } from "@/src/modules/pm-room/ui";
import { announce, bb, callsOf, composerOf, later, resetBb, slot } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);

const COMMON = orchestratorSettingsSchema.parse({
  roleModels: { "code-worker": { providerId: "p1", model: "m-common", reasoningLevel: "high" } }, autoEscalateFailures: 2,
  defaultQualityLoopMode: "blockers-only", maxParallelWorkers: 3,
  allowGreenAutoAdvance: true, slopFreeZones: [], nightlyDistillerEnabled: true, repowiseUrl: "local", gitnexusUrl: "local",
  envCatalogBindings: [], gitDelivery: {},
});
/** What the hub keeps, by project. */
let kept: Record<string, { isOwn: boolean; changes: ProjectSettingsChanges; carefulPaths?: string[] }>;
const of = (projectId: string) => kept[projectId] ??= { isOwn: false, changes: {} };
const place = (projectId: string) => sectionSchema.parse({ projectId, hostId: "host", folder: "/work/" + projectId, top: null });
const answer = (projectId: string) => ({
  carefulPaths: [], ...of(projectId), settings: of(projectId).isOwn ? withChanges(COMMON, of(projectId).changes) : COMMON, section: place(projectId), isOfWholeProject: false,
});
const button = (name: string | RegExp) => screen.findByRole<HTMLButtonElement>("button", { name });
const workers = () => screen.getByText("Агентов одновременно", { exact: false }).closest<HTMLElement>(".go-set-row")!;
/** What few people need is folded away. */
const openMore = async () => { await waitFor(() => { fold("Дополнительно").open = true; fireEvent(fold("Дополнительно"), new Event("toggle")); expect(fold("Дополнительно").open).toBe(true); }); };
const fold = (title: string) => screen.getByText(title).closest("details")!;

async function openSettings(threadId = "A") {
  render(slot(ThreadRightSidebarPanel, { threadId }));
  fireEvent.click(screen.getByRole("tab", { name: "Настройки" }));
  await screen.findByText("Агентов одновременно", { exact: false });
}

beforeEach(() => {
  resetBb();
  kept = {};
  bb.projectOfThread = { A: "P", B: "Q" };
  bb.providers = [{ id: "p1" }];
  Object.assign(bb.answers, {
    settingsGet: { ...COMMON, envCatalogStatus: {} },
    settingsUpdate: ({ shownIn, ...changes }: { shownIn?: { projectId: string } }) =>
      (shownIn !== undefined && of(shownIn.projectId).isOwn ? { ok: false, reasonCode: "own_settings_hold" } : withChanges(COMMON, changes)),
    projectSettingsGet: ({ projectId }: { projectId: string }) => answer(projectId),
    projectSettingsUpdate: (input: ProjectSettingsUpdateInput) => {
      const { section: { projectId }, isOwn, changes, reset } = projectSettingsUpdateInputSchema.parse(input);
      const now = of(projectId);
      kept[projectId] = {
        isOwn: isOwn ?? now.isOwn, carefulPaths: reset ? [] : now.carefulPaths ?? [],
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
  expect((await button("Для всех проектов")).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(await button("Агентов одновременно: больше"));
  await screen.findByText("Сохранено для всех проектов.");
  expect(callsOf("settingsUpdate")).toEqual([{ maxParallelWorkers: 4, shownIn: place("P") }]);

  fireEvent.click(await button("Только здесь"));
  await screen.findByText("Теперь здесь действуют свои настройки.");
  expect(screen.queryByText("своё")).toBeNull();
  fireEvent.click(await button("Агентов одновременно: больше"));
  await screen.findByText("Сохранено только для этого проекта.");
  expect(callsOf("settingsUpdate")).toHaveLength(1);
  expect(callsOf("projectSettingsUpdate")).toEqual([{ section: place("P"), isOwn: true }, { section: place("P"), changes: { maxParallelWorkers: 4 } }]);
  expect(within(workers()).getByText("своё")).toBeTruthy();
  expect(screen.getAllByText("своё")).toHaveLength(1);
});

it("everything on the first screen can differ from project to project, and says so", async () => {
  kept["P"] = { isOwn: true, changes: {} };
  await openSettings();
  fireEvent.click(await button("Строго"));
  await screen.findByText("Исправляется всё, что нашли проверяющие");
  fireEvent.change(screen.getByLabelText(/Разговор с вами/), { target: { value: "auto" } });
  await waitFor(() => expect(callsOf("projectSettingsUpdate")).toHaveLength(2));
  fireEvent.click(await button("Как есть"));
  await screen.findByText("«Сделал deploy»");
  fireEvent.change(screen.getByLabelText(/Что с ней делать/), { target: { value: "commit-only" } });
  await waitFor(() => expect(callsOf("projectSettingsUpdate").map((call) => (call as ProjectSettingsUpdateInput).changes)).toEqual([
    { defaultQualityLoopMode: "zero-bug-hunt", coderFixAttempts: 3, fixerEscalationAttempts: 2 }, { chatLanguage: "auto" }, { technicalTerms: "keep" }, { gitDelivery: { deliveryTarget: "commit-only" } },
  ]));
  expect(callsOf("settingsUpdate")).toEqual([]);
  // Thoroughness and rounds, two languages and the finished work.
  expect(screen.getAllByText("своё")).toHaveLength(5);
});

it("counts the rounds a run really makes, and one round is the quick way", async () => {
  await openSettings();
  const rounds = () => screen.getByRole("group", { name: "Кругов исправлений" }).textContent;
  expect(rounds()).toContain("2");
  fireEvent.click(await button("Кругов исправлений: меньше"));
  await waitFor(() => expect(callsOf("settingsUpdate")).toEqual([{ coderFixAttempts: 1, fixerEscalationAttempts: 0, shownIn: place("P") }]));
});

describe("models", () => {
  const picked = { providerId: "p2", model: "m-other", reasoningLevel: "high" };
  const row = (name: string) => screen.getAllByText(name, { exact: false }).map((element) => element.closest("details")).find((element) => element !== null)!;

  const openRow = (name: string): void => { row(name).open = true; fireEvent(row(name), new Event("toggle")); };

  it("looking changes nothing, although the picker of BB reports a model by itself", async () => {
    await openSettings();
    fireEvent(fold("Все роли по отдельности: 17"), new Event("toggle"));
    for (const name of ["Разговор и план", "Код", "Проверка", "Тексты и реклама"]) openRow(name);
    expect(await screen.findAllByRole("button", { name: "Выбрать M First" })).toHaveLength(3);
    await act(async () => undefined);
    expect(callsOf("settingsUpdate")).toEqual([]);
  });

  it("shows what really works, also where nobody has chosen, and asks the machine of this folder", async () => {
    bb.answers["modelsInUse"] = ({ roleModels }: { roleModels: object }) => ({ ...Object.fromEntries(MODEL_ROLES.map((role) => [role, picked])), ...roleModels });
    await openSettings();
    await waitFor(() => expect(row("Проверка").textContent).toContain("подобрана"));
    expect(callsOf("modelsInUse")).toEqual([{ hostId: "host", roleModels: COMMON.roleModels }]);
    // One role of the group was chosen, so its four models are two.
    expect(row("Код").textContent).toContain("разные");
    expect(screen.getByText("часть выбрана вами")).toBeTruthy();
  });

  it("a group is changed as one, and left to the program again as one", async () => {
    await openSettings();
    openRow("Код");
    fireEvent.click(await within(row("Код")).findByRole("button", { name: /Выбор модели/ }));
    expect(callsOf("settingsUpdate")).toEqual([]);
    fireEvent.click(await within(row("Код")).findByRole("button", { name: "Выбрать M New" }));
    await waitFor(() => expect(callsOf("settingsUpdate")).toEqual([{ roleModels: Object.fromEntries(ROLE_GROUPS.code.map((role) => [role, { providerId: "p1", model: "m-new", reasoningLevel: "high" }])), shownIn: place("P") }]));
    fireEvent.click(await within(row("Код")).findByRole("button", { name: "Пусть подберёт сам" }));
    await waitFor(() => expect(callsOf("settingsUpdate").at(-1)).toEqual({ roleModels: Object.fromEntries(ROLE_GROUPS.code.map((role) => [role, null])), shownIn: place("P") }));
  });

  it("forgets the owner's choice only after a question", async () => {
    await openSettings();
    fireEvent.click(await button("Подобрать заново"));
    expect(screen.getByText(/Забыть 1 модель, которую вы выбрали/)).toBeTruthy();
    fireEvent.click(await button("Оставить мои"));
    expect(callsOf("settingsUpdate")).toEqual([]);
    fireEvent.click(await button("Подобрать заново"));
    fireEvent.click(await button("Да, подобрать"));
    await waitFor(() => expect(callsOf("settingsUpdate")).toEqual([{ roleModels: Object.fromEntries(MODEL_ROLES.map((role) => [role, null])), shownIn: place("P") }]));
  });

  it.each([["Только здесь", "Для всех проектов", true], ["Для всех проектов", "Только здесь", false]])(
    "asked under «%s», the question is gone under «%s»", async (_here, other, isOwn) => {
      kept["P"] = { isOwn, changes: { roleModels: { "code-worker": picked } } };
      await openSettings();
      fireEvent.click(await button("Подобрать заново"));
      expect(screen.getByRole("group", { name: "Подобрать модели заново" }).textContent).toContain(isOwn ? "Остальные проекты не изменятся" : "для всех проектов");
      fireEvent.click(await button(other));
      await waitFor(async () => expect((await button(other)).getAttribute("aria-pressed")).toBe("true"));
      expect(screen.queryByRole("button", { name: "Да, подобрать" })).toBeNull();
    });

  it("warns when one company would write and check", async () => {
    const claude = { providerId: "claude-code", model: "claude-opus-5-6", reasoningLevel: "high" };
    bb.answers["modelsInUse"] = Object.fromEntries(MODEL_ROLES.map((role) => [role, claude]));
    await openSettings();
    expect(await screen.findByText(/Код пишет и проверяет одна компания/)).toBeTruthy();
  });

  it("says who picks when BB names no provider", async () => {
    bb.answers["modelsInUse"] = Object.fromEntries(MODEL_ROLES.map((role) => [role, null]));
    await openSettings();
    expect(await screen.findByText(/модель он выберет сам/)).toBeTruthy();
    expect(row("Проверка").textContent).toContain("выберет BB");
  });
});

it("the common ones hold again without losing the project's own", async () => {
  kept["P"] = { isOwn: true, changes: { maxParallelWorkers: 7, roleModels: { "code-worker": null } } };
  await openSettings();
  expect(workers().textContent).toContain("7");
  fireEvent.click(await button("Для всех проектов"));
  await screen.findByText(/Свои настройки этого проекта сохранены \(2 значения\)/);
  expect(workers().textContent).toContain("3");
  fireEvent.click(await button("Только здесь"));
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
  expect(callsOf("projectSettingsUpdate")).toEqual([{ section: place("P"), reset: true }]);
  // Still the project's own page: the next change must not reach every project by surprise.
  expect((await button("Только здесь")).getAttribute("aria-pressed")).toBe("true");
  expect(workers().textContent).toContain("3");
});

it("says that costly places are forgotten too, and offers it when there is nothing else", async () => {
  kept["P"] = { isOwn: true, changes: {}, carefulPaths: ["src/money/**"] };
  await openSettings();
  fireEvent.click(await button("Вернуть общие"));
  expect(screen.getByRole("group", { name: "Вернуть общие настройки" }).textContent).toContain("Отмеченные дорогие места тоже забудутся");
  fireEvent.click(await button("Да, вернуть общие"));
  await screen.findByText(/Свои значения забыты/);
  expect(screen.queryByRole("button", { name: "Вернуть общие" })).toBeNull();
});

it("nothing can be changed until it is known whose settings these are", async () => {
  bb.answers["projectSettingsGet"] = () => { throw new Error("offline"); };
  render(slot(ThreadRightSidebarPanel, { threadId: "A" }));
  fireEvent.click(screen.getByRole("tab", { name: "Настройки" }));
  await screen.findByText(/Не удалось узнать, какие настройки действуют в этом проекте: offline/);
  expect(screen.queryByRole("button", { name: "Агентов одновременно: больше" })).toBeNull();
  bb.answers["projectSettingsGet"] = answer("P");
  fireEvent.click(await button("Загрузить ещё раз"));
  expect(await button("Агентов одновременно: больше")).toBeTruthy();
});

it.each(["P", "Q"])("hears of changes made elsewhere, also when the same folder was opened from another project of BB: %s", async (projectId) => {
  await openSettings();
  kept["P"] = { isOwn: true, changes: { maxParallelWorkers: 9 } };
  await announce({ type: "settings.updated", projectId });
  await waitFor(() => expect(workers().textContent).toContain("9"));
  expect(callsOf("settingsGet")).toHaveLength(1);
});

it("an answer that comes late does not show the settings of another project", async () => {
  const saved = later();
  kept = { P: { isOwn: true, changes: { maxParallelWorkers: 7 } }, Q: { isOwn: true, changes: { maxParallelWorkers: 5 } } };
  bb.answers["projectSettingsUpdate"] = () => saved.promise;
  const view = render(slot(ThreadRightSidebarPanel, { threadId: "A" }));
  fireEvent.click(screen.getByRole("tab", { name: "Настройки" }));
  fireEvent.click(await button("Агентов одновременно: больше"));
  view.rerender(slot(ThreadRightSidebarPanel, { threadId: "B" }));
  await waitFor(() => expect(workers().textContent).toContain("5"));
  await saved.resolve({ ...answer("P"), changes: { maxParallelWorkers: 8 } });
  expect(workers().textContent).toContain("5");
});

it("a refused change is taken back on the screen", async () => {
  kept["P"] = { isOwn: true, changes: {} };
  bb.answers["projectSettingsUpdate"] = () => { throw new Error("denied"); };
  await openSettings();
  fireEvent.click(await button("Агентов одновременно: больше"));
  await screen.findByText("Не удалось сохранить настройки: denied");
  expect(workers().textContent).toContain("3");
});

it("does not call the common main branch the one of this project", async () => {
  kept["P"] = { isOwn: true, changes: {} };
  await openSettings();
  await openMore();
  const field = screen.getByLabelText<HTMLInputElement>(/Основная ветка/);
  expect(field.value).toBe("");
  expect(field.placeholder).toBe("какую назовёт проект");
  fireEvent.change(field, { target: { value: "main" } });
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(callsOf("projectSettingsUpdate")).toEqual([{ section: place("P"), changes: { gitDelivery: { baseBranch: "main" } } }]));
  await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>(/Основная ветка/).value).toBe("main"));
});

it("names the folder they are for, and says when they were made for the whole project", async () => {
  await openSettings();
  expect(document.body.textContent).toContain("Свои настройки действуют только в папке /work/P.");
  cleanup();
  forgetWhatIsKnown();
  kept["P"] = { isOwn: true, changes: { maxParallelWorkers: 7 } };
  bb.answers["projectSettingsGet"] = { ...answer("P"), isOfWholeProject: true };
  await openSettings();
  expect(document.body.textContent).toContain("Эти вы задали раньше сразу для всех папок проекта BB.");
  fireEvent.click(await button("Агентов одновременно: больше"));
  await screen.findByText("Сохранено только для этого проекта.");
  expect(document.body.textContent).not.toContain("для всех папок проекта BB");
});

it("changes nothing for a place whose folder nobody could name, and says what to do", async () => {
  kept["P"] = { isOwn: true, changes: { maxParallelWorkers: 7 } };
  bb.answers["projectSettingsGet"] = { ...answer("P"), section: null, isOfWholeProject: true };
  await openSettings();
  expect(document.body.textContent).toContain("Непонятно, о какой папке речь");
  for (const name of ["Для всех проектов", "Только здесь", "Агентов одновременно: больше"]) expect((await button(name)).disabled).toBe(true);
  // The common ones are the owner's, whatever the folder.
  bb.answers["projectSettingsGet"] = { ...answer("P"), isOwn: false, settings: COMMON, section: null };
  await announce({ type: "settings.updated", projectId: "P" });
  await waitFor(async () => expect((await button("Агентов одновременно: больше")).disabled).toBe(false));
});

it("outside of a project there is nothing to choose", async () => {
  render(slot(NewThreadRightSidebarPanel, { projectId: null }));
  fireEvent.click(screen.getByRole("tab", { name: "Настройки" }));
  await screen.findByText("Общие настройки");
  expect(screen.queryByRole("button", { name: "Только здесь" })).toBeNull();
  expect(callsOf("projectSettingsGet")).toEqual([]);
  await act(async () => undefined);
});

it("a branch name typed for this project is not saved for all when the scope changes under it", async () => {
  kept["P"] = { isOwn: true, changes: {} };
  await openSettings();
  await openMore();
  fireEvent.change(screen.getByLabelText(/Основная ветка/), { target: { value: "develop" } });
  // Another device chooses the common settings for this project.
  kept["P"] = { isOwn: false, changes: {} };
  await announce({ type: "settings.updated", projectId: "P" });
  await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>(/Основная ветка/).value).toBe("main"));
  fireEvent.blur(screen.getByLabelText(/Основная ветка/));
  await act(async () => undefined);
  expect(callsOf("settingsUpdate")).toEqual([]);
});

it("a value of the common settings is not changed for every project when this one has its own by now", async () => {
  await openSettings();
  expect((await button("Для всех проектов")).getAttribute("aria-pressed")).toBe("true");
  // Switched on in another window, and nothing was heard of it here.
  kept["P"] = { isOwn: true, changes: { maxParallelWorkers: 6 } };
  fireEvent.click(await button("Агентов одновременно: больше"));
  await screen.findByText(/здесь уже включили свои настройки/);
  expect((await button("Только здесь")).getAttribute("aria-pressed")).toBe("true");
  expect(workers().textContent).toContain("6");
  expect(screen.queryByText("Сохранено для всех проектов.")).toBeNull();
});

it("nothing can be changed while a failed reading leaves open whose settings these are", async () => {
  await openSettings();
  bb.answers["projectSettingsGet"] = () => { throw new Error("offline"); };
  await announce({ type: "settings.updated", projectId: "P" });
  await screen.findByText(/Не удалось узнать, какие настройки/);
  expect((await button("Агентов одновременно: больше")).disabled).toBe(true);
  expect((await button("Только здесь")).disabled).toBe(true);
  bb.answers["projectSettingsGet"] = answer("P");
  fireEvent.click(await button("Загрузить ещё раз"));
  await waitFor(async () => expect((await button("Агентов одновременно: больше")).disabled).toBe(false));
});

it("the same when it is the common settings that could not be read", async () => {
  await openSettings();
  bb.answers["settingsGet"] = () => { throw new Error("offline"); };
  await announce({ type: "settings.updated" });
  await screen.findByText(/Не удалось загрузить общие настройки/);
  fireEvent.click(await button("Агентов одновременно: больше"));
  expect(callsOf("settingsUpdate")).toEqual([]);
  bb.answers["settingsGet"] = { ...COMMON, maxParallelWorkers: 8, envCatalogStatus: {} };
  fireEvent.click(await button("Загрузить ещё раз"));
  await waitFor(() => expect(workers().textContent).toContain("8"));
  fireEvent.click(await button("Агентов одновременно: больше"));
  await waitFor(() => expect(callsOf("settingsUpdate")).toEqual([{ maxParallelWorkers: 9, shownIn: place("P") }]));
});

it("does not claim that a value holds when the answer says that the common ones do", async () => {
  kept["P"] = { isOwn: true, changes: {} };
  await openSettings();
  kept["P"] = { isOwn: false, changes: {} };
  fireEvent.click(await button("Агентов одновременно: больше"));
  expect(await screen.findByText(/сейчас здесь действуют общие настройки/)).toBeTruthy();
  expect(screen.queryByText("Сохранено только для этого проекта.")).toBeNull();
});

it("every screen of the common settings says that they reach projects with their own ones too", async () => {
  const says = /во всех проектах\. Там, где включены свои настройки, останутся только значения с отметкой «своё»|на все проекты\. Там, где включены свои настройки, останутся только значения с отметкой «своё»/;
  await openSettings();
  expect(document.body.textContent).toMatch(says);
  cleanup();
  render(slot(NewThreadRightSidebarPanel, { projectId: null }));
  fireEvent.click(screen.getByRole("tab", { name: "Настройки" }));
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
    expect(callsOf("projectSettingsGet")).toEqual([{ projectId: "P", threadId: "A", environmentId: "env-A" }]);
  });

  it.each([["loading", /^Узнаём, к какому проекту/], ["error", /^Не удалось узнать, к какому проекту/]] as const)("is no screen without a project: %s", async (status, says) => {
    bb.threadStatus = status;
    bb.page = { projectId: "Q", threadId: "B" };
    render(slot(ThreadRightSidebarPanel, { threadId: "A" }));
    for (const name of ["Сейчас", "Проект", "Настройки"]) {
      fireEvent.click(screen.getByRole("tab", { name }));
      expect(await screen.findByText(says)).toBeTruthy();
    }
    expect(screen.queryByText("Общие настройки")).toBeNull();
    expect(callsOf("handoffListPipelines")).toEqual([]);
  });
});
