// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_COMPOSER_PREFS } from "@/src/modules/pm-room/server";
import { appSdk, bb, callsOf, composerOf, resetBb } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", () => appSdk);

import { PmComposerControls, PmComposerControlsPopup } from "@/src/modules/pm-room/ui";

beforeEach(() => {
  resetBb();
  bb.composer = composerOf("thr-1", "P");
  bb.answers["pmGetComposerPrefs"] = () => ({ ...DEFAULT_COMPOSER_PREFS });
  bb.answers["pmSetComposerPrefs"] = (input: { prefs: unknown }) => input.prefs;
});

afterEach(() => {
  cleanup();
});

describe("the composer icon and lean v2 popup", () => {
  it("shows only the orchestrator on/off switch and panel button without retired grill-me or ideas toggles", async () => {
    render(<PmComposerControlsPopup />);
    const toggle = await screen.findByRole("switch", { name: "Оркестратор в этом чате" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByText(/Прожарка/i)).toBeNull();
    expect(screen.queryByText(/Идеи/i)).toBeNull();

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(callsOf("pmSetComposerPrefs")).toContainEqual(
        expect.objectContaining({ threadId: "thr-1", prefs: expect.objectContaining({ participationMode: "plain-chat" }) }),
      ),
    );
  });

  it("explains when a Codex chat cannot hear mid-chat switches", async () => {
    bb.composer = composerOf("thr-1", "P", { selection: { providerId: "codex" } });
    render(<PmComposerControlsPopup />);
    const toggle = (await screen.findByRole("switch", { name: "Оркестратор в этом чате" })) as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    expect(screen.getByRole("note").textContent).toContain("только в начале чата");
  });

  it("reflects on/off state on the composer trigger button", async () => {
    bb.answers["pmGetComposerPrefs"] = () => ({ ...DEFAULT_COMPOSER_PREFS, participationMode: "plain-chat" });
    render(<PmComposerControls />);
    const trigger = await screen.findByRole("button", { name: /выключен/i });
    expect(trigger.getAttribute("data-state-of-graph")).toBe("off");
  });
});
