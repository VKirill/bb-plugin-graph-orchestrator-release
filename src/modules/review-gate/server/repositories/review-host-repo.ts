import { execFile, execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  runStage0ScratchMergeHostInputSchema,
  stage0ScratchMergeReceiptSchema,
  verifyFindingEvidenceHostInputSchema,
  verifyFindingEvidenceHostOutputSchema,
  type RunStage0ScratchMergeHostCallInput,
  type Stage0CheckOutcome,
  type Stage0GitleaksOutcome,
  type Stage0ScratchMergeReceipt,
  type Stage0TestsOutcome,
  type VerifyFindingEvidenceHostCallInput,
  type VerifyFindingEvidenceHostOutput,
} from "@/src/contracts/review-schemas";
import { projectZeroLeakEnv } from "@/src/modules/execution-pool";
import { detectSelfServingTestPatterns } from "@/src/modules/review-gate";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";

const OUTPUT_SNIPPET_LIMIT = 2000;
const PROCESS_MAX_BUFFER_BYTES = 256 * 1024;
const TEST_LIKE_PATH_PATTERN = /(\.(test|spec)\.|^tests\/|\/__tests__\/)/i;
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/;
const UNSAFE_GIT_REF_PATTERN = /\s|\0/;
const WINDOWS_STAGE0_RUNTIME_ENV_KEYS = [
  "SystemRoot",
  "ComSpec",
  "PATHEXT",
  "WINDIR",
  "TEMP",
  "TMP",
] as const;

export interface ReviewHostRepoOptions {
  logger?: StructuredLogger;
  signal?: AbortSignal;
}

type CapturedProcessError = Error & {
  code?: string | number | null;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
};

interface CapturedCommandExecution {
  error: CapturedProcessError | null;
  stdout: string;
  stderr: string;
  durationMs: number;
}

interface CommandExecutionOptions {
  cwd: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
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

function captureCommand(
  command: string,
  args: readonly string[],
  options: CommandExecutionOptions,
): Promise<CapturedCommandExecution> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const finish = (
      error: CapturedProcessError | null,
      stdout: unknown,
      stderr: unknown,
    ): void => {
      resolve({
        error,
        stdout: outputText(stdout),
        stderr: outputText(stderr),
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    };

    try {
      execFile(
        command,
        [...args],
        {
          cwd: options.cwd,
          timeout: options.timeoutMs,
          maxBuffer: PROCESS_MAX_BUFFER_BYTES,
          shell: false,
          windowsHide: true,
          encoding: "utf8",
          env: options.env ?? zeroLeakStage0Env(),
          signal: options.signal,
        },
        (error, stdout, stderr) => {
          finish(error, stdout, stderr);
        },
      );
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)), "", "");
    }
  });
}

function snipOutput(output: string): string {
  return output.slice(0, OUTPUT_SNIPPET_LIMIT);
}

function combinedOutput(capture: CapturedCommandExecution): string {
  const parts: string[] = [];
  if (capture.stdout.length > 0) {
    parts.push(capture.stdout);
  }
  if (capture.stderr.length > 0) {
    parts.push(capture.stderr);
  }
  if (parts.length === 0 && capture.error !== null) {
    parts.push(capture.error.message);
  }
  return parts.join("\n");
}

function commandOutputSnippet(capture: CapturedCommandExecution): string {
  return snipOutput(combinedOutput(capture));
}

function exitCodeFromCapture(capture: CapturedCommandExecution): number | null {
  if (capture.error === null) {
    return 0;
  }
  return typeof capture.error.code === "number" ? capture.error.code : null;
}

function commandFailureMessage(command: string, capture: CapturedCommandExecution): string {
  const exitCode = exitCodeFromCapture(capture);
  const exitText = exitCode === null ? "no exit code" : `exit code ${String(exitCode)}`;
  const output = commandOutputSnippet(capture);
  return `${command} failed with ${exitText}${output.length > 0 ? `: ${output}` : ""}`;
}

function zeroLeakStage0Env(): NodeJS.ProcessEnv {
  const { env } = projectZeroLeakEnv(process.env);
  if (process.platform === "win32") {
    if (env.PATH === undefined) {
      const pathKey = Object.keys(process.env)
        .filter(key => key.toUpperCase() === "PATH")
        .sort()[0];
      const pathValue = pathKey === undefined ? undefined : process.env[pathKey];
      if (typeof pathValue === "string") {
        env.PATH = pathValue;
      }
    }
    for (const key of WINDOWS_STAGE0_RUNTIME_ENV_KEYS) {
      const value = process.env[key];
      if (env[key] === undefined && typeof value === "string") {
        env[key] = value;
      }
    }
  }
  return env;
}

async function runRequiredGitCommand(
  args: readonly string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<string> {
  const capture = await captureCommand("git", args, { cwd, signal, env: zeroLeakStage0Env() });
  if (capture.error !== null) {
    throw new Error(commandFailureMessage("git " + (args[0] ?? "command"), capture));
  }
  return capture.stdout;
}

export function assertSafeGitRef(ref: string, label: string): void {
  if (ref.length === 0) {
    throw new Error(`${label} must not be empty.`);
  }
  if (ref.startsWith("-")) {
    throw new Error(`${label} must not start with '-' because that can inject git options.`);
  }
  if (UNSAFE_GIT_REF_PATTERN.test(ref)) {
    throw new Error(`${label} must not contain whitespace or NUL bytes.`);
  }
  if (ref.includes("..")) {
    throw new Error(`${label} must not contain malformed '..' traversal sequences.`);
  }
}

function isStrictlyInsideRoot(canonicalRoot: string, candidatePath: string): boolean {
  const relative = path.relative(canonicalRoot, candidatePath);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(".." + path.sep) &&
    !path.isAbsolute(relative)
  );
}

export function resolveConfinedPath(canonicalRoot: string, relativePath: string): string {
  if (relativePath.length === 0 || relativePath.trim().length === 0) {
    throw new Error("Rejected an empty confined path.");
  }
  if (relativePath.includes("\0")) {
    throw new Error("Rejected a confined path containing a NUL byte.");
  }
  if (
    path.isAbsolute(relativePath) ||
    path.win32.isAbsolute(relativePath) ||
    WINDOWS_DRIVE_PREFIX_PATTERN.test(relativePath)
  ) {
    throw new Error("Rejected an absolute path outside the confined workspace root.");
  }
  const segments = relativePath.split(/[\\/]+/);
  if (segments.some(segment => segment === "..")) {
    throw new Error("Rejected a confined path containing a '..' traversal segment.");
  }

  const candidate = path.resolve(canonicalRoot, relativePath);
  if (!isStrictlyInsideRoot(canonicalRoot, candidate)) {
    throw new Error("Rejected a path escaping the confined workspace root.");
  }

  let realPath: string | null = null;
  try {
    realPath = realpathSync.native(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw new Error("Rejected a confined path whose real location could not be verified.");
    }
  }
  if (realPath !== null && !isStrictlyInsideRoot(canonicalRoot, realPath)) {
    throw new Error("Rejected a symlink escaping the confined workspace root.");
  }
  return candidate;
}

function normalizeOwnershipPath(value: string): string {
  let normalized = value.replace(/\\/g, "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  normalized = normalized.replace(/\/{2,}/g, "/");
  while (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

export function isPathOwned(filePath: string, ownsPaths: readonly string[]): boolean {
  if (ownsPaths.length === 0) {
    return true;
  }
  const normalizedFilePath = normalizeOwnershipPath(filePath);
  return ownsPaths.some(rawOwnedPath => {
    const ownedPath = normalizeOwnershipPath(rawOwnedPath);
    if (ownedPath.length === 0) {
      return false;
    }
    return normalizedFilePath === ownedPath || normalizedFilePath.startsWith(ownedPath + "/");
  });
}

function canonicalizeWorkspaceRoot(workspaceRoot: string): string {
  try {
    const canonicalRoot = realpathSync.native(workspaceRoot);
    if (!statSync(canonicalRoot).isDirectory()) {
      throw new Error("workspace root is not a directory");
    }
    return canonicalRoot;
  } catch {
    throw new Error("Rejected review host operation outside a valid workspace root.");
  }
}

function unlaunchedCheckOutcome(): Stage0CheckOutcome {
  return {
    launched: false,
    exitCode: null,
    durationMs: 0,
    outputSnippet: "",
  };
}

function unlaunchedTestsOutcome(): Stage0TestsOutcome {
  return {
    ...unlaunchedCheckOutcome(),
    selfServingTestViolation: false,
    selfServingDetails: [],
  };
}

function unlaunchedGitleaksOutcome(): Stage0GitleaksOutcome {
  return {
    launched: false,
    findingsCount: null,
    outputSnippet: "",
  };
}

function conflictReceipt(params: {
  scratchWorktreePath: string;
  trunkSha: string;
  candidateSha: string;
  conflictingPaths: readonly string[];
}): Stage0ScratchMergeReceipt {
  return stage0ScratchMergeReceiptSchema.parse({
    scratchWorktreePath: params.scratchWorktreePath,
    trunkSha: params.trunkSha,
    candidateSha: params.candidateSha,
    mergedTreeSha: "",
    mergeClean: false,
    conflictingPaths: [...params.conflictingPaths],
    checks: {
      build: unlaunchedCheckOutcome(),
      tests: unlaunchedTestsOutcome(),
      lint: unlaunchedCheckOutcome(),
      gitleaks: unlaunchedGitleaksOutcome(),
    },
    blastRadius: {
      touchedFilesCount: 0,
      addedLines: 0,
      deletedLines: 0,
      touchedPaths: [],
      outOfScopePaths: [],
    },
  });
}

function cleanGitMergeEnv(): NodeJS.ProcessEnv {
  return {
    ...zeroLeakStage0Env(),
    GIT_AUTHOR_NAME: "Graph Orchestrator",
    GIT_AUTHOR_EMAIL: "graph-orchestrator@localhost",
    GIT_COMMITTER_NAME: "Graph Orchestrator",
    GIT_COMMITTER_EMAIL: "graph-orchestrator@localhost",
  };
}

function uniqueInOrder(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      output.push(value);
    }
  }
  return output;
}

function normalizeNumstatPath(rawPath: string): string {
  const braceRenameMatch = /^(?<prefix>[^{}]*)\{(?<before>.*?) => (?<after>.*?)\}(?<suffix>[^{}]*)$/.exec(rawPath);
  if (braceRenameMatch?.groups !== undefined) {
    return (braceRenameMatch.groups["prefix"] ?? "") +
      (braceRenameMatch.groups["after"] ?? "") +
      (braceRenameMatch.groups["suffix"] ?? "");
  }
  const arrowIndex = rawPath.lastIndexOf(" => ");
  if (arrowIndex >= 0) {
    return rawPath.slice(arrowIndex + " => ".length);
  }
  if (rawPath.length >= 2 && rawPath.startsWith('"') && rawPath.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(rawPath);
      if (typeof parsed === "string") {
        return parsed;
      }
    } catch {
      return rawPath.slice(1, -1);
    }
  }
  return rawPath;
}

function parseNumstat(numstatText: string): {
  touchedPaths: string[];
  addedLines: number;
  deletedLines: number;
} {
  const touchedPaths: string[] = [];
  let addedLines = 0;
  let deletedLines = 0;

  for (const line of numstatText.split(/\r?\n/)) {
    if (line.length === 0) {
      continue;
    }
    const firstTabIndex = line.indexOf("\t");
    const secondTabIndex = firstTabIndex >= 0 ? line.indexOf("\t", firstTabIndex + 1) : -1;
    if (firstTabIndex <= 0 || secondTabIndex <= firstTabIndex + 1) {
      throw new Error("Could not parse git diff --cached --numstat output.");
    }
    const addedText = line.slice(0, firstTabIndex);
    const deletedText = line.slice(firstTabIndex + 1, secondTabIndex);
    const rawPath = line.slice(secondTabIndex + 1);
    if (rawPath.length === 0) {
      throw new Error("Could not parse a touched path from git numstat output.");
    }
    const parseCount = (value: string): number => {
      if (value === "-") {
        return 0;
      }
      if (!/^\d+$/.test(value)) {
        throw new Error("Could not parse a line count from git numstat output.");
      }
      return Number.parseInt(value, 10);
    };
    addedLines += parseCount(addedText);
    deletedLines += parseCount(deletedText);
    touchedPaths.push(normalizeNumstatPath(rawPath));
  }

  return {
    touchedPaths: uniqueInOrder(touchedPaths),
    addedLines,
    deletedLines,
  };
}

function parseConflictingPaths(diffText: string): string[] {
  return uniqueInOrder(
    diffText
      .split(/\r?\n/)
      .filter(line => line.length > 0),
  );
}

async function runOptionalStage0Check(
  argv: readonly string[] | undefined,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Stage0CheckOutcome> {
  if (argv === undefined) {
    return unlaunchedCheckOutcome();
  }
  const capture = await captureCommand(argv[0] as string, argv.slice(1), {
    cwd,
    timeoutMs,
    signal,
    env: zeroLeakStage0Env(),
  });
  return {
    launched: true,
    exitCode: exitCodeFromCapture(capture),
    durationMs: capture.durationMs,
    outputSnippet: commandOutputSnippet(capture),
  };
}

function parseGitleaksFindingsCount(stdout: string): number | null {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return Math.max(1, parsed.length);
    }
  } catch {
    return null;
  }
  return null;
}

async function runOptionalGitleaksCheck(
  argv: readonly string[] | undefined,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Stage0GitleaksOutcome> {
  if (argv === undefined) {
    return unlaunchedGitleaksOutcome();
  }
  const capture = await captureCommand(argv[0] as string, argv.slice(1), {
    cwd,
    timeoutMs,
    signal,
    env: zeroLeakStage0Env(),
  });
  const exitCode = exitCodeFromCapture(capture);
  const parsedFindingsCount = exitCode === 0 ? 0 : parseGitleaksFindingsCount(capture.stdout);
  return {
    launched: true,
    findingsCount: exitCode === 0 ? 0 : parsedFindingsCount ?? 1,
    outputSnippet: commandOutputSnippet(capture),
  };
}

function removeScratchWorktreeBestEffort(
  canonicalRoot: string,
  scratchWorktreePath: string,
): boolean {
  try {
    execFileSync("git", ["worktree", "remove", "--force", scratchWorktreePath], {
      cwd: canonicalRoot,
      env: zeroLeakStage0Env(),
      stdio: "ignore",
      timeout: 10000,
    });
    return true;
  } catch {
    return false;
  }
}

export async function runStage0ScratchMergeOnHost(
  input: RunStage0ScratchMergeHostCallInput,
  options?: ReviewHostRepoOptions,
): Promise<Stage0ScratchMergeReceipt> {
  const logger = options?.logger ?? createLogger("ReviewHostRepo");
  const parsed = runStage0ScratchMergeHostInputSchema.parse(input);
  options?.signal?.throwIfAborted();
  const canonicalRoot = canonicalizeWorkspaceRoot(parsed.workspaceRoot);
  assertSafeGitRef(parsed.trunkRef, "trunkRef");
  assertSafeGitRef(parsed.candidateRef, "candidateRef");

  logger.debug("runStage0ScratchMerge", "Starting Stage-0 scratch merge on host", {
    ownsPathCount: parsed.ownsPaths.length,
    hasBuild: parsed.buildArgv !== undefined,
    hasTests: parsed.testArgv !== undefined,
    hasLint: parsed.lintArgv !== undefined,
    hasGitleaks: parsed.gitleaksArgv !== undefined,
  });

  const scratchParent = mkdtempSync(path.join(tmpdir(), "go-m6-stage0-"));
  const scratchWorktreePath = path.join(scratchParent, "wt");

  try {
    const trunkSha = (await runRequiredGitCommand(
      ["rev-parse", "--verify", `${parsed.trunkRef}^{commit}`],
      canonicalRoot,
      options?.signal,
    )).trim();
    const candidateSha = (await runRequiredGitCommand(
      ["rev-parse", "--verify", `${parsed.candidateRef}^{commit}`],
      canonicalRoot,
      options?.signal,
    )).trim();

    await runRequiredGitCommand(
      ["worktree", "add", "--detach", scratchWorktreePath, trunkSha],
      canonicalRoot,
      options?.signal,
    );

    const mergeCapture = await captureCommand(
      "git",
      ["merge", "--no-ff", "--no-commit", candidateSha],
      {
        cwd: scratchWorktreePath,
        env: cleanGitMergeEnv(),
        timeoutMs: parsed.timeoutMs,
        signal: options?.signal,
      },
    );

    if (mergeCapture.error !== null) {
      const conflictCapture = await captureCommand(
        "git",
        ["diff", "--name-only", "--diff-filter=U"],
        { cwd: scratchWorktreePath, signal: options?.signal, env: zeroLeakStage0Env() },
      );
      const conflictingPaths = conflictCapture.error === null
        ? parseConflictingPaths(conflictCapture.stdout)
        : [];
      if (conflictingPaths.length === 0) {
        throw new Error(commandFailureMessage("git merge", mergeCapture));
      }
      logger.info("runStage0ScratchMerge", "Stage-0 scratch merge stopped at real merge conflicts", {
        conflictingPathCount: conflictingPaths.length,
      });
      return conflictReceipt({
        scratchWorktreePath,
        trunkSha,
        candidateSha,
        conflictingPaths,
      });
    }

    const mergedTreeSha = (await runRequiredGitCommand(
      ["write-tree"],
      scratchWorktreePath,
      options?.signal,
    )).trim();
    const numstatText = await runRequiredGitCommand(
      ["diff", "--cached", "--numstat"],
      scratchWorktreePath,
      options?.signal,
    );
    const numstat = parseNumstat(numstatText);
    const outOfScopePaths = numstat.touchedPaths.filter(touchedPath =>
      !isPathOwned(touchedPath, parsed.ownsPaths)
    );

    const testLikePaths = numstat.touchedPaths.filter(touchedPath =>
      TEST_LIKE_PATH_PATTERN.test(touchedPath)
    );
    const testDiffText = testLikePaths.length === 0
      ? ""
      : await runRequiredGitCommand(
        ["diff", "--cached", "--", ...testLikePaths],
        scratchWorktreePath,
        options?.signal,
      );
    const selfServingDetection = detectSelfServingTestPatterns(testDiffText);

    const build = await runOptionalStage0Check(
      parsed.buildArgv,
      scratchWorktreePath,
      parsed.timeoutMs,
      options?.signal,
    );
    const testOutcome = await runOptionalStage0Check(
      parsed.testArgv,
      scratchWorktreePath,
      parsed.timeoutMs,
      options?.signal,
    );
    const tests: Stage0TestsOutcome = {
      ...testOutcome,
      selfServingTestViolation: selfServingDetection.violation,
      selfServingDetails: selfServingDetection.details,
    };
    const lint = await runOptionalStage0Check(
      parsed.lintArgv,
      scratchWorktreePath,
      parsed.timeoutMs,
      options?.signal,
    );
    const gitleaks = await runOptionalGitleaksCheck(
      parsed.gitleaksArgv,
      scratchWorktreePath,
      parsed.timeoutMs,
      options?.signal,
    );

    const receipt = stage0ScratchMergeReceiptSchema.parse({
      scratchWorktreePath,
      trunkSha,
      candidateSha,
      mergedTreeSha,
      mergeClean: true,
      conflictingPaths: [],
      checks: {
        build,
        tests,
        lint,
        gitleaks,
      },
      blastRadius: {
        touchedFilesCount: numstat.touchedPaths.length,
        addedLines: numstat.addedLines,
        deletedLines: numstat.deletedLines,
        touchedPaths: numstat.touchedPaths,
        outOfScopePaths,
      },
    });

    logger.info("runStage0ScratchMerge", "Stage-0 scratch merge completed on host", {
      mergeClean: receipt.mergeClean,
      touchedFilesCount: receipt.blastRadius.touchedFilesCount,
      outOfScopePathCount: receipt.blastRadius.outOfScopePaths.length,
      selfServingTestViolation: receipt.checks.tests.selfServingTestViolation,
      gitleaksFindingsCount: receipt.checks.gitleaks.findingsCount,
    });
    return receipt;
  } finally {
    const worktreeRemoved = removeScratchWorktreeBestEffort(canonicalRoot, scratchWorktreePath);
    try {
      rmSync(scratchParent, { recursive: true, force: true });
    } catch (error) {
      logger.warn("runStage0ScratchMerge", "Could not remove the Stage-0 scratch parent directory", {
        reasonCode: "io_error",
        code: (error as NodeJS.ErrnoException).code ?? "unknown",
      });
    }
    if (!worktreeRemoved) {
      removeScratchWorktreeBestEffort(canonicalRoot, scratchWorktreePath);
    }
  }
}

function missingEvidenceResult(findingId: string): {
  findingId: string;
  existsOnDisk: boolean;
  quoteMatched: boolean;
  actualSnippet: string;
} {
  return {
    findingId,
    existsOnDisk: false,
    quoteMatched: false,
    actualSnippet: "",
  };
}

export function verifyFindingEvidenceOnHost(
  input: VerifyFindingEvidenceHostCallInput,
  options?: ReviewHostRepoOptions,
): VerifyFindingEvidenceHostOutput {
  const logger = options?.logger ?? createLogger("ReviewHostRepo");
  const parsed = verifyFindingEvidenceHostInputSchema.parse(input);
  const canonicalRoot = canonicalizeWorkspaceRoot(parsed.workspaceRoot);

  const results = parsed.findings.map(finding => {
    let confinedPath: string;
    try {
      confinedPath = resolveConfinedPath(canonicalRoot, finding.filePath);
    } catch {
      return missingEvidenceResult(finding.findingId);
    }

    try {
      if (!statSync(confinedPath).isFile()) {
        return missingEvidenceResult(finding.findingId);
      }
      const fileText = readFileSync(confinedPath, "utf8");
      const lines = fileText.split(/\r?\n/);
      const startIdx = Math.max(0, (finding.lineStart ?? 1) - 4);
      const endIdx = Math.min(
        lines.length,
        (finding.lineEnd ?? finding.lineStart ?? lines.length) + 3,
      );
      const actualSnippet = lines.slice(startIdx, endIdx).join("\n").slice(0, OUTPUT_SNIPPET_LIMIT);
      const quote = finding.evidenceQuote.trim();
      const quoteMatched = finding.lineStart !== null &&
        quote.length > 0 &&
        actualSnippet.includes(quote);
      return {
        findingId: finding.findingId,
        existsOnDisk: true,
        quoteMatched,
        actualSnippet,
      };
    } catch {
      return missingEvidenceResult(finding.findingId);
    }
  });

  const output = verifyFindingEvidenceHostOutputSchema.parse({ results });
  logger.debug("verifyFindingEvidence", "Finding evidence verification completed on host", {
    findingCount: output.results.length,
    existingCount: output.results.filter(result => result.existsOnDisk).length,
    quoteMatchedCount: output.results.filter(result => result.quoteMatched).length,
  });
  return output;
}
