import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionHears } from "@/src/modules/core-bridge";
import { wholePlugin } from "./support/whole-plugin";

const PROCEED = { action: "proceed" };
const prefs = (participationMode: string, more: object = {}) => ({
  participationMode,
  routeOverride: "auto",
  qualityLoopMode: "blockers-only",
  appetitePreset: "medium",
  ...more,
});

it.each([
  ["claude-code", "all"],
  ["pi", "all"],
  ["antigravity", "tools"],
  ["devin", "tools"],
  ["codex", "nothing"],
  ["muse", "nothing"],
  [null, "tools"],
] as const)("%s hears %s when its session starts anew", (providerId, expected) => {
  expect(sessionHears(providerId)).toBe(expected);
});

describe("a chat and the switch of its icon", () => {
  let plugin: ReturnType<typeof wholePlugin>;
  const turn = (threadId: string | null, mode: string, more: object = {}) =>
    plugin.rpc("pmSetComposerPrefs", { threadId, prefs: prefs(mode, more) });
  const modeOf = async (threadId: string | null) =>
    (await plugin.rpc<{ participationMode: string }>("pmGetComposerPrefs", { threadId })).participationMode;
  const toldTo = async (providerId: string, threadId = "thr-1") =>
    (await plugin.agentOf(threadId, "host", providerId)).instructions ?? "";

  beforeEach(() => {
    plugin = wholePlugin({
      "thr-1": { projectId: "P", folder: "/work/P" },
      "thr-2": { projectId: "P", folder: "/work/P" },
    });
  });
  afterEach(async () => {
    await plugin.close();
  });

  it("with Codex is not stopped for a mid-chat change it cannot hear", async () => {
    await turn(null, "plain-chat");
    const codex = { thread: { providerId: "codex" } };
    await turn("thr-1", "pm-and-graph");
    expect(await plugin.send("thr-1", "готово", codex)).toEqual(PROCEED);
    expect(plugin.stopped).toEqual([]);
  });

  it("names its threadId only to providers that hear updated instructions, because a fork carries old instructions", async () => {
    await turn("thr-1", "pm-and-graph");
    expect([/threadId=thr-1/.test(await toldTo("claude-code")), /threadId=/.test(await toldTo("devin"))]).toEqual([true, false]);
  });

  it("keeps its switches with its next message, and leaves nothing behind when deleted", async () => {
    await turn(null, "pm-and-graph");
    await plugin.send("thr-1", "дальше");
    await turn(null, "plain-chat");
    expect(await modeOf("thr-1")).toBe("pm-and-graph");
    await turn("thr-1", "pm-and-graph");
    await plugin.deleteChat("thr-1");
    const kept = (await plugin.bb.storage.kv.list()).filter((key: string) => key.endsWith("thr-1"));
    expect(kept).toEqual([]);
    expect(await modeOf("thr-1")).toBe("plain-chat");
  });

  it("goes on the way it began, whatever new chats begin with later", async () => {
    const first = { thread: { status: "pending" as const } };
    await turn(null, "pm-and-graph");
    await plugin.send("thr-1", "Хочу приложение", first);
    await plugin.send("thr-2", "Сделай часть", { ...first, parentThreadId: "thr-1", senderThreadId: "thr-1", initiator: "agent" });
    await turn(null, "plain-chat");
    expect([await modeOf("thr-1"), await modeOf("thr-2")]).toEqual(["pm-and-graph", "plain-chat"]);
    await plugin.send("thr-1", "Хочу приложение", first);
    expect(await modeOf("thr-1")).toBe("pm-and-graph");
    expect(plugin.stopped).toEqual([]);
    await vi.waitFor(async () => expect((await plugin.agentOf("thr-1")).tools.length).toBeGreaterThan(0));
  });
});
