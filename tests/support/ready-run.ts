import { constants, cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CreateRunWorkspaceHostOutput } from "@/src/contracts/run-workspace-schemas";
import { createRunWorkspaceOnHost } from "@/src/modules/execution-pool/server/host";
import { readyCopy } from "./ready-copy";

const made = new Map<string, { folder: string; copy: CreateRunWorkspaceHostOutput }>();

/** Where git and the orchestrator write down whole paths: a server, the place of a second checkout, and the copy of a run. */
const HOLDS_PATHS = new Set(["config", "gitdir", ".git", "graph-orchestrator-run.json"]);

/** A path as it stands in these files: as this machine writes it, with "/", and with the backslashes of Windows doubled. */
const spellings = (folder: string): string[] => [folder.replaceAll("\\", "\\\\"), folder.replaceAll("\\", "/"), folder];

function moved(text: string, from: string, to: string): string {
  const target = spellings(to);
  return spellings(from).reduce((all, spelling, index) => all.replaceAll(spelling, target[index]!), text);
}

/**
 * A project in `owner`, its server in `origin`, and a run that has its own copy of it. Git makes all of it once in a process:
 * a run's copy takes fourteen questions, and most tests are about what comes afterwards.
 * `make` is known by its text, as in `readyCopy`. `source` is the folder of the project inside its repository.
 */
export async function readyRun<Args extends unknown[]>(
  { slug, branchName, source = "" }: { slug: string; branchName: string; source?: string },
  make: (folder: string, ...args: Args) => void,
  ...args: Args
): Promise<{ folder: string; copy: CreateRunWorkspaceHostOutput }> {
  const key = JSON.stringify([slug, branchName, source, make.toString(), args]);
  let ready = made.get(key);
  if (ready === undefined) {
    const folder = readyCopy(make, ...args);
    const copy = await createRunWorkspaceOnHost(
      { sourcePath: path.join(folder, "owner", source), slug, branchName, uncommittedChanges: "leave" }, { worktreesRoot: path.join(folder, "trees") },
    );
    if (!copy.ok) throw new Error("no copy: " + JSON.stringify(copy));
    ready = { folder, copy };
    made.set(key, ready);
  }
  const folder = realpathSync(mkdtempSync(path.join(tmpdir(), "go-")));
  cpSync(ready.folder, folder, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
  for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !HOLDS_PATHS.has(entry.name)) continue;
    const file = path.join(entry.parentPath, entry.name);
    const text = readFileSync(file, "utf8");
    const own = moved(text, ready.folder, folder);
    if (own === text) continue;
    // Git hides the `.git` of a second checkout on Windows, and a hidden file cannot be written over there.
    rmSync(file);
    writeFileSync(file, own);
  }
  return { folder, copy: JSON.parse(moved(JSON.stringify(ready.copy), ready.folder, folder)) as CreateRunWorkspaceHostOutput };
}
