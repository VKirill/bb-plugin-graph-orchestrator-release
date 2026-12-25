import { createHash } from "node:crypto";
import type { RouteKind } from "@/src/contracts/common-schemas";
import { gitDeliverySettingsSchema, type GitDeliverySettings } from "@/src/contracts/pm-schemas";
import type { SectionOrProject } from "@/src/contracts/section-schemas";
import { LESSONS_FILE } from "@/src/contracts/v2-schemas";
import {
  BASELINE_COPY_SUFFIX,
  READING_COPY_SUFFIX,
  runWorkspaceSchema,
  type CreateRunWorkspaceHostOutput,
  type InspectRunSourceHostOutput,
  type ReviewChange,
  type RunWorkspace,
  type RunWorkspaceInput,
  type UncommittedChangesMode,
} from "@/src/contracts/run-workspace-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import {
  buildFeatureBranchName, chooseBaseBranch, endsInText, folderOfCommand, sanitizeGitBranchSegment,
  sectionOfRun, shouldAutoCleanupWorktreeAfterDelivery, shouldIsolateWorktree, type Stage0StartingCodeRunner, UNSET_BASE_BRANCH,
} from "@/src/modules/execution-pool";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { ExecutionHostCaller } from "../repositories/execution-host-client-repo";

const INSPECT_TIMEOUT_MS = 30000;
const CREATE_TIMEOUT_MS = 300000;
const REMOVE_TIMEOUT_MS = 240000;
const RESTORE_TIMEOUT_MS = 120000;
/** Such a run does nothing by itself any more, so its copy may go. */
const ENDED_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "closed"]);

/**
 * What the copy of a run needs to know about it. `pipelineId` is the key the run is stored under; a run of v2 passes its
 * runId there.
 */
export interface RunWorkspaceTarget {
  pipelineId: string;
  runId: string;
  projectId: string;
  title: string;
  hostId: string | null;
  environmentId: string | null;
  /** The folder agents work in. */
  workspaceRoot: string | null;
  sectionFolder?: string | null | undefined;
  runWorkspace?: RunWorkspaceInput | null | undefined;
  reviewChange?: ReviewChange | null | undefined;
  delivery?: { ok: boolean; pushed: boolean; mergedToBase: boolean } | null | undefined;
}

export interface PrepareRunWorkspaceInput {
  runId: string;
  /** Whose settings say how the run works and how it is delivered. */
  section: SectionOrProject;
  routeKind: RouteKind;
  workType?: string;
  title: string;
  taskText: string;
  sourcePath: string | null;
  hostId: string | null;
  uncommittedChanges?: UncommittedChangesMode | undefined;
  startRef?: string | undefined;
  /** Files the task names; the run is refused when the starting point does not have them. */
  expectedPaths?: readonly string[] | undefined;
}

export type PreparedRunWorkspace =
  | {
      kind: "ready";
      /** Absent when the run works in the source folder. */
      own?: { environmentId: string; workspacePath: string; hostId: string };
      runWorkspace: RunWorkspace;
      message?: string;
    }
  | { kind: "refused"; reasonCode: string; message: string; uncommittedFiles?: string[]; uncommittedFileCount?: number };

export interface RunWorkspaceReleaseResult {
  released: boolean;
  reason: string | null;
}

export interface ReleaseFinishedRunWorkspacesResult {
  scanned: number;
  cleaned: number;
  keptActive: number;
  cleanedEnvironmentIds: string[];
  errors: string[];
}

export interface RunWorkspaceServiceDeps {
  coreBridgeService: Pick<CoreBridgeService, "connectWorkingCopy" | "disconnectWorkingCopy">;
  hostCaller: Pick<ExecutionHostCaller, "inspectRunSource" | "createRunWorkspace" | "removeRunWorkspace" | "restoreReviewedFiles" | "runZeroLeakWorker" | "writeRunPlan" | "openReadingCopy">;
  getGitDeliverySettings: (section: SectionOrProject) => Promise<GitDeliverySettings> | GitDeliverySettings;
  /** The main branch the owner named for this section, when it has settings of its own. */
  baseBranchOfProject?: (section: SectionOrProject) => Promise<string | null>;
  listRunsWithCopy: (projectId?: string) => (RunWorkspaceTarget & { status: string })[];
  markRunWorkspaceRemoved: (pipelineId: string) => void;
  storeReadingCopy: (pipelineId: string, copy: ReadingCopy | null) => void;
  logger?: StructuredLogger;
}

/** The folder in which the reviewers of a run read. */
export type ReadingCopy = NonNullable<RunWorkspace["readingCopy"]>;

export interface StartingCode {
  /** The commit the run started from, or null when it has no copy of its own. */
  commit: string | null;
  run: Stage0StartingCodeRunner;
  close(): Promise<void>;
}

/** Files that were put back to the checked state, and the folder that keeps what was taken out. */
export interface RestoredFiles {
  files: string[];
  savedAs: string | null;
}

export interface RunWorkspaceService {
  /** Runs commands on the code a run started from. The copy for it appears on first use; `close` removes it. */
  openStartingCode(run: RunWorkspaceTarget): StartingCode;
  prepare(input: PrepareRunWorkspaceInput): Promise<PreparedRunWorkspace>;
  /** Stores the plan as a file in the run's own copy. Throws when that did not work. */
  writePlan(run: RunWorkspaceTarget, planText: string): Promise<void>;
  /** Puts the run's own copy back to the checked files. Throws when that did not work. */
  restoreReviewedFiles(run: RunWorkspaceTarget, tree: string): Promise<RestoredFiles>;
  /** Lays the files under review out for the reviewers, or null when they have to read in the run's own copy. */
  openReadingCopy(run: RunWorkspaceTarget): Promise<ReadingCopy | null>;
  /** Names the files of the copy that differ from the checked ones and leaves them alone. */
  findUncheckedFiles(run: RunWorkspaceTarget, tree: string): Promise<string[]>;
  release(run: RunWorkspaceTarget): Promise<RunWorkspaceReleaseResult>;
  releaseFinished(options?: { projectId?: string; dryRun?: boolean; automatic?: boolean }): Promise<ReleaseFinishedRunWorkspacesResult>;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The mirror of the lessons, which the orchestrator writes itself: no reason to ask, and left where it is. */
function isLessonsFile(file: string): boolean {
  return file === LESSONS_FILE || file.endsWith("/" + LESSONS_FILE);
}

function slugOf(runId: string): string {
  return sanitizeGitBranchSegment(runId) + "-" + createHash("sha256").update(runId).digest("hex").slice(0, 8);
}

function describeOwnCopy(
  copy: CreateRunWorkspaceHostOutput,
  source: InspectRunSourceHostOutput,
  uncommittedChanges: UncommittedChangesMode,
): string {
  const sentences = [
    "The run works in its own copy on branch " + String(copy.branchName) + ", started from " +
      (copy.startBranch ?? "commit " + String(copy.baseCommit).slice(0, 12)) + ".",
  ];
  if (copy.snapshotFileCount > 0) {
    sentences.push(
      String(copy.snapshotFileCount) + " uncommitted files of the source folder were included; they also stay in that folder.",
    );
  } else if (source.changedFileCount > 0 && uncommittedChanges === "leave") {
    sentences.push(
      String(source.changedFileCount) + " uncommitted files stay in the source folder; the run does not see them.",
    );
  }
  if (copy.leftOut.length > 0) {
    sentences.push("Not included: " + copy.leftOut.slice(0, 10).join(", ") + (copy.leftOut.length > 10 ? ", …" : "") + ".");
  }
  return sentences.join(" ");
}

export function createRunWorkspaceService(deps: RunWorkspaceServiceDeps): RunWorkspaceService {
  const logger = deps.logger ?? createLogger("RunWorkspaceService");

  function shared(
    sourcePath: string | null, sharedReason: string, startRef: string | undefined, delivery: NonNullable<RunWorkspace["delivery"]>,
  ): PreparedRunWorkspace {
    // Nobody may move the owner's folder to another commit, so a run there cannot begin where it was told to.
    if (startRef !== undefined) return refused("start_ref_needs_own_copy", "startRef works only for runs with their own working copy, and here " + sharedReason + ". Leave it out.");
    return { kind: "ready", runWorkspace: runWorkspaceSchema.parse({ mode: "shared", sourcePath, sharedReason, delivery }) };
  }

  function refused(reasonCode: string, message: string, uncommittedFiles?: string[], uncommittedFileCount?: number): PreparedRunWorkspace {
    logger.info("prepare", "Run was not started", { reasonCode, message });
    return { kind: "refused", reasonCode, message, ...(uncommittedFiles === undefined ? {} : { uncommittedFiles }), ...(uncommittedFileCount === undefined ? {} : { uncommittedFileCount }) };
  }

  async function twice<T>(attempt: () => Promise<T>, failed: (result: T) => boolean): Promise<T> {
    const first = await attempt();
    return failed(first) ? attempt() : first;
  }

  async function prepare(input: PrepareRunWorkspaceInput): Promise<PreparedRunWorkspace> {
    const { sourcePath, hostId } = input;
    const policy = await deps.getGitDeliverySettings(input.section);
    const ofProject = await deps.baseBranchOfProject?.(input.section) ?? null;
    const askedBranches = [...new Set([ofProject, policy.baseBranch, input.startRef ?? null].filter((branch) => branch !== null))];
    /** What was settled at the start is written down for every run, also where nothing could be found out about branches. */
    const unseen = { settings: policy, isBaseNamed: policy.baseBranch !== UNSET_BASE_BRANCH, defaultBranch: null };
    const deliveryFrom = (found: InspectRunSourceHostOutput): { delivery: NonNullable<RunWorkspace["delivery"]> } | { problem: string } => {
      const exists = (branch: string): boolean => found.existingBranches.includes(branch);
      const base = chooseBaseBranch({
        ofProject, common: policy.baseBranch, defaultBranch: found.defaultBranch, exists,
        // The run begins at the branch it was told, whatever is open in the folder.
        startBranch: input.startRef !== undefined && exists(input.startRef) ? input.startRef : found.branch,
      });
      if ("problem" in base) return base;
      return { delivery: { settings: { ...policy, baseBranch: base.branch }, isBaseNamed: base.isNamed, defaultBranch: found.defaultBranch } };
    };
    if (!shouldIsolateWorktree(input.routeKind, input.workType, policy)) {
      const reason = policy.worktreeIsolation === "managed-worktree"
        ? "runs of this kind do not change code" : "own working copies are switched off in the settings";
      const found = sourcePath === null || hostId === null || endsInText(input.routeKind) ? null
        : await deps.hostCaller.inspectRunSource({ sourcePath, branches: askedBranches }, { hostId, timeoutMs: INSPECT_TIMEOUT_MS }).catch(() => null);
      const chosen = found?.kind === "repository" ? deliveryFrom(found) : { delivery: unseen };
      return "problem" in chosen ? refused("base_branch_missing", chosen.problem) : shared(sourcePath, reason, input.startRef, chosen.delivery);
    }
    if (sourcePath === null) {
      return refused("source_folder_unknown", "The folder of this project is unknown. Pass workspaceRoot with hostId, or the environmentId of a folder this project has in BB.");
    }
    if (hostId === null) {
      return refused("machine_unknown", "The machine of " + sourcePath + " is unknown. Pass environmentId or hostId.");
    }

    let source: InspectRunSourceHostOutput;
    try {
      source = await deps.hostCaller.inspectRunSource({ sourcePath, branches: askedBranches }, { hostId, timeoutMs: INSPECT_TIMEOUT_MS });
    } catch (error) {
      return refused(
        "machine_unavailable",
        "The machine with " + sourcePath + " did not answer: " + errorText(error) +
          ". Nothing was started; repeat the same call when the machine is online.",
      );
    }
    if (source.kind === "missing") {
      return refused("source_folder_missing", "The folder " + sourcePath + " does not exist on this machine.");
    }
    if (source.kind !== "repository") {
      return shared(sourcePath, source.kind === "no-commits"
        ? "the git repository has no commits yet" : "the folder is not a git repository", input.startRef, unseen);
    }

    const chosen = deliveryFrom(source);
    if ("problem" in chosen) return refused("base_branch_missing", chosen.problem);

    let uncommittedChanges = input.uncommittedChanges;
    if (uncommittedChanges === undefined && source.changedFileCount > 0) {
      const foreign = source.changedFiles.filter((file) => !isLessonsFile(file));
      if (foreign.length > 0 || source.changedFileCount > source.changedFiles.length) {
        return refused(
          "uncommitted_changes",
          "The source folder has " + String(source.changedFileCount) + " files that no commit holds" +
            (source.unfinishedOperation === null ? "" : " and " + source.unfinishedOperation) +
            ". Nothing was started. Repeat the call with uncommittedChanges: \"include\" when this task builds on them, " +
            "or \"leave\" when they are other work: they then stay untouched in the folder and the run does not see them. " +
            "Tell the owner which one you chose.",
          source.changedFiles, source.changedFileCount,
        );
      }
    }
    uncommittedChanges ??= "leave";

    const copy = await twice(
      () => deps.hostCaller.createRunWorkspace({
        sourcePath,
        slug: slugOf(input.runId),
        branchName: buildFeatureBranchName(policy.branchPrefix, input.routeKind, input.title, input.runId),
        uncommittedChanges: uncommittedChanges!,
        ...(input.startRef === undefined ? {} : { startRef: input.startRef }),
        taskText: input.taskText,
        ...(input.expectedPaths === undefined || input.expectedPaths.length === 0 ? {} : { expectedPaths: [...input.expectedPaths] }),
      }, { hostId, timeoutMs: CREATE_TIMEOUT_MS }).catch((error): Partial<CreateRunWorkspaceHostOutput> => (
        { ok: false, error: errorText(error) }
      )),
      (result) => result.ok !== true && (result.missingPaths ?? []).length === 0,
    ) as CreateRunWorkspaceHostOutput;
    if (!copy.ok && (copy.missingPaths ?? []).length > 0) {
      return refused(
        "paths_not_found",
        "The starting point does not have " + copy.missingPaths.slice(0, 10).join(", ") +
          (copy.missingPaths.length > 10 ? " and " + String(copy.missingPaths.length - 10) + " more" : "") +
          ". Nothing was started. Correct the paths.",
      );
    }
    if (!copy.ok || copy.workspacePath === null) {
      return refused(
        "working_copy_failed",
        "The run's own working copy could not be created: " + (copy.error ?? "unknown error") +
          ". Nothing was started and the source folder was not changed.",
      );
    }
    const connected = await twice(
      () => deps.coreBridgeService.connectWorkingCopy({
        projectId: input.section.projectId,
        hostId,
        path: copy.workspacePath!,
        name: "go-" + sanitizeGitBranchSegment(input.title).slice(0, 24),
      }),
      (result) => !result.ok && !result.unsupported,
    );
    if (!connected.ok || connected.environmentId === null) {
      // The copy stays: the same call with the same runId continues from it.
      return refused(
        "working_copy_not_connected",
        "BB did not connect the run's working copy " + copy.workspacePath + ": " + (connected.error ?? "unknown error") +
          ". Nothing was started; repeat the same call.",
      );
    }
    return {
      kind: "ready",
      own: { environmentId: connected.environmentId, workspacePath: copy.workspacePath, hostId },
      runWorkspace: runWorkspaceSchema.parse({
        mode: "own",
        sourcePath,
        repoRoot: copy.repoRoot,
        worktreePath: copy.worktreePath,
        branchName: copy.branchName,
        startBranch: copy.startBranch,
        baseCommit: copy.baseCommit,
        snapshotCommit: copy.snapshotCommit,
        leftOut: copy.leftOut,
        dependenciesReady: copy.dependenciesReady,
        parentRuleFiles: copy.parentRuleFiles,
        delivery: chosen.delivery,
      }),
      message: describeOwnCopy(copy, source, uncommittedChanges),
    };
  }

  function openStartingCode(run: RunWorkspaceTarget): StartingCode {
    const workspace = run.runWorkspace ?? null;
    const hostId = run.hostId;
    const id = "run-" + createHash("sha256").update(run.runId).digest("hex").slice(0, 12) + BASELINE_COPY_SUFFIX;
    let opened: Promise<CreateRunWorkspaceHostOutput | null> | null = null;
    const commit = workspace?.mode === "own" ? workspace.baseCommit ?? null : null;
    async function open(): Promise<CreateRunWorkspaceHostOutput | null> {
      const sourcePath = workspace?.sourcePath ?? null;
      if (hostId === null || sourcePath === null || commit === null) return null;
      const copy = await deps.hostCaller.createRunWorkspace({
        sourcePath, slug: id, branchName: "graph-orchestrator/" + id, startRef: commit, uncommittedChanges: "leave",
      }, { hostId, timeoutMs: CREATE_TIMEOUT_MS });
      if (!copy.ok) logger.warn("openStartingCode", "No copy of the starting code", { runId: run.runId, error: copy.error });
      return copy.ok ? copy : null;
    }
    return {
      commit,
      async run(command) {
        opened ??= open().catch(() => null);
        const copy = await opened;
        // Without its dependencies a check fails there for a reason that says nothing about the change.
        if (copy === null || copy.workspacePath === null || !copy.dependenciesReady || hostId === null) return null;
        return deps.hostCaller.runZeroLeakWorker(
          { workspaceRoot: folderOfCommand(copy.workspacePath, command), argv: [...command.argv], timeoutMs: command.timeoutMs },
          { hostId, timeoutMs: command.timeoutMs + 5000 },
        );
      },
      async close() {
        const copy = await opened;
        if (!copy || copy.repoRoot === null || copy.worktreePath === null || hostId === null) return;
        const removal = await deps.hostCaller.removeRunWorkspace(
          { repoRoot: copy.repoRoot, worktreePath: copy.worktreePath, discard: true },
          { hostId, timeoutMs: REMOVE_TIMEOUT_MS },
        ).catch((error) => ({ removed: false, reason: errorText(error) }));
        if (!removal.removed) {
          logger.warn("openStartingCode", "The copy of the starting code stays", { runId: run.runId, reason: removal.reason });
        }
      },
    };
  }

  async function compareWithReviewed(run: RunWorkspaceTarget, tree: string, checkOnly: boolean): Promise<RestoredFiles> {
    if (run.hostId === null || run.workspaceRoot === null) {
      throw new Error("the place of the working copy is unknown");
    }
    const { ok, error, files, savedAs } = await deps.hostCaller.restoreReviewedFiles(
      { workspacePath: run.workspaceRoot, tree, checkOnly },
      { hostId: run.hostId, timeoutMs: RESTORE_TIMEOUT_MS },
    );
    if (!ok) throw new Error(error ?? "unknown error");
    return { files, savedAs };
  }

  async function writePlan(run: RunWorkspaceTarget, planText: string): Promise<void> {
    if (run.hostId === null || run.workspaceRoot === null) return;
    const { ok, error } = await deps.hostCaller.writeRunPlan(
      { workspacePath: run.workspaceRoot, planText }, { hostId: run.hostId, timeoutMs: INSPECT_TIMEOUT_MS },
    );
    if (!ok) throw new Error("the plan could not be stored in the run's own copy: " + (error ?? "unknown error"));
  }

  async function restoreReviewedFiles(run: RunWorkspaceTarget, tree: string): Promise<RestoredFiles> {
    const restored = await compareWithReviewed(run, tree, false);
    if (restored.files.length > 0) {
      logger.warn("restoreReviewedFiles", "Files changed after the checks were put back", {
        runId: run.runId, files: restored.files.slice(0, 20), fileCount: restored.files.length, savedAs: restored.savedAs,
      });
    }
    return restored;
  }

  async function findUncheckedFiles(run: RunWorkspaceTarget, tree: string): Promise<string[]> {
    return (await compareWithReviewed(run, tree, true)).files;
  }

  async function openReadingCopy(run: RunWorkspaceTarget): Promise<ReadingCopy | null> {
    const { hostId, workspaceRoot, reviewChange, runWorkspace } = run;
    if (runWorkspace?.mode !== "own" || !reviewChange || hostId === null || workspaceRoot === null) return null;
    const known = runWorkspace.readingCopy ?? null;
    try {
      const { ok, error, workspacePath, worktreePath } = await deps.hostCaller.openReadingCopy(
        { workspacePath: workspaceRoot, tree: reviewChange.tree }, { hostId, timeoutMs: CREATE_TIMEOUT_MS },
      );
      if (!ok || workspacePath === null || worktreePath === null) throw new Error(error ?? "unknown error");
      let environmentId = known?.workspacePath === workspacePath ? known.environmentId : null;
      if (environmentId === null) {
        const connected = await deps.coreBridgeService.connectWorkingCopy({
          projectId: run.projectId, hostId, path: workspacePath, name: "go-" + sanitizeGitBranchSegment(run.title).slice(0, 18) + "-review",
        });
        if (!connected.ok || connected.environmentId === null) throw new Error(connected.error ?? "BB did not connect it");
        environmentId = connected.environmentId;
      }
      const copy: ReadingCopy = { environmentId, worktreePath, workspacePath, tree: reviewChange.tree };
      deps.storeReadingCopy(run.pipelineId, copy);
      return copy;
    } catch (error) {
      // The run's own copy is put back to the checked files after a review, so reading there is second best and no stop.
      logger.warn("openReadingCopy", "Reviewers read in the run's own copy", { runId: run.runId, error: errorText(error) });
      return null;
    }
  }

  /** Nothing in it is worth keeping, so it goes whatever becomes of the run's own copy. Null once nothing is left of it. */
  async function dropReadingCopy(run: RunWorkspaceTarget): Promise<string | null> {
    const { repoRoot, readingCopy, worktreePath: ownCopy } = run.runWorkspace ?? {};
    // One that BB never connected is not written down. It stands beside the run's copy all the same.
    const worktreePath = readingCopy?.worktreePath ?? (run.reviewChange && ownCopy ? ownCopy + READING_COPY_SUFFIX : null);
    if (!repoRoot || worktreePath === null || run.hostId === null) return null;
    const { removed, reason } = await deps.hostCaller.removeRunWorkspace(
      { repoRoot, worktreePath, discard: true }, { hostId: run.hostId, timeoutMs: REMOVE_TIMEOUT_MS },
    ).catch((error) => ({ removed: false, reason: errorText(error) }));
    if (!removed) return "the folder of the reviewers stays: " + (reason ?? "the machine kept it");
    if (!readingCopy) return null;
    const disconnected = await deps.coreBridgeService.disconnectWorkingCopy({ environmentId: readingCopy.environmentId });
    if (!disconnected.ok) return "BB kept its connection to the folder of the reviewers: " + (disconnected.error ?? "unknown error");
    deps.storeReadingCopy(run.pipelineId, null);
    return null;
  }

  async function release(run: RunWorkspaceTarget): Promise<RunWorkspaceReleaseResult> {
    const workspace = run.runWorkspace ?? null;
    if (workspace === null || workspace.mode !== "own" || (workspace.removedAt ?? null) !== null) {
      return { released: false, reason: "the run has no working copy of its own" };
    }
    // A run whose copy is gone is never looked at again, so its own copy goes last.
    const left = await dropReadingCopy(run);
    if (left !== null) {
      logger.warn("release", "Working copy was kept", { runId: run.runId, reason: left });
      return { released: false, reason: left };
    }
    const repoRoot = workspace.repoRoot ?? null;
    const worktreePath = workspace.worktreePath ?? null;
    if (run.hostId === null || repoRoot === null || worktreePath === null) {
      return { released: false, reason: "the place of the working copy is unknown" };
    }
    let reason: string | null;
    try {
      // The machine decides: it refuses while the copy holds work that no commit has.
      const removal = await deps.hostCaller.removeRunWorkspace(
        { repoRoot, worktreePath },
        { hostId: run.hostId, timeoutMs: REMOVE_TIMEOUT_MS },
      );
      reason = removal.removed ? null : removal.reason ?? "the machine kept the folder";
    } catch (error) {
      reason = errorText(error);
    }
    if (reason === null && run.environmentId !== null) {
      const disconnected = await deps.coreBridgeService.disconnectWorkingCopy({ environmentId: run.environmentId });
      if (!disconnected.ok) reason = "BB kept its connection: " + (disconnected.error ?? "unknown error");
    }
    if (reason !== null) {
      logger.warn("release", "Working copy was kept", { runId: run.runId, reason });
      return { released: false, reason };
    }
    deps.markRunWorkspaceRemoved(run.pipelineId);
    return { released: true, reason: null };
  }

  async function releaseFinished(
    options: { projectId?: string; dryRun?: boolean; automatic?: boolean } = {},
  ): Promise<ReleaseFinishedRunWorkspacesResult> {
    const result: ReleaseFinishedRunWorkspacesResult = {
      scanned: 0, cleaned: 0, keptActive: 0, cleanedEnvironmentIds: [], errors: [],
    };
    for (const run of deps.listRunsWithCopy(options.projectId)) {
      if (run.runWorkspace?.mode !== "own" || (run.runWorkspace.removedAt ?? null) !== null) {
        continue;
      }
      result.scanned += 1;
      if (!ENDED_STATUSES.has(run.status)) {
        result.keptActive += 1;
        continue;
      }
      if (options.automatic === true) {
        const storedDelivery = run.runWorkspace.delivery?.settings;
        const policy = storedDelivery !== undefined
          ? gitDeliverySettingsSchema.parse(storedDelivery)
          : await deps.getGitDeliverySettings(sectionOfRun({
              projectId: run.projectId,
              hostId: run.hostId,
              workspaceRoot: run.workspaceRoot,
              section: run.sectionFolder ? { folder: run.sectionFolder, top: null } : null,
            }));
        if (!policy.autoCleanupWorktree) {
          result.keptActive += 1;
          continue;
        }
        if (run.status === "failed") {
          result.keptActive += 1;
          continue;
        }
        if (run.status === "completed") {
          const delivered = run.delivery !== null && run.delivery !== undefined
            ? shouldAutoCleanupWorktreeAfterDelivery(policy, run.delivery)
            : (run.runWorkspace.deliveredAt ?? null) !== null;
          if (!delivered) {
            result.keptActive += 1;
            continue;
          }
        }
      }
      if (options.dryRun !== true) {
        const { released, reason } = await release(run);
        if (!released) {
          result.errors.push(run.runId + ": " + String(reason));
          continue;
        }
      }
      result.cleaned += 1;
      result.cleanedEnvironmentIds.push(run.environmentId ?? run.runId);
    }
    return result;
  }

  return { prepare, openStartingCode, writePlan, restoreReviewedFiles, openReadingCopy, findUncheckedFiles, release, releaseFinished };
}
