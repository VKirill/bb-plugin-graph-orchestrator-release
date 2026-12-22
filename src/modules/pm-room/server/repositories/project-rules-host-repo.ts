import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  inspectProjectRulesHostInputSchema,
  type InspectProjectRulesHostInput,
  type InspectProjectRulesHostOutput,
} from "@/src/contracts/pm-schemas";
import { findProjectRulesDrift, MAPPED_FOLDER_DEPTH, measureProjectRules, verifiedCommitOf } from "../../models/project-rules";

const RULES_FILE = "AGENTS.md";

function git(cwd: string, args: readonly string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-c", "core.quotePath=false", ...args], {
      cwd,
      env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
      maxBuffer: 64 * 1024 * 1024,
      timeout: 30_000,
      windowsHide: true,
      ...(signal === undefined ? {} : { signal }),
    }, (error, stdout, stderr) => {
      if (error === null) resolve(stdout);
      else reject(new Error(`git ${args[0] ?? ""} failed: ${(stderr || error.message).trim().slice(0, 300)}`));
    });
  });
}

const entries = (output: string) => output.split("\0").filter((entry) => entry !== "");

/** Deleted and renamed files, and every folder that went away with them. A file from the top that only moved is not gone. */
async function gonePathsBetween(root: string, since: string, until: string, signal?: AbortSignal): Promise<string[]> {
  const list = (args: readonly string[]) => git(root, args, signal).then(entries);
  const [gone, now] = await Promise.all([
    // Without rename detection the old name of a renamed file is a deletion too.
    list(["diff", "--relative", "--no-renames", "--diff-filter=D", "--name-only", "-z", since, until]),
    list(["ls-tree", "-r", "-t", "--name-only", "-z", until]),
  ]);
  const existing = new Set(now);
  const namesNow = new Set(now.map((entry) => path.posix.basename(entry)));
  const paths = new Set<string>();
  for (const file of gone) {
    // A text says "locate.ts" of src/server/locate.ts too, so without a folder the name proves nothing.
    if (!file.includes("/") && namesNow.has(file)) continue;
    for (let at = file; at !== "." && !existing.has(at); at = path.posix.dirname(at)) paths.add(at);
  }
  return [...paths].sort();
}

/** Reads AGENTS.md of a project and asks git what changed since the text was last compared with the code. */
export async function inspectProjectRulesOnHost(
  input: InspectProjectRulesHostInput,
  options?: { signal?: AbortSignal },
): Promise<InspectProjectRulesHostOutput> {
  const { workspaceRoot, since, commit } = inspectProjectRulesHostInputSchema.parse(input);
  const signal = options?.signal;
  const none = { exists: false, lineCount: 0, byteCount: 0, overLimit: false, comparedWith: null, goneButNamed: [], newFolders: [] };
  let text: string;
  try {
    if (commit === undefined) {
      text = await readFile(path.join(workspaceRoot, RULES_FILE), "utf8");
    } else {
      const listed = await git(workspaceRoot, ["ls-tree", "-z", commit, "--", RULES_FILE], signal);
      if (listed === "") return { ok: true, error: null, ...none };
      const show = (file: string) => git(workspaceRoot, ["show", `${commit}:./${file}`], signal);
      text = await show(RULES_FILE);
      // Of a link git shows where it points, for example CLAUDE.md.
      if (listed.startsWith("120000")) text = await show(path.posix.normalize(text.trim()));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, error: null, ...none };
    return { ok: false, error: `${RULES_FILE} could not be read: ${(error as Error).message}`, ...none };
  }
  const file = { ...none, exists: true, ...measureProjectRules(text) };
  try {
    const until = commit ?? "HEAD";
    const lastEdit = (await git(workspaceRoot, ["log", "-1", "--format=%H", until, "--", RULES_FILE], signal)).trim();
    const marked = since ?? verifiedCommitOf(text);
    // A mark that git does not know (a rewritten history, another repository) is no starting point.
    const known = marked === null ? null
      : await git(workspaceRoot, ["rev-parse", "--verify", "--quiet", `${marked}^{commit}`], signal).then((sha) => sha.trim(), () => null);
    const comparedWith = known ?? (lastEdit === "" ? null : lastEdit);
    if (comparedWith === null) return { ok: true, error: null, ...file };
    const folders = (at: string) => git(workspaceRoot, ["ls-tree", "-r", "-d", "--name-only", "-z", at], signal)
      .then((output) => entries(output).filter((folder) => folder.split("/").length <= MAPPED_FOLDER_DEPTH));
    const [gonePaths, foldersThen, foldersNow] = await Promise.all([
      gonePathsBetween(workspaceRoot, comparedWith, until, signal), folders(comparedWith), folders(until),
    ]);
    return {
      ok: true, error: null, ...file, comparedWith,
      ...findProjectRulesDrift({ text, gonePaths, foldersThen, foldersNow }),
    };
  } catch (error) {
    return { ok: false, error: `${RULES_FILE} could not be compared with git: ${(error as Error).message}`, ...file };
  }
}
