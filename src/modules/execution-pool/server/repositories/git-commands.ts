/** Runs git in a project of the owner: without its hooks, without questions and without changing its index by reading. */
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { projectZeroLeakEnv } from "../../models/worker-env";

interface GitOutput<T> {
  code: number;
  stdout: T;
  stderr: string;
}

type GitResult = GitOutput<string>;

export interface GitCallOptions {
  env?: Record<string, string>;
  signal?: AbortSignal | undefined;
  timeoutMs?: number;
  /** For lists that would not fit into a command line. */
  stdin?: string;
  /** Only to ask a hook of the project itself. Everything else runs without them. */
  withHooks?: true;
}

export class GitError extends Error {}

export function runGitBytes(
  cwd: string,
  args: readonly string[],
  options: GitCallOptions = {},
): Promise<GitOutput<Buffer>> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      // No hooks: creating or reading a working copy must not run a project's scripts.
      [...(options.withHooks ? [] : ["-c", "core.hooksPath=" + path.join(cwd, ".git", "graph-orchestrator-no-hooks")]), "-c", "core.longpaths=true",
        "-c", "core.quotePath=false", ...args],
      {
        cwd,
        env: {
          ...projectZeroLeakEnv(process.env).env,
          LC_ALL: "C",
          GIT_TERMINAL_PROMPT: "0",
          GIT_OPTIONAL_LOCKS: "0",
          ...options.env,
        },
        encoding: "buffer",
        maxBuffer: 256 * 1024 * 1024,
        timeout: options.timeoutMs ?? 120000,
        windowsHide: true,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr: stderr.toString("utf8") });
          return;
        }
        if (typeof error.code === "number" && error.killed !== true) {
          resolve({ code: error.code, stdout, stderr: stderr.toString("utf8") });
          return;
        }
        reject(new GitError("git " + args.slice(0, 2).join(" ") + " did not finish: " + error.message.slice(0, 300)));
      },
    );
    if (options.stdin !== undefined) {
      // A git that stops reading early says why with its exit code; the broken pipe itself is no news.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(options.stdin);
    }
  });
}

export async function runGit(cwd: string, args: readonly string[], options?: GitCallOptions): Promise<GitResult> {
  const result = await runGitBytes(cwd, args, options);
  return { ...result, stdout: result.stdout.toString("utf8") };
}

function requireSuccess<T>(args: readonly string[], result: GitOutput<T>): T {
  if (result.code !== 0) {
    throw new GitError(
      "git " + args.slice(0, 2).join(" ") + " failed (exit " + String(result.code) + "): " +
        (result.stderr || String(result.stdout)).trim().slice(0, 500),
    );
  }
  return result.stdout;
}

export async function git(cwd: string, args: readonly string[], options?: GitCallOptions): Promise<string> {
  return requireSuccess(args, await runGit(cwd, args, options));
}

/** For content that must come back byte for byte: not every text file is UTF-8. */
export async function gitBytes(cwd: string, args: readonly string[], options?: GitCallOptions): Promise<Buffer> {
  return requireSuccess(args, await runGitBytes(cwd, args, options));
}

export async function gitCommitOrNull(cwd: string, rev: string, options?: GitCallOptions): Promise<string | null> {
  const result = await runGit(cwd, ["rev-parse", "--verify", "--quiet", rev + "^{commit}"], options);
  return result.code === 0 ? result.stdout.trim() : null;
}

/**
 * Where git keeps its own files of a checkout, given its top folder. The answer stands there: `.git` is the folder itself,
 * or a file that names it. This was the most frequent question to git, and a start of git takes 30 ms on Windows.
 */
export async function gitDirOf(topFolder: string, options?: GitCallOptions): Promise<string> {
  const entry = path.join(topFolder, ".git");
  const kind = await stat(entry).catch(() => null);
  if (kind?.isDirectory() === true) return entry;
  const folder = kind === null ? undefined : /^gitdir: (.+?)\r?\n?$/.exec(await readFile(entry, "utf8"))?.[1];
  if (folder !== undefined) return path.resolve(topFolder, folder);
  return path.resolve(topFolder, (await git(topFolder, ["rev-parse", "--git-dir"], options)).trim());
}

/** The folder git calls its top, written as this machine writes paths. Git itself answers "C:/project" on Windows. */
export async function topFolderOf(cwd: string, options: GitCallOptions = {}): Promise<string> {
  return path.resolve((await git(cwd, ["rev-parse", "--show-toplevel"], options)).replace(/\r?\n$/, ""));
}

export function splitNul(value: string): string[] {
  return value.split("\0").filter((entry) => entry !== "");
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
