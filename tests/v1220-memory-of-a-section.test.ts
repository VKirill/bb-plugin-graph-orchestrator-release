import type { BbPluginApi } from "@get-bb/plugin-sdk";
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AutonomyLedgerSqliteRepoOptions, createAutonomyLedgerSqliteRepo, createHandoffSqliteRepo, HANDOFF_V160_MIGRATION_STATEMENTS,
  LEDGER_BY_SECTION_MIGRATION_STATEMENTS,
} from "@/src/modules/execution-pool/server";
import { driverWithAgents } from "./fixtures/driver";
import { sectionAt, wholeProject } from "./fixtures/sections";
import { wholePlugin } from "./support/whole-plugin";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
function temp(): string {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "go-")));
  cleanups.push(() => rm(folder, { recursive: true, force: true, maxRetries: 5 }));
  return folder;
}
const [cakes, tents] = [sectionAt("/work/cakes"), sectionAt("/work/tents")];

type RunsBySection = ReturnType<NonNullable<AutonomyLedgerSqliteRepoOptions["runsBySection"]>>;

/** A ledger as the hub has it after the update, with what the version before had written. */
function ledger(options: { findings?: [string, string][]; streak?: number; runs?: Partial<RunsBySection> } = {}) {
  const db = new Database(":memory:");
  cleanups.push(() => db.close());
  // Two of the earlier statements are for the table of the runs.
  for (const statement of HANDOFF_V160_MIGRATION_STATEMENTS.filter((text) => !text.startsWith("ALTER"))) db.exec(statement);
  for (const [text, runId] of options.findings ?? []) {
    db.prepare("INSERT INTO finding_decisions VALUES ('P', ?, 'accepted_risk', ?, ?, 5, NULL)").run("id of " + text, text, "taken as it is in run " + runId);
  }
  if (options.streak !== undefined) db.prepare("INSERT INTO autonomy_track_record VALUES ('P', 'backend', 'low', ?, ?, 0, 0, 'clean_pass', 100)").run(options.streak, options.streak);
  for (const statement of LEDGER_BY_SECTION_MIGRATION_STATEMENTS) db.exec(statement);
  let now = 1000;
  return createAutonomyLedgerSqliteRepo({ storage: { database: () => db } } as unknown as BbPluginApi, {
    nowFn: () => (now += 1), runsBySection: () => ({ elsewhere: [], firstEndedHereAt: null, ...options.runs }),
  });
}

describe("findings the owner took as they are", () => {
  const accept = (repo: ReturnType<typeof ledger>, section: typeof cakes, blockerText: string) =>
    repo.recordFindingDecision({ section, blockerText, disposition: "accepted_risk" });
  const texts = (repo: ReturnType<typeof ledger>, section: Parameters<typeof repo.listAcceptedFindings>[0]) => repo.listAcceptedFindings(section).map(({ text }) => text);

  it("count in the section they were taken in and in no other one of the project", () => {
    const repo = ledger();
    accept(repo, cakes, "src/a.ts:1 the colour");
    accept(repo, tents, "src/a.ts:1 the colour");
    accept(repo, tents, "src/b.ts:9 the size");
    expect(texts(repo, cakes)).toEqual(["src/a.ts:1 the colour"]);
    expect(texts(repo, tents)).toHaveLength(2);
    // The list the owner's agent reads by project names all of them, each with a number of its own.
    expect(repo.listAcceptedFindings(wholeProject()).map(({ number }) => number).sort()).toEqual(["A1", "A2", "A3"]);
    expect(repo.forgetAcceptedFinding("P", "A1")).toBe(true);
    expect(texts(repo, cakes)).toEqual([]);
    expect(texts(repo, tents)).toHaveLength(2);
  });

  it("of the time before are traced by the run that names them; what leads nowhere counts in the whole project", () => {
    const repo = ledger({ findings: [["from the tents", "run-tents"], ["from here", "run-cakes"], ["from a run nobody knows", "run-gone"]], runs: { elsewhere: ["run-tents"] } });
    expect(repo.listAcceptedFindings(cakes).map(({ number, text }) => [number, text])).toEqual([["A3", "from a run nobody knows"], ["A2", "from here"]]);
    // A new decision never takes the number of an old one.
    accept(repo, cakes, "src/c.ts:2 something new");
    expect(repo.listAcceptedFindings(cakes)[0]!.number).toBe("A4");
  });

  it("follow the section's own decision when there is an earlier one for the whole project", () => {
    const repo = ledger();
    repo.recordFindingDecision({ section: wholeProject(), blockerText: "src/a.ts:1 the colour", disposition: "accepted_risk" });
    accept(repo, cakes, "src/a.ts:1 the colour");
    expect(repo.listAcceptedFindings(cakes).map(({ number }) => number)).toEqual(["A2"]);
    repo.forgetAcceptedFinding("P", "A2");
    expect(repo.listAcceptedFindings(cakes)).toEqual([]);
    expect(repo.listAcceptedFindings(tents).map(({ number }) => number)).toEqual(["A1"]);
  });
});

describe("trust", () => {
  const streakIn = (repo: ReturnType<typeof ledger>, section: Parameters<typeof repo.getTrackRecord>[0]) => repo.getTrackRecord(section, "backend", "low")?.cleanStreak ?? null;
  const pass = (repo: ReturnType<typeof ledger>, section: typeof cakes) => repo.recordRunOutcome({ section, workType: "backend", riskTier: "low", outcome: "clean_pass" });

  it("is earned and lost by each section for itself", () => {
    const repo = ledger();
    pass(repo, cakes);
    pass(repo, cakes);
    repo.recordRunOutcome({ section: tents, workType: "backend", riskTier: "low", outcome: "failed" });
    expect([streakIn(repo, cakes), streakIn(repo, tents), streakIn(repo, sectionAt("/work/bread"))]).toEqual([2, 0, null]);
  });

  it.each([
    ["the only section that ever had runs reads it and goes on from there", { elsewhere: [], firstEndedHereAt: 50 }, 7, 8],
    ["nobody could trace the runs of that time", {}, 7, 8],
    ["one of several sections that had a part in it reads it until it has its own, which begins anew", { elsewhere: ["run-tents"], firstEndedHereAt: 50 }, 7, 1],
    ["a section whose first run ended later had no part in it", { elsewhere: ["run-tents"], firstEndedHereAt: 500 }, null, 1],
    ["a section without a run had no part in it", { elsewhere: ["run-tents"] }, null, 1],
  ])("of the time before: %s", (_name, runs, before, after) => {
    const repo = ledger({ streak: 7, runs });
    expect(streakIn(repo, cakes)).toBe(before);
    pass(repo, cakes);
    expect(streakIn(repo, cakes)).toBe(after);
    expect(streakIn(repo, wholeProject())).toBe(7);
  });
});

describe("runs from before v1.22.0", () => {
  it("are traced when the next run starts, and what cannot be traced belongs to nobody else", async () => {
    const locateSections = vi.fn(async (_hostId: string, folders: readonly string[]) =>
      folders.map((folder) => (folder === "/gone" ? null : { folder: folder.replace("/copies/tents", "/work/tents"), top: "/work" })));
    const env = driverWithAgents({ locateSections });
    cleanups.push(env.close);
    const old = (runId: string, workspaceRoot: string, more: object = {}) => env.repo.createPipeline({
      runId, projectId: "proj", environmentId: null, workspaceRoot, hostId: "host", parentThreadId: null, routeKind: "fix", title: runId, goal: "Do it.",
      qualityLoopMode: "blockers-only", maxFixRounds: 1, autoEscalateFailures: 1, maxParallelWorkers: 1, pilotFirstRequired: false, allowGreenAutoAdvance: true,
      stage: "wave_exec", waveTasks: [], ...more,
    });
    old("run-cakes", "/runs/1", { runWorkspace: { mode: "own", sourcePath: "/work/cakes" } });
    old("run-tents", "/copies/tents");
    old("run-tents-too", "/work/tents");
    old("run-gone", "/gone");
    old("run-laptop", "/work/cakes", { hostId: "laptop" });

    await env.start({ workspaceRoot: "/work/cakes" });
    expect(locateSections.mock.calls).toEqual([["host", ["/work/cakes", "/copies/tents", "/work/tents", "/gone"]]]);
    expect(env.repo.getPipelineByRunId("run-tents")!.section).toEqual({ folder: "/work/tents", top: "/work" });
    expect(env.repo.getPipelineByRunId("run-gone")!.section).toBeNull();
    const seenFrom = (folder: string) => env.repo.runsBySection(sectionAt(folder, "proj")).elsewhere;
    expect(seenFrom("/work/cakes")).toEqual(["run-tents", "run-tents-too", "run-laptop"]);
    expect(seenFrom("/work/tents/")).toEqual(["run-cakes", "run-laptop", "run-invented"]);
    expect(env.repo.runsBySection(wholeProject("proj"))).toEqual({ elsewhere: [], firstEndedHereAt: null });
  });

  it("of another machine are elsewhere before that machine is ever asked: no trust and no decision comes from there", () => {
    const env = driverWithAgents();
    cleanups.push(env.close);
    const old = (runId: string, hostId: string | null) => env.repo.createPipeline({
      runId, projectId: "proj", environmentId: null, workspaceRoot: "/work/cakes", hostId, parentThreadId: null, routeKind: "fix", title: runId, goal: "Do it.",
      qualityLoopMode: "blockers-only", maxFixRounds: 1, autoEscalateFailures: 1, maxParallelWorkers: 1, pilotFirstRequired: false, allowGreenAutoAdvance: true, stage: "wave_exec", waveTasks: [],
    });
    const repo = createAutonomyLedgerSqliteRepo({} as never, { db: env.db, runsBySection: (section) => env.repo.runsBySection(section) });
    for (let run = 0; run < 5; run += 1) repo.recordRunOutcome({ section: wholeProject("proj"), workType: "backend", riskTier: "low", outcome: "clean_pass" });
    repo.recordFindingDecision({ section: wholeProject("proj"), blockerText: "src/a.ts:1 the colour", disposition: "accepted_risk", reason: "taken as it is in run run-laptop" });
    const cakes = sectionAt("/work/cakes", "proj");
    const known = () => [repo.getTrackRecord(cakes, "backend", "low")?.cleanStreak ?? null, repo.listAcceptedFindings(cakes).length];

    // One of this machine, and one that names none, may have worked here.
    old("run-here", "host");
    old("run-nowhere", null);
    expect(known()).toEqual([5, 1]);
    old("run-laptop", "laptop");
    expect(env.repo.runsBySection(cakes).elsewhere).toEqual(["run-laptop"]);
    expect(known()).toEqual([null, 0]);
    expect(repo.recordRunOutcome({ section: cakes, workType: "backend", riskTier: "low", outcome: "clean_pass" }).cleanStreak).toBe(1);
  });
});

it("a run and a chat of one repository read nothing of what happened in another one of the same project", async () => {
  const [cakesFolder, tentsFolder] = [temp(), temp()];
  for (const folder of [cakesFolder, tentsFolder]) { mkdirSync(join(folder, "src")); writeFileSync(join(folder, "src", "a.ts"), "export const a = 1;\n"); }
  const plugin = wholePlugin({ cakes: { projectId: "P", folder: cakesFolder }, tents: { projectId: "P", folder: tentsFolder } });
  cleanups.push(plugin.close);
  // A run of the version before: only its folder tells where it worked.
  createHandoffSqliteRepo(plugin.bb).createPipeline({
    runId: "run-old", projectId: "P", environmentId: null, workspaceRoot: tentsFolder, hostId: "host", parentThreadId: null, routeKind: "fix", title: "Old", goal: "Do it.",
    qualityLoopMode: "blockers-only", maxFixRounds: 1, autoEscalateFailures: 1, maxParallelWorkers: 1, pilotFirstRequired: false, allowGreenAutoAdvance: true, stage: "wave_exec", waveTasks: [],
  });
  const learned = (runId: string, rule: string) => plugin.rpc("memoryRecordEpisode", {
    projectId: "P", runId, routeKind: "fix", outcome: "pass", stackTags: ["fix"], taskArchetype: "backend", failureSignature: "Tents tear", summary: "Tents were repaired.", deadEnds: [rule], rawTracePtr: "handoff://" + runId,
  });
  await learned("run-old", "Never sew tents twice.");
  await learned("run-of-nobody", "Always measure first.");

  const start = async (chat: string) => {
    const before = plugin.prompts.length;
    const answer = await plugin.rpc<{ ok: boolean; message?: string }>("handoffStartPipeline", {
      runId: "run-" + chat, projectId: "P", routeKind: "research", workType: "research-docs", title: "Look", goal: "Look at src/a.ts.", parentThreadId: chat,
    });
    expect(answer).toMatchObject({ ok: true });
    return plugin.prompts.slice(before).join("\n");
  };
  const inCakes = await start("cakes");
  expect(inCakes).toContain("Always measure first.");
  expect(inCakes).not.toContain("Never sew tents twice.");
  expect(await start("tents")).toContain("Never sew tents twice.");

  const found = async (chat: string, projectId = "P") => {
    const { episodes } = await plugin.tool("graph_orchestrator_memory_search", { projectId, query: "tents" }, chat);
    return (episodes as { runId: string }[]).map(({ runId }) => runId).sort();
  };
  expect(await found("cakes")).toEqual(["run-of-nobody"]);
  expect(await found("tents")).toEqual(["run-of-nobody", "run-old"]);
  // While nobody can say which section the chat is in, its whole project is read rather than nothing.
  plugin.state.isAway = true;
  expect(await found("cakes")).toEqual(["run-of-nobody", "run-old"]);
});
