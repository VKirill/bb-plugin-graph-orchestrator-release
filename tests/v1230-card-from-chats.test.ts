import { describe, expect, it, vi } from "vitest";
import type { RunNightReviewModelHostOutput } from "@/src/contracts/host";
import type { ProjectCard } from "@/src/contracts/project-card-schemas";
import { sectionSchema } from "@/src/contracts/section-schemas";
import { cardFromChatsInput } from "@/src/modules/night-reviewer";
import { type CardFromChatsDeps, createCardFromChatsService } from "@/src/modules/night-reviewer/server";
import { cardInMemory } from "./support/project-card";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const EMPTY: ProjectCard = { about: "Магазин", links: [], rules: [], takenBack: [], removedLinks: [] };
const answered = (json: Record<string, unknown>): RunNightReviewModelHostOutput => ({ ok: true, json, tokensIn: 1, tokensOut: 1, ms: 1 });
const chat = (threadId: string, projectId = "P", isOfOwner = true) => ({ threadId, projectId, title: "", updatedAt: NOW, isOfOwner });

function night(more: Partial<CardFromChatsDeps> = {}) {
  const propose = vi.fn<CardFromChatsDeps["propose"]>(async ({ found }) => found.links.length + found.rules.length);
  const runNightReviewModel = vi.fn<CardFromChatsDeps["modelCaller"]["runNightReviewModel"]>(async () => answered({ links: [], rules: [] }));
  const warn = vi.fn();
  const service = createCardFromChatsService({
    listChats: async () => [chat("one"), chat("two")],
    readOwnerWords: async (threadId) => threadId === "one"
      ? [{ text: "Цены никогда не меняй без меня. Бот у нас @shop_bot", at: NOW - HOUR }, { text: "Вчерашнее слово", at: NOW - 30 * HOUR }]
      : [{ text: "Почини шапку", at: NOW - 2 * HOUR }],
    cardOfChat: async ({ projectId }) => ({ key: "host-" + projectId + ":/work", workspaceRoot: "/work/" + projectId, hostId: "host-" + projectId, card: EMPTY }),
    propose, modelCaller: { runNightReviewModel }, modelName: async () => "m", listModelHostIds: async () => ["host-P", "spare"], nowFn: () => NOW,
    logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() } as never, ...more,
  });
  return { ...service, propose, runNightReviewModel, warn };
}

describe("the nightly look through the chats for the card", () => {
  it("reads one day of a project at once, the earlier words first, and nothing older", async () => {
    const { runNight, runNightReviewModel } = night();
    expect(await runNight()).toEqual({ projects: 1, proposed: 0, failed: 0 });
    expect(runNightReviewModel).toHaveBeenCalledTimes(1);
    const { userText } = runNightReviewModel.mock.calls[0]![0];
    expect(userText.indexOf("Почини шапку")).toBeLessThan(userText.indexOf("Цены никогда"));
    expect(userText).not.toContain("Вчерашнее");
  });

  it("takes only what really stands in the messages, with the place where it was said", async () => {
    const { runNight, propose } = night({ modelCaller: { runNightReviewModel: async () => answered({
      links: [{ address: "@shop_bot" }, { address: "@shop_bo" }, { address: "https://made-up.ru" }],
      rules: [
        { kind: "ask_first", text: "Цены меняют только с вашего согласия", quote: "цены никогда не меняй без меня" },
        { kind: "never", text: "Never change prices", quote: "Цены никогда не меняй без меня" },
        { kind: "never", text: "Не трогать базу", quote: "никогда не трогай базу" },
      ],
    }) } });
    await runNight();
    const said = (words: string) => ({ at: NOW - HOUR, threadId: "one", words });
    expect(propose.mock.calls[0]![0].found).toEqual({
      links: [{ address: "@shop_bot" }],
      rules: [
        { kind: "ask_first", text: "Цены меняют только с вашего согласия", said: said("цены никогда не меняй без меня") },
        { kind: "never", text: "Цены никогда не меняй без меня", said: said("Цены никогда не меняй без меня") },
      ],
    });
  });

  it("asks another machine when the model does not answer on the one of the project", async () => {
    const asked: string[] = [];
    const { runNight } = night({ modelCaller: { runNightReviewModel: async (_input, { hostId }) => {
      asked.push(hostId);
      return hostId === "spare" ? answered({}) : { ok: false, code: "not_installed", message: "no claude" };
    } } });
    expect(await runNight()).toEqual({ projects: 1, proposed: 0, failed: 0 });
    expect(asked).toEqual(["host-P", "spare"]);
  });

  it("leaves out chats of agents, chats without a project, and those of which nobody can say what they are about", async () => {
    const { runNight, runNightReviewModel } = night({
      listChats: async () => [chat("one", "global"), chat("one", "P", false), chat("one", "Q")], cardOfChat: async () => null,
    });
    expect(await runNight()).toEqual({ projects: 0, proposed: 0, failed: 0 });
    expect(runNightReviewModel).not.toHaveBeenCalled();
  });

  it("goes on after a project that failed, and says so when all of them did", async () => {
    const twoProjects = { listChats: async () => [chat("one", "P"), chat("one", "Q")] };
    let calls = 0;
    const first = night({ ...twoProjects, modelCaller: { runNightReviewModel: async () => (calls += 1) === 1 ? answered({ rules: "none" }) : answered({}) } });
    expect(await first.runNight()).toEqual({ projects: 1, proposed: 0, failed: 1 });
    const all = night({ ...twoProjects, listModelHostIds: async () => [], modelCaller: { runNightReviewModel: async () => ({ ok: false, code: "not_installed", message: "" }) } });
    await expect(all.runNight()).rejects.toThrow("No project card could be looked after tonight");
  });

  it("tells the model what the card says and what was taken back, and keeps the latest of a day that is too long", () => {
    const text = cardFromChatsInput({ ...EMPTY, takenBack: [{ id: "rule:0123456789abcdef", text: "Только после юриста", detail: null }] }, ["последнее", "x".repeat(39_995), "первое"]);
    expect(text).toContain("Taken back by the owner:\n- Только после юриста");
    expect(text).toContain("последнее");
    expect(text).not.toContain("первое");
  });

  it("only proposes what was read later, even with the words of the owner, and never what they took back", () => {
    const place = { keptAt: [sectionSchema.parse({ projectId: "P", hostId: "h", folder: "/w", top: null })], notes: { forOwner: null, productSummary: "", noGos: [], file: "M.md" } };
    const card = cardInMemory();
    const found = { links: [], rules: [{ kind: "never" as const, text: "Не менять цены", said: { at: 5, threadId: "one", words: "цены не меняй никогда" } }] };
    expect(card.proposeFromChats(place, found)).toBe(1);
    expect(card.proposeFromChats(place, found)).toBe(0);
    const [rule] = card.read(place).rules;
    expect(rule).toMatchObject({ state: "proposed", origin: { by: "owner", at: 5, threadId: "one", words: "цены не меняй никогда" } });
    card.change(place, { do: "remove", id: rule!.id });
    expect(card.proposeFromChats(place, found)).toBe(0);
    expect(card.read(place).rules).toEqual([]);
  });
});
