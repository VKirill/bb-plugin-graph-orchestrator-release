/** For the machine of the project only: it needs node:fs. */
import { renameSync } from "node:fs";

const REPLACE_ATTEMPTS = 3;
const REPLACE_PAUSE_MS = 60;

/**
 * Puts a finished file in the place of another. The old one is never removed first: when the new one cannot take its
 * place, the old one has to be there still. On Windows a scanner or an editor may hold a file for a moment, so a refusal
 * is tried again shortly.
 */
export function replaceFile(tempPath: string, targetPath: string): void {
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(tempPath, targetPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (attempt === REPLACE_ATTEMPTS || !["EPERM", "EEXIST", "EACCES", "EBUSY"].includes(code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, REPLACE_PAUSE_MS);
    }
  }
}
