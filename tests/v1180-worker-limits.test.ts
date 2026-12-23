import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runZeroLeakWorkerOnHost } from "@/src/modules/execution-pool/server/host";

const folders: string[] = [];
const started: number[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const pid of started.splice(0).filter(isAlive)) process.kill(pid, "SIGKILL");
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true, maxRetries: 5 })));
});
const temp = (): string => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "go-worker-")));
  folders.push(folder);
  return folder;
};
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("a command that does not end", () => {
  const startStubbornPair = async () => {
    const root = temp();
    const stubborn = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
    writeFileSync(join(root, "inner.cjs"), stubborn);
    writeFileSync(join(root, "outer.cjs"), stubborn +
      "const inner = require('node:child_process').spawn(process.execPath, ['inner.cjs'], { stdio: 'inherit' });" +
      "require('node:fs').writeFileSync('pids', process.pid + ' ' + inner.pid);");
    const result = await runZeroLeakWorkerOnHost({ workspaceRoot: root, argv: [process.execPath, "outer.cjs"], timeoutMs: 1500 });
    const pids = readFileSync(join(root, "pids"), "utf8").split(" ").map(Number);
    started.push(...pids);
    expect(result).toMatchObject({ timedOut: true, exitCode: null });
    expect(pids).toHaveLength(2);
    return pids;
  };

  it("is ended together with what it started, also when both ignore the request", async () => {
    // Windows lets an account with few rights neither list nor end a tree. The test bench has such an account.
    const mayEndTrees = process.platform !== "win32" || spawnSync("tasklist", { stdio: "ignore", windowsHide: true }).status === 0;
    const pids = await startStubbornPair();
    await expect.poll(() => (mayEndTrees ? pids : pids.slice(0, 1)).filter(isAlive), { timeout: 5000 }).toEqual([]);
  }, 40_000);

  it.skipIf(process.platform === "win32")("is ended itself when Windows denies ending the tree", async () => {
    const denied = temp();
    writeFileSync(join(denied, "taskkill"), "#!/bin/sh\necho 'ERROR: Access denied' >&2\nexit 1\n");
    chmodSync(join(denied, "taskkill"), 0o755);
    vi.stubEnv("PATH", denied + delimiter + (process.env.PATH ?? ""));
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      const [command] = await startStubbornPair();
      await expect.poll(() => isAlive(command), { timeout: 5000 }).toBe(false);
    } finally {
      platform.mockRestore();
    }
  }, 20_000);

  it.skipIf(process.platform === "win32")("takes along a helper that ignores the request while the command itself obeys", async () => {
    const root = temp();
    writeFileSync(join(root, "helper.cjs"), "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);");
    writeFileSync(join(root, "obeys.cjs"), "const helper = require('node:child_process').spawn(process.execPath, ['helper.cjs'], { stdio: 'ignore' });" +
      "require('node:fs').writeFileSync('pids', String(helper.pid)); setInterval(() => {}, 1000);");
    const result = await runZeroLeakWorkerOnHost({ workspaceRoot: root, argv: [process.execPath, "obeys.cjs"], timeoutMs: 1500 });
    expect(result.timedOut).toBe(true);
    const helper = Number(readFileSync(join(root, "pids"), "utf8"));
    await expect.poll(() => isAlive(helper), { timeout: 2000 }).toBe(false);
  }, 20_000);
});

describe("the search for keys in a line longer than the memory it may use", () => {
  // Put together here, so that the search of this repository does not find it.
  const key = "AKIA" + "ABCDEFGHIJKLMNOP";
  const line = "x ".repeat(700_000) + key + " y".repeat(900_000);

  it.each(["untracked-files", "added-diff-lines"] as const)("finds the key and its line: %s", async (secretScanMode) => {
    const root = temp();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
    git("init", "-q");
    writeFileSync(join(root, "bundle.js"), "first\n" + line + "\n" + key + "\n");
    if (secretScanMode === "added-diff-lines") git("add", "bundle.js");
    const argv = secretScanMode === "added-diff-lines" ? ["git", "diff", "--cached"] : ["git", "ls-files", "--others", "--exclude-standard", "-z"];
    const { secretScan } = await runZeroLeakWorkerOnHost({ workspaceRoot: root, argv, secretScanMode, timeoutMs: 30_000 });
    expect(secretScan).toMatchObject({ scanErrorCount: 0 });
    expect(secretScan?.findings.map(({ file, line: number }) => file + ":" + String(number))).toEqual(["bundle.js:2", "bundle.js:3"]);
  });
});
