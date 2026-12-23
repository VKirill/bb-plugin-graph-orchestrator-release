/** For the machine of the project only: it needs node:fs. */
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import type { SectionPlace } from "@/src/contracts/section-schemas";

export interface RepositoryAround {
  /** The top folder of the checkout. */
  top: string;
  /** The top folder of the main checkout: another one only in a further worktree of the repository. */
  mainTop: string;
}

/** Git keeps in a further worktree a file that leads to its own data, and there one that leads to the common data. */
function mainTopOf(top: string): string {
  const mark = path.join(top, ".git");
  try {
    if (lstatSync(mark).isDirectory()) return top;
    const own = path.resolve(top, readFileSync(mark, "utf8").replace(/^gitdir:\s*/, "").trim());
    // A submodule has no such file: it is a repository of its own.
    const common = path.resolve(own, readFileSync(path.join(own, "commondir"), "utf8").trim());
    // The worktrees of a bare repository have no main checkout beside them.
    return path.basename(common) === ".git" ? realpathSync.native(path.dirname(common)) : top;
  } catch {
    return top;
  }
}

/** The repository that holds a folder, from the files git keeps there. Null outside of every repository. */
export function repositoryAround(canonicalFolder: string): RepositoryAround | null {
  for (let at = canonicalFolder; ; at = path.dirname(at)) {
    if (existsSync(path.join(at, ".git"))) return { top: at, mainTop: mainTopOf(at) };
    if (path.dirname(at) === at) return null;
  }
}

/** Whose settings and memory hold here. Null when there is no such folder. */
export function sectionPlaceOf(folder: string): SectionPlace | null {
  let canonical: string;
  try {
    canonical = realpathSync.native(folder);
    if (!lstatSync(canonical).isDirectory()) return null;
  } catch {
    return null;
  }
  const around = repositoryAround(canonical);
  if (around === null) return { folder: canonical, top: null };
  const way = path.relative(around.top, canonical);
  return { folder: path.join(around.mainTop, way), top: way === "" ? null : around.mainTop };
}
