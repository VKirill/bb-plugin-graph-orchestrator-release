import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checksOf } from "@/tests/fixtures/project-checks";
import {
  runStage0DeterministicChecks,
  type Stage0CommandExecutionResult,
} from "@/src/modules/execution-pool";
import { createExecutionHostClientRepo } from "@/src/modules/execution-pool/server";
import { runZeroLeakWorkerOnHost } from "@/src/modules/execution-pool/server/host";

function git(cwd: string, args: readonly string[]): void {
  execFileSync("git", [...args], { cwd, stdio: "pipe" });
}

function commandResult(overrides: Partial<Stage0CommandExecutionResult> = {}): Stage0CommandExecutionResult {
  return {
    exitCode: 0,
    timedOut: false,
    durationMs: 10,
    stdoutSnippet: "",
    stderrSnippet: "",
    ...overrides,
  };
}

describe("v1.9.0 Stage-0 full secret scan", () => {
  it("keeps raw diff output on the host and scans ++ content even with binary attributes", async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), "go-v190-secret-rpc-"));
    const dataDir = mkdtempSync(join(tmpdir(), "go-v190-secret-rpc-data-"));
    const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir });
    try {
      git(workspaceRoot, ["init", "-q"]);
      const marker = "AKIA" + "ABCDEFGHIJKLMNOP";
      writeFileSync(join(workspaceRoot, "sample.txt"), "++ " + marker + "\n++" + marker + "\n" + marker + "\n");
      git(workspaceRoot, ["add", "sample.txt"]);
      const rpc = await runZeroLeakWorkerOnHost({
        workspaceRoot, argv: ["git", "diff", "--cached"], secretScanMode: "added-diff-lines", timeoutMs: 10000,
      });
      expect(rpc.stdoutSnippet).toBe("");
      expect(rpc.stderrSnippet).toBe("");
      expect(JSON.stringify(rpc)).not.toContain(marker);
      writeFileSync(join(workspaceRoot, ".gitattributes"), "*.txt binary\n");
      const caller = createExecutionHostClientRepo(host.bb, { allowLocalHostFallback: true });
      const scan = await caller.scanAddedSecrets(
        { workspaceRoot, target: "worktree", hasHead: false, timeoutMs: 10000 },
        { hostId: "local", timeoutMs: 15000 },
      );
      expect(scan.findings).toEqual([1, 2, 3].map(line => ({ file: "sample.txt", line, rule: "AWS access key" })));
    } finally {
      await host.harness.lifecycle.dispose();
      rmSync(workspaceRoot, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it.each(["feature", "fix"] as const)("rejects a non-repository for %s", async routeKind => {
    const result = await runStage0DeterministicChecks({
      routeKind, workspaceRoot: "/invented", hostId: "invented", workspaceSource: "environment-worktree",
      runCommand: async () => commandResult({ exitCode: 128, stderrSnippet: "not a git repository" }),
    });
    expect(result.ok).toBe(false);
  });

  it("scans a larger-than-buffer diff and untracked text files without returning secret text", async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), "go-v190-secret-scan-"));
    const dataDir = mkdtempSync(join(tmpdir(), "go-v190-secret-scan-bb-"));
    const diffSecret = "AKIA" + "ABCDEFGHIJKLMNOP";
    const untrackedSecret = "ghp_abcdefghijklmnopqrstuvwx";
    try {
      git(workspaceRoot, ["init", "-q", "-b", "main"]);
      git(workspaceRoot, ["config", "user.email", "stage0-tests@example.invalid"]);
      git(workspaceRoot, ["config", "user.name", "Stage0 Tests"]);
      writeFileSync(join(workspaceRoot, ".gitignore"), "ignored.txt\n");
      writeFileSync(join(workspaceRoot, "large.txt"), "base\n");
      git(workspaceRoot, ["add", "."]);
      git(workspaceRoot, ["commit", "-q", "-m", "initial fixture"]);

      const fillerLines: string[] = [];
      for (let index = 0; index < 5000; index += 1) {
        fillerLines.push("harmless filler line " + String(index) + " " + "x".repeat(48));
      }
      fillerLines.push("token = " + diffSecret);
      writeFileSync(join(workspaceRoot, "large.txt"), fillerLines.join("\n") + "\n");
      writeFileSync(join(workspaceRoot, "untracked.txt"), "first line\ntoken = " + untrackedSecret + "\n");
      writeFileSync(join(workspaceRoot, "ignored.txt"), "token = " + untrackedSecret + "\n");
      mkdirSync(join(workspaceRoot, "nested"), { recursive: true });
      writeFileSync(join(workspaceRoot, "nested", "binary.bin"), Buffer.from([0, 1, 2, 0, 65, 66]));

      writeFileSync(join(workspaceRoot, "powershell.txt"), "\uFEFFfirst\r\ntoken = " + diffSecret, "utf16le");
      writeFileSync(join(workspaceRoot, "payload.bin"), Buffer.from("\0\u0001\0token = " + untrackedSecret));

      const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir });
      try {
        const caller = createExecutionHostClientRepo(host.bb, { allowLocalHostFallback: true });
        const result = await caller.scanAddedSecrets(
          { workspaceRoot, target: "worktree", hasHead: true, timeoutMs: 30000 },
          { hostId: "local", timeoutMs: 35000 },
        );

        expect(result.scanErrorCount).toBe(0);
        expect(result.scanErrors).toEqual([]);
        expect(result.scannedUntrackedFiles).toBe(4);
        expect(result.findings).toEqual(expect.arrayContaining([
          expect.objectContaining({ file: "powershell.txt", line: 2, rule: "AWS access key" }),
          expect.objectContaining({ file: "payload.bin", line: 1, rule: "GitHub token" }),
          expect.objectContaining({ file: "large.txt", line: 5001, rule: "AWS access key" }),
          expect.objectContaining({ file: "untracked.txt", line: 2, rule: "GitHub token" }),
        ]));
        expect(result.findings.some((finding) => finding.file === "ignored.txt")).toBe(false);
        const serialized = JSON.stringify(result);
        expect(serialized).not.toContain(diffSecret);
        expect(serialized).not.toContain(untrackedSecret);
      } finally {
        await host.harness.lifecycle.dispose();
      }
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("scans staged additions in an unborn repository", async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), "go-v190-secret-unborn-"));
    const dataDir = mkdtempSync(join(tmpdir(), "go-v190-secret-unborn-bb-"));
    const secret = "AKIA" + "ABCDEFGHIJKLMNOP";
    try {
      git(workspaceRoot, ["init", "-q", "-b", "main"]);
      writeFileSync(join(workspaceRoot, "new file.txt"), "token = " + secret + "\n");
      git(workspaceRoot, ["add", "new file.txt"]);

      const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir });
      try {
        const caller = createExecutionHostClientRepo(host.bb, { allowLocalHostFallback: true });
        const result = await caller.scanAddedSecrets(
          { workspaceRoot, target: "worktree", hasHead: false, timeoutMs: 10000 },
          { hostId: "local", timeoutMs: 15000 },
        );

        expect(result.scanErrorCount).toBe(0);
        expect(result.findings).toEqual([
          { file: "new file.txt", line: 1, rule: "AWS access key" },
        ]);
      } finally {
        await host.harness.lifecycle.dispose();
      }
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it.each(["error", "timeout", "missing base"])("blocks incomplete committed scans on %s", async kind => {
    const result = await runStage0DeterministicChecks({
      workspaceRoot: "/invented", hostId: "host_test", workspaceSource: "environment-worktree",
      scanSecrets: async () => ({ findings: [], scanErrors: [] }),
      runCommand: async ({ argv }) => {
        if (argv.join(" ") === "git rev-parse --short HEAD") {
          if (kind === "error") throw new Error("transport failure");
          if (kind === "timeout") return commandResult({ timedOut: true, exitCode: null });
          return commandResult({ stdoutSnippet: "abc1234" });
        }
        if (argv.includes("merge-base") || argv.includes("HEAD~1")) return commandResult({ exitCode: 128 });
        return commandResult();
      },
    });
    expect(result.ok).toBe(false);
    expect(result.blockers?.join(" ")).toMatch(/secret scan/i);
  });

  it("turns host scan findings into file/line/rule blockers without secret text", async () => {
    const secret = "AKIA" + "ABCDEFGHIJKLMNOP";
    const result = await runStage0DeterministicChecks({
      workspaceRoot: "/repo/worktree",
      hostId: "host_test",
      workspaceSource: "environment-worktree",
      findChecks: async () => checksOf(null),
      scanSecrets: async () => ({
        findings: [{ file: "src/config.ts", line: 17, rule: "AWS access key" }],
        scanErrors: [],
        scanErrorCount: 0,
        durationMs: 5,
      }),
      runCommand: async ({ argv }) => {
        if (argv.join(" ") === "git rev-parse --short HEAD") {
          return commandResult({ stdoutSnippet: "abc1234\n" });
        }
        return commandResult();
      },
    });

    expect(result.ok).toBe(false);
    expect(result.blockers).toEqual(["Potential secret leak in src/config.ts:17 (AWS access key)"]);
    expect(result.summary).toContain("potential secret detected");
    expect(result.summary).not.toContain(secret);
    expect(result.summary).toContain("STAGE0 check=host-secret-scan");
  });

  it.each(["", "dirty.txt"])("scans committed additions with untracked output %j", async (untracked) => {
    const scanTargets: Array<{ target: string; commitRange?: string }> = [];
    const result = await runStage0DeterministicChecks({
      workspaceRoot: "/repo/worktree",
      hostId: "host_test",
      workspaceSource: "environment-worktree",
      findChecks: async () => checksOf(null),
      scanSecrets: async (input) => {
        scanTargets.push({
          target: input.target,
          ...(input.commitRange === undefined ? {} : { commitRange: input.commitRange }),
        });
        if (input.target === "commit-range") {
          return {
            findings: [{ file: "src/committed.ts", line: 9, rule: "AWS access key" }],
            scanErrors: [],
            scanErrorCount: 0,
            durationMs: 3,
          };
        }
        return { findings: [], scanErrors: [], scanErrorCount: 0, durationMs: 2 };
      },
      runCommand: async ({ argv }) => {
        const cmd = argv.join(" ");
        if (cmd === "git rev-parse --short HEAD") {
          return commandResult({ stdoutSnippet: "abc1234\n" });
        }
        if (cmd === "git rev-parse --abbrev-ref HEAD") {
          return commandResult({ stdoutSnippet: "feature/committed-scan\n" });
        }
        if (cmd.startsWith("git ls-files")) {
          return commandResult({ stdoutSnippet: untracked });
        }
        if (cmd === "git merge-base HEAD main") {
          return commandResult({ stdoutSnippet: "def5678\n" });
        }
        if (cmd === "git diff --numstat def5678..abc1234") {
          return commandResult({ stdoutSnippet: "4\t0\tsrc/committed.ts\n" });
        }
        return commandResult();
      },
    });

    expect(result.ok).toBe(false);
    expect(scanTargets).toEqual([
      { target: "worktree" },
      { target: "commit-range", commitRange: "def5678..abc1234" },
    ]);
    expect(result.blockers).toEqual(["Potential secret leak in src/committed.ts:9 (AWS access key)"]);
    expect(result.summary).toContain("host-branch-secret-scan");
  });

  it("turns any unscanned input into a blocker instead of a clean pass", async () => {
    const result = await runStage0DeterministicChecks({
      workspaceRoot: "/repo/worktree",
      hostId: "host_test",
      workspaceSource: "environment-worktree",
      findChecks: async () => checksOf(null),
      scanSecrets: async () => ({
        findings: [],
        scanErrors: ["git diff --unified=0 --no-color HEAD timed out; the secret scan is incomplete"],
        scanErrorCount: 1,
        durationMs: 5,
      }),
      runCommand: async ({ argv }) => {
        if (argv.join(" ") === "git rev-parse --short HEAD") {
          return commandResult({ stdoutSnippet: "abc1234\n" });
        }
        return commandResult();
      },
    });

    expect(result.ok).toBe(false);
    expect(result.blockers?.[0]).toContain("Stage-0 secret scan incomplete");
    expect(result.blockers?.[0]).toContain("secret scan is incomplete");
    expect(result.summary).toContain("some added lines or untracked files were not checked");
  });
});
