import { gitDeliverySettingsSchema, type GitDeliverySettings } from "@/src/contracts/pm-schemas";
import { deliveredCommitRef, RUN_PASSPORT_DIR, type RunPullRequest, type RunWorkspaceInput, uncheckedCommitRef } from "@/src/contracts/run-workspace-schemas";
import type { SectionOrProject } from "@/src/contracts/section-schemas";
import { LESSONS_FILE } from "@/src/contracts/v2-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import {
  type CommittedCheck,
  buildConventionalCommitMessage,
  buildFeatureBranchName,
  buildPrBody,
  buildPrReviewComment,
  cardCommitsOf,
  endsInText,
  needsBranchOfItsOwn,
  planDelivery,
  reviewedTreeToKeep,
  shouldAutoCleanupWorktreeAfterDelivery,
  HOOKED_COMMIT_FAILED_MARKER,
  HOOKED_COMMIT_UNKNOWN_MARKER,
  TRANSIENT_GIT_STEP_MARKER,
  UNSET_BASE_BRANCH,
  type DeliveryRunView,
  type DeliveryStageView,
  type GitDeliveryReceipt,
  type MainBranch,
} from "@/src/modules/execution-pool";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { redactForProject } from "@/src/shared/redaction";
import { sectionOfRun } from "../../models/project-notes";
import type { ExecutionHostCaller } from "../repositories/execution-host-client-repo";
import type { RunWorkspaceTarget } from "./run-workspace-service";

/** The run to deliver: what delivery reads of it, and what taking its copy away needs. */
export type DeliveryRun = DeliveryRunView & RunWorkspaceTarget;

export interface DeliverPipelineInput {
  pipeline: DeliveryRun;
  stageThreads: readonly DeliveryStageView[];
  /** Goes into the commit of a run with its own copy, when the project keeps passports. */
  passport?: { path: string; text: string } | null;
  /** Synchronous: no await between the last check and dispatching a publication command. */
  requireActive?: () => void;
  /** Runs the checks on what was committed. Without it, content that commit hooks have changed is not sent. */
  checkCommitted?: () => Promise<CommittedCheck>;
  /**
   * Hears of the pull request as soon as there is one. The copy of the run is taken away later, and once it is gone the
   * run counts as delivered: what was only in the receipt by then would be lost when the hub stops.
   */
  onPullRequest?: (pullRequest: RunPullRequest) => void;
  /** Hears that everything is where it belongs, right before the copy of the run is taken away. */
  onDelivered?: () => void;
}

export type { CommittedCheck };

export interface GitDeliveryServiceDeps {
  coreBridgeService: Partial<Pick<CoreBridgeService, "resolveEnvironmentWorkspace">>;
  hostCaller: Pick<ExecutionHostCaller, "runZeroLeakWorker" | "inspectRunSource"> & Partial<Pick<ExecutionHostCaller, "scanAddedSecrets" | "addRunPassport" | "splitCommitByCards">>;
  getGitDeliverySettings: (section: SectionOrProject) => Promise<GitDeliverySettings> | GitDeliverySettings;
  /** Removes the run's own working copy after its work was delivered. */
  releaseRunWorkspace?: (run: RunWorkspaceTarget) => Promise<{ released: boolean; reason: string | null }>;
  logger?: StructuredLogger;
}

export interface ReleasedWork {
  root: string;
  hostId: string;
  mainBranch: string;
  /** The commit that brought the work in, as the server named it. */
  merge: string | null;
  /** Null when it is no branch of the run's own, or the settings keep it. */
  runBranch: { name: string; commit: string } | null;
}

export interface GitDeliveryService {
  deliverAndCleanup(input: DeliverPipelineInput): Promise<GitDeliveryReceipt>;
  /**
   * After a release. Brings the main branch of this machine to where the server has it: the owner and the next run begin
   * there, and without it they would not have what was just released. Takes the branch of the run away, here and there,
   * unless somebody has gone on with it. All of it only when the server that "origin" names by now holds the merge.
   * Null when the main branch stands there, otherwise why not. Nothing is written over.
   */
  settleRelease(place: ReleasedWork): Promise<string | null>;
}

/**
 * Everything but the lessons the orchestrator keeps in the folder of the project. In a run that works in that folder they
 * belong to no commit of the run. A reviewed tree is committed as it is: what it holds, the owner chose to include.
 */
const WITHOUT_LESSONS = ["--", ":(top)", ":(top,exclude,glob)**/" + LESSONS_FILE];
const EMPTY_TREE_SHA1 = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const EMPTY_TREE_SHA256 = "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321";
const GIT_OID_RE = /^[0-9a-f]{40,64}$/i;
/** As many runs as may end at the same time, with room to spare. */
const MAX_MERGE_CAS_ATTEMPTS = 5;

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

  type GitStepResult = Awaited<ReturnType<typeof runCmd>>;

  /** Whatever is pushed goes through here. Personal git settings may send tags along, and nobody has looked at those. */
  const push = (root: string, hostId: string, args: readonly string[], timeoutMs: number): Promise<GitStepResult> =>
    runCmd(root, hostId, ["git", "push", "--no-follow-tags", ...args], timeoutMs);

  /**
   * Deletes a branch only while it still ends at `commit`, on the server or, with ".", here: git compares and deletes in one
   * step, and a branch that is open in some folder stays. Nothing is sent, so there is nothing for a hook to look at.
   */
  const deleteBranchAt = (root: string, hostId: string, where: "origin" | ".", branch: string, commit: string): Promise<boolean> =>
    push(root, hostId, ["--no-verify", "--force-with-lease=refs/heads/" + branch + ":" + commit, where, ":refs/heads/" + branch], 30000)
      .then(({ exitCode }) => exitCode === 0, () => false);

  /** The checked files with the passport among them, and its place in the project. */
  interface AddedPassport {
    tree: string;
    path: string;
  }

  type StageAndCommitOutcome =
    | { kind: "committed"; passportMissing: boolean }
    | { kind: "nothing-to-commit" }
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
   * tree that was staged. With `reviewedTree` exactly the checked files are staged, whatever lies in
   * the folder by now; `passport` is the same with the passport of the run, whose file lies in the folder
   * before the project's hooks look at the staged files. Nothing else is taken back after a refusal:
   * undoing a shared index or HEAD can destroy another process's work. Content that a hook or another process adds after the scan is
   * caught by `pushScannedBranch`, the only way out of the machine.
   */
  async function stageScanAndCommit(
    workspaceRoot: string,
    hostId: string,
    commitMsg: string,
    reviewedTree: string | null,
    passport: AddedPassport | null = null,
  ): Promise<StageAndCommitOutcome> {
    const commitTree = passport?.tree ?? reviewedTree;
    const oldHead = await resolveOid(workspaceRoot, hostId, "HEAD");
    const fileGate = await scanBeforeStaging(workspaceRoot, hostId, oldHead !== null);
    if (fileGate !== null) {
      return { kind: "refused", reason: fileGate + "; nothing was staged or committed" };
    }
    const stage = commitTree === null ? ["git", "add", "-A", ...WITHOUT_LESSONS] : ["git", "read-tree", commitTree];
    const stageRes = await runCmd(workspaceRoot, hostId, stage, 15000);
    if (stageRes.exitCode !== 0) {
      throw new Error(gitStepFailure(stage.join(" "), stageRes));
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

    const asStaged = async (file: string): Promise<boolean> =>
      (await runCmd(workspaceRoot, hostId, ["git", "diff-files", "--quiet", "--", file], 10000)).exitCode === 0;
    if (passport !== null) {
      await runCmd(workspaceRoot, hostId, ["git", "checkout-index", "-q", "-u", "--", passport.path], 10000);
    }
    const commitRes = await runCmd(workspaceRoot, hostId, ["git", "commit", "-m", commitMsg], 30000);
    if (commitRes.exitCode !== 0) {
      // Nobody checked this file, so it does not wait in the folder for the next attempt.
      if (passport !== null && await asStaged(passport.path)) {
        await runCmd(workspaceRoot, hostId, ["git", "rm", "-q", "-f", "--", passport.path], 10000);
      }
      if (commitRes.timedOut || /index\.lock/i.test(commitRes.stderr)) {
        throw new Error(gitStepFailure("git commit", commitRes));
      }
      return { kind: "commit-failed", stderr: commitRes.stderr, stdout: commitRes.stdout };
    }
    if (reviewedTree === null) return { kind: "committed", passportMissing: false };
    // Written down first: a delivery that is repeated finds the commit by the second ref and must know that nobody checked it.
    if ((await filesChangedByHooks(workspaceRoot, hostId, stagedTree)).length > 0) {
      await requireGit(workspaceRoot, hostId, ["update-ref", uncheckedCommitRef(reviewedTree), "HEAD"]);
    }
    // A second attempt after a failed push must find this commit instead of making another one.
    await requireGit(workspaceRoot, hostId, ["update-ref", deliveredCommitRef(reviewedTree), "HEAD"]);
    const passportMissing = passport !== null &&
      (await runCmd(workspaceRoot, hostId, ["git", "cat-file", "-e", "HEAD:./" + passport.path], 10000)).exitCode !== 0;
    return { kind: "committed", passportMissing };
  }

  /** Empty only when the commit surely holds the checked content. The passport of the run is no code. */
  async function filesChangedByHooks(root: string, hostId: string, tree: string): Promise<string[]> {
    if (await resolveOid(root, hostId, "HEAD^{tree}") === tree) return [];
    const named = await runCmd(root, hostId, ["git", "diff", "--name-only", tree, "HEAD"], 15000);
    return named.exitCode !== 0 ? ["files git could not name"]
      : named.stdout.split(/\r?\n/).filter((file) => file !== "" && !("/" + file).includes("/" + RUN_PASSPORT_DIR + "/"));
  }

  /**
   * The project's own commit hooks may format files or add some. That is their right, but then other content would be
   * sent than was checked, so the checks run once more on the commit. Null when it may go out, otherwise why not.
   */
  async function faultOfHookedCommit(
    root: string,
    hostId: string,
    reviewedTree: string,
    checkCommitted: DeliverPipelineInput["checkCommitted"],
    notes: string[],
  ): Promise<string | null> {
    const ref = uncheckedCommitRef(reviewedTree);
    if (await resolveOid(root, hostId, ref + "^{commit}") === null) return null;
    const files = await filesChangedByHooks(root, hostId, reviewedTree);
    const named = files.slice(0, 5).join(", ") + (files.length > 5 ? " and " + String(files.length - 5) + " more" : "");
    const result = await checkCommitted?.() ?? { kind: "unknown" as const, reason: "no checks are connected" };
    if (result.kind !== "passed") {
      return (result.kind === "failed" ? HOOKED_COMMIT_FAILED_MARKER : HOOKED_COMMIT_UNKNOWN_MARKER) + " (" + named + "): " + result.reason;
    }
    await requireGit(root, hostId, ["update-ref", "-d", ref]);
    notes.push("the project's commit hooks changed " + named + " after the checks, and the checks passed on the result too");
    return null;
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
  ): Promise<{ ok: true; commits: string[]; heads: ReadonlyMap<string, string> } | { ok: false; error: string }> {
    const complete = { requireCompleteStdout: true };
    const fail = (step: string, res: { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }) =>
      ({ ok: false as const, error: res.timedOut ? gitStepFailure(step, res) : step + " failed: " + (res.stderr || res.stdout) });
    const pushUrls = await runCmd(workspaceRoot, hostId, ["git", "remote", "get-url", "--push", "--all", "origin"], 10000, complete);
    const fetchUrl = await runCmd(workspaceRoot, hostId, ["git", "remote", "get-url", "origin"], 10000, complete);
    if (pushUrls.exitCode !== 0) return fail("git remote get-url --push origin", pushUrls);
    if (fetchUrl.exitCode !== 0) return fail("git remote get-url origin", fetchUrl);
    // Several destinations can hold different commits, so nothing counts as already sent.
    if (pushUrls.stdout.includes("\n")) return { ok: true, commits: [], heads: new Map() };
    const destination = pushUrls.stdout === fetchUrl.stdout ? "origin" : pushUrls.stdout;
    const refs = [...new Set(branches)].map((branch) => "refs/heads/" + branch);
    const advertised = await runCmd(workspaceRoot, hostId, ["git", "ls-remote", destination, "HEAD", ...refs], 30000);
    if (advertised.exitCode !== 0) return fail("git ls-remote origin", advertised);
    const commits = new Map<string, string>();
    const heads = new Map<string, string>();
    for (const line of advertised.stdout.split(/\r?\n/)) {
      const match = /^([0-9a-f]{40,64})\t(\S+)$/.exec(line);
      if (match !== null && (match[2] === "HEAD" || refs.includes(match[2] ?? ""))) {
        commits.set(match[1] ?? "", match[2] ?? "");
        heads.set(match[2] ?? "", match[1] ?? "");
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
    return { ok: true, commits: [...commits.keys()], heads };
  }

  /**
   * Scans message, file names and content of every commit that pushing `branch` to `targetBranch`
   * would send, and returns the scanned commit. `pinned` names the commit when the branch belongs to
   * somebody else, who may have added commits of their own. A finding, a failed or incomplete scan and an
   * unreadable branch all refuse. Not covered: Git LFS objects a worker committed itself, and
   * commits inside submodules.
   */
  async function scanOutgoingCommits(
    workspaceRoot: string,
    hostId: string,
    branch: string,
    targetBranch: string,
    baseBranch: string,
    pinned?: string,
  ): Promise<{ ok: true; commit: string; alreadySent: boolean } | { ok: false; error: string }> {
    const refuse = (error: string) => ({ ok: false as const, error: "nothing was pushed: " + error });
    const commit = pinned ?? await resolveOid(workspaceRoot, hostId, "refs/heads/" + branch + "^{commit}");
    if (commit === null) {
      return refuse("branch " + branch + " does not point at a commit");
    }
    const known = await listDestinationCommits(workspaceRoot, hostId, [targetBranch, baseBranch]);
    if (!known.ok) return known;
    const there = known.heads.get("refs/heads/" + targetBranch);
    if (pinned !== undefined && there !== undefined && await isAncestor(workspaceRoot, hostId, commit, there)) {
      return { ok: true, commit, alreadySent: true };
    }
    try {
      const gate = formatSecretScanGate(
        await deps.hostCaller.scanAddedSecrets!(
          { workspaceRoot, target: "unpushed-commits", commit, excludeCommits: known.commits, timeoutMs: 120000 },
          { hostId, timeoutMs: 125000 },
        ),
        "commits of branch " + branch + " that are not on origin yet",
        ". Remove each value from the listed commit itself, not only from the latest version of the file",
      );
      return gate === null ? { ok: true, commit, alreadySent: false } : refuse(gate);
    } catch (error) {
      return refuse("secret scan failed: " + (error instanceof Error ? error.message : String(error)));
    }
  }

  /**
   * The only way delivery pushes. Names the commit it sent. Sends exactly the scanned commit, so nothing committed meanwhile
   * leaves the machine, and no tags, whose messages the scan does not read.
   */
  async function pushScannedBranch(
    workspaceRoot: string,
    hostId: string,
    branch: string,
    baseBranch: string,
    requireActive: DeliverPipelineInput["requireActive"],
    options?: { setUpstream?: boolean; commit?: string },
  ): Promise<{ ok: true; commit: string | null } | { ok: false; error: string }> {
    const setUpstream = options?.setUpstream === true;
    let commit = options?.commit ?? null;
    let source = commit === null ? branch : commit + ":refs/heads/" + branch;
    if (deps.hostCaller.scanAddedSecrets !== undefined) {
      const scanned = await scanOutgoingCommits(workspaceRoot, hostId, branch, branch, baseBranch, options?.commit);
      if (!scanned.ok) return scanned;
      commit = scanned.commit;
      if (scanned.alreadySent) return { ok: true, commit };
      source = commit + ":refs/heads/" + branch;
    }
    requireActive?.();
    const pushRes = await push(workspaceRoot, hostId, source === branch ? [...(setUpstream ? ["-u"] : []), "origin", branch] : ["origin", source], 60000);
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
    return { ok: true, commit };
  }

  async function isAncestor(workspaceRoot: string, hostId: string, commit: string, of: string): Promise<boolean> {
    return (await runCmd(workspaceRoot, hostId, ["git", "merge-base", "--is-ancestor", commit, of], 15000)).exitCode === 0;
  }

  async function requireGit(root: string, hostId: string, args: readonly string[], timeoutMs = 15000): Promise<string> {
    const result = await runCmd(root, hostId, ["git", ...args], timeoutMs, { requireCompleteStdout: true });
    if (result.exitCode !== 0) throw new Error(gitStepFailure("git " + args.slice(0, 2).join(" "), result));
    return result.stdout;
  }

  /**
   * The only way delivery moves a branch: `from` is where it was seen, null when it must not exist yet. Git refuses when
   * somebody moved it meanwhile, so a commit of another agent or of the owner is never dropped from its branch.
   */
  async function moveBranch(root: string, hostId: string, branch: string, to: string, from: string | null): ReturnType<typeof runCmd> {
    return runCmd(root, hostId, ["git", "update-ref", "refs/heads/" + branch, to, from ?? "0".repeat(to.length)], 15000);
  }

  /**
   * Moves a branch forward to a later commit. A folder that has it open moves along, and git refuses that when it would
   * touch edits or ignored files there. Null when the branch holds the commit now, otherwise why not.
   */
  async function moveForward(
    root: string, hostId: string, branch: string, commit: string, from: string, requireActive?: () => void,
  ): Promise<string | null> {
    const folder = await folderOfBranch(root, hostId, branch);
    requireActive?.();
    const moved = folder === null
      ? await moveBranch(root, hostId, branch, commit, from)
      : await runCmd(folder, hostId, [
        "git", "merge", "--ff-only", "--no-squash", "--no-autostash", "--no-overwrite-ignore", commit,
      ], 30000);
    if (await isAncestor(root, hostId, commit, "refs/heads/" + branch)) return null;
    return branch + (folder === null ? "" : " in " + folder) + " could not take the work (" +
      ((moved.stderr || moved.stdout).split("\n")[0] || "git did not finish").slice(0, 200) + ")";
  }

  async function requireMovedBranch(root: string, hostId: string, branch: string, to: string, from: string | null): Promise<void> {
    const moved = await moveBranch(root, hostId, branch, to, from);
    if (moved.exitCode !== 0) throw new Error("the branch " + branch + " was moved by somebody else, so it was left alone: " + gitStepFailure("git update-ref", moved));
  }

  /**
   * Puts the run's own branch at the commit the checks saw and stands on it. Whatever was committed later or
   * on another branch was never checked: it stays on this machine, on a branch that is named in `notes`.
   */
  async function standOnCheckedCommit(
    root: string,
    hostId: string,
    ownBranch: string,
    checkedCommit: string | null,
    notes: string[],
  ): Promise<void> {
    const ownRef = "refs/heads/" + ownBranch;
    const named = await runCmd(root, hostId, ["git", "symbolic-ref", "--quiet", "HEAD"], 10000);
    if (named.timedOut || named.exitCode === null) throw new Error(gitStepFailure("git symbolic-ref HEAD", named));
    const currentRef = named.exitCode === 0 ? named.stdout : null;
    const head = await resolveOid(root, hostId, "HEAD^{commit}");
    const start = checkedCommit ?? head;
    if (start === null) throw new Error("the run's working copy stands on a branch without commits, so there is nothing to deliver");
    if (currentRef === ownRef && head === start) return;

    const ownAt = await resolveOid(root, hostId, ownRef + "^{commit}");
    const keep = async (commit: string): Promise<string> => {
      const side = ownBranch + "-unchecked-" + commit.slice(0, 12);
      const there = await resolveOid(root, hostId, "refs/heads/" + side + "^{commit}");
      // An earlier attempt made it. Whoever works on it since may have added commits, and those stay.
      if (there !== null && await isAncestor(root, hostId, commit, there)) return side;
      const free = there === null ? side : side + "-" + String(Date.now());
      await requireMovedBranch(root, hostId, free, commit, null);
      return free;
    };
    const kept: string[] = [];
    if (ownAt !== null && !(await isAncestor(root, hostId, ownAt, start))) kept.push(await keep(ownAt));
    if (head !== null && head !== ownAt && !(await isAncestor(root, hostId, head, start))) {
      kept.push(currentRef === null ? await keep(head) : currentRef.replace(/^refs\/heads\//, ""));
    }
    if (kept.length > 0) notes.push("commits that were not checked stay here on " + kept.join(" and "));
    if (ownAt !== start) await requireMovedBranch(root, hostId, ownBranch, start, ownAt);
    if (currentRef !== ownRef) await requireGit(root, hostId, ["symbolic-ref", "HEAD", ownRef]);
    // The index still describes the other commit. The files stay as they are.
    if (head !== start) await requireGit(root, hostId, ["reset", "-q"], 30000);
  }

  /**
   * Merges the run into the base branch without opening that branch anywhere: git builds the merge in its
   * storage, and the folder that has the branch open only moves forward to it. Git refuses that when it
   * would touch edits or ignored files there. `refused` leaves everything as it was.
   */
  async function mergeIntoBase(
    root: string,
    hostId: string,
    runCommit: string,
    baseBranch: string,
    message: string,
    requireActive: DeliverPipelineInput["requireActive"],
  ): Promise<{ kind: "merged"; commit: string } | { kind: "refused"; reason: string } | { kind: "failed"; reason: string }> {
    const baseRef = "refs/heads/" + baseBranch;
    let base = await resolveOid(root, hostId, baseRef + "^{commit}");
    if (base === null) {
      base = await resolveOid(root, hostId, "refs/remotes/origin/" + baseBranch + "^{commit}");
      if (base === null) return { kind: "failed", reason: "the base branch " + baseBranch + " does not exist" };
      requireActive?.();
      await requireMovedBranch(root, hostId, baseBranch, base, null);
    }
    // Runs that end at the same time move the same branch. Whoever comes second merges again.
    for (let attempt = 1; ; attempt += 1) {
      if (await isAncestor(root, hostId, runCommit, base)) {
        // Merged by an earlier attempt. The commit that brought it in is sent, not what the owner added since.
        const since = await requireGit(root, hostId, ["rev-list", "--first-parent", "--ancestry-path", runCommit + ".." + base]);
        const next = since.split(/\r?\n/).filter(Boolean).at(-1) ?? null;
        // Without a merge the run's commit is itself part of the branch, and the next one is somebody else's.
        const broughtInByMerge = next !== null && await resolveOid(root, hostId, next + "^1") !== runCommit;
        return { kind: "merged", commit: broughtInByMerge ? next : runCommit };
      }
      requireActive?.();
      const merged = await runCmd(root, hostId, ["git", "merge-tree", "--write-tree", "--name-only", "--no-messages", base, runCommit], 60000);
      const [tree = "", ...conflicts] = merged.stdout.split(/\r?\n/).filter(Boolean);
      if (merged.exitCode === 1 && conflicts.length > 0) {
        logger.warn("mergeIntoBase", "The work conflicts with the branch", { baseBranch, runCommit, base, attempt, conflicts: conflicts.length });
        return { kind: "failed", reason: "merge conflict with " + baseBranch + " in " + conflicts.slice(0, 20).join(", ") };
      }
      if (merged.exitCode !== 0 || !GIT_OID_RE.test(tree)) throw new Error(gitStepFailure("git merge-tree", merged));
      const commit = await requireGit(root, hostId, ["commit-tree", tree, "-p", base, "-p", runCommit, "-m", message]);

      const reason = await moveForward(root, hostId, baseBranch, commit, base, requireActive);
      if (reason === null) return { kind: "merged", commit };
      const latest: string | null = await resolveOid(root, hostId, baseRef + "^{commit}");
      // A branch that stands where it stood was not taken by somebody else: its folder refuses the work, and would again.
      if (latest === null || latest === base || attempt >= MAX_MERGE_CAS_ATTEMPTS) {
        logger.warn("mergeIntoBase", "The branch did not take the work", { baseBranch, runCommit, attempt, reason });
        return { kind: "refused", reason };
      }
      logger.info("mergeIntoBase", "The branch moved meanwhile; merging again", { baseBranch, runCommit, attempt, seen: base, latest });
      base = latest;
    }
  }

  async function settleRelease({ root, hostId, mainBranch, merge, runBranch }: ReleasedWork): Promise<string | null> {
    const known = await listDestinationCommits(root, hostId, [mainBranch]);
    if (!known.ok) return known.error;
    const there = known.heads.get("refs/heads/" + mainBranch);
    if (there === undefined) return "the server does not say where " + mainBranch + " stands";
    if (merge === null || !await isAncestor(root, hostId, merge, there)) {
      return mainBranch + " on the server that \"origin\" names does not hold the released work, so it may be another server than the one of the pull request";
    }
    const behind = await followServer(root, hostId, mainBranch, there);
    if (runBranch !== null) {
      await deleteBranchAt(root, hostId, "origin", runBranch.name, runBranch.commit);
      await deleteMergedBranch(root, hostId, runBranch.name, mainBranch);
    }
    return behind;
  }

  async function followServer(root: string, hostId: string, branch: string, there: string): Promise<string | null> {
    const here = await resolveOid(root, hostId, "refs/heads/" + branch + "^{commit}");
    // Without the branch here nothing is out of date.
    if (here === null || await isAncestor(root, hostId, there, here)) return null;
    if (!await isAncestor(root, hostId, here, there)) return branch + " has commits here that the server does not have";
    return moveForward(root, hostId, branch, there, here);
  }

  /** The folder that has `branch` checked out: git allows only one, and only there it can take a merge. */
  async function folderOfBranch(workspaceRoot: string, hostId: string, branch: string): Promise<string | null> {
    const list = await runCmd(workspaceRoot, hostId, ["git", "worktree", "list", "--porcelain"], 15000, { requireCompleteStdout: true });
    if (list.exitCode !== 0) throw new Error(gitStepFailure("git worktree list", list));
    const entry = list.stdout.split(/\r?\n\r?\n/).map((block) => block.split(/\r?\n/))
      .find((lines) => lines.includes("branch refs/heads/" + branch));
    return entry?.find((line) => line.startsWith("worktree "))?.slice("worktree ".length) ?? null;
  }

  /**
   * A run that started from a feature branch belongs to it: the pull request of that branch and the
   * next run then see the work. Only a fast-forward is done, so nothing of anybody else is merged or
   * overwritten. Returns null on success, otherwise why the run keeps its own branch.
   */
  async function joinStartBranch(
    own: RunWorkspaceInput,
    workspaceRoot: string,
    hostId: string,
    runBranch: string,
    runCommit: string,
    startBranch: string,
    requireActive: DeliverPipelineInput["requireActive"],
  ): Promise<string | null> {
    const sourcePath = own.sourcePath ?? workspaceRoot;
    const startRef = "refs/heads/" + startBranch;
    const checkedOut = await runCmd(sourcePath, hostId, ["git", "symbolic-ref", "--quiet", "HEAD"], 10000);
    // Git itself refuses both commands when the branch moved on or local files would be overwritten. The
    // options undo personal git settings that would hide a refusal or leave conflicts in the folder.
    requireActive?.();
    const joined = await runCmd(sourcePath, hostId, checkedOut.exitCode === 0 && checkedOut.stdout === startRef
      ? ["git", "merge", "--ff-only", "--no-squash", "--no-autostash", "--no-overwrite-ignore", "refs/heads/" + runBranch]
      : ["git", "fetch", "--no-tags", ".", "refs/heads/" + runBranch + ":" + startRef], 30000);
    // Also true when an earlier attempt joined it and the owner has added commits since.
    if (joined.exitCode === 0 && await isAncestor(sourcePath, hostId, runCommit, startRef)) return null;
    return startBranch + " could not take the work without a merge (" +
      ((joined.stderr || joined.stdout).split("\n")[0] || "git did not finish").slice(0, 200) + ")";
  }

  /** A passport is worth a note, never a failed delivery. */
  async function addPassport(
    root: string,
    hostId: string,
    reviewedTree: string,
    passport: DeliverPipelineInput["passport"],
    notes: string[],
  ): Promise<AddedPassport | null> {
    if (!passport || deps.hostCaller.addRunPassport === undefined) return null;
    const { ok, error, tree, passportPath } = await deps.hostCaller.addRunPassport(
      { workspacePath: root, tree: reviewedTree, passportPath: passport.path, text: passport.text },
      { hostId, timeoutMs: 60000 },
    ).catch((fault: unknown) => ({
      ok: false, error: fault instanceof Error ? fault.message : String(fault), tree: null, passportPath: null,
    }));
    if (!ok) notes.push("no run passport was written (" + String(error).slice(0, 160) + ")");
    return tree === null || passportPath === null ? null : { tree, path: passportPath };
  }

  /** One commit per card is a help for later readers; the delivery goes on with one commit when it cannot be done. */
  async function divideByCards(
    root: string,
    hostId: string,
    pipeline: DeliveryRun,
    reviewedTree: string,
    message: string,
    passportPath: string | null,
  ): Promise<void> {
    const groups = cardCommitsOf(pipeline, passportPath);
    if (groups.length < 2 || deps.hostCaller.splitCommitByCards === undefined) return;
    try {
      const commit = await resolveOid(root, hostId, "HEAD^{commit}");
      if (commit === null) return;
      const { ok, error, keptBecause } = await deps.hostCaller.splitCommitByCards(
        { workspacePath: root, commit, message, groups, deliveredRef: deliveredCommitRef(reviewedTree) },
        { hostId, timeoutMs: 60000 },
      );
      if (!ok || keptBecause !== null) {
        logger.info("divideByCards", "The cards share one commit", { pipelineId: pipeline.pipelineId, reason: error ?? keptBecause });
      }
    } catch (error) {
      logger.warn("divideByCards", "The cards share one commit", {
        pipelineId: pipeline.pipelineId, error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function releaseWorkspace(
    pipeline: DeliveryRun,
    policy: GitDeliverySettings,
    outcome: { pushed: boolean; mergedToBase: boolean },
    notes: string[],
    onDelivered: DeliverPipelineInput["onDelivered"],
  ): Promise<boolean> {
    if (!policy.autoCleanupWorktree || deps.releaseRunWorkspace === undefined) return false;
    if (!shouldAutoCleanupWorktreeAfterDelivery(policy, { ok: true, ...outcome })) {
      notes.push("working copy kept (the work was not pushed)");
      return false;
    }
    onDelivered?.();
    const { released, reason } = await deps.releaseRunWorkspace(pipeline)
      .catch((error: unknown) => ({ released: false, reason: error instanceof Error ? error.message : String(error) }));
    notes.push(released ? "working copy removed" : "working copy kept (" + String(reason) + ")");
    return released;
  }

  /** The work is delivered by now, so a fault here must not make anybody deliver it again. */
  async function deleteMergedBranch(root: string, hostId: string, branch: string, mergedInto: string): Promise<boolean> {
    try {
      // `git branch -d` compares with whatever is open in the owner's folder. The work may well be in another branch.
      const tip = await resolveOid(root, hostId, "refs/heads/" + branch + "^{commit}");
      if (tip === null || !await isAncestor(root, hostId, tip, "refs/heads/" + mergedInto)) return false;
      if (!await deleteBranchAt(root, hostId, ".", branch, tip)) return false;
      // What git noted about the branch, such as its server, is of no use any more.
      await runCmd(root, hostId, ["git", "config", "--remove-section", "branch." + branch], 10000);
      return true;
    } catch {
      return false;
    }
  }

  async function deliverAndCleanup(input: DeliverPipelineInput): Promise<GitDeliveryReceipt> {
    const { pipeline, stageThreads, passport = null, requireActive } = input;
    const fixed = pipeline.runWorkspace?.delivery ?? null;
    let policy = fixed === null ? await deps.getGitDeliverySettings(sectionOfRun(pipeline)) : gitDeliverySettingsSchema.parse(fixed.settings);
    // A run from before v1.20.0 only had the common settings, and the value they come with was meant for no project in particular.
    const isBaseNamed = fixed?.isBaseNamed ?? policy.baseBranch !== UNSET_BASE_BRANCH;
    const own = pipeline.runWorkspace?.mode === "own" ? pipeline.runWorkspace : null;
    const reviewedTree = reviewedTreeToKeep(pipeline, stageThreads);
    let workspaceRoot = pipeline.workspaceRoot;
    let hostId = pipeline.hostId;

    if (endsInText(pipeline.routeKind)) {
      return {
        ok: true,
        skipped: true,
        branchName: own?.branchName ?? null,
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
      if (own === null && pipeline.environmentId !== null) {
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
      if (gitProbe.exitCode === null) {
        throw new Error(gitStepFailure("git rev-parse --is-inside-work-tree", gitProbe));
      }
      // Only git itself can say that there is no repository: here and in no folder above. A copy of the orchestrator always has one.
      const isNoRepository = own === null && gitProbe.exitCode === 128 && /not a git repository \(or any/i.test(gitProbe.stderr);
      if (!isNoRepository && (gitProbe.exitCode !== 0 || gitProbe.stdout !== "true")) {
        throw new Error("git could not read " + workspaceRoot + ", so nothing was delivered: " + gitStepFailure("git rev-parse", gitProbe));
      }
      if (isNoRepository) {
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

      // Asked again for every delivery: at the start the server may have been silent, or the branch had another name.
      const found = await deps.hostCaller.inspectRunSource({ sourcePath: own?.sourcePath ?? workspaceRoot, branches: [policy.baseBranch], deliveredFrom: workspaceRoot }, { hostId, timeoutMs: 60_000 }).catch(() => null);
      const main: MainBranch = found?.kind === "repository"
        ? { name: found.defaultBranch ?? fixed?.defaultBranch ?? null, isCertain: found.isDefaultBranchCertain }
        : { name: fixed?.defaultBranch ?? null, isCertain: false };
      const planFrom = (branch: string, startBranch: string | null) =>
        planDelivery({ target: policy.deliveryTarget, branch, startBranch, baseBranch: policy.baseBranch, isBaseNamed, main });
      policy = { ...policy, baseBranch: planFrom("", null).baseBranch };
      const notes: string[] = [];
      const deliveredCommit = reviewedTree === null
        ? null
        : await resolveOid(workspaceRoot, hostId, deliveredCommitRef(reviewedTree) + "^{commit}");
      let activeBranch: string;
      if (own === null) {
        const branchRes = await runCmd(
          workspaceRoot,
          hostId,
          ["git", "rev-parse", "--abbrev-ref", "HEAD"],
          10000,
          { requireCompleteStdout: true },
        );
        if (branchRes.exitCode === null) {
          throw new Error(gitStepFailure("git rev-parse --abbrev-ref HEAD", branchRes));
        }
        activeBranch = branchRes.exitCode === 0 && branchRes.stdout !== "" && branchRes.stdout !== "HEAD"
          ? branchRes.stdout
          : policy.baseBranch;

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

        if (needsBranchOfItsOwn({
          strategy: policy.branchStrategy, target: policy.deliveryTarget, branch: activeBranch, baseBranch: policy.baseBranch, isBaseNamed, main,
        })) {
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
      } else {
        if (!own.branchName) throw new Error("the run's working copy has no branch of its own");
        activeBranch = own.branchName;
        const checkedCommit = deliveredCommit ?? (reviewedTree === null ? null : pipeline.reviewChange?.headCommit ?? null);
        await standOnCheckedCommit(workspaceRoot, hostId, activeBranch, checkedCommit, notes);
      }

      // Check for uncommitted work and auto-commit when enabled.
      let commitSha: string | null = null;
      let hasUncommittedWork: boolean;
      // An agent may have committed the work itself. The passport then follows in a commit of its own.
      let onlyPassport = false;
      if (reviewedTree !== null) {
        const allCommitted = await resolveOid(workspaceRoot, hostId, "HEAD^{tree}") === reviewedTree;
        onlyPassport = allCommitted && deliveredCommit === null && policy.autoCommit && own !== null && passport !== null &&
          await resolveOid(workspaceRoot, hostId, "HEAD^{commit}") !== own.baseCommit;
        hasUncommittedWork = deliveredCommit === null && (!allCommitted || onlyPassport);
      } else {
        const statusRes = await runCmd(
          workspaceRoot,
          hostId,
          ["git", "status", "--porcelain", ...WITHOUT_LESSONS],
          15000,
        );
        if (statusRes.exitCode !== 0) {
          // Skipping the commit would report unsaved work as delivered.
          throw new Error(gitStepFailure("git status --porcelain", statusRes));
        }
        // Only presence matters here. Git enumerates the paths itself when staging.
        hasUncommittedWork = statusRes.stdoutTruncated || statusRes.stdout !== "";
      }
      if (hasUncommittedWork && !policy.autoCommit) {
        return {
          ok: true,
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
          summary: "Git delivery: nothing was committed or sent, because automatic commits are off. " +
            "The checked work waits in " + workspaceRoot + " on branch " + activeBranch,
        };
      }
      if (hasUncommittedWork && policy.autoCommit) {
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
        const added = own === null || reviewedTree === null
          ? null
          : await addPassport(workspaceRoot, hostId, reviewedTree, passport, notes);
        const commitMsg = buildConventionalCommitMessage(onlyPassport ? "docs" : pipeline.routeKind, pipeline.title, pipeline.runId, {
          cards: pipeline.waveTasks, passportPath: added?.path,
        });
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

        if (deps.hostCaller.scanAddedSecrets === undefined && reviewedTree === null) {
          const addRes = await runCmd(workspaceRoot, hostId, ["git", "add", "-A", ...WITHOUT_LESSONS], 15000);
          if (addRes.exitCode !== 0) {
            throw new Error(gitStepFailure("git add -A", addRes));
          }
          const commitRes = await runCmd(workspaceRoot, hostId, ["git", "commit", "-m", commitMsg], 30000);
          if (commitRes.exitCode !== 0) {
            return failCommit(commitRes.stderr, commitRes.stdout);
          }
        } else if (!onlyPassport || added !== null) {
          const committed = await stageScanAndCommit(workspaceRoot, hostId, commitMsg, reviewedTree, added);
          const fault = committed.kind === "refused" ? committed.reason
            : committed.kind === "commit-failed" ? committed.stderr || committed.stdout || "git commit failed" : null;
          if (onlyPassport && fault !== null) {
            // The work itself is committed, so a missing passport does not hold it up.
            await runCmd(workspaceRoot, hostId, ["git", "reset", "-q"], 30000);
            notes.push("no run passport was written (" + fault.slice(0, 160) + ")");
          } else if (committed.kind === "refused") {
            return refuseCommit(committed.reason);
          } else if (committed.kind === "commit-failed") {
            return failCommit(committed.stderr, committed.stdout);
          }
          if (committed.kind === "committed" && committed.passportMissing) {
            notes.push("the project's commit hooks took the run passport out, although the commit names it");
          }
          if (committed.kind === "committed" && own !== null && reviewedTree !== null && !onlyPassport) {
            await divideByCards(workspaceRoot, hostId, pipeline, reviewedTree, commitMsg, added?.path ?? null);
          }
        }
      }

      const hookFault = reviewedTree === null ? null
        : await faultOfHookedCommit(workspaceRoot, hostId, reviewedTree, input.checkCommitted, notes);
      if (hookFault !== null) {
        return {
          ok: false, skipped: false, branchName: activeBranch, baseBranch: policy.baseBranch, commitSha: null, pushed: false, prUrl: null,
          prCommented: false, mergedToBase: false, branchDeleted: false, worktreeCleaned: false,
          summary: "Nothing was sent from " + activeBranch + ": " + hookFault, error: hookFault,
        };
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
      const runCommitSha = commitSha;

      const remoteRes = await runCmd(
        workspaceRoot,
        hostId,
        ["git", "remote", "get-url", "origin"],
        10000,
        { requireCompleteStdout: true },
      );
      if (remoteRes.exitCode === null) {
        throw new Error(gitStepFailure("git remote get-url origin", remoteRes));
      }
      const hasOriginRemote = remoteRes.exitCode === 0 && remoteRes.stdout !== "";

      let pushed = false;
      let prUrl: string | null = null;
      let prCommented = false;
      let mergedToBase = false;
      let branchDeleted = false;
      let worktreeCleaned = false;

      const plan = planFrom(activeBranch, own?.startBranch ?? null);
      let deliveryTarget = plan.target;
      if (plan.note !== null) notes.push(plan.note);
      /** Set once the work went into a branch the owner works on too: only this commit is sent from it. */
      let joinedCommit: string | undefined;
      if (own !== null && plan.joinInto !== null) {
        const startBranch = plan.joinInto;
        const runCommit = await resolveOid(workspaceRoot, hostId, "refs/heads/" + activeBranch + "^{commit}");
        if (runCommit === null) throw new Error("branch " + activeBranch + " does not point at a commit");
        const joined = await joinStartBranch(own, workspaceRoot, hostId, activeBranch, runCommit, startBranch, requireActive);
        if (joined === null) {
          joinedCommit = runCommit;
          activeBranch = startBranch;
          notes.push(`added to ${startBranch}, the branch the run started from`);
        } else {
          notes.push(`kept on its own branch ${activeBranch}: ${joined}`);
        }
      }

      if (deliveryTarget === "merge-to-main-and-push" && activeBranch !== policy.baseBranch) {
        const runCommit = await resolveOid(workspaceRoot, hostId, "refs/heads/" + activeBranch + "^{commit}");
        if (runCommit === null) throw new Error("branch " + activeBranch + " does not point at a commit");
        const fail = (error: string): GitDeliveryReceipt => ({
          ok: false, skipped: false, branchName: activeBranch, baseBranch: policy.baseBranch, commitSha, pushed: false,
          prUrl: null, prCommented: false, mergedToBase, branchDeleted: false, worktreeCleaned: false,
          summary: (mergedToBase ? `Merged locally into ${policy.baseBranch}, but not sent: ` : `Not merged into ${policy.baseBranch}: `) + error,
          error,
        });
        // Checked before the merge: a refused commit inside the local base branch would block every later delivery.
        if (hasOriginRemote && deps.hostCaller.scanAddedSecrets !== undefined) {
          const scanned = await scanOutgoingCommits(workspaceRoot, hostId, activeBranch, policy.baseBranch, policy.baseBranch);
          if (!scanned.ok) return fail(scanned.error);
        }
        const merge = await mergeIntoBase(
          workspaceRoot, hostId, runCommit, policy.baseBranch, `merge: ${pipeline.title.slice(0, 72)} (${pipeline.runId})`, requireActive,
        );
        if (merge.kind === "failed") return fail(merge.reason);
        if (merge.kind === "refused") {
          // The owner's own files are in the way, and no agent may move them. The work is safe on its branch.
          deliveryTarget = "push-branch";
          notes.push(`not merged into ${policy.baseBranch}: ${merge.reason}`);
        } else {
          mergedToBase = true;
          commitSha = merge.commit.slice(0, 9);
          notes.push(`merged ${activeBranch} → ${policy.baseBranch} (${commitSha})`);
          if (hasOriginRemote) {
            const sent = await pushScannedBranch(
              workspaceRoot, hostId, policy.baseBranch, policy.baseBranch, requireActive, { commit: merge.commit },
            );
            if (!sent.ok) return fail(sent.error);
            pushed = true;
            notes.push(`pushed origin/${policy.baseBranch}`);
          } else {
            notes.push("origin remote absent; merged cleanly locally");
          }
          if (own === null) {
            // The folder is the owner's: back to the branch it is usually on, unless a file there would be written over.
            const back = await runCmd(workspaceRoot, hostId, ["git", "checkout", "--no-overwrite-ignore", policy.baseBranch, "--"], 20000);
            if (back.exitCode !== 0) notes.push(`${workspaceRoot} stays on ${activeBranch}: ${(back.stderr || back.stdout).split("\n")[0] ?? ""}`);
            else if (policy.deleteBranchAfterMerge) branchDeleted = await deleteMergedBranch(workspaceRoot, hostId, activeBranch, policy.baseBranch);
          }
        }
      }

      const pushOptions = { setUpstream: true, ...(joinedCommit === undefined ? {} : { commit: joinedCommit }) };
      if (deliveryTarget === "commit-only") {
        notes.push(`committed on ${activeBranch}${commitSha ? " (" + commitSha + ")" : ""}`);
      } else if (deliveryTarget === "push-branch") {
        if (!hasOriginRemote) {
          notes.push(`local commit on ${activeBranch} (no origin remote configured)`);
        } else {
          const pushRes = await pushScannedBranch(workspaceRoot, hostId, activeBranch, policy.baseBranch, requireActive, pushOptions);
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
      } else if (deliveryTarget === "open-pr") {
        if (!hasOriginRemote) {
          notes.push(`local commit on ${activeBranch} (PR skipped: no origin remote)`);
        } else {
          const pushRes = await pushScannedBranch(workspaceRoot, hostId, activeBranch, policy.baseBranch, requireActive, pushOptions);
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
            // GitHub knows its main branch itself. A guess would ask for a merge into another one.
            ...(plan.isBaseKnown ? ["--base", policy.baseBranch] : []),
            "--head",
            activeBranch,
            "--title",
            redactForProject(pipeline.title).slice(0, 120),
            "--body",
            buildPrBody({ pipeline, stageThreads, branchName: activeBranch, baseBranch: policy.baseBranch }),
            ...(policy.prDraft ? ["--draft"] : []),
          ];
          requireActive?.();
          const prRes = await runCmd(workspaceRoot, hostId, prArgs, 45000);
          prUrl = prRes.stdoutTruncated ? null : firstUrl(prRes.stdout) ?? firstUrl(prRes.stderr);
          const updatedPr = prRes.exitCode !== 0 && prUrl !== null && /already exists/i.test(prRes.stderr);
          if (prRes.exitCode === 0 && prRes.stdoutTruncated) {
            notes.push("PR created but its URL was not parsed because gh stdout was truncated");
          }
          if ((prRes.exitCode === 0 || updatedPr) && prUrl !== null) {
            notes.push(`PR ${updatedPr ? "updated" : "opened"}: ${prUrl}`);
            if (pushRes.commit !== null) {
              input.onPullRequest?.({
                url: prUrl, commit: pushRes.commit, baseBranch: plan.isBaseKnown ? policy.baseBranch : null,
                goesLive: found?.goesLiveFrom.includes(policy.baseBranch) === true, releasedAt: null,
              });
              notes.push("the owner releases it with the button «Выложить» on the card of this run");
            }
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
      } else if (activeBranch === policy.baseBranch) {
        mergedToBase = true;
        notes.push(`committed on ${policy.baseBranch} (${commitSha ?? "ok"})`);
        if (!hasOriginRemote) {
          notes.push("origin remote absent; merged cleanly locally");
        } else {
          const sent = await pushScannedBranch(workspaceRoot, hostId, policy.baseBranch, policy.baseBranch, requireActive);
          if (!sent.ok) {
            return {
              ok: false, skipped: false, branchName: activeBranch, baseBranch: policy.baseBranch, commitSha, pushed: false, prUrl: null,
              prCommented: false, mergedToBase, branchDeleted: false, worktreeCleaned: false,
              summary: `Committed on ${policy.baseBranch}, but push to origin failed: ${sent.error}`, error: sent.error,
            };
          }
          pushed = true;
          notes.push(`pushed origin/${policy.baseBranch}`);
        }
      }

      if (own !== null) {
        worktreeCleaned = await releaseWorkspace(pipeline, policy, { pushed, mergedToBase }, notes, input.onDelivered);
        // Git refuses to delete a branch while the working copy still has it checked out.
        if (worktreeCleaned && (mergedToBase ? policy.deleteBranchAfterMerge : own.branchName !== activeBranch)) {
          branchDeleted = await deleteMergedBranch(own.repoRoot ?? workspaceRoot, hostId, own.branchName!, mergedToBase ? policy.baseBranch : activeBranch);
        }
      }
      if (branchDeleted) notes.push(`deleted branch ${own?.branchName ?? activeBranch}`);

      return {
        ok: true,
        skipped: false,
        branchName: activeBranch,
        baseBranch: policy.baseBranch,
        commitSha,
        runCommitSha,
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
        branchName: own?.branchName ?? null,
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

  return { deliverAndCleanup, settleRelease };
}
