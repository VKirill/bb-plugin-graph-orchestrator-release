import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vitest/config";
import { directImports } from "./tests/support/direct-imports.ts";

const root = path.dirname(fileURLToPath(import.meta.url));

// A temp directory inside this repository lets git tests that probe non-repo folders walk up into the real .git
// and check out branches or commit owner work (e.g. when a runner sets TMPDIR="$PWD/node_modules/.cache").
const repoRoot = realpathSync(root);
const isInsideRepo = (candidate: string | undefined): boolean => {
  if (!candidate) return false;
  let resolved: string;
  try {
    resolved = realpathSync(candidate);
  } catch {
    resolved = path.resolve(candidate);
  }
  const rel = path.relative(repoRoot, resolved);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};
for (const key of ["TMPDIR", "TEMP", "TMP"] as const) {
  if (isInsideRepo(process.env[key])) {
    delete process.env[key];
  }
}
if (isInsideRepo(tmpdir())) {
  throw new Error("Refusing to run Vitest with os.tmpdir() inside the repository: " + tmpdir());
}

if (process.platform === "win32") {
  // The git on the PATH of Windows is a small program that starts the real one: 31 ms a call instead of 20, 9,000 times.
  const programs = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
  process.env["PATH"] = path.resolve(programs, "../../bin") + path.delimiter + (process.env["PATH"] ?? "");
}

const testsWith = (pattern: RegExp): string[] => readdirSync(path.join(root, "tests"))
  .filter((file) => /\.test\.tsx?$/.test(file) && pattern.test(readFileSync(path.join(root, "tests", file), "utf8")))
  .map((file) => "tests/" + file);

/** They replace modules, the clock or the environment. The next file in the same process would inherit that. */
const ALONE = testsWith(/\bvi\.(?:mock|doMock|hoisted|stubGlobal|stubEnv|useFakeTimers)\(|@vitest-environment|process\.env(?:\.\w+|\[\w+\]) = |delete process\.env/);

/** They read files of the project as text. No import tells that, so `--changed` has to be told: any change may be theirs. */
const READ_THE_PROJECT = testsWith(/__dirname|import\.meta\.dirname|process\.cwd\(\)|(?:readFile|readdir|exists|stat|copyFile)Sync\((?:path\.resolve\()?"(?!\/)|new URL\("\.\./);
const changedForReaders: Plugin = {
  name: "graph-orchestrator:changed-for-readers",
  configureVitest({ vitest }) {
    const find = vitest.vcs.findChangedFiles.bind(vitest.vcs);
    vitest.vcs.findChangedFiles = async (options) => {
      // A short hash of digits alone arrives as a number, and Vitest then silently looks at what is not committed.
      if (typeof (options.changedSince as unknown) === "number") throw new Error("--changed " + String(options.changedSince) + " is read as a number. Write the whole hash of the commit.");
      const changed = await find(options);
      return changed.length === 0 ? changed : [...changed, ...READ_THE_PROJECT.map((file) => path.join(root, file))];
    };
  },
};

export default defineConfig({
  plugins: [directImports(root), changedForReaders],
  resolve: {
    alias: {
      "@": root,
    },
  },
  test: {
    globalSetup: ["@get-bb/plugin-sdk/testing/vitest-global-setup"],
    // What works for every test, and programs that tests start without importing them.
    forceRerunTriggers: ["**/package.json", "**/package-lock.json", "**/vitest.config.ts", "**/tests/support/direct-imports.ts", "**/tests/support/screen-tests.ts", "**/tests/fixtures/**/*.mjs"],
    // A delivery test starts git some eighty times: 0.8 s on macOS, 5.7 s on an idle Windows with 4 cores, and over
    // 15 s there beside the rest of the suite. A test that hangs still fails.
    testTimeout: process.platform === "win32" ? 45_000 : 15_000,
    silent: "passed-only",
    projects: [
      { extends: true, test: { name: "alone", include: ALONE, setupFiles: ["tests/support/screen-tests.ts"] } },
      // A process for every file loaded nearly the same code 160 times. Sharing it takes a quarter off the whole work.
      { extends: true, test: { name: "shared", isolate: false, include: ["tests/*.test.{ts,tsx}"], exclude: ALONE } },
    ],
  },
});
