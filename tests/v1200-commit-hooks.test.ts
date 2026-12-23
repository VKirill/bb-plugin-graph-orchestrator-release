import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { handoffPipelineRecordSchema, type HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { classifyDeliveryFailure, HOOKED_COMMIT_FAILED_MARKER, HOOKED_COMMIT_UNKNOWN_MARKER, newlyUnchecked, verdictOnCommit } from "@/src/modules/execution-pool";
import {
  type CommittedCheck, createExecutionHostClientRepo, createGitDeliveryService, type HandoffStage0CheckResult,
} from "@/src/modules/execution-pool/server";
import { createRunWorkspaceOnHost, writeReviewChangeOnHost } from "@/src/modules/execution-pool/server/host";
import { DEFAULT_GIT_DELIVERY_SETTINGS } from "@/src/modules/pm-room/server";
import { driverWithAgents, RECEIPT } from "./fixtures/driver";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function folder(): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "go-")));
  cleanups.push(() => rmSync(path, { recursive: true, force: true, maxRetries: 5 }));
  return path;
}
const gitIn = (root: string) => (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString().trim();

const CHECKS: HandoffStageThreadRecord = {
  stageThreadId: "st", pipelineId: "hp", stage: "stage0_verify", stageKey: "stage0_verify:r0", threadId: "host-checks", role: "host", modelRole: "checks",
  providerId: null, model: null, waveIndex: 0, nodeId: null, status: "completed", verdict: "pass", mergeLane: null, waveTasks: [], summary: "STAGE0", blockers: [],
  error: null, createdAt: 2, updatedAt: 2, completedAt: 2,
};

/** A checked change in the run's own copy, a server to send it to, and a project whose commit hook does `hook`. */
async function checkedRun(hook: string) {
  const [root, origin, trees] = [folder(), folder(), folder()];
  const [git, remote] = [gitIn(root), gitIn(origin)];
  remote("init", "-q", "--bare", "-b", "main");
  git("init", "-q", "-b", "main");
  for (const [name, value] of [["user.email", "invented@example.invalid"], ["user.name", "Invented"], ["core.autocrlf", "false"]]) git("config", name!, value!);
  writeFileSync(join(root, "price.txt"), "price = 1\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "main");
  mkdirSync(join(root, ".git", "hooks"), { recursive: true });
  writeFileSync(join(root, ".git", "hooks", "pre-commit"), "#!/bin/sh\n" + hook + "\n");
  chmodSync(join(root, ".git", "hooks", "pre-commit"), 0o755);
  const copy = await createRunWorkspaceOnHost({ sourcePath: root, slug: "run", branchName: "feat/run", uncommittedChanges: "leave" }, { worktreesRoot: trees });
  if (!copy.ok) throw new Error("no copy: " + JSON.stringify(copy));
  const workspace = copy.workspacePath!;
  writeFileSync(join(workspace, "price.txt"), "price = 2\n");
  const { change } = await writeReviewChangeOnHost({ workspacePath: workspace, baseCommit: copy.baseCommit!, round: "r0" });
  const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir: folder() });
  cleanups.push(() => host.harness.lifecycle.dispose());
  const caller = createExecutionHostClientRepo(host.bb, { allowLocalHostFallback: true });
  const pipeline = handoffPipelineRecordSchema.parse({
    pipelineId: "hp", runId: "run", projectId: "proj", environmentId: null, workspaceRoot: workspace, hostId: "local", parentThreadId: null, routeKind: "fix",
    workType: "backend", title: "Invented delivery", goal: "Deliver.", qualityLoopMode: "blockers-only", maxFixRounds: 1, autoEscalateFailures: 1,
    maxParallelWorkers: 1, pilotFirstRequired: false, allowGreenAutoAdvance: true, stage: "merge_judge", status: "running", fixRound: 0, currentWaveIndex: 0,
    waveTasks: [], error: null, createdAt: 1, updatedAt: 1, completedAt: null, reviewChange: change,
    runWorkspace: { mode: "own", sourcePath: root, repoRoot: root, worktreePath: copy.worktreePath, branchName: copy.branchName, startBranch: "main", baseCommit: copy.baseCommit },
  });
  let checks = 0;
  return {
    sent: () => remote("branch", "--list", "feat/run") === "" ? null : remote("show", "feat/run:price.txt"),
    commits: () => gitIn(workspace)("rev-list", "--count", "main..feat/run"),
    checks: () => checks,
    deliver: (answer?: CommittedCheck) => createGitDeliveryService({
      coreBridgeService: {}, hostCaller: { scanAddedSecrets: caller.scanAddedSecrets, inspectRunSource: caller.inspectRunSource, runZeroLeakWorker: caller.runZeroLeakWorker },
      getGitDeliverySettings: () => ({ ...DEFAULT_GIT_DELIVERY_SETTINGS, deliveryTarget: "push-branch", autoCleanupWorktree: false }),
    }).deliverAndCleanup({
      pipeline, stageThreads: [CHECKS],
      ...(answer === undefined ? {} : { checkCommitted: () => { checks += 1; return Promise.resolve(answer); } }),
    }),
  };
}
const REWRITES = "echo 'price = 3' > price.txt\ngit add price.txt";

describe("a commit whose content the project's own hook changed", () => {
  it("is sent only after the checks passed on it, once", async () => {
    const run = await checkedRun(REWRITES);
    const receipt = await run.deliver({ kind: "passed" });
    expect(receipt).toMatchObject({ ok: true, pushed: true });
    expect(receipt.summary).toContain("commit hooks changed price.txt after the checks, and the checks passed on the result too");
    expect(await run.deliver({ kind: "passed" })).toMatchObject({ ok: true });
    expect([run.sent(), run.checks(), run.commits()]).toEqual(["price = 3", 1, "1"]);
  });

  it("stays here when they fail or give no answer, also when the delivery is repeated", async () => {
    const run = await checkedRun(REWRITES);
    expect((await run.deliver()).error).toContain(HOOKED_COMMIT_UNKNOWN_MARKER + " (price.txt)");
    expect((await run.deliver({ kind: "unknown", reason: "the machine sleeps" })).error).toContain("the machine sleeps");
    const failed = await run.deliver({ kind: "failed", reason: "Stage-0 test failed (exit 1): 401 unauthorized, timed out" });
    expect(failed).toMatchObject({ ok: false, pushed: false });
    expect([run.sent(), run.commits()]).toEqual([null, "1"]);
    // The words of the test are no fault of the access or of the network.
    expect(classifyDeliveryFailure(failed.error!)).toMatchObject({ kind: "agent-fixable", retryOnce: false });
    expect(classifyDeliveryFailure(HOOKED_COMMIT_UNKNOWN_MARKER + ": x")).toMatchObject({ kind: "owner-only", retryOnce: true });

    expect(await run.deliver({ kind: "passed" })).toMatchObject({ ok: true, pushed: true });
    expect([run.sent(), run.commits()]).toEqual(["price = 3", "1"]);
  });

  it("costs nothing where the hook only looked", async () => {
    const run = await checkedRun("exit 0");
    expect(await run.deliver()).toMatchObject({ ok: true, pushed: true });
    expect(run.sent()).toBe("price = 2");
  });
});

const machine = "[environment] Stage-0 test could not run: no browser";

describe("the checks of the run on such a commit", () => {
  /** Ends a run whose first checks passed; `again` is what the checks say about the commit. */
  async function verdict(again: HandoffStage0CheckResult[], firstSummary = "STAGE0 check=test exit=0"): Promise<{ answer: CommittedCheck; runs: number }> {
    let answer: CommittedCheck | undefined;
    let runs = 0;
    const env = driverWithAgents({
      runStage0Check: () => {
        runs += 1;
        return Promise.resolve(runs === 1 ? { ok: true, summary: firstSummary } : again[runs - 2]!);
      },
      deliverAndCleanup: async ({ checkCommitted }) => {
        answer ??= await checkCommitted!();
        return RECEIPT;
      },
    });
    cleanups.push(env.close);
    await env.start({ workspaceRoot: "/copy" });
    await env.handIn("wave_exec:w0:main");
    await env.handIn("review_fanout:r0:code-critic", { findings: [] });
    if (env.pipeline().status === "running") await env.handIn("merge_judge:r0", { lane: "green" });
    return { answer: answer!, runs: runs - 1 };
  }
  it("tell a fault of the code from a machine that cannot say", async () => {
    expect((await verdict([{ ok: true }])).answer).toEqual({ kind: "passed" });
    expect((await verdict([{ ok: false, blockers: ["[caused-by-change] src/a.ts:3 broken", machine] }])).answer).toEqual({ kind: "failed", reason: "[caused-by-change] src/a.ts:3 broken" });
    expect((await verdict([{ ok: false, error: "stage0_infrastructure_wait: asleep" }])).answer).toMatchObject({ kind: "unknown" });
    expect((await verdict([{ ok: false, blockers: [machine] }])).answer).toMatchObject({ kind: "unknown" });
    expect((await verdict([{ ok: true, summary: "STAGE0 not-checked=test reason=its tool is gone" }])).answer).toEqual({ kind: "unknown", reason: "STAGE0 not-checked=test reason=its tool is gone" });
  });

  it("run twice when they may have failed by chance, and leave out what the owner went on without", async () => {
    expect(await verdict([{ ok: false, blockers: ["Stage-0 test failed: ECONNRESET"] }, { ok: true }])).toEqual({ answer: { kind: "passed" }, runs: 2 });
    expect((await verdict([{ ok: false, blockers: [machine] }], "STAGE0 not-checked=accepted-by-owner reason=no browser")).answer).toEqual({ kind: "passed" });
  });
});

describe("the verdict on a commit, beside what the run went on without", () => {
  const accepted = "STAGE0 check=lint exit=0\nSTAGE0 not-checked=accepted-by-owner reason=no browser";
  const lint = "STAGE0 not-checked=lint reason=its tool is gone";
  it.each<[string, HandoffStage0CheckResult, string, CommittedCheck["kind"]]>([
    ["all passed", { ok: true, summary: "STAGE0 check=lint exit=0" }, accepted, "passed"],
    ["another check fell silent", { ok: true, summary: lint }, accepted, "unknown"],
    ["the accepted one fails again", { ok: false, blockers: [machine] }, accepted, "passed"],
    ["the accepted one fails again and another fell silent", { ok: false, blockers: [machine], summary: lint }, accepted, "unknown"],
    ["one was silent before", { ok: true, summary: lint }, lint, "passed"],
    ["nobody accepted the machine", { ok: false, blockers: [machine] }, "", "unknown"],
    ["the code is at fault", { ok: false, blockers: ["src/a.ts:3 broken", machine] }, accepted, "failed"],
    ["no pass and no reason", { ok: false }, accepted, "failed"],
  ])("%s", (_name, result, earlier, kind) => {
    expect(verdictOnCommit(result, earlier).kind).toBe(kind);
  });
});

describe("a check that falls silent after the commit", () => {
  const spoke = "STAGE0 check=test exit=0\nSTAGE0 not-checked=lint reason=watch mode";
  it("is no pass, and what the run could not check before is no news", () => {
    expect(newlyUnchecked("STAGE0 not-checked=lint reason=other words", spoke)).toEqual([]);
    expect(newlyUnchecked("x\nSTAGE0 not-checked=test reason=its tool is gone\ny", spoke)).toEqual(["STAGE0 not-checked=test reason=its tool is gone"]);
    expect(newlyUnchecked("STAGE0 project-checks=none reason=x", spoke)).toHaveLength(1);
    // The names of two folders may be the same up to a space.
    const lineOf = (folder: string) => "STAGE0 not-checked=test@apps/" + folder + " reason=watch mode";
    expect(newlyUnchecked([lineOf("Admin UI"), lineOf("Admin API")].join("\n"), lineOf("Admin UI"))).toEqual([lineOf("Admin API")]);
    expect(newlyUnchecked(null, null)).toEqual([]);
  });
});
