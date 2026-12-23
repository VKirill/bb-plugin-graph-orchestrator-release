// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { handoffStartPipelineInputSchema } from "@/src/contracts/handoff-schemas";
import type { DiscoveryBriefRecord } from "@/src/contracts/pm-schemas";
import { approvalOf, GOAL_MAX_CHARS, goalOfApprovedBrief, PmWorldModelTab, ThreadRightSidebarPanel } from "@/src/modules/pm-room/ui";
import { bb, brief, callsOf, resetBb, slot } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);

const chosen = brief({ selectedOptionId: "B" });
let started: () => unknown;

beforeEach(() => {
  resetBb();
  bb.page = { projectId: "P", threadId: null };
  bb.projectOfThread = { A: "P" };
  // The hub: an approval is stored, and one whose run is wanted and missing stays in the list.
  let stored: DiscoveryBriefRecord = chosen;
  let hasRun = false;
  bb.answers["pmListDiscoveryBriefs"] = () => (stored.status === "awaiting_approval" || (stored.startPending === true && !hasRun) ? [stored] : []);
  bb.answers["pmApproveDiscoveryBrief"] = ({ selectedOptionId, start }: { selectedOptionId: "A" | "B"; start: boolean }) => {
    const { startPending: _wish, ...rest } = stored;
    stored = { ...rest, status: "approved", selectedOptionId, handoffRunId: "run-1", ...(start ? { startPending: true as const } : {}) };
    return { ok: true, reasonCode: null, blockingReasons: [], brief: stored, handoffRun: { runId: "run-1" }, directiveText: null };
  };
  started = () => { hasRun = true; return { ok: true, reasonCode: "started", pipeline: null }; };
  bb.answers["handoffStartPipeline"] = started;
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(cleanup);

const openSidebar = (): void => {
  render(slot(ThreadRightSidebarPanel, { threadId: "A" }));
  fireEvent.click(screen.getByRole("tab", { name: "Сейчас" }));
};
const card = async (name = "Invented brief") => within(await screen.findByRole("article", { name }));

describe.each([["side panel", openSidebar], ["PM room", () => { render(<PmWorldModelTab />); }]])("a proposal in the %s", (_name, open) => {
  it.each([
    ["another section", { workspaceRoot: "/work/flowers", hostId: "host-P" }, "другая папка: /work/flowers"],
    ["the same folder on another machine", { workspaceRoot: "/work/P", hostId: "laptop" }, "папка /work/P, на другом компьютере"],
    ["another machine, without a folder", { hostId: "laptop" }, "на другом компьютере"],
  ])("says that it is for %s", async (_whose, place, words) => {
    bb.answers["pmListDiscoveryBriefs"] = [brief(place)];
    open();
    expect((await card("Invented brief, " + words)).getByText(words)).toBeTruthy();
  });

  it.each([["the folder of the screen", { workspaceRoot: "/work/P/", hostId: "host-P" }], ["a folder nobody wrote down", {}]])("names no folder for %s", async (_whose, place) => {
    bb.answers["pmListDiscoveryBriefs"] = [brief(place)];
    open();
    await waitFor(async () => expect((await card()).queryByText(/папка|проект/)).toBeNull());
  });

  it("says that nobody knows the folder when another chat has made it", async () => {
    bb.answers["pmListDiscoveryBriefs"] = [brief({ threadId: "chat-of-flowers" })];
    open();
    expect((await screen.findByText(/^предложено в (?:другом )?чате, его папка неизвестна$/)).className).toBe("go-brief-place");
  });
});

describe.each([["side panel", openSidebar], ["PM room", () => { render(<PmWorldModelTab />); }]])("an approval in the %s", (name, open) => {
  it("is about the variant on the screen, and the run gets all of it", async () => {
    open();
    const proposal = await card();
    expect(proposal.getByText(/Будет сделан вариант B: Way B/)).toBeTruthy();
    expect(proposal.getByText(/Агент советовал другой вариант, A/)).toBeTruthy();
    fireEvent.click(proposal.getByRole("button", { name: "Одобрить и запустить" }));
    await screen.findByText("Работа запущена: Invented brief");
    expect(callsOf("pmApproveDiscoveryBrief")).toMatchObject([{ selectedOptionId: "B" }]);
    const [start] = callsOf("handoffStartPipeline");
    for (const part of ["Orders get lost", "Way B", "Do it the B way", "src/orders.ts", "src/B.ts", "Never delete orders", "slower with B"]) {
      expect(start!["goal"]).toContain(part);
    }
    expect(start!["goal"]).not.toContain("Way A");
    expect(handoffStartPipelineInputSchema.safeParse(start).success).toBe(true);
  });

  it("does not claim a start that was refused, and lets the owner answer and try again", async () => {
    bb.answers["handoffStartPipeline"] = ({ uncommittedChanges }: { uncommittedChanges?: string }) => (uncommittedChanges === undefined
      ? { ok: false, reasonCode: "uncommitted_changes", message: "Repeat the call", uncommittedFiles: ["notes.md"], pipeline: null }
      : started());
    open();
    fireEvent.click((await card()).getByRole("button", { name: "Одобрить и запустить" }));
    const waiting = await card("Не началась: Invented brief");
    expect(screen.getByRole("alert").textContent).toContain("одобрено, но работа не началась");
    expect(screen.queryByText(/Работа запущена/)).toBeNull();
    await waitFor(() => expect(screen.queryByRole("article", { name: "Invented brief" })).toBeNull());
    expect(waiting.getByText("notes.md")).toBeTruthy();
    fireEvent.click(waiting.getByRole("button", { name: "Начать без них" }));
    await screen.findByText("Работа запущена: Invented brief");
    await waitFor(() => expect(screen.queryByRole("article", { name: "Не началась: Invented brief" })).toBeNull());
    expect(callsOf("handoffStartPipeline").at(-1)).toMatchObject({ runId: "run-1", uncommittedChanges: "leave" });
  });

  it("keeps a start that was refused, with its reason, when the screen is left and opened again", async () => {
    bb.answers["handoffStartPipeline"] = { ok: false, reasonCode: "uncommitted_changes", uncommittedFiles: ["notes.md"], pipeline: null };
    open();
    fireEvent.click((await card()).getByRole("button", { name: "Одобрить и запустить" }));
    await card("Не началась: Invented brief");
    cleanup();
    open();
    const again = await card("Не началась: Invented brief");
    expect(again.getByText("notes.md")).toBeTruthy();
    fireEvent.click(again.getByRole("button", { name: "Не запускать" }));
    await screen.findByText("Работа не начнётся: Invented brief");
    await waitFor(() => expect(screen.queryByRole("article", { name: "Не началась: Invented brief" })).toBeNull());
    expect(callsOf("handoffStartPipeline")).toHaveLength(1);
  });

  it("does not start another variant than the one on the card", async () => {
    bb.answers["pmApproveDiscoveryBrief"] = { ok: true, blockingReasons: [], brief: { ...chosen, status: "approved", selectedOptionId: "A" }, handoffRun: { runId: "run-1" } };
    open();
    fireEvent.click((await card()).getByRole("button", { name: "Одобрить и запустить" }));
    await screen.findByText(/Одобрен уже другой вариант/);
    expect(callsOf("handoffStartPipeline")).toEqual([]);
  });

  it.each([
    [{ uncommittedFileCount: 41 }, "Файлов вне git: 41, показаны первые 40", "Взять в работу все 41 файл"],
    [{}, "Файлов вне git не меньше 40, показаны первые", "Взять в работу все файлы вне git"],
  ])("says that the list of files is cut %#", async (count, summary, take) => {
    const uncommittedFiles = Array.from({ length: 40 }, (_, index) => "src/" + String(index) + ".ts");
    bb.answers["handoffStartPipeline"] = { ok: false, reasonCode: "uncommitted_changes", uncommittedFiles, ...count, pipeline: null };
    open();
    fireEvent.click((await card()).getByRole("button", { name: "Одобрить и запустить" }));
    const waiting = await card("Не началась: Invented brief");
    expect(waiting.getByText(summary)).toBeTruthy();
    expect(waiting.getByRole("button", { name: take })).toBeTruthy();
  });

  it.each([
    // What the brief says, and what the approval adds from the screen, which stands at /work/P on host-P.
    [{ hostId: "host-B" }, {}, ", на другом компьютере"],
    [{ workspaceRoot: "/work/b" }, {}, ", другая папка: /work/b"],
    [{ threadId: "its-own-chat" }, {}, name === "side panel" ? ", предложено в другом чате, его папка неизвестна" : ", предложено в чате, его папка неизвестна"],
    [{ hostId: "host-P" }, { workspaceRoot: "/work/P", hostId: "host-P" }],
    [{}, { workspaceRoot: "/work/P", hostId: "host-P" }],
  ])("is started where the server stored it, whatever the screen shows: %o", async (named, sent, otherPlace = "") => {
    const proposal = { ...chosen, ...named };
    bb.answers["pmListDiscoveryBriefs"] = [proposal];
    const stored = { workspaceRoot: "/stored", hostId: "host-S" };
    bb.answers["pmApproveDiscoveryBrief"] = { ok: true, blockingReasons: [], brief: { ...proposal, ...stored, status: "approved", handoffRunId: "run-1" }, handoffRun: null };
    open();
    // The screen knows its own place by now.
    await waitFor(() => expect(callsOf("pmGetProjectPassport").length).toBeGreaterThan(0));
    await act(async () => undefined);
    fireEvent.click((await card("Invented brief" + otherPlace)).getByRole("button", { name: "Одобрить и запустить" }));
    await screen.findByText("Работа запущена: Invented brief");
    const placeOf = ({ workspaceRoot, hostId }: Record<string, unknown>) => ({ workspaceRoot, hostId });
    expect(placeOf(callsOf("pmApproveDiscoveryBrief")[0]!)).toEqual({ workspaceRoot: undefined, hostId: undefined, ...sent });
    expect(placeOf(callsOf("handoffStartPipeline")[0]!)).toEqual(stored);
  });

  it("says so when the start can no longer be given up", async () => {
    bb.answers["pmListDiscoveryBriefs"] = [{ ...chosen, status: "approved", handoffRunId: "run-1", startPending: true }];
    bb.answers["pmApproveDiscoveryBrief"] = { ok: false, reasonCode: "start_in_progress", blockingReasons: ["start_in_progress"], brief: null, handoffRun: null };
    open();
    fireEvent.click((await card("Не началась: Invented brief")).getByRole("button", { name: "Не запускать" }));
    await screen.findByText(/^Отказаться уже нельзя: работа запускается/);
    expect(screen.queryByText(/Работа не начнётся/)).toBeNull();
  });
});

it("a proposal of the chat the panel stands beside needs no word about its folder", async () => {
  bb.answers["pmListDiscoveryBriefs"] = [brief({ threadId: "A" }), brief({ briefId: "other", title: "Of another chat", threadId: "B" })];
  openSidebar();
  await card("Of another chat, предложено в другом чате, его папка неизвестна");
  expect((await card()).queryByText(/предложено/)).toBeNull();
});

it("a list of every project says whose each proposal is", async () => {
  bb.page = { projectId: null, threadId: null };
  bb.answers["pmListDiscoveryBriefs"] = [brief({ briefId: "one", projectId: "ProjectOne" }), brief({ briefId: "two", projectId: "ProjectTwo", workspaceRoot: "/work/two" })];
  render(<PmWorldModelTab />);
  expect((await card("Invented brief, проект ProjectOne")).getByText("проект ProjectOne")).toBeTruthy();
  expect((await card("Invented brief, проект ProjectTwo, папка /work/two")).getByText("проект ProjectTwo, папка /work/two")).toBeTruthy();
});

describe("the request made from a brief", () => {
  it("drops the background before anything binding, and never cuts", () => {
    const tight = brief({ problemStatement: "x".repeat(GOAL_MAX_CHARS - 300) });
    const goal = goalOfApprovedBrief(brief({ ...tight, rollbackStrategy: "y".repeat(400) }));
    expect(goal).toContain("Never delete orders");
    expect(goal).not.toContain("yyy");
    expect(goalOfApprovedBrief(brief({ problemStatement: "x".repeat(GOAL_MAX_CHARS) }))).toBeNull();
    expect(handoffStartPipelineInputSchema.shape.goal.safeParse("x".repeat(GOAL_MAX_CHARS)).success).toBe(true);
    expect(handoffStartPipelineInputSchema.shape.goal.safeParse("x".repeat(GOAL_MAX_CHARS + 1)).success).toBe(false);
  });

  it("cannot be made for a variant the brief does not offer", () => {
    expect(approvalOf(brief({ selectedOptionId: "C" }))).toBeNull();
    expect(approvalOf(brief())?.option?.id).toBe("A");
    expect(approvalOf(brief({ options: [] }))).toMatchObject({ option: null, recommendedInstead: null });
  });
});
