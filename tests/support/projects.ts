import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { copyReady } from "./ready-copy";

const git = (folder: string, ...args: string[]): void => { execFileSync("git", args, { cwd: folder, stdio: "pipe" }); };

/** The same files, for a project that is a folder inside its repository. */
export function inFolder(folder: string | undefined, files: Record<string, string>): Record<string, string> {
  return folder ? Object.fromEntries(Object.entries(files).map(([file, text]) => [folder + "/" + file, text])) : files;
}

/**
 * A repository on `main` that has no commit yet. The SDK test setup hides the user's git config from the tests, but a program
 * they start may read the real one. Settings of the repository make both sides agree, on line endings above all.
 */
export function emptyRepository(folder: string, person = "Invented"): void {
  git(folder, "init", "-q", "-b", "main");
  git(folder, "config", "user.email", "invented@example.invalid");
  git(folder, "config", "user.name", person);
  git(folder, "config", "core.autocrlf", "false");
  git(folder, "config", "commit.gpgsign", "false");
}

/** A repository whose first commit holds `files`. Another set of files costs two starts of git, the same one none. */
export function repositoryWith(folder: string, files: Record<string, string>, person?: string): void {
  copyReady(folder, emptyRepository, ...(person === undefined ? [] : [person]));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
    writeFileSync(path.join(folder, file), text);
  }
  git(folder, "add", "-A");
  git(folder, "commit", "-q", "-m", "init");
}

function emptyServer(folder: string): void {
  git(folder, "init", "-q", "--bare", "-b", "main");
}

/** The same repository in the folder `owner`, and in `origin` the server that has its first commit. */
export function projectWithServer(folder: string, files: Record<string, string>, person?: string): void {
  const [owner, origin] = [path.join(folder, "owner"), path.join(folder, "origin")];
  for (const each of [owner, origin]) mkdirSync(each);
  copyReady(origin, emptyServer);
  repositoryWith(owner, files, person);
  git(owner, "remote", "add", "origin", origin);
  git(owner, "push", "-q", "origin", "main");
}
