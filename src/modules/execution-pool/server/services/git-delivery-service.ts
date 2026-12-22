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
  TRANSIENT_GIT_STEP_MARKER,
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
  > & Partial<Pick<CoreBridgeService, "resolveEnvironmentWorkspace">>;
  hostCaller: Pick<ExecutionHostCaller, "runZeroLeakWorker"> & Partial<Pick<ExecutionHostCaller, "scanAddedSecrets">>;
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
const EMPTY_TREE_SHA1 = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const EMPTY_TREE_SHA256 = "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321";
const GIT_OID_RE = /^[0-9a-f]{40,64}$/i;

function worktreeKvKey(pipelineId: string): string {
  return WORKTREE_KV_PREFIX + pipelineId;
}

function firstUrl(text: string): string | null {
  const match = text.match(/https?:\/\/[^\s"'<>]+/i);
  return match?.[0] ?? null;
}

function gitStepFailure(
  step: string,
  result: { exitCode: number | null; stderr: string; timedOut: boolean },
): string {
  const outcome = result.timedOut
    ? "timed out"
    : result.exitCode === null ? "did not complete" : "exited " + String(result.exitCode);
  return TRANSIENT_GIT_STEP_MARKER + ": " + step + " " + outcome +
    (result.stderr === "" ? "" : ": " + result.stderr);
}

export function createGitDeliveryService(deps: GitDeliveryServiceDeps): GitDeliveryService {
  const logger = deps.logger ?? createLogger("GitDeliveryService");
  const nowFn = deps.nowFn ?? (() => Date.now());

  async function runCmd(
    workspaceRoot: string,
    hostId: string,
    argv: string[],
    timeoutMs = 30000,
    options?: { requireCompleteStdout?: boolean },
  ): Promise<{
    exitCode: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    stdoutTruncated: boolean;
  }> {
    const res = await deps.hostCaller.runZeroLeakWorker(
      { workspaceRoot, argv, timeoutMs },
      { hostId, timeoutMs: timeoutMs + 5000 },
    );
    if (res.stdoutTruncated === true && options?.requireCompleteStdout === true) {
      throw new Error(
        "output_truncated: stdout from " + argv[0] + " " + argv.slice(1, 3).join(" ") +
          " exceeded the bounded worker capture, so it was not parsed as a complete result",
      );
    }
    return {
      // A step cut off by its time limit did not finish, whatever exit code came back.
      exitCode: res.timedOut ? null : res.exitCode,
      stdout: res.stdoutSnippet.trim(),
      stderr: res.stderrSnippet.trim(),
      timedOut: res.timedOut,
      stdoutTruncated: res.stdoutTruncated === true,
    };
  }

  function formatSecretScanGate(scan: {
    findingCount: number;
    findings: ReadonlyArray<{ file: string; line: number; rule: string; commit?: string }>;
    scanErrorCount: number;
    scanErrors: readonly string[];
  }, scope = "changes to be committed", advice = ""): string | null {
    if (scan.findingCount > 0) {
      const locations = scan.findings
        .slice(0, 10)
        .map((finding) => finding.file + ":" + String(finding.line) + " (" + finding.rule +
          (finding.commit === undefined ? "" : ", commit " + finding.commit) + ")");
      return "secret scan found " + String(scan.findingCount) + " possible secret(s) in " + scope +
        advice + ": " + locations.join(", ") + (scan.findingCount > locations.length ? ", …" : "");
    }
    if (scan.scanErrorCount > 0) {
      return "secret scan could not check all " + scope + ": " +
        scan.scanErrors.slice(0, 3).join("; ");
    }
    return null;
  }

  /**
   * Reads the changed files before anything is staged, so an ordinary refusal leaves the index as
   * it was. It also reads new files as they are on disk, before a filter such as Git LFS replaces
   * them with a pointer.
   */
  async function scanBeforeStaging(workspaceRoot: string, hostId: string, hasHead: boolean): Promise<string | null> {
    if (deps.hostCaller.scanAddedSecrets === undefined) {
      return null;
    }
    try {
      return formatSecretScanGate(await deps.hostCaller.scanAddedSecrets(
        // Staging replaces the index with the files, so stale staged content is no reason to refuse.
        { workspaceRoot, target: "worktree", hasHead, includeIndex: false, timeoutMs: 60000 },
        { hostId, timeoutMs: 65000 },
      ));
    } catch (error) {
      return "secret scan before staging failed: " + (error instanceof Error ? error.message : String(error));
    }
  }

  async function scanTreeBeforeAutoCommit(
    workspaceRoot: string,
    hostId: string,
    baseRef: string,
    treeSha: string,
    hasHead: boolean,
  ): Promise<string | null> {
    if (deps.hostCaller.scanAddedSecrets === undefined) {
      return null;
    }
    try {
      const scan = await deps.hostCaller.scanAddedSecrets(
        {
          workspaceRoot,
          target: "commit-range",
          hasHead,
          commitRange: baseRef + ".." + treeSha,
          timeoutMs: 60000,
        },
        { hostId, timeoutMs: 65000 },
      );
      return formatSecretScanGate(scan);
    } catch (error) {
      return "secret scan before auto-commit failed: " + (error instanceof Error ? error.message : String(error));
    }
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

  type GitStepResult = Awaited<ReturnType<typeof runCmd>>;
  type StageAndCommitOutcome =
    | { kind: "committed" | "nothing-to-commit" }
    | { kind: "refused"; reason: string }
    | { kind: "commit-failed"; stderr: string; stdout: string };

  function emptyTreeFor(oid: string): string {
    return oid.length === 64 ? EMPTY_TREE_SHA256 : EMPTY_TREE_SHA1;
  }

  async function resolveOid(
    workspaceRoot: string,
    hostId: string,
    rev: string,
  ): Promise<string | null> {
    const res = await runCmd(
      workspaceRoot,
      hostId,
      ["git", "rev-parse", "--verify", "--quiet", rev],
      10000,
      { requireCompleteStdout: true },
    );
    if (res.exitCode === 0 && GIT_OID_RE.test(res.stdout)) {
      return res.stdout;
    }
    // --verify --quiet exits 1 without output for a name that does not exist (an unborn HEAD).
    if (res.exitCode === 1 && !res.timedOut && res.stdout === "") {
      return null;
    }
    throw new Error(gitStepFailure("git rev-parse --verify " + rev, res));
  }

  /**
   * Stages the work in the repository's own index and records it with a plain `git commit`, so the
   * index lock, the hooks and a concurrent commit behave as git defines. The scan reads the exact
   * tree that was staged. Nothing is taken back after a refusal: undoing a shared index or HEAD can
   * destroy another process's work. Content that a hook or another process adds after the scan is
   * caught by `pushScannedBranch`, the only way out of the machine.
   */
  async function stageScanAndCommit(
    workspaceRoot: string,
    hostId: string,
    commitMsg: string,
  ): Promise<StageAndCommitOutcome> {
    const oldHead = await resolveOid(workspaceRoot, hostId, "HEAD");
    const fileGate = await scanBeforeStaging(workspaceRoot, hostId, oldHead !== null);
    if (fileGate !== null) {
      return { kind: "refused", reason: fileGate + "; nothing was staged or committed" };
    }
    const addRes = await runCmd(workspaceRoot, hostId, ["git", "add", "-A"], 15000);
    if (addRes.exitCode !== 0) {
      throw new Error(gitStepFailure("git add -A", addRes));
    }
    const staged = await runCmd(workspaceRoot, hostId, ["git", "write-tree"], 15000, { requireCompleteStdout: true });
    if (staged.exitCode !== 0 || !GIT_OID_RE.test(staged.stdout)) {
      throw new Error(gitStepFailure("git write-tree", staged));
    }
    const stagedTree = staged.stdout;
    const baseRef = oldHead ?? emptyTreeFor(stagedTree);
    const baseTree = oldHead === null ? baseRef : await resolveOid(workspaceRoot, hostId, oldHead + "^{tree}");
    if (baseTree === stagedTree) {
      return { kind: "nothing-to-commit" };
    }

    const treeGate = await scanTreeBeforeAutoCommit(workspaceRoot, hostId, baseRef, stagedTree, oldHead !== null);
    if (treeGate !== null) {
      return { kind: "refused", reason: treeGate + "; nothing was committed and the changes stay staged" };
    }

    const commitRes = await runCmd(workspaceRoot, hostId, ["git", "commit", "-m", commitMsg], 30000);
    if (commitRes.exitCode !== 0) {
      if (commitRes.timedOut || /index\.lock/i.test(commitRes.stderr)) {
        throw new Error(gitStepFailure("git commit", commitRes));
      }
      return { kind: "commit-failed", stderr: commitRes.stderr, stdout: commitRes.stdout };
    }
    return { kind: "committed" };
  }

  /**
   * Commits the push destination reports as its own right now. Local tracking refs are no proof:
   * they can be stale or describe another server. A commit that is missing locally is fetched, so
   * the scan starts from it instead of from the whole history.
   */
  async function listDestinationCommits(
    workspaceRoot: string,
    hostId: string,
    branches: readonly string[],
  ): Promise<{ ok: true; commits: string[] } | { ok: false; error: string }> {
    const complete = { requireCompleteStdout: true };
    const fail = (step: string, res: { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }) =>
      ({ ok: false as const, error: res.timedOut ? gitStepFailure(step, res) : step + " failed: " + (res.stderr || res.stdout) });
    const pushUrls = await runCmd(workspaceRoot, hostId, ["git", "remote", "get-url", "--push", "--all", "origin"], 10000, complete);
    const fetchUrl = await runCmd(workspaceRoot, hostId, ["git", "remote", "get-url", "origin"], 10000, complete);
    if (pushUrls.exitCode !== 0) return fail("git remote get-url --push origin", pushUrls);
    if (fetchUrl.exitCode !== 0) return fail("git remote get-url origin", fetchUrl);
    // Several destinations can hold different commits, so nothing counts as already sent.
    if (pushUrls.stdout.includes("\n")) return { ok: true, commits: [] };
    const destination = pushUrls.stdout === fetchUrl.stdout ? "origin" : pushUrls.stdout;
    const refs = [...new Set(branches)].map((branch) => "refs/heads/" + branch);
    const advertised = await runCmd(workspaceRoot, hostId, ["git", "ls-remote", destination, "HEAD", ...refs], 30000);
    if (advertised.exitCode !== 0) return fail("git ls-remote origin", advertised);
    const commits = new Map<string, string>();
    for (const line of advertised.stdout.split(/\r?\n/)) {
      const match = /^([0-9a-f]{40,64})\t(\S+)$/.exec(line);
      if (match !== null && (match[2] === "HEAD" || refs.includes(match[2] ?? ""))) {
        commits.set(match[1] ?? "", match[2] ?? "");
      }
    }
    for (const [commit, ref] of commits) {
      if (await resolveOid(workspaceRoot, hostId, commit + "^{commit}") !== null) continue;
      // The empty refmap keeps the fetch off refs/remotes/*: several runs share one repository, and
      // git refuses to move a tracking ref that another fetch moved meanwhile.
      const fetchArgs = ["--quiet", "--no-tags", "--refmap=", "--no-recurse-submodules", destination, ref];
      let fetched = await runCmd(workspaceRoot, hostId, ["git", "fetch", "--no-write-fetch-head", ...fetchArgs], 60000);
      if (fetched.exitCode === 129) {
        // Git before 2.29 does not know the option and only prints its usage.
        fetched = await runCmd(workspaceRoot, hostId, ["git", "fetch", ...fetchArgs], 60000);
      }
      if (fetched.exitCode !== 0) return fail("git fetch origin " + ref, fetched);
      // The branch can move between the two calls; an unknown commit only widens the scan.
      if (await resolveOid(workspaceRoot, hostId, commit + "^{commit}") === null) commits.delete(commit);
    }
    return { ok: true, commits: [...commits.keys()] };
  }

  /**
   * Scans message, file names and content of every commit that pushing `branch` to `targetBranch`
   * would send, and returns the scanned commit. A finding, a failed or incomplete scan and an
   * unreadable branch all refuse. Not covered: Git LFS objects a worker committed itself, and
   * commits inside submodules.
   */
  async function scanOutgoingCommits(
    workspaceRoot: string,
    hostId: string,
    branch: string,
    targetBranch: string,
    baseBranch: string,
  ): Promise<{ ok: true; commit: string } | { ok: false; error: string }> {
    const refuse = (error: string) => ({ ok: false as const, error: "nothing was pushed: " + error });
    const commit = await resolveOid(workspaceRoot, hostId, "refs/heads/" + branch + "^{commit}");
    if (commit === null) {
      return refuse("branch " + branch + " does not point at a commit");
    }
    const known = await listDestinationCommits(workspaceRoot, hostId, [targetBranch, baseBranch]);
    if (!known.ok) return known;
    try {
      const gate = formatSecretScanGate(
        await deps.hostCaller.scanAddedSecrets!(
          { workspaceRoot, target: "unpushed-commits", commit, excludeCommits: known.commits, timeoutMs: 120000 },
          { hostId, timeoutMs: 125000 },
        ),
        "commits of branch " + branch + " that are not on origin yet",
        ". Remove each value from the listed commit itself, not only from the latest version of the file",
      );
      return gate === null ? { ok: true, commit } : refuse(gate);
    } catch (error) {
      return refuse("secret scan failed: " + (error instanceof Error ? error.message : String(error)));
    }
  }

  /**
   * The only way delivery pushes. Sends exactly the scanned commit, so nothing committed meanwhile
   * leaves the machine, and no tags, whose messages the scan does not read.
   */
  async function pushScannedBranch(
    workspaceRoot: string,
    hostId: string,
    branch: string,
    baseBranch: string,
    options?: { setUpstream?: boolean },
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const setUpstream = options?.setUpstream === true;
    let source = branch;
    if (deps.hostCaller.scanAddedSecrets !== undefined) {
      const scanned = await scanOutgoingCommits(workspaceRoot, hostId, branch, branch, baseBranch);
      if (!scanned.ok) return scanned;
      source = scanned.commit + ":refs/heads/" + branch;
    }
    const pushRes = await runCmd(
      workspaceRoot,
      hostId,
      source === branch
        ? ["git", "push", ...(setUpstream ? ["-u"] : []), "origin", branch]
        : ["git", "push", "--no-follow-tags", "origin", source],
      60000,
    );
    if (pushRes.exitCode !== 0) {
      return {
        ok: false,
        error: pushRes.timedOut
          ? gitStepFailure("git push", pushRes)
          : pushRes.stderr || pushRes.stdout || "git push failed",
      };
    }
    if (setUpstream && source !== branch) {
      // Convenience for people who continue in this checkout; delivery does not depend on it.
      await runCmd(
        workspaceRoot,
        hostId,
        ["git", "branch", "--set-upstream-to=origin/" + branch, branch],
        10000,
      ).catch(() => undefined);
    }
    return { ok: true };
  }

  async function deliverAndCleanup(input: DeliverPipelineInput): Promise<GitDeliveryReceipt> {
    const { pipeline, stageThreads } = input;
    const policy = await deps.getGitDeliverySettings();
    const managed = await getManagedWorktree(pipeline.pipelineId);
    let workspaceRoot = managed?.worktreePath ?? pipeline.workspaceRoot;
    let hostId = managed?.hostId ?? pipeline.hostId;

    if (pipeline.routeKind === "research" || pipeline.workType === "content-post") {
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
        summary: "Git delivery skipped (non-code route).",
      };
    }

    try {
      if (managed === null && pipeline.environmentId !== null) {
        if (!deps.coreBridgeService.resolveEnvironmentWorkspace) {
          throw new Error("Cannot verify the delivery environment workspace");
        }
        const target = await deps.coreBridgeService.resolveEnvironmentWorkspace({ environmentId: pipeline.environmentId });
        if (target.projectId !== null && target.projectId !== pipeline.projectId) {
          throw new Error("Delivery environment belongs to a different project");
        }
        workspaceRoot = target.workspacePath;
        hostId = target.hostId ?? (workspaceRoot === pipeline.workspaceRoot ? pipeline.hostId : null);
      }
      if (!workspaceRoot || !hostId) throw new Error("Delivery environment workspace or host is unresolved");
      const gitProbe = await runCmd(
        workspaceRoot,
        hostId,
        ["git", "rev-parse", "--is-inside-work-tree"],
        10000,
        { requireCompleteStdout: true },
      );
      if (gitProbe.timedOut) {
        throw new Error(gitStepFailure("git rev-parse --is-inside-work-tree", gitProbe));
      }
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

      const branchRes = await runCmd(
        workspaceRoot,
        hostId,
        ["git", "rev-parse", "--abbrev-ref", "HEAD"],
        10000,
        { requireCompleteStdout: true },
      );
      if (branchRes.timedOut) {
        throw new Error(gitStepFailure("git rev-parse --abbrev-ref HEAD", branchRes));
      }
      let activeBranch = branchRes.exitCode === 0 && branchRes.stdout !== "" && branchRes.stdout !== "HEAD"
        ? branchRes.stdout
        : (managed?.branchName ?? policy.baseBranch);

      // Git prints `heads/<name>` when a tag or a remote has the same name as the branch.
      if (branchRes.exitCode === 0 && activeBranch.startsWith("heads/")) {
        const fullRef = await runCmd(workspaceRoot, hostId, ["git", "symbolic-ref", "--quiet", "HEAD"], 10000, { requireCompleteStdout: true });
        if (fullRef.exitCode === 0 && fullRef.stdout.startsWith("refs/heads/")) {
          activeBranch = fullRef.stdout.slice("refs/heads/".length);
        }
      }

      // A commit on a detached HEAD belongs to no branch: pushing another branch would leave it
      // behind and worktree cleanup would lose it. Give it a branch of its own first.
      if (branchRes.exitCode === 0 && branchRes.stdout === "HEAD") {
        const detachedAt = await runCmd(
          workspaceRoot,
          hostId,
          ["git", "rev-parse", "--short", "HEAD"],
          10000,
          { requireCompleteStdout: true },
        );
        if (detachedAt.exitCode !== 0 || detachedAt.stdout === "") {
          throw new Error(gitStepFailure("git rev-parse --short HEAD", detachedAt));
        }
        const rescueBranch = buildFeatureBranchName(
          policy.branchPrefix,
          pipeline.routeKind,
          pipeline.title,
          pipeline.runId,
        ) + "-detached-" + detachedAt.stdout;
        const rescued = await runCmd(workspaceRoot, hostId, ["git", "checkout", "-b", rescueBranch], 15000);
        if (rescued.exitCode !== 0) {
          const step = "git checkout -b " + rescueBranch;
          throw new Error(rescued.timedOut
            ? gitStepFailure(step, rescued)
            : step + " failed: " + (rescued.stderr || rescued.stdout || "unknown error"));
        }
        activeBranch = rescueBranch;
      }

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
        } else if (policy.deliveryTarget !== "merge-to-main-and-push") {
          // Going on would commit to, and possibly push, the base branch. A merge delivery ends
          // there anyway, and its own retry finds the feature branch already created.
          const step = "git checkout -b " + desiredBranch;
          throw new Error(createdBranch.timedOut
            ? gitStepFailure(step, createdBranch)
            : step + " failed: " + (createdBranch.stderr || createdBranch.stdout || "unknown error"));
        }
      }

      // Check for uncommitted work and auto-commit when enabled.
      let commitSha: string | null = null;
      const statusRes = await runCmd(
        workspaceRoot,
        hostId,
        ["git", "status", "--porcelain"],
        15000,
      );
      if (policy.autoCommit && statusRes.exitCode !== 0) {
        // Skipping the commit would report unsaved work as delivered.
        throw new Error(gitStepFailure("git status --porcelain", statusRes));
      }
      // Only presence matters here. Git enumerates the paths itself when staging.
      if (statusRes.exitCode === 0 && (statusRes.stdoutTruncated || statusRes.stdout !== "") && policy.autoCommit) {
        // Files can appear after Stage-0 (later checks, review or judge agents). The staged tree is
        // scanned on the host before the commit; a finding or an incomplete scan refuses the commit
        // and reports only file, line and rule.
        const refuseCommit = (reason: string): GitDeliveryReceipt => ({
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
          summary: "Auto-commit refused on " + activeBranch + ": " + reason,
          error: reason,
        });
        const commitMsg = buildConventionalCommitMessage(pipeline.routeKind, pipeline.title, pipeline.runId);
        const failCommit = (stderr: string, stdout: string): GitDeliveryReceipt => ({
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
          summary: "Auto-commit failed on " + activeBranch + ": " + (stderr || stdout),
          error: stderr || stdout || "git commit failed",
        });

        if (deps.hostCaller.scanAddedSecrets === undefined) {
          const addRes = await runCmd(workspaceRoot, hostId, ["git", "add", "-A"], 15000);
          if (addRes.exitCode !== 0) {
            throw new Error(gitStepFailure("git add -A", addRes));
          }
          const commitRes = await runCmd(workspaceRoot, hostId, ["git", "commit", "-m", commitMsg], 30000);
          if (commitRes.exitCode !== 0) {
            return failCommit(commitRes.stderr, commitRes.stdout);
          }
        } else {
          const committed = await stageScanAndCommit(workspaceRoot, hostId, commitMsg);
          if (committed.kind === "refused") {
            return refuseCommit(committed.reason);
          }
          if (committed.kind === "commit-failed") {
            return failCommit(committed.stderr, committed.stdout);
          }
        }
      }

      const headShaRes = await runCmd(
        workspaceRoot,
        hostId,
        ["git", "rev-parse", "--short", "HEAD"],
        10000,
        { requireCompleteStdout: true },
      );
      if (headShaRes.exitCode === 0 && headShaRes.stdout !== "") {
        commitSha = headShaRes.stdout;
      }

      const remoteRes = await runCmd(
        workspaceRoot,
        hostId,
        ["git", "remote", "get-url", "origin"],
        10000,
        { requireCompleteStdout: true },
      );
      if (remoteRes.timedOut) {
        throw new Error(gitStepFailure("git remote get-url origin", remoteRes));
      }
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
          const pushRes = await pushScannedBranch(workspaceRoot, hostId, activeBranch, policy.baseBranch, { setUpstream: true });
          if (!pushRes.ok) {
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
              summary: "git push failed: " + pushRes.error,
              error: pushRes.error,
            };
          }
          pushed = true;
          notes.push(`pushed ${activeBranch}`);
        }
      } else if (policy.deliveryTarget === "open-pr") {
        if (!hasOriginRemote) {
          notes.push(`local commit on ${activeBranch} (PR skipped: no origin remote)`);
        } else {
          const pushRes = await pushScannedBranch(workspaceRoot, hostId, activeBranch, policy.baseBranch, { setUpstream: true });
          if (!pushRes.ok) {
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
              summary: "git push before PR failed: " + pushRes.error,
              error: pushRes.error,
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
          prUrl = prRes.stdoutTruncated ? null : firstUrl(prRes.stdout) ?? firstUrl(prRes.stderr);
          if (prRes.exitCode === 0 && prRes.stdoutTruncated) {
            notes.push("PR created but its URL was not parsed because gh stdout was truncated");
          }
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
          // Checked before the merge: a refused commit inside the local base branch would block every
          // later delivery, and rewriting the feature branch could not remove it from there.
          if (hasOriginRemote && deps.hostCaller.scanAddedSecrets !== undefined) {
            const scanned = await scanOutgoingCommits(
              workspaceRoot, hostId, activeBranch, policy.baseBranch, policy.baseBranch,
            );
            if (!scanned.ok) {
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
                summary: `Not merged into ${policy.baseBranch}: ${scanned.error}`,
                error: scanned.error,
              };
            }
          }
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
            ["git", "merge", "--no-ff", "refs/heads/" + activeBranch, "-m", `merge: ${pipeline.title.slice(0, 72)} (${pipeline.runId})`],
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
          const mergedSha = await runCmd(
            mergeTargetRoot,
            hostId,
            ["git", "rev-parse", "--short", "HEAD"],
            10000,
            { requireCompleteStdout: true },
          );
          if (mergedSha.exitCode === 0 && mergedSha.stdout !== "") {
            commitSha = mergedSha.stdout;
          }
          notes.push(`merged ${activeBranch} → ${policy.baseBranch} (${commitSha ?? "ok"})`);
        } else {
          mergedToBase = true;
          notes.push(`committed on ${policy.baseBranch} (${commitSha ?? "ok"})`);
        }

        if (hasOriginRemote) {
          const pushMainRes = await pushScannedBranch(mergeTargetRoot, hostId, policy.baseBranch, policy.baseBranch);
          if (!pushMainRes.ok) {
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
              summary: `Merged locally into ${policy.baseBranch}, but push to origin failed: ${pushMainRes.error}`,
              error: pushMainRes.error,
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
