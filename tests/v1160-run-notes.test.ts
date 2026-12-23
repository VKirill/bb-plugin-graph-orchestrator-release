import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import type { HandoffWaveTask } from "@/src/contracts/handoff-schemas";
import { stageResultInputSchema, WHOLE_CHANGE, type StageResultInput } from "@/src/contracts/stage-result-schemas";
import { collectRunNotes, type RunWithReviews } from "../src/modules/execution-pool/models/run-notes";
import {
  createHandoffDriverService,
  createHandoffSqliteRepo,
  registerHandoffCli,
  type HandoffCliDeps,
} from "@/src/modules/execution-pool/server";
import { complete } from "./fixtures/forms";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const task = (nodeId: string): HandoffWaveTask => ({
  nodeId, title: "Result " + nodeId, prompt: "Do " + nodeId, waveIndex: 0, ownsPaths: ["src/" + nodeId + ".ts"], dependsOn: [],
  doneWhen: [nodeId + ".1 It works"],
});
const noted = (problem: string, extra: object = {}) => ({ problem, scenario: "rarely", effect: "rare_case", ...extra });
const form = (...findings: object[]) =>
  stageResultInputSchema.parse({ status: findings.length > 0 ? "fail" : "pass", summary: "read", findings });
const runOf = (runId: string, createdAt: number, forms: RunWithReviews["forms"], extra: object = {}): RunWithReviews => ({
  pipeline: { runId, createdAt, completedAt: createdAt, waveTasks: [task("K1"), task("K2")], setAside: [], ...extra }, forms,
});

describe("collectRunNotes", () => {
  it("lists noted findings with their files, newest run first, each text once", () => {
    const notes = collectRunNotes([
      runOf("old", 1, [form(noted("repeated"), noted("old only", { task: WHOLE_CHANGE }))]),
      runOf("new", 2, [
        form(noted("repeated", { task: "K2", number: "F1" }), { ...noted("holds"), effect: "data_loss" }),
        form(noted("repeated", { task: "K2" }), { ...noted("outside"), effect: "outside_change" }),
      ]),
    ]);
    const both = ["src/K1.ts", "src/K2.ts"];
    expect(notes).toEqual([
      { runId: "new", text: "repeated — rarely", files: ["src/K2.ts"] },
      { runId: "new", text: "outside — rarely", files: both },
      { runId: "old", text: "old only — rarely", files: both },
    ]);
  });

  it("puts the run that finished last first, not the one that started last", () => {
    const notes = collectRunNotes([
      runOf("long", 1, [form(noted("repeated"))], { completedAt: 9 }),
      runOf("short", 2, [form(noted("repeated"), noted("short only"))], { completedAt: 3 }),
    ]);
    expect(notes.map(({ runId, text }) => runId + " " + text)).toEqual(["long repeated — rarely", "short short only — rarely"]);
  });

  it("finds the files of a task that was set aside", () => {
    const [note] = collectRunNotes([runOf("r", 1, [form(noted("a", { task: "K2" }))], {
      waveTasks: [task("K1")], setAside: [{ tasks: [task("K2")], stuck: ["K2"], findings: [], branchName: null, files: [] }],
    })]);
    expect(note?.files).toEqual(["src/K2.ts"]);
  });
});

function start() {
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
  async function begin(runId: string, projectId = "proj-invented") {
    await driver.startPipeline({ runId, projectId, routeKind: "fix", title: "Fix", goal: "Fix src/a.ts." });
    await handIn({ status: "pass", summary: "done", blockers: [] });
  }
  async function finishedRun(runId: string, problem: string, projectId?: string) {
    await begin(runId, projectId);
    await handIn({ status: "fail", summary: "one rare case", findings: [{ problem, scenario: "rarely", effect: "rare_case" }] });
    expect(repo.getPipelineByRunId(runId)?.status).toBe("completed");
  }
  return { driver, repo, begin, finishedRun };
}

async function noteCommand(driver: unknown, ...flags: string[]) {
  let registration: { run(argv: string[], ctx: object): Promise<{ exitCode: number; stdout?: string }> } | undefined;
  registerHandoffCli(
    { cli: { register: (candidate: typeof registration) => { registration = candidate; } } } as unknown as BbPluginApi,
    { handoffDriverService: driver, coreBridgeService: { beginOperation: () => () => undefined } } as unknown as HandoffCliDeps,
  );
  const result = await registration!.run(["noted", ...flags], {});
  expect(result.exitCode).toBe(0);
  return result.stdout ?? "";
}

describe("notes of earlier runs", () => {
  it("are read from the review forms of the last finished runs of the project", async () => {
    const env = start();
    await env.finishedRun("run-1", "first");
    await env.finishedRun("run-2", "second");
    await env.finishedRun("run-3", "elsewhere", "proj-other");
    await env.begin("run-4"); // still under review: not finished, so it does not count towards the limit

    const texts = (input: { projectId?: string; limit: number }) => env.driver.listRunNotes(input).map(({ text }) => text);
    expect(texts({ projectId: "proj-invented", limit: 20 })).toEqual(["second — rarely", "first — rarely"]);
    expect(texts({ projectId: "proj-invented", limit: 1 })).toEqual(["second — rarely"]);
    expect(texts({ limit: 20 })).toEqual(["elsewhere — rarely", "second — rarely", "first — rarely"]);

    // A run that failed is finished too. The older one ends again, so it is now the last finished.
    env.repo.updatePipelineState({ pipelineId: env.repo.getPipelineByRunId("run-1")!.pipelineId, stage: "failed", status: "failed" });
    expect(texts({ projectId: "proj-invented", limit: 1 })).toEqual(["first — rarely"]);
    expect(texts({ projectId: "proj-invented", limit: 20 })).toEqual(["first — rarely", "second — rarely"]);
  });

  it("are printed by `noted`, which says when there are none", async () => {
    const env = start();
    expect(await noteCommand(env.driver)).toBe("No notes from earlier reviews.\n");
    await env.finishedRun("run-1", "src/a.ts:9\na tab");
    await env.finishedRun("run-2", "second", "proj-other");

    const text = await noteCommand(env.driver, "--project", "proj-invented");
    expect(text).toMatch(/^run-1 \| .+ \| src\/a\.ts:9 a tab — rarely\n$/);
    expect(JSON.parse(await noteCommand(env.driver, "--limit", "1", "--json"))).toMatchObject({
      notes: [{ runId: "run-2", text: "second — rarely" }],
    });
  });
});
