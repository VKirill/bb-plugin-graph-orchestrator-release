// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { orchestratorSettingsSchema } from "@/src/contracts/pm-schemas";
import { OrchestratorSettingsSection } from "@/src/modules/pm-room/ui";
import { announce, bb, callsOf, resetBb } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);

const SAVED = orchestratorSettingsSchema.parse({
  roleModels: {}, autoEscalateFailures: 2, defaultQualityLoopMode: "blockers-only",
  maxParallelWorkers: 3, allowGreenAutoAdvance: true, slopFreeZones: ["src/pay/**"],
  nightlyDistillerEnabled: true, nightReviewerModel: "m", repowiseUrl: "local", gitnexusUrl: "local", envCatalogBindings: [],
});
const zones = () => screen.findByLabelText<HTMLTextAreaElement>("Места, где нужна особая осторожность");
const branch = () => screen.getByLabelText<HTMLInputElement>("Основная ветка");
const save = () => fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));

beforeEach(() => {
  resetBb();
  bb.answers["settingsGet"] = { ...SAVED, envCatalogStatus: {} };
  bb.answers["settingsUpdate"] = (changes: object) => ({ ...SAVED, ...changes });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(cleanup);

it("a line that is being typed stays, and a change from elsewhere takes nothing away", async () => {
  render(<OrchestratorSettingsSection />);
  fireEvent.change(await zones(), { target: { value: "src/pay/**\n" } });
  expect((await zones()).value).toBe("src/pay/**\n");
  // Somebody changes another setting in the side panel meanwhile.
  bb.answers["settingsGet"] = { ...SAVED, maxParallelWorkers: 7, envCatalogStatus: {} };
  await announce({ type: "settings.updated" });
  expect((await zones()).value).toBe("src/pay/**\n");
  expect(screen.getByLabelText<HTMLInputElement>("Сколько агентов работают одновременно").value).toBe("7");
  fireEvent.change(await zones(), { target: { value: "src/pay/**\nsrc/auth/**\n" } });
  save();
  await screen.findByText("Настройки сохранены.");
  expect(callsOf("settingsUpdate")).toEqual([{ slopFreeZones: ["src/pay/**", "src/auth/**"] }]);
});

it("a save says nothing about a setting the page has not heard of yet", async () => {
  render(<OrchestratorSettingsSection />);
  fireEvent.change(await zones(), { target: { value: "src/new/**" } });
  // Another device has changed something, and the new settings are still on their way.
  bb.answers["settingsGet"] = () => new Promise(() => undefined);
  await announce({ type: "settings.updated" });
  save();
  await screen.findByText("Настройки сохранены.");
  expect(callsOf("settingsUpdate")).toEqual([{ slopFreeZones: ["src/new/**"] }]);
});

it("a branch name can be emptied while typing, but not saved like that", async () => {
  render(<OrchestratorSettingsSection />);
  await zones();
  fireEvent.change(branch(), { target: { value: "" } });
  expect(branch().value).toBe("");
  save();
  await screen.findByText(/проверьте названия веток/);
  expect(callsOf("settingsUpdate")).toEqual([]);
  fireEvent.change(branch(), { target: { value: "release" } });
  save();
  await waitFor(() => expect(callsOf("settingsUpdate")).toEqual([{ gitDelivery: { baseBranch: "release" } }]));
});

it("what was not saved stays on the screen", async () => {
  bb.answers["settingsUpdate"] = () => { throw new Error("denied"); };
  render(<OrchestratorSettingsSection />);
  fireEvent.change(await zones(), { target: { value: "src/new/**" } });
  save();
  await screen.findByText("Не удалось сохранить настройки: denied");
  expect((await zones()).value).toBe("src/new/**");
});

it("describes extra security checks in the single reviewer instead of a separate security reviewer", async () => {
  render(<OrchestratorSettingsSection />);
  await zones();
  expect(screen.getByText(/В таких правках проверяющий дополнительно ищет уязвимости безопасности/)).toBeTruthy();
  expect(screen.queryByText(/проверяющий безопасность/i)).toBeNull();
});
