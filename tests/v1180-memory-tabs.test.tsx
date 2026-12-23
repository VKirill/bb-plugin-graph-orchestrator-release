// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SleepDistillerTab, WikiGraphTab } from "@/src/modules/memory-hub/ui";
import { announce, bb, callsOf, later, passport, resetBb } from "./fixtures/app-sdk";
import { episode, note, overview } from "./fixtures/memory";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);

const search = (words: string): void => {
  fireEvent.change(screen.getByLabelText("Что найти"), { target: { value: words } });
  fireEvent.click(screen.getByRole("button", { name: "Найти" }));
};

beforeEach(() => {
  resetBb();
  bb.page = { projectId: "P", threadId: null };
  bb.projects = [{ id: "P", name: "Магазин" }, { id: "Q", name: "Блог" }];
  bb.answers["memoryListWiki"] = ({ projectId }: { projectId: string }) => [note({ projectId, title: "Заметка " + projectId })];
  bb.answers["memorySearch"] = { episodes: [episode({ projectId: "Q" })], wikiNodes: [], entities: [] };
  bb.answers["distillerGetOverview"] = overview();
  bb.answers["nightReviewerListLessons"] = { lessons: [], variants: [], latestNight: null };
  bb.answers["settingsGet"] = { nightlyDistillerEnabled: true };
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(cleanup);

describe("the notes of a project", () => {
  it("are those of the page without asking for an ID, and of another project once it is chosen", async () => {
    render(<WikiGraphTab />);
    await screen.findByText("Заметка P");
    expect(screen.queryByRole("alert")).toBeNull();
    const late = later();
    bb.answers["memoryListWiki"] = ({ projectId }: { projectId: string }) => (projectId === "Q" ? late.promise : [note()]);
    fireEvent.change(screen.getByLabelText("Проект"), { target: { value: "Q" } });
    // Nothing of the one before is shown as if it belonged to the new one.
    expect(screen.queryByText("Заметка P")).toBeNull();
    await late.resolve([note({ title: "Заметка Q" })]);
    expect(screen.getByText("Заметка Q")).toBeTruthy();
    expect(callsOf("memoryListWiki").map(({ projectId }) => projectId)).toEqual(["P", "Q"]);
  });

  it("are read again from the folder BB knows, and a file that cannot be read is named", async () => {
    bb.answers["memorySyncWiki"] = { wikiNodes: [note({ title: "Новая" })], totalPages: 1, parseErrors: [] };
    render(<WikiGraphTab />);
    const again = await screen.findByRole<HTMLButtonElement>("button", { name: "Перечитать из папки" });
    await waitFor(() => expect(again.disabled).toBe(false));
    fireEvent.click(again);
    await screen.findByText("Прочитано: 1 заметка.");
    expect(screen.getByText("Новая")).toBeTruthy();
    expect(callsOf("memorySyncWiki")).toEqual([{ projectId: "P", workspaceRoot: "/work/P", hostId: "host-P" }]);
    bb.answers["memorySyncWiki"] = { wikiNodes: [], totalPages: 0, parseErrors: [{ relPath: "a.md", code: "x", field: null, message: "no title" }] };
    fireEvent.click(again);
    expect((await screen.findByRole("alert")).textContent).toContain("a.md (no title)");
  });

  it("have an ordinary empty state, also without a folder or a project", async () => {
    bb.answers["memoryListWiki"] = [];
    bb.answers["pmGetProjectPassport"] = passport("P", { connected: false, workspaceRoot: null, hostId: null, problem: "No folder" });
    const view = render(<WikiGraphTab />);
    await screen.findByText(/Заметок пока нет/);
    await screen.findByText(/Папку проекта сейчас не найти/);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Перечитать из папки" }).disabled).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();
    view.unmount();
    bb.page = { projectId: null, threadId: null };
    render(<WikiGraphTab />);
    expect(screen.getByText("Выберите проект, чтобы увидеть его заметки.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("the search in the memory", () => {
  it("asks only when told to, in this project or in all of them", async () => {
    render(<WikiGraphTab />);
    await announce({ kind: "memory-episode-recorded" });
    expect(callsOf("memorySearch")).toEqual([]);
    search("оплата");
    await screen.findByText("Кнопка оплаты исправлена.");
    expect(screen.getByText("Не сработало: Ждать ответа банка")).toBeTruthy();
    expect(callsOf("memorySearch").at(-1)).toMatchObject({ query: "оплата", projectId: "P" });
    fireEvent.click(screen.getByLabelText("Искать во всех проектах"));
    await screen.findByText(/Блог · /);
    expect("projectId" in callsOf("memorySearch").at(-1)!).toBe(false);
    await announce({ kind: "memory-episode-recorded" });
    expect(callsOf("memorySearch")).toHaveLength(3);
  });

  it("says that nothing was found, which is not the same as a failure", async () => {
    bb.answers["memorySearch"] = { episodes: [], wikiNodes: [], entities: [] };
    render(<WikiGraphTab />);
    search("x");
    await screen.findByText("Ничего не нашлось.");
    bb.answers["memorySearch"] = () => { throw new Error("offline"); };
    search("y");
    expect((await screen.findByRole("alert")).textContent).toContain("Не удалось поискать в памяти: offline");
    expect(screen.queryByText("Ничего не нашлось.")).toBeNull();
    // The connection is back, and the same words are searched for again.
    bb.answers["memorySearch"] = { episodes: [], wikiNodes: [], entities: [] };
    fireEvent.click(screen.getByRole("button", { name: "Найти" }));
    await screen.findByText("Ничего не нашлось.");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("names what a part of a word belongs to, but not the word that was searched for", async () => {
    const named = (canonicalName: string) => ({ entityId: canonicalName, entityKind: "technology", canonicalName, projectId: null, metadata: {}, createdAt: 1, updatedAt: 1 });
    bb.answers["memorySearch"] = { episodes: [], wikiNodes: [], entities: [named("PostgreSQL")] };
    render(<WikiGraphTab />);
    search("gres");
    expect((await screen.findByText(/Похожие названия/)).textContent).toContain("PostgreSQL. Поищите по полному названию.");
    search("postgresql");
    await screen.findByText("Ничего не нашлось.");
  });
});

describe("the night review", () => {
  it("shows causes, cases and changes in words, the newest first", async () => {
    render(<SleepDistillerTab />);
    const causes = await screen.findByRole("region", { name: "Из-за чего ошибались агенты" });
    expect(Array.from(causes.querySelectorAll("li")).map((item) => item.textContent)).toEqual(["Задача была сказана неясно: 4", "Агент не знал, как это делать: 1"]);
    expect(screen.getAllByText(/^Случай/).map((item) => item.textContent)).toEqual(["Случай 2", "Случай 1"]);
    for (const text of ["Было", "Почему плохо", "Стало", "принята"]) expect(screen.getByText(text)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/skill_gap|evolve|FActScore|holdout/i);
  });

  it("can be narrowed to one kind of work, and a late answer for another kind is dropped", async () => {
    render(<SleepDistillerTab />);
    await screen.findByText("Случай 2");
    const late = later();
    bb.answers["distillerGetOverview"] = ({ routeKind }: { routeKind?: string }) => (routeKind === "docs" ? late.promise : { ...overview(), events: [] });
    const kind = screen.getByLabelText("Какие работы показать ниже");
    fireEvent.change(kind, { target: { value: "docs" } });
    fireEvent.change(kind, { target: { value: "fix" } });
    await screen.findByText(/Пока ничего не записано/);
    await late.resolve(overview());
    expect(screen.queryByText("Случай 2")).toBeNull();
    expect(callsOf("distillerGetOverview").map(({ routeKind }) => routeKind)).toEqual([undefined, "docs", "fix"]);
    await act(async () => undefined);
  });
});
