import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handoffPipelineRecordSchema } from "@/src/contracts/handoff-schemas";
import { createRunWorkspaceService } from "@/src/modules/execution-pool/server";
import {
  createRunWorkspaceOnHost, openReadingCopyOnHost, removeRunWorkspaceOnHost, writeReviewChangeOnHost,
} from "@/src/modules/execution-pool/server/host";

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true, maxRetries: 5 })));
});
const temp = (name: string): string => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "go-" + name + "-")));
  folders.push(folder);
  return folder;
};
const gitIn = (root: string) => (...args: string[]): string => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString();
const write = (root: string, file: string, content: string): void => {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
};

/** A run with its own copy of a project, in which a coder has changed something. `folder` is the project inside the repository. */
async function changedRun(folder = "") {
  const root = temp("project");
  const git = gitIn(root);
  git("init", "-q", "-b", "main");
  git("config", "user.email", "invented@example.invalid");
  git("config", "user.name", "Invented");
  git("config", "core.autocrlf", "false");
  write(root, join(folder, ".gitignore"), "dist/\n");
  write(root, join(folder, "src/a.txt"), "one\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  const copy = await createRunWorkspaceOnHost(
    { sourcePath: join(root, folder), slug: "run-one", branchName: "feat/run-one", uncommittedChanges: "leave", taskText: "The request." },
    { worktreesRoot: temp("trees") },
  );
  const own = copy.workspacePath!;
  const change = async (round: string) => (await writeReviewChangeOnHost({ workspacePath: own, baseCommit: copy.baseCommit!, round })).change!;
  write(own, "src/a.txt", "changed\n");
  write(own, "src/new.txt", "new\n");
  return { root, git, copy, own, change };
}

describe("the folder reviewers read in", () => {
  it.each(["", "apps/web"])("holds the checked files, the change and the request, also for a project in the folder '%s'", async (folder) => {
    const { copy, own, change } = await changedRun(folder);
    const { tree, patchPath } = await change("r0");
    // What comes after the checks is not under review.
    write(own, "src/late.txt", "late\n");
    const reading = await openReadingCopyOnHost({ workspacePath: own, tree });
    expect(reading).toMatchObject({ ok: true, error: null, worktreePath: copy.worktreePath + "-reading" });
    const place = reading.workspacePath!;
    expect(readFileSync(join(place, "src/a.txt"), "utf8")).toBe("changed\n");
    expect(existsSync(join(place, "src/new.txt"))).toBe(true);
    expect(existsSync(join(place, "src/late.txt"))).toBe(false);
    expect(readFileSync(join(place, patchPath), "utf8")).toContain("+changed");
    expect(readFileSync(join(place, ".graph-orchestrator/task.txt"), "utf8")).toBe("The request.");
  });

  it("takes whatever a reviewer writes, and the work of the run and of the owner never sees it", async () => {
    const { root, git, copy, own, change } = await changedRun();
    const first = await change("r0");
    const { workspacePath } = await openReadingCopyOnHost({ workspacePath: own, tree: first.tree });
    const place = workspacePath!;
    write(place, "src/a.txt", "a reviewer repaired it\n");
    write(place, "junk/notes.md", "mine\n");
    write(place, "dist/out.js", "built\n");
    gitIn(place)("add", "-A");
    gitIn(place)("-c", "user.name=R", "-c", "user.email=r@example.invalid", "commit", "-q", "-m", "a reviewer commits");
    expect(readFileSync(join(own, "src/a.txt"), "utf8")).toBe("changed\n");
    expect((await change("r0")).tree).toBe(first.tree);
    expect(git("status", "--porcelain")).toBe("");
    expect(readFileSync(join(root, "src/a.txt"), "utf8")).toBe("one\n");

    write(own, "src/a.txt", "repaired by the fixer\n");
    const second = await change("r1");
    await openReadingCopyOnHost({ workspacePath: own, tree: second.tree });
    expect(readFileSync(join(place, "src/a.txt"), "utf8")).toBe("repaired by the fixer\n");
    expect(existsSync(join(place, "junk"))).toBe(false);
    expect(existsSync(join(place, "dist"))).toBe(false);
    expect(readFileSync(join(place, second.patchPath), "utf8")).toContain("+repaired by the fixer");
    // It is thrown away as it is; the run's own copy is not.
    expect(await removeRunWorkspaceOnHost({ repoRoot: copy.repoRoot!, worktreePath: copy.worktreePath + "-reading", discard: true })).toEqual({ removed: true, reason: null });
    expect(existsSync(place)).toBe(false);
    expect(await removeRunWorkspaceOnHost({ repoRoot: copy.repoRoot!, worktreePath: copy.worktreePath!, discard: true })).toMatchObject({ removed: false });
  });

  it("is made only beside a copy of the orchestrator", async () => {
    const { root, change, copy } = await changedRun();
    const { tree } = await change("r0");
    expect(await openReadingCopyOnHost({ workspacePath: root, tree })).toMatchObject({ ok: false, workspacePath: null });
    write(copy.worktreePath + "-reading", "somebody.txt", "else\n");
    expect(await openReadingCopyOnHost({ workspacePath: copy.workspacePath!, tree })).toMatchObject({ ok: false });
    expect(readFileSync(join(copy.worktreePath + "-reading", "somebody.txt"), "utf8")).toBe("else\n");
  });
});

describe("the folder reviewers read in, for BB", () => {
  const pipeline = handoffPipelineRecordSchema.parse({
    pipelineId: "hp", runId: "run", projectId: "proj", environmentId: "env-run", workspaceRoot: "/copies/run", hostId: "host", parentThreadId: null, routeKind: "feature",
    title: "Invented", goal: "Do it.", qualityLoopMode: "blockers-only", maxFixRounds: 1, autoEscalateFailures: 1, maxParallelWorkers: 1, pilotFirstRequired: false,
    allowGreenAutoAdvance: true, stage: "review_fanout", status: "running", fixRound: 0, currentWaveIndex: 0, waveTasks: [], error: null, createdAt: 1, updatedAt: 1, completedAt: null,
    runWorkspace: { mode: "own", sourcePath: "/p", repoRoot: "/p", worktreePath: "/copies/run" },
    reviewChange: {
      patchPath: ".graph-orchestrator/change-r0.patch", baseCommit: "a".repeat(40), tree: "1".repeat(40), headCommit: null, round: "r0", fileCount: 0, added: 0, deleted: 0,
      files: [], otherPaths: [], otherPathCount: 0,
    },
  });
  const service = (overrides: object = {}) => {
    const connectWorkingCopy = vi.fn(async () => ({ ok: true, environmentId: "env-reading", unsupported: false }));
    const disconnectWorkingCopy = vi.fn(async () => ({ ok: true }));
    const removeRunWorkspace = vi.fn(async () => ({ removed: true, reason: null }));
    const storeReadingCopy = vi.fn();
    return {
      connectWorkingCopy, disconnectWorkingCopy, removeRunWorkspace, storeReadingCopy,
      service: createRunWorkspaceService({
        coreBridgeService: { connectWorkingCopy, disconnectWorkingCopy },
        hostCaller: {
          openReadingCopy: async () => ({ ok: true, error: null, worktreePath: "/copies/run-reading", workspacePath: "/copies/run-reading" }), removeRunWorkspace, ...overrides,
        },
        storeReadingCopy, markRunWorkspaceRemoved: () => undefined,
      } as never),
    };
  };
  const copy = { environmentId: "env-reading", worktreePath: "/copies/run-reading", workspacePath: "/copies/run-reading", tree: "1".repeat(40) };

  it("is connected once and goes with the run", async () => {
    const first = service();
    expect(await first.service.openReadingCopy(pipeline)).toEqual(copy);
    expect(first.storeReadingCopy).toHaveBeenCalledWith("hp", copy);
    const again = service();
    const known = { ...pipeline, runWorkspace: { ...pipeline.runWorkspace!, readingCopy: copy } };
    expect(await again.service.openReadingCopy(known)).toEqual(copy);
    expect(again.connectWorkingCopy).not.toHaveBeenCalled();
    await again.service.release(known);
    expect(again.removeRunWorkspace.mock.calls.map(([input]: unknown[]) => input)).toEqual([
      { repoRoot: "/p", worktreePath: "/copies/run-reading", discard: true }, { repoRoot: "/p", worktreePath: "/copies/run" },
    ]);
    expect(again.disconnectWorkingCopy).toHaveBeenCalledWith({ environmentId: "env-reading" });
  });

  it("is known until nothing is left of it, and the run is looked at again until then", async () => {
    const known = { ...pipeline, status: "completed" as const, runWorkspace: { ...pipeline.runWorkspace!, readingCopy: copy } };
    const kept = service({ removeRunWorkspace: async () => ({ removed: false, reason: "busy" }) });
    expect(await kept.service.release(known)).toMatchObject({ released: false, reason: expect.stringContaining("busy") });
    expect(kept.storeReadingCopy).not.toHaveBeenCalled();
    const connected = service();
    connected.disconnectWorkingCopy.mockResolvedValueOnce({ ok: false } as never);
    expect(await connected.service.release(known)).toMatchObject({ released: false });
    // The run's own copy goes last, so nothing of it was touched yet.
    expect(connected.removeRunWorkspace).toHaveBeenCalledTimes(1);
    expect(await connected.service.release(known)).toMatchObject({ released: true });
  });

  it("goes with the run also when BB never connected it", async () => {
    const env = service();
    env.connectWorkingCopy.mockResolvedValueOnce({ ok: false, environmentId: null, unsupported: false } as never);
    expect(await env.service.openReadingCopy(pipeline)).toBeNull();
    env.removeRunWorkspace.mockResolvedValueOnce({ removed: false, reason: "offline" } as never);
    expect(await env.service.release(pipeline)).toMatchObject({ released: false, reason: expect.stringContaining("offline") });
    expect(await env.service.release(pipeline)).toMatchObject({ released: true });
    const reading = { repoRoot: "/p", worktreePath: "/copies/run-reading", discard: true };
    expect(env.removeRunWorkspace.mock.calls.map(([input]: unknown[]) => input)).toEqual([reading, reading, { repoRoot: "/p", worktreePath: "/copies/run" }]);
  });

  it("is no reason to stop when it cannot be made: the reviewers read in the run's copy as before", async () => {
    expect(await service({ openReadingCopy: async () => ({ ok: false, error: "no room", worktreePath: null, workspacePath: null }) }).service.openReadingCopy(pipeline)).toBeNull();
    expect(await service({ openReadingCopy: async () => { throw new Error("offline"); } }).service.openReadingCopy(pipeline)).toBeNull();
    expect(await service().service.openReadingCopy({ ...pipeline, reviewChange: null })).toBeNull();
  });
});
