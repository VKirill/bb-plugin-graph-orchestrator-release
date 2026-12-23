import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, it } from "vitest";
import { handoffPipelineRecordSchema, type HandoffPipelineRecord, type HandoffStageThreadRecord, type HandoffWaveTask } from "@/src/contracts/handoff-schemas";
import type { GitDeliverySettings } from "@/src/contracts/pm-schemas";
import { createExecutionHostClientRepo, createGitDeliveryService } from "@/src/modules/execution-pool/server";
import { writeReviewChangeOnHost } from "@/src/modules/execution-pool/server/host";
import { DEFAULT_GIT_DELIVERY_SETTINGS } from "@/src/modules/pm-room/server";
import { inFolder, projectWithServer } from "./projects";
import { readyRun } from "./ready-run";

const cleanups: Array<() => Promise<void> | void> = [];

/** To be called at the top of every file that makes runs. Said here, only the first file of a process would clean up. */
export function cleanUpAfterEach(): void {
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });
}

export function tempFolder(name: string): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "go-v1170-" + name + "-")));
  cleanups.push(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
  return folder;
}

export const gitIn = (root: string) => (...args: string[]): string =>
  execFileSync("git", ["-c", "core.quotePath=false", ...args], { cwd: root, stdio: "pipe" }).toString().trim();

export function put(root: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
}

export function card(nodeId: string, ownsPaths: string[], extra: Partial<HandoffWaveTask> = {}): HandoffWaveTask {
  return { nodeId, title: "Result " + nodeId, prompt: "Do " + nodeId, waveIndex: 0, ownsPaths, dependsOn: [], doneWhen: [nodeId + ".1 It works"], ...extra };
}

export const CHECKED: HandoffStageThreadRecord = {
  stageThreadId: "st-checks", pipelineId: "hp-commits", stage: "stage0_verify", stageKey: "stage0_verify:r0",
  threadId: "host-checks", role: "host", modelRole: "stage0-zero-llm", providerId: null, model: null, waveIndex: 0,
  nodeId: null, status: "completed", verdict: "pass", mergeLane: null, waveTasks: [], summary: "STAGE0 invented",
  blockers: [], error: null, createdAt: 2, updatedAt: 2, completedAt: 2,
};
export const PASSPORT = { path: ".orchestrator/runs/run-commits.md", text: "# Invented run\n" };
export const TWO = [card("K1", ["src/one.ts"]), card("K2", ["src/two/**"])];

/** A project with a server and a run in its own copy; `start` is what the project holds before the run. */
export async function makeRun(options: { start?: Record<string, string>; folder?: string; keepsPassports?: boolean } = {}) {
  const files = { "README.md": "start\n", ...(options.keepsPassports === true ? { ".orchestrator/project.md": "notes\n" } : {}), ...options.start };
  const { folder: both, copy } = await readyRun(
    { slug: "run-one", branchName: "feat/run-one", source: options.folder ?? "" }, projectWithServer, inFolder(options.folder, files), "Invented Иван",
  );
  cleanups.push(() => rmSync(both, { recursive: true, force: true, maxRetries: 5 }));
  const [root, origin] = [join(both, "owner"), join(both, "origin")];
  const project = join(root, options.folder ?? "");
  const git = gitIn(root);
  const workspace = copy.workspacePath!;
  const inCopy = gitIn(workspace);
  const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir: tempFolder("bb") });
  cleanups.push(() => host.harness.lifecycle.dispose());
  const caller = createExecutionHostClientRepo(host.bb, { allowLocalHostFallback: true });

  const check = async (): Promise<NonNullable<HandoffPipelineRecord["reviewChange"]>> => {
    const { change, error } = await writeReviewChangeOnHost({ workspacePath: workspace, baseCommit: copy.baseCommit!, round: "r0" });
    if (change === null) throw new Error(String(error));
    return change;
  };
  const commits = (branch = "feat/run-one"): string[] => {
    const text = git("rev-list", "--reverse", "main.." + branch);
    return text === "" ? [] : text.split("\n");
  };
  return {
    root, origin, git, workspace, inCopy, caller, check, commits,
    /** Delivers the checked files; `onCommand` answers in place of git when it returns text. */
    async deliver(
      waveTasks: HandoffWaveTask[],
      extra: {
        change?: HandoffPipelineRecord["reviewChange"]; title?: string; passport?: typeof PASSPORT;
        settings?: Partial<GitDeliverySettings>; onCommand?: (argv: readonly string[]) => string | undefined;
      } = {},
    ) {
      const change = extra.change ?? await check();
      const pipeline = handoffPipelineRecordSchema.parse({
        pipelineId: "hp-commits", runId: "run-commits", projectId: "proj-invented", environmentId: null, workspaceRoot: workspace,
        hostId: "local", parentThreadId: null, routeKind: "feature", workType: "backend", title: extra.title ?? "Invented delivery",
        goal: "Deliver invented work.", qualityLoopMode: "blockers-only", maxFixRounds: 1, autoEscalateFailures: 1, maxParallelWorkers: 1,
        pilotFirstRequired: false, allowGreenAutoAdvance: true, stage: "merge_judge", status: "running", fixRound: 0, currentWaveIndex: 0,
        waveTasks, reviewChange: change, error: null, createdAt: 1, updatedAt: 1, completedAt: null,
        runWorkspace: {
          mode: "own", sourcePath: project, repoRoot: root, worktreePath: copy.worktreePath, branchName: copy.branchName,
          startBranch: "main", baseCommit: copy.baseCommit,
        },
      });
      const receipt = await createGitDeliveryService({
        coreBridgeService: {},
        hostCaller: {
          scanAddedSecrets: caller.scanAddedSecrets, inspectRunSource: caller.inspectRunSource, addRunPassport: caller.addRunPassport, splitCommitByCards: caller.splitCommitByCards,
          runZeroLeakWorker: async (input, route) => {
            const refusal = extra.onCommand?.(input.argv);
            return refusal === undefined ? caller.runZeroLeakWorker(input, route) : {
              launched: true, exitCode: 1, timedOut: false, durationMs: 1, exposedEnvKeys: [], stdoutSnippet: "", stderrSnippet: refusal,
            };
          },
        },
        getGitDeliverySettings: () => ({ ...DEFAULT_GIT_DELIVERY_SETTINGS, deliveryTarget: "push-branch", autoCleanupWorktree: false, ...extra.settings }),
      }).deliverAndCleanup({ pipeline, stageThreads: [CHECKED], passport: extra.passport ?? null });
      return { receipt, change };
    },
    /** Card(s) named by each commit, "" for the rest. */
    owners: () => commits().map((commit) => git("log", "-1", "--format=%(trailers:key=Graph-Orchestrator-Card,valueonly)", commit)),
    filesOf: (commit: string) => git("diff-tree", "-r", "--no-commit-id", "--name-status", "--no-renames", commit).split("\n").sort(),
    treeOf: (rev: string) => git("rev-parse", rev + "^{tree}"),
    hook(name: string, script: string): void {
      const file = join(root, ".git/hooks", name);
      put(root, { [".git/hooks/" + name]: "#!/bin/sh\n" + script + "\n" });
      chmodSync(file, 0o755);
    },
  };
}

export const MODIFIED = { "src/one.ts": "one\n", "src/two/a.ts": "two a\n", "src/two/b.ts": "two b\n" };
