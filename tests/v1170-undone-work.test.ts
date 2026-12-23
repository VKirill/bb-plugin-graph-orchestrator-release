import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import type { HandoffStartPipelineCallInput } from "@/src/contracts/handoff-schemas";
import { evaluateAutonomyTrackRecord } from "@/src/modules/execution-pool";
import {
  createAutonomyLedgerSqliteRepo, createHandoffDriverService, createHandoffSqliteRepo,
} from "@/src/modules/execution-pool/server";
import { findRevertedRunsOnHost } from "@/src/modules/execution-pool/server/host";
import { repositoryWith } from "./support/projects";
import { copyReady } from "./support/ready-copy";
import { sectionAt } from "./fixtures/sections";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function project() {
  const root = mkdtempSync(join(tmpdir(), "go-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const git = (...args: string[]): string => execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_AUTHOR_NAME: "A", GIT_AUTHOR_EMAIL: "a@invalid", GIT_COMMITTER_NAME: "A", GIT_COMMITTER_EMAIL: "a@invalid" },
  }).trim();
  copyReady(root, repositoryWith, { "start.txt": "start" });
  const commit = (file: string, message: string): string => {
    writeFileSync(join(root, file), message);
    git("add", "-A");
    git("commit", "-q", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const deliver = (runId: string): string => commit(runId + ".txt", `feat: ${runId}\n\nGraph-Orchestrator-Run: ${runId}`);
  const undo = (sha: string, ...extra: string[]): string => {
    git("revert", "--no-edit", ...extra, sha);
    return git("rev-parse", "HEAD");
  };
  const undoneRuns = async (): Promise<string[]> => {
    const found = await findRevertedRunsOnHost({ workspacePath: root });
    expect(found.error).toBeNull();
    return found.runs.map(({ runId }) => runId).sort();
  };
  return { root, git, commit, deliver, undo, undoneRuns };
}

describe("git tells which runs were undone", () => {
  it("names the run whose commit was reverted and the commit that did it", async () => {
    const { root, commit, deliver, undo } = project();
    const first = deliver("run-one");
    deliver("run-two");
    undo(commit("own.txt", "a commit of the owner"));
    const revert = undo(first);
    const { runs } = await findRevertedRunsOnHost({ workspacePath: root });
    expect(runs).toEqual([{ runId: "run-one", commit: revert, message: expect.stringContaining("This reverts commit " + first) as string }]);
  });

  it("does not count a revert that was taken back, and counts one that was made again", async () => {
    const { deliver, undo, undoneRuns } = project();
    const revert = undo(deliver("run-one"));
    const back = undo(revert);
    expect(await undoneRuns()).toEqual([]);
    undo(back);
    expect(await undoneRuns()).toEqual(["run-one"]);
  });

  it("finds the runs inside a reverted merge", async () => {
    const { git, commit, deliver, undo, undoneRuns } = project();
    git("switch", "-q", "-c", "feat/work");
    deliver("run-one");
    deliver("run-two");
    git("switch", "-q", "main");
    commit("meanwhile.txt", "meanwhile");
    git("merge", "-q", "--no-ff", "-m", "Merge the work", "feat/work");
    undo(git("rev-parse", "HEAD"), "-m", "1");
    expect(await undoneRuns()).toEqual(["run-one", "run-two"]);
  });

  it("does not count a revert whose merge was taken back", async () => {
    const { git, commit, deliver, undo, undoneRuns } = project();
    const delivered = deliver("run-one");
    git("switch", "-q", "-c", "fix/rollback");
    undo(delivered);
    git("switch", "-q", "main");
    commit("meanwhile.txt", "meanwhile");
    git("merge", "-q", "--no-ff", "-m", "Merge the rollback", "fix/rollback");
    expect(await undoneRuns()).toEqual(["run-one"]);
    undo(git("rev-parse", "HEAD"), "-m", "1");
    expect(await undoneRuns()).toEqual([]);
  });

  it("asks git which side of a merge stayed", async () => {
    const { git, deliver, undo, undoneRuns } = project();
    git("switch", "-q", "-c", "feat/work");
    deliver("run-stays");
    git("switch", "-q", "main");
    deliver("run-goes");
    git("merge", "-q", "--no-ff", "-m", "Merge the work", "feat/work");
    undo(git("rev-parse", "HEAD"), "-m", "2");
    expect(await undoneRuns()).toEqual(["run-goes"]);
  });

  it("finds a run at the border of a shallow copy", async () => {
    const { root, commit, deliver, undo } = project();
    commit("before.txt", "before");
    undo(deliver("run-one"));
    const copy = mkdtempSync(join(tmpdir(), "go-"));
    cleanups.push(() => rmSync(copy, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    execFileSync("git", ["clone", "-q", "--depth=2", pathToFileURL(root).href, "."], { cwd: copy, stdio: "ignore" });
    expect((await findRevertedRunsOnHost({ workspacePath: copy })).runs.map(({ runId }) => runId)).toEqual(["run-one"]);
  });

  it("finds nothing in a new project and says when a folder is not one", async () => {
    const empty = mkdtempSync(join(tmpdir(), "go-"));
    cleanups.push(() => rmSync(empty, { recursive: true, force: true }));
    expect(await findRevertedRunsOnHost({ workspacePath: empty })).toEqual({ ok: true, error: null, runs: [] });
    expect(await findRevertedRunsOnHost({ workspacePath: join(empty, "gone") })).toMatchObject({ ok: false, runs: [] });
  });
});

describe("work that was undone costs trust, but not for ever", () => {
  const low = (cleanStreak: number, totalReverts: number) =>
    evaluateAutonomyTrackRecord({ riskTier: "low", cleanStreak, totalClean: 20, totalFailures: 0, totalReverts }).autoMergeEligible;

  it("asks for a longer streak after a revert", () => {
    expect([low(3, 0), low(5, 1), low(6, 1), low(8, 2), low(9, 2)]).toEqual([true, false, true, false, true]);
    expect([low(11, 50), low(12, 50)]).toEqual([false, true]);
  });

  it("counts a revert once, when the next run starts", async () => {
    const db = new Database(":memory:");
    cleanups.push(() => db.close());
    const bb = {
      storage: {
        database: () => db,
        migrate: (target: Database.Database, statements: readonly string[]) => {
          for (const statement of statements) target.exec(statement);
        },
      },
    } as unknown as BbPluginApi;
    const handoffRepo = createHandoffSqliteRepo(bb, { db });
    handoffRepo.migrate();
    const ledger = createAutonomyLedgerSqliteRepo(bb, { db });
    const reverted: Array<{ runId: string; commit: string; message: string }> = [];
    const driver = createHandoffDriverService({
      handoffRepo,
      executionPoolService: {} as never,
      coreBridgeService: {} as never,
      autonomyLedgerRepo: ledger,
      findRevertedRuns: () => Promise.resolve(reverted),
    });
    const start = (runId: string, projectId = "proj") => driver.startPipeline({
      runId, projectId, routeKind: "fix", title: runId, goal: "Do it.", workspaceRoot: "/work/project", hostId: "host",
    } as HandoffStartPipelineCallInput).catch(() => null);
    await start("run-one");
    const runRecord = handoffRepo.getPipelineByRunId("run-one")!;
    const revertsOf = () => ledger.getTrackRecord(sectionAt("/work/project", "proj"), runRecord.workType ?? "backend", runRecord.riskTier ?? "low")?.totalReverts ?? 0;
    expect([runRecord.revert, revertsOf()]).toEqual([null, 0]);

    const undone = { commit: "a".repeat(40), message: "Revert run-one" };
    reverted.push({ runId: "run-one", ...undone }, { runId: "run-of-another-hub", ...undone });
    // A copy of the project has the same history. What is undone there still stands here.
    await start("run-in-the-copy", "proj-copy");
    expect([handoffRepo.getPipelineByRunId("run-one")?.revert, revertsOf()]).toEqual([null, 0]);
    await start("run-two");
    await start("run-three");
    expect(revertsOf()).toBe(1);
    expect(handoffRepo.getPipelineByRunId("run-one")?.revert).toEqual(undone);
  });
});
