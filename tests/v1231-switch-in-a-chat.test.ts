import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asksForOrchestrator } from "@/src/modules/pm-room";
import {
  CARD_SEARCH_PROMPT, cleanupPrompt, NEXT_STEP_PROMPT, PROJECT_ALIGN_PROMPT, PROJECT_AUDIT_PROMPT, PROJECT_CONNECT_PROMPT, SETUP_STEP_PROMPTS, toDoOf,
} from "@/src/modules/pm-room/ui";
import { createSessionRenewal, onMessageOnItsWay } from "@/src/modules/core-bridge/server";
import { createSettingsService } from "@/src/modules/pm-room/server";
import { wholePlugin } from "./support/whole-plugin";

const PROCEED = { action: "proceed" };
const WAIT = expect.objectContaining({ action: "wait", reason: "Передаю агенту новые настройки оркестратора" });
const FIRST = { thread: { status: "pending" as const } };
const switched = (participationMode: string, more: object = {}) => ({ participationMode, routeOverride: "auto", qualityLoopMode: "blockers-only", appetitePreset: "medium", ...more });

describe("a message that needs the orchestrator", () => {
  const toDo = toDoOf({
    roadmapMilestones: [{ id: "m1", title: "Оплата", summary: "", status: "pending", targetRunIds: [] }, { id: "m2", title: "Вход", summary: "", status: "in_progress", targetRunIds: [] }] as never,
    ideas: [{ id: "i1", title: "Тёмная тема", summary: "", status: "backlog" }] as never,
  }).ahead.map(({ request }) => request);
  const rule = { text: "Только после юриста", detail: null, origin: { file: null } } as never;

  it.each<[string, boolean]>([
    ...[PROJECT_CONNECT_PROMPT, PROJECT_AUDIT_PROMPT, PROJECT_ALIGN_PROMPT, NEXT_STEP_PROMPT, CARD_SEARCH_PROMPT, ...Object.values(SETUP_STEP_PROMPTS), ...toDo].map((text): [string, boolean] => [text, true]),
    ["Мой черновик\n\n" + PROJECT_CONNECT_PROMPT + "\n\nПапка проекта: /work/P", true],
    ["Почему graph_orchestrator_pm_card и навык graph-project-setup не сработали?", false], ["Подключи этот проект к Graph Orchestrator", false], [cleanupPrompt(rule), false], ["", false],
  ])("%.60s: %s", (text, asks) => { expect(asksForOrchestrator(text)).toBe(asks); });
});

describe("a chat, while new chats begin without the orchestrator", () => {
  let plugin: ReturnType<typeof wholePlugin>;
  const modeOf = async (threadId: string | null) => (await plugin.rpc<{ participationMode: string }>("pmGetComposerPrefs", { threadId })).participationMode;
  const isOn = async (threadId: string) => (await plugin.agentOf(threadId)).tools.length > 0;

  beforeEach(async () => {
    plugin = wholePlugin({ "thr-1": { projectId: "P", folder: "/work/P" }, "thr-2": { projectId: "P", folder: "/work/P" } });
    await plugin.rpc("pmSetComposerPrefs", { threadId: null, prefs: switched("plain-chat") });
  });
  afterEach(async () => { await plugin.close(); });

  it("has it from its first message when that is the text of a button, and no other chat gets it", async () => {
    expect(await plugin.send("thr-1", PROJECT_CONNECT_PROMPT + "\n\nПапка проекта: /work/P", FIRST)).toEqual(PROCEED);
    // BB asks for the tools right after this, without waiting for anything.
    expect(await isOn("thr-1")).toBe(true);
    expect([await modeOf("thr-1"), await modeOf(null), await isOn("thr-2")]).toEqual(["pm-and-graph", "plain-chat", false]);
    expect(plugin.stopped).toEqual([]);
  });

  it.each([
    ["words of the owner that only speak about it", "Что делает graph-project-setup?", {}],
    ["the same text from another agent", PROJECT_CONNECT_PROMPT, { initiator: "agent" as const, senderThreadId: "thr-9" }],
    ["the same text from a plugin", PROJECT_CONNECT_PROMPT, { originPluginId: "automations" }],
    ["the same text in the chat of a helper", PROJECT_CONNECT_PROMPT, { parentThreadId: "thr-9" }],
  ])("stays as it is after %s", async (_what, text, more) => {
    expect(await plugin.send("thr-1", text, { ...FIRST, ...more })).toEqual(PROCEED);
    expect(await isOn("thr-1")).toBe(false);
  });

  /** The way BB asks again about a message this plugin has kept. */
  const HELD = { queuedMessages: [{ waitingOn: { kind: "plugin" as const, pluginId: "graph-orchestrator", reason: "" } }] };
  const turn = (threadId: string, participationMode: string) => plugin.rpc("pmSetComposerPrefs", { threadId, prefs: switched(participationMode) });
  /** The message waits, the session is dealt with, BB asks again and the message goes out. */
  async function goesOutAfterWaiting(threadId: string, text = "готово"): Promise<void> {
    const asked = plugin.recheckCount();
    expect(await plugin.send(threadId, text)).toEqual(WAIT);
    await vi.waitFor(() => expect(plugin.recheckCount()).toBeGreaterThan(asked));
    expect(await plugin.send(threadId, text, HELD)).toEqual(PROCEED);
  }

  it("hears of the switch with its next message: the old session is let go first, once", async () => {
    await plugin.rpc("pmGetComposerPrefs", { threadId: "thr-1" });
    expect(await plugin.send("thr-1", "привет")).toEqual(PROCEED);
    await turn("thr-1", "pm-and-graph");
    // Other chats go on.
    expect(await plugin.send("thr-2", "привет")).toEqual(PROCEED);
    await goesOutAfterWaiting("thr-1");
    expect(await plugin.send("thr-1", "дальше")).toEqual(PROCEED);
    expect(plugin.stopped).toEqual(["thr-1"]);
    expect(await isOn("thr-1")).toBe(true);
  });

  it("is switched on by the text of a button in the middle of it as well", async () => {
    await goesOutAfterWaiting("thr-1", NEXT_STEP_PROMPT);
    expect(await plugin.send("thr-1", NEXT_STEP_PROMPT)).toEqual(PROCEED);
    expect([plugin.stopped, await isOn("thr-1")]).toEqual([["thr-1"], true]);
  });

  // BB asks about a message for a busy chat too, and says "start-turn" of it as of any other.
  it.each(["active", "starting", "stopping", "error"] as const)("is never stopped while it is %s, and hears of the switch when it is idle again", async (status) => {
    await turn("thr-1", "pm-and-graph");
    expect(await plugin.send("thr-1", "готово", { thread: { status } })).toEqual(PROCEED);
    expect(plugin.stopped).toEqual([]);
    await goesOutAfterWaiting("thr-1");
    expect(plugin.stopped).toEqual(["thr-1"]);
  });

  it.each([
    ["a command its agent left running", (chats: string[]) => { plugin.state.atWork = chats; }],
    ["a card nobody has answered", (chats: string[]) => { plugin.state.withCard = chats; }],
    ["a turn that began meanwhile", (chats: string[]) => { plugin.state.busy = chats; }],
  ])("does not lose %s, and hears of the switch once that is over", async (_what, set) => {
    await turn("thr-1", "pm-and-graph");
    const asked = plugin.recheckCount();
    expect(await plugin.send("thr-1", "готово", ((): object => { set(["thr-1"]); return { thread: { status: "idle" } }; })())).toEqual(WAIT);
    await vi.waitFor(() => expect(plugin.recheckCount()).toBeGreaterThan(asked));
    expect(await plugin.send("thr-1", "готово", { ...HELD, thread: { status: "idle" } })).toEqual(PROCEED);
    expect(plugin.stopped).toEqual([]);
    set([]);
    await goesOutAfterWaiting("thr-1", "ну что?");
    expect(plugin.stopped).toEqual(["thr-1"]);
  });

  it("hears of the switch when its machine is back, because BB keeps the message until then", async () => {
    await turn("thr-1", "pm-and-graph");
    plugin.state.isAway = true;
    expect(await plugin.send("thr-1", "готово")).toEqual(PROCEED);
    expect(plugin.stopped).toEqual([]);
    plugin.state.isAway = false;
    // The machine goes away during the stop, and BB answers as if the session was gone.
    plugin.state.stop = async () => { plugin.state.isAway = true; };
    await goesOutAfterWaiting("thr-1");
    Object.assign(plugin.state, { isAway: false, stop: async () => undefined });
    await goesOutAfterWaiting("thr-1");
    expect(plugin.stopped).toEqual(["thr-1", "thr-1"]);
  });

  it("gets its message through when the session cannot be let go", async () => {
    plugin.state.stop = async () => { throw new Error("host is offline"); };
    await turn("thr-1", "pm-and-graph");
    await goesOutAfterWaiting("thr-1");
  });

  it("is not switched on by what a plugin adds for the agent, nor by a message for later", async () => {
    const hidden = { input: { text: "Кратко: @guide\n" + PROJECT_CONNECT_PROMPT, blocks: [{ type: "text", text: "Кратко: @guide" }, { type: "text", text: PROJECT_CONNECT_PROMPT, visibility: "agent-only" }] as never } };
    expect(await plugin.send("thr-1", "", { ...FIRST, ...hidden })).toEqual(PROCEED);
    expect(await plugin.send("thr-1", PROJECT_CONNECT_PROMPT, { queuedMessages: [{ sendAt: Date.now() + 60_000, waitingOn: { kind: "time" } }] })).toEqual(PROCEED);
    expect(await isOn("thr-1")).toBe(false);
  });

  it("gets its message through whatever goes wrong here, because BB would fail it otherwise", async () => {
    expect(await plugin.send(undefined as never, PROJECT_CONNECT_PROMPT)).toEqual(PROCEED);
    let ask!: (context: unknown) => unknown;
    const onError = vi.fn();
    const bb = { experimental_hooks: { on: (_hook: string, handler: typeof ask) => { ask = handler; } } };
    expect(onMessageOnItsWay(bb as never, () => { throw new Error("broken"); }, onError)).toBe(true);
    expect(ask({ thread: { id: "thr-1", status: "idle" } })).toEqual(PROCEED);
    expect(onError).toHaveBeenCalledOnce();
    expect(onMessageOnItsWay({} as never, () => PROCEED as never, onError)).toBe(false);
  });
});

describe("the switches of all chats", () => {
  const service = (byDefault: string, own: Record<string, unknown> = {}, writeComposerPrefs: (threadId: string, prefs: unknown) => Promise<void> = async () => undefined, publishRealtime: (...said: unknown[]) => void = () => undefined) => {
    const stored = new Map(Object.entries(own));
    return createSettingsService({
      settingsKvRepo: {
        readRawSettings: async () => null, readAllSectionSettings: async () => new Map(), readAllProjectSettings: async () => new Map(), readAllComposerPrefs: async () => stored,
        readRawComposerPrefs: async (threadId: string | null) => ({ own: stored.has(threadId ?? ""), value: stored.get(threadId ?? "") ?? switched(byDefault) }), writeComposerPrefs,
      } as never,
      coreBridgeService: { chatSettingsChanged: () => undefined, publishRealtime } as never,
    });
  };

  it("are what the icon is told while one is still being saved, not what the store says", async () => {
    const settings = service("plain-chat", {}, () => new Promise(() => undefined));
    expect((await settings.getComposerPrefs("thr-1")).participationMode).toBe("plain-chat");
    settings.switchOn("thr-1");
    expect((await settings.getComposerPrefs("thr-1")).participationMode).toBe("pm-and-graph");
    expect((await settings.getComposerPrefs(null)).participationMode).toBe("plain-chat");
  });

  it("are told to every open window of BB, whoever turned them", async () => {
    const publishRealtime = vi.fn();
    const settings = service("pm-and-graph", {}, undefined, publishRealtime);
    await settings.setComposerPrefs("thr-1", switched("plain-chat") as never);
    settings.switchOn("thr-1");
    await settings.setComposerPrefs(null, switched("plain-chat") as never);
    expect(publishRealtime.mock.calls).toEqual(["thr-1", "thr-1", null].map((threadId) => ["graph-orchestrator", { type: "composer-prefs.updated", threadId }]));
  });

  it("are known right after a restart, before anybody opens a chat", async () => {
    const write = vi.fn(async () => undefined);
    const settings = service("pm-and-graph", { "thr-off": switched("plain-chat"), "thr-ideas": switched("pm-and-graph", { ideasEnabled: true }) }, write);
    await settings.getComposerPrefs(null);
    settings.switchOn("thr-ideas");
    settings.switchOn("thr-off");
    expect(write.mock.calls).toEqual([["thr-off", switched("pm-and-graph")]]);
    expect(await settings.getComposerPrefs("thr-ideas")).toMatchObject({ participationMode: "pm-and-graph", ideasEnabled: true });
  });
});

describe("the renewal of a session", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const message = { threadId: "thr-1", hostId: "host", providerId: "claude-code", isFirst: false, isChatFree: true, isHeldHere: false };
  const held = { ...message, isHeldHere: true };
  const renewalOn = (kept: Set<string>, release: () => Promise<"released" | "kept">, askAgain = vi.fn(async () => undefined)) => createSessionRenewal({
    release, askAgain, nowFn: () => Date.now(), logger: { warn: vi.fn() },
    marks: { read: async () => [...kept], add: async (threadId) => { kept.add(threadId); }, remove: async (threadId) => { kept.delete(threadId); } },
  });
  function renewalWith(release: () => Promise<"released" | "kept">) {
    const askAgain = vi.fn(async () => undefined);
    const renewal = renewalOn(new Set(), release, askAgain);
    renewal.settingsChanged("thr-1");
    return { askAgain, renewal, ask: (one: typeof message) => renewal.passageOf(one).action };
  }

  it("lets nothing go ahead of a stop that is still on its way, because it would be interrupted", async () => {
    let settle!: (outcome: "released") => void;
    const { ask, askAgain } = renewalWith(() => new Promise((resolve) => { settle = resolve; }));
    expect(ask(message)).toBe("wait");
    await vi.advanceTimersByTimeAsync(60_000);
    expect([ask(message), ask(held), askAgain.mock.calls.length]).toEqual(["wait", "wait", 0]);
    settle("released");
    await vi.advanceTimersByTimeAsync(0);
    expect([ask(held), askAgain.mock.calls.length]).toEqual(["proceed", 1]);
  });

  it("ends the wait when nothing is ever heard of the stop", async () => {
    const { ask } = renewalWith(() => new Promise(() => undefined));
    expect(ask(message)).toBe("wait");
    await vi.advanceTimersByTimeAsync(299_000);
    expect(ask(held)).toBe("wait");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ask(held)).toBe("proceed");
  });

  it("asks BB once more when BB does not listen in the first second, and only while the message still waits", async () => {
    const { ask, askAgain } = renewalWith(async () => "released");
    expect(ask(message)).toBe("wait");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(askAgain).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(askAgain).toHaveBeenCalledTimes(2);
    expect(ask(held)).toBe("proceed");

    const quick = renewalWith(async () => "released");
    expect(quick.ask(message)).toBe("wait");
    await vi.advanceTimersByTimeAsync(0);
    expect(quick.ask(held)).toBe("proceed");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(quick.askAgain).toHaveBeenCalledTimes(1);
  });

  it("keeps the order: a later message waits for the one that has waited, but not for one that is gone", async () => {
    const { ask } = renewalWith(async () => "released");
    expect(ask(message)).toBe("wait");
    await vi.advanceTimersByTimeAsync(10);
    expect([ask(message), ask(held), ask(message)]).toEqual(["wait", "proceed", "proceed"]);

    const deleted = renewalWith(async () => "released");
    expect(deleted.ask(message)).toBe("wait");
    await vi.advanceTimersByTimeAsync(3_100);
    expect(deleted.ask(message)).toBe("proceed");
  });

  it("is tried again with the next message when the one that waited is gone and the session was kept", async () => {
    const release = vi.fn(async () => "kept" as const);
    const { ask } = renewalWith(release);
    expect(ask(message)).toBe("wait");
    await vi.advanceTimersByTimeAsync(3_100);
    expect([ask(message), release.mock.calls.length]).toEqual(["wait", 2]);
  });

  it("is still due after a restart of the hub, until the session is gone or was the first", async () => {
    const marks = new Set<string>();
    const outcome = { is: "kept" as "kept" | "released" };
    const release = async () => outcome.is;
    renewalOn(marks, release).settingsChanged("thr-1");
    for (const [is, left] of [["kept", ["thr-1"]], ["released", []]] as const) {
      const restarted = renewalOn(marks, release);
      await vi.advanceTimersByTimeAsync(0);
      outcome.is = is;
      expect(restarted.passageOf(message).action).toBe("wait");
      await vi.advanceTimersByTimeAsync(10);
      expect([...marks]).toEqual(left);
    }
    const last = renewalOn(marks, release);
    last.settingsChanged("thr-1");
    expect([last.passageOf({ ...message, isFirst: true, isChatFree: false }).action, marks.size]).toEqual(["proceed", 0]);
  });

  it("is asked for anew by a change made meanwhile", async () => {
    const release = vi.fn(async () => "released" as const);
    const { ask, renewal } = renewalWith(release);
    expect(ask(message)).toBe("wait");
    renewal.settingsChanged("thr-1");
    await vi.advanceTimersByTimeAsync(10);
    expect([ask(held), ask(message), release.mock.calls.length]).toEqual(["proceed", "wait", 2]);
  });
});
