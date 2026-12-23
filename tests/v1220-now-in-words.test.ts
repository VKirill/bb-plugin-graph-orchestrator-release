import { describe, expect, it, vi } from "vitest";
import type { PlanPart } from "@/src/contracts/big-plan-schemas";
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { stepsOfPlan } from "@/src/modules/big-plan/ui";
import { lengthInWords, phaseOfRun, phasesOfRun, sortWork, stepsOfRun, toDoOf, workersOf } from "@/src/modules/pm-room/ui";
import { bigPlan, inPlan, passport, pipeline, planPart, stageThread } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);

const MARKS = { done: "✓", now: "●", ahead: "○" };
const strip = (run: Partial<HandoffPipelineRecord>, records: HandoffStageThreadRecord[] = []): string =>
  phasesOfRun(pipeline({ status: "running", ...run }), records).map(({ label, state }) => MARKS[state] + label).join(" ");
const made = (...stages: HandoffStageThreadRecord["stage"][]) => stages.map((stage, index) => stageThread(stage, String(index)));

describe("the way of a run in five words", () => {
  it.each([
    ["is being planned", { stage: "plan_critic" }, made("spec_architect"), "●План ○Код ○Тесты ○Проверка ○Готово"],
    ["is written", { stage: "wave_exec" }, made("spec_architect", "plan_critic"), "✓План ●Код ○Тесты ○Проверка ○Готово"],
    // What was tested and read before a repair is tested and read again.
    ["is repaired after a review", { stage: "fixer", fixRound: 1 }, made("spec_architect", "wave_exec", "stage0_verify", "review_fanout"), "✓План ●Код ○Тесты ○Проверка ○Готово"],
    ["is judged", { stage: "merge_judge" }, made("spec_architect", "wave_exec", "stage0_verify", "review_fanout"), "✓План ✓Код ✓Тесты ●Проверка ○Готово"],
    ["waits at a review", { stage: "review_fanout", status: "awaiting_human" }, made("wave_exec", "stage0_verify"), "✓Код ✓Тесты ●Проверка ○Готово"],
    ["is a small repair without a plan", { stage: "wave_exec", routeKind: "fix" }, [], "●Код ○Тесты ○Проверка ○Готово"],
    ["is a text", { stage: "content_draft", workType: "content-post" }, [], "●Текст ○Проверка ○Готово"],
    ["is a research", { stage: "wave_exec", routeKind: "research" }, made("research_fanout"), "✓Исследование ●Отчёт ○Готово"],
    ["is a document", { stage: "wave_exec", routeKind: "docs" }, [], "●Документы ○Проверка ○Готово"],
    ["is finished", { stage: "done", status: "completed" }, made("wave_exec", "stage0_verify", "review_fanout"), "✓Код ✓Тесты ✓Проверка ✓Готово"],
    ["has broken at the tests", { stage: "failed", failedStage: "stage0_verify", status: "failed" }, made("wave_exec"), "✓Код ●Тесты ○Проверка ○Готово"],
    ["has broken nobody knows where", { stage: "failed", status: "failed" }, [], ""],
  ] as [string, Partial<HandoffPipelineRecord>, HandoffStageThreadRecord[], string][])("one that %s", (_name, run, records, words) => {
    expect(strip(run, records)).toBe(words);
  });

  it("has one of them for a line", () => {
    expect([phaseOfRun(pipeline({ stage: "review_fanout" })), phaseOfRun(pipeline({ stage: "failed" }))]).toEqual(["Проверка", "Ошибка"]);
  });
});

it("only who is at work now works on it, and says at what", () => {
  const records = [stageThread("spec_architect", "a"), stageThread("wave_exec", "b", { status: "running" }), stageThread("review_fanout", "c", { status: "running" })];
  const doing = (run: Partial<HandoffPipelineRecord>) => workersOf(pipeline(run), records).map((worker) => worker.doing);
  expect(doing({})).toEqual(["Пишет код", "Проверяет"]);
  expect(doing({ workType: "marketing-ads" })).toEqual(["Пишет текст", "Проверяет"]);
});

describe("the steps", () => {
  const task = (nodeId: string) => ({ nodeId, title: "Task " + nodeId, description: "", waveIndex: 0, dependsOn: [], files: [], doneWhen: [] }) as unknown as HandoffPipelineRecord["waveTasks"][number];

  it("of a run are its tasks, and a single one only repeats the title", () => {
    const records = [stageThread("wave_exec", "1", { nodeId: "K1" }), stageThread("wave_exec", "2", { nodeId: "K2", status: "running", verdict: null })];
    expect(stepsOfRun(pipeline({ waveTasks: [task("K1"), task("K2"), task("K3")] }), records).map(({ title, state }) => MARKS[state] + title))
      .toEqual(["✓Task K1", "●Task K2", "○Task K3"]);
    expect(stepsOfRun(pipeline({ waveTasks: [task("K1")] }), records)).toEqual([]);
  });

  it("of a plan say what waits for the owner, and leave out what nobody does any more", () => {
    const parts = [
      planPart("key", { kind: "owner", status: "working", waitsFor: "owner" }), planPart("shop", { status: "done" }), planPart("cart", { status: "working" }),
      planPart("stuck", { status: "stuck", waitsFor: "agent" }), planPart("pay", { dependsOn: ["key"] }), planPart("mail", { dependsOn: ["cart"] }), planPart("gone", { status: "dropped" }),
    ];
    expect(stepsOfPlan({ status: "running", parts }).map(({ key, state, note }) => [MARKS[state] + key, note ?? ""].join(" ").trim())).toEqual([
      "○key нужно от вас", "✓shop", "●cart", "●stuck застряло, разбирается агент", "○pay ждёт вас", "○mail",
    ]);
  });
});

describe("the work of a project", () => {
  const DAY = 24 * 60 * 60_000;
  const NOW = 10 * DAY;
  const run = (runId: string, status: HandoffPipelineRecord["status"], extra: Partial<HandoffPipelineRecord> = {}) => pipeline({ runId, status, updatedAt: NOW, ...extra });
  const asks: Partial<PlanPart> = { kind: "owner", status: "working", waitsFor: "owner" };
  const plans = [
    bigPlan({ planId: "shop", parentThreadId: "A", parts: [planPart("P1", asks)] }), bigPlan({ planId: "blog", parentThreadId: "B" }),
    bigPlan({ planId: "old", status: "completed", endedAt: 5 * DAY }),
  ];
  const runs = {
    open: [
      run("there-asks", "awaiting_human", { parentThreadId: "B" }), run("here", "running", { parentThreadId: "A" }), run("here-asks", "awaiting_human", { parentThreadId: "A" }), run("there", "running", { parentThreadId: "B" }),
      run("nobody", "paused"), run("still", "paused", { updatedAt: DAY }),
      // The agent of the chat hears a question of a part before the owner does.
      run("shop-p1-1", "awaiting_human", inPlan("shop")),
    ],
    finished: [run("done", "completed", { completedAt: 7 * DAY }), run("broken", "failed", { updatedAt: 3 * DAY }), run("old-p1-1", "completed", { completedAt: 5 * DAY, ...inPlan("old") })],
  };
  const sorted = (threadId: string | null) => {
    const { forgotten, ...work } = sortWork(runs, plans, threadId, NOW);
    return { ...Object.fromEntries(Object.entries(work).map(([name, items]) => [name, items.map(({ plan, run: item }) => plan?.planId ?? item?.runId)])), forgotten: forgotten.map(({ runId }) => runId) };
  };

  it("stands under one heading each, seen from its own chat", () => {
    expect(sorted("A")).toEqual({
      needs: ["shop", "here-asks", "there-asks"], here: ["shop", "here", "here-asks"], elsewhere: ["blog", "there", "nobody"], ended: ["done", "old", "broken"], forgotten: ["still"],
    });
  });

  it("is of a plan by what is written in the run, whatever a run is called", () => {
    const { needs, ended } = sortWork({
      open: [run("shop-invoice", "awaiting_human"), run("named-freely", "awaiting_human", inPlan("shop"))],
      finished: [run("old-photos", "completed", { completedAt: 1 }), run("another-name", "completed", { completedAt: 1, ...inPlan("old", "whole") })],
    }, plans, null, NOW);
    expect([needs, ended].map((items) => items.map(({ plan, run: item }) => plan?.planId ?? item?.runId))).toEqual([["shop", "shop-invoice"], ["old", "old-photos"]]);
  });

  it("has nothing begun here on the page of a new chat, also where a run has no chat", () => {
    expect(sorted(null)).toMatchObject({ here: [], elsewhere: ["shop", "blog", "here", "there", "nobody"] });
  });
});

describe("the things to do", () => {
  const known = passport("P", {
    roadmapMilestones: [
      { id: "M1", title: "Корзина", status: "done", rawLine: "-" }, { id: "M2", title: "Письма", status: "pending", rawLine: "-" }, { id: "M3", title: "Оплата", status: "in_progress", rawLine: "-" },
    ],
    ideas: [
      { id: "IDEA-0001", title: "Промокоды", summary: "Скидка по слову", status: "backlog" }, { id: "IDEA-0002", title: "Старое", summary: "", status: "archived" },
      { id: "IDEA-0003", title: "Письма", summary: "", status: "promoted" }, { id: "IDEA-0004", title: "Отзывы", summary: "", status: "backlog" },
    ],
  });

  it("are what is begun, then the plan, then the ideas nobody has taken up", () => {
    const { ahead, done } = toDoOf(known);
    expect(ahead.map(({ title, says }) => title + ": " + says)).toEqual(["Оплата: Этап плана, уже начат", "Письма: Этап плана", "Промокоды: Идея: Скидка по слову", "Отзывы: Идея"]);
    expect(done).toEqual(["Корзина"]);
  });

  it("each bring a sentence for the chat that names the thing and all that is known of it", () => {
    const [begun, next, idea] = toDoOf(known).ahead.map(({ request }) => request);
    expect(begun).toMatch(/^Продолжи этап плана проекта «Оплата» \(M3\)\./);
    expect(next).toMatch(/^Возьми в работу этап плана проекта «Письма» \(M2\)\./);
    expect(idea).toMatch(/^Возьми в работу идею «Промокоды» \(IDEA-0001\)\. Суть: Скидка по слову/);
  });
});

it.each([[0, "1 мин"], [59 * 60_000, "59 мин"], [130 * 60_000, "2 ч 10 мин"], [47 * 3_600_000, "47 ч"], [48 * 3_600_000, "2 дня"], [125 * 3_600_000, "5 дней 5 ч"]])("%i ms are %s", (ms, words) => {
  expect(lengthInWords(ms)).toBe(words);
});
