// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_ORCHESTRATOR_SETTINGS } from "@/src/modules/pm-room/server";
import { appSdk, bb, callsOf, resetBb } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", () => appSdk);

import { SettingsSection } from "@/src/modules/pm-room/ui";

let stored = structuredClone(DEFAULT_ORCHESTRATOR_SETTINGS);

beforeEach(() => {
  resetBb();
  stored = structuredClone(DEFAULT_ORCHESTRATOR_SETTINGS);
  bb.answers["settingsGet"] = () => structuredClone(stored);
  bb.answers["settingsUpdate"] = (input: Record<string, unknown>) => {
    stored = { ...stored, ...input };
    return structuredClone(stored);
  };
});

afterEach(() => {
  cleanup();
});

it("shows the 4 v2 model roles, separate repair budgets, and saves changes via settingsUpdate", async () => {
  render(<SettingsSection />);
  await screen.findByText("Общие настройки");
  expect(screen.getByText("Попытки починки")).toBeTruthy();
  expect(screen.getByText("Починка сборки")).toBeTruthy();
  expect(screen.getByText("Правка кодера")).toBeTruthy();
  expect(screen.getAllByText("Сильный ремонт")).toHaveLength(2);
  expect(screen.getByText("План")).toBeTruthy();
  expect(screen.getByText("Кодер")).toBeTruthy();
  expect(screen.getByText("Проверяющий")).toBeTruthy();

  const chatLangSelect = screen.getByLabelText("Разговор с вами");
  fireEvent.change(chatLangSelect, { target: { value: "en" } });
  await waitFor(() => expect(callsOf("settingsUpdate")).toEqual([{ chatLanguage: "en" }]));
});

it("surfaces a readable error when saving settings fails", async () => {
  bb.answers["settingsUpdate"] = () => {
    throw new Error("denied");
  };
  render(<SettingsSection />);
  await screen.findByText("Общие настройки");
  fireEvent.change(screen.getByLabelText("Разговор с вами"), { target: { value: "en" } });
  await screen.findByRole("alert");
  expect(screen.getByRole("alert").textContent).toContain("denied");
});
