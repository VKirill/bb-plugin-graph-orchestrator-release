// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { PmGetProjectPassportOutput } from "@/src/contracts/pm-schemas";
import { setupProgressOf } from "@/src/modules/pm-room";
import { asParts, PmWorldModelTab, SETUP_STEP_PROMPTS } from "@/src/modules/pm-room/ui";
import { bb, callsOf, passport, resetBb } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);
beforeEach(() => { resetBb(); bb.page = { projectId: "P", threadId: null }; bb.projects = [{ id: "P", name: "Shop" }]; });
afterEach(cleanup);

const CHECK = { name: "test", kind: "test" as const, folder: ".", command: "npm test", source: "package.json" };
const READ = { isUnderGit: true, hasCommits: true, isMainBranchOnServer: true, checks: [CHECK], notChecked: [] };
/** A project in which nothing is missing. */
const ALL: Partial<PmGetProjectPassportOutput> = {
  productSummary: "Sell tickets", readiness: READ, structure: { name: "Layered", file: "A.md" }, hasLayoutRules: true, carefulPaths: ["src/money/**"], hasAgentsFile: true,
};
const progress = (change: Partial<PmGetProjectPassportOutput>) => setupProgressOf(passport("P", { ...ALL, ...change }));
const missing = (change: Partial<PmGetProjectPassportOutput>) => progress(change).steps.filter(({ state }) => state === "missing").map(({ id }) => id);

describe("how far a project is set up", () => {
  it.each([
    [{}, [], "complete"],
    [{ productSummary: "" }, ["known"], null],
    [{ productSummary: "", forOwner: { goal: "Продавать билеты", noGos: [], architecture: "По темам" } }, [], "complete"],
    [{ readiness: { ...READ, hasCommits: false } }, ["saved"], null],
    [{ structure: null }, ["layout"], null],
    [{ readiness: { ...READ, checks: [] } }, ["checks"], null],
    [{ hasLayoutRules: false }, ["rules"], "start"],
    [{ carefulPaths: [] }, ["careful"], "start"],
    [{ hasAgentsFile: false }, ["map"], "reliable"],
    [{ readiness: { ...READ, isMainBranchOnServer: false } }, ["server"], "reliable"],
    // The later steps do not make up for an earlier one.
    [{ structure: null, hasAgentsFile: false }, ["layout", "map"], null],
  ] as [Partial<PmGetProjectPassportOutput>, string[], string | null][])("%j misses %j", (change, ids, reached) => {
    expect(missing(change)).toEqual(ids);
    expect(progress(change)).toMatchObject({ done: 8 - ids.length, of: 8, reached });
  });

  it("says nothing about what nobody has looked at", () => {
    const { steps, of } = progress({ readiness: null });
    expect(steps.map(({ id }) => id)).toEqual(["known", "layout", "rules", "careful", "map"]);
    expect(of).toBe(5);
  });

  it("does not count what the owner has put aside, unless it is there anyway", () => {
    expect(progress({ carefulPaths: [], setupAside: ["careful"] })).toMatchObject({ done: 7, of: 7, reached: "complete" });
    expect(progress({ setupAside: ["careful"] })).toMatchObject({ done: 8, of: 8 });
  });
});

describe("the steps on the page of the project", () => {
  const open = async (change: Partial<PmGetProjectPassportOutput>): Promise<HTMLElement> => {
    bb.answers["pmGetProjectPassport"] = passport("P", { ...ALL, ...change });
    render(<PmWorldModelTab />);
    return screen.findByRole("region", { name: "Готовность проекта" });
  };

  it("show what is missing with a request that is ready for the chat, and fold the rest away", async () => {
    const steps = await open({ readiness: { ...READ, checks: [] }, hasAgentsFile: false });
    expect(steps.textContent).toContain("6 из 8");
    // Without automatic checks the project may not begin yet.
    expect(screen.getByRole("progressbar").getAttribute("aria-valuetext")).toBe("Готово 6 из 8");
    expect(steps.textContent).toContain("Без них ошибку заметит только проверяющий агент.");
    expect(screen.getByText("Готово: ещё 6 шагов").closest("details")!.open).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Сделать: Включить автоматические проверки" }));
    expect(bb.navigate.toCompose).toHaveBeenCalledWith({ projectId: "P", hostId: "host-P", initialPrompt: asParts(SETUP_STEP_PROMPTS.checks + "\n\nПапка проекта: /work/P"), focusPrompt: true });
  });

  it("says the project may begin once only the later steps are missing", async () => {
    await open({ hasLayoutRules: false });
    expect(screen.getByRole("progressbar").getAttribute("aria-valuetext")).toBe("Готово 7 из 8, можно начинать");
  });

  it("can be put aside and taken back", async () => {
    await open({ hasAgentsFile: false });
    bb.answers["pmPutSetupStepAside"] = () => { bb.answers["pmGetProjectPassport"] = passport("P", { ...ALL, hasAgentsFile: false, setupAside: ["map"] }); return { setupAside: ["map"] }; };
    fireEvent.click(screen.getByRole("button", { name: "Не нужно: Сделать памятку для агентов" }));
    await screen.findByText("Не нужно здесь: 1 шаг");
    expect(callsOf("pmPutSetupStepAside")).toEqual([{ projectId: "P", workspaceRoot: "/work/P", hostId: "host-P", step: "map", isAside: true }]);
    expect(screen.getByRole("region", { name: "Готовность проекта" }).textContent).toContain("7 из 7");
    fireEvent.click(screen.getByRole("button", { name: "Вернуть: Сделать памятку для агентов", hidden: true }));
    await waitFor(() => expect(callsOf("pmPutSetupStepAside").at(-1)).toMatchObject({ step: "map", isAside: false }));
  });

  it("are not offered before the project is connected: that is one step of its own", async () => {
    bb.answers["pmGetProjectPassport"] = passport("P", { onboarded: false });
    render(<PmWorldModelTab />);
    await screen.findByRole("button", { name: "Подключить проект" });
    expect(screen.queryByRole("region", { name: "Готовность проекта" })).toBeNull();
  });
});
