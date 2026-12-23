import type { HandoffRouteKind } from "@/src/contracts/handoff-schemas";
import {
  CAUSED_BY_CHANGE_BLOCKER_PREFIX, ENVIRONMENT_BLOCKER_PREFIX, isEnvironmentFailureText,
} from "./autonomy-and-feedback";
import { formatStage0ChangeManifest } from "./handoff-prompts";

export interface Stage0CheckSpec {
  id: "typecheck" | "lint" | "test" | "build";
  label: string;
  argv: string[];
  timeoutMs: number;
  /** Limit of the second attempt, long enough for a slow project; the first one only catches a hang early. */
  rerunTimeoutMs: number;
}

export interface Stage0CheckAttemptSummary {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
}

export interface Stage0CheckExecutionSummary {
  id: string;
  label: string;
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  command?: string;
  attempts?: readonly Stage0CheckAttemptSummary[];
  errorSnippet?: string;
}

export type Stage0WorkspaceSource = "environment-worktree" | "pipeline-workspace-fallback";

export interface Stage0EvidenceCheck {
  name: string;
  command: string;
  attempts: readonly Stage0CheckAttemptSummary[];
}

export interface Stage0CommandExecutionResult {
  exitCode: number | null;
  timedOut: boolean;
  durationMs?: number;
  stdoutSnippet: string;
  stderrSnippet: string;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
}

export interface Stage0RunCommandInput {
  argv: readonly string[];
  timeoutMs: number;
}

export type Stage0CommandRunner = (input: Stage0RunCommandInput) => Promise<Stage0CommandExecutionResult>;

export interface Stage0SecretScanFinding {
  file: string;
  line: number;
  rule: string;
}

export interface Stage0SecretScanResult {
  findings: readonly Stage0SecretScanFinding[];
  scanErrors: readonly string[];
  scanErrorCount?: number;
  durationMs?: number;
}

export type Stage0SecretScanRunner = (input: {
  target: "worktree" | "commit-range";
  hasHead: boolean;
  commitRange?: string;
}) => Promise<Stage0SecretScanResult>;

export interface Stage0EnvironmentWorkspace {
  projectId: string | null;
  workspacePath: string | null;
  hostId: string | null;
}

function normalizeWorkspacePathForComparison(workspacePath: string): string {
  let normalized = workspacePath.trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  while (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  if (/^[A-Z]:\//.test(normalized)) {
    normalized = normalized[0]!.toLowerCase() + normalized.slice(1);
  }
  return normalized;
}

/**
 * Decides whether Stage-0 may run in the environment's folder. An environment of another project is
 * accepted only when it is the pipeline's own folder: same path on the same, known host.
 * Returns null when the folder cannot be trusted or is unknown.
 */
export function resolveStage0EnvironmentWorkspace(
  pipeline: { projectId: string; workspaceRoot: string | null; hostId: string | null },
  environment: Stage0EnvironmentWorkspace | null,
): { workspaceRoot: string; hostId: string | null } | null {
  if (environment === null || environment.workspacePath === null) {
    return null;
  }
  const projectCompatible = environment.projectId === null || environment.projectId === pipeline.projectId;
  const samePipelineFolder = pipeline.workspaceRoot !== null &&
    pipeline.hostId !== null &&
    environment.hostId === pipeline.hostId &&
    normalizeWorkspacePathForComparison(environment.workspacePath) ===
      normalizeWorkspacePathForComparison(pipeline.workspaceRoot);
  if (!projectCompatible && !samePipelineFolder) {
    return null;
  }
  return { workspaceRoot: environment.workspacePath, hostId: environment.hostId ?? pipeline.hostId };
}

export const SECRET_SCAN_DIFF_ARGS = [
  "diff", "--unified=0", "--no-color", "--text", "--no-ext-diff", "--no-textconv",
] as const;

/**
 * Prints message, file names and added lines of every commit that would be sent, one commit at a
 * time, so a secret that a later commit removed is still found. Messages are indented by four
 * spaces and cannot be mistaken for a header. Replacement refs are ignored because a push sends
 * the original objects. `remerge` shows what a merge commit changed itself, for every kind of
 * file; `combined` is the fallback for git before 2.35 and cannot show binary files.
 */
export function unpushedSecretScanArgs(
  commit: string,
  excludeCommits: readonly string[],
  mergeDiff: "remerge" | "combined" = "remerge",
): string[] {
  return [
    "--no-replace-objects", "-c", "log.showRoot=true", "-c", "log.showSignature=false",
    // Octal codes for non-ASCII letters would glue digits to a key that follows such a letter.
    "-c", "core.quotePath=false",
    "log", "--format=commit %H%n%w(0,4,4)%B%w(0,0,0)", "--no-notes", "--patch",
    mergeDiff === "remerge" ? "--remerge-diff" : "--cc",
    "-M", "--unified=0", "--no-color", "--text", "--no-ext-diff", "--no-textconv",
    commit, ...(excludeCommits.length === 0 ? [] : ["--not", ...excludeCommits]), "--",
  ];
}

export interface RunStage0DeterministicChecksInput {
  routeKind?: HandoffRouteKind;
  workspaceRoot: string;
  hostId: string;
  workspaceSource: Stage0WorkspaceSource;
  runCommand: Stage0CommandRunner;
  scanSecrets?: Stage0SecretScanRunner;
  readPackageJsonRaw?: () => Promise<string | null>;
  /**
   * Runs a command on the code the run started from. Used for a check that hangs or cannot run, to
   * tell a fault of the machine from a fault of the change. Null when there is no such code to run on.
   */
  runOnStartingCode?: Stage0StartingCodeRunner;
}

export type Stage0StartingCodeRunner = (input: Stage0RunCommandInput) => Promise<Stage0CommandExecutionResult | null>;

export interface Stage0DeterministicChecksResult {
  ok: boolean;
  summary: string;
  blockers?: string[];
  /** Everything after this commit is the change: HEAD, or the fork point when all work is committed. */
  changeBase?: string;
}

function isRunnableScript(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    return false;
  }
  if (/no test specified/i.test(trimmed)) {
    return false;
  }
  // Skip interactive watch-mode scripts that would hang Stage-0.
  if (/(?:^|\s)(?:--watch|watch)(?:\s|$)/i.test(trimmed) && !/--watch(?:All)?=false/i.test(trimmed)) {
    return false;
  }
  return true;
}

export function detectStage0ProjectChecks(packageJsonRaw: string | null | undefined): Stage0CheckSpec[] {
  if (typeof packageJsonRaw !== "string" || packageJsonRaw.trim() === "") {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(packageJsonRaw);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return [];
  }
  const scripts = (parsed as { scripts?: unknown }).scripts;
  if (typeof scripts !== "object" || scripts === null || Array.isArray(scripts)) {
    return [];
  }
  const record = scripts as Record<string, unknown>;
  const checks: Stage0CheckSpec[] = [];

  if (isRunnableScript(record["typecheck"])) {
    checks.push({
      id: "typecheck",
      label: "npm run typecheck",
      argv: ["npm", "run", "typecheck"],
      timeoutMs: 45000,
      rerunTimeoutMs: 180000,
    });
  }
  if (isRunnableScript(record["lint"])) {
    checks.push({
      id: "lint",
      label: "npm run lint",
      argv: ["npm", "run", "lint"],
      timeoutMs: 45000,
      rerunTimeoutMs: 180000,
    });
  }
  if (isRunnableScript(record["test"])) {
    checks.push({
      id: "test",
      label: "npm test",
      argv: ["npm", "test"],
      timeoutMs: 60000,
      rerunTimeoutMs: 300000,
    });
  }
  if (isRunnableScript(record["build"])) {
    checks.push({
      id: "build",
      label: "npm run build",
      argv: ["npm", "run", "build"],
      timeoutMs: 90000,
      rerunTimeoutMs: 300000,
    });
  }

  return checks;
}

function singleLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function completeStdout(result: Stage0CommandExecutionResult): string | null {
  return result.stdoutTruncated === true ? null : result.stdoutSnippet;
}

function evidenceToken(attempt: Stage0CheckAttemptSummary): string {
  if (attempt.timedOut) {
    return "timeout";
  }
  return attempt.exitCode === null ? "error" : String(attempt.exitCode);
}

export function formatStage0EvidenceBlock(input: {
  cwd: string;
  commitSha: string | null;
  workspaceSource: Stage0WorkspaceSource;
  checks: readonly Stage0EvidenceCheck[];
  notes?: readonly string[];
}): string {
  const commit = input.commitSha !== null && input.commitSha.trim() !== "" ? singleLine(input.commitSha) : "unknown";
  const lines = [
    "STAGE0 cwd=" + singleLine(input.cwd) + " commit=" + commit + " source=" + input.workspaceSource,
  ];
  for (const check of input.checks) {
    const first = check.attempts[0];
    if (first === undefined) {
      continue;
    }
    let line =
      "STAGE0 check=" + singleLine(check.name) +
      " cmd=" + singleLine(check.command) +
      " exit=" + evidenceToken(first) +
      " durationMs=" + String(first.durationMs);
    const rerun = check.attempts[1];
    if (rerun !== undefined) {
      line += " rerun=" + evidenceToken(rerun);
    }
    lines.push(line);
  }
  return [...lines, ...(input.notes ?? [])].join("\n");
}

/** Tells the judge about a check that gave no answer, in a line that reaches it word for word. */
export function formatNotCheckedLine(check: string, reason: string): string {
  return "STAGE0 not-checked=" + singleLine(check) + " reason=" + singleLine(reason);
}

/** Whether a passed Stage-0 went on without the answer of a check, so somebody still has to look. */
export function namesUncheckedParts(summary: string | null | undefined): boolean {
  return /^STAGE0 not-checked=/m.test(summary ?? "");
}

function attemptDurationMs(result: Stage0CommandExecutionResult): number {
  return typeof result.durationMs === "number" && Number.isFinite(result.durationMs)
    ? Math.max(0, Math.round(result.durationMs))
    : 0;
}

function toAttemptSummary(result: Stage0CommandExecutionResult): Stage0CheckAttemptSummary {
  return {
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    durationMs: attemptDurationMs(result),
  };
}

interface Stage0CommandWithRerun {
  effective: Stage0CommandExecutionResult;
  attempts: readonly Stage0CheckAttemptSummary[];
  initialTimeoutMs: number;
  rerunTimeoutMs: number | null;
}

const DIFF_CHECK_LOCATION_RE = /^[^+\-\s][^\n]*:\d+: \S/;

/**
 * Keeps only `path:line: problem` locations and git error lines from `git diff --check` output.
 * The added-line content git prints after each location never leaves this function.
 */
export function diffCheckLocationLines(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => DIFF_CHECK_LOCATION_RE.test(line) || /^(?:fatal|error|warning): /.test(line))
    .join("\n");
}

export function isGitDiffCheckArgv(argv: readonly string[]): boolean {
  return argv[0] === "git" && argv.includes("diff") && argv.includes("--check");
}

async function runCommandWithTimeoutRerun(
  runCommand: Stage0CommandRunner,
  argv: readonly string[],
  timeoutMs: number,
  rerunTimeoutMs = timeoutMs * 2,
): Promise<Stage0CommandWithRerun> {
  const first = await runCommand({ argv, timeoutMs });
  const attempts: Stage0CheckAttemptSummary[] = [toAttemptSummary(first)];
  if (!first.timedOut) {
    return {
      effective: first,
      attempts,
      initialTimeoutMs: timeoutMs,
      rerunTimeoutMs: null,
    };
  }
  const rerun = await runCommand({ argv, timeoutMs: rerunTimeoutMs });
  attempts.push(toAttemptSummary(rerun));
  return {
    effective: rerun,
    attempts,
    initialTimeoutMs: timeoutMs,
    rerunTimeoutMs,
  };
}

function timeoutDescription(label: string, execution: Stage0CommandWithRerun): string {
  if (execution.rerunTimeoutMs === null) {
    return "Stage-0 " + label + " timed out after " + String(execution.initialTimeoutMs) + "ms";
  }
  if (execution.effective.timedOut) {
    return (
      "Stage-0 " + label + " timed out after " + String(execution.initialTimeoutMs) + "ms" +
      " and again after a " + String(execution.rerunTimeoutMs) + "ms rerun"
    );
  }
  return "Stage-0 " + label + " timed out after " + String(execution.initialTimeoutMs) + "ms";
}

/** The check hung, was killed or could not start, so its result says nothing about the code yet. */
function couldNotFinish(result: Stage0CommandExecutionResult): boolean {
  return result.timedOut || result.exitCode === null ||
    (result.exitCode !== 0 && isEnvironmentFailureText(result.stderrSnippet + "\n" + result.stdoutSnippet));
}

interface StartingCodeComparison {
  attempt: Stage0CheckAttemptSummary;
  /** What the comparison proves, put in front of the blocker; empty when it proves nothing. */
  explanation: string;
  /** The command is too slow for the limit with and without the change, so it says nothing about it. */
  tooSlow: boolean;
}

async function compareWithStartingCode(
  runOnStartingCode: Stage0StartingCodeRunner | undefined,
  command: Stage0RunCommandInput,
  changed: Stage0CommandExecutionResult,
): Promise<StartingCodeComparison | null> {
  const base = await runOnStartingCode?.(command).catch(() => null) ?? null;
  if (base === null) return null;
  const attempt = toAttemptSummary(base);
  if (!couldNotFinish(base)) {
    return {
      attempt, tooSlow: false,
      explanation: CAUSED_BY_CHANGE_BLOCKER_PREFIX + "The same command finishes on the starting code (exit " +
        String(base.exitCode) + " in " + String(Math.max(1, Math.round(attempt.durationMs / 1000))) +
        " s), so the change is the cause. ",
    };
  }
  if (changed.timedOut && base.timedOut) return { attempt, tooSlow: true, explanation: "" };
  // Only the same failure on both sides clears the change: a missing tool there does not explain a hang here.
  const same = !changed.timedOut && !base.timedOut && changed.exitCode === base.exitCode;
  return {
    attempt, tooSlow: false,
    explanation: same
      ? ENVIRONMENT_BLOCKER_PREFIX + "The same command cannot do its work on the starting code either, so the change is not the cause. "
      : "",
  };
}

function describeUnreadablePackageJson(packageJsonRaw: string | null): string | null {
  if (packageJsonRaw === null || packageJsonRaw.trim() === "") {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(packageJsonRaw);
  } catch (error) {
    return "found package.json but could not parse it (" +
      singleLine(error instanceof Error ? error.message : String(error)).slice(0, 200) + ")";
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return "found package.json but it is not a JSON object";
  }
  return null;
}

const UNBORN_HEAD_RE = /\b(?:ambiguous argument 'HEAD'|unknown revision|bad revision 'HEAD'|does not have any commits)/i;

interface SecretScanOutcome {
  evidence: Stage0EvidenceCheck[];
  blockers: string[];
  summaryLine: string;
}

function formatSecretFindingBlocker(finding: Stage0SecretScanFinding): string {
  return "Potential secret leak in " + finding.file + ":" + String(finding.line) + " (" + finding.rule + ")";
}

function hostSecretScanEvidence(
  name: string,
  command: string,
  result: Stage0SecretScanResult,
): Stage0EvidenceCheck {
  return {
    name,
    command,
    attempts: [{
      exitCode: result.scanErrors.length > 0 ? 1 : 0,
      timedOut: false,
      durationMs: typeof result.durationMs === "number" ? Math.max(0, Math.round(result.durationMs)) : 0,
    }],
  };
}

async function runHostSecretScan(
  scanSecrets: Stage0SecretScanRunner,
  input: {
    target: "worktree" | "commit-range";
    hasHead: boolean;
    commitRange?: string;
  },
  evidenceName: string,
  evidenceCommand: string,
): Promise<SecretScanOutcome> {
  let result: Stage0SecretScanResult;
  try {
    result = await scanSecrets(input);
  } catch (error) {
    return {
      evidence: [],
      blockers: [
        "Stage-0 host secret scan could not run: " +
          singleLine(error instanceof Error && error.message !== "" ? error.message : String(error)).slice(0, 400),
      ],
      summaryLine: "Stage-0 secret scan could not run; added lines or untracked files were not checked.",
    };
  }
  const scanErrorCount = result.scanErrorCount ?? result.scanErrors.length;
  const blockers = [
    ...result.scanErrors.map((scanError) =>
      "Stage-0 secret scan incomplete: " + singleLine(scanError).slice(0, 400)
    ),
    ...result.findings.map(formatSecretFindingBlocker),
  ];
  if (scanErrorCount > result.scanErrors.length) {
    blockers.unshift(
      "Stage-0 secret scan incomplete: " + String(scanErrorCount) +
        " scan errors were reported; only the first errors are itemized",
    );
  }
  const uniqueBlockers = [...new Set(blockers)];
  return {
    evidence: [hostSecretScanEvidence(evidenceName, evidenceCommand, result)],
    blockers: uniqueBlockers,
    summaryLine: uniqueBlockers.length > 0
      ? scanErrorCount > 0
        ? "Stage-0 secret scan incomplete; some added lines or untracked files were not checked."
        : "Stage-0 blocked: potential secret detected in added lines or untracked files."
      : "",
  };
}

/**
 * Scans added diff lines for secrets. A scan that times out (after one longer rerun), is truncated,
 * or cannot run is a blocker, never a silent pass: Stage-0 must not report ok while a required check
 * was skipped. Production uses the host-side scanner; the command-runner fallback exists for tests and
 * older embedders and explicitly rejects truncated output.
 */
async function runAddedLinesSecretScan(
  runCommand: Stage0CommandRunner,
  hasHead: boolean,
  scanSecrets?: Stage0SecretScanRunner,
): Promise<SecretScanOutcome> {
  if (scanSecrets !== undefined) {
    return runHostSecretScan(
      scanSecrets,
      { target: "worktree", hasHead },
      "host-secret-scan",
      "scanAddedSecrets(target=worktree)",
    );
  }

  const evidence: Stage0EvidenceCheck[] = [];
  const scanCommands: string[][] = [
    ["git", ...SECRET_SCAN_DIFF_ARGS, ...(hasHead ? ["HEAD"] : [])],
    ["git", ...SECRET_SCAN_DIFF_ARGS, "--cached"],
  ];
  const findings: string[] = [];
  for (let index = 0; index < scanCommands.length; index += 1) {
    const argv = scanCommands[index]!;
    const command = argv.join(" ");
    let execution: Stage0CommandWithRerun;
    try {
      execution = await runCommandWithTimeoutRerun(runCommand, argv, 15000);
    } catch (error) {
      return {
        evidence,
        blockers: [
          "Stage-0 secret scan (" + command + ") could not run: " +
            singleLine(error instanceof Error && error.message !== "" ? error.message : String(error)).slice(0, 400),
        ],
        summaryLine: "Stage-0 secret scan could not run; added lines were not checked.",
      };
    }
    evidence.push({ name: index === 0 ? "git-diff-secret-scan" : "git-diff-secret-scan-cached", command, attempts: execution.attempts });
    const result = execution.effective;
    if (result.timedOut) {
      return {
        evidence,
        blockers: [
          timeoutDescription("secret scan (" + command + ")", execution) +
            "; added lines were not checked, so this is timeout evidence rather than a clean scan",
        ],
        summaryLine: "Stage-0 secret scan timed out; added lines were not checked.",
      };
    }
    if (result.exitCode !== 0) {
      const combined = (result.stdoutSnippet + "\n" + result.stderrSnippet).trim();
      if (hasHead && UNBORN_HEAD_RE.test(combined)) {
        return runAddedLinesSecretScan(runCommand, false, scanSecrets);
      }
      return {
        evidence,
        blockers: [
          "Stage-0 secret scan (" + command + ") failed (exit " + String(result.exitCode) +
            "); added lines were not checked",
        ],
        summaryLine: "Stage-0 secret scan could not run; added lines were not checked.",
      };
    }
    if (result.stdoutTruncated === true) {
      return {
        evidence,
        blockers: [
          "Stage-0 secret scan (" + command + ") output was truncated; added lines were not fully checked",
        ],
        summaryLine: "Stage-0 secret scan was truncated; added lines were not fully checked.",
      };
    }
    findings.push(...scanAddedLinesForSecretLeaks(result.stdoutSnippet));
  }
  const uniqueFindings = [...new Set(findings)];
  return {
    evidence,
    blockers: uniqueFindings,
    summaryLine: uniqueFindings.length > 0 ? "Stage-0 blocked: potential secret detected in added diff lines." : "",
  };
}

async function runCommitRangeSecretScan(
  runCommand: Stage0CommandRunner,
  range: string,
  scanSecrets?: Stage0SecretScanRunner,
): Promise<SecretScanOutcome> {
  if (scanSecrets !== undefined) {
    return runHostSecretScan(
      scanSecrets,
      { target: "commit-range", hasHead: true, commitRange: range },
      "host-branch-secret-scan",
      "scanAddedSecrets(target=commit-range range=" + range + ")",
    );
  }

  const argv = ["git", ...SECRET_SCAN_DIFF_ARGS, range];
  const command = argv.join(" ");
  let execution: Stage0CommandWithRerun;
  try {
    execution = await runCommandWithTimeoutRerun(runCommand, argv, 15000);
  } catch (error) {
    return {
      evidence: [],
      blockers: [
        "Stage-0 committed-branch secret scan (" + command + ") could not run: " +
          singleLine(error instanceof Error && error.message !== "" ? error.message : String(error)).slice(0, 400),
      ],
      summaryLine: "Stage-0 committed-branch secret scan could not run; committed added lines were not checked.",
    };
  }
  const evidence = [{ name: "git-branch-secret-scan", command, attempts: execution.attempts }];
  const result = execution.effective;
  if (result.timedOut) {
    return {
      evidence,
      blockers: [
        timeoutDescription("committed-branch secret scan (" + command + ")", execution) +
          "; committed added lines were not checked",
      ],
      summaryLine: "Stage-0 committed-branch secret scan timed out; committed added lines were not checked.",
    };
  }
  if (result.exitCode !== 0) {
    return {
      evidence,
      blockers: [
        "Stage-0 committed-branch secret scan (" + command + ") failed (exit " +
          String(result.exitCode) + "); committed added lines were not checked",
      ],
      summaryLine: "Stage-0 committed-branch secret scan could not run; committed added lines were not checked.",
    };
  }
  if (result.stdoutTruncated === true) {
    return {
      evidence,
      blockers: [
        "Stage-0 committed-branch secret scan (" + command + ") output was truncated; committed added lines were not fully checked",
      ],
      summaryLine: "Stage-0 committed-branch secret scan was truncated; committed added lines were not fully checked.",
    };
  }
  const findings = scanAddedLinesForSecretLeaks(result.stdoutSnippet);
  return {
    evidence,
    blockers: findings,
    summaryLine: findings.length > 0
      ? "Stage-0 blocked: potential secret detected in committed branch diff (" + range + ")."
      : "",
  };
}

export async function runStage0DeterministicChecks(
  input: RunStage0DeterministicChecksInput,
): Promise<Stage0DeterministicChecksResult> {
  const evidenceChecks: Stage0EvidenceCheck[] = [];
  const evidenceNotes: string[] = [];
  let commitSha: string | null = null;
  const evidenceBlock = (): string => formatStage0EvidenceBlock({
    cwd: input.workspaceRoot,
    commitSha,
    workspaceSource: input.workspaceSource,
    checks: evidenceChecks,
    notes: evidenceNotes,
  });

  const headRes = await input.runCommand({
    argv: ["git", "rev-parse", "--short", "HEAD"],
    timeoutMs: 10000,
  }).catch(() => null);
  const headStdout = headRes === null || headRes === undefined ? null : completeStdout(headRes);
  if (headRes?.exitCode === 0 && !headRes.timedOut && headStdout !== null && /^[a-f0-9]{4,64}$/i.test(headStdout.trim())) {
    commitSha = headStdout.trim();
  }

  const diffExecution = await runCommandWithTimeoutRerun(
    input.runCommand,
    ["git", "diff", "--check"],
    30000,
  );
  const diffCheck = diffExecution.effective;
  evidenceChecks.push({
    name: "git-diff-check",
    command: "git diff --check",
    attempts: diffExecution.attempts,
  });

  if (diffCheck.timedOut) {
    return {
      ok: false,
      blockers: [timeoutDescription("git diff --check", diffExecution) + " on host " + input.hostId],
      summary: evidenceBlock() + "\nStage-0 host check timed out.",
    };
  }

  if (diffCheck.exitCode !== 0) {
    // git diff --check prints the offending added line after each location. That line can hold
    // a secret, so only "path:line: problem" locations and git's own errors are kept.
    const combined = (
      diffCheckLocationLines(diffCheck.stdoutSnippet) + "\n" + diffCheckLocationLines(diffCheck.stderrSnippet)
    ).trim();
    if (input.routeKind === "research" && /not a git repository/i.test(combined)) {
      return {
        ok: true,
        summary: evidenceBlock() + "\nStage-0 passed: bound workspace is not a git repository.",
      };
    }
    return {
      ok: false,
      blockers: [
        "Stage-0 git diff --check failed (exit " + String(diffCheck.exitCode) + "): " +
          (combined.slice(0, 600) || "conflict markers or whitespace error detected"),
      ],
      summary: evidenceBlock() + "\nStage-0 detected repository diff or conflict-marker defects.",
    };
  }

  const checkSummaries: Stage0CheckExecutionSummary[] = [];
  const checkBlockers: string[] = [];
  let packageJsonRaw: string | null = null;
  if (input.readPackageJsonRaw !== undefined) {
    try {
      packageJsonRaw = await input.readPackageJsonRaw();
    } catch (error) {
      return {
        ok: false,
        blockers: [
          "Stage-0 could not read package.json on host " + input.hostId + ", so project checks were not run: " +
            singleLine(error instanceof Error && error.message !== "" ? error.message : String(error)).slice(0, 400),
        ],
        summary: evidenceBlock() + "\nStage-0 check discovery failed; project checks were not run.",
      };
    }
  }
  const packageJsonProblem = describeUnreadablePackageJson(packageJsonRaw);
  if (packageJsonProblem !== null) {
    return {
      ok: false,
      blockers: ["Stage-0 " + packageJsonProblem + ", so project checks were not run"],
      summary: evidenceBlock() + "\nStage-0 check discovery failed; project checks were not run.",
    };
  }
  const checks = detectStage0ProjectChecks(packageJsonRaw);
  if (checks.length === 0) {
    evidenceNotes.push(formatNotCheckedLine("project-checks", "the project names no typecheck, lint, test or build script, " +
      "so nothing here ran the code; that is no defect of the change, weigh the change by reading it"));
  }
  for (const check of checks) {
    const execution = await runCommandWithTimeoutRerun(
      input.runCommand, check.argv, check.timeoutMs, check.rerunTimeoutMs,
    );
    const res = execution.effective;
    const passed = !res.timedOut && res.exitCode === 0;
    const tail = (res.stderrSnippet + "\n" + res.stdoutSnippet).trim().slice(-420);
    const command = check.argv.join(" ");
    checkSummaries.push({
      id: check.id,
      label: check.label,
      passed,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      command,
      attempts: execution.attempts,
      ...(passed ? {} : { errorSnippet: tail }),
    });
    evidenceChecks.push({
      name: check.id,
      command,
      attempts: execution.attempts,
    });
    if (!passed) {
      const origin = couldNotFinish(res)
        ? await compareWithStartingCode(input.runOnStartingCode, {
            argv: check.argv, timeoutMs: execution.rerunTimeoutMs ?? check.timeoutMs,
          }, res)
        : null;
      if (origin !== null) {
        evidenceChecks.push({ name: check.id + "-on-starting-code", command, attempts: [origin.attempt] });
      }
      if (origin?.tooSlow === true) {
        // Neither a defect nor a reason to stop: no fixer and no owner makes these tests faster in this run.
        evidenceNotes.push(formatNotCheckedLine(check.id, check.label + " needs more than " +
          String(Math.round(check.rerunTimeoutMs / 1000)) + " s here, also on the starting code, so it says nothing about the change"));
        continue;
      }
      const failure = res.timedOut
        ? timeoutDescription(check.label, execution) +
          "; the command did not complete, so this is timeout evidence rather than a test failure" +
          (tail === "" ? "." : ": " + tail)
        : `Stage-0 ${check.label} failed (exit ${String(res.exitCode)}): ${tail || "non-zero exit"}`;
      checkBlockers.push((origin?.explanation ?? "") + failure);
    }
  }
  // The worktree secret scan runs after the project checks so files the checks themselves
  // create (reports, snapshots, generated configs) are scanned before delivery stages them.
  const secretScan = await runAddedLinesSecretScan(input.runCommand, commitSha !== null, input.scanSecrets);
  evidenceChecks.push(...secretScan.evidence);
  if (secretScan.blockers.length > 0) {
    return {
      ok: false,
      blockers: [...secretScan.blockers, ...checkBlockers],
      summary: evidenceBlock() + "\n" + secretScan.summaryLine,
    };
  }
  if (checkBlockers.length > 0) {
    return {
      ok: false,
      blockers: checkBlockers,
      summary:
        evidenceBlock() +
        "\nStage-0 deterministic project checks failed. " +
        formatStage0ChecksReceipt(checkSummaries),
    };
  }

  const incompleteRange = (detail: string): Stage0DeterministicChecksResult => ({
    ok: false,
    blockers: ["Stage-0 committed-branch secret scan incomplete: " + detail],
    summary: evidenceBlock() + "\nStage-0 committed-branch secret scan incomplete.",
  });
  if (commitSha === null) {
    // A failed short-SHA lookup alone is not evidence of an unborn branch.
    const verified = headRes?.exitCode === 128 && !headRes.timedOut
      ? await input.runCommand({ argv: ["git", "rev-parse", "--verify", "--quiet", "HEAD"], timeoutMs: 10000 })
          .catch(() => null)
      : null;
    if (verified?.exitCode !== 1 || verified.timedOut) {
      return incompleteRange("could not determine HEAD or confirm an unborn branch.");
    }
  }

  const headSha = commitSha;
  let branchName: string | null = null;
  let commitRange: string | null = null;
  let numstatStdout = "";
  let untrackedStdout = "";
  const truncationNotes: string[] = [];
  try {
    const [branchRes, numstatHeadRes, untrackedRes] = await Promise.all([
      input.runCommand({ argv: ["git", "rev-parse", "--abbrev-ref", "HEAD"], timeoutMs: 10000 }),
      input.runCommand({ argv: ["git", "diff", "--numstat", "HEAD"], timeoutMs: 15000 }),
      input.runCommand({ argv: ["git", "ls-files", "--others", "--exclude-standard"], timeoutMs: 10000 }),
    ]);
    if (branchRes.exitCode === 0) {
      const branchStdout = completeStdout(branchRes);
      if (branchStdout === null) {
        truncationNotes.push("branch name");
      } else {
        const b = branchStdout.trim();
        if (b !== "" && b !== "HEAD") {
          branchName = b;
        }
      }
    }
    if (numstatHeadRes.exitCode === 0) {
      const numstat = completeStdout(numstatHeadRes);
      if (numstat === null) {
        truncationNotes.push("working-tree numstat");
      } else {
        numstatStdout = numstat;
      }
    } else {
      const fallbackNumstat = await input.runCommand({
        argv: ["git", "diff", "--numstat"],
        timeoutMs: 15000,
      });
      if (fallbackNumstat.exitCode === 0) {
        const numstat = completeStdout(fallbackNumstat);
        if (numstat === null) {
          truncationNotes.push("working-tree numstat");
        } else {
          numstatStdout = numstat;
        }
      }
    }
    if (untrackedRes.exitCode === 0) {
      const untracked = completeStdout(untrackedRes);
      if (untracked === null) {
        truncationNotes.push("untracked file list");
      } else {
        untrackedStdout = untracked;
      }
    }
    if (headSha !== null) {
      // Committed additions remain in scope even when there are also local edits.
      const cleanTree = numstatHeadRes.exitCode === 0 && untrackedRes.exitCode === 0 &&
        !numstatHeadRes.stdoutTruncated && !untrackedRes.stdoutTruncated &&
        numstatStdout.trim() === "" && untrackedStdout.trim() === "";
      let baseShort: string | null = null;
      for (const baseRef of ["main", "master", "origin/main", "origin/master"]) {
        if (branchName === baseRef) {
          continue;
        }
        const mb = await input.runCommand({
          argv: ["git", "merge-base", "HEAD", baseRef],
          timeoutMs: 10000,
        });
        if (mb.exitCode === 0 && !mb.timedOut) {
          const mbStdout = completeStdout(mb);
          const sha = mbStdout === null ? "" : mbStdout.trim().slice(0, 12);
          if (mbStdout === null) {
            truncationNotes.push("merge-base commit");
          }
          if (/^[a-f0-9]{4,12}$/i.test(sha) && !sha.startsWith(headSha) && !headSha.startsWith(sha)) {
            baseShort = sha;
            break;
          }
        }
      }
      if (baseShort === null) {
        const parentRes = await input.runCommand({
          argv: ["git", "rev-parse", "--short", "HEAD~1"],
          timeoutMs: 10000,
        });
        if (parentRes.exitCode === 0 && !parentRes.timedOut) {
          const parentStdout = completeStdout(parentRes);
          const pSha = parentStdout === null ? "" : parentStdout.trim();
          if (parentStdout === null) {
            truncationNotes.push("parent commit");
          }
          if (/^[a-f0-9]{4,64}$/i.test(pSha) && pSha !== headSha) {
            baseShort = pSha;
          }
        }
      }
      if (baseShort === null) {
        return incompleteRange("could not resolve a merge base or parent commit for HEAD.");
      }
      const range = baseShort + ".." + headSha;
      const branchSecretScan = await runCommitRangeSecretScan(input.runCommand, range, input.scanSecrets);
      evidenceChecks.push(...branchSecretScan.evidence);
      if (branchSecretScan.blockers.length > 0) {
        return {
          ok: false,
          blockers: branchSecretScan.blockers,
          summary: evidenceBlock() + "\n" + branchSecretScan.summaryLine,
        };
      }
      if (cleanTree) {
        const branchNumstat = await input.runCommand({
          argv: ["git", "diff", "--numstat", range],
          timeoutMs: 15000,
        });
        if (branchNumstat.exitCode === 0 && branchNumstat.stdoutTruncated === true) {
          truncationNotes.push("committed-branch numstat");
        }
        if (
          branchNumstat.exitCode === 0 &&
          branchNumstat.stdoutTruncated !== true &&
          branchNumstat.stdoutSnippet.trim() !== ""
        ) {
          numstatStdout = branchNumstat.stdoutSnippet;
          commitRange = range;
        }
      }
    }
  } catch {
    if (headSha !== null && !evidenceChecks.some(check =>
      check.name === "host-branch-secret-scan" || check.name === "git-branch-secret-scan")) {
      return incompleteRange("could not resolve the committed change range.");
    }
    // Manifest stats are best-effort once the required scans are complete.
  }

  const manifest = formatStage0ChangeManifest({
    hostId: input.hostId,
    workspaceRoot: input.workspaceRoot,
    headSha,
    branchName,
    commitRange,
    numstatStdout,
    untrackedStdout,
    incomplete: truncationNotes.some(note => note.endsWith("numstat") || note === "untracked file list"),
  });
  const checksLine = checkSummaries.length > 0 ? "\n" + formatStage0ChecksReceipt(checkSummaries) : "";
  const truncationLine = truncationNotes.length > 0
    ? "\nStage-0 output truncation notice: " + [...new Set(truncationNotes)].join(", ") +
      " omitted from the manifest rather than parsed as a complete list."
    : "";
  return {
    ok: true,
    summary: evidenceBlock() + "\n" + manifest + checksLine + truncationLine,
    ...(headSha === null ? {} : { changeBase: commitRange?.split("..")[0] ?? headSha }),
  };
}

const SECRET_LEAK_PATTERNS: readonly { name: string; regex: RegExp }[] = [
  { name: "AWS access key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "GitHub token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{24,}\b/ },
  { name: "OpenAI/Anthropic API key", regex: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}\b/ },
  { name: "Private key block", regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
];

const REDACTED_SECRETS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAIza[A-Za-z0-9_-]{20,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi,
  /\bAuthorization["']?\s*[:=]\s*["']?(?:Basic|Token|Digest|ApiKey)\s+[^\s"']{6,}/gi,
  /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/:@"']+:[^\s/@"']+@/gi,
  ...SECRET_LEAK_PATTERNS.map((pattern) => new RegExp(pattern.regex.source, "g")),
];

/** For text that leaves the machine without passing the scan of commits. Call it before shortening the text. */
export function redactSecrets(text: string): string {
  return REDACTED_SECRETS.reduce((result, pattern) => result.replace(pattern, "[redacted]"), text);
}

/** The value of `DB_PASSWORD=value` or `password: value1`; the name stays, so the text still says what it was about. */
const NAMED_CREDENTIAL =
  /((?:password|passwd|passphrase|secret|token(?!s)|api[_-]?key|access[_-]?key|парол[ьяею])[\w-]{0,400}["'`]?(?:=|\s*[:=]\s*(?=["'`]?[^\s"'`,;]*\d))["'`]?)[^\s"'`,;]{4,}/gi;
const HOME_FOLDER = /(?<![\w.~-])(?:[A-Za-z]:)?[\\/](?:Users|home)[\\/][^\\/\s"'`<>|:]+/g;
const EMAIL_ADDRESS = /(?<![\w.+-])(?!git@)[\w.+-]+@(?:[\w-]+\.)+[a-z]{2,}(?![\w-])/gi;

/** For text that stays in the history of a project, which may be public. Call it before shortening the text. */
export function redactForProject(text: string): string {
  return redactSecrets(text).replace(NAMED_CREDENTIAL, "$1[redacted]").replace(EMAIL_ADDRESS, "[email]").replace(HOME_FOLDER, "~");
}

export function matchSecretLeakRules(text: string): string[] {
  // ASCII credentials in UTF-16LE/BE have interleaved NULs. Keep the original
  // view too, because NULs in binary data may delimit an ordinary ASCII token.
  const compact = text.includes("\0") ? text.replaceAll("\0", "") : null;
  return SECRET_LEAK_PATTERNS
    .filter((pattern) => pattern.regex.test(text) || (compact !== null && pattern.regex.test(compact)))
    .map((pattern) => pattern.name);
}

export function scanAddedLinesForSecretLeaks(diffStdout: string): string[] {
  const findings: string[] = [];
  let inHunk = false;
  for (const line of diffStdout.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) inHunk = false;
    if (line.startsWith("@@ ")) inHunk = true;
    if (!line.startsWith("+") || (!inHunk && line.startsWith("+++ "))) {
      continue;
    }
    for (const rule of matchSecretLeakRules(line)) {
      findings.push(`Potential secret leak in added diff line (${rule})`);
    }
  }
  return [...new Set(findings)];
}

export function formatStage0ChecksReceipt(results: readonly Stage0CheckExecutionSummary[]): string {
  if (results.length === 0) {
    return "Project checks: none detected in package.json.";
  }
  const tokens = results.map((item) =>
    item.passed
      ? `${item.label} ✓`
      : item.timedOut
        ? `${item.label} TIMEOUT`
        : `${item.label} FAIL (exit ${String(item.exitCode)})`,
  );
  return "Project checks: " + tokens.join(" · ");
}
