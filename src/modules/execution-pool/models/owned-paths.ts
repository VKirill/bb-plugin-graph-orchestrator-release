/** What the paths of a part of a plan own, and whether two parts may get in each other's way. Pure. */
import { repoPathKey } from "@/src/shared/risk-zones";

/** Every path of a plan starts at the project folder, and "..", even inside it, would give one file two names. */
export function leavesProject(rawPath: string): boolean {
  const path = rawPath.trim().replace(/\\/g, "/");
  return path.startsWith("/") || path.startsWith("~") || /^[A-Za-z]:/.test(path) || path.split("/").includes("..");
}

/** Brackets are ordinary characters here: `src/app/[id]/page.tsx` is one file, not a pattern. */
export function isPathPattern(path: string): boolean {
  return /[*?]|\{[^{}]*,[^{}]*\}/.test(path);
}

/** The fixed part of an owned path: `src/core/**` and `src/core/*.ts` both own `src/core`. */
export function ownedPathRoot(path: string): string {
  const segments = repoPathKey(path).split("/");
  // Braces may hold a slash, so the whole path is asked first and then cut where the pattern begins.
  const firstGlob = isPathPattern(path) ? segments.findIndex(segment => /[*?{]/.test(segment)) : -1;
  return (firstGlob < 0 ? segments : segments.slice(0, firstGlob)).join("/");
}

export function handoffOwnsPathsOverlap(left: readonly string[], right: readonly string[]): boolean {
  for (const leftPath of left) {
    for (const rightPath of right) {
      if (repoPathKey(leftPath) === "" || repoPathKey(rightPath) === "") {
        continue;
      }
      const normalizedLeft = ownedPathRoot(leftPath);
      const normalizedRight = ownedPathRoot(rightPath);
      if (
        // A pattern such as `**/*.test.ts` can match anywhere in the repository.
        normalizedLeft === "" ||
        normalizedRight === "" ||
        normalizedLeft === normalizedRight ||
        normalizedLeft.startsWith(normalizedRight + "/") ||
        normalizedRight.startsWith(normalizedLeft + "/")
      ) {
        return true;
      }
    }
  }
  return false;
}
