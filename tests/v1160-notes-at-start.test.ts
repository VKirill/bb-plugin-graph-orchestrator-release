import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { handoffTaskCardSchema } from "@/src/contracts/handoff-schemas";
import type { StageResultInput } from "@/src/contracts/stage-result-schemas";
import { notesOnFiles, type RunNote } from "../src/modules/execution-pool/models/run-notes";
import { createHandoffDriverService, createHandoffSqliteRepo } from "@/src/modules/execution-pool/server";
import { complete } from "./fixtures/forms";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

describe("notesOnFiles", () => {
  it("keeps the notes whose files overlap the owned paths", () => {
    const note = (runId: string, ...files: string[]): RunNote => ({ runId, text: runId, files });
    const notes = [note("same", "src/a.ts"), note("other", "src/b.ts"), note("inside", "src/lib/c.ts"), note("none")];
    expect(notesOnFiles(notes, ["./SRC/a.ts", "src/lib/**"]).map(({ runId }) => runId)).toEqual(["same", "inside"]);
    expect(notesOnFiles(notes, [])).toEqual([]);
  });
});

function setup() {
  const db = new Database(":memory:");
  cleanups.push(() => db.close());
  let clock = 1_000;
  const nowFn = () => (clock += 1);
  const repo = createHandoffSqliteRepo({
    storage: {
      database: () => db,
      migrate: (target: Database.Database, statements: readonly string[]) => { for (const sql of statements) target.exec(sql); },
    },
  } as unknown as BbPluginApi, { nowFn });
  repo.migrate();
  let chats = 0;
  const driver = createHandoffDriverService({
    handoffRepo: repo,
    nowFn,
    executionPoolService: {
      spawnRoleThread: async ({ role }) => ({
        ok: true, role, threadId: "thr-" + String(++chats), reused: false, policyEnforcement: "stock-advisory", via: "stock-sqlite-key",
      }),
    },
    coreBridgeService: {
      notifyThread: async () => ({ delivered: true, via: "vk-system-notice" }), publishRealtime: () => undefined,
    } as never,
    runStage0Check: async () => ({ ok: true, summary: "STAGE0 check=npm test exit=0", blockers: [] }),
    getSettings: () => ({ slopFreeZones: [], coderFixAttempts: 1, fixerEscalationAttempts: 1 }),
  });
  async function handIn(value: StageResultInput) {
    const threadId = "thr-" + String(chats);
    expect(driver.submitStageResult(threadId, complete(repo, threadId, value))).toMatchObject({ ok: true });
    await driver.handleThreadIdle({ threadId, lastAssistantText: "Handed in." });
  }
  const startWithCard = (runId: string, file: string, projectId = "proj-invented", workspaceRoot = "/work/cakes") => driver.startPipeline({
    runId, projectId, workspaceRoot, hostId: "host", routeKind: "fix", title: "Fix", goal: "Fix it.",
    cards: [handoffTaskCardSchema.parse({ id: "K1", result: "It is fixed.", doneWhen: [{ text: "It works" }], files: [file] })],
  });
  async function finishedRun(runId: string, problems: string[], file = "src/a.ts", projectId?: string, workspaceRoot?: string) {
    expect(await startWithCard(runId, file, projectId, workspaceRoot)).toMatchObject({ ok: true });
    await handIn({ status: "pass", summary: "done", blockers: [] });
    await handIn({
      status: "fail", summary: "rare cases",
      findings: problems.map((problem) => ({ problem, scenario: "rarely", effect: "rare_case" as const })),
    });
    expect(repo.getPipelineByRunId(runId)?.status).toBe("completed");
  }
  return { driver, repo, startWithCard, finishedRun };
}

/** The part of the answer to a start that speaks of earlier notes, as lines. */
function noteLines(answer: { message?: string }): string[] {
  const message = answer.message ?? "";
  const at = message.indexOf("Earlier reviews noted");
  return at < 0 ? [] : message.slice(at).split("\n");
}

describe("the answer to a start with cards", () => {
  it("lists at most 5 notes of this project on the same files, short, and counts the rest", async () => {
    const env = setup();
    await env.finishedRun("run-old", ["one", "two", "three"]);
    await env.finishedRun("run-long", ["long\n" + "x".repeat(400), "four", "five", "six"]);
    await env.finishedRun("run-elsewhere", ["other file"], "src/b.ts");
    await env.finishedRun("run-foreign", ["other project"], "src/a.ts", "proj-other");

    const lines = noteLines(await env.startWithCard("run-new", "src/a.ts"));
    expect(lines).toHaveLength(7);
    expect(lines[1]).toMatch(/^- run-long: long x+…$/);
    expect(lines[1]).toHaveLength(200);
    expect(lines.slice(2, 6)).toEqual([
      "- run-long: four — rarely", "- run-long: five — rarely", "- run-long: six — rarely", "- run-old: one — rarely",
    ]);
    expect(lines[6]).toBe("And 2 more.");
  });

  it("names no notes of another section of the project, and those do not use up its 20 runs", async () => {
    const env = setup();
    await env.finishedRun("run-cakes", ["about cakes"]);
    for (let index = 0; index < 20; index += 1) await env.finishedRun("run-tents-" + String(index), ["about tents " + String(index)], "src/a.ts", "proj-invented", "/work/tents");
    expect(noteLines(await env.startWithCard("run-new", "src/a.ts"))).toEqual(["Earlier reviews noted on these files:", "- run-cakes: about cakes — rarely"]);
  });

  it("reads only the last 20 finished runs", async () => {
    const env = setup();
    await env.finishedRun("run-first", ["the oldest"]);
    for (let index = 1; index < 20; index += 1) await env.finishedRun("run-" + String(index), ["other"], "src/b.ts");
    expect(noteLines(await env.startWithCard("run-a", "src/a.ts"))).toEqual([
      "Earlier reviews noted on these files:", "- run-first: the oldest — rarely",
    ]);
    await env.finishedRun("run-20", ["other"], "src/b.ts");
    expect(noteLines(await env.startWithCard("run-b", "src/a.ts"))).toEqual([]);
  });

  it("is as before without such notes, without cards, or when reading them fails", async () => {
    const plain = await setup().startWithCard("run-new", "src/a.ts");
    expect(plain.message).toMatch(/^Stages: /);
    expect(plain.message).not.toContain("Earlier reviews");

    const env = setup();
    await env.finishedRun("run-old", ["one"]);
    expect((await env.startWithCard("run-unrelated", "src/b.ts")).message).toBe(plain.message);

    const withoutCards = await env.driver.startPipeline({
      runId: "run-no-cards", projectId: "proj-invented", routeKind: "fix", title: "Fix", goal: "Fix src/a.ts.",
    });
    expect(withoutCards).toMatchObject({ ok: true });
    expect(withoutCards.message).not.toContain("Earlier reviews");

    env.repo.listLastFinishedRuns = () => { throw new Error("the database is busy"); };
    const unreadable = await env.startWithCard("run-broken", "src/a.ts");
    expect(unreadable).toMatchObject({ ok: true, reasonCode: "started" });
    expect(unreadable.message).toBe(plain.message);
  });
});
