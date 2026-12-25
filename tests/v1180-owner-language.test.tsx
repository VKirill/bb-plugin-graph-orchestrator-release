// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ORCHESTRATOR_SETTINGS } from "@/src/modules/pm-room/server";
import { appSdk, bb, resetBb, slot, v2Run } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", () => appSdk);

import { GraphOrchDirectiveCard, MainPage, SettingsSection, STAGE_WORDS, STATUS_WORDS, STOP_REASON_WORDS } from "@/src/modules/pm-room/ui";

beforeEach(() => {
  resetBb();
  bb.answers["settingsGet"] = () => structuredClone(DEFAULT_ORCHESTRATOR_SETTINGS);
  bb.answers["v2ListRuns"] = [v2Run({ runId: "r1", title: "Простая задача", status: "awaiting_human", stopReason: "review_limit" })];
  bb.answers["v2GetRun"] = {
    kind: "v2",
    run: v2Run({ runId: "r1", title: "Простая задача", status: "awaiting_human", stopReason: "review_limit" }),
    stages: [],
  };
});

afterEach(() => {
  cleanup();
});

describe("what the owner reads in Russian", () => {
  it("uses plain Russian labels for all stages, statuses, and stop reasons", () => {
    for (const label of [...Object.values(STAGE_WORDS), ...Object.values(STATUS_WORDS), ...Object.values(STOP_REASON_WORDS)]) {
      expect(label).toMatch(/[А-Яа-яЁё]/);
      expect(label).not.toMatch(/stage0|worktree|awaiting_human|review_limit/i);
    }
  });

  it("renders Russian headings on MainPage, GraphOrchDirectiveCard, and SettingsSection", async () => {
    const { unmount } = render(slot(MainPage, { subPath: "" }));
    await screen.findByText("Граф-оркестратор");
    expect(screen.getByText(/4-шаговая разработка/)).toBeTruthy();
    unmount();

    const card = render(slot(GraphOrchDirectiveCard, { attributes: { run: "r1" } }));
    await screen.findByText("Достигнут лимит кругов проверки");
    card.unmount();

    render(<SettingsSection />);
    await screen.findByText("Общие настройки");
    expect(screen.getByText("Попытки починки")).toBeTruthy();
  });
});
