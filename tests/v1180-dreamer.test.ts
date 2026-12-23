import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { ALL_MIGRATION_STATEMENTS } from "@/server";
import { analyzeThreadTranscriptForDream } from "@/src/modules/memory-hub";
import { createPlaybookDreamerService, createPlaybookDreamerSqliteRepo } from "@/src/modules/memory-hub/server";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function setup(threads?: { list?: (args: { offset: number }) => Promise<unknown>; timeline?: (args: { threadId: string }) => Promise<unknown>; events?: { list: (args: { threadId: string }) => Promise<unknown> } }) {
  const dataDir = mkdtempSync(join(tmpdir(), "go-"));
  const host = createFakePluginHost({ dataDir, pluginId: "graph-orchestrator" });
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }), () => host.harness.lifecycle.dispose());
  const db = host.bb.storage.database();
  host.bb.storage.migrate(db, [...ALL_MIGRATION_STATEMENTS]);
  let clock = 1_800_000_000_000;
  const service = createPlaybookDreamerService({
    bb: { ...host.bb, sdk: { ...host.bb.sdk, threads } } as unknown as typeof host.bb,
    repo: createPlaybookDreamerSqliteRepo(host.bb, { nowFn: () => ++clock }),
    coreBridgeService: { publishRealtime: () => undefined }, nowFn: () => ++clock,
  });
  return { service, db };
}

/** One correction of the owner for each text. */
const chat = (projectId: string, texts: readonly string[], threadId = "thr_" + projectId) => ({
  threadId, projectId, title: "Chat", updatedAt: 1,
  turns: texts.flatMap((text) => [{ role: "assistant" as const, text: "Done with " + text }, { role: "user" as const, text: "Переделай: " + text }]),
});

describe("suggestions of a night", () => {
  it("come in full the same night, because the next one no longer reads these chats, and the number is stored", async () => {
    const { service } = setup();
    const sampleThreads = [chat("p", Array.from({ length: 13 }, (_, index) => `point ${String(index)}`))];
    const nights = [await service.runNocturnalDream({ sampleThreads }), await service.runNocturnalDream({ sampleThreads }), await service.runNocturnalDream({ sampleThreads })];
    expect(nights.map(({ newProposals }) => newProposals.length)).toEqual([13, 0, 0]);
    expect(nights.map(({ run }) => run.proposalsCreated)).toEqual([13, 0, 0]);
    expect(service.getMorningDigest({}).latestRun).toEqual(nights[2]!.run);
    const again = await service.runNocturnalDream({ sampleThreads: [chat("p", ["a new point"])] });
    expect(service.getMorningDigest({}).latestRun).toEqual(again.run);
    expect(again.run.proposalsCreated).toBe(1);
  });

  it("have no limit that nobody hears of", async () => {
    const { service } = setup();
    const sampleThreads = Array.from({ length: 29 }, (_, chatIndex) => chat("p", Array.from({ length: 7 }, (_unused, index) => `chat ${String(chatIndex)} point ${String(index)}`), "thr_" + String(chatIndex)));
    expect((await service.runNocturnalDream({ sampleThreads })).newProposals).toHaveLength(29 * 7);
  });

  it("belong to their project, also the examples of taste", async () => {
    const { service } = setup();
    const first = await service.runNocturnalDream({ sampleThreads: [chat("one", ["same words"])] });
    const second = await service.runNocturnalDream({ sampleThreads: [chat("two", ["same words"])] });
    expect([first, second].map(({ newProposals }) => newProposals.map(({ projectId }) => projectId))).toEqual([["one"], ["two"]]);
    expect(["one", "two"].map((projectId) => service.getMorningDigest({ projectId }).tasteCounts.rejected)).toEqual([1, 1]);
  });

  it("do not come back when they were stored before the project was part of the key", async () => {
    const { service, db } = setup();
    const sampleThreads = [chat("p", ["old point"])];
    await service.runNocturnalDream({ sampleThreads });
    db.prepare("UPDATE morning_digest_proposals SET dedupe_key = substr(dedupe_key, instr(dedupe_key, 'dream:'))").run();
    expect((await service.runNocturnalDream({ sampleThreads })).newProposals).toEqual([]);
  });
});

describe("a night that could not read the chats", () => {
  const row = (id: string) => ({ id, projectId: "p", title: id, updatedAt: 1_800_000_000_000, parentThreadId: null });
  const timeline = async () => ({ rows: [{ role: "assistant", text: "Done" }, { role: "user", messageSeq: 2, text: "Переделай" }] });
  const events = { list: async () => [{ seq: 2, data: { initiator: "user", senderThreadId: null } }] };
  const fails = async () => { throw new Error("offline"); };
  const run = async (threads: Parameters<typeof setup>[0]) => {
    const { service } = setup(threads);
    await service.runNocturnalDream({});
    return service.getMorningDigest({}).latestRun!;
  };

  it("says so instead of reporting an empty review", async () => {
    for (const threads of [{ list: fails, timeline }, { timeline }, { list: async () => [row("a")], timeline: fails }, { list: async () => [row("a")] }]) {
      expect(await run(threads)).toMatchObject({ status: "failed", scannedThreadCount: 0, summary: expect.stringMatching(/не удалось|не состоялся/i) });
    }
    expect(await run({ list: async () => [], timeline })).toMatchObject({ status: "completed", scannedThreadCount: 0 });
  });

  it("keeps what it did read and counts the rest", async () => {
    const some = await run({ list: async () => [row("a"), row("b")], timeline: async ({ threadId }) => (threadId === "a" ? timeline() : fails()), events });
    expect(some).toMatchObject({ status: "partial", scannedThreadCount: 1, pushbackCount: 1, summary: expect.stringContaining("не удалось прочитать: 1") });
    const half = await run({
      list: async ({ offset }) => (offset === 0 ? Array.from({ length: 100 }, (_, index) => row("t" + String(index))) : fails()), timeline, events,
    });
    expect(half).toMatchObject({ status: "partial", summary: expect.stringContaining("список чатов получен не полностью") });
  });
});

describe("a remark of the owner", () => {
  const threads = (messages: ReadonlyArray<{ text: string; request: Record<string, unknown> }>) => ({
    list: async () => [{ id: "thr", projectId: "p", title: "Chat", updatedAt: 1_800_000_000_000, parentThreadId: null }],
    timeline: async () => ({
      rows: messages.flatMap(({ text }, index) => [
        { kind: "conversation", role: "assistant", text: "Done", messageSeq: index * 2 + 1 },
        // BB calls all of them "user" here.
        { kind: "conversation", role: "user", initiator: "user", text, messageSeq: index * 2 + 2 },
      ]),
    }),
    events: { list: async () => messages.map(({ request }, index) => ({ seq: index * 2 + 2, data: { initiator: "user", senderThreadId: null, ...request } })) },
  });

  it("is only what the owner wrote: no automation, no other agent, no words the agent is quoted with", async () => {
    const { service } = setup(threads([
      { text: "REPO PULSE: don't do anything else, fix this", request: { originPluginId: "repo-pulse" } },
      { text: "Переделай по замечаниям", request: { senderThreadId: "thr_other" } },
      { text: "> переделай всё\nСпасибо, посмотрю", request: {} },
      { text: "Посмотри, это баг нашего плагина?", request: {} },
      { text: "Криво, переделай", request: {} },
    ]));
    const { newProposals, run } = await service.runNocturnalDream({});
    expect(newProposals.map(({ summary }) => summary)).toEqual(["В чате «Chat» вы написали: Криво, переделай"]);
    expect(run.pushbackCount).toBe(1);
  });

  it("of before v1.20.0 is no longer offered, because nobody knows who wrote it, until the owner is seen to have", async () => {
    const { service, db } = setup();
    const sampleThreads = [chat("p", ["old point"])];
    await service.runNocturnalDream({ sampleThreads });
    for (const table of ["morning_digest_proposals", "taste_exemplars"]) db.prepare("UPDATE " + table + " SET from_owner = 0").run();
    expect(service.getMorningDigest({})).toMatchObject({ pendingCount: 0, proposals: [], tasteCounts: { rejected: 0 } });
    await service.runNocturnalDream({ sampleThreads });
    expect(service.getMorningDigest({})).toMatchObject({ pendingCount: 1, proposals: [{}], tasteCounts: { rejected: 1 } });
  });

  it("of before v1.20.0 comes back with what the owner said, not with what an automation said to the same answer", async () => {
    const { service, db } = setup();
    const sampleThreads = [chat("p", ["the menu"], "owner")];
    await service.runNocturnalDream({ sampleThreads });
    db.prepare("UPDATE taste_exemplars SET from_owner = 0, reason = 'bot words', source_thread_id = 'bot'").run();
    db.prepare("UPDATE morning_digest_proposals SET from_owner = 0, summary = 'bot words', evidence_thread_ids_json = '[\"bot\"]', payload_json = '{\"whyExplanation\":\"bot words\"}'").run();
    await service.runNocturnalDream({ sampleThreads });
    expect(db.prepare("SELECT reason, source_thread_id FROM taste_exemplars").all()).toEqual([{ reason: "Переделай: the menu", source_thread_id: "owner" }]);
    expect(service.getMorningDigest({}).proposals).toMatchObject([{ evidenceThreadIds: ["owner"], payload: { whyExplanation: "Переделай: the menu" } }]);
    // What is the owner's already is not touched again.
    db.prepare("UPDATE taste_exemplars SET reason = 'corrected by hand'").run();
    await service.runNocturnalDream({ sampleThreads });
    expect(db.prepare("SELECT reason FROM taste_exemplars").all()).toEqual([{ reason: "corrected by hand" }]);
  });

  it.each([["Переделай заголовок", "pushbacks", "whyExplanation"], ["Perfect, love it.", "goldens", "reason"]] as const)(
    "is told without what the owner quoted, however long that is: %s", (own, kind, field) => {
      const quote = "> " + "The agent wrote a lot. ".repeat(30);
      const thread = { threadId: "t", projectId: "p", title: "Chat", updatedAt: 1, turns: [{ role: "assistant" as const, text: "Done" }, { role: "user" as const, text: quote + "\n\n" + own }] };
      const found = analyzeThreadTranscriptForDream(thread, []);
      expect(found[kind].map((item) => (item as unknown as Record<string, unknown>)[field])).toEqual([own]);
      expect(found.proposals.map(({ summary }) => summary)).toEqual([expect.stringMatching(new RegExp(": " + own.replace(/\./g, "\\.") + "$"))]);
    });
});
