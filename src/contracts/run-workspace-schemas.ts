import { z } from "zod";
import { MOST_PATHS_OF_CARDS } from "./limits";
import { gitDeliverySettingsSchema } from "./pm-schemas";

const absolutePathSchema = z.string().min(1).max(4000);
const commitSchema = z.string().regex(/^[0-9a-f]{40,64}$/i);

/** Folder inside a working copy for files the orchestrator hands to agents. It ignores itself in git. */
export const RUN_FILES_DIR = ".graph-orchestrator";
/** The whole request, word for word. */
export const RUN_TASK_FILE = RUN_FILES_DIR + "/task.txt";
/** The current plan of the run with the full text of every task. */
export const RUN_PLAN_FILE = RUN_FILES_DIR + "/plan.txt";
/** How the code of the project is laid out, as its owner's folder says it. Most projects keep that text out of git. */
export const RUN_STRUCTURE_FILE = RUN_FILES_DIR + "/architecture.md";
/** All rules of the project in full. */
export const RUN_RULES_FILE = RUN_FILES_DIR + "/rules.md";
/** The page of rules this plugin keeps. */
export const OWN_RULES_PAGE = ".orchestrator/wiki/RULES.md";

/** What to do with edits of the source folder that no commit holds yet. */
export const uncommittedChangesModeSchema = z.enum(["include", "leave"]);
export type UncommittedChangesMode = z.infer<typeof uncommittedChangesModeSchema>;

/** A branch or commit name as people write it; never something git could read as an option or range. */
export const startRefSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9_./@+#-]*$/)
  .refine((ref) => !ref.includes(".."), "ranges are not allowed");

export const inspectRunSourceHostInputSchema = z.strictObject({
  sourcePath: absolutePathSchema,
  /** Asks whether these branches exist, here or on the server. */
  branches: z.array(z.string().min(1).max(200)).max(4).default([]),
  /** The copy of a run that is delivered: its files say from which of these branches the project puts itself online. */
  deliveredFrom: absolutePathSchema.optional(),
});
export type InspectRunSourceHostInput = z.input<typeof inspectRunSourceHostInputSchema>;

export const inspectRunSourceHostOutputSchema = z.strictObject({
  /** `missing`: no such folder. `not-a-repository` and `no-commits` cannot get a working copy. */
  kind: z.enum(["repository", "not-a-repository", "no-commits", "missing"]),
  repoRoot: z.string().nullable(),
  branch: z.string().nullable(),
  headCommit: z.string().nullable(),
  changedFiles: z.array(z.string()),
  changedFileCount: z.number().int().nonnegative(),
  /** A merge, rebase or cherry-pick that is not finished, or files with conflicts. */
  unfinishedOperation: z.string().nullable(),
  /** The main branch by the word of the server; without a server the only one of the two usual names. */
  defaultBranch: z.string().nullable().default(null),
  /** False when the server did not answer: the name is then what the clone once noted. */
  isDefaultBranchCertain: z.boolean().default(false),
  existingBranches: z.array(z.string()).default([]),
  /** Of the asked branches and the default one: those whose push puts the project online. Empty also when nobody can tell. */
  goesLiveFrom: z.array(z.string()).default([]),
});
export type InspectRunSourceHostOutput = z.infer<typeof inspectRunSourceHostOutputSchema>;

export const createRunWorkspaceHostInputSchema = z.strictObject({
  sourcePath: absolutePathSchema,
  /** Folder name of the copy; unique per run. */
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,59}$/),
  branchName: startRefSchema,
  startRef: startRefSchema.optional(),
  uncommittedChanges: uncommittedChangesModeSchema,
  taskText: z.string().max(40000).optional(),
  /** Files the task relies on, relative to `sourcePath`. No copy is made when one of them is missing. */
  expectedPaths: z.array(z.string().min(1).max(500)).max(MOST_PATHS_OF_CARDS).optional(),
});
export type CreateRunWorkspaceHostInput = z.infer<typeof createRunWorkspaceHostInputSchema>;

export const createRunWorkspaceHostOutputSchema = z.strictObject({
  ok: z.boolean(),
  error: z.string().nullable(),
  repoRoot: z.string().nullable(),
  worktreePath: z.string().nullable(),
  /** The folder agents work in: the same subfolder of the copy that `sourcePath` is of the repository. */
  workspacePath: z.string().nullable(),
  branchName: z.string().nullable(),
  /** Branch the run started from; null for a detached HEAD or a bare commit. */
  startBranch: z.string().nullable(),
  /** The run's own work is everything after this commit; it already holds the included changes. */
  baseCommit: z.string().nullable(),
  snapshotCommit: z.string().nullable(),
  snapshotFileCount: z.number().int().nonnegative(),
  /** Files of the source folder that were left out, with the reason. */
  leftOut: z.array(z.string()),
  /** False when the lock files differ from the source, so its dependencies were not copied. */
  dependenciesReady: z.boolean(),
  /** Rule files of the folders above the repository; agents in the copy cannot find them on their own. */
  parentRuleFiles: z.array(z.string()),
  reused: z.boolean(),
  /** Expected files that the starting point does not have. */
  missingPaths: z.array(z.string()).default([]),
});
export type CreateRunWorkspaceHostOutput = z.infer<typeof createRunWorkspaceHostOutputSchema>;

export const removeRunWorkspaceHostInputSchema = z.strictObject({
  repoRoot: absolutePathSchema,
  worktreePath: absolutePathSchema,
  /** Only for a copy that was made to check the starting code: remove it with everything the checks left. */
  discard: z.boolean().optional(),
});
export type RemoveRunWorkspaceHostInput = z.infer<typeof removeRunWorkspaceHostInputSchema>;

export const removeRunWorkspaceHostOutputSchema = z.strictObject({
  removed: z.boolean(),
  reason: z.string().nullable(),
});
export type RemoveRunWorkspaceHostOutput = z.infer<typeof removeRunWorkspaceHostOutputSchema>;

export const reviewChangeFileSchema = z.strictObject({
  path: z.string().min(1),
  /** Null for a binary file. */
  added: z.number().int().nonnegative().nullable(),
  deleted: z.number().int().nonnegative().nullable(),
  /** The file is listed, but its lines are not in the patch: generated, binary or too large. */
  omitted: z.boolean().default(false),
});
export type ReviewChangeFile = z.infer<typeof reviewChangeFileSchema>;

export const reviewChangeSchema = z.strictObject({
  /** Relative to the workspace folder. */
  patchPath: z.string().min(1),
  baseCommit: commitSchema,
  /** Tree of the reviewed content; an unchanged tree means an unchanged change. */
  tree: commitSchema,
  /** The commit the checked files stood on; commits made later were never checked. */
  headCommit: commitSchema.nullable().default(null),
  round: z.string().min(1).max(80),
  fileCount: z.number().int().nonnegative(),
  added: z.number().int().nonnegative(),
  deleted: z.number().int().nonnegative(),
  files: z.array(reviewChangeFileSchema).max(300),
  /** Changed paths that `files` does not name: old names of moved files and everything beyond its limit. */
  otherPaths: z.array(z.string().min(1)).max(1000).optional(),
  otherPathCount: z.number().int().nonnegative().optional(),
  /** Names of environment variables the change reads and the start does not know. Never a value. */
  newSettings: z.array(z.string().min(1).max(200)).max(40).optional(),
  /** The patch holds only what changed since these files; the counts and names above still cover the whole run. */
  incrementalFromTree: commitSchema.optional(),
});
export type ReviewChange = z.input<typeof reviewChangeSchema>;

/**
 * Names the commit delivery made of a reviewed tree. A commit hook of the project may format the files, so
 * a repeated delivery cannot recognise its own commit by its content. The ref goes away with the copy.
 */
export function deliveredCommitRef(tree: string): string {
  return "refs/worktree/graph-orchestrator/delivery-" + tree;
}

/** Stands beside it as long as the project's commit hooks have changed the content and nobody has checked the result. */
export function uncheckedCommitRef(tree: string): string {
  return "refs/worktree/graph-orchestrator/unchecked-" + tree;
}

export const writeReviewChangeHostInputSchema = z.strictObject({
  workspacePath: absolutePathSchema,
  /** Full or abbreviated; the answer names the full one. */
  baseCommit: z.string().regex(/^[0-9a-f]{7,64}$/i),
  round: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/),
  /** The files reviewed last: the patch then shows only what changed since. Ignored when git cannot compare with it. */
  previousTree: z.string().min(1).optional(),
});
export type WriteReviewChangeHostInput = z.infer<typeof writeReviewChangeHostInputSchema>;

export const writeReviewChangeHostOutputSchema = z.strictObject({
  ok: z.boolean(),
  error: z.string().nullable(),
  change: reviewChangeSchema.nullable(),
});
export type WriteReviewChangeHostOutput = z.infer<typeof writeReviewChangeHostOutputSchema>;

/** Replaces the plan file of a working copy, before a stage starts that reads it. */
export const writeRunPlanHostInputSchema = z.strictObject({
  workspacePath: absolutePathSchema,
  planText: z.string().min(1).max(2_000_000),
});
export type WriteRunPlanHostInput = z.infer<typeof writeRunPlanHostInputSchema>;

export const writeRunPlanHostOutputSchema = z.strictObject({
  ok: z.boolean(),
  error: z.string().nullable(),
});
export type WriteRunPlanHostOutput = z.infer<typeof writeRunPlanHostOutputSchema>;

/**
 * Lays the checked files out in a folder of its own, where reviewers read them. The limits of an agent differ from
 * provider to provider, and Codex can always write; here nothing it writes can reach the work of the run.
 */
export const openReadingCopyHostInputSchema = z.strictObject({
  workspacePath: absolutePathSchema,
  tree: z.string().regex(/^[0-9a-f]{40,64}$/),
});
export type OpenReadingCopyHostInput = z.infer<typeof openReadingCopyHostInputSchema>;

export const openReadingCopyHostOutputSchema = z.strictObject({
  ok: z.boolean(),
  error: z.string().nullable(),
  worktreePath: z.string().nullable(),
  workspacePath: z.string().nullable(),
});
export type OpenReadingCopyHostOutput = z.infer<typeof openReadingCopyHostOutputSchema>;

/** Folder of the project that keeps one short file per delivered run. */
export const RUN_PASSPORT_DIR = ".orchestrator/runs";

/** Adds the passport of a run to the checked files. Only git's storage changes, neither the folder nor the index. */
export const addRunPassportHostInputSchema = z.strictObject({
  workspacePath: absolutePathSchema,
  tree: commitSchema,
  /** Relative to the project folder. */
  passportPath: z.string().max(200).regex(/^\.orchestrator\/runs\/[A-Za-z0-9_][A-Za-z0-9._-]*\.md$/),
  text: z.string().min(1).max(8000),
});
export type AddRunPassportHostInput = z.infer<typeof addRunPassportHostInputSchema>;

export const addRunPassportHostOutputSchema = z.strictObject({
  ok: z.boolean(),
  error: z.string().nullable(),
  /** The checked files plus the passport; null when this project does not keep passports. */
  tree: commitSchema.nullable(),
  /** Relative to the project folder. Another name than the asked one when that name was taken. */
  passportPath: z.string().nullable(),
});
export type AddRunPassportHostOutput = z.infer<typeof addRunPassportHostOutputSchema>;

/** Divides the commit delivery made into one commit per card. The files stay exactly the same. */
export const splitCommitByCardsHostInputSchema = z.strictObject({
  workspacePath: absolutePathSchema,
  /** The commit delivery just made; it has to be the current one. */
  commit: commitSchema,
  /** What delivery wrote into it. A project whose hooks change messages keeps its one commit. */
  message: z.string().min(1).max(20_000),
  /** In the order of the plan. A file belongs to the first group that names it; the rest stays with `message`. */
  groups: z.array(z.strictObject({
    /** Files and folders in lower case, relative to the project folder. */
    roots: z.array(z.string().min(1).max(500)).min(1).max(2000),
    message: z.string().min(1).max(20_000),
  })).min(2).max(100),
  /** Moves to the new commit together with the branch, so that a repeated delivery finds its work. */
  deliveredRef: z.string().max(200).regex(/^refs\/worktree\/graph-orchestrator\/delivery-[0-9a-f]{40,64}$/),
});
export type SplitCommitByCardsHostInput = z.infer<typeof splitCommitByCardsHostInputSchema>;

export const splitCommitByCardsHostOutputSchema = z.strictObject({
  ok: z.boolean(),
  error: z.string().nullable(),
  /** How many commits hold the work now; 1 when it stayed as it was. */
  commits: z.number().int().positive(),
  /** Why one commit was kept although there are several cards. */
  keptBecause: z.string().nullable(),
});
export type SplitCommitByCardsHostOutput = z.infer<typeof splitCommitByCardsHostOutputSchema>;

/** Read by the same parser that later opens the page: an "@" may also stand in an ordinary address. */
function hasNoLogin(url: string): boolean {
  // What is no address at all is refused by the check before this one.
  if (!URL.canParse(url)) return true;
  const { username, password } = new URL(url);
  return username === "" && password === "";
}

/** A public page and what it shows only once the change is live. */
export const livePageSchema = z.strictObject({
  url: z.url({ protocol: /^https?$/ }).max(1000).refine(hasNoLogin, "leave a login out of the address"),
  expect: z.string().trim().min(1).max(300).describe("Text the page contains only after this change, word for word"),
});
export const readLivePageHostInputSchema = livePageSchema;
export type ReadLivePageHostInput = z.infer<typeof readLivePageHostInputSchema>;

export const livePageAnswerSchema = z.strictObject({
  /** absent: the page was read and does not have the text. unknown: nobody can say, for example when nothing answered. */
  result: z.enum(["shown", "absent", "unknown"]),
  /** Null when nothing answered. */
  status: z.number().int().nullable(),
  detail: z.string().max(400),
});
export type LivePageAnswer = z.infer<typeof livePageAnswerSchema>;

/** Runs whose delivered commits were undone in the history of a folder. */
export const findRevertedRunsHostInputSchema = z.strictObject({
  workspacePath: absolutePathSchema,
});
export type FindRevertedRunsHostInput = z.infer<typeof findRevertedRunsHostInputSchema>;

/** The commit that undid the work of a run, and what it says about the reason. */
export const runRevertSchema = z.strictObject({
  commit: commitSchema,
  message: z.string().max(1000),
});
export type RunRevert = z.infer<typeof runRevertSchema>;

/** The pull request a finished run opened. It waits for the owner until `releasedAt`. */
export const runPullRequestSchema = z.strictObject({
  url: z.url({ protocol: /^https?$/ }),
  /** The commit that was checked and sent. The yes of the owner is for this one and for nothing that came later. */
  commit: commitSchema,
  /** Null when nobody could say which branch is the main one; the server then chose it. */
  baseBranch: z.string().min(1).nullable(),
  /** The project puts itself online from that branch, so releasing the work changes what people see. */
  goesLive: z.boolean(),
  releasedAt: z.number().int().nonnegative().nullable(),
});
export type RunPullRequest = z.infer<typeof runPullRequestSchema>;

export const findRevertedRunsHostOutputSchema = z.strictObject({
  ok: z.boolean(),
  error: z.string().nullable(),
  runs: z.array(runRevertSchema.extend({ runId: z.string().min(1).max(200) })).max(200),
});
export type FindRevertedRunsHostOutput = z.infer<typeof findRevertedRunsHostOutputSchema>;

/** Takes the files of tasks that left the run out of its copy and keeps the whole state before that on a branch. */
export const takeOutTaskFilesHostInputSchema = z.strictObject({
  workspacePath: absolutePathSchema,
  /** The files go back to this commit. */
  baseCommit: commitSchema,
  /** Files and folders of those tasks in lower case, relative to the project folder. */
  roots: z.array(z.string().min(1).max(500)).min(1).max(2000),
  /** Wanted name; a number is added when it is taken by other work. */
  branchName: startRefSchema,
  runId: z.string().min(1).max(160),
});
export type TakeOutTaskFilesHostInput = z.infer<typeof takeOutTaskFilesHostInputSchema>;

export const takeOutTaskFilesHostOutputSchema = z.strictObject({
  ok: z.boolean(),
  error: z.string().nullable(),
  branchName: z.string().nullable(),
  /** Files of those tasks that differed from the start, relative to the repository. */
  files: z.array(z.string()),
});
export type TakeOutTaskFilesHostOutput = z.infer<typeof takeOutTaskFilesHostOutputSchema>;

export const restoreReviewedFilesHostInputSchema = z.strictObject({
  workspacePath: absolutePathSchema,
  /** The tree that was checked and reviewed. */
  tree: commitSchema,
  /** Only names the files that differ; nothing is changed. */
  checkOnly: z.boolean().optional(),
});
export type RestoreReviewedFilesHostInput = z.infer<typeof restoreReviewedFilesHostInputSchema>;

export const restoreReviewedFilesHostOutputSchema = z.strictObject({
  ok: z.boolean(),
  error: z.string().nullable(),
  /** Files that differed from the reviewed ones; empty when nothing had changed. */
  files: z.array(z.string()),
  /** Folder outside the copy with a patch and everything else that was taken out. */
  savedAs: z.string().nullable(),
});
export type RestoreReviewedFilesHostOutput = z.infer<typeof restoreReviewedFilesHostOutputSchema>;

/** Where a run works. Decided before the run is stored, so a stored run never waits for its folder. */
export const runWorkspaceSchema = z.strictObject({
  /** `own`: a separate folder and branch. `shared`: the source folder itself, see `sharedReason`. */
  mode: z.enum(["own", "shared"]),
  sourcePath: z.string().nullable(),
  sharedReason: z.string().nullable().default(null),
  repoRoot: z.string().nullable().default(null),
  worktreePath: z.string().nullable().default(null),
  branchName: z.string().nullable().default(null),
  startBranch: z.string().nullable().default(null),
  baseCommit: z.string().nullable().default(null),
  snapshotCommit: z.string().nullable().default(null),
  leftOut: z.array(z.string()).default([]),
  dependenciesReady: z.boolean().default(true),
  parentRuleFiles: z.array(z.string()).default([]),
  /** Where the reviewers of this run read, and which files lie there. */
  readingCopy: z.strictObject({
    environmentId: z.string().min(1), worktreePath: z.string().min(1), workspacePath: z.string().min(1), tree: z.string().min(1),
  }).nullable().default(null),
  /** How the work is delivered, fixed at the start: a change of the settings is for the next run. Null for runs before v1.20.0. */
  delivery: z.strictObject({
    settings: gitDeliverySettingsSchema,
    /** Somebody chose the base branch. Otherwise it is what could be found out at the start, and delivery asks again. */
    isBaseNamed: z.boolean().default(false),
    defaultBranch: z.string().nullable(),
    /**
     * Of a run that is a part of a big plan. `part`: its work goes into the branch of the plan and is sent nowhere.
     * `whole`: it brings that branch to its end, so everything on it is delivered the way the settings say.
     */
    ofPlan: z.enum(["part", "whole"]).nullable().default(null),
    /**
     * Where the plan was made from, on its last run. All of it goes into that branch or nowhere: what only that one holds came
     * along. And the last run answers for all parts, so it is compared with that commit.
     */
    planBeganAt: z.strictObject({ branch: z.string().min(1), commit: z.string().min(1) }).nullable().default(null),
  }).nullable().default(null),
  /** Set once the work is delivered, right before the folder is taken away. A second delivery would find none, so the run can only end. */
  deliveredAt: z.number().int().nonnegative().nullable().default(null),
  /** Set once the folder is gone; the branch stays. */
  removedAt: z.number().int().nonnegative().nullable().default(null),
});
export type RunWorkspace = z.output<typeof runWorkspaceSchema>;
export type RunWorkspaceInput = z.input<typeof runWorkspaceSchema>;

/** Folder name endings of throwaway copies: the starting code, and the files under review. Nothing else may be discarded. */
export const BASELINE_COPY_SUFFIX = "-baseline";
export const READING_COPY_SUFFIX = "-reading";

/** Working copies of runs are never the folder of a project. */
export function isRunWorkspacePath(value: string): boolean {
  return /[\\/]\.graph-orchestrator[\\/]worktrees[\\/]/.test(value);
}
