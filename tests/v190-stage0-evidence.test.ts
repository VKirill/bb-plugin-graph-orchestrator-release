import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { mkdtempSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checksOf } from "@/tests/fixtures/project-checks";
import registerPluginServer from "@/server";
import { runZeroLeakWorkerHostInputSchema } from "@/src/contracts/execution-schemas";
import {
  runStage0DeterministicChecks,
  type Stage0CommandExecutionResult,
  type Stage0RunCommandInput,
} from "@/src/modules/execution-pool";
import { runZeroLeakWorkerOnHost } from "@/src/modules/execution-pool/server/host";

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

function packageJsonWithScripts(scripts: Record<string, string>): string {
  return JSON.stringify({ scripts });
}

describe("v1.9.0 Stage-0 workspace evidence and timeout reruns", () => {
  it("places machine-readable exit-code evidence before the manifest for passing checks", async () => {
    const result = await runStage0DeterministicChecks({
      workspaceRoot: "/repo/worktree",
      hostId: "host_test",
      workspaceSource: "environment-worktree",
      findChecks: async () => checksOf(packageJsonWithScripts({
        typecheck: "tsc --noEmit",
        test: "vitest run",
      })),
      runCommand: async ({ argv }) => {
        const cmd = argv.join(" ");
        if (cmd === "git merge-base HEAD main") return commandResult({ stdoutSnippet: "d4e5f67" });
        if (cmd === "git rev-parse --short HEAD") {
          return commandResult({ stdoutSnippet: "abc1234\n" });
        }
        if (cmd === "git diff --numstat HEAD") {
          return commandResult({ stdoutSnippet: "2\t1\tsrc/example.ts\n" });
        }
        return commandResult();
      },
    });

    expect(result.ok).toBe(true);
    expect(result.summary.startsWith("STAGE0 cwd=/repo/worktree commit=abc1234 source=environment-worktree\n")).toBe(true);
    expect(result.summary).toContain("STAGE0 check=git-diff-check cmd=git diff --check exit=0 durationMs=10");
    expect(result.summary).toContain("STAGE0 check=typecheck cmd=npm run typecheck exit=0 durationMs=10");
    expect(result.summary).toContain("STAGE0 check=test cmd=npm test exit=0 durationMs=10");
    expect(result.summary.indexOf("STAGE0 cwd=")).toBe(0);
    expect(result.summary.indexOf("Stage-0 Zero-Leak host check passed")).toBeGreaterThan(0);
  });

  it("reports a killed command as timeout and reruns it once with at least double the limit", async () => {
    const npmTestCalls: Stage0RunCommandInput[] = [];
    let testCallCount = 0;
    const result = await runStage0DeterministicChecks({
      workspaceRoot: "/repo/worktree",
      hostId: "host_test",
      workspaceSource: "environment-worktree",
      findChecks: async () => checksOf(packageJsonWithScripts({ test: "vitest run" })),
      runCommand: async (input) => {
        const cmd = input.argv.join(" ");
        if (cmd === "git merge-base HEAD main") return commandResult({ stdoutSnippet: "d4e5f67" });
        if (cmd === "git rev-parse --short HEAD") {
          return commandResult({ stdoutSnippet: "abc1234\n" });
        }
        if (cmd === "npm test") {
          npmTestCalls.push({
            argv: [...input.argv],
            timeoutMs: input.timeoutMs,
          });
          testCallCount += 1;
          if (testCallCount === 1) {
            return commandResult({ exitCode: null, timedOut: true, durationMs: 60000 });
          }
          return commandResult({ durationMs: 42 });
        }
        return commandResult();
      },
    });

    expect(result.ok).toBe(true);
    expect(npmTestCalls.map((call) => call.timeoutMs)).toEqual([60000, 300000]);
    expect(result.summary).toContain("STAGE0 check=test cmd=npm test exit=timeout durationMs=60000 rerun=0");
  });

  it("treats two timeouts as timeout evidence rather than a test failure", async () => {
    const result = await runStage0DeterministicChecks({
      workspaceRoot: "/repo/worktree",
      hostId: "host_test",
      workspaceSource: "environment-worktree",
      findChecks: async () => checksOf(packageJsonWithScripts({ test: "vitest run" })),
      runCommand: async ({ argv }) => {
        const cmd = argv.join(" ");
        if (cmd === "npm test") {
          return commandResult({ exitCode: null, timedOut: true, durationMs: 60000 });
        }
        return commandResult();
      },
    });

    expect(result.ok).toBe(false);
    expect(result.summary).toContain("STAGE0 check=test cmd=npm test exit=timeout durationMs=60000 rerun=timeout");
    expect(result.blockers?.[0]).toContain("timed out");
    expect(result.blockers?.[0]).toContain("rather than a test failure");
    expect(result.blockers?.[0]).not.toContain("failed (exit");
  });

  it("treats a failing rerun as the check failure", async () => {
    let testCallCount = 0;
    const result = await runStage0DeterministicChecks({
      workspaceRoot: "/repo/worktree",
      hostId: "host_test",
      workspaceSource: "environment-worktree",
      findChecks: async () => checksOf(packageJsonWithScripts({ test: "vitest run" })),
      runCommand: async ({ argv }) => {
        const cmd = argv.join(" ");
        if (cmd === "npm test") {
          testCallCount += 1;
          if (testCallCount === 1) {
            return commandResult({ exitCode: null, timedOut: true, durationMs: 60000 });
          }
          return commandResult({ exitCode: 1, stderrSnippet: "assertion failed" });
        }
        return commandResult();
      },
    });

    expect(result.ok).toBe(false);
    expect(result.summary).toContain("STAGE0 check=test cmd=npm test exit=timeout durationMs=60000 rerun=1");
    expect(result.blockers?.[0]).toContain("failed (exit 1)");
  });

  it("says when the cwd falls back to the pipeline workspace root", async () => {
    const result = await runStage0DeterministicChecks({
      workspaceRoot: "/legacy/pipeline-root",
      hostId: "host_test",
      workspaceSource: "pipeline-workspace-fallback",
      findChecks: async () => checksOf(null),
      runCommand: async ({ argv }) => {
        if (argv.join(" ") === "git rev-parse --short HEAD") {
          return commandResult({ stdoutSnippet: "def5678\n" });
        }
        return commandResult();
      },
    });

    expect(result.summary).toContain(
      "STAGE0 cwd=/legacy/pipeline-root commit=def5678 source=pipeline-workspace-fallback",
    );
  });

  it("accepts the 180000ms input bound needed for a doubled build-check rerun", () => {
    const parsed = runZeroLeakWorkerHostInputSchema.parse({
      workspaceRoot: "/repo/worktree",
      argv: ["npm", "run", "build"],
      timeoutMs: 180000,
    });

    expect(parsed.timeoutMs).toBe(180000);
  });

  it("classifies an execFile timeout kill as timeout but not an external abort", async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), "go-v190-host-timeout-"));
    try {
      const timed = await runZeroLeakWorkerOnHost({
        workspaceRoot,
        argv: [process.execPath, "-e", "setTimeout(() => {}, 5000)"],
        timeoutMs: 150,
      });
      expect(timed).toMatchObject({ launched: true, exitCode: null, timedOut: true });

      const controller = new AbortController();
      const abortedPromise = runZeroLeakWorkerOnHost(
        {
          workspaceRoot,
          argv: [process.execPath, "-e", "setTimeout(() => {}, 5000)"],
          timeoutMs: 5000,
        },
        { signal: controller.signal },
      );
      setTimeout(() => controller.abort(), 50);
      const aborted = await abortedPromise;
      expect(aborted.timedOut).toBe(false);
    } finally {
      // Windows keeps the folder locked until the aborted process has fully exited. Only the
      // asynchronous rm waits for that: rmSync ignores maxRetries there and fails at once with EPERM.
      await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });

  it("runs Stage-0 in the pipeline environment worktree instead of the shared checkout", async () => {
    const { createRunStage0Service } = await import("@/src/modules/execution-pool/server");
    const hostCalls: Array<{ workspaceRoot: string; argv: string[]; timeoutMs: number }> = [];
    const stage0 = createRunStage0Service({
      executionHost: {
        inspectProjectChecks: async () => ({
          isUnderGit: true,
          hasCommits: true,
          isMainBranchOnServer: false,
          ...checksOf(packageJsonWithScripts({ typecheck: "tsc --noEmit" })),
        }),
        runZeroLeakWorker: async (workerInput) => {
          hostCalls.push({
            workspaceRoot: workerInput.workspaceRoot,
            argv: [...workerInput.argv],
            timeoutMs: workerInput.timeoutMs ?? 0,
          });
          const cmd = workerInput.argv.join(" ");
          const base = {
            launched: true,
            timedOut: false,
            durationMs: 1,
            exposedEnvKeys: [],
            stdoutSnippet: "",
            stderrSnippet: "",
          };
          if (cmd === "git merge-base HEAD main") return { ...base, exitCode: 0, stdoutSnippet: "d4e5f67" };
          if (cmd === "git rev-parse --short HEAD") return { ...base, exitCode: 0, stdoutSnippet: "abc1234\n" };
          if (cmd === "git rev-parse --abbrev-ref HEAD") return { ...base, exitCode: 0, stdoutSnippet: "handoff/test-branch\n" };
          if (cmd === "git diff --numstat HEAD") return { ...base, exitCode: 0, stdoutSnippet: "3\t1\tsrc/example.ts\n" };
          return { ...base, exitCode: 0 };
        },
        scanAddedSecrets: async () => ({
          ok: true,
          findings: [],
          findingCount: 0,
          findingsTruncated: false,
          scanErrors: [],
          scanErrorCount: 0,
          scanErrorsTruncated: false,
          scannedUntrackedFiles: 0,
          timedOut: false,
          durationMs: 1,
        }),
        writeReviewChange: async () => ({ ok: true, change: null, error: null }),
        restoreReviewedFiles: async () => ({ ok: true, files: [], error: null, savedAs: null }),
        checkArchitecture: async () => ({
          state: "none",
          problem: null,
          count: 0,
          countBefore: null,
          added: [],
          addedCount: 0,
          emptyAreas: [],
          uncoveredFiles: 0,
        }),
      },
      openStartingCode: () => ({ commit: null, run: async () => null, close: async () => undefined }),
      resolveEnvironmentWorkspace: async () => ({
        projectId: "proj_v190",
        workspacePath: "/pipeline-worktree",
        hostId: "host_test",
      }),
      resolveHostOfFolder: async () => "host_test",
    });

    const result = await stage0.execute({
      run: {
        pipelineId: "run_v190_stage0_workspace",
        runId: "run_v190_stage0_workspace",
        projectId: "proj_v190",
        routeKind: "fix",
        title: "Verify Stage-0 workspace evidence",
        parentThreadId: null,
        environmentId: "env_pipeline_worktree",
        workspaceRoot: "/shared-checkout",
        hostId: "host_test",
        fixRound: 0,
        runWorkspace: null,
        reviewChange: null,
      },
      stageKey: "stage0:r0",
    });

    expect(hostCalls.length).toBeGreaterThan(0);
    expect(hostCalls.every((call) => call.workspaceRoot === "/pipeline-worktree")).toBe(true);
    expect(hostCalls.some((call) => call.workspaceRoot === "/shared-checkout")).toBe(false);
    expect(result.ok).toBe(true);
    expect(result.summary).toContain("STAGE0 cwd=/pipeline-worktree commit=abc1234 source=environment-worktree");
    expect(result.summary).toContain("STAGE0 check=typecheck cmd=npm run typecheck exit=0");
  });
});
