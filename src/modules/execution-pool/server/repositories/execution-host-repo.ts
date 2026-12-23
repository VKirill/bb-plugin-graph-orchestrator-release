import { spawn } from "node:child_process";
import { createReadStream, realpathSync, statSync } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";
import {
  probeWorkerProcessHostInputSchema,
  probeWorkerProcessHostOutputSchema,
  runZeroLeakWorkerHostInputSchema,
  runZeroLeakWorkerHostOutputSchema,
  type ProbeWorkerProcessHostCallInput,
  type ProbeWorkerProcessHostOutput,
  type RunZeroLeakWorkerHostCallInput,
  type RunZeroLeakWorkerHostOutput,
  type WorkerSecretScanResult,
} from "@/src/contracts/execution-schemas";
import { diffCheckLocationLines, isGitDiffCheckArgv, matchSecretLeakRules } from "../../models/stage0-checks";
import { projectZeroLeakEnv } from "../../models/worker-env";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { isPrivateEnvironmentFile, PRIVATE_ENVIRONMENT_FILE } from "@/src/shared/secret-forms";
import { startOf } from "./start-command";

const OUTPUT_HEAD_LIMIT = 512;
const OUTPUT_TAIL_LIMIT = 4096;
const OUTPUT_CAPTURE_LIMIT = OUTPUT_HEAD_LIMIT + OUTPUT_TAIL_LIMIT;
const SECRET_FINDINGS_LIMIT = 200;
const SECRET_SCAN_ERRORS_LIMIT = 20;
const SECRET_FILE_NAME_LABEL = "(file name)";
const SECRET_COMMIT_MESSAGE_LABEL = "(commit message)";
const MAX_UNTRACKED_SECRET_SCAN_FILES = 100000;

export interface ExecutionHostRepoOptions {
  logger?: StructuredLogger;
  signal?: AbortSignal;
}

type WorkerProcessError = Error & {
  code?: string | number | null;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
};

interface CapturedWorkerExecution {
  error: WorkerProcessError | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  synchronousFailure: boolean;
}

class BoundedOutputCapture {
  private chunks: string[] = [];
  private capturedChars = 0;
  private totalChars = 0;
  private head = "";
  private tail = "";
  private truncated = false;

  append(text: string): void {
    if (text.length === 0) {
      return;
    }
    this.totalChars += text.length;
    if (!this.truncated) {
      this.chunks.push(text);
      this.capturedChars += text.length;
      if (this.capturedChars <= OUTPUT_CAPTURE_LIMIT) {
        return;
      }
      const full = this.chunks.join("");
      this.head = full.slice(0, OUTPUT_HEAD_LIMIT);
      this.tail = full.slice(-OUTPUT_TAIL_LIMIT);
      this.chunks = [];
      this.truncated = true;
      return;
    }
    this.tail = (this.tail + text).slice(-OUTPUT_TAIL_LIMIT);
  }

  finish(): { text: string; truncated: boolean } {
    if (!this.truncated) {
      return { text: this.chunks.join(""), truncated: false };
    }
    const omitted = Math.max(0, this.totalChars - this.head.length - this.tail.length);
    return {
      text:
        this.head +
        "\n[output truncated: " + String(omitted) + " characters omitted]\n" +
        this.tail,
      truncated: true,
    };
  }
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

function processError(message: string, code: string | number): WorkerProcessError {
  const error = new Error(message) as WorkerProcessError;
  error.code = code;
  return error;
}

/** A program reads what git says. Only its messages change, the letters of file names stay as they are. */
function withEnglishMessages(env: Record<string, string>): Record<string, string> {
  const { LC_ALL: all, ...rest } = env;
  return { ...rest, ...(all === undefined ? {} : { LANG: all }), LC_MESSAGES: "C", LANGUAGE: "" };
}

/** How long a command has to end by itself after it was told to. */
const KILL_GRACE_MS = 3000;

function endProcessTree(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === "win32") {
      // An account with few rights gets "Access denied" from taskkill. The command itself can still be ended then.
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" })
        .on("error", () => child.kill("SIGKILL"))
        .on("exit", (code) => { if (code !== 0) child.kill("SIGKILL"); });
    } else {
      process.kill(-child.pid, signal);
    }
  } catch {
    // The group is gone already.
    child.kill(signal);
  }
}

function captureWorkerExecution(
  command: string,
  args: readonly string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
  signal?: AbortSignal,
  stdoutConsumer?: (text: string) => void,
): Promise<CapturedWorkerExecution> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      const start = startOf(command, args, cwd);
      child = spawn(
        start.command,
        start.args,
        {
          cwd,
          env,
          shell: false,
          windowsHide: true,
          windowsVerbatimArguments: start.windowsVerbatimArguments,
          // A group of its own, so that what the command starts can be ended with it.
          detached: process.platform !== "win32",
        },
      );
    } catch (error) {
      resolve({
        error: error instanceof Error ? error as WorkerProcessError : processError(String(error), "SPAWN_ERROR"),
        stdout: "",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
        synchronousFailure: true,
      });
      return;
    }

    const stdoutCapture = new BoundedOutputCapture();
    const stderrCapture = new BoundedOutputCapture();
    let timedOut = false;
    let finished = false;
    let givingUp: NodeJS.Timeout | undefined;
    const end = (): void => {
      if (givingUp !== undefined || finished) return;
      endProcessTree(child, "SIGTERM");
      givingUp = setTimeout(() => {
        endProcessTree(child, "SIGKILL");
        // A process that git or a test runner left behind may hold the output open for ever; the caller waits no longer.
        givingUp = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(null, null, "SIGKILL", false);
        }, KILL_GRACE_MS);
      }, KILL_GRACE_MS);
    };
    const timeout = setTimeout(() => {
      timedOut = true;
      end();
    }, timeoutMs);
    const abort = (): void => {
      aborted = true;
      end();
    };
    let aborted = false;

    const finish = (
      error: WorkerProcessError | null,
      exitCode: number | null,
      processSignal: NodeJS.Signals | null,
      synchronousFailure: boolean,
    ): void => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timeout);
      clearTimeout(givingUp);
      // The command itself has ended, but a helper it started may have ignored the request and still write files.
      if (givingUp !== undefined && process.platform !== "win32") endProcessTree(child, "SIGKILL");
      signal?.removeEventListener("abort", abort);
      let finalError = error ?? (aborted ? processError("The command was called off", "ABORT_ERR") : null);
      if (finalError === null && timedOut) {
        finalError = processError("Command timed out after " + String(timeoutMs) + "ms", "ETIMEDOUT");
        finalError.killed = true;
        finalError.signal = processSignal;
      } else if (finalError === null && exitCode === null) {
        finalError = processError("Command terminated by " + (processSignal ?? "unknown signal"), "ESIGNAL");
        finalError.signal = processSignal;
      } else if (finalError === null && exitCode !== null && exitCode !== 0) {
        finalError = processError("Command failed with exit code " + String(exitCode), exitCode);
        finalError.signal = processSignal;
      }
      const stdout = stdoutCapture.finish();
      const stderr = stderrCapture.finish();
      resolve({
        error: finalError,
        stdout: stdout.text,
        stderr: stderr.text,
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
        synchronousFailure,
      });
    };

    if (signal?.aborted === true) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string | Buffer) => {
      const text = outputText(chunk);
      stdoutCapture.append(text);
      stdoutConsumer?.(text);
    });
    child.stderr?.on("data", (chunk: string | Buffer) => {
      stderrCapture.append(outputText(chunk));
    });
    child.on("error", (error) => {
      finish(error as WorkerProcessError, null, null, false);
    });
    child.on("close", (exitCode, processSignal) => {
      finish(null, exitCode, processSignal as NodeJS.Signals | null, false);
    });
  });
}

function errorIsTimeout(error: NonNullable<CapturedWorkerExecution["error"]>): boolean {
  return error.killed === true || error.code === "ETIMEDOUT";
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

interface SecretScanCollector {
  findings: NonNullable<WorkerSecretScanResult["findings"]>[number][];
  findingCount: number;
  findingsTruncated: boolean;
  scanErrors: string[];
  scanErrorCount: number;
  scanErrorsTruncated: boolean;
  scannedUntrackedFiles: number;
  seenFindings: Set<string>;
}

function createSecretScanCollector(): SecretScanCollector {
  return {
    findings: [],
    findingCount: 0,
    findingsTruncated: false,
    scanErrors: [],
    scanErrorCount: 0,
    scanErrorsTruncated: false,
    scannedUntrackedFiles: 0,
    seenFindings: new Set<string>(),
  };
}

function addSecretFinding(
  collector: SecretScanCollector,
  file: string,
  line: number,
  rule: string,
  commit: string | null = null,
): void {
  // A name that holds the key itself must not travel into receipts and chats.
  const normalizedFile = matchSecretLeakRules(file).length > 0 ? SECRET_FILE_NAME_LABEL : file.slice(0, 1000);
  const key = normalizedFile + ":" + String(line) + ":" + rule + ":" + (commit ?? "");
  if (collector.seenFindings.has(key)) {
    return;
  }
  // Only what is shown has to be told apart; a count that is a little too high beyond that hurts nobody.
  if (collector.seenFindings.size < SECRET_FINDINGS_LIMIT) collector.seenFindings.add(key);
  collector.findingCount += 1;
  if (collector.findings.length < SECRET_FINDINGS_LIMIT) {
    collector.findings.push({ file: normalizedFile, line, rule, ...(commit === null ? {} : { commit }) });
  } else {
    collector.findingsTruncated = true;
  }
}

function cleanScanError(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 500);
}

function addScanError(collector: SecretScanCollector, message: string): void {
  collector.scanErrorCount += 1;
  if (collector.scanErrors.length < SECRET_SCAN_ERRORS_LIMIT) {
    collector.scanErrors.push(cleanScanError(message));
  } else {
    collector.scanErrorsTruncated = true;
  }
}

function finishSecretScan(collector: SecretScanCollector): WorkerSecretScanResult {
  return {
    findings: collector.findings,
    findingCount: collector.findingCount,
    findingsTruncated: collector.findingsTruncated,
    scanErrors: collector.scanErrors,
    scanErrorCount: collector.scanErrorCount,
    scanErrorsTruncated: collector.scanErrorsTruncated,
    scannedUntrackedFiles: collector.scannedUntrackedFiles,
  };
}

function parseDiffNewPath(line: string): string | null {
  // Git ends a name that contains whitespace with a tab. The name itself may be only spaces.
  const raw = line.slice(4).replace(/\t$/, "");
  if (raw === "" || raw === "/dev/null") {
    return null;
  }
  let value = raw;
  if (value.startsWith("\"")) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === "string") {
        value = parsed;
      }
    } catch {
      value = raw.slice(1).replace(/"$/, "");
    }
  }
  if (value.startsWith("b/")) {
    value = value.slice(2);
  }
  return value === "" ? null : value;
}

const LONGEST_LINE_KEPT = 1024 * 1024;
/** A secret that lies across two parts of a line is found in the second one. */
const LONGER_THAN_ANY_SECRET = 1024;
/** Room for the names of far more files than are scanned. */
const UNTRACKED_LIST_MAX_CHARS = 16 * 1024 * 1024;

class DiffSecretScanner {
  private pending = "";
  private currentFile: string | null = null;
  private newLine = 0;
  /** Number of +/-/space columns in front of the content: 1, or one per parent in a merge diff. */
  private columns = 1;
  private commit: string | null = null;
  private inMessage = false;
  private messageLine = 0;
  private combined = false;
  /** Header with the old and new file name, held back until the next line rules out a deletion. */
  private pendingHeader: string | null = null;
  /** The file the header names, for the lines about its birth that follow. */
  private headerFile = "";
  private renamedFrom = "";

  constructor(private readonly collector: SecretScanCollector) {}

  write(text: string): void {
    this.pending += text;
    for (;;) {
      const newlineIndex = this.pending.indexOf("\n");
      if (newlineIndex < 0) {
        this.shortenLongLine();
        return;
      }
      const line = this.pending.slice(0, newlineIndex);
      this.pending = this.pending.slice(newlineIndex + 1);
      this.handleLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    }
  }

  end(): void {
    if (this.pending !== "") {
      const line = this.pending.endsWith("\r") ? this.pending.slice(0, -1) : this.pending;
      this.handleLine(line);
      this.pending = "";
    }
    this.scanPendingHeader();
  }

  private scanPendingHeader(): void {
    if (this.pendingHeader === null) return;
    for (const rule of matchSecretLeakRules(this.pendingHeader)) {
      addSecretFinding(this.collector, SECRET_FILE_NAME_LABEL, 1, rule, this.commit);
    }
    this.pendingHeader = null;
  }

  /** A bundle in one line may be larger than the memory. What was read of it is scanned now and only its end is kept. */
  private shortenLongLine(): void {
    if (this.pending.length <= LONGEST_LINE_KEPT) return;
    const columns = this.inMessage ? "" : this.pending.slice(0, this.columns);
    const file = this.inMessage ? SECRET_COMMIT_MESSAGE_LABEL : this.newLine > 0 && columns === "+".repeat(this.columns) ? this.currentFile : null;
    if (file !== null) {
      for (const rule of matchSecretLeakRules(this.pending.slice(columns.length))) {
        addSecretFinding(this.collector, file, this.inMessage ? this.messageLine + 1 : this.newLine, rule, this.commit);
      }
    }
    this.pending = columns + this.pending.slice(-LONGER_THAN_ANY_SECRET);
  }

  /** A private file that is tracked already is the owner's decision; one that a change adds is not. */
  private lookAtName(line: string): void {
    this.renamedFrom = /^(?:rename|copy) from (.+)$/.exec(line)?.[1] ?? this.renamedFrom;
    const added = line.startsWith("new file mode ") ? this.headerFile : /^(?:rename|copy) to "?(.+?)"?$/.exec(line)?.[1];
    if (added !== undefined && isPrivateEnvironmentFile(added) && !isPrivateEnvironmentFile(this.renamedFrom)) {
      addSecretFinding(this.collector, added, 1, PRIVATE_ENVIRONMENT_FILE, this.commit);
    }
  }

  private handleLine(line: string): void {
    // Content lines always start with a diff column, so these headers cannot be content.
    const commitHeader = /^commit ([0-9a-f]{40,64})$/.exec(line);
    if (commitHeader !== null) {
      this.scanPendingHeader();
      this.commit = (commitHeader[1] ?? "").slice(0, 12);
      this.currentFile = null;
      this.newLine = 0;
      this.inMessage = true;
      this.messageLine = 0;
      return;
    }
    const diffHeader = /^diff --(git|cc|combined) /.exec(line);
    if (diffHeader !== null) {
      this.scanPendingHeader();
      this.pendingHeader = line;
      this.headerFile = (diffHeader[1] === "git" ? / "?b\/(.*?)"?$/.exec(line)?.[1] : line.replace(/^diff --\w+ /, "")) ?? "";
      this.renamedFrom = "";
      this.combined = diffHeader[1] !== "git";
      this.currentFile = null;
      this.newLine = 0;
      this.inMessage = false;
      return;
    }
    if (this.inMessage) {
      this.messageLine += 1;
      for (const rule of matchSecretLeakRules(line)) {
        addSecretFinding(this.collector, SECRET_COMMIT_MESSAGE_LABEL, this.messageLine, rule, this.commit);
      }
      return;
    }
    if (this.pendingHeader !== null) {
      // Deleting a file with such a name is the clean-up, not the leak.
      if (line.startsWith("deleted file mode ")) this.pendingHeader = null;
      else this.scanPendingHeader();
    }
    if (this.newLine === 0 && this.currentFile === null) this.lookAtName(line);
    if (this.combined && this.newLine === 0 && line === "Binary files differ") {
      addScanError(
        this.collector,
        "merge commit " + (this.commit ?? "(unknown)") +
          " changes a binary file that this git version cannot show; git 2.35 or newer can check it",
      );
      return;
    }
    if (this.newLine === 0 && line.startsWith("+++ ")) {
      this.currentFile = parseDiffNewPath(line);
      return;
    }
    const hunk = /^(@@+) (?:-\d+(?:,\d+)? )+\+(\d+)(?:,\d+)? @@+/.exec(line);
    if (hunk !== null) {
      this.columns = Math.max(1, (hunk[1] ?? "@@").length - 1);
      this.newLine = Number.parseInt(hunk[2] ?? "0", 10);
      return;
    }
    if (this.currentFile === null || this.newLine <= 0) {
      return;
    }
    const columns = line.slice(0, this.columns);
    // In a merge diff a line is new only when no parent has it; other lines are scanned in the
    // commit that introduced them.
    if (columns === "+".repeat(this.columns)) {
      for (const rule of matchSecretLeakRules(line.slice(this.columns))) {
        addSecretFinding(this.collector, this.currentFile, this.newLine, rule, this.commit);
      }
      this.newLine += 1;
      return;
    }
    if (/^[+ ]+$/.test(columns)) {
      this.newLine += 1;
    }
  }
}

function scanCommandName(argv: readonly string[]): string {
  return "git " + argv.join(" ");
}

function addCaptureScanError(
  collector: SecretScanCollector,
  capture: CapturedWorkerExecution,
  argv: readonly string[],
  timeoutMs: number,
): void {
  const command = scanCommandName(argv);
  if (capture.error === null) {
    return;
  }
  if (errorIsTimeout(capture.error)) {
    addScanError(collector, command + " timed out after " + String(timeoutMs) + "ms; the secret scan is incomplete");
    return;
  }
  if (errorIsSpawnFailure(capture, capture.error)) {
    addScanError(collector, command + " could not start; the secret scan is incomplete");
    return;
  }
  if (typeof capture.error.code === "number") {
    addScanError(
      collector,
      command + " exited " + String(capture.error.code) + "; the secret scan is incomplete",
    );
    return;
  }
  addScanError(collector, command + " did not complete; the secret scan is incomplete");
}

function resolveInsideWorkspace(workspaceRoot: string, relativePath: string): string | null {
  if (relativePath.trim() === "" || path.isAbsolute(relativePath)) {
    return null;
  }
  const resolved = path.resolve(workspaceRoot, relativePath);
  const rootWithSeparator = workspaceRoot.endsWith(path.sep) ? workspaceRoot : workspaceRoot + path.sep;
  if (resolved !== workspaceRoot && !resolved.startsWith(rootWithSeparator)) {
    return null;
  }
  return resolved;
}

async function scanUntrackedTextFile(
  workspaceRoot: string,
  relativePath: string,
  collector: SecretScanCollector,
  remainingMs: number,
): Promise<void> {
  const absolutePath = resolveInsideWorkspace(workspaceRoot, relativePath);
  if (absolutePath === null) {
    addScanError(collector, "untracked file " + relativePath + " resolves outside the workspace and was not scanned");
    return;
  }
  let stats;
  try {
    stats = await lstat(absolutePath);
  } catch (error) {
    addScanError(
      collector,
      "untracked file " + relativePath + " could not be stat'ed: " +
        (error instanceof Error ? error.message : String(error)),
    );
    return;
  }
  if (!stats.isFile()) {
    return;
  }
  if (isPrivateEnvironmentFile(relativePath)) addSecretFinding(collector, relativePath, 1, PRIVATE_ENVIRONMENT_FILE);

  await new Promise<void>((resolve) => {
    const stream = createReadStream(absolutePath, { encoding: "utf8" });
    let pending = "";
    let lineNumber = 0;
    let settled = false;
    const timer = setTimeout(() => {
      stream.destroy(new Error("secret scan file timeout"));
    }, Math.max(1, remainingMs));

    const finish = (error: Error | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error !== null) {
        addScanError(collector, "untracked file " + relativePath + " could not be fully scanned: " + error.message);
      } else {
        collector.scannedUntrackedFiles += 1;
      }
      resolve();
    };
    const scanLine = (line: string): void => {
      lineNumber += 1;
      for (const rule of matchSecretLeakRules(line)) {
        addSecretFinding(collector, relativePath, lineNumber, rule);
      }
    };
    stream.on("data", (chunk: string | Buffer) => {
      pending += outputText(chunk);
      for (;;) {
        const newlineIndex = pending.indexOf("\n");
        if (newlineIndex < 0) {
          break;
        }
        const line = pending.slice(0, newlineIndex);
        pending = pending.slice(newlineIndex + 1);
        scanLine(line.endsWith("\r") ? line.slice(0, -1) : line);
      }
      if (pending.length > LONGEST_LINE_KEPT) {
        scanLine(pending);
        lineNumber -= 1;
        pending = pending.slice(-LONGER_THAN_ANY_SECRET);
      }
    });
    stream.on("end", () => {
      if (pending !== "") {
        scanLine(pending.endsWith("\r") ? pending.slice(0, -1) : pending);
      }
      finish(null);
    });
    stream.on("error", (error) => {
      finish(error);
    });
  });
}

async function scanUntrackedFiles(
  workspaceRoot: string,
  list: { text: string; whole: boolean },
  capture: CapturedWorkerExecution,
  argv: readonly string[],
  timeoutMs: number,
  elapsedMs: number,
  collector: SecretScanCollector,
): Promise<void> {
  addCaptureScanError(collector, capture, argv, timeoutMs);
  if (capture.error !== null) {
    return;
  }
  // Every name ends with a zero, so what stands behind the last one was cut off.
  const files = list.text.slice(0, list.text.lastIndexOf("\0") + 1)
    .split("\0", MAX_UNTRACKED_SECRET_SCAN_FILES + 1).filter((item) => item !== "");
  if (!list.whole || files.length > MAX_UNTRACKED_SECRET_SCAN_FILES) {
    addScanError(
      collector,
      "untracked file list exceeded " + String(MAX_UNTRACKED_SECRET_SCAN_FILES) +
        " entries or " + String(UNTRACKED_LIST_MAX_CHARS) + " characters; only the first entries were scanned",
    );
  }
  const scanDeadline = Date.now() + Math.max(0, timeoutMs - elapsedMs);
  const filesToScan = files.slice(0, MAX_UNTRACKED_SECRET_SCAN_FILES);
  for (let index = 0; index < filesToScan.length; index += 1) {
    const remaining = scanDeadline - Date.now();
    if (remaining <= 0) {
      addScanError(collector, "secret scan timed out while scanning untracked files; the scan is incomplete");
      return;
    }
    await scanUntrackedTextFile(workspaceRoot, filesToScan[index]!, collector, Math.max(1, remaining));
    if (scanDeadline - Date.now() <= 0 && index < filesToScan.length - 1) {
      addScanError(collector, "secret scan timed out while scanning untracked files; the scan is incomplete");
      return;
    }
  }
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
  const secretCollector = parsed.secretScanMode === undefined ? null : createSecretScanCollector();
  const diffScanner = parsed.secretScanMode === "added-diff-lines" && secretCollector !== null
    ? new DiffSecretScanner(secretCollector)
    : null;
  const untrackedOutputChunks: string[] = [];
  let untrackedChars = 0;
  const stdoutConsumer = parsed.secretScanMode === undefined
    ? undefined
    : (text: string): void => {
        diffScanner?.write(text);
        if (parsed.secretScanMode === "untracked-files") {
          untrackedChars += text.length;
          if (untrackedChars <= UNTRACKED_LIST_MAX_CHARS) untrackedOutputChunks.push(text);
        }
      };
  const capture = await captureWorkerExecution(
    parsed.argv[0] as string,
    parsed.argv.slice(1),
    canonicalRoot,
    parsed.argv[0] === "git" ? withEnglishMessages(projected.env) : projected.env,
    parsed.timeoutMs,
    options?.signal,
    stdoutConsumer,
  );
  const durationMs = Math.max(0, Date.now() - startedAt);
  let secretScan: WorkerSecretScanResult | undefined;

  if (secretCollector !== null && parsed.secretScanMode === "added-diff-lines") {
    diffScanner?.end();
    addCaptureScanError(secretCollector, capture, parsed.argv.slice(1), parsed.timeoutMs);
    secretScan = finishSecretScan(secretCollector);
  } else if (secretCollector !== null && parsed.secretScanMode === "untracked-files") {
    await scanUntrackedFiles(
      canonicalRoot,
      { text: untrackedOutputChunks.join(""), whole: untrackedChars <= UNTRACKED_LIST_MAX_CHARS },
      capture,
      parsed.argv.slice(1),
      parsed.timeoutMs,
      durationMs,
      secretCollector,
    );
    secretScan = finishSecretScan(secretCollector);
  }

  let launched: boolean;
  let exitCode: number | null;
  let timedOut: boolean;
  let stderrSnippet: string;

  if (capture.error === null) {
    launched = true;
    exitCode = 0;
    timedOut = false;
    stderrSnippet = capture.stderr;
  } else if (errorIsTimeout(capture.error)) {
    launched = true;
    exitCode = null;
    timedOut = true;
    stderrSnippet = capture.stderr;
  } else if (errorIsSpawnFailure(capture, capture.error)) {
    launched = false;
    exitCode = null;
    timedOut = false;
    stderrSnippet = spawnFailureStderr(capture, capture.error);
  } else if (typeof capture.error.code === "number") {
    launched = true;
    exitCode = capture.error.code;
    timedOut = false;
    stderrSnippet = capture.stderr;
  } else {
    launched = true;
    exitCode = null;
    timedOut = false;
    stderrSnippet = capture.stderr;
  }

  logger.debug("runZeroLeakWorker", "[FIX:B6] Zero-Leak worker execution finished", {
    signal: capture.error?.signal ?? null,
    scanMode: parsed.secretScanMode,
    scanErrorCount: secretScan?.scanErrorCount,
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
    // Keep raw patch text and command diagnostics on the scanning host.
    // git diff --check echoes each offending added line; only its locations leave the host.
    stdoutSnippet: secretCollector !== null
      ? ""
      : isGitDiffCheckArgv(parsed.argv) ? diffCheckLocationLines(capture.stdout) : capture.stdout,
    stderrSnippet: secretCollector !== null
      ? ""
      : isGitDiffCheckArgv(parsed.argv) ? diffCheckLocationLines(stderrSnippet) : stderrSnippet,
    stdoutTruncated: capture.stdoutTruncated,
    stderrTruncated: capture.stderrTruncated,
    ...(secretScan === undefined ? {} : { secretScan }),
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
