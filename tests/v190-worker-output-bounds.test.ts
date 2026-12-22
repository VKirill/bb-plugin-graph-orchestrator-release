import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import {
  runStage0DeterministicChecks,
  type Stage0CommandExecutionResult,
} from "@/src/modules/execution-pool";
import { createGitDeliveryService } from "@/src/modules/execution-pool/server";
import { runZeroLeakWorkerOnHost } from "@/src/modules/execution-pool/server/host";
import { DEFAULT_GIT_DELIVERY_SETTINGS } from "@/src/modules/pm-room/server";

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

describe("v1.9.0 bounded worker output", () => {
  it("preserves the real exit code and keeps a short head plus a longer tail for verbose output", async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), "go-v190-output-bounds-"));
    try {
      const script =
        "const chunk='x'.repeat(65536)+'\\n';" +
        "for(let i=0;i<5;i+=1){process.stdout.write(chunk)}" +
        "process.stdout.write('END_MARKER\\n');" +
        "process.exitCode=7";
      const result = await runZeroLeakWorkerOnHost({
        workspaceRoot,
        argv: [process.execPath, "-e", script],
        timeoutMs: 10000,
      });

      expect(result.launched).toBe(true);
      expect(result.exitCode).toBe(7);
      expect(result.timedOut).toBe(false);
      expect(result.stdoutTruncated).toBe(true);
      expect(result.stdoutSnippet.length).toBeLessThan(6000);
      expect(result.stdoutSnippet.startsWith("x".repeat(128))).toBe(true);
      expect(result.stdoutSnippet).toContain("[output truncated:");
      expect(result.stdoutSnippet.endsWith("END_MARKER\n")).toBe(true);
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("never passes a worker killed by a signal", async () => {
    const result = await runZeroLeakWorkerOnHost({
      workspaceRoot: tmpdir(), argv: [process.execPath, "-e", "process.kill(process.pid, 'SIGTERM')"], timeoutMs: 10000,
    });
    expect(result.launched).toBe(true);
    expect(result.exitCode).not.toBe(0);
    expect(result.timedOut).toBe(false);
  });

  it("keeps small stdout complete and exact", async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), "go-v190-output-small-"));
    try {
      const result = await runZeroLeakWorkerOnHost({
        workspaceRoot,
        argv: [process.execPath, "-e", "process.stdout.write('abc123\\n')"],
        timeoutMs: 10000,
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdoutTruncated).toBe(false);
      expect(result.stdoutSnippet).toBe("abc123\n");
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("does not parse a truncated numstat or untracked list as a complete manifest", async () => {
    const result = await runStage0DeterministicChecks({
      workspaceRoot: "/repo/worktree",
      hostId: "host_test",
      workspaceSource: "environment-worktree",
      readPackageJsonRaw: async () => null,
      scanSecrets: async () => ({
        findings: [],
        scanErrors: [],
        scanErrorCount: 0,
        durationMs: 1,
      }),
      runCommand: async ({ argv }) => {
        const cmd = argv.join(" ");
        if (cmd === "git merge-base HEAD main") return commandResult({ stdoutSnippet: "d4e5f67" });
        if (cmd === "git rev-parse --short HEAD") {
          return commandResult({ stdoutSnippet: "abc1234\n" });
        }
        if (cmd === "git diff --numstat HEAD") {
          return commandResult({
            stdoutSnippet: "10\t2\tsrc/only-a-prefix.ts\n[output truncated: 1000 characters omitted]\n",
            stdoutTruncated: true,
          });
        }
        if (cmd === "git ls-files --others --exclude-standard") {
          return commandResult({
            stdoutSnippet: "new-file-prefix.ts\n[output truncated: 1000 characters omitted]\n",
            stdoutTruncated: true,
          });
        }
        if (cmd === "git rev-parse --abbrev-ref HEAD") {
          return commandResult({ stdoutSnippet: "feature/test\n" });
        }
        if (cmd === "git diff --check") {
          return commandResult();
        }
        return commandResult({ exitCode: 1 });
      },
    });

    expect(result.ok).toBe(true);
    expect(result.summary).toContain("Stage-0 output truncation notice");
    expect(result.summary).not.toContain("0 modified or untracked files");
    expect(result.summary).toContain("working-tree numstat");
    expect(result.summary).toContain("untracked file list");
    expect(result.summary).not.toContain("src/only-a-prefix.ts (+10/-2)");
    expect(result.summary).not.toContain("new-file-prefix.ts");
  });

  it.each(["probe", "status"])("handles a truncated delivery %s according to its purpose", async truncated => {
    const commands: string[] = [];
    const pipeline: HandoffPipelineRecord = {
      pipelineId: "pipe_v190_output",
      runId: "run_v190_output",
      projectId: "proj_v190_output",
      environmentId: null,
      workspaceRoot: "/repo/worktree",
      hostId: "host_test",
      parentThreadId: null,
      routeKind: "feature",
      workType: "backend",
      title: "Validate bounded delivery output",
      goal: "Validate bounded delivery output",
      status: "running",
      stage: "merge_judge",
      qualityLoopMode: "blockers-only",
      fixRound: 0,
      maxFixRounds: 1,
      autoEscalateFailures: 1,
      maxParallelWorkers: 1,
      pilotFirstRequired: false,
      allowGreenAutoAdvance: true,
      currentWaveIndex: 0,
      waveTasks: [],
      error: null,
      createdAt: 1,
      updatedAt: 1,
      completedAt: null,
    };
    const service = createGitDeliveryService({
      coreBridgeService: {
        createManagedWorktree: async () => ({ ok: false, environmentId: null, workspacePath: null, hostId: null, branchName: null }),
        cleanupManagedWorktree: async () => ({ ok: true, archivedThreads: 0, deleted: true }),
        listManagedWorktrees: async () => [],
        kvGet: async () => undefined,
        kvSet: async () => undefined,
      },
      hostCaller: {
        runZeroLeakWorker: async ({ argv }) => {
          commands.push(argv.join(" "));
          const cut = truncated === "probe" || argv[1] === "status";
          return {
            launched: true,
            exitCode: 0,
            timedOut: false,
            durationMs: 1,
            exposedEnvKeys: [],
            stdoutSnippet: cut ? "tr[output truncated: 10 characters omitted]ue\n" : "true",
            stderrSnippet: "",
            stdoutTruncated: cut,
          };
        },
      },
      getGitDeliverySettings: () => ({ ...DEFAULT_GIT_DELIVERY_SETTINGS, autoCommit: true, deliveryTarget: "commit-only" }),
    });

    const receipt = await service.deliverAndCleanup({ pipeline, stageThreads: [] });

    if (truncated === "status") {
      expect(receipt.ok).toBe(true);
      expect(commands).toContain("git add -A");
      expect(commands.some(cmd => cmd.startsWith("git commit "))).toBe(true);
      return;
    }
    expect(receipt.ok).toBe(false);
    expect(receipt.error).toContain("output_truncated");
    expect(receipt.summary).not.toContain("workspace is not a git repository");
  });
});
