/** For the machine of the project only: it needs node:fs. */
import { lstatSync, readFileSync, type Stats } from "node:fs";
import path from "node:path";

export function isPathWithinRoot(canonicalRoot: string, candidatePath: string): boolean {
  const relative = path.relative(canonicalRoot, candidatePath);
  return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}

/** A file or folder named relative to a project. Null when it is missing, leads out of the project or passes a link. */
export function resolveContainedPath(canonicalRoot: string, relPath: string): {
  fullPath: string;
  isFile: boolean;
  isDirectory: boolean;
} | null {
  const slashNormalized = relPath.replace(/\\/g, "/");
  if (
    slashNormalized.trim() === "" ||
    path.isAbsolute(relPath) ||
    path.isAbsolute(slashNormalized) ||
    slashNormalized.startsWith("/") ||
    /^[A-Za-z]:/.test(slashNormalized)
  ) {
    return null;
  }
  const segments = slashNormalized.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0 || segments.some((segment) => segment === "." || segment === "..")) {
    return null;
  }
  let currentPath = canonicalRoot;
  let leafStat: Stats | null = null;
  for (let index = 0; index < segments.length; index += 1) {
    currentPath = path.join(currentPath, segments[index] as string);
    try {
      leafStat = lstatSync(currentPath);
    } catch {
      return null;
    }
    if (leafStat.isSymbolicLink()) {
      return null;
    }
    const isLeaf = index === segments.length - 1;
    if (!isLeaf && !leafStat.isDirectory()) {
      return null;
    }
  }
  if (leafStat === null || !isPathWithinRoot(canonicalRoot, currentPath)) {
    return null;
  }
  return {
    fullPath: currentPath,
    isFile: leafStat.isFile(),
    isDirectory: leafStat.isDirectory(),
  };
}

export function readContainedText(canonicalRoot: string, relPath: string): string | null {
  const contained = resolveContainedPath(canonicalRoot, relPath);
  if (contained === null || !contained.isFile) {
    return null;
  }
  try {
    return readFileSync(contained.fullPath, "utf8");
  } catch {
    return null;
  }
}
