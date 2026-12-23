import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import type { PmGetProjectPassportOutput } from "@/src/contracts/pm-schemas";
import { type Work, type WorkGetOutput, workGetOutputSchema } from "@/src/contracts/work-schemas";
import { createWorkService } from "@/src/modules/big-plan/server";
import { planForList, runForList, runForScreen, stagesForScreen } from "@/src/modules/execution-pool";
import { createPassportForScreens } from "@/src/modules/pm-room/server";
import { bigPlan, pipeline, planPart, stageThread } from "./fixtures/app-sdk";
import { wholePlugin } from "./support/whole-plugin";

const LONG = "A text for the agent. ".repeat(500);
const task = { nodeId: "K1", title: "Корзина", prompt: LONG, waveIndex: 0, ownsPaths: ["src/a.ts"], dependsOn: [], doneWhen: ["K1.1 it works: npm test"] };
const heavy = (more: Partial<HandoffPipelineRecord> = {}) => pipeline({ goal: LONG, ownerWords: LONG, waveTasks: [task], ...more });

describe("what a screen gets of a run", () => {
  it("is all of it but the texts for agents", () => {
    const shown = runForScreen(heavy());
    expect(shown.waveTasks[0]).toMatchObject({ nodeId: "K1", title: "Корзина", doneWhen: task.doneWhen });
    expect(shown.goal).toBe(LONG);
    expect(JSON.stringify(shown.waveTasks)).not.toContain("A text for the agent");
  });

  it("is a line in a list: what an open one still needs, and of an ended one its name and its end", () => {
    const open = runForList(heavy({ status: "awaiting_human", ownerNeed: "Blue or green?", ownerAnswers: [{ question: "a", answer: "b", stage: "fixer", answeredAt: 1 }] }));
    expect(open).toMatchObject({ ownerNeed: "Blue or green?", waveTasks: [{ nodeId: "K1", title: "Корзина" }], ownerAnswers: [{ answer: "b" }] });
    const ended = runForList(heavy({ status: "completed", completedAt: 5, pullRequest: { url: "https://github.com/a/b/pull/1", releasedAt: null } as never }));
    expect(ended).toMatchObject({ status: "completed", completedAt: 5, pullRequest: { releasedAt: null }, waveTasks: [] });
    for (const line of [open, ended]) expect(JSON.stringify(line).length).toBeLessThan(2_500);
  });

  it("holds the reports of its stages only where a card reads them: the latest checks", () => {
    const records = [stageThread("stage0_verify", "host", { summary: "old" }), stageThread("stage0_verify", "host", { summary: "tests: pass" }), stageThread("review_fanout", "code-critic", { summary: LONG, blockers: ["Blue is missing"] })];
    expect(stagesForScreen(records).map(({ summary, blockers }) => [summary, blockers])).toEqual([[null, []], ["tests: pass", []], [null, ["Blue is missing"]]]);
  });

  it("names the task of a part of a plan only to the one who has to do it", () => {
    const plan = planForList(bigPlan({ ownerWords: LONG, parts: [planPart("P1", { kind: "build", task: LONG }), planPart("P2", { kind: "owner", task: "Купите домен" })] }));
    expect(plan.parts.map(({ task: said }) => said)).toEqual([plan.parts[0]!.title, "Купите домен"]);
    expect(JSON.stringify(plan)).not.toContain("A text for the agent");
  });
});

describe("the answer for all work", () => {
  function service(over: Partial<Parameters<typeof createWorkService>[0]> = {}) {
    const store = { state: "1", runs: [heavy({ runId: "r1", status: "running" }), heavy({ runId: "r2", status: "completed", completedAt: 9 })] };
    const listRuns = vi.fn(({ status, waitsForRelease }: { status?: string; waitsForRelease?: true }) => (waitsForRelease ? [] : store.runs.filter((run) => run.status === status)));
    const warn = vi.fn();
    const work = createWorkService({ listRuns: listRuns as never, listPlans: () => [bigPlan({})], listProposals: () => [], stateOfStore: () => store.state, logger: { warn }, ...over });
    return { store, listRuns, work, warn };
  }

  it("is read once and then only told to be the same, until something is written", () => {
    const { store, listRuns, work } = service();
    const first = work.get({ projectId: "P" });
    expect(workGetOutputSchema.parse(first).work!.open.map(({ runId }) => runId)).toEqual(["r1"]);
    const reads = listRuns.mock.calls.length;
    expect(work.get({ projectId: "P", known: first.version })).toEqual({ version: first.version, work: null });
    expect(work.get({ projectId: "P" }).work).not.toBeNull();
    expect(listRuns.mock.calls.length).toBe(reads);
    // Something else was written: it is looked at again, and is still the same for the screen.
    store.state = "2";
    expect(work.get({ projectId: "P", known: first.version })).toEqual({ version: first.version, work: null });
    expect(listRuns.mock.calls.length).toBeGreaterThan(reads);
    store.state = "3";
    store.runs = [heavy({ runId: "r1", status: "paused" })];
    expect(work.get({ projectId: "P", known: first.version }).work!.open[0]!.status).toBe("paused");
    expect(work.get({ projectId: null, known: first.version }).work).not.toBeNull();
  });

  it("holds what could be read, says what could not, and reads that again next time", () => {
    const failing = { is: true };
    const { work, warn } = service({ listPlans: () => { if (failing.is) throw new Error("broken"); return []; } });
    expect(work.get({ projectId: "P" }).work).toMatchObject({ open: [{ runId: "r1" }], plans: [], unread: [{ what: "plans", why: "broken" }] });
    expect(warn).toHaveBeenCalledOnce();
    failing.is = false;
    expect(work.get({ projectId: "P" }).work!.unread).toEqual([]);
  });
});

describe("in the plugin as it is shipped", () => {
  let plugin: ReturnType<typeof wholePlugin> | undefined;
  afterEach(async () => { await plugin?.close(); plugin = undefined; });

  it("a screen hears of a write at once, whichever part of the plugin made it, and costs nothing while there is none", async () => {
    plugin = wholePlugin({ A: { projectId: "P", folder: "/work/P" } });
    const get = (known?: string) => plugin!.rpc<WorkGetOutput>("workGet", { projectId: "P", ...(known === undefined ? {} : { known }) });
    const empty = await get();
    expect(empty.work).toEqual({ open: [], finished: [], isCut: false, plans: [], proposals: [], unread: [] } satisfies Work);
    expect((await get(empty.version)).work).toBeNull();
    const db = plugin.bb.storage.database();
    const stored = { ...bigPlan({ planId: "shop-1", projectId: "P" }) };
    db.prepare("INSERT INTO big_plans (plan_id, project_id, status, created_at, plan_json) VALUES (?, ?, ?, ?, ?)").run("shop-1", "P", stored.status, 1, JSON.stringify(stored));
    const next = await get(empty.version);
    expect(next.work!.plans.map(({ planId }) => planId)).toEqual(["shop-1"]);
    expect((await get(next.version)).work).toBeNull();
  });
});

describe("an idea that was just saved", () => {
  it("is in the next answer for the screens, however short ago the project was read", async () => {
    const folder = mkdtempSync(join(tmpdir(), "go-"));
    const plugin = wholePlugin({ A: { projectId: "P", folder } });
    try {
      const passport = () => plugin.rpc<PmGetProjectPassportOutput>("pmGetProjectPassport", { projectId: "P", threadId: "A" });
      expect((await passport()).ideasCount).toBe(0);
      await plugin.rpc("pmSaveIdeaOrMilestone", { projectId: "P", threadId: "A", kind: "idea", title: "Оплата картой" });
      expect(await passport()).toMatchObject({ ideasCount: 1, ideas: [{ title: "Оплата картой" }] });
    } finally {
      await plugin.close();
      rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});

describe("the passport for the screens", () => {
  const passportOf = (productSummary: string, connected = true) => ({ connected, productSummary }) as PmGetProjectPassportOutput;
  const CHAT = { projectId: "P", threadId: "A" };
  function forScreens() {
    const clock = { now: 0 };
    const answers: (PmGetProjectPassportOutput | Error)[] = [];
    const read = vi.fn(async () => { const next = answers.shift()!; if (next instanceof Error) throw next; return next; });
    const tellScreens = vi.fn();
    return { clock, answers, read, tellScreens, passport: createPassportForScreens({ read, tellScreens, nowFn: () => clock.now }) };
  }
  const settled = () => new Promise((resolve) => setImmediate(resolve));

  it("is there at once the second time; the machine is asked behind it, and the screens hear only of news", async () => {
    const { clock, answers, read, tellScreens, passport } = forScreens();
    answers.push(passportOf("one"), passportOf("one"), passportOf("two"));
    expect((await passport.get(CHAT)).productSummary).toBe("one");
    expect((await passport.get({ threadId: "A", projectId: "P" })).productSummary).toBe("one");
    expect(read).toHaveBeenCalledTimes(1);
    clock.now = 10_000;
    expect((await passport.get(CHAT)).productSummary).toBe("one");
    await settled();
    expect([read.mock.calls.length, tellScreens.mock.calls.length]).toEqual([2, 0]);
    clock.now = 20_000;
    await passport.get(CHAT);
    await settled();
    expect(tellScreens.mock.calls).toEqual([[{ kind: "project-read-again", projectId: "P" }]]);
    expect((await passport.get(CHAT)).productSummary).toBe("two");
    expect(read).toHaveBeenCalledTimes(3);
  });

  it.each(["project-onboarded", "wiki-synced", "setup-step-changed", "project-card-changed"])("is read anew after %s, so nobody sees what they have just changed as it was", async (kind) => {
    const { answers, passport } = forScreens();
    answers.push(passportOf("before"), passportOf("after"));
    await passport.get(CHAT);
    passport.hear({ kind });
    expect((await passport.get(CHAT)).productSummary).toBe("after");
  });

  it("does not keep an answer that was begun before a change, nor one of a machine that was away", async () => {
    const { answers, read, passport } = forScreens();
    answers.push(passportOf("before"), passportOf("after"), passportOf("away", false), passportOf("back"));
    const early = passport.get(CHAT);
    passport.hear({ kind: "project-card-changed" });
    await early;
    expect((await passport.get(CHAT)).productSummary).toBe("after");
    const OTHER = { projectId: "Q" };
    expect((await passport.get(OTHER)).connected).toBe(false);
    expect((await passport.get(OTHER)).productSummary).toBe("back");
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("tells the screens of news also when something else has changed during the look behind it", async () => {
    const { clock, answers, tellScreens, passport } = forScreens();
    answers.push(passportOf("one"), passportOf("two"), passportOf("two"));
    await passport.get(CHAT);
    clock.now = 10_000;
    const shown = passport.get(CHAT);
    // The machine is being asked now.
    passport.hear({ type: "settings.updated", projectId: "Q" });
    await shown;
    await settled();
    expect(tellScreens).toHaveBeenCalledOnce();
    expect((await passport.get(CHAT)).productSummary).toBe("two");
  });

  it("does not keep the answer to a screen that went away before all of it was read", async () => {
    const { answers, read, passport } = forScreens();
    const gone = new AbortController();
    answers.push(passportOf("half"), passportOf("whole"));
    const cut = passport.get(CHAT, gone.signal);
    gone.abort();
    await cut;
    expect((await passport.get(CHAT)).productSummary).toBe("whole");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("is asked for anew by the next screen when the look behind it fails", async () => {
    const { clock, answers, passport } = forScreens();
    answers.push(passportOf("one"), new Error("offline"), passportOf("two"));
    await passport.get(CHAT);
    clock.now = 10_000;
    await passport.get(CHAT);
    await settled();
    expect((await passport.get(CHAT)).productSummary).toBe("two");
  });
});
