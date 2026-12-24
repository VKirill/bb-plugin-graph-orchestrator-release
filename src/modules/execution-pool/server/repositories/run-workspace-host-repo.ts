import { createHash, randomBytes } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, readFile, readdir, readlink, realpath, rename, rm, rmdir, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  BASELINE_COPY_SUFFIX,
  createRunWorkspaceHostInputSchema,
  deliveredCommitRef,
  inspectRunSourceHostInputSchema,
  removeRunWorkspaceHostInputSchema,
  restoreReviewedFilesHostInputSchema,
  writeReviewChangeHostInputSchema,
  addRunPassportHostInputSchema,
  splitCommitByCardsHostInputSchema,
  takeOutTaskFilesHostInputSchema,
  openReadingCopyHostInputSchema,
  writeRunPlanHostInputSchema,
  type CreateRunWorkspaceHostInput,
  type CreateRunWorkspaceHostOutput,
  type InspectRunSourceHostInput,
  type InspectRunSourceHostOutput,
  type RemoveRunWorkspaceHostInput,
  type RemoveRunWorkspaceHostOutput,
  type RestoreReviewedFilesHostInput,
  type RestoreReviewedFilesHostOutput,
  type ReviewChangeFile,
  type WriteReviewChangeHostInput,
  type WriteReviewChangeHostOutput,
  type AddRunPassportHostInput,
  type AddRunPassportHostOutput,
  type SplitCommitByCardsHostInput,
  type SplitCommitByCardsHostOutput,
  type TakeOutTaskFilesHostInput,
  type TakeOutTaskFilesHostOutput,
  type OpenReadingCopyHostInput,
  type OpenReadingCopyHostOutput,
  type WriteRunPlanHostInput,
  type WriteRunPlanHostOutput,
  READING_COPY_SUFFIX,
  RUN_FILES_DIR,
  OWN_RULES_PAGE,
  RUN_PLAN_FILE,
  RUN_RULES_FILE,
  RUN_STRUCTURE_FILE,
  RUN_TASK_FILE,
} from "@/src/contracts/run-workspace-schemas";
import { readAiFactoryNotes } from "@/src/shared/ai-factory-notes";
import type { MainBranch } from "../../models/base-branch";
import { readContainedText } from "@/src/shared/contained-file";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { layoutThatHolds, rulesThatHold } from "@/src/shared/notes-that-hold";
import { redactSecrets } from "@/src/shared/redaction";
import { isPrivateEnvironmentFile } from "@/src/shared/secret-forms";
import { goesLiveOnPush, isWorkflowFile, WORKFLOW_FOLDER } from "../../models/goes-live";
import { READS_A_SETTING, settingsReadIn } from "../../models/new-settings";
import { matchSecretLeakRules, scanAddedLinesForSecretLeaks } from "../../models/stage0-checks";
import {
  errorText, git, gitBytes, gitCommitOrNull, gitDirOf, GitError, runGit, runGitBytes, splitNul, topFolderOf, type GitCallOptions,
} from "./git-commands";

const RUN_META_FILE = "graph-orchestrator-run.json";
/** Next to a copy while it is being built. Only a copy with this file may be removed as unfinished. */
const BUILDING_SUFFIX = ".building";
/** Next to a copy: what was taken out of it before delivery. It outlives the copy. */
const LEFTOVERS_SUFFIX = ".leftovers";
const PARALLEL_COPIES = 8;
const SERVER_ANSWER_MS = 15_000;
const CHANGED_FILES_LIMIT = 40;
const LEFT_OUT_LIMIT = 40;
const REVIEW_FILES_LIMIT = 300;
const OTHER_PATHS_LIMIT = 1000;
const MAX_SNAPSHOT_FILE_BYTES = 50 * 1024 * 1024;
const MAX_ENV_FILE_BYTES = 256 * 1024;
const MAX_PATCH_LINES_PER_FILE = 3000;
const MAX_PATCH_BYTES = 2 * 1024 * 1024;
const LOCK_FILES = [
  "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb",
];
const GENERATED_FILE_RE =
  /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|composer\.lock|Gemfile\.lock|go\.sum)$|\.(?:min\.(?:js|css)|map|snap)$/i;

export interface RunWorkspaceHostOptions {
  logger?: StructuredLogger;
  signal?: AbortSignal;
  /** Where working copies live; outside every project so that no tool of a project scans them. */
  worktreesRoot?: string;
  /** How long the server of a project may think about a question. */
  serverAnswerMs?: number;
}

class MissingPathsError extends Error {
  constructor(readonly paths: string[]) {
    super("the starting point does not have these files: " + paths.join(", "));
  }
}

async function pathExists(target: string): Promise<boolean> {
  return lstat(target).then(() => true, () => false);
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

/** Puts a file in place without ever writing through a link that stands there. */
async function replaceFile(target: string, content: string | Buffer): Promise<void> {
  const temporary = target + "." + randomBytes(4).toString("hex") + ".tmp";
  await writeFile(temporary, content, { flag: "wx" });
  await rename(temporary, target).catch(async (error: unknown) => {
    await unlink(temporary).catch(() => undefined);
    throw error;
  });
}

const queues = new Map<string, Promise<unknown>>();

/** Copies of one repository are made and removed one after another: a repeated call must not meet a half-built copy. */
async function oneAtATime<T>(key: string, work: () => Promise<T>): Promise<T> {
  const current = (queues.get(key) ?? Promise.resolve()).then(work, work);
  queues.set(key, current);
  try {
    return await current;
  } finally {
    if (queues.get(key) === current) queues.delete(key);
  }
}

/**
 * Its server knows best: what a clone once noted stays there when the branch gets another name. The note is only passed on
 * as what it is, when the server does not answer in short time. A null name means that nobody can say it.
 */
async function defaultBranchOf(repoRoot: string, call: GitCallOptions, serverAnswerMs: number): Promise<MainBranch> {
  const hasServer = (await runGit(repoRoot, ["remote", "get-url", "origin"], call)).code === 0;
  if (hasServer) {
    // A server behind a sleeping VPN stays silent instead of refusing. That is no fault of this machine.
    const asked = await runGit(repoRoot, ["ls-remote", "--symref", "origin", "HEAD"], { ...call, timeoutMs: serverAnswerMs })
      .catch((error: unknown) => {
        if (call.signal?.aborted === true) throw error;
        return null;
      });
    const told = asked?.code === 0 ? /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(asked.stdout)?.[1] : undefined;
    if (told !== undefined) return { name: told, isCertain: true };
    if (asked?.code !== 0) {
      const noted = await runGit(repoRoot, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], call);
      const name = noted.code === 0 ? noted.stdout.trim().replace(/^refs\/remotes\/origin\//, "") : "";
      const isThere = name !== "" && await gitCommitOrNull(repoRoot, "refs/remotes/origin/" + name, call) !== null;
      return { name: isThere ? name : null, isCertain: false };
    }
  }
  // No server, or one that points at a branch it does not have, as a plain repository on an own server often does.
  const usual = [];
  for (const branch of ["main", "master"]) if (await branchExists(repoRoot, branch, call)) usual.push(branch);
  return usual.length === 1 ? { name: usual[0]!, isCertain: true } : { name: null, isCertain: !hasServer };
}

async function branchExists(repoRoot: string, branch: string, call: GitCallOptions): Promise<boolean> {
  return await gitCommitOrNull(repoRoot, "refs/heads/" + branch, call) !== null ||
    await gitCommitOrNull(repoRoot, "refs/remotes/origin/" + branch, call) !== null;
}

interface FolderLook {
  repoRoot: string;
  gitDir: string;
  branch: string | null;
  headCommit: string | null;
  changedFiles: string[];
  hasConflicts: boolean;
}

/** Two questions to git tell everything about a folder. Null: it is no repository, and git itself says so. */
async function lookAtFolder(folder: string, call: GitCallOptions): Promise<FolderLook | null> {
  const place = await runGit(folder, ["rev-parse", "--show-toplevel", "--absolute-git-dir"], call);
  if (place.code !== 0) {
    // Of a broken one git says nearly the same, but it names the lost place, or the entry still stands here.
    if (/not a git repository \(or any/i.test(place.stderr) && !await pathExists(path.join(folder, ".git"))) return null;
    throw new GitError("git could not read " + folder + ": " + place.stderr.trim().slice(0, 500));
  }
  const [top = "", gitDir = ""] = place.stdout.split(/\r?\n/);
  const repoRoot = await realpath(top);
  const look: FolderLook = { repoRoot, gitDir: path.resolve(gitDir), branch: null, headCommit: null, changedFiles: [], hasConflicts: false };
  const entries = splitNul(await git(repoRoot, [
    "status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all", "--ignore-submodules=none",
  ], call));
  /** How many fields stand before the name of the file. */
  const fieldsBefore: Record<string, number> = { "1": 8, "2": 9, u: 10, "?": 1, "!": 1 };
  for (let index = 0; index < entries.length; index += 1) {
    const fields = entries[index]!.split(" ");
    const kind = fields[0]!;
    if (kind === "#") {
      const value = fields.slice(2).join(" ");
      if (fields[1] === "branch.oid" && value !== "(initial)") look.headCommit = value;
      if (fields[1] === "branch.head" && value !== "(detached)") look.branch = value;
      continue;
    }
    look.changedFiles.push(fields.slice(fieldsBefore[kind]).join(" "));
    if (kind === "u") look.hasConflicts = true;
    // A rename is followed by its old name as an entry of its own.
    if (kind === "2") index += 1;
  }
  return look;
}

/** Only a help for the owner's decision, so whatever cannot be read says nothing. */
async function branchesThatGoLive(folder: string, branches: readonly string[], call: GitCallOptions): Promise<string[]> {
  try {
    const top = await realpath(await topFolderOf(folder, call));
    const workflows = (await readdir(path.join(top, WORKFLOW_FOLDER))).filter(isWorkflowFile)
      .map((name) => ({ name, text: readContainedText(top, WORKFLOW_FOLDER + "/" + name) ?? "" }));
    return branches.filter((branch) => workflows.some(({ name, text }) => goesLiveOnPush(name, text, branch)));
  } catch {
    return [];
  }
}

export async function inspectRunSourceOnHost(
  input: InspectRunSourceHostInput,
  options: RunWorkspaceHostOptions = {},
): Promise<InspectRunSourceHostOutput> {
  const { sourcePath, branches, deliveredFrom } = inspectRunSourceHostInputSchema.parse(input);
  const nothing = {
    repoRoot: null, branch: null, headCommit: null, changedFiles: [], changedFileCount: 0, unfinishedOperation: null,
    defaultBranch: null, isDefaultBranchCertain: false, existingBranches: [], goesLiveFrom: [],
  };
  const isFolder = await stat(sourcePath).then((entry) => entry.isDirectory(), () => false);
  if (!isFolder) {
    return { kind: "missing", ...nothing };
  }
  const call = { signal: options.signal };
  const look = await lookAtFolder(sourcePath, call);
  if (look === null) return { kind: "not-a-repository", ...nothing };
  const { repoRoot, gitDir, headCommit, changedFiles } = look;
  if (headCommit === null) return { kind: "no-commits", ...nothing, repoRoot };
  let unfinishedOperation = look.hasConflicts ? "files with merge conflicts" : null;
  for (const [marker, name] of [
    ["MERGE_HEAD", "merge"], ["rebase-merge", "rebase"], ["rebase-apply", "rebase"], ["CHERRY_PICK_HEAD", "cherry-pick"],
  ] as const) {
    if (await pathExists(path.join(gitDir, marker))) unfinishedOperation = "an unfinished " + name;
  }
  const existingBranches: string[] = [];
  for (const asked of branches) if (await branchExists(repoRoot, asked, call)) existingBranches.push(asked);
  // Only whoever asks about branches delivers something, and only then the server is worth a question.
  const main = branches.length === 0 ? { name: null, isCertain: false } : await defaultBranchOf(repoRoot, call, options.serverAnswerMs ?? SERVER_ANSWER_MS);
  return {
    kind: "repository",
    defaultBranch: main.name,
    isDefaultBranchCertain: main.isCertain,
    existingBranches,
    goesLiveFrom: deliveredFrom === undefined ? []
      : await branchesThatGoLive(deliveredFrom, [...new Set([...branches, ...(main.name === null ? [] : [main.name])])], call),
    repoRoot,
    branch: look.branch,
    headCommit,
    changedFiles: changedFiles.slice(0, CHANGED_FILES_LIMIT).map(redactSecrets),
    changedFileCount: changedFiles.length,
    unfinishedOperation,
  };
}

/**
 * Git reads a file again when it is not older than the index: an edit of the same size within the same second
 * changes nothing else that git compares. A copy with a new date would switch that off and lose the edit.
 */
async function copyIndex(from: string, to: string): Promise<void> {
  const written = Math.floor((await stat(from)).mtimeMs / 1000);
  await copyFile(from, to);
  await utimes(to, written, written);
}

/**
 * Lets `work` use a throwaway index that holds the whole content of a working folder: committed,
 * changed and new files, minus what .gitignore excludes and `leaveOut` names. The real index is untouched.
 */
async function withFolderIndex<T>(
  repoRoot: string,
  leaveOut: readonly string[],
  signal: AbortSignal | undefined,
  work: (call: GitCallOptions) => Promise<T>,
): Promise<T> {
  const gitDir = await gitDirOf(repoRoot, { signal });
  const indexFile = path.join(gitDir, "graph-orchestrator-index-" + randomBytes(6).toString("hex"));
  const call = { signal, env: { GIT_INDEX_FILE: indexFile } };
  try {
    const copied = await copyIndex(path.join(gitDir, "index"), indexFile).then(() => true, () => false);
    if (!copied) await git(repoRoot, ["read-tree", "HEAD"], call);
    await git(repoRoot, ["add", "-A", "--", ".", ...leaveOut.map((file) => ":(top,exclude,literal)" + file)], call);
    return await work(call);
  } finally {
    await unlink(indexFile).catch(() => undefined);
    await unlink(indexFile + ".lock").catch(() => undefined);
  }
}

async function writeTree(repoRoot: string, call: GitCallOptions): Promise<string> {
  return (await git(repoRoot, ["write-tree"], call)).trim();
}

async function writeFolderTree(repoRoot: string, signal: AbortSignal | undefined): Promise<string> {
  return withFolderIndex(repoRoot, [], signal, (call) => writeTree(repoRoot, call));
}

async function holdsSecret(file: string): Promise<boolean> {
  let tail = "";
  for await (const chunk of createReadStream(file, { encoding: "latin1", highWaterMark: 1024 * 1024 })) {
    const text = tail + String(chunk);
    if (matchSecretLeakRules(text).length > 0) return true;
    // A key can lie across two chunks.
    tail = text.slice(-4096);
  }
  return false;
}

/** Why a file that no commit holds must not become part of the run's history, or null when it may. */
async function reasonToLeaveOut(repoRoot: string, file: string): Promise<string | null> {
  if (file.endsWith("/")) return "a separate git repository";
  if (matchSecretLeakRules(file).length > 0) return "looks like a secret";
  const absolute = path.join(repoRoot, file);
  const entry = await lstat(absolute).catch(() => null);
  if (entry === null || !entry.isFile()) return null;
  if (entry.size > MAX_SNAPSHOT_FILE_BYTES) return "larger than 50 MB";
  return holdsSecret(absolute).then((found) => found ? "looks like a secret" : null, () => "cannot be read");
}

const PRIVATE_FILE = "a private environment file";

interface FolderSnapshot {
  commit: string | null;
  fileCount: number;
  leftOut: string[];
}

async function commitUncommittedChanges(
  repoRoot: string,
  headCommit: string,
  signal: AbortSignal | undefined,
): Promise<FolderSnapshot> {
  const leftOut = new Map<string, string>();
  const untracked = splitNul(
    await git(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"], { signal }),
  );
  for (const entry of untracked) {
    const reason = isPrivateEnvironmentFile(entry) ? PRIVATE_FILE : await reasonToLeaveOut(repoRoot, entry);
    if (reason !== null) leftOut.set(entry.replace(/\/$/, ""), reason);
  }
  const tree = await withFolderIndex(repoRoot, [...leftOut.keys()], signal, async (call) => {
    const everything = await writeTree(repoRoot, call);
    const screened = new Set(untracked);
    const refused: string[] = [];
    // Staged files and edits of committed files can bring a secret just as well as new files.
    const entries = splitNul(await git(
      repoRoot, ["diff", "--no-renames", "--name-status", "-z", headCommit, everything], call,
    ));
    for (let index = 0; index + 1 < entries.length; index += 2) {
      const [status, file] = [entries[index]!, entries[index + 1]!];
      if (status === "D" || screened.has(file)) continue;
      let reason = status === "A" && isPrivateEnvironmentFile(file) ? PRIVATE_FILE : await reasonToLeaveOut(repoRoot, file);
      if (status !== "A" && reason === "looks like a secret") {
        // What the last commit already holds is no news: only the added lines count.
        const added = await git(repoRoot, [
          "diff", "--unified=0", "--no-color", "--text", "--no-ext-diff", "--no-textconv", headCommit, everything, "--",
          ":(top,literal)" + file,
        ], call);
        if (scanAddedLinesForSecretLeaks(added).length === 0) reason = null;
      }
      if (reason === null) continue;
      leftOut.set(file, status === "A" ? reason : "its edit: " + reason);
      refused.push(file);
    }
    if (refused.length === 0) return everything;
    for (let start = 0; start < refused.length; start += 200) {
      await git(
        repoRoot, ["--literal-pathspecs", "reset", "-q", headCommit, "--", ...refused.slice(start, start + 200)], call,
      );
    }
    return writeTree(repoRoot, call);
  });
  const names = [...leftOut].map(([file, reason]) => redactSecrets(file) + " (" + reason + ")");
  if (tree === await treeOf(repoRoot, headCommit, { signal })) {
    return { commit: null, fileCount: 0, leftOut: names };
  }
  const commit = (await git(
    repoRoot,
    ["commit-tree", tree, "-p", headCommit, "-m", "chore(orchestrator): uncommitted changes the run started from"],
    { signal },
  )).trim();
  const files = splitNul(await git(repoRoot, ["diff", "--name-only", "-z", headCommit, commit], { signal }));
  return { commit, fileCount: files.length, leftOut: names };
}

async function treeOf(repoRoot: string, commit: string, call: GitCallOptions): Promise<string> {
  return (await git(repoRoot, ["rev-parse", commit + "^{tree}"], call)).trim();
}

/** Submodules with edits that no commit of theirs holds; the parent repository cannot take them along. */
async function editedSubmodules(repoRoot: string, call: GitCallOptions): Promise<string[]> {
  const entries = splitNul(await git(
    repoRoot, ["status", "--porcelain=v2", "-z", "--untracked-files=no", "--ignore-submodules=none"], call,
  ));
  return entries.flatMap((entry) => {
    const match = /^1 \S+ S.(?:M.|.U) (?:\S+ ){5}([\s\S]+)$/.exec(entry);
    return match === null ? [] : [match[1]!];
  });
}

/** Copies the plain files of a folder tree, several at once, and returns the links it met instead of copying them. */
async function copyFiles(source: string, target: string, signal: AbortSignal | undefined): Promise<string[]> {
  const links: string[] = [];
  let level = [""];
  while (level.length > 0) {
    const deeper: string[] = [];
    const folders = level.values();
    const copyFolders = async (): Promise<void> => {
      for (const folder of folders) {
        signal?.throwIfAborted();
        await mkdir(path.join(target, folder), { recursive: true });
        for (const entry of await readdir(path.join(source, folder), { withFileTypes: true })) {
          const relative = path.join(folder, entry.name);
          if (entry.isSymbolicLink()) links.push(path.join(source, relative));
          else if (entry.isDirectory()) deeper.push(relative);
          else if (entry.isFile()) await copyFile(path.join(source, relative), path.join(target, relative), constants.COPYFILE_FICLONE);
        }
      }
    };
    // All of them end before an error is reported: nothing may still write into a folder that is being removed.
    const ends = await Promise.allSettled(Array.from({ length: PARALLEL_COPIES }, copyFolders));
    for (const end of ends) if (end.status === "rejected") throw end.reason;
    level = deeper;
  }
  return links;
}

/**
 * Copies installed packages. Links are made anew: those that name the source repository by its full
 * path must point into the copy, or an agent that writes through one would change the owner's files,
 * and Windows lets an ordinary user create folder links only as junctions. A package linked from outside
 * the repository stays linked: the project does not run without it.
 */
async function copyPackages(
  source: string, target: string, repoRoot: string, worktreePath: string, signal: AbortSignal | undefined,
): Promise<void> {
  for (const link of await copyFiles(source, target, signal)) {
    const copied = path.join(target, path.relative(source, link));
    let place = await readlink(link);
    const named = path.resolve(path.dirname(link), place);
    const real = await realpath(named).catch(() => named);
    if (!isInside(repoRoot, real)) place = real;
    else if (path.isAbsolute(place)) place = path.join(worktreePath, path.relative(repoRoot, real));
    const isFolder = await stat(link).then((entry) => entry.isDirectory(), () => true);
    await symlink(place, copied, isFolder ? "junction" : "file").catch(async (error: unknown) => {
      if (isFolder) throw error;
      await copyFile(link, copied);
    });
  }
}

/** Whether git in the copy would ignore this path too. The starting point can have other rules and other files. */
async function isIgnoredInCopy(worktreePath: string, relative: string, isFolder: boolean, call: GitCallOptions): Promise<boolean> {
  const probe = isFolder ? relative + "/.probe" : relative;
  if ((await runGit(worktreePath, ["check-ignore", "--quiet", "--", probe], call)).code !== 0) return false;
  return (await git(worktreePath, ["ls-files", "-z", "--", ":(top,literal)" + relative], call)) === "";
}

async function declaresPackages(folder: string): Promise<boolean> {
  const raw = await readFile(path.join(folder, "package.json"), "utf8").catch(() => null);
  if (raw === null) return false;
  try {
    const manifest = JSON.parse(raw) as Record<string, unknown>;
    return ["dependencies", "devDependencies", "optionalDependencies"]
      .some((key) => Object.keys((manifest[key] ?? {}) as object).length > 0);
  } catch {
    return false;
  }
}

/** The project of `folder` needs installed packages, and the copy has none for it. */
async function lacksPackages(worktreePath: string, folder: string): Promise<boolean> {
  const upwards = [folder];
  while (upwards.at(-1) !== worktreePath) upwards.push(path.dirname(upwards.at(-1)!));
  for (let index = 0; index < upwards.length; index += 1) {
    if (!(await declaresPackages(upwards[index]!))) continue;
    for (const place of upwards.slice(index)) {
      if (await pathExists(path.join(place, "node_modules")) || await pathExists(path.join(place, ".pnp.cjs"))) return false;
    }
    return true;
  }
  return false;
}

async function sameLockFiles(repoRoot: string, worktreePath: string, folder: string): Promise<boolean> {
  for (const name of LOCK_FILES) {
    const [source, copy] = await Promise.all(
      [repoRoot, worktreePath].map((root) => readFile(path.join(root, folder, name)).catch(() => null)),
    );
    if (source === null && copy === null) continue;
    if (source === null || copy === null || !source!.equals(copy!)) return false;
  }
  return true;
}

/**
 * Brings over what git ignores but the project needs to run: installed packages and local settings
 * files. Everything else that is ignored is build output and is left behind.
 */
async function copyIgnoredEssentials(
  repoRoot: string,
  worktreePath: string,
  workspacePath: string,
  signal: AbortSignal | undefined,
): Promise<{ dependenciesReady: boolean }> {
  const ignored = splitNul(await git(
    repoRoot,
    ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
    { signal },
  ));
  let dependenciesReady = true;
  for (const entry of ignored) {
    signal?.throwIfAborted();
    const relative = entry.replace(/\/$/, "");
    const name = path.posix.basename(relative);
    const source = path.join(repoRoot, relative);
    const target = path.join(worktreePath, relative);
    if (name === "node_modules" && entry.endsWith("/")) {
      const folder = path.dirname(relative);
      if (
        // A package of a workspace is installed by the lock file of the repository root.
        !(await sameLockFiles(repoRoot, worktreePath, folder)) || !(await sameLockFiles(repoRoot, worktreePath, ".")) ||
        !(await isIgnoredInCopy(worktreePath, relative, true, { signal }))
      ) {
        dependenciesReady = false;
        continue;
      }
      await mkdir(path.dirname(target), { recursive: true });
      await copyPackages(source, target, repoRoot, worktreePath, signal);
      // A rule can ignore the folder and still name a package in it, which would then look like work of the run.
      const visible = ["ls-files", "--others", "--exclude-standard", "--directory", "-z", "--", ":(top,literal)" + relative];
      if (await git(worktreePath, visible, { signal }) !== "") {
        await rm(target, { recursive: true, force: true, maxRetries: 5 });
        dependenciesReady = false;
      }
    } else if (/^\.env(?:\.[\w.-]+)?$/.test(name) && !entry.endsWith("/")) {
      const info = await lstat(source).catch(() => null);
      if (info === null || !info.isFile() || info.size > MAX_ENV_FILE_BYTES || (await pathExists(target))) continue;
      if (!(await isIgnoredInCopy(worktreePath, relative, false, { signal }))) continue;
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(source, target);
    }
  }
  return { dependenciesReady: dependenciesReady && !(await lacksPackages(worktreePath, workspacePath)) };
}

async function findParentRuleFiles(repoRoot: string): Promise<string[]> {
  const home = await realpath(homedir()).catch(() => homedir());
  if (!isInside(home, repoRoot)) return [];
  const found: string[] = [];
  for (let folder = path.dirname(repoRoot); folder !== home && isInside(home, folder); folder = path.dirname(folder)) {
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      const file = path.join(folder, name);
      if (await pathExists(file)) {
        found.push(file);
        break;
      }
    }
  }
  return found;
}

async function ensureRunFilesDir(workspacePath: string): Promise<string> {
  const folder = path.join(workspacePath, RUN_FILES_DIR);
  const entry = await lstat(folder).catch(() => null);
  // A link here would send everything the orchestrator writes out of the working copy.
  if (entry !== null && !entry.isDirectory()) throw new GitError(folder + " is not a folder of the working copy");
  await mkdir(folder, { recursive: true });
  await replaceFile(path.join(folder, ".gitignore"), "*\n");
  return folder;
}

export function defaultWorktreesRoot(): string {
  return path.join(homedir(), ".graph-orchestrator", "worktrees");
}

/** Creates the branch itself, so that two runs with one title can never get, or undo, the same one. */
async function claimBranch(repoRoot: string, wanted: string, commit: string, call: GitCallOptions): Promise<string> {
  await git(repoRoot, ["check-ref-format", "--branch", wanted], call);
  for (let attempt = 1; attempt <= 50; attempt += 1) {
    const name = attempt === 1 ? wanted : wanted + "-" + String(attempt);
    const ref = "refs/heads/" + name;
    // The zeros make git refuse a branch that exists: it holds somebody's work.
    const created = await runGit(repoRoot, ["update-ref", ref, commit, "0".repeat(commit.length)], call);
    if (created.code === 0) return name;
    const taken = await runGit(repoRoot, ["show-ref", "--verify", "--quiet", ref], call);
    if (taken.code !== 0) throw new GitError("the branch " + name + " was not created: " + created.stderr.trim().slice(0, 300));
  }
  throw new GitError("no free branch name for " + wanted);
}

async function resolveStart(
  repoRoot: string,
  startRef: string,
  call: GitCallOptions,
): Promise<{ commit: string; branch: string | null }> {
  const local = startRef.replace(/^refs\/heads\//, "");
  const remote = startRef.replace(/^(?:refs\/remotes\/)?origin\//, "");
  // Whoever names the kind of a ref gets exactly that one; a plain name means the local branch first.
  const candidates: ReadonlyArray<readonly [string, string | null]> = local !== startRef
    ? [[startRef, local]]
    : remote !== startRef
      ? [["refs/remotes/origin/" + remote, remote]]
      : startRef.startsWith("refs/") ? [[startRef, null]] : [["refs/heads/" + startRef, startRef], ["refs/remotes/origin/" + startRef, startRef], [startRef, null]];
  for (const [rev, branch] of candidates) {
    const commit = await gitCommitOrNull(repoRoot, rev, call);
    if (commit !== null) return { commit, branch };
  }
  throw new GitError("the starting point " + startRef + " does not exist in " + repoRoot);
}

type RunCopy = Omit<CreateRunWorkspaceHostOutput, "ok" | "error" | "reused" | "missingPaths">;

interface StoredRunMeta {
  copy: RunCopy;
  /** With the tree of `copy.baseCommit` this tells whether a repeated call asks for the same copy. */
  startCommit: string;
  baseTree: string;
}

async function readRunMeta(worktreePath: string, call: GitCallOptions): Promise<StoredRunMeta | null> {
  try {
    const gitDir = await gitDirOf(worktreePath, call);
    const meta = JSON.parse(await readFile(path.join(gitDir, RUN_META_FILE), "utf8")) as Partial<StoredRunMeta>;
    return meta.copy === undefined ? null : meta as StoredRunMeta;
  } catch {
    return null;
  }
}

async function dropCopy(
  repoRoot: string,
  worktreePath: string,
  branch: { name: string | null; commit: string | null } | null,
  call: GitCallOptions = {},
): Promise<void> {
  // Also clears the registration of this one path when its folder is already gone.
  await runGit(repoRoot, ["worktree", "remove", "--force", worktreePath], { ...call, timeoutMs: 240000 });
  await rm(worktreePath, { recursive: true, force: true, maxRetries: 5 });
  // Only an untouched branch: git refuses when it already moved on.
  if (branch !== null && branch.name !== null && branch.commit !== null) {
    await runGit(repoRoot, ["update-ref", "-d", "refs/heads/" + branch.name, branch.commit], call);
  }
}

async function isUntouched(worktreePath: string, copy: RunCopy, call: GitCallOptions): Promise<boolean> {
  return await gitCommitOrNull(worktreePath, "HEAD", call) === copy.baseCommit &&
    (await git(worktreePath, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], call)) === "";
}

async function refuseLinkOut(worktreePath: string, workspacePath: string): Promise<void> {
  const folder = path.relative(worktreePath, workspacePath);
  const real = await realpath(workspacePath).catch(() => null);
  if (real === null) throw new GitError("the folder " + folder + " does not exist at the starting point");
  if (!isInside(await realpath(worktreePath), real)) {
    throw new GitError("the folder " + folder + " is a link that leads out of the working copy at the starting point");
  }
}

/** Asks the commit, not the folder: an uncommitted file that stays behind is missing for the run as well. */
async function requireFiles(
  repoRoot: string, commit: string, folder: string, expected: readonly string[], call: GitCallOptions,
): Promise<void> {
  if (expected.length === 0) return;
  const prefix = folder === "" ? "" : folder.split(path.sep).join("/") + "/";
  const known = new Set(splitNul(await git(repoRoot, ["ls-tree", "-r", "-z", "--name-only", "--full-tree", commit], call)));
  const missing = expected.filter((file) => !known.has(prefix + file));
  if (missing.length > 0) throw new MissingPathsError(missing);
}

/** What a folder says about the layout of the code and its rules. */
function notesForAgents(folder: string) {
  const { architectureMarkdown: aiFactoryArchitectureMarkdown, rules: aiFactoryRules } = readAiFactoryNotes(folder);
  return {
    aiFactoryArchitectureMarkdown, aiFactoryRules,
    architectureMarkdown: readContainedText(folder, ".orchestrator/wiki/ARCHITECTURE.md"), rulesMarkdown: readContainedText(folder, OWN_RULES_PAGE),
  };
}

/** The request, and what the owner's folder says about the code and its rules: git often does not know these texts, so the copy lacks them. */
async function writeRunFiles(workspacePath: string, sourcePath: string, repoRoot: string, taskText: string | undefined): Promise<void> {
  await ensureRunFilesDir(workspacePath);
  if (taskText !== undefined) await replaceFile(path.join(workspacePath, RUN_TASK_FILE), taskText);
  const source = await realpath(sourcePath);
  const own = notesForAgents(source);
  const above = source === repoRoot ? null : { way: path.relative(source, repoRoot).split(path.sep).join("/") + "/", notes: notesForAgents(repoRoot) };
  const { aiFactoryArchitectureMarkdown } = layoutThatHolds(own, above).notes;
  if (aiFactoryArchitectureMarkdown !== null) await replaceFile(path.join(workspacePath, RUN_STRUCTURE_FILE), aiFactoryArchitectureMarkdown);
  const texts = rulesThatHold(own, above);
  if (texts.length > 0) {
    await replaceFile(path.join(workspacePath, RUN_RULES_FILE), texts.map(({ file, markdown }) => "<!-- " + file + " -->\n" + markdown.trim() + "\n").join("\n"));
  }
}

/**
 * Gives a run its own folder and branch. Safe to call again for the same slug: a finished copy of the
 * same starting point is returned as it is, and one that nobody worked in is built anew.
 */
export async function createRunWorkspaceOnHost(
  input: CreateRunWorkspaceHostInput,
  options: RunWorkspaceHostOptions = {},
): Promise<CreateRunWorkspaceHostOutput> {
  const parsed = createRunWorkspaceHostInputSchema.parse(input);
  const logger = options.logger ?? createLogger("RunWorkspaceHostRepo");
  const failed = (error: string, missingPaths: string[] = []): CreateRunWorkspaceHostOutput => ({
    ok: false, error, repoRoot: null, worktreePath: null, workspacePath: null, branchName: null, startBranch: null,
    baseCommit: null, snapshotCommit: null, snapshotFileCount: 0, leftOut: [], dependenciesReady: false,
    parentRuleFiles: [], reused: false, missingPaths,
  });
  try {
    const repoRoot = await realpath(await topFolderOf(parsed.sourcePath, { signal: options.signal }));
    return await oneAtATime(repoRoot, async () => buildRunWorkspace(parsed, options));
  } catch (error) {
    logger.warn("createRunWorkspace", "Working copy was not created", { error: errorText(error) });
    return failed(errorText(error), error instanceof MissingPathsError ? error.paths : []);
  }
}

async function buildRunWorkspace(
  parsed: ReturnType<typeof createRunWorkspaceHostInputSchema.parse>,
  options: RunWorkspaceHostOptions,
): Promise<CreateRunWorkspaceHostOutput> {
  const signal = options.signal;
  const call = { signal };
  // Read inside the queue: an earlier call may have taken its time.
  const source = await inspectRunSourceOnHost({ sourcePath: parsed.sourcePath }, options);
  const { repoRoot, headCommit } = source;
  if (repoRoot === null || headCommit === null) throw new GitError("the source folder changed: " + source.kind);
  const root = options.worktreesRoot ?? defaultWorktreesRoot();
  const repoId = createHash("sha256").update(repoRoot).digest("hex").slice(0, 8);
  const repoName = path.basename(repoRoot).replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 40);
  const container = path.join(root, repoName + "-" + repoId);
  await mkdir(container, { recursive: true });
  const worktreePath = path.join(await realpath(container), parsed.slug);
  const buildingFile = worktreePath + BUILDING_SUFFIX;
  const folder = path.relative(repoRoot, await realpath(parsed.sourcePath));
  const workspacePath = path.join(worktreePath, folder);

  const start = parsed.startRef === undefined
    ? { commit: headCommit, branch: source.branch }
    : await resolveStart(repoRoot, parsed.startRef, call);
  let snapshot: FolderSnapshot = { commit: null, fileCount: 0, leftOut: [] };
  if (parsed.uncommittedChanges === "include" && source.changedFileCount > 0) {
    if (source.unfinishedOperation !== null) {
      throw new GitError("the source folder has " + source.unfinishedOperation + "; finish it first");
    }
    if (start.commit !== headCommit) {
      throw new GitError("uncommitted changes belong to " + headCommit.slice(0, 12) +
        " and cannot be included when the run starts from " + String(parsed.startRef));
    }
    const submodules = await editedSubmodules(repoRoot, call);
    if (submodules.length > 0) {
      throw new GitError("uncommitted changes inside submodules cannot be included: " + submodules.slice(0, 10).join(", ") +
        ". Commit them there, or leave the changes out");
    }
    snapshot = await commitUncommittedChanges(repoRoot, start.commit, signal);
  }
  const baseCommit = snapshot.commit ?? start.commit;
  const baseTree = await treeOf(repoRoot, baseCommit, call);
  await requireFiles(repoRoot, baseCommit, folder, parsed.expectedPaths ?? [], call);

  const meta = await pathExists(worktreePath) ? await readRunMeta(worktreePath, call) : null;
  if (meta !== null) {
    const { copy } = meta;
    const disposable = parsed.slug.endsWith(BASELINE_COPY_SUFFIX);
    const same = meta.startCommit === start.commit && meta.baseTree === baseTree &&
      copy.workspacePath === workspacePath && copy.startBranch === start.branch;
    if (same && !disposable) {
      await refuseLinkOut(worktreePath, workspacePath);
      await writeRunFiles(workspacePath, parsed.sourcePath, repoRoot, parsed.taskText);
      await rm(buildingFile, { force: true });
      return { ...copy, ok: true, error: null, reused: true, missingPaths: [] };
    }
    if (!disposable && !(await isUntouched(worktreePath, copy, call))) {
      throw new GitError("this run already has a working copy with work in it, made from another starting point: " + worktreePath);
    }
    await dropCopy(repoRoot, worktreePath, { name: copy.branchName, commit: copy.baseCommit }, call);
  } else {
    const begun = await readFile(buildingFile, "utf8").then((raw) => JSON.parse(raw) as { name: string; commit: string })
      .catch(() => null);
    // An attempt that never finished, so no agent has worked in it.
    if (begun !== null) await dropCopy(repoRoot, worktreePath, begun, call);
    else if (await pathExists(worktreePath)) {
      throw new GitError("the folder " + worktreePath + " exists, and nothing shows that the orchestrator made it. " +
        "Move it away or start the run under another runId");
    }
  }

  const branchName = await claimBranch(repoRoot, parsed.branchName, baseCommit, call);
  const claimed = { name: branchName, commit: baseCommit };
  try {
    await replaceFile(buildingFile, JSON.stringify(claimed));
    // Forced only because a lost folder may still be registered at this very path.
    await git(repoRoot, ["worktree", "add", "--force", worktreePath, branchName], { signal, timeoutMs: 240000 });
    await refuseLinkOut(worktreePath, workspacePath);
    const { dependenciesReady } = await copyIgnoredEssentials(repoRoot, worktreePath, workspacePath, signal);
    await writeRunFiles(workspacePath, parsed.sourcePath, repoRoot, parsed.taskText);
    const submodules = splitNul(await git(worktreePath, ["ls-files", "--stage", "-z"], call))
      .filter((entry) => entry.startsWith("160000 "))
      .map((entry) => entry.slice(entry.indexOf("\t") + 1) + " (a submodule, its files are not in the copy)");
    const copy: RunCopy = {
      repoRoot,
      worktreePath,
      workspacePath,
      branchName,
      startBranch: start.branch,
      baseCommit,
      snapshotCommit: snapshot.commit,
      snapshotFileCount: snapshot.fileCount,
      leftOut: [...submodules, ...snapshot.leftOut].slice(0, LEFT_OUT_LIMIT),
      dependenciesReady,
      parentRuleFiles: await findParentRuleFiles(repoRoot),
    };
    // Written last: its presence means the copy is complete.
    const finished: StoredRunMeta = { copy, startCommit: start.commit, baseTree };
    await replaceFile(path.join(await gitDirOf(worktreePath, call), RUN_META_FILE), JSON.stringify(finished));
    await rm(buildingFile, { force: true });
    return { ...copy, ok: true, error: null, reused: false, missingPaths: [] };
  } catch (error) {
    // Without the signal: an aborted call must still clean up after itself.
    await dropCopy(repoRoot, worktreePath, claimed).then(() => rm(buildingFile, { force: true })).catch(() => undefined);
    throw error;
  }
}

/** A commit made without a branch would be lost together with the folder, so it gets a branch first. */
async function keepCommitsReachable(repoRoot: string, worktreePath: string, branchName: string | null, call: GitCallOptions): Promise<void> {
  const head = await gitCommitOrNull(worktreePath, "HEAD", call);
  if (head === null) return;
  const holders = await git(repoRoot, [
    "for-each-ref", "--count=1", "--contains", head, "--format=%(refname)", "refs/heads", "refs/remotes", "refs/tags",
  ], call);
  if (holders.trim() !== "") return;
  // Fails when the name is taken, and then the folder stays.
  await git(repoRoot, ["branch", "--no-track", (branchName ?? "graph-orchestrator/run") + "-detached-" + head.slice(0, 12), head], call);
}

/** Removes a finished working copy. Refuses when it holds work that no commit has. */
export async function removeRunWorkspaceOnHost(
  input: RemoveRunWorkspaceHostInput,
  options: RunWorkspaceHostOptions = {},
): Promise<RemoveRunWorkspaceHostOutput> {
  const { repoRoot, worktreePath, discard } = removeRunWorkspaceHostInputSchema.parse(input);
  const call = { signal: options.signal };
  try {
    if (!(await pathExists(worktreePath))) {
      // Clears the registration of this path only: a general prune also forgets copies on a drive that is away.
      await runGit(repoRoot, ["worktree", "remove", "--force", worktreePath], call);
      const known = await git(repoRoot, ["worktree", "list", "--porcelain"], call);
      return known.split(/\r?\n/).includes("worktree " + worktreePath.replaceAll("\\", "/"))
        ? { removed: false, reason: "git keeps the folder registered, although it is gone" } : { removed: true, reason: null };
    }
    const meta = await readRunMeta(worktreePath, call);
    if (meta === null) {
      return { removed: false, reason: "the folder was not created by the orchestrator" };
    }
    if (discard === true) {
      if (![BASELINE_COPY_SUFFIX, READING_COPY_SUFFIX].some((ending) => path.basename(worktreePath).endsWith(ending))) {
        return { removed: false, reason: "only a copy of the starting code or of the files under review can be discarded" };
      }
      await dropCopy(repoRoot, worktreePath, { name: meta.copy.branchName, commit: meta.copy.baseCommit }, call);
      return { removed: true, reason: null };
    }
    const changes = splitNul(await git(worktreePath, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], call));
    if (changes.length > 0) {
      return { removed: false, reason: "it holds " + String(changes.length) + " uncommitted files" };
    }
    await keepCommitsReachable(repoRoot, worktreePath, meta.copy.branchName, call);
    await git(repoRoot, ["worktree", "remove", worktreePath], { ...call, timeoutMs: 240000 });
    return { removed: true, reason: null };
  } catch (error) {
    return { removed: false, reason: errorText(error) };
  }
}

function parseNumstat(value: string): ReviewChangeFile[] {
  const files: ReviewChangeFile[] = [];
  const entries = value.split("\0");
  for (let index = 0; index < entries.length; index += 1) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(entries[index]!);
    if (match === null) continue;
    let file = match[3]!;
    if (file === "") {
      // A rename has an empty name here, followed by the old and the new one.
      file = entries[index + 2] ?? "";
      index += 2;
    }
    files.push({
      path: file,
      added: match[1] === "-" ? null : Number(match[1]),
      deleted: match[2] === "-" ? null : Number(match[2]),
      omitted: false,
    });
  }
  return files;
}

/** Names the start does not know anywhere, in code, examples or documents. */
async function newSettingsOf(repoRoot: string, baseCommit: string, tree: string, call: GitCallOptions): Promise<string[]> {
  const names = settingsReadIn(await git(repoRoot, [
    "diff", "--src-prefix=a/", "--dst-prefix=b/", "--unified=0", "--no-color", "--no-ext-diff", "--no-textconv", "-M", "-G" + READS_A_SETTING, baseCommit, tree,
  ], call));
  if (names.length === 0) return [];
  const known = await runGit(repoRoot, ["grep", "-I", "-h", "-o", "-w", "-F", ...names.flatMap((name) => ["-e", name]), baseCommit], call);
  // 1 stands for "nothing found".
  if (known.code > 1) throw new GitError("git grep: " + known.stderr.trim().slice(0, 300));
  const there = new Set(known.stdout.split(/\r?\n/));
  return names.filter((name) => !there.has(name));
}

/** The earlier files a patch can start from, or null: then the patch shows the whole run. */
async function comparableTree(repoRoot: string, wanted: string | undefined, tree: string, options: RunWorkspaceHostOptions): Promise<string | null> {
  if (wanted === undefined || wanted === tree) return null;
  // Only a full id: anything else could be read by git as an option or a range.
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(wanted)) {
    const found = await runGit(repoRoot, ["cat-file", "-e", wanted + "^{tree}"], { signal: options.signal });
    if (found.code === 0) return wanted;
  }
  options.logger?.warn("writeReviewChange", "The files reviewed before cannot be compared; the patch shows the whole run", { previousTree: wanted });
  return null;
}

/**
 * Writes everything the run changed since `baseCommit` into one patch file in the working copy:
 * committed, uncommitted and new files. Reviewers read it instead of rebuilding the change with git.
 * With `previousTree` the patch shows only what changed since those files.
 */
export async function writeReviewChangeOnHost(
  input: WriteReviewChangeHostInput,
  options: RunWorkspaceHostOptions = {},
): Promise<WriteReviewChangeHostOutput> {
  const { workspacePath, round, previousTree, ...parsed } = writeReviewChangeHostInputSchema.parse(input);
  const call = { signal: options.signal };
  try {
    const repoRoot = await topFolderOf(workspacePath, call);
    const baseCommit = await gitCommitOrNull(repoRoot, parsed.baseCommit, call);
    if (baseCommit === null) throw new GitError("the start commit " + parsed.baseCommit + " does not exist in " + repoRoot);
    const tree = await writeFolderTree(repoRoot, options.signal);
    const diff = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "-M"];
    const [numstat, names] = await Promise.all([
      git(repoRoot, [...diff, "--numstat", "-z", baseCommit, tree], call),
      git(repoRoot, [...diff, "--no-renames", "--name-only", "-z", baseCommit, tree], call),
    ]);
    const files = parseNumstat(numstat);
    const listed = new Set(files.slice(0, REVIEW_FILES_LIMIT).map((file) => file.path));
    const otherPaths = splitNul(names).filter((name) => !listed.has(name));
    const from = await comparableTree(repoRoot, previousTree, tree, options);
    // What the patch is made of. The counts and names of the answer always cover the whole run.
    const shown = from === null ? files : parseNumstat(await git(repoRoot, [...diff, "--numstat", "-z", from, tree], call));
    for (const file of shown) {
      const lines = (file.added ?? 0) + (file.deleted ?? 0);
      file.omitted = file.added === null || GENERATED_FILE_RE.test(file.path) || lines > MAX_PATCH_LINES_PER_FILE;
    }
    const patchOf = async (): Promise<string> => {
      if (shown.every((file) => file.omitted)) return "";
      const leaveOut = shown.filter((file) => file.omitted).map((file) => ":(top,exclude,literal)" + file.path);
      return git(repoRoot, [...diff, from ?? baseCommit, tree, "--", ":(top)", ...leaveOut], call);
    };
    let patch = await patchOf();
    // The largest files go first, so a reviewer keeps as many whole files as fit.
    for (const file of [...shown].sort((a, b) => (b.added ?? 0) + (b.deleted ?? 0) - (a.added ?? 0) - (a.deleted ?? 0))) {
      if (Buffer.byteLength(patch) <= MAX_PATCH_BYTES) break;
      if (file.omitted) continue;
      file.omitted = true;
      patch = await patchOf();
    }
    const omitted = shown.filter((file) => file.omitted);
    const inPatch = new Set(shown.map((file) => file.path));
    if (from !== null) {
      const notShown = new Set(omitted.map((file) => file.path));
      for (const file of files) file.omitted = notShown.has(file.path);
      options.logger?.info("writeReviewChange", "Incremental patch since the files reviewed before", {
        round, previousTree: from, tree, changedSince: shown.length, changedByRun: files.length,
      });
    }
    const header = [
      "Everything the run changed since " + baseCommit.slice(0, 12) + ": " + String(files.length) + " files.",
      ...(from === null ? [] : [
        "This patch shows only the " + String(shown.length) + " files changed since the last review (tree " + from.slice(0, 12) +
          "). Open the other files of the run in the workspace if they matter:",
        ...files.filter((file) => !inPatch.has(file.path)).slice(0, REVIEW_FILES_LIMIT).map((file) => "  " + file.path),
      ]),
      ...(omitted.length === 0 ? [] : [
        "Lines not shown (generated, binary or too large), open these files in the workspace if they matter:",
        ...omitted.map((file) => "  " + file.path +
          (file.added === null ? " (binary)" : " (+" + String(file.added) + "/-" + String(file.deleted) + ")")),
      ]),
      "", "",
    ].join("\n");
    const newSettings = await newSettingsOf(repoRoot, baseCommit, tree, call).catch((error: unknown) => {
      options.logger?.warn("writeReviewChange", "New settings could not be looked for", { error: errorText(error) });
      return [];
    });
    await ensureRunFilesDir(workspacePath);
    const patchPath = RUN_FILES_DIR + "/change-" + round + ".patch";
    await replaceFile(path.join(workspacePath, patchPath), header + patch);
    return {
      ok: true,
      error: null,
      change: {
        patchPath,
        baseCommit,
        tree,
        headCommit: await gitCommitOrNull(repoRoot, "HEAD", call),
        round,
        fileCount: files.length,
        added: files.reduce((sum, file) => sum + (file.added ?? 0), 0),
        deleted: files.reduce((sum, file) => sum + (file.deleted ?? 0), 0),
        files: files.slice(0, REVIEW_FILES_LIMIT).map((file) => ({ ...file, omitted: file.omitted ?? false })),
        otherPaths: otherPaths.slice(0, OTHER_PATHS_LIMIT),
        otherPathCount: otherPaths.length,
        ...(newSettings.length === 0 ? {} : { newSettings }),
        ...(from === null ? {} : { incrementalFromTree: from }),
      },
    };
  } catch (error) {
    return { ok: false, error: errorText(error), change: null };
  }
}

/** Safe to call for every round: the folder is brought to the given files, and whatever a reviewer left there goes. */
export async function openReadingCopyOnHost(
  input: OpenReadingCopyHostInput,
  options: RunWorkspaceHostOptions = {},
): Promise<OpenReadingCopyHostOutput> {
  const { workspacePath, tree } = openReadingCopyHostInputSchema.parse(input);
  const call = { signal: options.signal };
  try {
    const copyRoot = await topFolderOf(workspacePath, call);
    const meta = await readRunMeta(copyRoot, call);
    if (meta === null || meta.copy.baseCommit === null) throw new GitError("the folder was not created by the orchestrator");
    const target = copyRoot + READING_COPY_SUFFIX;
    const commit = (await git(copyRoot, [
      "commit-tree", "--no-gpg-sign", tree, "-p", meta.copy.baseCommit, "-m", "chore(orchestrator): files under review",
    ], call)).trim();
    if (await pathExists(target)) {
      if (await readRunMeta(target, call) === null) throw new GitError("the folder " + target + " exists, and nothing shows that the orchestrator made it");
      await git(target, ["checkout", "--quiet", "--detach", "--force", commit], { ...call, timeoutMs: 240000 });
      await git(target, ["clean", "-ffdxq", "-e", RUN_FILES_DIR], { ...call, timeoutMs: 240000 });
    } else {
      // Forced only because a lost folder may still be registered at this very path.
      await git(copyRoot, ["worktree", "add", "--quiet", "--force", "--detach", target, commit], { ...call, timeoutMs: 240000 });
      const own: StoredRunMeta = { ...meta, copy: { ...meta.copy, worktreePath: target, workspacePath: target, branchName: null } };
      await replaceFile(path.join(await gitDirOf(target, call), RUN_META_FILE), JSON.stringify(own));
    }
    const readingPath = path.join(target, path.relative(await realpath(copyRoot), await realpath(workspacePath)));
    await refuseLinkOut(target, readingPath);
    // The change, the plan and the request lie beside the files, and git knows none of them.
    const runFiles = await ensureRunFilesDir(readingPath);
    for (const entry of await readdir(path.join(workspacePath, RUN_FILES_DIR), { withFileTypes: true })) {
      if (entry.isFile()) await copyFile(path.join(workspacePath, RUN_FILES_DIR, entry.name), path.join(runFiles, entry.name));
    }
    return { ok: true, error: null, worktreePath: target, workspacePath: readingPath };
  } catch (error) {
    return { ok: false, error: errorText(error), worktreePath: null, workspacePath: null };
  }
}

/** Writes the plan where the stages that judge it can read every task in full. */
export async function writeRunPlanOnHost(
  input: WriteRunPlanHostInput,
  options: RunWorkspaceHostOptions = {},
): Promise<WriteRunPlanHostOutput> {
  const { workspacePath, planText } = writeRunPlanHostInputSchema.parse(input);
  try {
    const copyRoot = await topFolderOf(workspacePath, { signal: options.signal });
    if (await readRunMeta(copyRoot, { signal: options.signal }) === null) {
      throw new GitError("the folder was not created by the orchestrator");
    }
    await ensureRunFilesDir(workspacePath);
    await replaceFile(path.join(workspacePath, RUN_PLAN_FILE), planText);
    return { ok: true, error: null };
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}

/**
 * Adds the passport to the checked files as a new tree and leaves the folder as it is. A project without
 * the folder `.orchestrator`, or one whose git ignores the passports, does not keep them.
 */
export async function addRunPassportOnHost(
  input: AddRunPassportHostInput,
  options: RunWorkspaceHostOptions = {},
): Promise<AddRunPassportHostOutput> {
  const { workspacePath, passportPath, text, ...parsed } = addRunPassportHostInputSchema.parse(input);
  const call = { signal: options.signal };
  try {
    const copyRoot = await topFolderOf(workspacePath, call);
    if (await readRunMeta(copyRoot, call) === null) throw new GitError("the folder was not created by the orchestrator");
    const prefix = (await git(workspacePath, ["rev-parse", "--show-prefix"], call)).replace(/\r?\n$/, "");
    const kept = await git(copyRoot, ["ls-tree", "-z", parsed.tree, "--", prefix + ".orchestrator"], call);
    const ignored = await runGit(copyRoot, ["check-ignore", "--quiet", "--no-index", "--", prefix + passportPath], call);
    if (kept === "" || ignored.code === 0) return { ok: true, error: null, tree: null, passportPath: null };

    // A file of that name stays, unless it is the passport of this very run.
    const runLine = /^- Run: `[^`]+`/m.exec(text)?.[0] ?? null;
    const isFree = async (name: string): Promise<boolean> => {
      if ((await git(copyRoot, ["ls-tree", "-z", parsed.tree, "--", prefix + name], call)) === "") return true;
      const present = await runGit(copyRoot, ["cat-file", "blob", parsed.tree + ":" + prefix + name], call);
      return present.code === 0 && runLine !== null && present.stdout.includes(runLine);
    };
    let freePath: string | null = null;
    for (let number = 1; number <= 9 && freePath === null; number += 1) {
      const name = number === 1 ? passportPath : passportPath.replace(/\.md$/, "-" + String(number) + ".md");
      if (await isFree(name)) freePath = name;
    }
    if (freePath === null) throw new GitError("the name " + passportPath + " is taken");

    const file = path.join(await ensureRunFilesDir(workspacePath), "passport.md");
    await replaceFile(file, text);
    const blob = (await git(copyRoot, ["hash-object", "-w", "--no-filters", "--", file], call)).trim();
    const indexFile = path.join(await gitDirOf(copyRoot, call), "graph-orchestrator-index-" + randomBytes(6).toString("hex"));
    const own = { ...call, env: { GIT_INDEX_FILE: indexFile } };
    try {
      await git(copyRoot, ["read-tree", parsed.tree], own);
      await git(copyRoot, ["update-index", "--add", "--cacheinfo", "100644," + blob + "," + prefix + freePath], own);
      return { ok: true, error: null, tree: await writeTree(copyRoot, own), passportPath: freePath };
    } finally {
      await unlink(indexFile).catch(() => undefined);
      await unlink(indexFile + ".lock").catch(() => undefined);
    }
  } catch (error) {
    return { ok: false, error: errorText(error), tree: null, passportPath: null };
  }
}

/** Whether the project's own check of commit messages takes this one as it is. A git too old to ask it says no. */
async function hookTakesMessage(copyRoot: string, message: string, call: GitCallOptions): Promise<boolean> {
  const file = path.join(await gitDirOf(copyRoot, call), "graph-orchestrator-message-" + randomBytes(6).toString("hex"));
  await writeFile(file, message);
  try {
    const { code } = await runGit(copyRoot, ["hook", "run", "--ignore-missing", "commit-msg", "--", file], { ...call, withHooks: true });
    return code === 0 && (await readFile(file, "utf8")).trim() === message.trim();
  } finally {
    await unlink(file).catch(() => undefined);
  }
}

/**
 * Divides the commit delivery made into one commit per card, so that every line leads to the card it was written
 * for. Only the last commit is a state somebody checked, and it holds exactly the same files as before. A commit
 * that is signed, was changed by a hook of the project or is not the current one stays as it is.
 */
export async function splitCommitByCardsOnHost(
  input: SplitCommitByCardsHostInput,
  options: RunWorkspaceHostOptions = {},
): Promise<SplitCommitByCardsHostOutput> {
  const { workspacePath, commit, message, groups, deliveredRef } = splitCommitByCardsHostInputSchema.parse(input);
  const call = { signal: options.signal };
  const keep = (keptBecause: string): SplitCommitByCardsHostOutput => ({ ok: true, error: null, commits: 1, keptBecause });
  try {
    const copyRoot = await topFolderOf(workspacePath, call);
    if (await readRunMeta(copyRoot, call) === null) throw new GitError("the folder was not created by the orchestrator");
    const prefix = (await git(workspacePath, ["rev-parse", "--show-prefix"], call)).replace(/\r?\n$/, "");
    if (await gitCommitOrNull(copyRoot, "HEAD", call) !== commit) return keep("the branch moved on");
    const raw = await git(copyRoot, ["cat-file", "commit", commit], call);
    const headers = raw.slice(0, raw.indexOf("\n\n")).split("\n");
    const parents = headers.flatMap((line) => line.startsWith("parent ") ? [line.slice("parent ".length)] : []);
    if (parents.length !== 1) return keep("it does not follow exactly one commit");
    if (headers.some((line) => /^gpgsig/.test(line))) return keep("the commit is signed");
    // Git itself takes spaces off the ends of lines, for example where a long title was cut.
    const [stored, given] = await Promise.all([raw.slice(raw.indexOf("\n\n") + 2), message]
      .map((text) => git(copyRoot, ["stripspace"], { ...call, stdin: text })));
    if (stored !== given) return keep("a hook of the project changed the message");

    const parent = parents[0]!;
    const entries = splitNul(await git(copyRoot, ["diff-tree", "-r", "-z", "--raw", "--no-abbrev", "--no-renames", parent, commit], call));
    const files = entries.flatMap((entry, index) => {
      if (index % 2 !== 0) return [];
      const [, mode, , object] = entry.split(" ");
      const file = entries[index + 1]!;
      const key = file.startsWith(prefix) ? file.slice(prefix.length).toLowerCase() : null;
      const group = key === null ? -1
        : groups.findIndex(({ roots }) => roots.some((root) => key === root || key.startsWith(root + "/")));
      return [{ line: `${mode} ${object}\t${file}\0`, group }];
    });
    const parts = groups.flatMap((group, index) => {
      const lines = files.filter((file) => file.group === index).map(({ line }) => line);
      return lines.length === 0 ? [] : [{ lines, message: group.message }];
    });
    if (parts.length < 2) return keep("only one card changed files");
    for (const part of parts) {
      if (!await hookTakesMessage(copyRoot, part.message, call)) return keep("a hook of the project does not take the messages of the cards");
    }
    const hasRest = files.some(({ group }) => group === -1);

    const who = splitNul((await git(copyRoot, ["log", "-1", "--format=%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI", commit], call)).replace(/\r?\n$/, ""));
    if (who.length !== 6) return keep("its author has no name");
    const env = {
      GIT_AUTHOR_NAME: who[0]!, GIT_AUTHOR_EMAIL: who[1]!, GIT_AUTHOR_DATE: who[2]!,
      GIT_COMMITTER_NAME: who[3]!, GIT_COMMITTER_EMAIL: who[4]!, GIT_COMMITTER_DATE: who[5]!,
    };
    const indexFile = path.join(await gitDirOf(copyRoot, call), "graph-orchestrator-index-" + randomBytes(6).toString("hex"));
    const own = { ...call, env: { GIT_INDEX_FILE: indexFile } };
    const wholeTree = await treeOf(copyRoot, commit, call);
    let tip = parent;
    const add = async (tree: string, text: string): Promise<void> => {
      tip = (await git(copyRoot, ["commit-tree", "--no-gpg-sign", tree, "-p", tip, "-F", "-"], { ...call, env, stdin: text })).trim();
    };
    try {
      await git(copyRoot, ["read-tree", parent], own);
      for (const [index, part] of parts.entries()) {
        await git(copyRoot, ["update-index", "-z", "--index-info"], { ...own, stdin: part.lines.join("") });
        // The last one takes the checked files as they are, not what was put together here.
        await add(!hasRest && index === parts.length - 1 ? wholeTree : await writeTree(copyRoot, own), part.message);
      }
      if (hasRest) await add(wholeTree, message);
    } finally {
      await unlink(indexFile).catch(() => undefined);
      await unlink(indexFile + ".lock").catch(() => undefined);
    }
    // Both or none: a delivery that is repeated must not find one of them at the old commit.
    await git(copyRoot, ["update-ref", "-m", "graph-orchestrator: one commit per card", "--stdin"], {
      ...call, stdin: `update HEAD ${tip} ${commit}\nupdate ${deliveredRef} ${tip}\n`,
    });
    return { ok: true, error: null, commits: parts.length + (hasRest ? 1 : 0), keptBecause: null };
  } catch (error) {
    return { ok: false, error: errorText(error), commits: 1, keptBecause: null };
  }
}

/** A new folder next to a copy for what is taken out of it. */
async function newLeftoversFolder(copyRoot: string, tree: string): Promise<string> {
  const leftovers = copyRoot + LEFTOVERS_SUFFIX;
  if (await lstat(leftovers).then((entry) => !entry.isDirectory(), () => false)) {
    throw new GitError(leftovers + " is not a folder, so nothing can be kept there");
  }
  const savedAs = path.join(leftovers, tree.slice(0, 12) + "-" + randomBytes(3).toString("hex"));
  await mkdir(savedAs, { recursive: true });
  return savedAs;
}

async function moveAside(copyRoot: string, savedAs: string, file: string): Promise<void> {
  let kept = path.join(savedAs, "files", file);
  // A folder can be emptied file by file and then be in the way itself.
  for (let more = 2; await pathExists(kept); more += 1) kept = path.join(savedAs, "files-" + String(more), file);
  await mkdir(path.dirname(kept), { recursive: true });
  await rename(path.join(copyRoot, file), kept);
}

/** The first place on the way to a file where something else stands, so that git would write over it or delete it. */
async function whatStandsInTheWay(copyRoot: string, file: string): Promise<string | null> {
  const parts = file.split("/");
  for (let depth = 1; depth <= parts.length; depth += 1) {
    const place = parts.slice(0, depth).join("/");
    const entry = await lstat(path.join(copyRoot, place)).catch(() => null);
    if (entry === null) return null;
    if (entry.isDirectory() !== (depth < parts.length)) return place;
  }
  return null;
}

/** The files as they were when the first call for these tasks kept them; later calls add commits after that one. */
async function firstKeptTree(copyRoot: string, branchName: string, marker: string, call: GitCallOptions): Promise<string> {
  let commit = "refs/heads/" + branchName;
  for (;;) {
    const parent = await gitCommitOrNull(copyRoot, commit + "^", call);
    if (parent === null) break;
    const message = await git(copyRoot, ["log", "-1", "--format=%B", parent], call);
    if (!message.split(/\r?\n/).includes(marker)) break;
    commit = parent;
  }
  return treeOf(copyRoot, commit, call);
}

/** The branch an earlier call for the same tasks made, when its answer was lost on the way. */
async function findSetAsideBranch(copyRoot: string, wanted: string, marker: string, call: GitCallOptions): Promise<string | null> {
  const names = await git(copyRoot, [
    "for-each-ref", "--format=%(refname:short)", "refs/heads/" + wanted, "refs/heads/" + wanted + "-*",
  ], call);
  for (const name of names.split(/\r?\n/).filter(Boolean)) {
    const message = await git(copyRoot, ["log", "-1", "--format=%B", "refs/heads/" + name], call);
    if (message.split(/\r?\n/).includes(marker)) return name;
  }
  return null;
}

/** Adds files of a snapshot to the branch: an earlier call stopped half way, and these are not on it yet. */
async function keepMoreOnBranch(
  copyRoot: string, branchName: string, snapshot: string, files: readonly string[], call: GitCallOptions,
): Promise<void> {
  const ref = "refs/heads/" + branchName;
  const indexFile = path.join(await gitDirOf(copyRoot, call), "graph-orchestrator-index-" + randomBytes(6).toString("hex"));
  const own = { ...call, env: { GIT_INDEX_FILE: indexFile } };
  try {
    // Everything below is built on this commit, and git refuses to move the branch when it is another one by then.
    const before = (await git(copyRoot, ["rev-parse", "--verify", ref + "^{commit}"], call)).trim();
    await git(copyRoot, ["read-tree", before], own);
    for (let start = 0; start < files.length; start += 200) {
      const entries = splitNul(await git(copyRoot, ["ls-tree", "-z", snapshot, "--", ...files.slice(start, start + 200)], call));
      const added = entries.flatMap((entry) => {
        const [, mode, object, file] = /^(\d+) \w+ (\w+)\t([\s\S]+)$/.exec(entry)!;
        return ["--cacheinfo", [mode, object, file].join(",")];
      });
      await git(copyRoot, ["update-index", "--add", "--replace", ...added], own);
    }
    const message = await git(copyRoot, ["log", "-1", "--format=%B", before], call);
    const commit = (await git(copyRoot, [
      "commit-tree", await writeTree(copyRoot, own), "-p", before, "-m", message.trim(),
    ], call)).trim();
    await git(copyRoot, ["update-ref", ref, commit, before], call);
  } finally {
    await unlink(indexFile).catch(() => undefined);
    await unlink(indexFile + ".lock").catch(() => undefined);
  }
}

/**
 * Takes the files of tasks that left a run out of its copy: they are again as they were at the start.
 * Everything the copy held before is kept in a commit on a branch of its own, so no work is lost. What
 * git does not keep, such as files it ignored or a repository of its own, is moved next to the copy.
 */
export async function takeOutTaskFilesOnHost(
  input: TakeOutTaskFilesHostInput,
  options: RunWorkspaceHostOptions = {},
): Promise<TakeOutTaskFilesHostOutput> {
  const { workspacePath, roots, branchName: wanted, runId, ...parsed } = takeOutTaskFilesHostInputSchema.parse(input);
  const logger = options.logger ?? createLogger("RunWorkspaceHostRepo");
  const call = { signal: options.signal };
  try {
    const copyRoot = await topFolderOf(workspacePath, call);
    if (await readRunMeta(copyRoot, call) === null) throw new GitError("the folder was not created by the orchestrator");
    const prefix = (await git(workspacePath, ["rev-parse", "--show-prefix"], call)).replace(/\r?\n$/, "");
    const baseCommit = await gitCommitOrNull(copyRoot, parsed.baseCommit, call);
    if (baseCommit === null) throw new GitError("the start commit " + parsed.baseCommit + " does not exist in " + copyRoot);
    const isTheirs = (file: string): boolean => {
      if (!file.startsWith(prefix)) return false;
      const key = file.slice(prefix.length).toLowerCase();
      return roots.some((root) => key === root || key.startsWith(root + "/"));
    };
    const changedBetween = async (from: string, to: string): Promise<Array<{ status: string; file: string }>> => {
      const entries = splitNul(await git(copyRoot, [
        "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-status", "-z", from, to,
      ], call));
      return entries.flatMap((status, index) => index % 2 === 0 ? [{ status, file: entries[index + 1]! }] : []);
    };

    const before = await writeFolderTree(copyRoot, options.signal);
    const theirs = (await changedBetween(baseCommit, before)).filter(({ file }) => isTheirs(file));
    // It names the files too: another task of the same run can have a branch of a similar name.
    const marker = "Set-Aside-From-Run: " + runId + " files " +
      createHash("sha256").update(JSON.stringify([...roots].sort())).digest("hex").slice(0, 16);
    let branchName = await findSetAsideBranch(copyRoot, wanted, marker, call);
    // An earlier call may have taken a .gitignore away already: what it had hidden is in `before` then.
    const atFirst = branchName === null ? before : await firstKeptTree(copyRoot, branchName, marker, call);
    if (branchName === null) {
      const head = (await git(copyRoot, ["rev-parse", "HEAD"], call)).trim();
      const kept = (await git(copyRoot, [
        "commit-tree", before, "-p", head, "-m", "chore(orchestrator): work that left the run with open findings", "-m", marker,
      ], call)).trim();
      branchName = await claimBranch(copyRoot, wanted, kept, call);
    } else {
      const present = new Set(theirs.filter(({ status }) => status !== "D").map(({ file }) => file));
      const missing = (await changedBetween("refs/heads/" + branchName, before)).map(({ file }) => file).filter((file) => present.has(file));
      if (missing.length > 0) await keepMoreOnBranch(copyRoot, branchName, before, missing, call);
    }
    let savedAs: string | null = null;
    const putNextToCopy = async (file: string): Promise<void> => {
      savedAs ??= await newLeftoversFolder(copyRoot, before);
      await moveAside(copyRoot, savedAs, file);
    };

    const added = theirs.filter(({ status }) => status === "A").map(({ file }) => file);
    for (const file of added) {
      // A repository inside the folder is one entry for git, and the branch holds only its name.
      if ((await lstat(path.join(copyRoot, file))).isDirectory()) await putNextToCopy(file);
      else await unlink(path.join(copyRoot, file));
      // A folder that only they needed can stand where a file has to come back.
      for (let folder = path.dirname(file); folder !== "."; folder = path.dirname(folder)) {
        if (!await rmdir(path.join(copyRoot, folder)).then(() => true, () => false)) break;
      }
    }
    // The index as well: where a disk does not tell upper from lower case, git keeps the spelling it finds there.
    for (let start = 0; start < added.length; start += 200) {
      await git(copyRoot, [
        "--literal-pathspecs", "rm", "-r", "-f", "-q", "--cached", "--ignore-unmatch", "--", ...added.slice(start, start + 200),
      ], call);
    }
    for (const { file } of theirs.filter(({ status }) => status === "D")) {
      // Git ignores it, or it would not count as deleted; so the branch does not hold it.
      const place = await whatStandsInTheWay(copyRoot, file) ?? (await pathExists(path.join(copyRoot, file)) ? file : null);
      if (place !== null) await putNextToCopy(place);
    }
    const changed = theirs.filter(({ status }) => status !== "A").map(({ file }) => file);
    for (let start = 0; start < changed.length; start += 200) {
      await git(copyRoot, [
        "--literal-pathspecs", "restore", "--source=" + baseCommit, "--staged", "--worktree", "--", ...changed.slice(start, start + 200),
      ], call);
    }

    let after = await writeFolderTree(copyRoot, options.signal);
    // Files their .gitignore had hidden show up now. Nobody checked them, so they do not stay.
    const newToStart = new Set((await changedBetween(baseCommit, after)).filter(({ status }) => status === "A").map(({ file }) => file));
    const revealed = new Set((await changedBetween(atFirst, after))
      .filter(({ status, file }) => status === "A" && newToStart.has(file)).map(({ file }) => file));
    for (const file of revealed) await putNextToCopy(file);
    if (revealed.size > 0) after = await writeFolderTree(copyRoot, options.signal);
    const left = (await changedBetween(baseCommit, after)).filter(({ file }) => isTheirs(file));
    const touched = (await changedBetween(before, after)).filter(({ file }) => !isTheirs(file) && !revealed.has(file));
    if (left.length + touched.length > 0) {
      throw new GitError("the files could not be put back to the start: " +
        [...left, ...touched].slice(0, 5).map(({ file }) => file).join(", ") + "; everything is kept on " + branchName);
    }
    if (savedAs !== null) {
      logger.warn("takeOutTaskFiles", "Files that git does not keep were moved next to the copy", { runId, branchName, savedAs });
    }
    const files = (await changedBetween(baseCommit, "refs/heads/" + branchName)).map(({ file }) => file).filter(isTheirs);
    return { ok: true, error: null, branchName, files: files.slice(0, OTHER_PATHS_LIMIT) };
  } catch (error) {
    return { ok: false, error: errorText(error), branchName: null, files: [] };
  }
}

/**
 * Puts the files of a run's own copy back to what was checked and reviewed. A reviewer that can run
 * commands may leave reports or edits behind, and none of them was checked. Everything that is taken
 * out is kept next to the copy, where it outlives the copy.
 */
export async function restoreReviewedFilesOnHost(
  input: RestoreReviewedFilesHostInput,
  options: RunWorkspaceHostOptions = {},
): Promise<RestoreReviewedFilesHostOutput> {
  const { workspacePath, checkOnly, ...parsed } = restoreReviewedFilesHostInputSchema.parse(input);
  const call = { signal: options.signal };
  try {
    const copyRoot = await topFolderOf(workspacePath, call);
    if (await readRunMeta(copyRoot, call) === null) throw new GitError("the folder was not created by the orchestrator");
    const delivered = await gitCommitOrNull(copyRoot, deliveredCommitRef(parsed.tree), call);
    const tree = delivered === null ? parsed.tree : await treeOf(copyRoot, delivered, call);
    const newRepositories: string[] = [];
    for (const entry of splitNul(await git(copyRoot, ["ls-files", "--others", "--exclude-standard", "-z"], call))) {
      const file = entry.replace(/\/$/, "");
      if (file === entry) continue;
      if ((await git(copyRoot, ["ls-tree", "-z", tree, "--", file], call)) === "") newRepositories.push(file);
    }
    const current = await withFolderIndex(copyRoot, newRepositories, options.signal, (index) => writeTree(copyRoot, index));
    const diff = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames"];
    const entries = splitNul(await git(copyRoot, [...diff, "--name-status", "-z", tree, current], call));
    const added: string[] = [...newRepositories];
    const changed: string[] = [];
    for (let index = 0; index + 1 < entries.length; index += 2) {
      (entries[index] === "A" ? added : changed).push(entries[index + 1]!);
    }
    const files = [...added, ...changed];
    if (files.length === 0 || checkOnly === true) return { ok: true, error: null, files, savedAs: null };

    const savedAs = await newLeftoversFolder(copyRoot, current);
    await writeFile(path.join(savedAs, "change.patch"), await gitBytes(copyRoot, [...diff, "--binary", tree, current], call));
    // New files first: one of them can stand where a reviewed folder was. The files themselves are kept, because
    // a filter of the project can make git store, and the patch show, less than they hold.
    for (const file of added) {
      if (await pathExists(path.join(copyRoot, file))) await moveAside(copyRoot, savedAs, file);
    }
    for (const file of changed) {
      // The patch does not hold what git ignores, so whatever still stands in the way is moved, not deleted.
      const place = await whatStandsInTheWay(copyRoot, file);
      if (place !== null) {
        await moveAside(copyRoot, savedAs, place);
      } else if (await lstat(path.join(copyRoot, file)).then((entry) => entry.isFile(), () => false)) {
        await mkdir(path.dirname(path.join(savedAs, "files", file)), { recursive: true });
        await copyFile(path.join(copyRoot, file), path.join(savedAs, "files", file), constants.COPYFILE_FICLONE);
      }
    }
    for (let start = 0; start < changed.length; start += 200) {
      await git(copyRoot, [
        "--literal-pathspecs", "restore", "--source=" + tree, "--worktree", "--", ...changed.slice(start, start + 200),
      ], call);
    }
    if (await writeFolderTree(copyRoot, options.signal) !== tree) {
      throw new GitError("the reviewed files could not be put back; what was taken out is in " + savedAs);
    }
    return { ok: true, error: null, files, savedAs };
  } catch (error) {
    return { ok: false, error: errorText(error), files: [], savedAs: null };
  }
}
