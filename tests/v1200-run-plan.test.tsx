// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import type { HandoffWaveTask } from "@/src/contracts/handoff-schemas";
import { HandoffPipelinePanel } from "@/src/modules/execution-pool/ui";
import { cardsToWaveTasks } from "@/src/modules/execution-pool";
import { GraphOrchDirectiveCard, planOfRun, ThreadRightSidebarPanel, wordsOfPoint } from "@/src/modules/pm-room/ui";
import { bb, pipeline, resetBb, slot, stageThread, unfold } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);

const task = (nodeId: string, extra: Partial<HandoffWaveTask> = {}): HandoffWaveTask =>
  ({ nodeId, title: "Task " + nodeId, prompt: "p", waveIndex: 0, ownsPaths: [], dependsOn: [], ...extra });
const coder = (nodeId: string, extra: object = {}) => stageThread("wave_exec", nodeId, { nodeId, stageKey: "wave_exec:w0:" + nodeId, ...extra });
const TASKS = [
  task("K1", { doneWhen: ["K1.1 Orders are kept [check: npm test]", "K1.2 The page is readable [a reviewer checks it]"] }),
  task("K2", { waveIndex: 1, dependsOn: ["K1"] }), task("K3", { waveIndex: 2, dependsOn: ["K1", "K2"] }),
];
const run = pipeline({ stage: "wave_exec", status: "running", humanStopReason: null, ownerNeed: null, waveTasks: TASKS, parentThreadId: "A" });

beforeEach(() => { resetBb(); vi.spyOn(console, "warn").mockImplementation(() => undefined); });
afterEach(cleanup);

it("a task is what its last attempt made of it", () => {
  const states = (records: ReturnType<typeof coder>[]) => planOfRun(run, records).map(({ state }) => state);
  expect(states([])).toEqual(["waiting", "waiting", "waiting"]);
  expect(states([coder("K1", { status: "failed", verdict: null }), coder("K1", { status: "running", verdict: null })])).toEqual(["running", "waiting", "waiting"]);
  expect(states([coder("K1"), coder("K2", { status: "failed", verdict: null })])).toEqual(["done", "broken", "waiting"]);
  expect(states([coder("K1", { verdict: "blocked" })])[0]).toBe("open_findings");
  expect(states([coder("K1"), coder("K2"), stageThread("fixer", "f", { stageKey: "fixer:r1:card:K2", status: "running", verdict: null })])).toEqual(["done", "repaired", "waiting"]);
});

it("a task waits only for what is not finished, and one that was put aside is not forgotten", () => {
  const plan = planOfRun({ ...run, setAside: [{ tasks: [task("K9")], stuck: ["K9"], findings: [], branchName: null, files: [] }] }, [coder("K1")]);
  expect(plan.map(({ task: { nodeId }, waitsFor }) => [nodeId, waitsFor.map((needed) => needed.nodeId)])).toEqual([["K1", []], ["K2", []], ["K3", ["K2"]], ["K9", []]]);
  expect(plan.at(-1)?.state).toBe("set_aside");
});

it("a point is told without the marks the program adds", () => {
  const card = { id: "K1", result: "r", doneWhen: [{ text: "It adds [two] numbers", check: "npm test -- [sum]" }, { text: "It looks right" }], files: ["a.ts"], newFiles: [], readFirst: [], doNot: [], dependsOn: [] };
  expect(cardsToWaveTasks([card])[0]!.doneWhen!.map((point, index) => wordsOfPoint(point, "K1", index))).toEqual([
    "It adds [two] numbers (проверка: npm test -- [sum])", "It looks right (посмотрит проверяющий)",
  ]);
  // An architect writes points as free text.
  expect(wordsOfPoint("Orders are kept: npm test", "K1", 0)).toBe("Orders are kept: npm test");
});

const sidebar = async (): Promise<void> => {
  bb.projectOfThread = { A: "P" };
  bb.answers["handoffListPipelines"] = ({ status }: { status: string }) => (status === run.status ? [run] : []);
  render(slot(ThreadRightSidebarPanel, { threadId: "A" }));
  await screen.findByText("Подробнее");
  unfold("Подробнее");
};
it("says nothing about the plan of a run that could not be read by itself: the line in the list leaves out what is in it", async () => {
  bb.answers["handoffGetStatus"] = () => { throw new Error("offline"); };
  await sidebar();
  await screen.findByText(/Не удалось узнать, на каком этапе работа/);
  expect(screen.queryByText(/^План:/)).toBeNull();
  expect(screen.queryByText(/в плане не сказано/)).toBeNull();
});

describe.each([
  ["chat card", () => { render(slot(GraphOrchDirectiveCard, { attributes: { run: "run" }, message: { id: "m" } })); }],
  ["full panel", () => { render(<HandoffPipelinePanel runId="run" />); }],
  ["side panel", sidebar],
])("the plan on the %s", (_name, open) => {
  it("is folded, and says of every task what it waits for and how it is proven", async () => {
    bb.answers["handoffGetStatus"] = { pipeline: run, stageThreads: [coder("K1")] };
    await open();
    const summary = await screen.findByText("План: 3 задачи, сделано 1");
    const plan = summary.closest("details")!;
    expect(plan.open).toBe(false);
    const [first, , third] = within(plan).getAllByRole("listitem", { hidden: true }).filter((item) => item.parentElement!.tagName === "OL");
    expect(first!.textContent).toBe("K1. Task K1сделанаГотово, когда:Orders are kept (проверка: npm test)The page is readable (посмотрит проверяющий)");
    expect(third!.textContent).toBe("K3. Task K3не начатаЖдёт: K2 «Task K2».Как убедиться, что готово, в плане не сказано.");
  });

  it("is not there for a run without one", async () => {
    bb.answers["handoffGetStatus"] = { pipeline: { ...run, waveTasks: [] }, stageThreads: [] };
    await open();
    await screen.findByText("Invented run");
    expect(screen.queryByText(/^План:/)).toBeNull();
  });
});
