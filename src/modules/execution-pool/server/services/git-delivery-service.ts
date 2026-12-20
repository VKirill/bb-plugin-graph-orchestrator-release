import type {
  HandoffPipelineRecord,
  HandoffRouteKind,
  HandoffStageThreadRecord,
  HandoffWorkType,
} from "@/src/contracts/handoff-schemas";
import type { GitDeliverySettings } from "@/src/contracts/pm-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import {
  buildConventionalCommitMessage,
  buildFeatureBranchName,
  buildPrBody,
  buildPrReviewComment,
  sanitizeGitBranchSegment,
  shouldAutoCleanupWorktreeAfterDelivery,
  shouldIsolateWorktree,
  type GitDeliveryReceipt,
  type ManagedWorktreeMetadata,
} from "@/src/modules/execution-pool";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { ExecutionHostCaller } from "../repositories/execution-host-client-repo";

export interface ProvisionWorktreeInput {
  pipelineId: string;
  runId: string;
  projectId: string;
  routeKind: HandoffRouteKind;
  workType?: HandoffWorkType;
  title: string;
  baseWorkspaceRoot: string | null;
  hostId: string | null;
}

export interface DeliverPipelineInput {
  pipeline: HandoffPipelineRecord;
  stageThreads: readonly HandoffStageThreadRecord[];
}

export interface CleanupStaleWorktreesResult {
  scanned: number;
  cleaned: number;
  keptActive: number;
  cleanedEnvironmentIds: string[];
  errors: string[];
}

export interface GitDeliveryServiceDeps {
  coreBridgeService: Pick<
    CoreBridgeService,
    "createManagedWorktree" | "cleanupManagedWorktree" | "listManagedWorktrees" | "kvGet" | "kvSet"
  >;
  hostCaller: Pick<ExecutionHostCaller, "runZeroLeakWorker">;
  getGitDeliverySettings: () => Promise<GitDeliverySettings> | GitDeliverySettings;
  listActiveManagedEnvironmentIds?: () => Set<string>;
  nowFn?: () => number;
  logger?: StructuredLogger;
}

export interface GitDeliveryService {
  provisionWorktree(input: ProvisionWorktreeInput): Promise<ManagedWorktreeMetadata | null>;
  getManagedWorktree(pipelineId: string): Promise<ManagedWorktreeMetadata | null>;
  deliverAndCleanup(input: DeliverPipelineInput): Promise<GitDeliveryReceipt>;
  cleanupStaleWorktrees(options?: {
    projectId?: string;
    hostId?: string;
    dryRun?: boolean;
  }): Promise<CleanupStaleWorktreesResult>;
}

const WORKTREE_KV_PREFIX = "handoff:worktree:";

function worktreeKvKey(pipelineId: string): string {
  return WORKTREE_KV_PREFIX + pipelineId;
}

function firstUrl(text: string): string | null {
  const match = text.match(/https?:\/\/[^\s"'<>]+/i);
  return match?.[0] ?? null;
}

export function createGitDeliveryService(deps: GitDeliveryServiceDeps): GitDeliveryService {
  const logger = deps.logger ?? createLogger("GitDeliveryService");
  const nowFn = deps.nowFn ?? (() => Date.now());

  async function runCmd(
    workspaceRoot: string,
    hostId: string,
    argv: string[],
    timeoutMs = 30000,
  ): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
    const res = await deps.hostCaller.runZeroLeakWorker(
      { workspaceRoot, argv, timeoutMs },
      { hostId, timeoutMs: timeoutMs + 5000 },
    );
    return {
      exitCode: res.exitCode,
      stdout: res.stdoutSnippet.trim(),
      stderr: res.stderrSnippet.trim(),
      timedOut: res.timedOut,
    };
  }

  async function getManagedWorktree(pipelineId: string): Promise<ManagedWorktreeMetadata | null> {
    try {
      const value = await deps.coreBridgeService.kvGet<ManagedWorktreeMetadata>(worktreeKvKey(pipelineId));
      return value ?? null;
    } catch {
      return null;
    }
  }

  async function saveManagedWorktree(pipelineId: string, meta: ManagedWorktreeMetadata): Promise<void> {
    try {
      await deps.coreBridgeService.kvSet(worktreeKvKey(pipelineId), meta);
    } catch (error) {
      logger.warn("saveManagedWorktree", "Failed to persist managed worktree metadata", {
        pipelineId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function provisionWorktree(input: ProvisionWorktreeInput): Promise<ManagedWorktreeMetadata | null> {
    const policy = await deps.getGitDeliverySettings();
    if (!shouldIsolateWorktree(input.routeKind, input.workType, policy)) {
      return null;
    }
    const branchName = buildFeatureBranchName(policy.branchPrefix, input.routeKind, input.title, input.runId);
    const worktreeName = "go-" + sanitizeGitBranchSegment(input.title).slice(0, 24);
    const created = await deps.coreBridgeService.createManagedWorktree({
      projectId: input.projectId,
      ...(input.hostId !== null ? { hostId: input.hostId } : {}),
      branchName,
      name: worktreeName,
    });
    if (!created.ok || created.environmentId === null || created.workspacePath === null) {
      return null;
    }
    const meta: ManagedWorktreeMetadata = {
      managedEnvironmentId: created.environmentId,
      worktreePath: created.workspacePath,
      baseWorkspaceRoot: input.baseWorkspaceRoot,
      branchName: created.branchName ?? branchName,
      hostId: created.hostId ?? input.hostId,
      cleanedUp: false,
      createdAt: nowFn(),
    };
    await saveManagedWorktree(input.pipelineId, meta);
    return meta;
  }

  async function cleanupPipelineWorktree(
    pipelineId: string,
    meta: ManagedWorktreeMetadata,
  ): Promise<boolean> {
    if (meta.cleanedUp) {
      return true;
    }
    const res = await deps.coreBridgeService.cleanupManagedWorktree({
      environmentId: meta.managedEnvironmentId,
    });
    if (res.ok && res.deleted) {
      await saveManagedWorktree(pipelineId, { ...meta, cleanedUp: true });
      if (meta.baseWorkspaceRoot !== null && meta.hostId !== null) {
        try {
          await runCmd(meta.baseWorkspaceRoot, meta.hostId, ["git", "worktree", "prune"], 15000);
        } catch {
          // Prune is best-effort after native BB worktree removal.
        }
      }
      return true;
    }
    logger.warn("cleanupPipelineWorktree", "Managed worktree cleanup did not complete", {
      pipelineId,
      environmentId: meta.managedEnvironmentId,
      error: res.error,
    });
    return false;
  }

  async function deliverAndCleanup(input: DeliverPipelineInput): Promise<GitDeliveryReceipt> {
    const { pipeline, stageThreads } = input;
    const policy = await deps.getGitDeliverySettings();
    const managed = await getManagedWorktree(pipeline.pipelineId);
    const workspaceRoot = managed?.worktreePath ?? pipeline.workspaceRoot;
    const hostId = managed?.hostId ?? pipeline.hostId;

    if (
      pipeline.routeKind === "research" ||
      pipeline.workType === "content-post" ||
      workspaceRoot === null ||
      hostId === null
    ) {
      return {
        ok: true,
        skipped: true,
        branchName: managed?.branchName ?? null,
        baseBranch: policy.baseBranch,
        commitSha: null,
        pushed: false,
        prUrl: null,
        prCommented: false,
        mergedToBase: false,
        branchDeleted: false,
        worktreeCleaned: false,
        summary: "Git delivery skipped (non-code route or no bound repository host).",
      };
    }

    try {
      const gitProbe = await runCmd(workspaceRoot, hostId, ["git", "rev-parse", "--is-inside-work-tree"], 10000);
      if (gitProbe.exitCode !== 0 || gitProbe.stdout !== "true") {
        return {
          ok: true,
          skipped: true,
          branchName: null,
          baseBranch: policy.baseBranch,
          commitSha: null,
          pushed: false,
          prUrl: null,
          prCommented: false,
          mergedToBase: false,
          branchDeleted: false,
          worktreeCleaned: false,
          summary: "Git delivery skipped (workspace is not a git repository).",
        };
      }

      const branchRes = await runCmd(workspaceRoot, hostId, ["git", "rev-parse", "--abbrev-ref", "HEAD"], 10000);
      let activeBranch = branchRes.exitCode === 0 && branchRes.stdout !== "" && branchRes.stdout !== "HEAD"
        ? branchRes.stdout
        : (managed?.branchName ?? policy.baseBranch);

      // Ensure feature branch if configured and still sitting on baseBranch inside a shared checkout.
      if (
        policy.branchStrategy === "feature-branch" &&
        activeBranch === policy.baseBranch
      ) {
        const desiredBranch = buildFeatureBranchName(
          policy.branchPrefix,
          pipeline.routeKind,
          pipeline.title,
          pipeline.runId,
        );
        const createdBranch = await runCmd(workspaceRoot, hostId, ["git", "checkout", "-b", desiredBranch], 15000);
        if (createdBranch.exitCode === 0) {
          activeBranch = desiredBranch;
        }
      }

      // Check for uncommitted work and auto-commit when enabled.
      let commitSha: string | null = null;
      const statusRes = await runCmd(workspaceRoot, hostId, ["git", "status", "--porcelain"], 15000);
      if (statusRes.exitCode === 0 && statusRes.stdout !== "" && policy.autoCommit) {
        await runCmd(workspaceRoot, hostId, ["git", "add", "-A"], 15000);
        const commitMsg = buildConventionalCommitMessage(pipeline.routeKind, pipeline.title, pipeline.runId);
        const commitRes = await runCmd(workspaceRoot, hostId, ["git", "commit", "-m", commitMsg], 30000);
        if (commitRes.exitCode !== 0) {
          return {
            ok: false,
            skipped: false,
            branchName: activeBranch,
            baseBranch: policy.baseBranch,
            commitSha: null,
            pushed: false,
            prUrl: null,
            prCommented: false,
            mergedToBase: false,
            branchDeleted: false,
            worktreeCleaned: false,
            summary: "Auto-commit failed on " + activeBranch + ": " + (commitRes.stderr || commitRes.stdout),
            error: commitRes.stderr || commitRes.stdout || "git commit failed",
          };
        }
      }

      const headShaRes = await runCmd(workspaceRoot, hostId, ["git", "rev-parse", "--short", "HEAD"], 10000);
      if (headShaRes.exitCode === 0 && headShaRes.stdout !== "") {
        commitSha = headShaRes.stdout;
      }

      const remoteRes = await runCmd(workspaceRoot, hostId, ["git", "remote", "get-url", "origin"], 10000);
      const hasOriginRemote = remoteRes.exitCode === 0 && remoteRes.stdout !== "";

      let pushed = false;
      let prUrl: string | null = null;
      let prCommented = false;
      let mergedToBase = false;
      let branchDeleted = false;
      let worktreeCleaned = false;
      const notes: string[] = [];

      if (policy.deliveryTarget === "commit-only") {
        notes.push(`committed on ${activeBranch}${commitSha ? " (" + commitSha + ")" : ""}`);
      } else if (policy.deliveryTarget === "push-branch") {
        if (!hasOriginRemote) {
          notes.push(`local commit on ${activeBranch} (no origin remote configured)`);
        } else {
          const pushRes = await runCmd(workspaceRoot, hostId, ["git", "push", "-u", "origin", activeBranch], 60000);
          if (pushRes.exitCode !== 0) {
            return {
              ok: false,
              skipped: false,
              branchName: activeBranch,
              baseBranch: policy.baseBranch,
              commitSha,
              pushed: false,
              prUrl: null,
              prCommented: false,
              mergedToBase: false,
              branchDeleted: false,
              worktreeCleaned: false,
              summary: "git push failed: " + (pushRes.stderr || pushRes.stdout),
              error: pushRes.stderr || pushRes.stdout || "git push failed",
            };
          }
          pushed = true;
          notes.push(`pushed ${activeBranch}`);
        }
      } else if (policy.deliveryTarget === "open-pr") {
        if (!hasOriginRemote) {
          notes.push(`local commit on ${activeBranch} (PR skipped: no origin remote)`);
        } else {
          const pushRes = await runCmd(workspaceRoot, hostId, ["git", "push", "-u", "origin", activeBranch], 60000);
          if (pushRes.exitCode !== 0) {
            return {
              ok: false,
              skipped: false,
              branchName: activeBranch,
              baseBranch: policy.baseBranch,
              commitSha,
              pushed: false,
              prUrl: null,
              prCommented: false,
              mergedToBase: false,
              branchDeleted: false,
              worktreeCleaned: false,
              summary: "git push before PR failed: " + (pushRes.stderr || pushRes.stdout),
              error: pushRes.stderr || pushRes.stdout || "git push failed",
            };
          }
          pushed = true;
          const prArgs = [
            "gh",
            "pr",
            "create",
            "--base",
            policy.baseBranch,
            "--head",
            activeBranch,
            "--title",
            pipeline.title.slice(0, 120),
            "--body",
            buildPrBody({ pipeline, stageThreads, branchName: activeBranch, baseBranch: policy.baseBranch }),
            ...(policy.prDraft ? ["--draft"] : []),
          ];
          const prRes = await runCmd(workspaceRoot, hostId, prArgs, 45000);
          prUrl = firstUrl(prRes.stdout) ?? firstUrl(prRes.stderr);
          if (prRes.exitCode === 0 && prUrl !== null) {
            notes.push(`PR opened: ${prUrl}`);
            if (policy.prAutoComment) {
              const commentRes = await runCmd(
                workspaceRoot,
                hostId,
                ["gh", "pr", "comment", prUrl, "--body", buildPrReviewComment({ pipeline, stageThreads })],
                30000,
              );
              if (commentRes.exitCode === 0) {
                prCommented = true;
                notes.push("PR evidence comment posted");
              }
            }
          } else {
            notes.push(`branch ${activeBranch} pushed (gh pr create note: ${(prRes.stderr || prRes.stdout).slice(0, 120)})`);
          }
        }
      } else if (policy.deliveryTarget === "merge-to-main-and-push") {
        const mergeTargetRoot = managed?.baseWorkspaceRoot ?? workspaceRoot;
        if (activeBranch !== policy.baseBranch) {
          const checkoutRes = await runCmd(mergeTargetRoot, hostId, ["git", "checkout", policy.baseBranch], 20000);
          if (checkoutRes.exitCode !== 0) {
            return {
              ok: false,
              skipped: false,
              branchName: activeBranch,
              baseBranch: policy.baseBranch,
              commitSha,
              pushed: false,
              prUrl: null,
              prCommented: false,
              mergedToBase: false,
              branchDeleted: false,
              worktreeCleaned: false,
              summary: `Failed to checkout ${policy.baseBranch}: ${checkoutRes.stderr || checkoutRes.stdout}`,
              error: checkoutRes.stderr || checkoutRes.stdout || "git checkout baseBranch failed",
            };
          }
          const mergeRes = await runCmd(
            mergeTargetRoot,
            hostId,
            ["git", "merge", "--no-ff", activeBranch, "-m", `merge: ${pipeline.title.slice(0, 72)} (${pipeline.runId})`],
            30000,
          );
          if (mergeRes.exitCode !== 0) {
            await runCmd(mergeTargetRoot, hostId, ["git", "merge", "--abort"], 15000).catch(() => undefined);
            return {
              ok: false,
              skipped: false,
              branchName: activeBranch,
              baseBranch: policy.baseBranch,
              commitSha,
              pushed: false,
              prUrl: null,
              prCommented: false,
              mergedToBase: false,
              branchDeleted: false,
              worktreeCleaned: false,
              summary: `Merge conflict merging ${activeBranch} into ${policy.baseBranch}; merge aborted safely.`,
              error: mergeRes.stderr || mergeRes.stdout || "git merge conflict",
            };
          }
          mergedToBase = true;
          const mergedSha = await runCmd(mergeTargetRoot, hostId, ["git", "rev-parse", "--short", "HEAD"], 10000);
          if (mergedSha.exitCode === 0 && mergedSha.stdout !== "") {
            commitSha = mergedSha.stdout;
          }
          notes.push(`merged ${activeBranch} → ${policy.baseBranch} (${commitSha ?? "ok"})`);
        } else {
          mergedToBase = true;
          notes.push(`committed on ${policy.baseBranch} (${commitSha ?? "ok"})`);
        }

        if (hasOriginRemote) {
          const pushMainRes = await runCmd(mergeTargetRoot, hostId, ["git", "push", "origin", policy.baseBranch], 60000);
          if (pushMainRes.exitCode !== 0) {
            return {
              ok: false,
              skipped: false,
              branchName: activeBranch,
              baseBranch: policy.baseBranch,
              commitSha,
              pushed: false,
              prUrl: null,
              prCommented: false,
              mergedToBase,
              branchDeleted: false,
              worktreeCleaned: false,
              summary: `Merged locally into ${policy.baseBranch}, but push to origin failed: ${pushMainRes.stderr || pushMainRes.stdout}`,
              error: pushMainRes.stderr || pushMainRes.stdout || "git push main failed",
            };
          }
          pushed = true;
          notes.push(`pushed origin/${policy.baseBranch}`);
        } else {
          notes.push("origin remote absent; merged cleanly locally");
        }

        // Remove managed worktree BEFORE deleting the merged branch so git doesn't complain it's checked out.
        if (managed !== null && shouldAutoCleanupWorktreeAfterDelivery(policy, { ok: true, pushed, mergedToBase })) {
          worktreeCleaned = await cleanupPipelineWorktree(pipeline.pipelineId, managed);
          if (worktreeCleaned) {
            notes.push("BB worktree cleaned");
          }
        }

        if (policy.deleteBranchAfterMerge && activeBranch !== policy.baseBranch) {
          const delLocal = await runCmd(mergeTargetRoot, hostId, ["git", "branch", "-d", activeBranch], 15000);
          if (delLocal.exitCode === 0) {
            branchDeleted = true;
            notes.push(`deleted branch ${activeBranch}`);
          }
        }
      }

      // Cleanup managed worktree for push-branch / open-pr once safely pushed.
      if (
        managed !== null &&
        !worktreeCleaned &&
        shouldAutoCleanupWorktreeAfterDelivery(policy, { ok: true, pushed, mergedToBase })
      ) {
        worktreeCleaned = await cleanupPipelineWorktree(pipeline.pipelineId, managed);
        if (worktreeCleaned) {
          notes.push("BB worktree cleaned");
        }
      } else if (managed !== null && !worktreeCleaned && policy.autoCleanupWorktree) {
        notes.push("BB worktree kept (unpushed local commit)");
      }

      return {
        ok: true,
        skipped: false,
        branchName: activeBranch,
        baseBranch: policy.baseBranch,
        commitSha,
        pushed,
        prUrl,
        prCommented,
        mergedToBase,
        branchDeleted,
        worktreeCleaned,
        summary: "Git delivery: " + notes.join(" · "),
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      logger.error("deliverAndCleanup", "Git delivery failed", {
        pipelineId: pipeline.pipelineId,
        error: msg,
      });
      return {
        ok: false,
        skipped: false,
        branchName: managed?.branchName ?? null,
        baseBranch: policy.baseBranch,
        commitSha: null,
        pushed: false,
        prUrl: null,
        prCommented: false,
        mergedToBase: false,
        branchDeleted: false,
        worktreeCleaned: false,
        summary: "Git delivery error: " + msg,
        error: msg,
      };
    }
  }

  async function cleanupStaleWorktrees(options?: {
    projectId?: string;
    hostId?: string;
    dryRun?: boolean;
  }): Promise<CleanupStaleWorktreesResult> {
    const worktrees = await deps.coreBridgeService.listManagedWorktrees({
      ...(options?.projectId !== undefined ? { projectId: options.projectId } : {}),
      ...(options?.hostId !== undefined ? { hostId: options.hostId } : {}),
      limit: 100,
    });
    const activeIds = deps.listActiveManagedEnvironmentIds?.() ?? new Set<string>();
    const goWorktrees = worktrees.filter(
      (wt) => (wt.name ?? "").startsWith("go-") && wt.status !== "destroyed",
    );
    let cleaned = 0;
    let keptActive = 0;
    const cleanedEnvironmentIds: string[] = [];
    const errors: string[] = [];

    for (const wt of goWorktrees) {
      if (activeIds.has(wt.environmentId)) {
        keptActive += 1;
        continue;
      }
      if (options?.dryRun === true) {
        cleanedEnvironmentIds.push(wt.environmentId);
        cleaned += 1;
        continue;
      }
      const res = await deps.coreBridgeService.cleanupManagedWorktree({ environmentId: wt.environmentId });
      if (res.ok && res.deleted) {
        cleaned += 1;
        cleanedEnvironmentIds.push(wt.environmentId);
      } else {
        errors.push(`${wt.environmentId}: ${res.error ?? "cleanup failed"}`);
      }
    }

    return {
      scanned: goWorktrees.length,
      cleaned,
      keptActive,
      cleanedEnvironmentIds,
      errors,
    };
  }

  return {
    provisionWorktree,
    getManagedWorktree,
    deliverAndCleanup,
    cleanupStaleWorktrees,
  };
}
