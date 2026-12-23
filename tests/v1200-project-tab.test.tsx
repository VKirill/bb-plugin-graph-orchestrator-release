// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  asDraft, asParts, PmComposerControls, PmWorldModelTab, PROJECT_ALIGN_PROMPT, PROJECT_AUDIT_PROMPT, PROJECT_CONNECT_PROMPT, ThreadRightSidebarPanel,
} from "@/src/modules/pm-room/ui";
import { bb, brief, callsOf, composerOf, passport, resetBb, slot, unfold } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);

/** What a ready text says about the place the page shows. */
const IN_P = "\n\nПапка проекта: /work/P";
const card = () => screen.findByRole("region", { name: "Что известно о проекте" });
const READY = {
  isUnderGit: true, hasCommits: true, isMainBranchOnServer: false, notChecked: ["test in web: it starts a watcher and never ends"],
  checks: [
    { name: "typecheck", kind: "typecheck" as const, folder: ".", command: "npm run typecheck", source: "package.json" },
    { name: "test", kind: "test" as const, folder: "web", command: "npm test", source: "web/package.json" },
    { name: "pytest", kind: "test" as const, folder: "api", command: "npm test", source: "api/package.json" },
  ],
};

function openSidePanel(): void {
  bb.projectOfThread = { A: "P" };
  bb.composer = composerOf("A", "P");
  render(slot(ThreadRightSidebarPanel, { threadId: "A" }));
  fireEvent.click(screen.getByRole("tab", { name: "Проект" }));
}

/** Beside its card the panel keeps the other facts about a project folded away. */
async function openFactsInPanel(): Promise<void> {
  openSidePanel();
  await screen.findByText("Подробнее");
  unfold("Подробнее");
}

async function askFor(name: string): Promise<void> {
  bb.answers["pmGetProjectPassport"] = passport("P", { structure: { name: "Slices", file: "A.md" } });
  render(<PmWorldModelTab />);
  fireEvent.click(await screen.findByRole("button", { name }));
  cleanup();
}

async function fieldWith(text: string, projectId = "P") {
  bb.composer = composerOf(null, projectId, { text, isEmpty: false });
  render(<PmComposerControls />);
  await act(async () => undefined);
  cleanup();
  return bb.composer;
}

beforeEach(() => {
  resetBb();
  bb.page = { projectId: "P", threadId: null };
  bb.projects = [{ id: "P", name: "Shop" }, { id: "Q", name: "Blog" }];
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(cleanup);

it.each([
  [{ onboarded: false }, "Подключить проект", PROJECT_CONNECT_PROMPT],
  [{}, "Проверить настройку", PROJECT_AUDIT_PROMPT],
])("there is one button for the setup, and it opens a chat of the project: %o", async (known, label, text) => {
  bb.answers["pmGetProjectPassport"] = passport("P", known);
  render(<PmWorldModelTab />);
  fireEvent.click(await screen.findByRole("button", { name: label }));
  expect(bb.navigate.toCompose.mock.calls).toEqual([[{ projectId: "P", hostId: "host-P", initialPrompt: asParts(text + IN_P), focusPrompt: true }]]);
  expect(screen.queryByRole("button", { name: /Изучить/ })).toBeNull();
  expect(screen.queryByLabelText(/Номер|Папка|Главная цель|Как устроить код/)).toBeNull();
  expect(callsOf("pmGetWorldModel")).toEqual([]);
});

const SITES = Array.from({ length: 8 }, (_, index) => "site-" + String(index + 1));
it.each([
  ["project page", () => { render(<PmWorldModelTab />); }],
  ["side panel", openSidePanel],
  ["message field", () => { bb.composer = composerOf("shelf", "P"); render(<PmComposerControls />); fireEvent.click(document.querySelector(".go-composer-trigger")!); }],
])("in a folder above several projects the %s offers a section instead of the setup", async (_name, open) => {
  bb.answers["pmGetProjectPassport"] = passport("P", { onboarded: false, projectsInside: SITES });
  open();
  await screen.findByText(/В этой папке лежат отдельные проекты: site-1, site-2, site-3, site-4, site-5, site-6 и ещё 2\./);
  expect(screen.queryByRole("button", { name: /Подключить проект|Проверить настройку/, hidden: true })).toBeNull();
  expect(screen.queryByText(/^Пока не написано, что это за проект/)).toBeNull();
});

it.each([
  ["side panel", openSidePanel],
  ["message field", () => { bb.composer = composerOf("one", "P"); render(<PmComposerControls />); fireEvent.click(document.querySelector(".go-composer-trigger")!); }],
])("the %s shows the folder before anything is pressed, and the text names it", async (_name, open) => {
  bb.answers["pmGetProjectPassport"] = passport("P", { onboarded: false });
  bb.answers["pmGetComposerPrefs"] = { participationMode: "pm-and-graph", routeOverride: "auto", qualityLoopMode: "blockers-only", appetitePreset: "small" };
  open();
  await screen.findByText("/work/P");
  const connect = await screen.findByRole<HTMLButtonElement>("button", { name: "Подключить проект", hidden: true });
  await waitFor(() => expect(connect.disabled).toBe(false));
  await act(async () => { fireEvent.click(connect); });
  expect(bb.composer!.replace.mock.calls).toEqual([[asDraft(PROJECT_CONNECT_PROMPT + IN_P)]]);
});

it("shows what is known in plain words, and one line for a check in several folders", async () => {
  bb.answers["pmGetProjectPassport"] = passport("P", {
    productSummary: "Sell tickets", noGos: ["Never delete orders"], readiness: READY, structure: { name: "Vertical Slices", file: ".ai-factory/ARCHITECTURE.md" },
  });
  render(<PmWorldModelTab />);
  await screen.findByText("Sell tickets");
  const { textContent } = await card();
  expect(textContent).toContain("Never delete orders");
  expect(textContent).toContain("Код под контролем версийДа.");
  expect(textContent).toContain("После правок сами запускаются: согласованность кода, тесты (web, api). Проверки отдельной папки запускаются, только когда правки её затронули.");
  expect(textContent).toContain("Есть в проекте, но не запустится: 1 проверка");
  expect(textContent).toContain("it starts a watcher");
  expect(textContent).toContain("Vertical Slices. Описано в файле .ai-factory/ARCHITECTURE.md.");
  fireEvent.click(screen.getByRole("button", { name: "Привести код к этой схеме" }));
  expect(bb.navigate.toCompose).toHaveBeenCalledWith({ projectId: "P", hostId: "host-P", initialPrompt: asParts(PROJECT_ALIGN_PROMPT + IN_P), focusPrompt: true });
});

it("shows the words the owner agreed to instead of the notes for agents", async () => {
  bb.answers["pmGetProjectPassport"] = passport("P", {
    productSummary: "Sell tickets", noGos: ["Never delete orders"], structure: { name: "Vertical Slices", file: ".ai-factory/ARCHITECTURE.md" },
    forOwner: { goal: "Продавать билеты.", noGos: ["Не удалять заказы."], architecture: "У каждого дела своя папка." },
  });
  render(<PmWorldModelTab />);
  await screen.findByText("Продавать билеты.");
  const { textContent } = await card();
  expect(textContent).toContain("Не удалять заказы.");
  expect(textContent).toContain("У каждого дела своя папка. Описано в файле .ai-factory/ARCHITECTURE.md.");
  expect(textContent).not.toMatch(/Sell tickets|Never delete|Vertical Slices/);
});

it.each([["project page", async () => { render(<PmWorldModelTab />); }], ["side panel", openFactsInPanel]])(
  "the %s says when goal and rules are those of the program around the folder", async (_name, open) => {
    bb.answers["pmGetProjectPassport"] = passport("P", { inheritedFrom: "/work", productSummary: "Sell tickets" });
    await open();
    await screen.findByText(/Общие для всей программы, частью которой является эта папка/);
    expect(document.body.textContent).toContain("Они записаны в папке /work.");
    cleanup();
    bb.answers["pmGetProjectPassport"] = passport("P");
    await open();
    await screen.findByText("/work/P");
    expect(document.body.textContent).not.toContain("Общие для всей программы");
  });

it("the project page offers the connected sections by name, and everything below is about the chosen one", async () => {
  const SECTIONS = [{ name: "Сайты / Торты", hostId: "mac", folder: "/work/cakes" }, { name: "Сайты / Шатры", hostId: "mac", folder: "/work/tents" }];
  bb.answers["pmListConnectedSections"] = ({ projectId }: { projectId: string }) => (projectId === "P" ? SECTIONS : []);
  bb.answers["pmGetProjectPassport"] = ({ projectId, workspaceRoot = "/work/cakes" }: { projectId: string; workspaceRoot?: string }) =>
    passport(projectId, { workspaceRoot, hostId: "mac", productSummary: "All about " + workspaceRoot });
  bb.answers["pmSaveIdeaOrMilestone"] = { ok: true, kind: "idea", relPath: "IDEAS.md", totalCount: 1 };
  render(<PmWorldModelTab />);
  const choice = await screen.findByLabelText<HTMLSelectElement>("Раздел");
  await screen.findByText("All about /work/cakes");
  expect(choice.selectedOptions[0]!.textContent).toBe("Сайты / Торты");
  fireEvent.change(choice, { target: { value: Array.from(choice.options).find(({ textContent }) => textContent === "Сайты / Шатры")!.value } });
  await screen.findByText("All about /work/tents");
  expect(callsOf("pmGetProjectPassport").at(-1)).toEqual({ projectId: "P", workspaceRoot: "/work/tents", hostId: "mac" });
  fireEvent.change(screen.getByLabelText("Название"), { target: { value: "Gift cards" } });
  fireEvent.click(screen.getByRole("button", { name: "Сохранить идею" }));
  await waitFor(() => expect(callsOf("pmSaveIdeaOrMilestone")[0]).toMatchObject({ workspaceRoot: "/work/tents", hostId: "mac" }));
  // Another project has sections of its own, or none.
  fireEvent.change(screen.getByLabelText("Проект"), { target: { value: "Q" } });
  await waitFor(() => expect(screen.queryByLabelText("Раздел")).toBeNull());
  expect(callsOf("pmGetProjectPassport").at(-1)).toEqual({ projectId: "Q" });
});

it.each([
  ["not offered while it is the one shown", "/work/P", false],
  ["offered when BB took another folder for the project", "/work/cakes", true],
])("a single connected section is %s", async (_name, folder, isOffered) => {
  bb.answers["pmListConnectedSections"] = [{ name: "Торты", hostId: "host-P", folder }];
  render(<PmWorldModelTab />);
  await screen.findByText("/work/P");
  await waitFor(() => expect(callsOf("pmListConnectedSections")).toHaveLength(1));
  if (!isOffered) return expect(screen.queryByLabelText("Раздел")).toBeNull();
  const choice = await screen.findByLabelText<HTMLSelectElement>("Раздел");
  expect(choice.selectedOptions[0]!.textContent).toBe("Выберите раздел");
});

it("the side panel opens the notes where they lie, also above the folder", async () => {
  bb.answers["pmGetProjectPassport"] = passport("P", {
    workspaceRoot: "/work/shop/apps/bot", inheritedFrom: "/work/shop",
    wikiPaths: { productMap: "../../.orchestrator/wiki/PRODUCT-MAP.md", architecture: ".orchestrator/wiki/ARCHITECTURE.md", roadmap: "../../.orchestrator/wiki/ROADMAP.md", ideas: "../../.orchestrator/wiki/IDEAS.md", inFlight: "x" },
  });
  await openFactsInPanel();
  await waitFor(() => expect(bb.fileLinks).toContain("/work/shop/.orchestrator/wiki/PRODUCT-MAP.md"));
  expect(bb.fileLinks).toContain("/work/shop/apps/bot/.orchestrator/wiki/ARCHITECTURE.md");
  expect(bb.fileLinks).toContain("/work/shop/.orchestrator/wiki/IDEAS.md");
});

it("says what is missing, and nothing about what nobody has looked at", async () => {
  bb.answers["pmGetProjectPassport"] = passport("P", { readiness: { isUnderGit: false, hasCommits: false, isMainBranchOnServer: false, checks: [], notChecked: [] } });
  const view = render(<PmWorldModelTab />);
  await screen.findByText("Автоматических проверок нет: ошибки в коде увидит только проверяющий агент.");
  expect((await card()).textContent).toContain("Код под контролем версийНет.");
  expect((await card()).textContent).toContain("Как разложен кодПока не описано.");
  expect(screen.queryByRole("button", { name: "Привести код к этой схеме" })).toBeNull();
  view.unmount();
  bb.answers["pmGetProjectPassport"] = passport("P");
  render(<PmWorldModelTab />);
  await screen.findByText(/^Пока не написано, что это за проект/);
  expect((await card()).textContent).not.toMatch(/контролем версий|проверок/);
});

it("without a project it lists the proposals of all, and a chosen one is asked about by its ID", async () => {
  bb.page = { projectId: null, threadId: null };
  bb.answers["pmListDiscoveryBriefs"] = [brief({ projectId: "Q" })];
  render(<PmWorldModelTab />);
  await screen.findByText("проект Blog");
  expect(screen.queryByRole("button", { name: /Подключить|Проверить настройку/ })).toBeNull();
  expect(callsOf("pmGetProjectPassport")).toEqual([]);
  fireEvent.change(screen.getByLabelText("Проект"), { target: { value: "Q" } });
  await screen.findByRole("button", { name: "Проверить настройку" });
  expect(callsOf("pmListDiscoveryBriefs").at(-1)).toEqual({ status: "awaiting_approval", projectId: "Q" });
  fireEvent.change(screen.getByLabelText("Проект"), { target: { value: "" } });
  await act(async () => undefined);
  expect(callsOf("pmListDiscoveryBriefs").at(-1)).toEqual({ status: "awaiting_approval" });
});

it.each([
  ["my draft", "below"],
  ["", "already there"],
  // The owner's words, wherever they were typed into a ready text.
  [" — leave payments alone", "below"],
  ["\n\nAnd be quick.", "below"],
  // The same request about a folder whose name begins alike.
  ["-api", "below"],
] as const)("a ready text goes below whatever the owner wrote: %s", async (typed, place) => {
  const ready = PROJECT_AUDIT_PROMPT + IN_P;
  await askFor("Проверить настройку");
  const { insert, replace } = await fieldWith(typed === "my draft" ? typed : ready + typed);
  expect(insert.mock.calls).toEqual(place === "below" ? [[asParts(ready), { at: "end", block: true }]] : []);
  expect(replace.mock.calls).toEqual([]);
  // It was on its way once. Later chats have nothing to do with it.
  expect((await fieldWith("another draft")).insert.mock.calls).toEqual([]);
});

it("a ready text that nobody touched makes room for the next one, but not in a chat of another project", async () => {
  await askFor("Привести код к этой схеме");
  await askFor("Проверить настройку");
  expect((await fieldWith(PROJECT_ALIGN_PROMPT + IN_P, "Q")).replace.mock.calls).toEqual([]);
  expect((await fieldWith(PROJECT_ALIGN_PROMPT + IN_P)).replace.mock.calls).toEqual([[asDraft(PROJECT_AUDIT_PROMPT + IN_P)]]);
});

it.each([["project page", async () => { render(<PmWorldModelTab />); }], ["side panel", openFactsInPanel]])(
  "the %s tells the owner what the owner agreed to, not what agents read", async (_name, open) => {
    bb.answers["pmGetProjectPassport"] = passport("P", {
      productSummary: "Sell tickets", noGos: ["Never delete orders"], structure: { name: "Vertical Slices", file: "A.md" },
      forOwner: { goal: "Продавать билеты", noGos: ["Не удалять заказы"], architecture: "Каждая часть магазина лежит отдельно." },
    });
    await open();
    await screen.findByText("Продавать билеты");
    expect(document.body.textContent).toContain("Не удалять заказы");
    expect(document.body.textContent).toContain("Каждая часть магазина лежит отдельно.");
    expect(document.body.textContent).not.toMatch(/Sell tickets|Never delete orders|Vertical Slices/);
  });
