// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { PmComposerControls } from "@/src/modules/pm-room/ui";

const { rpc, composer } = vi.hoisted(() => ({
  rpc: { call: vi.fn() },
  composer: { key: "c1", scope: { kind: "thread", threadId: "thr-1" }, experimental_openPopup: vi.fn(() => true), experimental_closePopup: vi.fn(() => true) },
}));
vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRpc: () => rpc,
  useComposer: () => composer,
  useBbContext: () => ({ projectId: null, threadId: null }),
  useBbNavigate: () => ({}),
  useRealtime: () => undefined,
  experimental_useAppPanel: () => null,
  experimental_useProviders: () => ({ providers: [], status: "ready" }),
  experimental_ProviderModelPicker: () => null,
  experimental_Icon: () => null,
  experimental_ProviderIcon: () => null,
}));

const prefs = (participationMode: string) => ({ participationMode, routeOverride: "auto", qualityLoopMode: "blockers-only", appetitePreset: "small" });
const icon = () => screen.getByRole("button");
const isStruckOut = () => icon().querySelector(".go-composer-slash") !== null;
let chat = 0;

beforeEach(() => {
  chat += 1;
  composer.key = "c" + String(chat);
  composer.scope.threadId = "thr-" + String(chat);
  rpc.call.mockReset();
  composer.experimental_openPopup.mockClear();
});
afterEach(cleanup);

describe("the icon under the message field", () => {
  it.each([["plain-chat", "off", "выключен"], ["pm-and-graph", "on", "включён"]])("tells that %s is %s", async (mode, state, words) => {
    rpc.call.mockResolvedValue(prefs(mode));
    render(<PmComposerControls />);
    await waitFor(() => expect(icon().dataset["stateOfGraph"]).toBe(state));
    expect(icon().getAttribute("aria-label")).toContain(words);
    expect(isStruckOut()).toBe(state === "off");
  });

  it("claims nothing before the settings of this chat are here, or when they cannot be read", async () => {
    let fail!: (reason: Error) => void;
    rpc.call.mockReturnValue(new Promise((_done, reject) => { fail = reject; }));
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    render(<PmComposerControls />);
    expect(icon().dataset["stateOfGraph"]).toBe("unknown");
    expect(isStruckOut()).toBe(false);
    fail(new Error("offline"));
    await waitFor(() => expect(console.warn).toHaveBeenCalled());
    expect(icon().dataset["stateOfGraph"]).toBe("unknown");
  });

  it("can be tapped at once and tells BB to keep the message field open on a phone", () => {
    rpc.call.mockReturnValue(new Promise(() => undefined));
    render(<PmComposerControls />);
    expect(icon().hasAttribute("disabled")).toBe(false);
    // False means prevented: the finger leaves the focus in the message field. Otherwise Safari puts the keyboard away
    // and moves the page before the finger is up, and the click misses the icon.
    expect(fireEvent.mouseDown(icon())).toBe(false);
    fireEvent.click(icon());
    expect(composer.experimental_openPopup).toHaveBeenCalledOnce();
    // BB looks for exactly this pair of attributes.
    expect(document.querySelector('[aria-haspopup][aria-expanded="true"]')).toBe(icon());
  });
});
