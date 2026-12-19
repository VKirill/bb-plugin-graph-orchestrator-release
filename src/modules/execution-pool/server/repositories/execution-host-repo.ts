import { execFile } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import {
  probeWorkerProcessHostInputSchema,
  probeWorkerProcessHostOutputSchema,
  runZeroLeakWorkerHostInputSchema,
  runZeroLeakWorkerHostOutputSchema,
  type ProbeWorkerProcessHostCallInput,
  type ProbeWorkerProcessHostOutput,
  type RunZeroLeakWorkerHostCallInput,
  type RunZeroLeakWorkerHostOutput,
} from "@/src/contracts/execution-schemas";
import { projectZeroLeakEnv } from "@/src/modules/execution-pool";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";

const OUTPUT_SNIPPET_LIMIT = 2000;
const PROCESS_MAX_BUFFER_BYTES = 256 * 1024;

export interface ExecutionHostRepoOptions {
  logger?: StructuredLogger;
  signal?: AbortSignal;
}

interface CapturedWorkerExecution {
  error: (Error & {
    code?: string | number | null;
    killed?: boolean;
    signal?: NodeJS.Signals | null;
  }) | null;
  stdout: string;
  stderr: string;
  synchronousFailure: boolean;
}

function canonicalizeWorkspaceRoot(workspaceRoot: string): string | null {
  try {
    const canonicalRoot = realpathSync.native(workspaceRoot);
    if (!statSync(canonicalRoot).isDirectory()) {
      return null;
    }
    return canonicalRoot;
  } catch {
    return null;
  }
}

function outputText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (Buffer.isBuffer(value)) {
    return value.toString("utf8");
  }
  if (value === null || value === undefined) {
    return "";
  }
  return String(value);
}

function captureWorkerExecution(
  command: string,
  args: readonly string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<CapturedWorkerExecution> {
  return new Promise((resolve) => {
    try {
      execFile(
        command,
        [...args],
        {
          cwd,
          env,
          timeout: timeoutMs,
          maxBuffer: PROCESS_MAX_BUFFER_BYTES,
          shell: false,
          windowsHide: true,
          signal,
        },
        (error, stdout, stderr) => {
          resolve({
            error,
            stdout: outputText(stdout),
            stderr: outputText(stderr),
            synchronousFailure: false,
          });
        },
      );
    } catch (error) {
      resolve({
        error: error instanceof Error ? error : new Error(String(error)),
        stdout: "",
        stderr: "",
        synchronousFailure: true,
      });
    }
  });
}

function snipOutput(output: string): string {
  return output.slice(0, OUTPUT_SNIPPET_LIMIT);
}

function errorIsTimeout(error: NonNullable<CapturedWorkerExecution["error"]>): boolean {
  return (
    error.killed === true ||
    error.code === "ETIMEDOUT" ||
    error.code === "ABORT_ERR" ||
    error.name === "AbortError"
  );
}

function errorIsSpawnFailure(
  capture: CapturedWorkerExecution,
  error: NonNullable<CapturedWorkerExecution["error"]>,
): boolean {
  return (
    capture.synchronousFailure ||
    error.code === "ENOENT" ||
    error.code === "EACCES" ||
    error.code === "EPERM"
  );
}

function spawnFailureStderr(
  capture: CapturedWorkerExecution,
  error: NonNullable<CapturedWorkerExecution["error"]>,
): string {
  if (capture.stderr.length === 0) {
    return error.message;
  }
  if (capture.stderr.includes(error.message)) {
    return capture.stderr;
  }
  return capture.stderr + "\n" + error.message;
}

export async function runZeroLeakWorkerOnHost(
  input: RunZeroLeakWorkerHostCallInput,
  options?: ExecutionHostRepoOptions,
): Promise<RunZeroLeakWorkerHostOutput> {
  const logger = options?.logger ?? createLogger("ExecutionHostRepo");
  const parsed = runZeroLeakWorkerHostInputSchema.parse(input);
  const canonicalRoot = canonicalizeWorkspaceRoot(parsed.workspaceRoot);
  if (canonicalRoot === null) {
    logger.warn("runZeroLeakWorker", "Refused Zero-Leak worker run outside a valid workspace root", {
      reasonCode: "scope_violation",
    });
    throw new Error("Rejected Zero-Leak worker run outside a valid workspace root.");
  }

  const projected = projectZeroLeakEnv(process.env, parsed.extraSafeEnv);
  const startedAt = Date.now();
  const capture = await captureWorkerExecution(
    parsed.argv[0] as string,
    parsed.argv.slice(1),
    canonicalRoot,
    projected.env,
    parsed.timeoutMs,
    options?.signal,
  );
  const durationMs = Math.max(0, Date.now() - startedAt);
  const stdoutSnippet = snipOutput(capture.stdout);

  let launched: boolean;
  let exitCode: number | null;
  let timedOut: boolean;
  let stderrSnippet: string;

  if (capture.error === null) {
    launched = true;
    exitCode = 0;
    timedOut = false;
    stderrSnippet = snipOutput(capture.stderr);
  } else if (errorIsTimeout(capture.error)) {
    launched = true;
    exitCode = null;
    timedOut = true;
    stderrSnippet = snipOutput(capture.stderr);
  } else if (errorIsSpawnFailure(capture, capture.error)) {
    launched = false;
    exitCode = null;
    timedOut = false;
    stderrSnippet = snipOutput(spawnFailureStderr(capture, capture.error));
  } else if (typeof capture.error.code === "number") {
    launched = true;
    exitCode = capture.error.code;
    timedOut = false;
    stderrSnippet = snipOutput(capture.stderr);
  } else {
    launched = true;
    exitCode = null;
    timedOut = false;
    stderrSnippet = snipOutput(capture.stderr);
  }

  logger.debug("runZeroLeakWorker", "Zero-Leak worker execution finished", {
    launched,
    exitCode,
    timedOut,
    durationMs,
    exposedEnvKeyCount: projected.exposedKeys.length,
  });

  return runZeroLeakWorkerHostOutputSchema.parse({
    launched,
    exitCode,
    timedOut,
    durationMs,
    exposedEnvKeys: projected.exposedKeys,
    stdoutSnippet,
    stderrSnippet,
  });
}

export function probeWorkerProcessOnHost(
  input: ProbeWorkerProcessHostCallInput,
  options?: { logger?: StructuredLogger },
): ProbeWorkerProcessHostOutput {
  const logger = options?.logger ?? createLogger("ExecutionHostRepo");
  const parsed = probeWorkerProcessHostInputSchema.parse(input);
  try {
    process.kill(parsed.pid, 0);
    return probeWorkerProcessHostOutputSchema.parse({ pid: parsed.pid, alive: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM") {
      return probeWorkerProcessHostOutputSchema.parse({ pid: parsed.pid, alive: true });
    }
    if (code !== "ESRCH") {
      logger.warn("probeWorkerProcess", "Worker process probe failed with an unexpected error", {
        code: code ?? "unknown",
      });
    }
    return probeWorkerProcessHostOutputSchema.parse({ pid: parsed.pid, alive: false });
  }
}
