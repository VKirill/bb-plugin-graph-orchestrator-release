import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import type { GitDeliverySettings } from "@/src/contracts/pm-schemas";
import {
  buildConventionalCommitMessage,
  buildFeatureBranchName,
  shouldAutoCleanupWorktreeAfterDelivery,
  shouldIsolateWorktree,
} from "@/src/modules/execution-pool";
import { createGitDeliveryService } from "@/src/modules/execution-pool/server";
import {
  DEFAULT_GIT_DELIVERY_SETTINGS,
  DEFAULT_ORCHESTRATOR_SETTINGS,
  parseResilientOrchestratorSettings,
} from "@/src/modules/pm-room/server";

function buildPipeline(overrides?: Partial<HandoffPipelineRecord>): HandoffPipelineRecord {
  return {
    pipelineId: "pipe_v090",
    runId: "run_v090_feature",
    projectId: "proj_demo",
    environmentId: "env_wt_1",
    workspaceRoot: "/tmp/wt",
    hostId: "host_mac",
    parentThreadId: "thr_parent",
    routeKind: "feature",
    workType: "backend",
    title: "Add coupon validator",
    goal: "Add coupon validator with tests and merge cleanly to main",
    status: "running",
    stage: "merge_judge",
    qualityLoopMode: "blockers-only",
    fixRound: 0,
    maxFixRounds: 2,
    autoEscalateFailures: 2,
    maxParallelWorkers: 3,
    pilotFirstRequired: false,
    allowGreenAutoAdvance: true,
    currentWaveIndex: 0,
    waveTasks: [],
    error: null,
    createdAt: 1,
    updatedAt: 1,
    completedAt: null,
    ...overrides,
  };
}

describe("v0.9.0 Git/GitHub delivery policy, native BB worktree isolation, and auto-cleanup", () => {
  it("parses resilient gitDelivery defaults and preserves custom delivery settings", () => {
    const defaults = parseResilientOrchestratorSettings({});
    expect(defaults.gitDelivery).toEqual(DEFAULT_GIT_DELIVERY_SETTINGS);
    expect(DEFAULT_ORCHESTRATOR_SETTINGS.gitDelivery?.autoCleanupWorktree).toBe(true);

    const custom = parseResilientOrchestratorSettings({
      gitDelivery: {
        worktreeIsolation: "managed-worktree",
        branchStrategy: "feature-branch",
        branchPrefix: "go/",
        baseBranch: "main",
        autoCommit: true,
        deliveryTarget: "merge-to-main-and-push",
        prAutoComment: false,
        prDraft: true,
        autoCleanupWorktree: true,
        deleteBranchAfterMerge: true,
      },
    });
    expect(custom.gitDelivery?.branchPrefix).toBe("go/");
    expect(custom.gitDelivery?.deliveryTarget).toBe("merge-to-main-and-push");
    expect(custom.gitDelivery?.prAutoComment).toBe(false);
    expect(custom.gitDelivery?.prDraft).toBe(true);
  });

  it("builds safe ASCII branch names, conventional commits, and protects unpushed local worktrees", () => {
    const branch = buildFeatureBranchName("feat/", "feature", "Добавить скидку 20% + купоны!", "run_abc123456");
    expect(branch).toMatch(/^feat\/[a-z0-9-]+-[a-z0-9]+$/);
    expect(buildConventionalCommitMessage("fix", "Fix rounding bug", "run_1")).toContain("fix(orchestrator): Fix rounding bug");

    expect(shouldIsolateWorktree("feature", "backend", DEFAULT_GIT_DELIVERY_SETTINGS)).toBe(true);
    expect(shouldIsolateWorktree("research", "research-docs", DEFAULT_GIT_DELIVERY_SETTINGS)).toBe(false);
    expect(shouldIsolateWorktree("docs", "content-post", DEFAULT_GIT_DELIVERY_SETTINGS)).toBe(false);

    // Safety guard: commit-only (not pushed, not merged) must NOT destroy the worktree.
    expect(
      shouldAutoCleanupWorktreeAfterDelivery(DEFAULT_GIT_DELIVERY_SETTINGS, {
        ok: true,
        pushed: false,
        mergedToBase: false,
      }),
    ).toBe(false);
    expect(
      shouldAutoCleanupWorktreeAfterDelivery(DEFAULT_GIT_DELIVERY_SETTINGS, {
        ok: true,
        pushed: false,
        mergedToBase: true,
      }),
    ).toBe(true);
    expect(
      shouldAutoCleanupWorktreeAfterDelivery(DEFAULT_GIT_DELIVERY_SETTINGS, {
        ok: true,
        pushed: true,
        mergedToBase: false,
      }),
    ).toBe(true);
  });

  it("provisions a real git worktree, commits a feature, merges into main, deletes the branch, and cleans up the worktree", async () => {
    const rootTmp = mkdtempSync(join(tmpdir(), "go-v090-e2e-"));
    const baseRepo = join(rootTmp, "repo");
    const bareRemote = join(rootTmp, "remote.git");
    const wtDir = join(rootTmp, "wt-feature");
    const kv = new Map<string, unknown>();
    const deletedEnvIds: string[] = [];

    try {
      execFileSync("git", ["init", "--bare", bareRemote], { stdio: "pipe" });
      execFileSync("git", ["init", "-b", "main", baseRepo], { stdio: "pipe" });
      execFileSync("git", ["config", "user.name", "Graph Orchestrator Test"], { cwd: baseRepo });
      execFileSync("git", ["config", "user.email", "test@graph-orchestrator.local"], { cwd: baseRepo });
      execFileSync("git", ["remote", "add", "origin", bareRemote], { cwd: baseRepo });
      writeFileSync(join(baseRepo, "README.md"), "# Demo Repo\n");
      execFileSync("git", ["add", "-A"], { cwd: baseRepo });
      execFileSync("git", ["commit", "-m", "chore: init"], { cwd: baseRepo });
      execFileSync("git", ["push", "-u", "origin", "main"], { cwd: baseRepo });

      const policy: GitDeliverySettings = {
        ...DEFAULT_GIT_DELIVERY_SETTINGS,
        deliveryTarget: "merge-to-main-and-push",
        autoCleanupWorktree: true,
        deleteBranchAfterMerge: true,
      };

      const service = createGitDeliveryService({
        getGitDeliverySettings: () => policy,
        coreBridgeService: {
          createManagedWorktree: async ({ branchName }) => {
            execFileSync("git", ["worktree", "add", "-b", branchName, wtDir, "main"], { cwd: baseRepo, stdio: "pipe" });
            return {
              ok: true,
              environmentId: "env_wt_live_1",
              workspacePath: wtDir,
              hostId: "host_mac",
              branchName,
            };
          },
          cleanupManagedWorktree: async ({ environmentId }) => {
            deletedEnvIds.push(environmentId);
            if (existsSync(wtDir)) {
              execFileSync("git", ["worktree", "remove", "--force", wtDir], { cwd: baseRepo, stdio: "pipe" });
            }
            return { ok: true, archivedThreads: 3, deleted: true };
          },
          listManagedWorktrees: async () => [
            {
              environmentId: "env_wt_stale",
              projectId: "proj_demo",
              hostId: "host_mac",
              path: join(rootTmp, "stale"),
              branchName: "feat/old",
              name: "go-old-task",
              status: "ready",
            },
            {
              environmentId: "env_wt_active",
              projectId: "proj_demo",
              hostId: "host_mac",
              path: join(rootTmp, "active"),
              branchName: "feat/running",
              name: "go-running-task",
              status: "ready",
            },
          ],
          kvGet: async <T,>(key: string) => kv.get(key) as T | undefined,
          kvSet: async (key: string, value: unknown) => {
            kv.set(key, value);
          },
        },
        hostCaller: {
          runZeroLeakWorker: async ({ workspaceRoot, argv }) => {
            try {
              const out = execFileSync(argv[0]!, argv.slice(1), {
                cwd: workspaceRoot,
                encoding: "utf8",
                stdio: ["ignore", "pipe", "pipe"],
              });
              return {
                launched: true,
                exitCode: 0,
                timedOut: false,
                durationMs: 10,
                exposedEnvKeys: [],
                stdoutSnippet: out,
                stderrSnippet: "",
              };
            } catch (err) {
              const e = err as { status?: number; stdout?: string; stderr?: string };
              return {
                launched: true,
                exitCode: e.status ?? 1,
                timedOut: false,
                durationMs: 10,
                exposedEnvKeys: [],
                stdoutSnippet: String(e.stdout ?? ""),
                stderrSnippet: String(e.stderr ?? ""),
              };
            }
          },
        },
        listActiveManagedEnvironmentIds: () => new Set(["env_wt_active"]),
      });

      // 1. Provision isolated managed worktree
      const provisioned = await service.provisionWorktree({
        pipelineId: "pipe_v090",
        runId: "run_v090_feature",
        projectId: "proj_demo",
        routeKind: "feature",
        workType: "backend",
        title: "Add coupon validator",
        baseWorkspaceRoot: baseRepo,
        hostId: "host_mac",
      });
      expect(provisioned).not.toBeNull();
      expect(existsSync(wtDir)).toBe(true);

      // 2. Simulate worker writing feature code inside isolated worktree (main stays clean!)
      writeFileSync(join(wtDir, "coupon.js"), "export function isValidCoupon(code) { return code === 'SAVE20'; }\n");
      expect(existsSync(join(baseRepo, "coupon.js"))).toBe(false);

      // 3. Deliver -> commit in worktree -> merge into main -> push origin/main -> delete worktree & feature branch!
      const receipt = await service.deliverAndCleanup({
        pipeline: buildPipeline({
          environmentId: provisioned!.managedEnvironmentId,
          workspaceRoot: wtDir,
        }),
        stageThreads: [],
      });

      expect(receipt.ok).toBe(true);
      expect(receipt.mergedToBase).toBe(true);
      expect(receipt.pushed).toBe(true);
      expect(receipt.worktreeCleaned).toBe(true);
      expect(receipt.branchDeleted).toBe(true);
      expect(deletedEnvIds).toContain("env_wt_live_1");

      // Verify feature landed on main AND on origin/main AND worktree directory is gone!
      expect(existsSync(join(baseRepo, "coupon.js"))).toBe(true);
      expect(readFileSync(join(baseRepo, "coupon.js"), "utf8")).toContain("SAVE20");
      expect(existsSync(wtDir)).toBe(false);
      const remoteLog = execFileSync("git", ["log", "-n", "2", "--oneline", "main"], {
        cwd: bareRemote,
        encoding: "utf8",
      });
      expect(remoteLog).toContain("Add coupon validator");

      // 4. Verify stale worktree sweeper deletes orphaned go-* worktree while keeping active run intact!
      const sweep = await service.cleanupStaleWorktrees({ projectId: "proj_demo" });
      expect(sweep.scanned).toBe(2);
      expect(sweep.cleaned).toBe(1);
      expect(sweep.keptActive).toBe(1);
      expect(sweep.cleanedEnvironmentIds).toEqual(["env_wt_stale"]);
    } finally {
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });
});
