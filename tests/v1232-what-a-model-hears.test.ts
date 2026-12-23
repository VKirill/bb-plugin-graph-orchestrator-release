import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionHears } from "@/src/modules/core-bridge";
import { NEXT_STEP_PROMPT, PROJECT_CONNECT_PROMPT } from "@/src/modules/pm-room/ui";
import { wholePlugin } from "./support/whole-plugin";

const PROCEED = { action: "proceed" };
const switched = (participationMode: string, more: object = {}) => ({ participationMode, routeOverride: "auto", qualityLoopMode: "blockers-only", appetitePreset: "medium", ...more });

it.each<[string | null, string]>([
  ["codex", "nothing"], ["muse", "nothing"], ["claude-code", "all"], ["pi", "all"], ["devin", "tools"], ["acp-antigravity", "tools"], ["antigravity-pool", "tools"], ["some-new-one", "tools"], [null, "tools"],
])("a new session of %s hears of %s", (providerId, hears) => { expect(sessionHears(providerId)).toBe(hears); });

describe("a chat and the switch of its icon", () => {
  let plugin: ReturnType<typeof wholePlugin>;
  const turn = (threadId: string | null, mode: string, more: object = {}) => plugin.rpc("pmSetComposerPrefs", { threadId, prefs: switched(mode, more) });
  const modeOf = async (threadId: string) => (await plugin.rpc<{ participationMode: string }>("pmGetComposerPrefs", { threadId })).participationMode;
  const toldTo = async (providerId: string) => (await plugin.agentOf("thr-1", "host", providerId)).instructions ?? "";

  beforeEach(() => { plugin = wholePlugin({ "thr-1": { projectId: "P", folder: "/work/P" }, "thr-2": { projectId: "P", folder: "/work/P" }, "thr-3": { projectId: "Q", folder: "/work/Q" } }); });
  afterEach(async () => { await plugin.close(); });

  it("is told how it is switched on, each model in words that stay true for it", async () => {
    await turn("thr-1", "plain-chat");
    expect(await toldTo("codex")).toMatch(/open a new chat, switch it on there/);
    for (const providerId of ["claude-code", "devin"]) {
      expect(await toldTo(providerId)).toMatch(/look once for graph_orchestrator_pm_passport: in your list of tools, and with bb_search_tools .* call it with howToWork true/);
    }
    await turn("thr-1", "pm-and-graph");
    const isToldOfLater = async (providerId: string) => /does not exist, the owner has switched the orchestrator off in this chat: go on without it/.test(await toldTo(providerId));
    expect([await isToldOfLater("devin"), await isToldOfLater("claude-code"), await isToldOfLater("codex")]).toEqual([true, false, false]);
  });

  it("learns from the passport how to work when its session began with other instructions", async () => {
    await turn("thr-1", "pm-and-graph", { grillMeEnabled: true });
    const passport = await plugin.tool("graph_orchestrator_pm_passport", { projectId: "P", howToWork: true }, "thr-1");
    expect(passport["howToWork"]).toContain("Core workflow: (1)");
    expect(passport["howToWork"]).toContain("Grill-Me layer is ON");
    expect(passport["howToWork"]).toContain("projectId=P");
    // Another chat named beside it changes nothing: this is about the one that asks.
    expect(await plugin.tool("graph_orchestrator_pm_passport", { projectId: "P", threadId: "thr-3", howToWork: true }, "thr-1")).toEqual(passport);
    expect(await plugin.tool("graph_orchestrator_pm_passport", { projectId: "P" }, "thr-1")).not.toHaveProperty("howToWork");
    await turn("thr-1", "plain-chat");
    expect((await plugin.tool("graph_orchestrator_pm_passport", { projectId: "P", howToWork: true }, "thr-1"))["howToWork"]).toMatch(/^Graph Orchestrator is switched off/);
  });

  it("with Codex is not started anew for a change it cannot hear, nor said to be on when it is not", async () => {
    await turn(null, "plain-chat");
    const codex = { thread: { providerId: "codex" } };
    expect(await plugin.send("thr-1", NEXT_STEP_PROMPT, codex)).toEqual(PROCEED);
    expect(await modeOf("thr-1")).toBe("plain-chat");
    await turn("thr-1", "pm-and-graph");
    expect(await plugin.send("thr-1", "готово", codex)).toEqual(PROCEED);
    expect(plugin.stopped).toEqual([]);
    // From its first message on it can.
    expect(await plugin.send("thr-2", PROJECT_CONNECT_PROMPT, { thread: { providerId: "codex", status: "pending" } })).toEqual(PROCEED);
    expect(await modeOf("thr-2")).toBe("pm-and-graph");
  });

  it("names its id only to an agent that hears new instructions, because a fork takes the old ones along", async () => {
    await turn("thr-1", "pm-and-graph");
    expect([/parentThreadId=thr-1/.test(await toldTo("claude-code")), /parentThreadId=/.test(await toldTo("devin"))]).toEqual([true, false]);
  });

  it("from before this version keeps its switches with its next message, and leaves nothing behind when it is deleted", async () => {
    await turn(null, "pm-and-graph");
    await plugin.send("thr-1", "дальше");
    await turn(null, "plain-chat");
    expect(await modeOf("thr-1")).toBe("pm-and-graph");
    await turn("thr-1", "pm-and-graph", { ideasEnabled: true });
    const kept = async () => (await plugin.bb.storage.kv.list()).filter((key: string) => key.endsWith("thr-1")).sort();
    await vi.waitFor(async () => expect(await kept()).toEqual(["composer:thread:thr-1", "session:outdated:thr-1"]));
    await plugin.deleteChat("thr-1");
    expect(await kept()).toEqual([]);
    expect(await modeOf("thr-1")).toBe("plain-chat");
  });

  it("goes on the way it began, whatever new chats begin with later", async () => {
    const first = { thread: { status: "pending" as const } };
    await turn(null, "pm-and-graph");
    await plugin.send("thr-1", "Хочу приложение", first);
    // A helper has no icon of its own.
    await plugin.send("thr-2", "Сделай часть", { ...first, parentThreadId: "thr-1", senderThreadId: "thr-1", initiator: "agent" });
    await turn(null, "plain-chat");
    expect([await modeOf("thr-1"), await modeOf("thr-2")]).toEqual(["pm-and-graph", "plain-chat"]);
    // Asked about again, for instance after it has waited for a machine, it stays with what it has.
    await plugin.send("thr-1", "Хочу приложение", first);
    expect(await modeOf("thr-1")).toBe("pm-and-graph");
    expect(plugin.stopped).toEqual([]);
    await vi.waitFor(async () => expect((await plugin.agentOf("thr-1")).tools.length).toBeGreaterThan(0));
  });
});
