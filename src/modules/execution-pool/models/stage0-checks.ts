import type { HandoffRouteKind } from "@/src/contracts/handoff-schemas";
import type { InspectProjectChecksHostOutput, ProjectCheck, ProjectCheckKind } from "@/src/contracts/project-checks-schemas";
import {
  CAUSED_BY_CHANGE_BLOCKER_PREFIX, ENVIRONMENT_BLOCKER_PREFIX, isEnvironmentFailureText,
} from "./autonomy-and-feedback";
import { formatStage0ChangeManifest } from "./handoff-prompts";
import { checksWaitForEachOther, labelOfCheck } from "./project-checks";
import { redactForOutside } from "@/src/shared/redaction";
import { SECRET_FORMS } from "@/src/shared/secret-forms";

/** The second limit is long enough for a slow project; the first one only catches a hang early. */
const TIME_LIMITS: Record<ProjectCheckKind, { timeoutMs: number; rerunTimeoutMs: number }> = {
  typecheck: { timeoutMs: 45_000, rerunTimeoutMs: 180_000 },
  lint: { timeoutMs: 45_000, rerunTimeoutMs: 180_000 },
  test: { timeoutMs: 60_000, rerunTimeoutMs: 300_000 },
  build: { timeoutMs: 90_000, rerunTimeoutMs: 300_000 },
};
/** For everything below the top folder together: a change may touch twenty packages. */
const TIME_FOR_SUBFOLDERS_MS = 15 * 60_000;
const MOST_CHECKS_AT_ONCE = 4;

/** How the checks were run side by side, for the log of whoever called. */
export interface Stage0ParallelReport {
  /** Ids of checks that had to wait for each other; a check that waited for nobody is in none. */
  waited: string[][];
  /** Checks that did not run by themselves because another one ran them. */
  covered: { id: string; by: string }[];
  checks: { id: string; durationMs: number }[];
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
  /** False when the machine could not start the program. */
  launched?: boolean;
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
  /** Below the folder of the project, with "/". */
  folder?: string;
}

/** The folder a command runs in. Every machine takes "/", also a Windows one after its own signs. */
export function folderOfCommand(root: string, { folder }: Pick<Stage0RunCommandInput, "folder">): string {
  return folder === undefined || folder === "." ? root : root.replace(/[\\/]+$/, "") + "/" + folder;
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

/** The scan reads names of files from the headers, so no setting of the project may change how they look. */
const USUAL_PREFIXES = ["--src-prefix=a/", "--dst-prefix=b/"] as const;

export const SECRET_SCAN_DIFF_ARGS = [
  "diff", ...USUAL_PREFIXES, "--unified=0", "--no-color", "--text", "--no-ext-diff", "--no-textconv",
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
    ...USUAL_PREFIXES, "-M", "--unified=0", "--no-color", "--text", "--no-ext-diff", "--no-textconv",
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
  /** What the project declares, see `project-checks.ts`. */
  findChecks?: () => Promise<Pick<InspectProjectChecksHostOutput, "checks" | "notChecked" | "elsewhere" | "problem">>;
  /** The main branch of the project, when it is known. */
  baseBranch?: string | null;
  /** The commit a run with its own copy started from. Whatever lies before it was the owner's already. */
  startCommit?: string | null;
  /**
   * Runs a command on the code the run started from. Used for a check that hangs or cannot run, to
   * tell a fault of the machine from a fault of the change. Null when there is no such code to run on.
   */
  runOnStartingCode?: Stage0StartingCodeRunner;
  onParallelRun?: (report: Stage0ParallelReport) => void;
}

export type Stage0StartingCodeRunner = (input: Stage0RunCommandInput) => Promise<Stage0CommandExecutionResult | null>;

export interface Stage0DeterministicChecksResult {
  ok: boolean;
  summary: string;
  blockers?: string[];
  /** Everything after this commit is the change: HEAD, or the fork point when all work is committed. */
  changeBase?: string;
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
  // The reason may quote a command or what it printed, and it goes to a model.
  return "STAGE0 not-checked=" + singleLine(check) + " reason=" + singleLine(redactForOutside(reason));
}

/** Whether a passed Stage-0 went on without the answer of a check, so somebody still has to look. */
export function namesUncheckedParts(summary: string | null | undefined): boolean {
  return /^STAGE0 not-checked=/m.test(summary ?? "");
}

const NO_CHECKS_LINE = "STAGE0 project-checks=none";

/**
 * Whether nothing of the project looked at the change. That is no fault and nothing new to the owner, who hears it at the
 * setup, but such a change needs a reviewer.
 */
export function ranNoProjectCheck(summary: string | null | undefined): boolean {
  return new RegExp("^" + NO_CHECKS_LINE, "m").test(summary ?? "");
}

/** What these checks could not say and the earlier ones of the run could, as the lines that tell it. */
export function newlyUnchecked(summary: string | null | undefined, earlier: string | null | undefined): string[] {
  const linesOf = (text: string | null | undefined): Map<string, string> =>
    new Map([...(text ?? "").matchAll(/^STAGE0 (not-checked=.+?(?= reason=)|project-checks=none).*$/gm)].map(([line, key]) => [key!, line]));
  const known = linesOf(earlier);
  return [...linesOf(summary)].flatMap(([key, line]) => known.has(key) ? [] : [line]);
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
  folder?: string,
): Promise<Stage0CommandWithRerun> {
  const place = folder === undefined ? {} : { folder };
  const first = await runCommand({ argv, timeoutMs, ...place });
  const attempts: Stage0CheckAttemptSummary[] = [toAttemptSummary(first)];
  if (!first.timedOut) {
    return {
      effective: first,
      attempts,
      initialTimeoutMs: timeoutMs,
      rerunTimeoutMs: null,
    };
  }
  const rerun = await runCommand({ argv, timeoutMs: rerunTimeoutMs, ...place });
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
  /** It does not pass there either. */
  failsToo: boolean;
}

async function compareWithStartingCode(
  runOnStartingCode: Stage0StartingCodeRunner | undefined,
  command: Stage0RunCommandInput,
  changed: Stage0CommandExecutionResult,
): Promise<StartingCodeComparison | null> {
  const base = await runOnStartingCode?.(command).catch(() => null) ?? null;
  if (base === null) return null;
  const attempt = toAttemptSummary(base);
  const failsToo = base.timedOut || base.exitCode !== 0;
  if (!couldNotFinish(base)) {
    return {
      attempt, tooSlow: false, failsToo,
      explanation: CAUSED_BY_CHANGE_BLOCKER_PREFIX + "The same command finishes on the starting code (exit " +
        String(base.exitCode) + " in " + String(Math.max(1, Math.round(attempt.durationMs / 1000))) +
        " s), so the change is the cause. ",
    };
  }
  if (changed.timedOut && base.timedOut) return { attempt, tooSlow: true, failsToo, explanation: "" };
  // Only the same failure on both sides clears the change: a missing tool there does not explain a hang here.
  const same = !changed.timedOut && !base.timedOut && changed.exitCode === base.exitCode;
  return {
    attempt, tooSlow: false, failsToo,
    explanation: same
      ? ENVIRONMENT_BLOCKER_PREFIX + "The same command cannot do its work on the starting code either, so the change is not the cause. "
      : "",
  };
}

/** Python starts and then misses the tool; every other program that is missing does not start. */
const MISSING_TOOL_RE = /No module named '?(?:pytest|ruff|mypy)\b/;
/** Of pytest, and of unittest since Python 3.12. */
const PYTHON_FOUND_NO_TESTS = 5;
/** Make starts, and then cannot start what a target names. Tests print such words too, but not behind its name. */
const MAKE_LACKS_A_PROGRAM_RE = /^g?make(?:\[\d+\])?: (?!\*\*\*).*(?:No such file or directory|Command not found)/im;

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

/**
 * Runs a few checks at once, in the order of the list wherever they have to wait for each other. A runner that throws
 * stops new ones; the running ones are waited for, so nothing still works in the folder afterwards.
 */
async function runSideBySide<T>(checks: readonly ProjectCheck[], run: (check: ProjectCheck) => Promise<T>): Promise<Map<string, T>> {
  const results = new Map<string, T>();
  const pending = [...checks];
  const running = new Map<ProjectCheck, Promise<void>>();
  const failures: unknown[] = [];
  do {
    for (let at = 0; failures.length === 0 && at < pending.length && running.size < MOST_CHECKS_AT_ONCE;) {
      const check = pending[at]!;
      if ([...running.keys(), ...pending.slice(0, at)].some((other) => checksWaitForEachOther(check, other))) {
        at += 1;
        continue;
      }
      pending.splice(at, 1);
      running.set(check, run(check).then(
        (result) => { results.set(check.id, result); },
        (error: unknown) => { failures.push(error); },
      ).finally(() => running.delete(check)));
    }
    if (running.size > 0) await Promise.race(running.values());
  } while (running.size > 0 || (failures.length === 0 && pending.length > 0));
  if (failures.length > 0) throw failures[0];
  return results;
}

function waitingGroups(checks: readonly ProjectCheck[]): string[][] {
  let groups: ProjectCheck[][] = [];
  for (const check of checks) {
    const joined = groups.filter((group) => group.some((other) => checksWaitForEachOther(check, other)));
    groups = [...groups.filter((group) => !joined.includes(group)), [...joined.flat(), check]];
  }
  return groups.filter((group) => group.length > 1).map((group) => group.map(({ id }) => id));
}

/** What one check has to say. Kept apart so that the evidence has the order of the list, not the order of the ends. */
interface CheckOutcome {
  evidence: Stage0EvidenceCheck[];
  notes: string[];
  summary?: Stage0CheckExecutionSummary;
  blocker?: string;
  /** It could tell whether it passes. */
  answered: boolean;
}

async function runProjectCheck(
  check: ProjectCheck,
  runCommand: Stage0CommandRunner,
  runOnStartingCode: Stage0StartingCodeRunner | undefined,
  spent: { inSubfoldersMs: number },
): Promise<CheckOutcome> {
  const evidence: Stage0EvidenceCheck[] = [];
  const notes: string[] = [];
  const unanswered = (reason: string): CheckOutcome => {
    notes.push(formatNotCheckedLine(check.id, reason));
    return { evidence, notes, answered: false };
  };
  const { timeoutMs, rerunTimeoutMs } = TIME_LIMITS[check.kind];
  const label = labelOfCheck(check);
  if (check.folder !== "." && spent.inSubfoldersMs >= TIME_FOR_SUBFOLDERS_MS) {
    return unanswered("the checks of the other folders took " + String(Math.round(spent.inSubfoldersMs / 60_000)) + " minutes, and no time was left for this one");
  }
  const execution = await runCommandWithTimeoutRerun(
    runCommand, check.argv, timeoutMs, rerunTimeoutMs, check.folder === "." ? undefined : check.folder,
  );
  const res = execution.effective;
  if (check.folder !== ".") spent.inSubfoldersMs += execution.attempts.reduce((sum, attempt) => sum + attempt.durationMs, 0);
  const passed = !res.timedOut && res.exitCode === 0;
  const tail = (res.stderrSnippet + "\n" + res.stdoutSnippet).trim().slice(-420);
  const { command } = check;
  evidence.push({ name: check.id, command, attempts: execution.attempts });
  if (!passed && (res.launched === false || (check.mayFailBefore && MISSING_TOOL_RE.test(res.stderrSnippet + res.stdoutSnippet)))) {
    return unanswered("this machine cannot start \"" + command + "\": " + (singleLine(tail).slice(-200) || "the program is missing"));
  }
  if (/^(?:pytest|unittest)/.test(check.name) && res.exitCode === PYTHON_FOUND_NO_TESTS) {
    return unanswered(label + " found no tests");
  }
  // The four scripts of the top folder are compared as before, also when the start has none.
  const startArgv = check.startArgv ?? (check.mayFailBefore ? null : check.argv);
  const origin = !passed && startArgv !== null && (check.mayFailBefore || couldNotFinish(res))
    ? await compareWithStartingCode(runOnStartingCode, {
        argv: startArgv, timeoutMs: check.mayFailBefore ? rerunTimeoutMs : execution.rerunTimeoutMs ?? timeoutMs,
        ...(check.folder === "." ? {} : { folder: check.folder }),
      }, res)
    : null;
  if (origin !== null) {
    evidence.push({ name: check.id + "-on-starting-code", command, attempts: [origin.attempt] });
    if (check.folder !== ".") spent.inSubfoldersMs += origin.attempt.durationMs;
  }
  if (origin?.tooSlow === true) {
    // Neither a defect nor a reason to stop: no fixer and no owner makes these tests faster in this run.
    return unanswered(label + " needs more than " +
      String(Math.round(rerunTimeoutMs / 1000)) + " s here, also on the starting code, so it says nothing about the change");
  }
  if (check.mayFailBefore && origin?.failsToo === true) {
    // Nobody kept it green before, so its old faults are not this change's.
    return unanswered(label + " does not pass on the starting code either, so it cannot tell whether the change is right; now it says: " + singleLine(tail).slice(-300));
  }
  if (!passed && check.mayFailBefore && origin === null && !res.timedOut && (couldNotFinish(res) || (check.argv[0] === "make" && MAKE_LACKS_A_PROGRAM_RE.test(res.stderrSnippet)))) {
    // Nobody promised that it runs here, and there is no starting code to ask. A fixer cannot install what is missing.
    return unanswered(label + " could not do its work on this machine: " + singleLine(tail).slice(-300));
  }
  const summary: Stage0CheckExecutionSummary = {
    id: check.id,
    label,
    passed,
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    command,
    attempts: execution.attempts,
    ...(passed ? {} : { errorSnippet: tail }),
  };
  if (passed) return { evidence, notes, summary, answered: true };
  const failure = res.timedOut
    ? timeoutDescription(label, execution) +
      "; the command did not complete, so this is timeout evidence rather than a test failure" +
      (tail === "" ? "." : ": " + tail)
    : `Stage-0 ${label} failed (exit ${String(res.exitCode)}): ${tail || "non-zero exit"}`;
  return { evidence, notes, summary, blocker: (origin?.explanation ?? "") + failure, answered: true };
}

/**
 * The type check and the linter of a coder's copy, while the coder can still repair. Only a command that ran and failed
 * counts, and only when it does not fail on the starting code too; everything else is left to the checks of the run.
 */
export async function runFastSelfCheck(input: {
  checks: readonly ProjectCheck[];
  runCommand: Stage0CommandRunner;
  runOnStartingCode?: Stage0StartingCodeRunner;
}): Promise<{ ok: boolean; blockers: string[]; summary: string }> {
  const quick = input.checks.filter(({ kind }) => kind === "typecheck" || kind === "lint");
  const blockers = await runSideBySide(quick, async (check) => {
    const place = check.folder === "." ? {} : { folder: check.folder };
    const timeoutMs = TIME_LIMITS[check.kind].timeoutMs;
    const res = await input.runCommand({ argv: check.argv, timeoutMs, ...place });
    if (res.exitCode === 0 || res.launched === false || couldNotFinish(res) || MISSING_TOOL_RE.test(res.stderrSnippet + res.stdoutSnippet)) return null;
    if (check.mayFailBefore && check.startArgv !== null) {
      const base = await input.runOnStartingCode?.({ argv: check.startArgv, timeoutMs, ...place }).catch(() => null) ?? null;
      if (base === null || base.timedOut || base.exitCode !== 0) return null;
    }
    const tail = (res.stderrSnippet + "\n" + res.stdoutSnippet).trim().slice(-1200);
    return redactForOutside(labelOfCheck(check) + " failed (exit " + String(res.exitCode) + "): " + (tail || "non-zero exit"));
  });
  const failed = quick.flatMap(({ id }) => blockers.get(id) ?? []);
  return { ok: failed.length === 0, blockers: failed, summary: quick.map(({ id }) => id).join(", ") || "no quick check declared" };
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

  const [headRes, diffExecution, discovery] = await Promise.all([
    input.runCommand({ argv: ["git", "rev-parse", "--short", "HEAD"], timeoutMs: 10000 }).catch(() => null),
    runCommandWithTimeoutRerun(input.runCommand, ["git", "diff", "--check"], 30000),
    // What goes wrong here is told only when the diff is in order, as before.
    Promise.resolve().then(() => input.findChecks?.()).then(
      (found) => ({ found, error: null }),
      (error: unknown) => ({ found: undefined, error: { cause: error } }),
    ),
  ]);
  const headStdout = headRes === null || headRes === undefined ? null : completeStdout(headRes);
  if (headRes?.exitCode === 0 && !headRes.timedOut && headStdout !== null && /^[a-f0-9]{4,64}$/i.test(headStdout.trim())) {
    commitSha = headStdout.trim();
  }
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
  if (discovery.error !== null) {
    const { cause } = discovery.error;
    return {
      ok: false,
      blockers: [
        "Stage-0 could not read the project's checks on host " + input.hostId + ", so they were not run: " +
          singleLine(cause instanceof Error && cause.message !== "" ? cause.message : String(cause)).slice(0, 400),
      ],
      summary: evidenceBlock() + "\nStage-0 check discovery failed; project checks were not run.",
    };
  }
  const declared = discovery.found ?? { checks: [], notChecked: [], elsewhere: [], problem: null };
  if (declared.problem !== null) {
    return {
      ok: false,
      blockers: ["Stage-0 " + declared.problem + ", so project checks were not run"],
      summary: evidenceBlock() + "\nStage-0 check discovery failed; project checks were not run.",
    };
  }
  for (const { id, reason } of declared.notChecked) evidenceNotes.push(formatNotCheckedLine(id, reason));
  if (declared.checks.length === 0 && declared.notChecked.length === 0) {
    evidenceNotes.push(NO_CHECKS_LINE + " reason=" + (declared.elsewhere.length === 0
      ? "the project declares none" : "the change touches no folder that has one") +
      ", so nothing here ran the code; that is no defect of the change, weigh the change by reading it");
  } else if (declared.elsewhere.length > 0) {
    evidenceNotes.push("STAGE0 other-folders=" + String(declared.elsewhere.length) + " checks of folders this change does not touch were not run");
  }
  const spent = { inSubfoldersMs: 0 };
  // The copy of the starting code is one folder, so comparisons take turns in it.
  let turn: Promise<unknown> = Promise.resolve();
  const { runOnStartingCode } = input;
  const onStartingCode: Stage0StartingCodeRunner | undefined = runOnStartingCode === undefined ? undefined : (command) => {
    const next = turn.then(() => runOnStartingCode(command));
    turn = next.catch(() => null);
    return next;
  };
  const runAll = (checks: readonly ProjectCheck[]) =>
    runSideBySide(checks, (check) => runProjectCheck(check, input.runCommand, onStartingCode, spent));
  const isCovered = ({ coveredBy }: ProjectCheck): boolean => declared.checks.some(({ id }) => id === coveredBy);
  const outcomes = await runAll(declared.checks.filter((check) => !isCovered(check)));
  // A check that was to be run by another one runs by itself when that one could not tell anything.
  const left = declared.checks.filter((check) => isCovered(check) && outcomes.get(check.coveredBy!)?.answered !== true);
  for (const [id, outcome] of await runAll(left)) outcomes.set(id, outcome);
  const covered: Stage0ParallelReport["covered"] = [];
  for (const { id, coveredBy } of declared.checks) {
    const outcome = outcomes.get(id);
    if (outcome === undefined) {
      covered.push({ id, by: coveredBy! });
      evidenceNotes.push("STAGE0 covered=" + singleLine(id) + " by=" + singleLine(coveredBy!) + " which runs it as a part of itself");
      continue;
    }
    evidenceChecks.push(...outcome.evidence);
    evidenceNotes.push(...outcome.notes);
    if (outcome.summary !== undefined) checkSummaries.push(outcome.summary);
    if (outcome.blocker !== undefined) checkBlockers.push(outcome.blocker);
  }
  if (declared.checks.length > 0) {
    input.onParallelRun?.({
      waited: waitingGroups(declared.checks.filter((check) => !isCovered(check))),
      covered,
      checks: declared.checks.flatMap(({ id }) => {
        const attempts = outcomes.get(id)?.evidence.flatMap((check) => check.attempts);
        return attempts === undefined ? [] : [{ id, durationMs: attempts.reduce((sum, attempt) => sum + attempt.durationMs, 0) }];
      }),
    });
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
      let nothingCommitted = false;
      const known = input.baseBranch ?? null;
      const startShort = input.startCommit?.slice(0, 12) ?? null;
      if (startShort !== null) {
        nothingCommitted = startShort.startsWith(headSha) || headSha.startsWith(startShort);
        if (!nothingCommitted) baseShort = startShort;
      }
      const candidates = startShort !== null ? [] : known === null ? ["main", "master", "origin/main", "origin/master"] : [known, "origin/" + known];
      for (const baseRef of candidates) {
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
          nothingCommitted ||= /^[a-f0-9]{4,12}$/i.test(sha);
        }
      }
      // A branch that stands where the main one does has no commits of its own, and the last one there is not of this run.
      if (baseShort === null && !nothingCommitted) {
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
      if (baseShort === null && !nothingCommitted) {
        // A project may call its branches as it likes. With a single commit there is nothing before HEAD to compare with.
        const [count, shallow] = await Promise.all([["rev-list", "--count", "HEAD"], ["rev-parse", "--is-shallow-repository"]]
          .map((args) => input.runCommand({ argv: ["git", ...args], timeoutMs: 10000 })));
        nothingCommitted = count!.exitCode === 0 && count!.stdoutSnippet.trim() === "1" && shallow!.exitCode === 0 && shallow!.stdoutSnippet.trim() === "false";
      }
      if (baseShort === null && !nothingCommitted) {
        return incompleteRange("could not resolve a merge base or parent commit for HEAD.");
      }
      // A branch that still stands at the first commit of the project has no commits of its own to look through.
      if (baseShort !== null) {
        const range = baseShort + ".." + headSha;
        const [branchSecretScan, branchNumstat] = await Promise.all([
          runCommitRangeSecretScan(input.runCommand, range, input.scanSecrets),
          // Only the manifest reads it, so a failure here must not cost the result of the scan.
          cleanTree ? input.runCommand({ argv: ["git", "diff", "--numstat", range], timeoutMs: 15000 }).catch(() => null) : null,
        ]);
        evidenceChecks.push(...branchSecretScan.evidence);
        if (branchSecretScan.blockers.length > 0) {
          return {
            ok: false,
            blockers: branchSecretScan.blockers,
            summary: evidenceBlock() + "\n" + branchSecretScan.summaryLine,
          };
        }
        if (branchNumstat?.exitCode === 0 && branchNumstat.stdoutTruncated === true) {
          truncationNotes.push("committed-branch numstat");
        }
        if (
          branchNumstat?.exitCode === 0 &&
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

export function matchSecretLeakRules(text: string): string[] {
  // ASCII credentials in UTF-16LE/BE have interleaved NULs. Keep the original
  // view too, because NULs in binary data may delimit an ordinary ASCII token.
  const compact = text.includes("\0") ? text.replaceAll("\0", "") : null;
  return SECRET_FORMS
    .filter(({ form }) => form.test(text) || (compact !== null && form.test(compact)))
    .map(({ name }) => name);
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
    return "Project checks: none ran.";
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
