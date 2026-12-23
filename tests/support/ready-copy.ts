import { constants, cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const made = new Map<string, string>();

/** Every git folder below, a bare one too. */
function gitFolders(folder: string): string[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name === "HEAD" && existsSync(path.join(entry.parentPath, "config")))
    .map((entry) => entry.parentPath);
}

/**
 * Fills the empty folder `into` with projects as `make` leaves them. Git makes them once in a process, and every test gets a
 * copy of its own: 6 ms instead of 98 for a small repository on macOS, and Windows needs four times as long for either.
 * `make` has to be a function at the top of a file that depends on nothing but its arguments, because it is known by its text.
 */
export function copyReady<Args extends unknown[]>(into: string, make: (folder: string, ...args: Args) => void, ...args: Args): void {
  const key = JSON.stringify([make.toString(), args]);
  let ready = made.get(key);
  if (ready === undefined) {
    ready = realpathSync(mkdtempSync(path.join(tmpdir(), "go-ready-")));
    make(ready, ...args);
    // Fourteen examples of hooks that nobody uses would be copied every time.
    for (const folder of gitFolders(ready)) for (const file of existsSync(path.join(folder, "hooks")) ? readdirSync(path.join(folder, "hooks")) : []) {
      if (file.endsWith(".sample")) rmSync(path.join(folder, "hooks", file));
    }
    made.set(key, ready);
  }
  cpSync(ready, into, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
  // A repository knows its server by the whole path, on Windows with doubled backslashes.
  const [from, to] = [ready, into].map((folder) => folder.replaceAll("\\", "/")) as [string, string];
  for (const config of gitFolders(into).map((folder) => path.join(folder, "config"))) {
    const text = readFileSync(config, "utf8").replaceAll("\\\\", "/");
    if (text.includes(from)) writeFileSync(config, text.replaceAll(from, to));
  }
}

/** The same in a new folder. */
export function readyCopy<Args extends unknown[]>(make: (folder: string, ...args: Args) => void, ...args: Args): string {
  const copy = realpathSync(mkdtempSync(path.join(tmpdir(), "go-")));
  copyReady(copy, make, ...args);
  return copy;
}
