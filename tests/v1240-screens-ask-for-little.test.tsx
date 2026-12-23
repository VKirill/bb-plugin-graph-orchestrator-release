// @vitest-environment jsdom
import { startTransition, Suspense, use } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MainPage, PmComposerControls, readAhead, type TargetData, ThreadRightSidebarPanel, usePendingDecisionsBadge, useTargetData } from "@/src/modules/pm-room/ui";
import { announce, bb, callsOf, composerOf, later, passport, pipeline, resetBb, setConnection, slot } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);

beforeEach(() => {
  resetBb();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("what a screen knows", () => {
  let latest: TargetData<string>;
  function Screen({ of, read }: { of: string | null; read: (last: string | null) => Promise<string> }): React.JSX.Element {
    latest = useTargetData("words", of, read, "Не удалось");
    return <p>{latest.data ?? (latest.error || "пусто")}</p>;
  }
  const words = () => document.body.textContent;

  it("is on the first picture of whoever comes back, while the latest is read behind it", async () => {
    const read = vi.fn(async () => "старое");
    const first = render(<Screen of="A" read={read} />);
    await screen.findByText("старое");
    first.unmount();
    vi.setSystemTime(10_000);
    const late = later<string>();
    render(<Screen of="A" read={() => late.promise} />);
    expect([words(), latest.loading]).toEqual(["старое", true]);
    await late.resolve("новое");
    expect([words(), latest.loading]).toEqual(["новое", false]);
  });

  it("is shared: several screens that open together ask once, and one of them reads the news for all", async () => {
    const read = vi.fn(async () => "одно");
    render(<><Screen of="A" read={read} /><Screen of="A" read={read} /><Screen of="A" read={read} /></>);
    await waitFor(() => expect(words()).toBe("одноодноодно"));
    expect(read).toHaveBeenCalledTimes(1);
    vi.useFakeTimers({ now: 20_000 });
    await act(async () => { latest.hear({}); });
    expect(read).toHaveBeenCalledTimes(2);
    // A run at work reports many times a second: once at the end is enough.
    await act(async () => { for (let time = 0; time < 30; time += 1) latest.hear({ time }); });
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("is never that of another target", async () => {
    const slow = later<string>();
    const view = render(<Screen of="A" read={() => slow.promise} />);
    view.rerender(<Screen of="B" read={async () => "Б"} />);
    await screen.findByText("Б");
    await slow.resolve("А");
    expect(words()).toBe("Б");
    view.rerender(<Screen of="A" read={async () => "А"} />);
    expect(words()).toBe("А");
  });

  it("is never older than what was there, whichever answer comes first, nor older than what was just written", async () => {
    const answers = [later<string>(), later<string>(), later<string>()];
    let asked = 0;
    render(<Screen of="A" read={() => answers[asked++]!.promise} />);
    await act(async () => { void latest.refresh(); });
    expect(asked).toBe(2);
    await answers[1]!.resolve("второй");
    await answers[0]!.resolve("первый");
    expect([words(), latest.loading]).toEqual(["второй", false]);
    await act(async () => { void latest.refresh(); });
    await act(async () => { await latest.write(async () => "записано", (now) => now); });
    await answers[2]!.resolve("до записи");
    expect([words(), latest.loading]).toEqual(["записано", false]);
  });

  it("stays when a reading fails, and the reason stands beside it", async () => {
    render(<Screen of="A" read={async () => "есть"} />);
    await screen.findByText("есть");
    cleanup();
    vi.setSystemTime(10_000);
    render(<Screen of="A" read={async () => { throw new Error("offline"); }} />);
    await waitFor(() => expect(latest.error).toBe("Не удалось: offline"));
    expect(words()).toBe("есть");
  });

  it("is not asked for while the page is hidden, but as soon as it is seen again", async () => {
    const read = vi.fn(async () => "раз");
    render(<Screen of="A" read={read} />);
    await screen.findByText("раз");
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    vi.setSystemTime(20_000);
    await act(async () => { latest.hear({}); });
    expect(read).toHaveBeenCalledTimes(1);
    hidden.mockReturnValue(false);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(read).toHaveBeenCalledTimes(2);
    hidden.mockRestore();
  });

  it("is asked for when the page is seen again or BB is reached again, although nothing was heard", async () => {
    const read = vi.fn(async () => "раз");
    render(<Screen of="A" read={read} />);
    await screen.findByText("раз");
    // A phone that slept: BB does not repeat what was said meanwhile.
    vi.setSystemTime(20_000);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(read).toHaveBeenCalledTimes(2);
    vi.setSystemTime(40_000);
    await setConnection("reconnecting");
    expect(read).toHaveBeenCalledTimes(2);
    await setConnection("connected");
    expect(read).toHaveBeenCalledTimes(3);
    vi.setSystemTime(60_000);
    await act(async () => { window.dispatchEvent(new Event("online")); });
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("is read by whoever comes next when the news came in the last moment, or while no screen was there", async () => {
    vi.useFakeTimers({ now: 20_000 });
    const read = vi.fn(async () => "раз");
    const screens = render(<Screen of="A" read={read} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(90); });
    // It would be read in 310 ms, but the owner leaves before.
    act(() => { latest.hear({}); });
    screens.unmount();
    await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalledTimes(1);
    const again = render(<Screen of="A" read={read} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(read).toHaveBeenCalledTimes(2);
    again.unmount();
    // Read ahead by another screen, which cannot know whom the news concern.
    const ahead = vi.fn(async () => "вперёд");
    render(<Screen of="B" read={async () => "Б"} />);
    readAhead("words", "C", ahead, "Не удалось");
    await announce({ type: "handoff.pipeline.updated" });
    render(<Screen of="C" read={ahead} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(ahead).toHaveBeenCalledTimes(2);
  });

  it("is asked for again when another screen has read while something was written: nobody can say which is newer", async () => {
    let now = "раньше";
    render(<Screen of="A" read={async () => now} />);
    await screen.findByText("раньше");
    const reply = later<string>();
    let writing!: Promise<string>;
    act(() => { writing = latest.write(() => reply.promise, (said) => said); });
    now = "позже, с другого устройства";
    await act(async () => { await latest.refresh(); });
    await reply.resolve("моё");
    await act(async () => { await writing; });
    expect(words()).toBe("позже, с другого устройства");
    // A refusal says nothing about what holds.
    await act(async () => { await latest.write(async () => "отказ", () => null); });
    expect(words()).toBe("позже, с другого устройства");
  });

  it("is read for the target on the screen while BB prepares a picture of another one", async () => {
    let now = "А1";
    const never = new Promise<string>(() => undefined);
    function Switching({ of }: { of: string }): React.JSX.Element {
      latest = useTargetData("words", of, async () => now, "Не удалось");
      if (of === "B") use(never);
      return <p>{latest.data ?? "пусто"}</p>;
    }
    const picture = (of: string) => <Suspense fallback="ждём"><Switching of={of} /></Suspense>;
    const view = render(picture("A"));
    await screen.findByText("А1");
    const { hear } = latest;
    await act(async () => { startTransition(() => { view.rerender(picture("B")); }); });
    expect(words()).toBe("А1");
    now = "А2";
    vi.setSystemTime(20_000);
    await act(async () => { hear({}); });
    expect(words()).toBe("А2");
  });

  it("can be read ahead, once, and is given to whoever asks for news", async () => {
    const read = vi.fn(async (last: string | null) => (last ?? "") + "и");
    readAhead("words", "A", read, "Не удалось");
    readAhead("words", "A", read, "Не удалось");
    await act(async () => undefined);
    render(<Screen of="A" read={read} />);
    expect(words()).toBe("и");
    expect(read).toHaveBeenCalledTimes(1);
    vi.setSystemTime(10_000);
    await act(async () => { await latest.refresh(); });
    expect([words(), read.mock.lastCall]).toEqual(["ии", ["и"]]);
  });
});

describe("the screens of the orchestrator", () => {
  const run = pipeline({ runId: "r1", title: "Корзина", status: "running", parentThreadId: "A" });
  const openPanel = () => render(slot(ThreadRightSidebarPanel, { threadId: "A" }));

  beforeEach(() => {
    bb.projectOfThread = { A: "P" };
    bb.answers["handoffListPipelines"] = ({ status }: { status?: string }) => (status === "running" ? [run] : []);
    bb.answers["handoffGetStatus"] = { pipeline: run, stageThreads: [] };
  });

  it("ask for all work in one request, and later only whether there is news", async () => {
    openPanel();
    await screen.findAllByText("Корзина");
    expect(callsOf("workGet")).toEqual([{ projectId: "P" }]);
    for (const old of ["handoffListPipelines", "bigPlanList", "pmListDiscoveryBriefs"]) expect(callsOf(old)).toEqual([]);
    cleanup();
    vi.setSystemTime(60_000);
    openPanel();
    expect(screen.getAllByText("Корзина").length).toBeGreaterThan(0);
    expect(screen.queryByText("Узнаём, что сейчас происходит…")).toBeNull();
    await waitFor(() => expect(callsOf("workGet")).toHaveLength(2));
    expect(callsOf("workGet")[1]).toEqual({ projectId: "P", known: expect.any(String) });
    await act(async () => undefined);
    expect(screen.getAllByText("Корзина").length).toBeGreaterThan(0);
  });

  it("do not ask again when something happens in another project", async () => {
    openPanel();
    await screen.findAllByText("Корзина");
    await announce({ type: "handoff.pipeline.updated", runId: "other", projectId: "Q" });
    expect(callsOf("workGet")).toHaveLength(1);
    await announce({ type: "handoff.pipeline.updated", runId: "r1", projectId: "P" });
    expect(callsOf("workGet")).toHaveLength(2);
    // The page of all projects has to hear of every one.
    cleanup();
    render(<MainPage subPath="" />);
    await screen.findByText("Идут сейчас");
    const before = callsOf("workGet").length;
    await announce({ type: "handoff.pipeline.updated", runId: "other", projectId: "Q" });
    expect(callsOf("workGet")).toHaveLength(before + 1);
  });

  it.each([["pm-and-graph", 1], ["plain-chat", 0]])("find their data there when a chat is opened, and ask the machine only where the orchestrator takes part: %s", async (participationMode, passports) => {
    vi.useFakeTimers({ now: 1000 });
    bb.composer = composerOf("A", "P");
    bb.answers["pmGetComposerPrefs"] = { participationMode, routeOverride: "auto", qualityLoopMode: "blockers-only", appetitePreset: "small" };
    bb.answers["pmGetProjectPassport"] = passport("P");
    render(<PmComposerControls />);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    // BB comes first.
    expect([callsOf("workGet"), callsOf("pmGetProjectPassport")]).toEqual([[], []]);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect([callsOf("workGet").length, callsOf("pmGetProjectPassport").length]).toEqual([1, passports]);
  });

  it("read the project when a finger touches the icon, a moment before the press is done", async () => {
    bb.composer = composerOf("A", "P");
    bb.answers["pmGetComposerPrefs"] = { participationMode: "plain-chat", routeOverride: "auto", qualityLoopMode: "blockers-only", appetitePreset: "small" };
    render(<PmComposerControls />);
    await act(async () => { fireEvent.pointerDown(document.querySelector(".go-composer-trigger")!); });
    expect(callsOf("pmGetProjectPassport")).toHaveLength(1);
    await act(async () => { fireEvent.click(document.querySelector(".go-composer-trigger")!); });
    await screen.findByText("/work/P");
    expect(callsOf("pmGetProjectPassport")).toHaveLength(1);
  });

  it("find the page of all projects ready some seconds after BB has opened", async () => {
    vi.useFakeTimers({ now: 1000 });
    bb.answers["status"] = { pendingDecisionCount: 2 };
    function Badge(): React.JSX.Element { return <b>{usePendingDecisionsBadge()?.count}</b>; }
    render(<Badge />);
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect([callsOf("workGet").length, document.body.textContent]).toEqual([0, "2"]);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(callsOf("workGet")).toEqual([{ projectId: null }]);
    // A run at work reports often. Only while a proposal waits can a run that begins take one off.
    const asked = callsOf("status").length;
    await announce({ type: "handoff.pipeline.updated", runId: "r1", projectId: "P" });
    expect(callsOf("status")).toHaveLength(asked + 1);
    bb.answers["status"] = { pendingDecisionCount: 0 };
    await announce({ kind: "brief-updated" });
    await announce({ type: "handoff.pipeline.updated", runId: "r1", projectId: "P" });
    expect(callsOf("status")).toHaveLength(asked + 2);
    // A number that could not be read is not zero.
    bb.answers["status"] = () => { throw new Error("offline"); };
    await announce({ kind: "brief-updated" });
    bb.answers["status"] = { pendingDecisionCount: 1 };
    await announce({ type: "handoff.pipeline.updated", runId: "r1", projectId: "P" });
    expect(document.body.textContent).toBe("1");
  });

  it("know that costly places are gone when the settings of the project are", async () => {
    openPanel();
    await screen.findAllByText("Корзина");
    const asked = callsOf("pmGetProjectPassport").length;
    vi.setSystemTime(20_000);
    await announce({ type: "settings.updated", projectId: "P" });
    expect(callsOf("pmGetProjectPassport")).toHaveLength(asked + 1);
  });

  it("do not say there is nothing to approve when nobody could read it", async () => {
    bb.answers["pmListDiscoveryBriefs"] = () => { throw new Error("broken"); };
    render(<MainPage subPath="project" />);
    await screen.findByText(/Не удалось загрузить предложения/);
    expect(screen.queryByText("Сейчас одобрять нечего.")).toBeNull();
    bb.answers["pmListDiscoveryBriefs"] = [];
    vi.setSystemTime(20_000);
    await announce({ kind: "brief-updated" });
    await screen.findByText("Сейчас одобрять нечего.");
    // The list is empty as it was, but one may have come since.
    bb.answers["workGet"] = () => { throw new Error("offline"); };
    vi.setSystemTime(40_000);
    await announce({ kind: "brief-updated" });
    await screen.findByText(/offline/);
    expect(screen.queryByText("Сейчас одобрять нечего.")).toBeNull();
  });

  it("read the settings while the first tab is looked at", async () => {
    vi.useFakeTimers({ now: 1000 });
    bb.answers["settingsGet"] = {};
    openPanel();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect([callsOf("settingsGet").length, callsOf("projectSettingsGet").length]).toEqual([1, 1]);
  });
});
