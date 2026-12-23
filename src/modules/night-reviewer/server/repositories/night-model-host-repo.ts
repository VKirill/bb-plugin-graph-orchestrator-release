import { spawn } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, win32 as win32Path } from "node:path";
import {
  probeNightReviewModelHostInputSchema,
  probeNightReviewModelHostOutputSchema,
  runNightReviewModelHostInputSchema,
  runNightReviewModelHostOutputSchema,
  type NightReviewModelErrorCode,
  type ProbeNightReviewModelHostCallInput,
  type ProbeNightReviewModelHostOutput,
  type RunNightReviewModelHostCallInput,
  type RunNightReviewModelHostOutput,
} from "@/src/contracts/host";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { excerptForOutside } from "@/src/shared/redaction";

const OUTPUT_CAPTURE_LIMIT_BYTES = 512 * 1024;
const SIGKILL_ESCALATION_MS = 150;
const KILL_SETTLE_GRACE_MS = 150;
const MESSAGE_LIMIT = 500;
const PROBE_SYSTEM_PROMPT = "You are a CLI authentication probe. Return exactly {\"ok\":true} and nothing else.";
/**
 * All that Claude Code needs of the machine's environment, in capitals: Windows does not tell cases apart, and proxies
 * are named in either. A name that is not here does not reach the model's process, because nobody can list every name
 * that may hold a secret (`DATABASE_URL`, `PGPASSFILE`).
 */
const NEEDED_ENV_NAMES: ReadonlySet<string> = new Set([
  // Finding programs and folders
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TMP", "TEMP",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
  // The same on Windows, where a process without SYSTEMROOT does not even start
  "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "PATHEXT", "OS", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS",
  "USERPROFILE", "USERNAME", "USERDOMAIN", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "ALLUSERSPROFILE",
  "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "COMMONPROGRAMFILES",
  // Language and time
  "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "TZ",
  // The way to the network
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
  // Which account and region Claude Code uses through Bedrock or Vertex; the keys themselves were never passed on
  "AWS_PROFILE", "AWS_REGION", "AWS_DEFAULT_REGION", "AWS_CONFIG_FILE", "CLOUD_ML_REGION",
]);
/** The settings and the sign-in of Claude Code itself. */
const CLAUDE_ENV_PREFIXES = ["ANTHROPIC_", "CLAUDE_"];

export interface NightModelExecutable {
  command: string;
  argsPrefix?: readonly string[];
}

export interface NightModelHostRepoOptions {
  logger?: StructuredLogger;
  executable?: NightModelExecutable;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

interface CapturedNightModelProcess {
  spawnError: (Error & { code?: string | number | null }) | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  outputTruncated: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function shouldCopyEnvKey(key: string): boolean {
  return NEEDED_ENV_NAMES.has(key.toUpperCase()) || CLAUDE_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

export function projectNightReviewModelEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "string" && shouldCopyEnvKey(key)) {
      env[key] = value;
    }
  }
  return env;
}

function windowsFileIsNativeBinary(filePath: string): boolean {
  if (filePath.toLowerCase().endsWith(".exe")) {
    return true;
  }
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const bytes = Buffer.alloc(2);
    const read = readSync(fd, bytes, 0, 2, 0);
    return read === 2 && bytes[0] === 0x4d && bytes[1] === 0x5a;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        void 0;
      }
    }
  }
}

function executableIsUsable(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(filePath).isFile()) {
      return false;
    }
    if (platform !== "win32") {
      accessSync(filePath, fsConstants.X_OK);
      return true;
    }
    const lowerPath = filePath.toLowerCase();
    if (lowerPath.endsWith(".cmd") || lowerPath.endsWith(".bat")) {
      return true;
    }
    return windowsFileIsNativeBinary(filePath);
  } catch {
    return false;
  }
}

function resolveClaudeCmdShimExecutable(cmdPath: string): string | null {
  try {
    if (statSync(cmdPath).size > 64 * 1024) {
      return null;
    }
    const content = readFileSync(cmdPath, "utf8");
    const match = /"([^"\r\n]*claude\.exe)"/i.exec(content);
    if (match === null) {
      return null;
    }
    const shimDirectory = win32Path.dirname(cmdPath);
    let target = match[1].replace(/%~dp0|%dp0%/gi, shimDirectory + "\\");
    if (!win32Path.isAbsolute(target)) {
      target = win32Path.resolve(shimDirectory, target);
    }
    const normalized = win32Path.normalize(target);
    return executableIsUsable(normalized, "win32") ? normalized : null;
  } catch {
    return null;
  }
}

function resolveCommandOnPath(
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | null {
  const pathValue = env.PATH ?? env.Path ?? env.path;
  if (typeof pathValue !== "string" || pathValue.length === 0) {
    return null;
  }
  for (const directory of pathValue.split(delimiter)) {
    if (directory.length === 0 || !isAbsolute(directory)) {
      continue;
    }
    const candidate = join(directory, command);
    if (executableIsUsable(candidate, platform)) {
      return candidate;
    }
  }
  return null;
}

export function resolveNightReviewClaudeExecutable(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const commandNames = platform === "win32"
    ? ["claude.exe", "claude.cmd", "claude"]
    : ["claude"];
  for (const commandName of commandNames) {
    const resolved = resolveCommandOnPath(commandName, env, platform);
    if (resolved === null) {
      continue;
    }
    if (platform === "win32" && resolved.toLowerCase().endsWith(".cmd")) {
      const unwrapped = resolveClaudeCmdShimExecutable(resolved);
      if (unwrapped !== null) {
        return unwrapped;
      }
      continue;
    }
    return resolved;
  }
  return null;
}

function commandIncludesPath(command: string): boolean {
  return isAbsolute(command) || command.includes("/") || command.includes("\\");
}

function resolveExecutableSpec(
  options: NightModelHostRepoOptions | undefined,
  env: NodeJS.ProcessEnv,
): NightModelExecutable | null {
  const platform = process.platform;
  if (options?.executable !== undefined) {
    const injected = options.executable;
    const command = commandIncludesPath(injected.command)
      ? (executableIsUsable(injected.command, platform) ? injected.command : null)
      : resolveCommandOnPath(injected.command, env, platform);
    if (command === null) {
      return null;
    }
    return {
      command,
      argsPrefix: injected.argsPrefix ?? [],
    };
  }
  const command = resolveNightReviewClaudeExecutable(env, platform);
  if (command === null) {
    return null;
  }
  return { command, argsPrefix: [] };
}

function appendCapturedOutput(
  current: string,
  chunk: Buffer,
  remainingBudget: number,
): string {
  if (remainingBudget <= 0) {
    return current;
  }
  return current + chunk.toString("utf8", 0, Math.min(chunk.length, remainingBudget));
}

function captureNightModelProcess(
  executable: NightModelExecutable,
  args: readonly string[],
  cwd: string,
  env: Record<string, string>,
  inputText: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<CapturedNightModelProcess> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(executable.command, [...(executable.argsPrefix ?? []), ...args], {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({
        spawnError: error instanceof Error ? error : new Error(String(error)),
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        aborted: false,
        outputTruncated: false,
      });
      return;
    }

    let settled = false;
    let spawnError: CapturedNightModelProcess["spawnError"] = null;
    let stdout = "";
    let stderr = "";
    let capturedBytes = 0;
    let timedOut = false;
    let aborted = false;
    let outputTruncated = false;
    let stopRequested = false;
    let timeoutTimer: NodeJS.Timeout | null = null;
    let sigkillTimer: NodeJS.Timeout | null = null;
    let settleTimer: NodeJS.Timeout | null = null;

    const clearTimers = (): void => {
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
      }
      if (sigkillTimer !== null) {
        clearTimeout(sigkillTimer);
      }
      if (settleTimer !== null) {
        clearTimeout(settleTimer);
      }
    };

    const finish = (exitCode: number | null, exitSignal: NodeJS.Signals | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimers();
      if (signal !== undefined) {
        signal.removeEventListener("abort", abortListener);
      }
      resolve({
        spawnError,
        exitCode,
        signal: exitSignal,
        stdout,
        stderr,
        timedOut,
        aborted,
        outputTruncated,
      });
    };

    const forceKill = (): void => {
      if (settled) {
        return;
      }
      try {
        child.kill("SIGKILL");
      } catch {
        void 0;
      }
      if (settleTimer !== null) {
        return;
      }
      settleTimer = setTimeout(() => {
        try {
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
        } catch {
          void 0;
        }
        finish(null, null);
      }, KILL_SETTLE_GRACE_MS);
    };

    const requestStop = (cause: "timeout" | "abort" | "overflow"): void => {
      if (stopRequested || settled) {
        return;
      }
      stopRequested = true;
      if (cause !== "timeout" && timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      try {
        child.kill("SIGTERM");
      } catch {
        void 0;
      }
      sigkillTimer = setTimeout(forceKill, SIGKILL_ESCALATION_MS);
    };

    const abortListener = (): void => {
      aborted = true;
      requestStop("abort");
    };

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      requestStop("timeout");
    }, timeoutMs);
    timeoutTimer.unref();

    if (signal !== undefined) {
      if (signal.aborted) {
        aborted = true;
        requestStop("abort");
      } else {
        signal.addEventListener("abort", abortListener, { once: true });
      }
    }

    const captureChunk = (chunk: Buffer, stream: "stdout" | "stderr"): void => {
      const remaining = OUTPUT_CAPTURE_LIMIT_BYTES - capturedBytes;
      capturedBytes += chunk.length;
      if (stream === "stdout") {
        stdout = appendCapturedOutput(stdout, chunk, remaining);
      } else {
        stderr = appendCapturedOutput(stderr, chunk, remaining);
      }
      if (capturedBytes > OUTPUT_CAPTURE_LIMIT_BYTES && !outputTruncated) {
        outputTruncated = true;
        requestStop("overflow");
      }
    };

    child.stdout.on("data", (chunk: Buffer) => captureChunk(chunk, "stdout"));
    child.stderr.on("data", (chunk: Buffer) => captureChunk(chunk, "stderr"));
    child.once("error", (error) => {
      spawnError = error;
      try {
        child.stdin.destroy();
      } catch {
        void 0;
      }
      finish(null, null);
    });
    child.once("close", (code, exitSignal) => {
      finish(code, exitSignal);
    });
    child.stdin.once("error", () => undefined);
    try {
      child.stdin.end(inputText, "utf8");
    } catch {
      void 0;
    }
  });
}

function boundedRedactedMessage(raw: unknown): string {
  return excerptForOutside(String(raw), MESSAGE_LIMIT, "[REDACTED]");
}

function parseJsonObjectText(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractResultObject(result: unknown): Record<string, unknown> | null {
  if (isRecord(result)) {
    return result;
  }
  if (typeof result !== "string") {
    return null;
  }
  const trimmed = result.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    // Allow prose or a single closed fenced block wrapping one JSON object, never truncated/outer JSON.
  }

  if (/(?:^|\r?\n)```/.test(trimmed)) {
    const fencedMatch =
      /^(?:[^`{}[\]]*?\r?\n)?```(?:json)?[ \t]*(?:\r?\n)?([\s\S]*?)```(?:[ \t]*\r?\n[^`{}[\]]*)?$/i.exec(trimmed);
    return fencedMatch === null ? null : parseJsonObjectText(fencedMatch[1].trim());
  }

  if (/^[\[\]}",]/.test(trimmed)) {
    return null;
  }

  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) {
    return null;
  }
  const prefix = trimmed.slice(0, start);
  const suffix = trimmed.slice(end + 1);
  if (/[\[{}\]]/.test(prefix) || /[\[{}\]]/.test(suffix)) {
    return null;
  }
  if (/[,\]}"']$/.test(prefix.trimEnd()) || /^[,\[{}\]"':]/.test(suffix.trimStart())) {
    return null;
  }
  return parseJsonObjectText(trimmed.slice(start, end + 1));
}

function usageNumber(usage: Record<string, unknown> | undefined, key: string): number {
  const value = usage?.[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.floor(value));
}

function authenticationFailure(text: string): boolean {
  return /not logged in|not authenticated|log ?-?in required|please log ?-?in|authentication required|unauthorized|invalid api key|\b401\b|oauth[^\n]*(?:expired|invalid)/i.test(text);
}

function failureOutput(
  code: NightReviewModelErrorCode,
  message: unknown,
): Extract<RunNightReviewModelHostOutput, { ok: false }> {
  return {
    ok: false,
    code,
    message: boundedRedactedMessage(message),
  };
}

function errorTextFromEnvelope(
  outer: Record<string, unknown>,
  capture: CapturedNightModelProcess,
): string {
  if (typeof outer.result === "string" && outer.result.trim().length > 0) {
    return outer.result;
  }
  if (typeof outer.error === "string" && outer.error.trim().length > 0) {
    return outer.error;
  }
  if (isRecord(outer.error) && typeof outer.error.message === "string") {
    return outer.error.message;
  }
  if (capture.stderr.trim().length > 0) {
    return capture.stderr;
  }
  if (capture.stdout.trim().length > 0) {
    return capture.stdout;
  }
  return "Claude CLI reported a model error.";
}

function interpretProcessResult(
  capture: CapturedNightModelProcess,
  timeoutMs: number,
  ms: number,
): RunNightReviewModelHostOutput {
  if (capture.spawnError !== null) {
    if (capture.spawnError.code === "ENOENT") {
      return failureOutput("not_installed", "Claude CLI executable was not found on this host.");
    }
    return failureOutput("model_error", capture.spawnError.message);
  }
  if (capture.timedOut) {
    return failureOutput("timeout", `Claude CLI did not finish within ${timeoutMs} ms.`);
  }
  if (capture.aborted) {
    return failureOutput("model_error", "Claude CLI call was aborted.");
  }
  if (capture.outputTruncated) {
    return failureOutput("malformed", "Claude CLI output exceeded the bounded capture size.");
  }

  const combinedOutput = `${capture.stdout}\n${capture.stderr}`;
  if (capture.exitCode !== 0) {
    if (authenticationFailure(combinedOutput)) {
      return failureOutput("not_logged_in", combinedOutput);
    }
    return failureOutput(
      "model_error",
      capture.stderr.trim().length > 0
        ? capture.stderr
        : `Claude CLI exited with code ${String(capture.exitCode)}.`,
    );
  }

  let outer: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(capture.stdout);
    if (!isRecord(parsed)) {
      return failureOutput("malformed", "Claude CLI stdout was JSON but not an object envelope.");
    }
    outer = parsed;
  } catch {
    if (authenticationFailure(combinedOutput)) {
      return failureOutput("not_logged_in", combinedOutput);
    }
    return failureOutput("malformed", "Claude CLI stdout was not valid JSON.");
  }

  if (outer.is_error === true) {
    const message = errorTextFromEnvelope(outer, capture);
    if (authenticationFailure(message)) {
      return failureOutput("not_logged_in", message);
    }
    return failureOutput("model_error", message);
  }

  const json = extractResultObject(outer.result);
  if (json === null) {
    return failureOutput("malformed", "Claude CLI result did not contain a JSON object.");
  }

  const usage = isRecord(outer.usage) ? outer.usage : undefined;
  return {
    ok: true,
    json,
    tokensIn: usageNumber(usage, "input_tokens")
      + usageNumber(usage, "cache_creation_input_tokens")
      + usageNumber(usage, "cache_read_input_tokens"),
    tokensOut: usageNumber(usage, "output_tokens"),
    ms,
  };
}

function removeTempDir(dir: string | null, logger: StructuredLogger): void {
  if (dir === null) {
    return;
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    logger.warn("cleanup", "Failed to remove a night-review temporary directory", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function runNightReviewModelOnHost(
  input: RunNightReviewModelHostCallInput,
  options?: NightModelHostRepoOptions,
): Promise<RunNightReviewModelHostOutput> {
  const logger = options?.logger ?? createLogger("NightModelHostRepo");
  const parsed = runNightReviewModelHostInputSchema.parse(input);
  const startedAt = Date.now();
  const sourceEnv = options?.env ?? process.env;
  const executable = resolveExecutableSpec(options, sourceEnv);
  if (executable === null) {
    return runNightReviewModelHostOutputSchema.parse(
      failureOutput("not_installed", "Claude CLI executable was not found on this host."),
    );
  }

  let cwdDir: string | null = null;
  let promptDir: string | null = null;
  try {
    cwdDir = realpathSync.native(mkdtempSync(join(tmpdir(), "night-review-cwd-")));
    promptDir = realpathSync.native(mkdtempSync(join(tmpdir(), "night-review-prompt-")));
    const promptFile = join(promptDir, "system-prompt.txt");
    writeFileSync(promptFile, parsed.systemPrompt, { encoding: "utf8", mode: 0o600 });

    const capture = await captureNightModelProcess(
      executable,
      [
        "-p",
        "--model",
        parsed.model,
        "--output-format",
        "json",
        "--system-prompt-file",
        promptFile,
        "--tools",
        "",
        "--strict-mcp-config",
        "--setting-sources",
        "",
      ],
      cwdDir,
      projectNightReviewModelEnv(sourceEnv),
      parsed.userText,
      parsed.timeoutMs,
      options?.signal,
    );
    const ms = Math.max(0, Date.now() - startedAt);
    return runNightReviewModelHostOutputSchema.parse(interpretProcessResult(capture, parsed.timeoutMs, ms));
  } catch (error) {
    return runNightReviewModelHostOutputSchema.parse(
      failureOutput("model_error", error instanceof Error ? error.message : String(error)),
    );
  } finally {
    removeTempDir(promptDir, logger);
    removeTempDir(cwdDir, logger);
  }
}

export async function probeNightReviewModelOnHost(
  input: ProbeNightReviewModelHostCallInput,
  options?: NightModelHostRepoOptions,
): Promise<ProbeNightReviewModelHostOutput> {
  const parsed = probeNightReviewModelHostInputSchema.parse(input);
  const result = await runNightReviewModelOnHost({
    model: parsed.model,
    systemPrompt: PROBE_SYSTEM_PROMPT,
    userText: "{}",
    timeoutMs: parsed.timeoutMs,
  }, options);
  if (!result.ok) {
    return probeNightReviewModelHostOutputSchema.parse(result);
  }
  return probeNightReviewModelHostOutputSchema.parse({ ok: true, ms: result.ms });
}
