import type { RouteKind } from "@/src/contracts/dag-schemas";
import { isValidGitCommitSha } from "@/src/contracts/spec-schemas";
import type {
  FeatureExecutionUnlock,
  SpecCriticVerdictStatus,
  TddCommandSpec,
  TddFailFirstHostOutput,
  TddLockStatus,
  TddPromiseCheckResult,
  TddRegressionCheckResult,
  ValidationPromise,
} from "@/src/contracts/spec-schemas";

export const APPROVED_TDD_EXECUTABLES = [
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "bun",
  "vitest",
  "jest",
  "mocha",
  "pytest",
  "go",
  "cargo",
  "ctest",
  "dotnet",
  "mvn",
  "gradle",
  "node",
] as const;

const APPROVED_EXECUTABLE_SET = new Set<string>(APPROVED_TDD_EXECUTABLES);
const FORBIDDEN_WRAPPER_EXECUTABLES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "cmd",
  "powershell",
  "pwsh",
  "env",
  "sudo",
  "su",
  "curl",
  "wget",
  "rm",
  "dd",
  "chmod",
  "chown",
  "python",
  "python3",
  "perl",
  "ruby",
]);
const NODE_FORBIDDEN_FLAGS = new Set([
  "-e",
  "--eval",
  "-p",
  "--print",
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "-c",
  "--check",
  "--env-file",
  "--env-file-if-exists",
]);
const NODE_SAFE_BOOLEAN_FLAGS = new Set([
  "--test",
  "--test-only",
  "--test-force-exit",
  "--experimental-test-coverage",
  "--no-warnings",
  "--enable-source-maps",
  "--trace-uncaught",
]);
const NODE_SAFE_VALUE_FLAGS = new Set([
  "--test-name-pattern",
  "--test-skip-pattern",
  "--test-reporter",
  "--test-concurrency",
  "--test-timeout",
  "--test-shard",
  "--test-isolation",
]);
const NODE_BUILTIN_TEST_REPORTERS = new Set(["spec", "tap", "dot", "junit", "lcov"]);
const PACKAGE_TEST_SUBCOMMANDS = new Set(["test", "vitest", "jest", "mocha"]);
const TEST_RUNNER_NAMES = new Set(["vitest", "jest", "mocha"]);
const PACKAGE_RUN_SCRIPT_NAME_PATTERN = /^(?:test|check|lint|typecheck)(?:[:._-][a-z0-9._-]+)*$/i;
const GLOBAL_INLINE_OR_LOADING_FLAGS = [
  "--node-options",
  "--exec-arg",
  "--package",
  "--script-shell",
  "--eval",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
] as const;
const RUNNER_INLINE_OR_LOADING_FLAGS = [
  "-e",
  "--eval",
  "-p",
  "--print",
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "--script-shell",
  "--shell",
] as const;
const PACKAGE_MANAGER_DANGEROUS_FLAGS = [
  ...RUNNER_INLINE_OR_LOADING_FLAGS,
] as const;
const NPX_DANGEROUS_FLAGS = [
  ...RUNNER_INLINE_OR_LOADING_FLAGS,
  "-p",
  "-c",
  "--call",
  "--package",
  "--node-options",
] as const;
const NPX_ANYWHERE_DANGEROUS_FLAGS = [
  "-p",
  "--package",
  "-c",
  "--call",
] as const;
const NPX_SAFE_BOOLEAN_FLAGS = new Set([
  "-y",
  "--yes",
  "--no-install",
  "--prefer-offline",
  "--prefer-online",
  "--offline",
  "--no-progress",
  "-q",
  "--quiet",
  "--silent",
]);
const PACKAGE_EXEC_SAFE_BOOLEAN_FLAGS = new Set(["-y", "--yes"]);
const PYTEST_FORBIDDEN_FLAGS = [
  "-o",
  "--override-ini",
  "--confcutdir",
  "--rootdir",
  "-c",
  "--import-mode",
  "--basetemp",
  "-p",
  "--pyargs",
] as const;
const RUNNER_PATH_VALUE_FLAGS = ["--config", "-c", "--setupfiles"] as const;
const MVN_TEST_GOALS = new Set(["test", "verify", "surefire:test", "failsafe:integration-test"]);
const MVN_DANGEROUS_FLAGS = [
  "-f",
  "--file",
  "-s",
  "--settings",
  "-gs",
  "--global-settings",
] as const;
const GRADLE_TEST_TASKS = new Set(["test", "check", "jvmTest", "connectedCheck"]);
const GRADLE_DANGEROUS_FLAGS = [
  "-I",
  "--init-script",
  "-b",
  "--build-file",
  "-c",
  "--settings-file",
  "-p",
  "--project-dir",
] as const;
const CTEST_FORBIDDEN_FLAGS = [
  "--build-and-test",
  "--build-run-dir",
  "--test-command",
  "-S",
  "--script",
] as const;
const SENSITIVE_CLI_FLAG_NAME_PATTERN =
  /^--[a-z0-9_-]*(?:token|secret|password|passwd|pwd|api[_-]?key|auth[_-]?key|access[_-]?key|private[_-]?key|signing[_-]?key|credential|bearer|jwt|session[_-]?id|session[_-]?key)[a-z0-9_-]*$/i;
const ADDITIONAL_SENSITIVE_CLI_FLAGS = new Set([
  "--authorization",
  "--cookie",
]);
const SENSITIVE_SECRET_KEY_PART_PATTERN =
  /(?:password|passwd|pwd|secret|api[_-]?key|auth[_-]?key|access[_-]?key|private[_-]?key|signing[_-]?key|session[_-]?id|session[_-]?key|session[_-]?token|refresh[_-]?token|access[_-]?token|auth[_-]?token|id[_-]?token|api[_-]?token|bearer[_-]?token|oauth[_-]?token|csrf[_-]?token|credential|credentials|bearer|jwt|cookie|authorization)/i;
const INLINE_CREDENTIAL_PATTERNS = [
  /Bearer\s+(?!\[REDACTED\])\S+/i,
  /sk-[A-Za-z0-9_-]{8,}/,
  /ghp_[A-Za-z0-9]{12,}/,
  /github_pat_[A-Za-z0-9_]{12,}/,
  /AKIA[0-9A-Z]{16}/,
  /:\/\/[^/\s:@]+:(?!\[REDACTED\])[^/\s@]+@/,
] as const;
const INLINE_KEY_ASSIGNMENT_PATTERN =
  /(?:^|[\s,{(\["'`?&])([A-Za-z][A-Za-z0-9_-]*)["'`]?\s*[:=]/gi;
const REDACTED_VALUE_PREFIX_PATTERN = /^\[redacted\](?=$|[\s,'"`}\]])/i;
const BASIC_AUTH_CREDENTIAL_PATTERN = /\b(Basic)\s+(\S+)/gi;
const BASIC_AUTHORIZATION_PREFIX_PATTERN = /\bauthorization\s*[:=]\s*["']?\s*$/i;
const BASE64_TOKEN_PREFIX_PATTERN = /^[A-Za-z0-9+/]+={0,2}/;
const BASE64_TOKEN_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const INLINE_SENSITIVE_CLI_FLAG_PATTERN =
  /(?:^|[\s"'(\[])(--[a-z0-9_-]*(?:token|secret|password|passwd|pwd|api[_-]?key|auth[_-]?key|access[_-]?key|private[_-]?key|signing[_-]?key|credential|bearer|jwt|session[_-]?id|session[_-]?key)[a-z0-9_-]*|--auth|--authorization|--cookie)(?:=|\s+)([^\s,'"`}\]]+)/gi;
const INLINE_QUOTED_SENSITIVE_CLI_FLAG_PATTERN =
  /(?:^|[\s"'(\[])(--[a-z0-9_-]*(?:token|secret|password|passwd|pwd|api[_-]?key|auth[_-]?key|access[_-]?key|private[_-]?key|signing[_-]?key|credential|bearer|jwt|session[_-]?id|session[_-]?key)[a-z0-9_-]*|--auth|--authorization|--cookie)(?:=|\s+)["']([^"']+)["']/gi;

export interface ValidateApprovedTddCommandOptions {
  trustedExecutablePaths?: readonly string[];
}

export interface ClassifyTddFailFirstResultInput {
  baseCommitSha: string;
  promiseChecks: readonly TddPromiseCheckResult[];
  regressionChecks: readonly TddRegressionCheckResult[];
  baseCommitVerified?: boolean;
  workingTreeClean?: boolean;
  requireCleanGit?: boolean;
  postRunClean?: boolean;
}

export interface CanUnlockFeatureExecutionParams {
  routeKind: RouteKind;
  criticVerdict: SpecCriticVerdictStatus;
  tddLockStatus: TddLockStatus;
  dfaPassed: boolean;
}

type ApprovedTddCommandValidation =
  | { ok: true; executable: string }
  | { ok: false; reason: string };

type PromiseChecksValidation =
  | { ok: true; checks: TddCommandSpec[] }
  | { ok: false; reason: string };

export type ParsedNodeArgv =
  | {
    ok: false;
    reason: "node_inline_or_code_loading_flag_forbidden" | "node_flag_not_allowed" | "node_test_reporter_not_allowed";
  }
  | { ok: true; mode: "test_runner"; testTargets: string[] }
  | { ok: true; mode: "script"; scriptPath: string | undefined; scriptArgs: string[] };

export interface VerifyTddReceiptEvidenceInput {
  receipt: TddFailFirstHostOutput;
  expectedPromises: readonly ValidationPromise[];
  expectedRegressionChecks?: readonly TddCommandSpec[];
  expectedAttemptSeq?: number;
  requireExpectedRegressionChecks?: boolean;
  pinnedBaselineCommitSha?: string | null;
  requireCleanGit?: boolean;
}

export interface VerifyTddReceiptEvidenceResult {
  status: "red_confirmed" | "green_violation" | "runner_error";
  validForRedUnlock: boolean;
  failureReasons: string[];
}

function promiseCheckName(check: TddPromiseCheckResult): string {
  const promiseId = check.promiseId.trim();
  return promiseId === "" ? check.command : promiseId;
}

function regressionCheckName(check: TddRegressionCheckResult): string {
  const label = check.label.trim();
  return label === "" ? check.command : label;
}

function describePromiseRunnerFailure(check: TddPromiseCheckResult): string {
  const name = promiseCheckName(check);
  if (!check.launched) {
    return `${name} (not launched)`;
  }
  if (check.timedOut) {
    return `${name} (timed out)`;
  }
  return `${name} (missing exit code)`;
}

function describeRegressionRunnerFailure(check: TddRegressionCheckResult): string {
  const name = regressionCheckName(check);
  if (!check.launched) {
    return `${name} (not launched)`;
  }
  if (check.timedOut) {
    return `${name} (timed out)`;
  }
  return `${name} (exit code ${String(check.exitCode)})`;
}

function isPromiseRunnerFailure(check: TddPromiseCheckResult): boolean {
  return !check.launched || check.timedOut || check.exitCode === null;
}

function isRegressionRunnerFailure(check: TddRegressionCheckResult): boolean {
  return !check.launched || check.timedOut || check.exitCode !== 0;
}

function executableBasename(rawExecutable: string): string {
  const lower = rawExecutable.trim().toLowerCase();
  const separatorIndex = Math.max(lower.lastIndexOf("/"), lower.lastIndexOf("\\"));
  let basename = lower.slice(separatorIndex + 1);
  while (/\.(?:exe|cmd|bat)$/.test(basename)) {
    basename = basename.replace(/\.(?:exe|cmd|bat)$/, "");
  }
  return basename;
}

function isWorkspaceConfinedRelativePath(value: string): boolean {
  if (value.trim() === "" || value !== value.trim()) {
    return false;
  }
  if (value.startsWith("/") || value.startsWith("\\")) {
    return false;
  }
  if (/^[a-zA-Z]:/.test(value)) {
    return false;
  }
  const normalized = value.replace(/\\/g, "/");
  return !normalized.split("/").some(segment => segment === "..");
}

function isNodeTestScriptPath(value: string): boolean {
  if (!isWorkspaceConfinedRelativePath(value)) {
    return false;
  }
  const segments = value.replace(/\\/g, "/").split("/").filter(segment => segment !== "" && segment !== ".");
  const basename = segments[segments.length - 1] ?? "";
  if (!/\.(?:js|mjs|cjs|ts|mts|cts)$/i.test(basename)) {
    return false;
  }
  if (/(?:^|[._-])(?:test|spec)\.(?:js|mjs|cjs|ts|mts|cts)$/i.test(basename)) {
    return true;
  }
  return segments
    .slice(0, -1)
    .some(segment => ["test", "tests", "__tests__"].includes(segment.toLowerCase()));
}

function isForbiddenNodeFlag(argument: string): boolean {
  if (argument === "-C" || argument.startsWith("-C=")) {
    return false;
  }
  return [...NODE_FORBIDDEN_FLAGS].some(flag => matchesFlag(argument, flag));
}

function hasPathTraversalSegment(argument: string): boolean {
  return argument.replace(/\\/g, "/").split("/").some(segment => segment === "..");
}

function isAbsoluteLikePath(value: string): boolean {
  return value.startsWith("/") || value.startsWith("\\") || /^[a-zA-Z]:/.test(value);
}

function matchesFlag(argument: string, flag: string): boolean {
  const lower = argument.toLowerCase();
  const normalizedFlag = flag.toLowerCase();
  return lower === normalizedFlag || lower.startsWith(normalizedFlag + "=");
}

function matchesAnyFlag(argument: string, flags: readonly string[]): boolean {
  return flags.some(flag => matchesFlag(argument, flag));
}

function isRedactedSecretValue(value: string | undefined): boolean {
  return value !== undefined && value.trim().toLowerCase() === "[redacted]";
}

function isRedactedSecretPatternMatch(
  text: string,
  match: RegExpExecArray,
  valueIndex: number,
): boolean {
  const value = match[valueIndex];
  if (isRedactedSecretValue(value)) {
    return true;
  }
  if (value === undefined || value.trim().toLowerCase() !== "[redacted") {
    return false;
  }
  const remainder = text.slice(match.index + match[0].length);
  return /^\](?=$|[\s,'"`}\]])/.test(remainder);
}

function isSensitiveSecretKeyName(key: string): boolean {
  const lower = key.toLowerCase();
  return lower === "token" || lower === "auth" || SENSITIVE_SECRET_KEY_PART_PATTERN.test(key);
}

function readInlineAssignmentValue(
  text: string,
  startIndex: number,
): { value: string; endIndex: number } | null {
  let index = startIndex;
  while (index < text.length && /\s/.test(text[index] as string)) {
    index += 1;
  }
  if (index >= text.length) {
    return null;
  }
  if (REDACTED_VALUE_PREFIX_PATTERN.test(text.slice(index))) {
    return { value: "[REDACTED]", endIndex: index + "[REDACTED]".length };
  }
  const openingQuote = text[index];
  if (openingQuote === "\"" || openingQuote === "'" || openingQuote === "`") {
    const closingQuoteIndex = text.indexOf(openingQuote, index + 1);
    if (closingQuoteIndex === -1 || closingQuoteIndex === index + 1) {
      return null;
    }
    return {
      value: text.slice(index + 1, closingQuoteIndex),
      endIndex: closingQuoteIndex + 1,
    };
  }

  let endIndex = index;
  while (endIndex < text.length && !/[\s,'"`}\]]/.test(text[endIndex] as string)) {
    endIndex += 1;
  }
  if (endIndex === index) {
    return null;
  }
  return { value: text.slice(index, endIndex), endIndex };
}

function containsSensitiveKeyValueAssignment(text: string): boolean {
  INLINE_KEY_ASSIGNMENT_PATTERN.lastIndex = 0;
  let assignmentMatch: RegExpExecArray | null;
  while ((assignmentMatch = INLINE_KEY_ASSIGNMENT_PATTERN.exec(text)) !== null) {
    if (!isSensitiveSecretKeyName(assignmentMatch[1] as string)) {
      continue;
    }
    const assignmentValue = readInlineAssignmentValue(text, INLINE_KEY_ASSIGNMENT_PATTERN.lastIndex);
    if (
      assignmentValue !== null &&
      assignmentValue.value.trim() !== "" &&
      !isRedactedSecretValue(assignmentValue.value)
    ) {
      INLINE_KEY_ASSIGNMENT_PATTERN.lastIndex = 0;
      return true;
    }
  }
  INLINE_KEY_ASSIGNMENT_PATTERN.lastIndex = 0;
  return false;
}

function decodeBase64Utf8(token: string): string | null {
  if (!BASE64_TOKEN_PATTERN.test(token)) {
    return null;
  }
  const paddingIndex = token.indexOf("=");
  const core = paddingIndex === -1 ? token : token.slice(0, paddingIndex);
  if (core.length < 4 || core.length % 4 === 1) {
    return null;
  }
  const requiredPadding = (4 - (core.length % 4)) % 4;
  const actualPadding = paddingIndex === -1 ? 0 : token.length - paddingIndex;
  if (actualPadding !== 0 && actualPadding !== requiredPadding) {
    return null;
  }
  try {
    const binary = atob(core + "=".repeat(requiredPadding));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

function isBasicCredentialToken(token: string): boolean {
  const tokenPrefix = BASE64_TOKEN_PREFIX_PATTERN.exec(token)?.[0];
  if (tokenPrefix === undefined) {
    return false;
  }
  const decoded = decodeBase64Utf8(tokenPrefix);
  if (decoded === null) {
    return false;
  }
  const separatorIndex = decoded.indexOf(":");
  return separatorIndex > 0 && separatorIndex < decoded.length - 1;
}

function containsBasicAuthCredential(text: string): boolean {
  BASIC_AUTH_CREDENTIAL_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BASIC_AUTH_CREDENTIAL_PATTERN.exec(text)) !== null) {
    const token = match[2] as string;
    const prefix = text.slice(0, match.index);
    if (
      !isRedactedSecretValue(token) &&
      (BASIC_AUTHORIZATION_PREFIX_PATTERN.test(prefix) || isBasicCredentialToken(token))
    ) {
      BASIC_AUTH_CREDENTIAL_PATTERN.lastIndex = 0;
      return true;
    }
  }
  BASIC_AUTH_CREDENTIAL_PATTERN.lastIndex = 0;
  return false;
}

export function redactBasicAuthCredentials(text: string): string {
  BASIC_AUTH_CREDENTIAL_PATTERN.lastIndex = 0;
  const redacted = text.replace(
    BASIC_AUTH_CREDENTIAL_PATTERN,
    (match: string, _scheme: string, token: string, offset: number, fullText: string) => {
      const prefix = fullText.slice(0, offset);
      if (
        isRedactedSecretValue(token) ||
        (!BASIC_AUTHORIZATION_PREFIX_PATTERN.test(prefix) && !isBasicCredentialToken(token))
      ) {
        return match;
      }
      return match.slice(0, match.length - token.length) + "[REDACTED]";
    },
  );
  BASIC_AUTH_CREDENTIAL_PATTERN.lastIndex = 0;
  return redacted;
}

function isSensitiveCliFlagName(flagName: string): boolean {
  const lower = flagName.toLowerCase();
  return SENSITIVE_CLI_FLAG_NAME_PATTERN.test(lower) || ADDITIONAL_SENSITIVE_CLI_FLAGS.has(lower);
}

function sensitiveCliFlagReason(flagName: string): string {
  return "sensitive_cli_flag:" + flagName.toLowerCase();
}

export function containsInlineSecretText(text: string): string | null {
  if (
    INLINE_CREDENTIAL_PATTERNS.some(pattern => pattern.test(text)) ||
    containsBasicAuthCredential(text)
  ) {
    return "inline_credential_pattern";
  }

  if (containsSensitiveKeyValueAssignment(text)) {
    return "inline_credential_pattern";
  }

  INLINE_SENSITIVE_CLI_FLAG_PATTERN.lastIndex = 0;
  let flagMatch: RegExpExecArray | null;
  while ((flagMatch = INLINE_SENSITIVE_CLI_FLAG_PATTERN.exec(text)) !== null) {
    if (!isRedactedSecretPatternMatch(text, flagMatch, 2)) {
      INLINE_SENSITIVE_CLI_FLAG_PATTERN.lastIndex = 0;
      return sensitiveCliFlagReason(flagMatch[1] as string);
    }
  }
  INLINE_SENSITIVE_CLI_FLAG_PATTERN.lastIndex = 0;

  INLINE_QUOTED_SENSITIVE_CLI_FLAG_PATTERN.lastIndex = 0;
  let quotedFlagMatch: RegExpExecArray | null;
  while ((quotedFlagMatch = INLINE_QUOTED_SENSITIVE_CLI_FLAG_PATTERN.exec(text)) !== null) {
    if (!isRedactedSecretPatternMatch(text, quotedFlagMatch, 2)) {
      INLINE_QUOTED_SENSITIVE_CLI_FLAG_PATTERN.lastIndex = 0;
      return sensitiveCliFlagReason(quotedFlagMatch[1] as string);
    }
  }
  INLINE_QUOTED_SENSITIVE_CLI_FLAG_PATTERN.lastIndex = 0;
  return null;
}

export function containsInlineSecretArgv(argv: readonly string[]): string | null {
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] as string;
    const textReason = containsInlineSecretText(argument);
    if (textReason !== null) {
      return textReason;
    }

    const equalsIndex = argument.indexOf("=");
    const flagName = (equalsIndex === -1 ? argument : argument.slice(0, equalsIndex)).toLowerCase();
    const inlineValue = equalsIndex === -1 ? undefined : argument.slice(equalsIndex + 1);
    const nextValue = argv[index + 1];
    if (flagName === "-p" || flagName === "--auth") {
      const value = inlineValue ?? nextValue;
      if (!isRedactedSecretValue(value) && value !== undefined && value.trim() !== "") {
        return sensitiveCliFlagReason(flagName);
      }
      continue;
    }
    if (!isSensitiveCliFlagName(flagName)) {
      continue;
    }
    if (inlineValue !== undefined) {
      if (inlineValue.trim() !== "" && !isRedactedSecretValue(inlineValue)) {
        return sensitiveCliFlagReason(flagName);
      }
      continue;
    }
    if (isRedactedSecretValue(nextValue)) {
      continue;
    }
    return sensitiveCliFlagReason(flagName);
  }
  return null;
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === Object.prototype || prototype === null;
}

export function findInlineSecretInUnknown(value: unknown, maxDepth = 12): string | null {
  const seenObjects = new Set<object>();

  function visit(current: unknown, depth: number): string | null {
    if (depth > maxDepth || current === null || current === undefined) {
      return null;
    }
    if (typeof current === "string") {
      return containsInlineSecretText(current);
    }
    if (Array.isArray(current)) {
      if (seenObjects.has(current)) {
        return null;
      }
      seenObjects.add(current);
      for (const item of current) {
        const nestedReason = visit(item, depth + 1);
        if (nestedReason !== null) {
          return nestedReason;
        }
      }
      return null;
    }
    if (typeof current !== "object" || !isPlainObject(current)) {
      return null;
    }
    if (seenObjects.has(current)) {
      return null;
    }
    seenObjects.add(current);

    for (const [key, child] of Object.entries(current)) {
      if (
        isSensitiveSecretKeyName(key) &&
        typeof child === "string" &&
        child.trim() !== "" &&
        child.trim().toLowerCase() !== "[redacted]"
      ) {
        return "sensitive_object_key:" + key;
      }
      if (
        (key === "argv" || key === "checkArgv") &&
        Array.isArray(child) &&
        child.every(item => typeof item === "string")
      ) {
        const argvReason = containsInlineSecretArgv(child as string[]);
        if (argvReason !== null) {
          return argvReason;
        }
      }
      const nestedReason = visit(child, depth + 1);
      if (nestedReason !== null) {
        return nestedReason;
      }
    }
    return null;
  }

  return visit(value, 0);
}

function flagValue(args: readonly string[], index: number): string | undefined {
  const argument = args[index];
  if (argument === undefined) {
    return undefined;
  }
  const equalsIndex = argument.indexOf("=");
  if (equalsIndex >= 0) {
    return argument.slice(equalsIndex + 1);
  }
  return args[index + 1];
}

function firstNonFlagArgumentIndex(args: readonly string[]): number | undefined {
  const index = args.findIndex(argument => !argument.startsWith("-"));
  return index === -1 ? undefined : index;
}

function firstNonFlagArgument(args: readonly string[]): string | undefined {
  const index = firstNonFlagArgumentIndex(args);
  return index === undefined ? undefined : args[index];
}

function nestedRunnerIndex(
  args: readonly string[],
  dangerousFlags: readonly string[],
  safeBooleanFlags: ReadonlySet<string>,
): { ok: true; index: number } | { ok: false; reason: string } {
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] as string;
    if (argument === "--") {
      return index + 1 < args.length
        ? { ok: true, index: index + 1 }
        : { ok: false, reason: "missing_nested_runner" };
    }
    if (!argument.startsWith("-")) {
      return { ok: true, index };
    }
    if (matchesAnyFlag(argument, dangerousFlags)) {
      return { ok: false, reason: "dangerous_nested_runner_flag" };
    }
    const flagName = argument.split("=", 1)[0]?.toLowerCase() ?? "";
    if (!safeBooleanFlags.has(flagName)) {
      return { ok: false, reason: "unsupported_nested_runner_option" };
    }
  }
  return { ok: false, reason: "missing_nested_runner" };
}

function validateTestRunnerArguments(
  args: readonly string[],
  runner: string,
  executable: string,
): ApprovedTddCommandValidation {
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] as string;
    if (matchesAnyFlag(argument, RUNNER_INLINE_OR_LOADING_FLAGS)) {
      return { ok: false, reason: runner + "_inline_or_code_loading_flag_forbidden" };
    }
    if (!matchesAnyFlag(argument, RUNNER_PATH_VALUE_FLAGS)) {
      continue;
    }
    const value = flagValue(args, index);
    if (
      value === undefined ||
      value.trim() === "" ||
      value.startsWith("-") ||
      isAbsoluteLikePath(value) ||
      hasPathTraversalSegment(value)
    ) {
      return { ok: false, reason: runner + "_config_path_escapes_workspace" };
    }
  }
  return { ok: true, executable };
}

function validateNpxArgv(argv: readonly string[], executable: string): ApprovedTddCommandValidation {
  const args = argv.slice(1);
  if (args.some(argument => matchesAnyFlag(argument, NPX_ANYWHERE_DANGEROUS_FLAGS))) {
    return { ok: false, reason: "npx_package_or_shell_flag_forbidden" };
  }
  const runnerLookup = nestedRunnerIndex(args, NPX_DANGEROUS_FLAGS, NPX_SAFE_BOOLEAN_FLAGS);
  if (!runnerLookup.ok) {
    return { ok: false, reason: "npx_" + runnerLookup.reason };
  }
  const runnerIndex = runnerLookup.index;
  const runner = (args[runnerIndex] as string).toLowerCase();
  if (!TEST_RUNNER_NAMES.has(runner)) {
    return { ok: false, reason: "npx_requires_approved_test_runner" };
  }
  return validateTestRunnerArguments(args.slice(runnerIndex + 1), runner, executable);
}

type NodeOptionValidation =
  | { ok: true; consumesNext: boolean }
  | {
    ok: false;
    reason: "node_inline_or_code_loading_flag_forbidden" | "node_flag_not_allowed" | "node_test_reporter_not_allowed";
  };

function validateNodeOption(argument: string, nextArgument?: string): NodeOptionValidation {
  if (isForbiddenNodeFlag(argument)) {
    return { ok: false, reason: "node_inline_or_code_loading_flag_forbidden" };
  }
  const flagName = argument.split("=", 1)[0]?.toLowerCase() ?? "";
  const hasInlineValue = argument.includes("=");
  if (NODE_SAFE_BOOLEAN_FLAGS.has(flagName) && !hasInlineValue) {
    return { ok: true, consumesNext: false };
  }
  if (NODE_SAFE_VALUE_FLAGS.has(flagName)) {
    if (flagName === "--test-reporter") {
      const reporter = hasInlineValue ? argument.slice(argument.indexOf("=") + 1) : nextArgument;
      if (reporter === undefined || !NODE_BUILTIN_TEST_REPORTERS.has(reporter)) {
        return { ok: false, reason: "node_test_reporter_not_allowed" };
      }
    }
    return { ok: true, consumesNext: !hasInlineValue };
  }
  return { ok: false, reason: "node_flag_not_allowed" };
}

function nodeValueFlagConsumesNext(argument: string): boolean {
  const flagName = argument.split("=", 1)[0]?.toLowerCase() ?? "";
  return !argument.includes("=") && NODE_SAFE_VALUE_FLAGS.has(flagName);
}

function validateNodeOptionsInTestRunnerMode(
  args: readonly string[],
): { ok: true } | {
  ok: false;
  reason: "node_inline_or_code_loading_flag_forbidden" | "node_flag_not_allowed" | "node_test_reporter_not_allowed";
} {
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] as string;
    if (argument === "--") {
      return { ok: true };
    }
    if (!argument.startsWith("-")) {
      continue;
    }
    const validation = validateNodeOption(argument, args[index + 1]);
    if (!validation.ok) {
      return validation;
    }
    if (validation.consumesNext) {
      index += 1;
    }
  }
  return { ok: true };
}

function collectNodeTestTargets(args: readonly string[], testFlagIndex: number): string[] {
  const targets: string[] = [];
  let afterDoubleDash = false;
  for (let index = testFlagIndex + 1; index < args.length; index += 1) {
    const argument = args[index] as string;
    if (argument === "--" && !afterDoubleDash) {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && argument.startsWith("-")) {
      if (nodeValueFlagConsumesNext(argument)) {
        index += 1;
      }
      continue;
    }
    targets.push(argument);
  }
  return targets;
}

export function parseNodeArgv(argv: readonly string[]): ParsedNodeArgv {
  const args = argv.slice(1);
  let firstPositionalIndex: number | undefined;
  let doubleDashIndex: number | undefined;
  let testFlagIndex: number | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] as string;
    if (argument === "--") {
      doubleDashIndex = index;
      break;
    }
    if (!argument.startsWith("-")) {
      firstPositionalIndex = index;
      break;
    }
    const validation = validateNodeOption(argument, args[index + 1]);
    if (!validation.ok) {
      return validation;
    }
    if (argument.split("=", 1)[0]?.toLowerCase() === "--test" && testFlagIndex === undefined) {
      testFlagIndex = index;
    }
    if (validation.consumesNext) {
      index += 1;
    }
  }

  if (
    testFlagIndex !== undefined &&
    (firstPositionalIndex === undefined || testFlagIndex < firstPositionalIndex)
  ) {
    const testRunnerOptions = validateNodeOptionsInTestRunnerMode(args);
    if (!testRunnerOptions.ok) {
      return testRunnerOptions;
    }
    return {
      ok: true,
      mode: "test_runner",
      testTargets: collectNodeTestTargets(args, testFlagIndex),
    };
  }

  if (firstPositionalIndex !== undefined) {
    return {
      ok: true,
      mode: "script",
      scriptPath: args[firstPositionalIndex],
      scriptArgs: args.slice(firstPositionalIndex + 1),
    };
  }

  if (doubleDashIndex !== undefined) {
    return {
      ok: true,
      mode: "script",
      scriptPath: args[doubleDashIndex + 1],
      scriptArgs: args.slice(doubleDashIndex + 2),
    };
  }

  return {
    ok: true,
    mode: "script",
    scriptPath: undefined,
    scriptArgs: [],
  };
}

function validateNodeArgv(argv: readonly string[], executable: string): ApprovedTddCommandValidation {
  const args = argv.slice(1);
  if (args.length === 0) {
    return { ok: false, reason: "node_requires_test_or_script_argument" };
  }

  const parsed = parseNodeArgv(argv);
  if (!parsed.ok) {
    return { ok: false, reason: parsed.reason };
  }
  if (parsed.mode === "test_runner") {
    const invalidTestPath = parsed.testTargets.find(target => !isWorkspaceConfinedRelativePath(target));
    if (invalidTestPath !== undefined) {
      return { ok: false, reason: "node_test_path_escapes_workspace" };
    }
    return { ok: true, executable };
  }

  if (parsed.scriptPath === undefined || !isNodeTestScriptPath(parsed.scriptPath)) {
    return { ok: false, reason: "node_requires_workspace_confined_test_script" };
  }
  return { ok: true, executable };
}

function validatePackageManagerArgv(argv: readonly string[], executable: string): ApprovedTddCommandValidation {
  const args = argv.slice(1);
  if (args.some(argument => matchesAnyFlag(argument, PACKAGE_MANAGER_DANGEROUS_FLAGS))) {
    return { ok: false, reason: executable + "_shell_or_eval_flag_forbidden" };
  }
  const runnerArgumentValidation = validateTestRunnerArguments(args, executable, executable);
  if (!runnerArgumentValidation.ok) {
    return runnerArgumentValidation;
  }

  const subcommand = argv[1]?.toLowerCase();
  if (subcommand !== undefined && PACKAGE_TEST_SUBCOMMANDS.has(subcommand)) {
    return { ok: true, executable };
  }

  if (subcommand === "run") {
    const scriptName = firstNonFlagArgument(argv.slice(2))?.toLowerCase();
    if (
      scriptName !== undefined &&
      PACKAGE_RUN_SCRIPT_NAME_PATTERN.test(scriptName)
    ) {
      return { ok: true, executable };
    }
    return { ok: false, reason: executable + "_run_script_is_not_test_related" };
  }

  if (subcommand === "exec" || subcommand === "dlx") {
    const execArgs = argv.slice(2);
    const runnerLookup = nestedRunnerIndex(
      execArgs,
      PACKAGE_MANAGER_DANGEROUS_FLAGS,
      PACKAGE_EXEC_SAFE_BOOLEAN_FLAGS,
    );
    if (!runnerLookup.ok) {
      return { ok: false, reason: executable + "_exec_" + runnerLookup.reason };
    }
    const runnerIndex = runnerLookup.index;
    const runner = execArgs[runnerIndex]?.toLowerCase();
    if (runner === undefined || !TEST_RUNNER_NAMES.has(runner)) {
      return { ok: false, reason: executable + "_exec_requires_approved_test_runner" };
    }
    return validateTestRunnerArguments(execArgs.slice(runnerIndex + 1), runner, executable);
  }

  return { ok: false, reason: executable + "_requires_test_subcommand" };
}

const MAVEN_VALUE_TAKING_FLAGS = new Set(["-T", "-P", "-pl", "--projects"]);
const GRADLE_VALUE_TAKING_FLAGS = new Set([
  "--tests",
  "--console",
  "--warning-mode",
  "--priority",
  "--max-workers",
]);

function buildToolGoalArguments(args: readonly string[], executable: string): string[] {
  const valueTakingFlags = executable === "mvn" ? MAVEN_VALUE_TAKING_FLAGS : GRADLE_VALUE_TAKING_FLAGS;
  const goals: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] as string;
    if (!argument.startsWith("-")) {
      goals.push(argument);
      continue;
    }
    const flagName = argument.split("=", 1)[0] ?? argument;
    if (valueTakingFlags.has(flagName) && !argument.includes("=")) {
      index += 1;
    }
  }
  return goals;
}

function validateStrictBuildToolArgv(
  argv: readonly string[],
  executable: string,
  allowedGoals: ReadonlySet<string>,
  dangerousFlags: readonly string[],
): ApprovedTddCommandValidation {
  const args = argv.slice(1);
  if (args.some(argument => matchesAnyFlag(argument, dangerousFlags))) {
    return { ok: false, reason: executable + "_dangerous_build_file_or_settings_flag_forbidden" };
  }
  if (
    executable === "mvn" &&
    args.some(argument => {
      const lower = argument.toLowerCase();
      return lower === "-dexec" || lower.startsWith("-dexec.");
    })
  ) {
    return { ok: false, reason: "mvn_exec_property_forbidden" };
  }

  const goals = buildToolGoalArguments(args, executable);
  if (goals.length === 0 || goals.some(goal => !allowedGoals.has(goal))) {
    return { ok: false, reason: executable + "_requires_test_goal" };
  }
  return { ok: true, executable };
}

function validatePytestArgv(argv: readonly string[], executable: string): ApprovedTddCommandValidation {
  const args = argv.slice(1);
  if (args.some(argument => matchesAnyFlag(argument, PYTEST_FORBIDDEN_FLAGS))) {
    return { ok: false, reason: "pytest_config_or_python_loading_flag_forbidden" };
  }
  return { ok: true, executable };
}

function validateCtestArgv(argv: readonly string[], executable: string): ApprovedTddCommandValidation {
  const args = argv.slice(1);
  if (args.some(argument => matchesAnyFlag(argument, CTEST_FORBIDDEN_FLAGS))) {
    return { ok: false, reason: "ctest_script_or_custom_test_command_forbidden" };
  }
  return { ok: true, executable };
}

function validateGoArgv(argv: readonly string[], executable: string): ApprovedTddCommandValidation {
  if (argv[1] !== "test") {
    return { ok: false, reason: executable + "_requires_test_subcommand" };
  }
  if (argv.slice(2).some(argument => matchesFlag(argument, "-exec"))) {
    return { ok: false, reason: "go_exec_wrapper_forbidden" };
  }
  return { ok: true, executable };
}

function validateCargoArgv(argv: readonly string[], executable: string): ApprovedTddCommandValidation {
  if (argv[1] !== "test") {
    return { ok: false, reason: executable + "_requires_test_subcommand" };
  }
  if (argv.slice(1).some(argument => matchesFlag(argument, "--config"))) {
    return { ok: false, reason: "cargo_config_override_forbidden" };
  }
  return { ok: true, executable };
}

export function validateApprovedTddCommand(
  argv: readonly string[],
  options?: ValidateApprovedTddCommandOptions,
): ApprovedTddCommandValidation {
  if (argv.length === 0) {
    return { ok: false, reason: "empty_argv" };
  }
  const rawExecutable = argv[0] ?? "";
  if ((rawExecutable.includes("/") || rawExecutable.includes("\\")) &&
    options?.trustedExecutablePaths?.includes(rawExecutable) !== true) {
    return { ok: false, reason: "executable_path_not_allowed" };
  }
  if (argv.some(argument => argument.includes("\0"))) {
    return { ok: false, reason: "argument_contains_nul_byte" };
  }
  if (argv.some(hasPathTraversalSegment)) {
    return { ok: false, reason: "argument_contains_path_traversal" };
  }

  const executable = executableBasename(rawExecutable);
  if (executable === "") {
    return { ok: false, reason: "empty_executable" };
  }
  if (FORBIDDEN_WRAPPER_EXECUTABLES.has(executable)) {
    return { ok: false, reason: "shell_or_unsafe_wrapper_forbidden" };
  }
  if (!APPROVED_EXECUTABLE_SET.has(executable)) {
    return { ok: false, reason: "executable_not_approved" };
  }
  if (containsInlineSecretArgv(argv) !== null) {
    return { ok: false, reason: "inline_secret_in_command" };
  }
  if (argv.slice(1).some(argument => matchesAnyFlag(argument, GLOBAL_INLINE_OR_LOADING_FLAGS))) {
    return { ok: false, reason: "global_inline_or_code_loading_flag_forbidden" };
  }

  if (executable === "node") {
    return validateNodeArgv(argv, executable);
  }
  if (executable === "npm" || executable === "pnpm" || executable === "yarn" || executable === "bun") {
    return validatePackageManagerArgv(argv, executable);
  }
  if (executable === "npx") {
    return validateNpxArgv(argv, executable);
  }
  if (TEST_RUNNER_NAMES.has(executable)) {
    return validateTestRunnerArguments(argv.slice(1), executable, executable);
  }
  if (executable === "go") {
    return validateGoArgv(argv, executable);
  }
  if (executable === "cargo") {
    return validateCargoArgv(argv, executable);
  }
  if (executable === "dotnet" && argv[1] !== "test") {
    return { ok: false, reason: executable + "_requires_test_subcommand" };
  }
  if (executable === "mvn") {
    return validateStrictBuildToolArgv(argv, executable, MVN_TEST_GOALS, MVN_DANGEROUS_FLAGS);
  }
  if (executable === "gradle") {
    return validateStrictBuildToolArgv(argv, executable, GRADLE_TEST_TASKS, GRADLE_DANGEROUS_FLAGS);
  }
  if (executable === "ctest") {
    return validateCtestArgv(argv, executable);
  }
  if (executable === "pytest") {
    return validatePytestArgv(argv, executable);
  }
  return { ok: true, executable };
}

function contractArgv(promise: ValidationPromise): string[] {
  return [promise.checkCommand, ...promise.checkArgv];
}

function sameArgv(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function validateContractCommand(
  promiseId: string,
  argv: readonly string[],
  options?: ValidateApprovedTddCommandOptions,
): { ok: true } | { ok: false; reason: string } {
  const validation = validateApprovedTddCommand(argv, options);
  if (!validation.ok) {
    return {
      ok: false,
      reason: "invalid_tdd_command:" + promiseId + ":" + validation.reason,
    };
  }
  return { ok: true };
}

export function validatePromiseChecksAgainstContract(
  validationContract: readonly ValidationPromise[],
  suppliedChecks?: readonly TddCommandSpec[],
  options?: ValidateApprovedTddCommandOptions,
): PromiseChecksValidation {
  const requiredPromises = validationContract.filter(promise => promise.mustFailBeforeWork);
  if (requiredPromises.length === 0) {
    return { ok: false, reason: "validation_contract_missing_must_fail_promises" };
  }

  if (suppliedChecks === undefined) {
    const checks: TddCommandSpec[] = [];
    for (const promise of requiredPromises) {
      const argv = contractArgv(promise);
      const commandValidation = validateContractCommand(promise.promiseId, argv, options);
      if (!commandValidation.ok) {
        return commandValidation;
      }
      checks.push({
        promiseId: promise.promiseId,
        label: promise.promiseId,
        argv,
        ...(promise.cwdRelative === undefined ? {} : { cwdRelative: promise.cwdRelative }),
        timeoutMs: 15000,
      });
    }
    return { ok: true, checks };
  }

  const requiredById = new Map(requiredPromises.map(promise => [promise.promiseId, promise]));
  const suppliedCounts = new Map<string, number>();
  const unknownPromiseIds: string[] = [];
  for (const check of suppliedChecks) {
    const promiseId = check.promiseId;
    if (promiseId === undefined || !requiredById.has(promiseId)) {
      unknownPromiseIds.push(promiseId ?? "<missing>");
      continue;
    }
    suppliedCounts.set(promiseId, (suppliedCounts.get(promiseId) ?? 0) + 1);
  }
  if (unknownPromiseIds.length > 0) {
    return { ok: false, reason: "unknown_tdd_promise_ids:" + unknownPromiseIds.sort().join(",") };
  }

  const duplicatePromiseIds = [...suppliedCounts.entries()]
    .filter(([_promiseId, count]) => count !== 1)
    .map(([promiseId]) => promiseId)
    .sort();
  if (duplicatePromiseIds.length > 0) {
    return { ok: false, reason: "duplicate_tdd_promise_ids:" + duplicatePromiseIds.join(",") };
  }

  const missingPromiseIds = requiredPromises
    .map(promise => promise.promiseId)
    .filter(promiseId => (suppliedCounts.get(promiseId) ?? 0) === 0)
    .sort();
  if (missingPromiseIds.length > 0) {
    return { ok: false, reason: "missing_tdd_promise_ids:" + missingPromiseIds.join(",") };
  }

  for (const check of suppliedChecks) {
    const promiseId = check.promiseId as string;
    const promise = requiredById.get(promiseId) as ValidationPromise;
    const expectedArgv = contractArgv(promise);
    if (!sameArgv(check.argv, expectedArgv)) {
      return { ok: false, reason: "tdd_command_contract_mismatch:" + promiseId };
    }
    if ((check.cwdRelative ?? undefined) !== (promise.cwdRelative ?? undefined)) {
      return { ok: false, reason: "cwd_relative_mismatch: " + promiseId };
    }
    const commandValidation = validateContractCommand(promiseId, check.argv, options);
    if (!commandValidation.ok) {
      return commandValidation;
    }
  }

  return { ok: true, checks: suppliedChecks.map(check => ({ ...check, argv: [...check.argv] })) };
}

interface ExplicitRunnerFailure {
  checkName: string;
  reason: string;
}

function nonEmptyRunnerFailureReason(reason: string | null | undefined): string | undefined {
  return typeof reason === "string" && reason.trim() !== "" ? reason : undefined;
}

function explicitRunnerFailures(input: ClassifyTddFailFirstResultInput): ExplicitRunnerFailure[] {
  const failures: ExplicitRunnerFailure[] = [];
  for (const check of input.promiseChecks) {
    const reason = nonEmptyRunnerFailureReason(check.runnerFailureReason);
    if (reason !== undefined) {
      failures.push({ checkName: promiseCheckName(check), reason });
    }
  }
  for (const check of input.regressionChecks) {
    const reason = nonEmptyRunnerFailureReason(check.runnerFailureReason);
    if (reason !== undefined) {
      failures.push({ checkName: regressionCheckName(check), reason });
    }
  }
  return failures;
}

function environmentalFailureReasons(input: ClassifyTddFailFirstResultInput): string[] {
  const reasons: string[] = [];
  if (input.baseCommitVerified === false) {
    reasons.push("base_commit_unverified");
  }
  if (input.workingTreeClean === false) {
    reasons.push("working_tree_dirty");
  }
  if (input.postRunClean === false) {
    reasons.push("post_run_working_tree_dirty");
  }
  if (input.requireCleanGit === true && !isValidGitCommitSha(input.baseCommitSha)) {
    reasons.push("missing_git_head");
  }
  return reasons;
}

function withGitMetadata(
  output: TddFailFirstHostOutput,
  input: ClassifyTddFailFirstResultInput,
): TddFailFirstHostOutput {
  if (input.baseCommitVerified !== undefined) {
    output.baseCommitVerified = input.baseCommitVerified;
  }
  if (input.workingTreeClean !== undefined) {
    output.workingTreeClean = input.workingTreeClean;
  }
  if (input.postRunClean !== undefined) {
    output.postRunClean = input.postRunClean;
  }
  return output;
}

export function classifyTddFailFirstResult(
  input: ClassifyTddFailFirstResultInput,
): TddFailFirstHostOutput {
  const environmentFailures = environmentalFailureReasons(input);
  const explicitFailures = explicitRunnerFailures(input);
  if (environmentFailures.length > 0 || explicitFailures.length > 0) {
    const failureReasons = [...new Set([
      ...environmentFailures,
      ...explicitFailures.map(failure => failure.reason),
    ])];
    const summaryDetails = [
      ...environmentFailures,
      ...explicitFailures.map(failure => failure.checkName + " (" + failure.reason + ")"),
    ];
    return withGitMetadata({
      status: "runner_error",
      baseCommitSha: input.baseCommitSha,
      promiseChecks: [...input.promiseChecks],
      regressionChecks: [...input.regressionChecks],
      summary: "runner_error: " + summaryDetails.join("; "),
      failureReasons,
    }, input);
  }

  const promiseRunnerFailures = input.promiseChecks.filter(isPromiseRunnerFailure);
  const regressionRunnerFailures = input.regressionChecks.filter(isRegressionRunnerFailure);

  if (
    input.promiseChecks.length === 0 ||
    promiseRunnerFailures.length > 0 ||
    regressionRunnerFailures.length > 0
  ) {
    const summaryParts: string[] = [];
    if (input.promiseChecks.length === 0) {
      summaryParts.push("no promise checks were provided");
    }
    if (promiseRunnerFailures.length > 0) {
      summaryParts.push(
        "promise check runner failure: " +
          promiseRunnerFailures.map(describePromiseRunnerFailure).join(", "),
      );
    }
    if (regressionRunnerFailures.length > 0) {
      summaryParts.push(
        "regression check failure: " +
          regressionRunnerFailures.map(describeRegressionRunnerFailure).join(", "),
      );
    }
    return withGitMetadata({
      status: "runner_error",
      baseCommitSha: input.baseCommitSha,
      promiseChecks: [...input.promiseChecks],
      regressionChecks: [...input.regressionChecks],
      summary: `runner_error: ${summaryParts.join("; ")}`,
    }, input);
  }

  const greenViolations = input.promiseChecks.filter(check => check.exitCode === 0);
  if (greenViolations.length > 0) {
    return withGitMetadata({
      status: "green_violation",
      baseCommitSha: input.baseCommitSha,
      promiseChecks: [...input.promiseChecks],
      regressionChecks: [...input.regressionChecks],
      summary:
        "green_violation: promise check(s) passed on pre-change code: " +
        greenViolations.map(promiseCheckName).join(", "),
    }, input);
  }

  const regressionSummary = input.regressionChecks.length === 0
    ? "no regression checks were configured"
    : `all ${input.regressionChecks.length} regression check(s) passed`;
  return withGitMetadata({
    status: "red_confirmed",
    baseCommitSha: input.baseCommitSha,
    promiseChecks: [...input.promiseChecks],
    regressionChecks: [...input.regressionChecks],
    summary:
      `red_confirmed: all ${input.promiseChecks.length} promise check(s) failed on pre-change code; ` +
      `${regressionSummary}.`,
  }, input);
}

function extractMustFailPromises(
  promises: readonly ValidationPromise[],
): ValidationPromise[] {
  return promises.filter(promise => promise.mustFailBeforeWork);
}

function pushUniqueReason(reasons: string[], reason: string): void {
  if (!reasons.includes(reason)) {
    reasons.push(reason);
  }
}

function mergeReceiptFailureReasons(
  evidenceReasons: readonly string[],
  recomputedReasons: readonly string[] | undefined,
  receiptReasons: readonly string[] | undefined,
): string[] {
  const merged: string[] = [];
  for (const reason of [
    ...(receiptReasons ?? []),
    ...(recomputedReasons ?? []),
    ...evidenceReasons,
  ]) {
    pushUniqueReason(merged, reason);
  }
  const transportReasonIndex = merged.indexOf("host_transport_error");
  if (transportReasonIndex > 0) {
    merged.splice(transportReasonIndex, 1);
    merged.unshift("host_transport_error");
  }
  return merged;
}

function argvMatchesExpected(
  actualArgv: readonly string[] | undefined,
  actualCommand: string,
  expectedArgv: readonly string[],
): boolean {
  void actualCommand;
  if (!Array.isArray(actualArgv)) {
    return false;
  }
  return actualArgv.length === expectedArgv.length &&
    actualArgv.every((arg, index) => arg === expectedArgv[index]);
}

function regressionEvidenceMatches(
  expectedChecks: readonly TddCommandSpec[],
  actualChecks: readonly TddRegressionCheckResult[],
): boolean {
  if (actualChecks.length !== expectedChecks.length) {
    return false;
  }
  const usedActualIndexes = new Set<number>();
  for (const expected of expectedChecks) {
    let matchedIndex = -1;
    for (let index = 0; index < actualChecks.length; index += 1) {
      if (usedActualIndexes.has(index)) {
        continue;
      }
      const actual = actualChecks[index] as TddRegressionCheckResult;
      if (
        actual.label === expected.label &&
        argvMatchesExpected(actual.argv, actual.command, expected.argv)
      ) {
        matchedIndex = index;
        break;
      }
    }
    if (matchedIndex === -1) {
      return false;
    }
    usedActualIndexes.add(matchedIndex);
  }
  return true;
}

export function verifyTddReceiptEvidence(
  params: VerifyTddReceiptEvidenceInput,
): VerifyTddReceiptEvidenceResult {
  const { receipt } = params;
  const failureReasons: string[] = [];
  if (
    params.requireExpectedRegressionChecks === true &&
    params.expectedRegressionChecks === undefined
  ) {
    pushUniqueReason(failureReasons, "tdd_receipt_evidence_invalid");
  }
  if (
    params.expectedAttemptSeq !== undefined &&
    receipt.attemptSeq !== params.expectedAttemptSeq
  ) {
    pushUniqueReason(failureReasons, "stale_tdd_attempt");
  }
  const requiredPromises = extractMustFailPromises(params.expectedPromises);
  const expectedArgvByPromiseId = new Map<string, readonly string[]>(
    requiredPromises.map(promise => [
      promise.promiseId,
      contractArgv(promise),
    ]),
  );
  const receivedPromiseIds = new Set<string>();
  let hasDuplicatePromiseIds = false;
  let hasUnknownPromiseOrCommandMismatch = false;
  for (const check of receipt.promiseChecks) {
    if (receivedPromiseIds.has(check.promiseId)) {
      hasDuplicatePromiseIds = true;
    }
    receivedPromiseIds.add(check.promiseId);
    const expectedArgv = expectedArgvByPromiseId.get(check.promiseId);
    if (
      expectedArgv === undefined ||
      !argvMatchesExpected(check.argv, check.command, expectedArgv)
    ) {
      hasUnknownPromiseOrCommandMismatch = true;
    }
  }
  if (
    requiredPromises.length === 0 ||
    receipt.promiseChecks.length !== requiredPromises.length ||
    hasDuplicatePromiseIds ||
    hasUnknownPromiseOrCommandMismatch
  ) {
    pushUniqueReason(failureReasons, "tdd_receipt_evidence_invalid");
  }

  if (
    params.expectedRegressionChecks !== undefined &&
    !regressionEvidenceMatches(params.expectedRegressionChecks, receipt.regressionChecks)
  ) {
    pushUniqueReason(failureReasons, "tdd_receipt_evidence_invalid");
  }

  const recomputed = classifyTddFailFirstResult({
    baseCommitSha: receipt.baseCommitSha,
    promiseChecks: receipt.promiseChecks,
    regressionChecks: receipt.regressionChecks,
    baseCommitVerified: receipt.baseCommitVerified,
    workingTreeClean: receipt.workingTreeClean,
    postRunClean: receipt.postRunClean,
    requireCleanGit: params.requireCleanGit ?? true,
  });

  if (!isValidGitCommitSha(receipt.baseCommitSha)) {
    pushUniqueReason(failureReasons, "baseline_commit_invalid");
  }
  if (params.pinnedBaselineCommitSha !== undefined) {
    if (!isValidGitCommitSha(params.pinnedBaselineCommitSha)) {
      pushUniqueReason(failureReasons, "spec_baseline_commit_missing");
    } else if (receipt.baseCommitSha.toLowerCase() !== params.pinnedBaselineCommitSha.toLowerCase()) {
      pushUniqueReason(failureReasons, "tdd_baseline_commit_mismatch");
    }
  }
  if (receipt.baseCommitVerified !== true) {
    pushUniqueReason(failureReasons, "baseline_commit_unverified");
  }
  if (receipt.workingTreeClean !== true) {
    pushUniqueReason(failureReasons, "working_tree_dirty");
  }
  if (receipt.postRunClean !== true) {
    pushUniqueReason(failureReasons, "post_run_working_tree_dirty");
  }

  const mergedFailureReasons = mergeReceiptFailureReasons(
    failureReasons,
    recomputed.failureReasons,
    receipt.failureReasons,
  );
  if (recomputed.status === "green_violation") {
    return {
      status: "green_violation",
      validForRedUnlock: false,
      failureReasons: mergedFailureReasons,
    };
  }
  if (recomputed.status !== "red_confirmed" || mergedFailureReasons.length > 0) {
    return {
      status: "runner_error",
      validForRedUnlock: false,
      failureReasons: mergedFailureReasons,
    };
  }
  return {
    status: "red_confirmed",
    validForRedUnlock: true,
    failureReasons: mergedFailureReasons,
  };
}

export function canUnlockFeatureExecution(
  params: CanUnlockFeatureExecutionParams,
): FeatureExecutionUnlock {
  if (params.routeKind !== "feature") {
    return params.dfaPassed
      ? { unlocked: true, blockingReasons: [] }
      : { unlocked: false, blockingReasons: ["agentproof_dfa_failed"] };
  }

  const blockingReasons: string[] = [];
  if (!params.dfaPassed) {
    blockingReasons.push("agentproof_dfa_failed");
  }
  if (params.criticVerdict !== "approved") {
    blockingReasons.push("missing_g4_critic");
  }
  if (params.tddLockStatus !== "red_confirmed") {
    blockingReasons.push("missing_tdd_lock");
  }
  return {
    unlocked: blockingReasons.length === 0,
    blockingReasons,
  };
}
