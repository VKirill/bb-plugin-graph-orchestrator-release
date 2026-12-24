/** Reads what a project declares about its checks: from git, from its folder and from the environment beside it. */
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import {
  type InspectCarefulPathsHostInput, inspectCarefulPathsHostInputSchema, type InspectCarefulPathsHostOutput,
} from "@/src/contracts/careful-places-schemas";
import {
  type InspectProjectChecksHostInput, inspectProjectChecksHostInputSchema, type InspectProjectChecksHostOutput, OWN_CHECKS_FILE,
  type ProjectCheck, type UncheckedPart,
} from "@/src/contracts/project-checks-schemas";
import { readContainedText, resolveContainedPath } from "@/src/shared/contained-file";
import { redactForOutside } from "@/src/shared/redaction";
import { BUILDS_INTO, checksOfARun, type DeclaredChecks, declaresChecks, findProjectChecks, folderAroundTests, folderOfFile, isPythonTest, liesIn, type PythonEnvironment, scopedToChange } from "../../models/project-checks";
import { git, gitBytes, gitCommitOrNull, type GitCallOptions, runGit, splitNul } from "./git-commands";
import { filesOfZone } from "../../models/route-plan";
import { programOf } from "./start-command";

const MOST_MANIFESTS = 300;
const MOST_TESTS = 500;
const LONGEST_TEXT = 2 * 1024 * 1024;
const MOST_FILES_WITHOUT_GIT = 20_000;
const LOOK_MS = 60_000;
const SYSTEM_PYTHON = process.platform === "win32" ? "python" : "python3";
const PYTHON_TOOLS = ["pytest", "ruff", "mypy"] as const;
const ENVIRONMENT_FOLDERS = [".venv", "venv"] as const;

const isThere = (target: string): Promise<boolean> => stat(target).then(() => true, () => false);

/** For a folder git does not know. Installed packages are not looked through. */
async function filesBelow(root: string): Promise<string[]> {
  const found: string[] = [];
  const folders = [""];
  for (let next = folders.shift(); next !== undefined && found.length < MOST_FILES_WITHOUT_GIT; next = folders.shift()) {
    for (const entry of await readdir(path.join(root, next), { withFileTypes: true }).catch(() => [])) {
      const relative = next === "" ? entry.name : next + "/" + entry.name;
      if (entry.isFile()) found.push(relative);
      else if (entry.isDirectory() && !["node_modules", ".git", "vendor", "venv", ".venv"].includes(entry.name)) folders.push(relative);
    }
  }
  return found;
}

/**
 * The environment the owner made for a folder. Its interpreter runs the code of the folder it is started in, except
 * when the project itself was installed into it: then a check would look at the owner's files and not at the change.
 */
async function pythonEnvironment(folder: string, workspace: string, source: string | null): Promise<PythonEnvironment | null> {
  const isWindows = process.platform === "win32";
  for (const root of source === null ? [workspace] : [workspace, source]) {
    for (const place of [path.join(root, folder), root]) {
      for (const name of ENVIRONMENT_FOLDERS) {
        const home = path.join(place, name);
        const python = path.join(home, ...(isWindows ? ["Scripts", "python.exe"] : ["bin", "python"]));
        if (!(await isThere(python))) continue;
        const libraries = isWindows ? [path.join(home, "Lib")]
          : (await readdir(path.join(home, "lib")).catch(() => [])).filter((entry) => entry.startsWith("python")).map((entry) => path.join(home, "lib", entry));
        const packages = libraries.map((library) => path.join(library, "site-packages"));
        const tools: string[] = [];
        for (const tool of PYTHON_TOOLS) {
          if ((await Promise.all(packages.map((library) => isThere(path.join(library, tool))))).some(Boolean)) tools.push(tool);
        }
        let problem: string | null = null;
        if (root !== workspace) {
          for (const library of packages) {
            for (const entry of await readdir(library).catch(() => [])) {
              if (!entry.endsWith(".pth") && !entry.startsWith("__editable__")) continue;
              const text = await readFile(path.join(library, entry), "utf8").catch(() => "");
              if (text.replaceAll("\\\\", "\\").includes(root)) problem = "it is tied to the code in the owner's folder, so it would not see the change";
            }
          }
        }
        return { python, shown: name, tools, problem };
      }
    }
  }
  return null;
}

/** One git for all of them. Every answer is a line with the size, the bytes and a line end; a missing file has no size. */
async function textsAtCommit(workspace: string, commit: string, files: readonly string[], call: GitCallOptions): Promise<Map<string, string>> {
  const asked = files.filter((file) => !/[\r\n]/.test(file));
  const texts = new Map<string, string>();
  if (asked.length === 0) return texts;
  const answer = await gitBytes(workspace, ["cat-file", "--batch=%(objecttype) %(objectsize)"], { ...call, stdin: asked.map((file) => commit + ":./" + file + "\n").join("") });
  let at = 0;
  for (const file of asked) {
    const end = answer.indexOf(10, at);
    if (end < 0) break;
    const size = /^(\w+) (\d+)$/.exec(answer.toString("utf8", at, end));
    at = end + 1;
    if (size === null) continue;
    const length = Number(size[2]);
    if (size[1] === "blob" && length <= LONGEST_TEXT) texts.set(file, answer.toString("utf8", at, at + length));
    at += length + 1;
  }
  return texts;
}

const highestFirst = (files: readonly string[]): string[] => [...files].sort((left, right) => left.split("/").length - right.split("/").length);
const toRead = (files: readonly string[]): string[] =>
  [...highestFirst(files.filter(declaresChecks)).slice(0, MOST_MANIFESTS), ...highestFirst(files.filter(isPythonTest)).slice(0, MOST_TESTS)];

const isInRepository = async (workspace: string, call: GitCallOptions): Promise<boolean> =>
  (await runGit(workspace, ["rev-parse", "--is-inside-work-tree"], call)).stdout.trim() === "true";

/** Git notes what it has sent and fetched. One of the usual names, or the branch the server calls its own, is the main one. */
async function hasServerBranch(workspace: string, call: GitCallOptions): Promise<boolean> {
  const wanted = ["HEAD", "main", "master", "trunk"].map((name) => "refs/remotes/origin/" + name);
  // A pattern also matches what lies below that name, such as main/topic.
  const noted = (await runGit(workspace, ["for-each-ref", "--format=%(refname)", ...wanted], call)).stdout.split(/\r?\n/);
  return wanted.some((name) => noted.includes(name));
}

/** The files a project is made of. What git ignores is none of them. */
async function filesOf(workspace: string, isUnderGit: boolean, call: GitCallOptions): Promise<string[]> {
  return isUnderGit ? [...new Set(splitNul(await git(workspace, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], call)))]
    : filesBelow(workspace);
}

const SHOWN_FILES = 8;

/** For which files a path would raise the checks of a run, by the same rule that a run goes by. */
export async function inspectCarefulPathsOnHost(
  input: InspectCarefulPathsHostInput, options: { signal?: AbortSignal | undefined } = {},
): Promise<InspectCarefulPathsHostOutput> {
  const { workspacePath, paths } = inspectCarefulPathsHostInputSchema.parse(input);
  const call: GitCallOptions = { signal: options.signal, timeoutMs: LOOK_MS };
  const workspace = await realpath(workspacePath);
  const files = await filesOf(workspace, await isInRepository(workspace, call), call);
  return paths.map((asked) => {
    const covered = filesOfZone(files, asked);
    return { path: asked, fileCount: covered.length, files: covered.slice(0, SHOWN_FILES) };
  });
}

export async function inspectProjectChecksOnHost(
  input: InspectProjectChecksHostInput, options: { signal?: AbortSignal | undefined } = {},
): Promise<InspectProjectChecksHostOutput> {
  const { workspacePath, sourcePath, startCommit, everyFolder, changedBaseCommit } = inspectProjectChecksHostInputSchema.parse(input);
  const call: GitCallOptions = { signal: options.signal, timeoutMs: LOOK_MS };
  const workspace = await realpath(workspacePath);
  const source = sourcePath === null ? null : await realpath(sourcePath).catch(() => null);
  const isUnderGit = await isInRepository(workspace, call);
  const start = isUnderGit ? await gitCommitOrNull(workspace, startCommit ?? "HEAD", call) : null;
  if (start === null && startCommit !== null && startCommit !== "HEAD") throw new Error("the start commit " + startCommit + " is not in " + workspace);

  const nowFiles = await filesOf(workspace, isUnderGit, call);
  const nowTexts = new Map(toRead(nowFiles).flatMap((file) => {
    const text = readContainedText(workspace, file);
    return text === null ? [] : [[file, text] as const];
  }));
  const isRun = startCommit !== null && start !== null;
  const startFiles = isRun ? splitNul(await git(workspace, ["ls-tree", "-r", "-z", "--name-only", start], call)) : nowFiles;
  const startTexts = isRun ? await textsAtCommit(workspace, start, toRead(startFiles), call) : new Map(nowTexts);
  // Most projects keep their notes out of git. The owner's folder has them, and no run writes there.
  const own = startTexts.get(OWN_CHECKS_FILE) ?? readContainedText(source ?? workspace, OWN_CHECKS_FILE);
  if (own !== null) startTexts.set(OWN_CHECKS_FILE, own);

  const environments = new Map<string, PythonEnvironment | null>();
  for (const file of new Set([...nowTexts.keys(), ...startTexts.keys()])) {
    const folder = folderOfFile(file);
    const places = isPythonTest(file) ? [folderAroundTests(folder)] : /\.(?:toml|ini|cfg)$/.test(file) ? [folder] : [];
    for (const place of places) if (!environments.has(place)) environments.set(place, await pythonEnvironment(place, workspace, source));
  }
  const environmentOf = (folder: string): PythonEnvironment | null => environments.get(folder) ?? null;
  const declared: DeclaredChecks = findProjectChecks({ files: startFiles, texts: startTexts, environmentOf, systemPython: SYSTEM_PYTHON });
  let { checks, notChecked, problem }: Pick<DeclaredChecks, "checks" | "notChecked" | "problem"> = declared;
  if (isRun) {
    const now = findProjectChecks({ files: nowFiles, texts: nowTexts, environmentOf, systemPython: SYSTEM_PYTHON });
    ({ checks, notChecked } = checksOfARun(declared, now));
    problem = now.problem;
    if (changedBaseCommit !== undefined && !everyFolder) checks = scopedToChange(checks, declared, now, changedBaseCommit);
  }

  const runnable: ProjectCheck[] = [];
  // Only `argv` keeps what somebody wrote into a command: it has to run.
  const skipped: UncheckedPart[] = notChecked.map((part) => ({ ...part, reason: redactForOutside(part.reason) }));
  for (const { definition: _definition, script: _script, ...declaredCheck } of checks) {
    const check = { ...declaredCheck, command: redactForOutside(declaredCheck.command) };
    const { id, folder, command, argv } = check;
    const skip = (reason: string): void => { skipped.push({ id, folder, reason }); };
    // A link could lead a command out of the copy of the run.
    if (folder !== "." && resolveContainedPath(workspace, folder)?.isDirectory !== true) skip("the folder of \"" + command + "\" is not there or is a link");
    else if (programOf(argv[0]!, path.join(workspace, folder)) === undefined) skip("\"" + command + "\" cannot run: " + path.basename(argv[0]!) + " is not installed on this machine");
    else {
      const output = BUILDS_INTO[check.name];
      if (output !== undefined && isUnderGit && (await runGit(workspace, ["check-ignore", "-q", path.posix.join(folder, output)], call)).code !== 0) {
        skip("\"" + command + "\" builds into " + output + ", which git does not ignore here; a check must not add files");
      } else runnable.push(check);
    }
  }

  let elsewhere: string[] = [];
  // Only a copy of its own shows by its difference from the start what a run did.
  if (isRun && startCommit !== "HEAD" && !everyFolder) {
    const changed = [
      ...splitNul(await git(workspace, ["diff", "--relative", "--no-renames", "--name-only", "-z", start], call)),
      ...splitNul(await git(workspace, ["ls-files", "--others", "--exclude-standard", "-z"], call)),
    ];
    const isTouched = ({ folder, source: from }: { folder: string; source?: string }): boolean =>
      from === OWN_CHECKS_FILE || changed.some((file) => liesIn(file, folder)) || folder === ".";
    elsewhere = runnable.filter((check) => !isTouched(check)).map(({ id }) => id);
    return { isUnderGit, hasCommits: true, isMainBranchOnServer: false, checks: runnable.filter(isTouched), notChecked: skipped.filter(isTouched), elsewhere, problem };
  }
  const isMainBranchOnServer = start !== null && !isRun && await hasServerBranch(workspace, call);
  return { isUnderGit, hasCommits: start !== null, isMainBranchOnServer, checks: runnable, notChecked: skipped, elsewhere, problem };
}
