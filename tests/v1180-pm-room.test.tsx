// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { PmWorldModelTab, ThreadRightSidebarPanel } from "@/src/modules/pm-room/ui";
import { announce, bb, callsOf, later, passport, resetBb, slot } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);

const field = (name: string) => screen.getByLabelText<HTMLInputElement>(name);
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });

beforeEach(() => {
  resetBb();
  bb.page = { projectId: "P", threadId: "A" };
  bb.projects = [{ id: "P", name: "Shop" }, { id: "Q", name: "Blog" }];
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(cleanup);

describe("another project in the PM room", () => {
  it("never gets folder or machine of the one before", async () => {
    const answers: Record<string, ReturnType<typeof later>> = { P: later(), Q: later() };
    bb.answers["pmGetProjectPassport"] = ({ projectId }: { projectId: string }) => answers[projectId]!.promise;
    bb.answers["pmSaveIdeaOrMilestone"] = { kind: "idea", relPath: "IDEAS.md" };
    render(<PmWorldModelTab />);
    await waitFor(() => expect(callsOf("pmGetProjectPassport")).toHaveLength(1));
    type("Проект", "Q");
    // Nothing can be typed before it is known where it would be saved.
    expect(field("Название").disabled).toBe(true);
    await answers["P"]!.resolve(passport("P"));
    const save = screen.getByRole<HTMLButtonElement>("button", { name: "Сохранить идею" });
    expect(save.disabled).toBe(true);
    await waitFor(() => expect(callsOf("pmGetProjectPassport")).toHaveLength(2));
    await answers["Q"]!.resolve(passport("Q"));
    type("Название", "New idea");
    fireEvent.click(save);
    await screen.findByText(/Идея сохранена/);
    // The chat of the page belongs to P, so it is not named either.
    expect(callsOf("pmSaveIdeaOrMilestone")).toEqual([{ projectId: "Q", workspaceRoot: "/work/Q", hostId: "host-Q", kind: "idea", title: "New idea" }]);
  });

  it("keeps what was typed for the one before, and why it could not be saved", async () => {
    const saving = later();
    bb.answers["pmSaveIdeaOrMilestone"] = () => saving.promise;
    render(<PmWorldModelTab />);
    await screen.findByText(/^Пока не написано, что это за проект/);
    type("Название", "Idea for the shop");
    type("Суть", "It sells more");
    fireEvent.click(screen.getByRole("button", { name: "Сохранить идею" }));
    type("Проект", "Q");
    expect([field("Название").value, field("Суть").value]).toEqual(["", ""]);
    await saving.reject(new Error("disk full"));
    expect(screen.queryByText(/disk full/)).toBeNull();
    type("Проект", "P");
    await waitFor(() => expect([field("Название").value, field("Суть").value]).toEqual(["Idea for the shop", "It sells more"]));
    expect(await screen.findByText(/disk full/)).toBeTruthy();
    // The same text in the side panel, and gone everywhere once it is saved.
    cleanup();
    bb.projectOfThread = { A: "P" };
    bb.answers["pmSaveIdeaOrMilestone"] = { kind: "idea", relPath: "IDEAS.md" };
    render(slot(ThreadRightSidebarPanel, { threadId: "A" }));
    fireEvent.click(screen.getByRole("tab", { name: "Проект" }));
    await screen.findByText(/Список пока пуст/);
    fireEvent.click(screen.getByRole("button", { name: "+ добавить" }));
    expect(field("Название").value).toBe("Idea for the shop");
    fireEvent.click(screen.getByRole("button", { name: "Сохранить идею" }));
    await screen.findByText(/Идея сохранена/);
    expect([field("Название").value, field("Суть").value]).toEqual(["", ""]);
    expect(screen.queryByText(/disk full/)).toBeNull();
  });

  it("keeps an idea with its folder, where a project of BB holds several repositories", async () => {
    bb.answers["pmGetProjectPassport"] = passport("P", { workspaceRoot: "/work/shop-api" });
    render(<PmWorldModelTab />);
    await screen.findByText(/^Пока не написано, что это за проект/);
    type("Название", "API only");
    bb.answers["pmGetProjectPassport"] = passport("P", { workspaceRoot: "/work/shop" });
    await announce({ kind: "wiki-synced" });
    expect(field("Название").value).toBe("");
    bb.answers["pmGetProjectPassport"] = passport("P", { workspaceRoot: "/work/shop-api" });
    await announce({ kind: "wiki-synced" });
    expect(field("Название").value).toBe("API only");
  });

  it("saves an idea once, also when the page is left and opened again meanwhile", async () => {
    const saving = later();
    bb.answers["pmSaveIdeaOrMilestone"] = () => saving.promise;
    const open = async (): Promise<HTMLButtonElement> => {
      render(<PmWorldModelTab />);
      await screen.findByText(/^Пока не написано, что это за проект/);
      return screen.getByRole<HTMLButtonElement>("button", { name: /Сохранить идею|Сохраняем/ });
    };
    const save = await open();
    type("Название", "Refund");
    fireEvent.click(save);
    cleanup();
    expect((await open()).disabled).toBe(true);
    await saving.resolve({ kind: "idea", relPath: "IDEAS.md" });
    expect(await screen.findByText(/Идея сохранена/)).toBeTruthy();
    expect(field("Название").value).toBe("");
    expect(callsOf("pmSaveIdeaOrMilestone")).toHaveLength(1);
  });

  it("keeps an idea with the section it was typed for, also while the machine is away", async () => {
    bb.answers["pmListConnectedSections"] = [{ name: "Торты", hostId: "host-P", folder: "/work/cakes" }, { name: "Цветы", hostId: "host-P", folder: "/work/flowers" }];
    bb.answers["pmGetProjectPassport"] = passport("P", { connected: false, workspaceRoot: null, hostId: null, problem: "The machine sleeps." });
    bb.answers["pmSaveIdeaOrMilestone"] = { kind: "idea", relPath: "IDEAS.md" };
    render(<PmWorldModelTab />);
    await screen.findByText(/The machine sleeps/);
    // Nobody can say yet where it would go.
    expect(field("Название").disabled).toBe(true);
    const choose = async (name: string): Promise<void> => {
      const choice = await screen.findByLabelText<HTMLSelectElement>("Раздел");
      fireEvent.change(choice, { target: { value: Array.from(choice.options).find(({ text }) => text === name)!.value } });
      await waitFor(() => expect(field("Название").disabled).toBe(false));
    };
    await choose("Торты");
    type("Название", "Начинки");
    await choose("Цветы");
    expect(field("Название").value).toBe("");
    await choose("Торты");
    expect(field("Название").value).toBe("Начинки");
    fireEvent.click(screen.getByRole("button", { name: "Сохранить идею" }));
    await screen.findByText(/Идея сохранена/);
    expect(callsOf("pmSaveIdeaOrMilestone")).toEqual([{ projectId: "P", workspaceRoot: "/work/cakes", hostId: "host-P", kind: "idea", title: "Начинки" }]);
  });

  it("keeps an idea when the machine comes back and calls the folder by another name than the link it was opened through", async () => {
    bb.answers["pmListConnectedSections"] = [{ name: "Бот", hostId: "host-P", folder: "/links/bot" }];
    bb.answers["pmGetProjectPassport"] = passport("P", { connected: false, workspaceRoot: null, hostId: null, problem: "The machine sleeps." });
    bb.answers["pmSaveIdeaOrMilestone"] = { kind: "idea", relPath: "IDEAS.md" };
    render(<PmWorldModelTab />);
    const choice = await screen.findByLabelText<HTMLSelectElement>("Раздел");
    fireEvent.change(choice, { target: { value: Array.from(choice.options).find(({ text }) => text === "Бот")!.value } });
    await waitFor(() => expect(field("Название").disabled).toBe(false));
    type("Название", "Планы на завтра");
    bb.answers["pmGetProjectPassport"] = passport("P", { workspaceRoot: "/top/apps/bot", hostId: "host-P" });
    await announce({ kind: "wiki-synced" });
    await screen.findByText(/^Пока не написано, что это за проект/);
    expect(field("Название").value).toBe("Планы на завтра");
    fireEvent.click(screen.getByRole("button", { name: "Сохранить идею" }));
    await screen.findByText(/Идея сохранена/);
    expect(callsOf("pmSaveIdeaOrMilestone")).toEqual([{ projectId: "P", workspaceRoot: "/top/apps/bot", hostId: "host-P", kind: "idea", title: "Планы на завтра" }]);
  });

  it("says why a project could not be read, and claims nothing about it", async () => {
    render(<PmWorldModelTab />);
    await screen.findByText(/^Пока не написано, что это за проект/);
    bb.answers["pmGetProjectPassport"] = passport("P", { connected: false, workspaceRoot: null, hostId: null, problem: "The machine sleeps." });
    await announce({ kind: "wiki-synced" });
    expect(await screen.findByText(/The machine sleeps/)).toBeTruthy();
    expect(screen.queryByText(/^Пока не написано, что это за проект/)).toBeNull();
  });

  it("can be asked for again when nobody could tell where it lies", async () => {
    bb.answers["pmGetProjectPassport"] = () => { throw new Error("offline"); };
    render(<PmWorldModelTab />);
    const again = await screen.findByRole("button", { name: "Проверить ещё раз" });
    expect(screen.queryByRole("button", { name: "Подключить проект" })).toBeNull();
    bb.answers["pmGetProjectPassport"] = passport("P");
    fireEvent.click(again);
    expect(await screen.findByRole("button", { name: "Проверить настройку" })).toBeTruthy();
  });
});
