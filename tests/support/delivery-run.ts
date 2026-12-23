import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { handoffPipelineRecordSchema, type HandoffPipelineRecord, type HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import type { GitDeliverySettings } from "@/src/contracts/pm-schemas";
import type { RunPullRequest } from "@/src/contracts/run-workspace-schemas";
import { createExecutionHostClientRepo, createGitDeliveryService } from "@/src/modules/execution-pool/server";
import { removeRunWorkspaceOnHost, writeReviewChangeOnHost } from "@/src/modules/execution-pool/server/host";
import { DEFAULT_GIT_DELIVERY_SETTINGS } from "@/src/modules/pm-room/server";
import { readyRun } from "./ready-run";

const cleanups: Array<() => Promise<void> | void> = [];

/** To be called at the top of every file that makes runs. Said here, only the first file of a process would clean up. */
export function cleanUpAfterEach(): void {
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });
}

export function tempFolder(name: string): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "go-v1100-" + name + "-")));
  cleanups.push(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
  return folder;
}

export function gitIn(root: string): (...args: string[]) => string {
  return (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString().trim();
}

/** A project with a server, and the owner's folder on the branch a run starts from. */
function makeProject(folder: string, startBranch: string): void {
  const [root, origin] = [join(folder, "owner"), join(folder, "origin")];
  for (const each of [root, origin]) mkdirSync(each);
  const git = gitIn(root);
  gitIn(origin)("init", "-q", "--bare", "-b", "main");
  git("init", "-q", "-b", "main");
  git("config", "user.email", "invented@example.invalid");
  git("config", "user.name", "Invented");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(root, ".gitignore"), "private.txt\n");
  writeFileSync(join(root, "a.txt"), "one\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "main");
  if (startBranch !== "main") {
    git("checkout", "-q", "-b", startBranch);
    writeFileSync(join(root, "unfinished.txt"), "owner's earlier work\n");
    git("add", "-A");
    git("commit", "-q", "-m", "unfinished");
  }
}

export async function makeRun(options: { startBranch?: string } = {}) {
  const startBranch = options.startBranch ?? "feat/owner";
  const { folder: project, copy } = await readyRun({ slug: "run-one", branchName: "feat/run-one" }, makeProject, startBranch);
  cleanups.push(() => rmSync(project, { recursive: true, force: true, maxRetries: 5 }));
  const root = join(project, "owner");
  const git = gitIn(root);
  const remote = gitIn(join(project, "origin"));
  const workspace = copy.workspacePath!;
  const inCopy = gitIn(workspace);

  const dataDir = tempFolder("bb");
  const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir });
  cleanups.push(() => host.harness.lifecycle.dispose());
  const caller = createExecutionHostClientRepo(host.bb, { allowLocalHostFallback: true });

  const pipeline = (overrides: Partial<HandoffPipelineRecord> = {}): HandoffPipelineRecord => handoffPipelineRecordSchema.parse({
    pipelineId: "hp-delivery", runId: "run-delivery", projectId: "proj-invented", environmentId: null,
    workspaceRoot: workspace, hostId: "local", parentThreadId: null, routeKind: "feature", workType: "backend",
    title: "Invented delivery", goal: "Deliver invented work.", qualityLoopMode: "blockers-only", maxFixRounds: 1,
    autoEscalateFailures: 1, maxParallelWorkers: 1, pilotFirstRequired: false, allowGreenAutoAdvance: true,
    stage: "merge_judge", status: "running", fixRound: 0, currentWaveIndex: 0, waveTasks: [], error: null,
    createdAt: 1, updatedAt: 1, completedAt: null,
    runWorkspace: {
      mode: "own", sourcePath: root, repoRoot: root, worktreePath: copy.worktreePath, branchName: copy.branchName,
      startBranch, baseCommit: copy.baseCommit,
    },
    ...overrides,
  });

  return {
    root, git, workspace, inCopy, remote, copy, pipeline, caller,
    /** What Stage-0 records: the exact files that were checked. */
    async check(): Promise<Partial<HandoffPipelineRecord>> {
      const { change, error } = await writeReviewChangeOnHost({ workspacePath: workspace, baseCommit: copy.baseCommit!, round: "r0" });
      if (change === null) throw new Error(String(error));
      return { reviewChange: change };
    },
    /** The receipt together with the pull request, which delivery reports by itself. */
    async deliver(
      settings: Partial<GitDeliverySettings>,
      overrides: Partial<HandoffPipelineRecord> = {},
      onCommand?: (argv: readonly string[]) => { exitCode: number; stderr: string; stdout?: string } | undefined,
      onStep: (step: "pull request" | "copy") => void = () => undefined,
    ) {
      let pullRequest: RunPullRequest | null = null;
      const receipt = await createGitDeliveryService({
        coreBridgeService: {},
        hostCaller: {
          scanAddedSecrets: caller.scanAddedSecrets, inspectRunSource: caller.inspectRunSource,
          runZeroLeakWorker: async (input, route) => {
            const scripted = onCommand?.(input.argv);
            return scripted === undefined ? caller.runZeroLeakWorker(input, route) : {
              launched: true, exitCode: scripted.exitCode, timedOut: false, durationMs: 1, exposedEnvKeys: [],
              stdoutSnippet: scripted.stdout ?? "", stderrSnippet: scripted.stderr,
            };
          },
        },
        getGitDeliverySettings: () => ({ ...DEFAULT_GIT_DELIVERY_SETTINGS, deliveryTarget: "push-branch", ...settings }),
        releaseRunWorkspace: async () => {
          onStep("copy");
          const { removed, reason } = await removeRunWorkspaceOnHost({ repoRoot: root, worktreePath: copy.worktreePath! });
          return { released: removed, reason };
        },
      }).deliverAndCleanup({
        pipeline: pipeline(overrides), stageThreads: [CHECKED], checkCommitted: () => Promise.resolve({ kind: "passed" }),
        onPullRequest: (opened) => { onStep("pull request"); pullRequest = opened; },
      });
      return { ...receipt, pullRequest: pullRequest as RunPullRequest | null };
    },
  };
}

export type Run = Awaited<ReturnType<typeof makeRun>>;

export const CHECKED: HandoffStageThreadRecord = {
  stageThreadId: "st-checks", pipelineId: "hp-delivery", stage: "stage0_verify", stageKey: "stage0_verify:r0",
  threadId: "host-checks", role: "host", modelRole: "stage0-zero-llm", providerId: null, model: null, waveIndex: 0,
  nodeId: null, status: "completed", verdict: "pass", mergeLane: null, waveTasks: [], summary: "STAGE0 invented",
  blockers: [], error: null, createdAt: 2, updatedAt: 2, completedAt: 2,
};
