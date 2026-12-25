// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ORCHESTRATOR_SETTINGS } from "@/src/modules/pm-room/server";
import { appSdk, bb, callsOf, resetBb } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", () => appSdk);

import { SettingsTab } from "@/src/modules/pm-room/ui";

const section = { projectId: "P", hostId: "host", folder: "/work/cakes", top: null };

beforeEach(() => {
  resetBb();
  bb.providers = [{ id: "codex" }, { id: "google" }];
  bb.answers["settingsGet"] = () => structuredClone(DEFAULT_ORCHESTRATOR_SETTINGS);
  bb.answers["projectSettingsGet"] = () => ({
    isOwn: false,
    changes: {},
    carefulPaths: [],
    settings: structuredClone(DEFAULT_ORCHESTRATOR_SETTINGS),
    section,
    isOfWholeProject: false,
  });
  bb.answers["projectSettingsUpdate"] = (input: { isOwn?: boolean; changes?: Record<string, unknown>; reset?: boolean }) => ({
    isOwn: input.isOwn ?? true,
    changes: input.reset ? {} : (input.changes ?? {}),
    carefulPaths: [],
    settings: { ...structuredClone(DEFAULT_ORCHESTRATOR_SETTINGS), ...(input.changes ?? {}) },
    section,
    isOfWholeProject: false,
  });
});

afterEach(() => {
  cleanup();
});

describe("own settings screen for a project section", () => {
  it("switches between common and section-own settings and resets own overrides", async () => {
    render(<SettingsTab target={{ projectId: "P", threadId: "thr-1", environmentId: null, sectionFolderId: null, workspaceRoot: null, hostId: null }} />);
    await screen.findByText("/work/cakes");
    expect(screen.getByRole("button", { name: "Для всех проектов" }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Только здесь" }));
    await waitFor(() =>
      expect(callsOf("projectSettingsUpdate")).toContainEqual({ section, isOwn: true }),
    );
    await screen.findByText(/Изменения здесь подействуют только на этот проект/);

    // Change chat language inside section-own mode -> routes to projectSettingsUpdate, never settingsUpdate
    fireEvent.change(screen.getByLabelText("Разговор с вами"), { target: { value: "en" } });
    await waitFor(() =>
      expect(callsOf("projectSettingsUpdate").some((c) => (c["changes"] as Record<string, unknown> | undefined)?.["chatLanguage"] === "en")).toBe(true),
    );
    expect(callsOf("settingsUpdate")).toEqual([]);
  });

  it("disables own settings toggle when the folder of the section is unknown", async () => {
    bb.answers["projectSettingsGet"] = () => ({
      isOwn: false,
      changes: {},
      carefulPaths: [],
      settings: structuredClone(DEFAULT_ORCHESTRATOR_SETTINGS),
      section: null,
      isOfWholeProject: false,
    });
    render(<SettingsTab target={{ projectId: "P", threadId: null, environmentId: null, sectionFolderId: null, workspaceRoot: null, hostId: null }} />);
    await screen.findByText(/Непонятно, о какой папке речь/);
    expect((screen.getByRole("button", { name: "Только здесь" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
