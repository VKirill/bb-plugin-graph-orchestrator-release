import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { parseNodeArgv, redactBasicAuthCredentials } from "../../models/tdd-fail-first";
import {
  tddFailFirstHostInputSchema,
  writeSpecArtifactsHostInputSchema,
  type TddCommandSpec,
  type TddFailFirstHostInput,
  type TddFailFirstHostOutput,
  type TddPromiseCheckResult,
  type TddRegressionCheckResult,
  type WriteSpecArtifactsHostInput,
  type WriteSpecArtifactsHostOutput,
} from "@/src/contracts/spec-schemas";
import {
  classifyTddFailFirstResult,
  validateApprovedTddCommand,
} from "@/src/modules/spec-planner";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";

const RUN_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const ADR_FILENAME_PATTERN = /^ADR-[A-Za-z0-9._-]+\.md$/;
const SPEC_RELATIVE_DIRECTORY = ".orchestrator/specs";
const ADR_RELATIVE_DIRECTORY = ".orchestrator/wiki/DECISIONS";
const SPEC_FILENAME = "02-spec.md";
const OUTPUT_SNIPPET_LIMIT = 1200;
const PROCESS_MAX_BUFFER_BYTES = 256 * 1024;
const GIT_REV_PARSE_TIMEOUT_MS = 5000;
const GIT_STATUS_TIMEOUT_MS = 5000;
const DEFAULT_TDD_TOTAL_TIMEOUT_MS = 120000;
const CHILD_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "NODE_ENV",
  "CI",
  "TERM",
  "LANG",
  "LC_ALL",
  "TZ",
  "SYSTEMROOT",
  "SystemRoot",
  "COMSPEC",
  "ComSpec",
  "PATHEXT",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "NVM_DIR",
  "VOLTA_HOME",
] as const;

export interface SpecHostRepoOptions {
  logger?: StructuredLogger;
  signal?: AbortSignal;
}

export class SpecHostScopeViolationError extends Error {
  readonly reasonCode = "scope_violation";

  constructor(message: string) {
    super(message);
    this.name = "SpecHostScopeViolationError";
  }
}

export class SpecHostRolledBackError extends Error {
  readonly reasonCode = "rolled_back";

  constructor(message: string) {
    super(message);
    this.name = "SpecHostRolledBackError";
  }
}

interface CapturedExecFile {
  error: Error | null;
  stdout: string;
  stderr: string;
  synchronousFailure: boolean;
}

interface CommandExecutionResult {
  command: string;
  launched: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  outputSnippet: string;
  runnerFailureReason?: string;
}

interface ProcessExecutionOptions {
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

function canonicalizeRoot(workspaceRoot: string): string | null {
  try {
    const inputStat = lstatSync(workspaceRoot);
    if (!inputStat.isDirectory() && !inputStat.isSymbolicLink()) {
      return null;
    }
    const canonicalRoot = realpathSync.native(workspaceRoot);
    const canonicalStat = lstatSync(canonicalRoot);
    if (!canonicalStat.isDirectory()) {
      return null;
    }
    return canonicalRoot;
  } catch {
    return null;
  }
}

function isPathWithinRoot(canonicalRoot: string, candidatePath: string): boolean {
  const relative = path.relative(canonicalRoot, candidatePath);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative))
  );
}

function scopeViolation(message: string): never {
  throw new SpecHostScopeViolationError(message);
}

function validateRunId(runId: string): boolean {
  return (
    RUN_ID_PATTERN.test(runId) &&
    runId !== "." &&
    !runId.includes("..") &&
    !runId.includes("/") &&
    !runId.includes("\\")
  );
}

function validateAdrFilename(filename: string): boolean {
  return ADR_FILENAME_PATTERN.test(filename) && !filename.includes("..");
}

function inspectExistingConfinedDirectoryChain(
  canonicalRoot: string,
  relPath: string,
): boolean {
  let currentPath = canonicalRoot;
  for (const segment of relPath.split("/")) {
    currentPath = path.join(currentPath, segment);
    let componentStat;
    try {
      componentStat = lstatSync(currentPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return true;
      }
      return false;
    }
    if (componentStat.isSymbolicLink() || !componentStat.isDirectory()) {
      return false;
    }
    try {
      const realPath = realpathSync.native(currentPath);
      if (!isPathWithinRoot(canonicalRoot, realPath)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function existingConfinedFilePathIsSafe(canonicalRoot: string, relPath: string): boolean {
  const segments = relPath.split("/");
  let currentPath = canonicalRoot;
  for (let index = 0; index < segments.length; index += 1) {
    currentPath = path.join(currentPath, segments[index] as string);
    let componentStat;
    try {
      componentStat = lstatSync(currentPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return true;
      }
      return false;
    }
    if (componentStat.isSymbolicLink()) {
      return false;
    }
    const isLeaf = index === segments.length - 1;
    if (isLeaf) {
      return componentStat.isFile();
    }
    if (!componentStat.isDirectory()) {
      return false;
    }
    try {
      const realPath = realpathSync.native(currentPath);
      if (!isPathWithinRoot(canonicalRoot, realPath)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function ensureConfinedDirectory(canonicalRoot: string, relPath: string): boolean {
  let currentPath = canonicalRoot;
  for (const segment of relPath.split("/")) {
    currentPath = path.join(currentPath, segment);
    let componentStat;
    try {
      componentStat = lstatSync(currentPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return false;
      }
      try {
        mkdirSync(currentPath);
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") {
          return false;
        }
      }
      try {
        componentStat = lstatSync(currentPath);
      } catch {
        return false;
      }
    }
    if (componentStat.isSymbolicLink() || !componentStat.isDirectory()) {
      return false;
    }
    try {
      const realPath = realpathSync.native(currentPath);
      if (!isPathWithinRoot(canonicalRoot, realPath)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

interface SpecArtifactBundleWrite {
  relPath: string;
  targetPath: string;
  bytes: Buffer;
  immutable: boolean;
  tempPath: string;
  backupPath: string;
  existed: boolean;
  backupCreated: boolean;
  published: boolean;
}

function createSpecArtifactBundleWrite(
  canonicalWorkspaceRoot: string,
  relPath: string,
  bytes: Buffer,
  immutable: boolean,
): SpecArtifactBundleWrite {
  const targetPath = path.join(canonicalWorkspaceRoot, ...relPath.split("/"));
  const parentPath = path.dirname(targetPath);
  return {
    relPath,
    targetPath,
    bytes,
    immutable,
    tempPath: path.join(parentPath, ".spec-artifact-stage-" + randomUUID() + ".tmp"),
    backupPath: path.join(parentPath, ".spec-artifact-bak-" + randomUUID()),
    existed: false,
    backupCreated: false,
    published: false,
  };
}

function cleanupStagedSpecArtifactTempFiles(
  writes: readonly SpecArtifactBundleWrite[],
  logger: StructuredLogger,
): void {
  for (const write of writes) {
    try {
      unlinkSync(write.tempPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        logger.warn("writeSpecArtifacts", "Could not remove staged spec artifact file", {
          reasonCode: "io_error",
          artifactPath: write.relPath,
        });
      }
    }
  }
}

function stageSpecArtifactBundleWrites(
  writes: readonly SpecArtifactBundleWrite[],
  logger: StructuredLogger,
): void {
  let stageCompleted = false;
  try {
    for (const write of writes) {
      writeFileSync(write.tempPath, write.bytes, { flag: "wx" });
    }
    stageCompleted = true;
  } finally {
    if (!stageCompleted) {
      cleanupStagedSpecArtifactTempFiles(writes, logger);
    }
  }
}

function readExistingFileBytes(targetPath: string): Buffer | null {
  try {
    return readFileSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function assertImmutableSpecVersionsUnchanged(writes: readonly SpecArtifactBundleWrite[]): void {
  for (const write of writes) {
    if (!write.immutable) {
      continue;
    }
    const existingBytes = readExistingFileBytes(write.targetPath);
    if (existingBytes !== null && !existingBytes.equals(write.bytes)) {
      scopeViolation("Rejected overwrite of an immutable versioned spec artifact.");
    }
  }
}

function publishStagedSpecArtifactWrite(write: SpecArtifactBundleWrite): void {
  write.existed = existsSync(write.targetPath);
  if (write.immutable && write.existed) {
    const existingBytes = readFileSync(write.targetPath);
    if (!existingBytes.equals(write.bytes)) {
      scopeViolation("Rejected overwrite of an immutable versioned spec artifact.");
    }
  }
  if (write.existed) {
    renameSync(write.targetPath, write.backupPath);
    write.backupCreated = true;
  }
  renameSync(write.tempPath, write.targetPath);
  write.published = true;
}

function rollbackSpecArtifactBundleWrites(
  writes: readonly SpecArtifactBundleWrite[],
  logger: StructuredLogger,
): boolean {
  let fullyRolledBack = true;
  for (let index = writes.length - 1; index >= 0; index -= 1) {
    const write = writes[index] as SpecArtifactBundleWrite;
    if (!write.published && !write.backupCreated) {
      continue;
    }
    try {
      if (existsSync(write.targetPath)) {
        unlinkSync(write.targetPath);
      }
      if (write.backupCreated) {
        renameSync(write.backupPath, write.targetPath);
      }
    } catch (error) {
      fullyRolledBack = false;
      logger.error("writeSpecArtifacts", "Could not fully roll back a spec artifact write", {
        reasonCode: "io_error",
        artifactPath: write.relPath,
        code: error instanceof Error ? error.name : "unknown",
      });
    }
  }
  return fullyRolledBack;
}

function removeCommittedSpecArtifactBackups(
  writes: readonly SpecArtifactBundleWrite[],
  logger: StructuredLogger,
): void {
  for (const write of writes) {
    if (!write.backupCreated) {
      continue;
    }
    try {
      unlinkSync(write.backupPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        logger.warn("writeSpecArtifacts", "Could not remove committed spec artifact backup", {
          reasonCode: "io_error",
          artifactPath: write.relPath,
        });
      }
    }
  }
}

function commitSpecArtifactBundleWrites(
  writes: readonly SpecArtifactBundleWrite[],
  logger: StructuredLogger,
): void {
  try {
    for (const write of writes) {
      publishStagedSpecArtifactWrite(write);
    }
  } catch (error) {
    const fullyRolledBack = rollbackSpecArtifactBundleWrites(writes, logger);
    if (error instanceof SpecHostScopeViolationError) {
      throw error;
    }
    if (fullyRolledBack) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new SpecHostRolledBackError("Spec artifact write failed and rolled back cleanly: " + detail);
    }
    throw error;
  }
  removeCommittedSpecArtifactBackups(writes, logger);
}

function assertNoTargetPathCollisions(targetRelPaths: readonly string[]): void {
  const exactPaths = new Set<string>();
  const caseInsensitivePaths = new Set<string>();
  for (const relPath of targetRelPaths) {
    const caseInsensitivePath = relPath.toLowerCase();
    if (exactPaths.has(relPath) || caseInsensitivePaths.has(caseInsensitivePath)) {
      scopeViolation("Rejected spec artifact write with colliding target paths.");
    }
    exactPaths.add(relPath);
    caseInsensitivePaths.add(caseInsensitivePath);
  }
}

function captureBaseCommitShaSync(canonicalWorkspaceRoot: string): string | undefined {
  try {
    const output = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: canonicalWorkspaceRoot,
      env: buildSanitizedChildEnv(),
      timeout: GIT_REV_PARSE_TIMEOUT_MS,
      encoding: "utf8",
    }).trim();
    return /^[0-9a-f]{40}$/i.test(output) ? output : undefined;
  } catch {
    return undefined;
  }
}

export function writeSpecArtifactsOnHost(
  input: WriteSpecArtifactsHostInput,
  options?: SpecHostRepoOptions,
): WriteSpecArtifactsHostOutput {
  const logger = options?.logger ?? createLogger("SpecHostRepo");
  const parsedInput = writeSpecArtifactsHostInputSchema.parse(input);
  if (!validateRunId(parsedInput.runId)) {
    logger.warn("writeSpecArtifacts", "Refused spec artifact write with an unsafe run id", {
      reasonCode: "scope_violation",
    });
    scopeViolation("Rejected an unsafe spec run id.");
  }
  for (const adr of parsedInput.adrs) {
    if (!validateAdrFilename(adr.filename)) {
      logger.warn("writeSpecArtifacts", "Refused spec artifact write with an unsafe ADR filename", {
        reasonCode: "scope_violation",
      });
      scopeViolation("Rejected an unsafe ADR filename.");
    }
  }

  const canonicalWorkspaceRoot = canonicalizeRoot(parsedInput.workspaceRoot);
  if (canonicalWorkspaceRoot === null) {
    logger.warn("writeSpecArtifacts", "Refused spec artifact write outside a valid workspace root", {
      reasonCode: "scope_violation",
    });
    scopeViolation("Rejected spec artifact write outside a valid workspace root.");
  }

  const baseCommitSha = captureBaseCommitShaSync(canonicalWorkspaceRoot);
  const runDirectoryRelPath = SPEC_RELATIVE_DIRECTORY + "/" + parsedInput.runId;
  const specRelPath = runDirectoryRelPath + "/" + SPEC_FILENAME;
  const versionedDirectoryRelPath = parsedInput.version === undefined
    ? undefined
    : runDirectoryRelPath + "/v" + String(parsedInput.version);
  const versionedSpecRelPath = versionedDirectoryRelPath === undefined
    ? undefined
    : versionedDirectoryRelPath + "/" + SPEC_FILENAME;
  const requiredDirectories = [
    ".orchestrator",
    SPEC_RELATIVE_DIRECTORY,
    runDirectoryRelPath,
    ...(versionedDirectoryRelPath === undefined ? [] : [versionedDirectoryRelPath]),
    ".orchestrator/wiki",
    ADR_RELATIVE_DIRECTORY,
  ];
  if (
    !requiredDirectories.every((relPath) =>
      inspectExistingConfinedDirectoryChain(canonicalWorkspaceRoot, relPath)
    )
  ) {
    logger.warn("writeSpecArtifacts", "Refused spec artifact write through a symlinked ancestor", {
      reasonCode: "scope_violation",
    });
    scopeViolation("Rejected spec artifact write through a symlinked artifact ancestor.");
  }

  const adrWrites = parsedInput.adrs.map((adr) => ({
    relPath: ADR_RELATIVE_DIRECTORY + "/" + adr.filename,
    markdown: adr.markdown,
  }));
  const targetRelPaths = [
    ...(versionedSpecRelPath === undefined ? [] : [versionedSpecRelPath]),
    specRelPath,
    ...adrWrites.map((adr) => adr.relPath),
  ];
  assertNoTargetPathCollisions(targetRelPaths);
  if (
    !targetRelPaths.every((relPath) =>
      existingConfinedFilePathIsSafe(canonicalWorkspaceRoot, relPath)
    )
  ) {
    logger.warn("writeSpecArtifacts", "Refused spec artifact write through a symlinked target", {
      reasonCode: "scope_violation",
    });
    scopeViolation("Rejected spec artifact write through a symlinked artifact target.");
  }

  try {
    if (!ensureConfinedDirectory(canonicalWorkspaceRoot, runDirectoryRelPath)) {
      scopeViolation("Could not create a confined spec artifact directory.");
    }
    if (
      versionedDirectoryRelPath !== undefined &&
      !ensureConfinedDirectory(canonicalWorkspaceRoot, versionedDirectoryRelPath)
    ) {
      scopeViolation("Could not create a confined versioned spec artifact directory.");
    }
    if (adrWrites.length > 0 && !ensureConfinedDirectory(canonicalWorkspaceRoot, ADR_RELATIVE_DIRECTORY)) {
      scopeViolation("Could not create a confined ADR artifact directory.");
    }
    if (
      !targetRelPaths.every((relPath) =>
        existingConfinedFilePathIsSafe(canonicalWorkspaceRoot, relPath)
      )
    ) {
      scopeViolation("Rejected spec artifact write through a symlinked artifact target.");
    }

    const specBytes = Buffer.from(parsedInput.specMarkdown, "utf8");
    const bundleWrites: SpecArtifactBundleWrite[] = [
      ...(versionedSpecRelPath === undefined
        ? []
        : [createSpecArtifactBundleWrite(canonicalWorkspaceRoot, versionedSpecRelPath, specBytes, true)]),
      createSpecArtifactBundleWrite(canonicalWorkspaceRoot, specRelPath, specBytes, false),
      ...adrWrites.map((adr) => createSpecArtifactBundleWrite(
        canonicalWorkspaceRoot,
        adr.relPath,
        Buffer.from(adr.markdown, "utf8"),
        false,
      )),
    ];

    assertImmutableSpecVersionsUnchanged(bundleWrites);
    try {
      stageSpecArtifactBundleWrites(bundleWrites, logger);
      commitSpecArtifactBundleWrites(bundleWrites, logger);
    } finally {
      cleanupStagedSpecArtifactTempFiles(bundleWrites, logger);
    }

    const specSha256 = createHash("sha256").update(specBytes).digest("hex");
    logger.debug("writeSpecArtifacts", "Spec artifacts written on host", {
      specPath: specRelPath,
      adrCount: adrWrites.length,
    });
    return {
      specPath: specRelPath,
      specSha256,
      writtenAdrPaths: adrWrites.map((adr) => adr.relPath),
      canonicalWorkspaceRoot,
      ...(baseCommitSha === undefined ? {} : { baseCommitSha }),
      ...(versionedSpecRelPath === undefined ? {} : { versionedSpecPath: versionedSpecRelPath }),
    };
  } catch (error) {
    if (error instanceof SpecHostScopeViolationError) {
      logger.warn("writeSpecArtifacts", "Spec artifact write failed closed", {
        reasonCode: "scope_violation",
      });
      throw error;
    }
    if (error instanceof SpecHostRolledBackError) {
      logger.warn("writeSpecArtifacts", "Spec artifact write failed and rolled back cleanly on host", {
        reasonCode: "rolled_back",
      });
      throw error;
    }
    logger.error("writeSpecArtifacts", "Spec artifact write failed on host", {
      reasonCode: "io_error",
      code: error instanceof Error ? error.name : "unknown",
    });
    throw error;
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

const PEM_PRIVATE_KEY_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const CLI_SECRET_FLAG_VALUE_PATTERN = /(--?(?:token|api[-_]?key|secret|password|passwd|auth(?:orization)?|bearer|credential|cookie)\s+)(?:"[^"]*"|'[^']*'|[^\s"']+)/gi;
const EXTENDED_CLI_SECRET_FLAG_VALUE_PATTERN = /(--?(?:pwd|access[-_]?key|private[-_]?key|client[-_]?secret|session[-_]?id|jwt)\s+)(?:"[^"]*"|'[^']*'|[^\s"']+)/gi;
const HTTP_SECRET_HEADER_PATTERN = /\b((?:Proxy-Authorization|Authorization|Cookie|Set-Cookie|X-Api-Key)[ \t]*:[ \t]*)[^\r\n]*/gim;
const AUTH_HEADER_SECRET_PATTERN = /\b(Bearer)\s+(?!\[REDACTED\])\S+/gi;
const OPENAI_SECRET_PATTERN = /sk-[A-Za-z0-9_-]{12,}/g;
const GITHUB_TOKEN_PATTERN = /ghp_[A-Za-z0-9]{20,}/g;
const GITHUB_PAT_PATTERN = /github_pat_[A-Za-z0-9_]{20,}/g;
const AWS_ACCESS_KEY_PATTERN = /AKIA[0-9A-Z]{16}/g;
const URL_CREDENTIALS_PATTERN = /(:\/\/)[^/\s:@]+:[^/\s@]+@/g;
const STRUCTURED_SECRET_KEY_VALUE_PATTERN = /((["']?)\b([A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|auth(?:orization)?|credential|cookie|session[_-]?id|jwt|bearer)[A-Za-z0-9_.-]*)\2\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\[REDACTED\]|[^\s,;}\]"']+)/gi;
const SENSITIVE_KEY_RE = /(password|passwd|pwd|secret|token|api[-_]?key|apikey|access[-_]?key|private[-_]?key|client[-_]?secret|auth(?:orization)?|credential|cookie|session[-_]?id|jwt|bearer)/i;
const SENSITIVE_FLAG_NAMES = /^--?(?:[a-z0-9_-]*(?:token|secret|password|passwd|pwd|api[-_]?key|auth[-_]?key|access[-_]?key|private[-_]?key|signing[-_]?key|credential|bearer|jwt|session[-_]?id|session[-_]?key)[a-z0-9_-]*|auth(?:orization)?|cookie|p)$/i;
const SENSITIVE_STRUCTURED_KEY_NAMES = new Set([
  "password",
  "passwd",
  "pwd",
  "secret",
  "token",
  "api_key",
  "apikey",
  "api-key",
  "access_key",
  "access-key",
  "private_key",
  "private-key",
  "client_secret",
  "client-secret",
  "authorization",
  "auth",
  "credential",
  "cookie",
  "set-cookie",
  "session_id",
  "session-id",
  "jwt",
  "bearer",
  "x-api-key",
  "x_api_key",
]);
const LEGACY_SECRET_KEY_SUFFIXES = [
  "API_KEY",
  "SECRET",
  "TOKEN",
  "PASSWORD",
  "PASSWD",
  "PRIVATE_KEY",
  "ACCESS_KEY",
  "AUTH_TOKEN",
] as const;

function redactJsonValue(value: unknown, keyName?: string): unknown {
  if (keyName !== undefined && SENSITIVE_KEY_RE.test(keyName)) {
    return "[REDACTED]";
  }
  if (Array.isArray(value)) {
    return value.map(item => redactJsonValue(item));
  }
  if (value !== null && typeof value === "object") {
    const redactedObject: Record<string, unknown> = {};
    for (const [key, childValue] of Object.entries(value as Record<string, unknown>)) {
      redactedObject[key] = redactJsonValue(childValue, key);
    }
    return redactedObject;
  }
  return value;
}

function jsonValueContainsSensitiveKey(value: unknown, keyName?: string): boolean {
  if (keyName !== undefined && SENSITIVE_KEY_RE.test(keyName)) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.some(item => jsonValueContainsSensitiveKey(item));
  }
  if (value !== null && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).some(([key, childValue]) =>
      jsonValueContainsSensitiveKey(childValue, key)
    );
  }
  return false;
}

function redactJsonDocument(text: string): string | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === "object") {
      return jsonValueContainsSensitiveKey(parsed)
        ? JSON.stringify(redactJsonValue(parsed))
        : text;
    }
  } catch {
    return null;
  }
  return null;
}

function balancedJsonEnd(text: string, startIndex: number): number | null {
  const opening = text[startIndex];
  if (opening !== "{" && opening !== "[") {
    return null;
  }
  const stack = [opening];
  let inString = false;
  let escaped = false;
  for (let index = startIndex + 1; index < text.length; index += 1) {
    const char = text[index] as string;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === "\"") {
        inString = false;
      }
      continue;
    }
    if (char === "\"") {
      inString = true;
      continue;
    }
    if (char === "{" || char === "[") {
      stack.push(char);
      continue;
    }
    if (char === "}" || char === "]") {
      const expectedOpening = char === "}" ? "{" : "[";
      if (stack.pop() !== expectedOpening) {
        return null;
      }
      if (stack.length === 0) {
        return index + 1;
      }
    }
  }
  return null;
}

function redactJsonObjectsAndArrays(text: string): string {
  const redactedDocument = redactJsonDocument(text);
  if (redactedDocument !== null) {
    return redactedDocument;
  }

  let result = "";
  let copiedThrough = 0;
  let index = 0;
  while (index < text.length) {
    const char = text[index] as string;
    if (char !== "{" && char !== "[") {
      index += 1;
      continue;
    }
    const endIndex = balancedJsonEnd(text, index);
    if (endIndex === null) {
      index += 1;
      continue;
    }
    const redactedCandidate = redactJsonDocument(text.slice(index, endIndex));
    if (redactedCandidate === null) {
      index += 1;
      continue;
    }
    result += text.slice(copiedThrough, index) + redactedCandidate;
    copiedThrough = endIndex;
    index = endIndex;
  }
  return result + text.slice(copiedThrough);
}

function redactStructuredSecretValue(value: string): string {
  const quote = value[0];
  if (quote !== "\"" && quote !== "'") {
    return "[REDACTED]";
  }
  const hasClosingQuote = value.length > 1 && value.endsWith(quote);
  return quote + "[REDACTED]" + (hasClosingQuote ? quote : "");
}

function isSensitiveStructuredKeyName(key: string): boolean {
  if (SENSITIVE_STRUCTURED_KEY_NAMES.has(key.toLowerCase())) {
    return true;
  }
  if (/(password|passwd|pwd|secret|token|api[-_]?key|apikey|access[-_]?key|private[-_]?key|client[-_]?secret|auth(?:orization)?|credential|cookie|session[-_]?id|jwt|bearer)/i.test(key)) {
    return true;
  }
  const normalizedKey = key.toUpperCase().replace(/-/g, "_");
  return LEGACY_SECRET_KEY_SUFFIXES.some(suffix => normalizedKey.endsWith(suffix));
}

function scrubStructuredSecretKeyValues(text: string): string {
  return text.replace(
    STRUCTURED_SECRET_KEY_VALUE_PATTERN,
    (match: string, prefix: string, _quote: string, key: string, value: string) => {
      if (!isSensitiveStructuredKeyName(key) || value === "[REDACTED]") {
        return match;
      }
      return prefix + redactStructuredSecretValue(value);
    },
  );
}

export function scrubSensitiveOutput(text: string): string {
  const scrubbedKnownPatterns = redactJsonObjectsAndArrays(text)
    .replace(PEM_PRIVATE_KEY_PATTERN, "[REDACTED_PRIVATE_KEY]")
    .replace(CLI_SECRET_FLAG_VALUE_PATTERN, "$1[REDACTED]")
    .replace(EXTENDED_CLI_SECRET_FLAG_VALUE_PATTERN, "$1[REDACTED]")
    .replace(HTTP_SECRET_HEADER_PATTERN, (_match, prefix: string) => prefix + "[REDACTED]")
    .replace(AUTH_HEADER_SECRET_PATTERN, (_match, scheme: string) => scheme + " [REDACTED]")
    .replace(OPENAI_SECRET_PATTERN, "[REDACTED]")
    .replace(GITHUB_TOKEN_PATTERN, "[REDACTED]")
    .replace(GITHUB_PAT_PATTERN, "[REDACTED]")
    .replace(AWS_ACCESS_KEY_PATTERN, "[REDACTED]")
    .replace(URL_CREDENTIALS_PATTERN, "$1[REDACTED]@");
  return scrubStructuredSecretKeyValues(redactBasicAuthCredentials(scrubbedKnownPatterns));
}

export function scrubArgvArrayForReceipt(argv: readonly string[]): string[] {
  const scrubbedArgs: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    const equalsMatch = /^(--?[A-Za-z0-9_-]+)=(.*)$/.exec(arg);
    if (equalsMatch !== null && SENSITIVE_FLAG_NAMES.test(equalsMatch[1] as string)) {
      scrubbedArgs.push((equalsMatch[1] as string) + "=[REDACTED]");
      continue;
    }
    if (SENSITIVE_FLAG_NAMES.test(arg)) {
      scrubbedArgs.push(arg);
      if (index + 1 < argv.length) {
        scrubbedArgs.push("[REDACTED]");
        index += 1;
      }
      continue;
    }
    scrubbedArgs.push(scrubSensitiveOutput(arg));
  }
  return scrubbedArgs;
}

export function scrubArgvForDisplay(argv: readonly string[]): string {
  return scrubArgvArrayForReceipt(argv).join(" ");
}

export function buildSanitizedChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  if (env["CI"] === undefined) {
    env["CI"] = "1";
  }
  env["NO_COLOR"] = "1";
  return env;
}

function captureExecFile(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  processOptions: ProcessExecutionOptions,
): Promise<CapturedExecFile> {
  return new Promise((resolve) => {
    try {
      execFile(
        command,
        [...args],
        {
          cwd,
          timeout: timeoutMs,
          maxBuffer: PROCESS_MAX_BUFFER_BYTES,
          shell: false,
          encoding: "utf8",
          env: processOptions.env,
          signal: processOptions.signal,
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

function clampTimeoutToBudget(timeoutMs: number, remainingBudgetMs: number): number | null {
  const remainingMs = Math.floor(remainingBudgetMs);
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return null;
  }
  return Math.max(1, Math.min(timeoutMs, remainingMs));
}

async function resolveBaseCommitSha(
  canonicalWorkspaceRoot: string,
  timeoutMs: number,
  processOptions: ProcessExecutionOptions,
): Promise<string> {
  const capture = await captureExecFile(
    "git",
    ["rev-parse", "HEAD"],
    canonicalWorkspaceRoot,
    timeoutMs,
    processOptions,
  );
  if (capture.error !== null) {
    return "no-git-head";
  }
  const sha = capture.stdout.trim();
  return sha.length > 0 ? sha : "no-git-head";
}

function decodeGitPorcelainPath(rawPath: string): string {
  const value = rawPath.trim();
  if (value.length >= 2 && value.startsWith("\"") && value.endsWith("\"")) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === "string") {
        return parsed;
      }
    } catch {
      return value.slice(1, -1);
    }
  }
  return value;
}

function gitPorcelainPaths(line: string): string[] {
  if (line.length < 4) {
    return [];
  }
  return line
    .slice(3)
    .split(" -> ")
    .map(decodeGitPorcelainPath)
    .filter((value) => value.length > 0);
}

function isOrchestratorPlanningPath(candidatePath: string): boolean {
  return candidatePath.replace(/\\/g, "/").startsWith(".orchestrator/");
}

async function resolveWorkingTreeClean(
  canonicalWorkspaceRoot: string,
  timeoutMs: number,
  processOptions: ProcessExecutionOptions,
): Promise<boolean> {
  const capture = await captureExecFile(
    "git",
    ["status", "--porcelain", "--untracked-files=normal"],
    canonicalWorkspaceRoot,
    timeoutMs,
    processOptions,
  );
  if (capture.error !== null) {
    return false;
  }
  for (const line of capture.stdout.split(/\r?\n/)) {
    if (line.trim() === "") {
      continue;
    }
    const paths = gitPorcelainPaths(line);
    if (paths.length === 0 || paths.some((candidatePath) => !isOrchestratorPlanningPath(candidatePath))) {
      return false;
    }
  }
  return true;
}

async function resolvePostRunClean(
  canonicalWorkspaceRoot: string,
  baseCommitSha: string,
  remainingBudgetMs: () => number,
  processOptions: ProcessExecutionOptions,
): Promise<boolean> {
  const revParseTimeoutMs = clampTimeoutToBudget(GIT_REV_PARSE_TIMEOUT_MS, remainingBudgetMs());
  const postHead = revParseTimeoutMs === null || processOptions.signal?.aborted === true
    ? "no-git-head"
    : await resolveBaseCommitSha(canonicalWorkspaceRoot, revParseTimeoutMs, processOptions);
  const statusTimeoutMs = clampTimeoutToBudget(GIT_STATUS_TIMEOUT_MS, remainingBudgetMs());
  const postWorkingTreeClean = statusTimeoutMs === null || processOptions.signal?.aborted === true
    ? false
    : await resolveWorkingTreeClean(canonicalWorkspaceRoot, statusTimeoutMs, processOptions);
  return postHead === baseCommitSha && postWorkingTreeClean;
}

function normalizeCwdSegments(cwdRelative: string): string[] | null {
  const slashNormalized = cwdRelative.replace(/\\/g, "/");
  if (
    path.isAbsolute(cwdRelative) ||
    path.isAbsolute(slashNormalized) ||
    slashNormalized.startsWith("/") ||
    /^[A-Za-z]:/.test(slashNormalized)
  ) {
    return null;
  }
  const segments: string[] = [];
  for (const segment of slashNormalized.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (segments.length === 0) {
        return null;
      }
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments;
}

function resolveSafeCheckCwd(
  canonicalWorkspaceRoot: string,
  cwdRelative: string | undefined,
): string | null {
  if (cwdRelative === undefined) {
    return canonicalWorkspaceRoot;
  }
  const segments = normalizeCwdSegments(cwdRelative);
  if (segments === null) {
    return null;
  }

  let currentRealPath = canonicalWorkspaceRoot;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] as string;
    const nextPath = path.join(currentRealPath, segment);
    let componentStat;
    try {
      componentStat = lstatSync(nextPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return path.join(currentRealPath, ...segments.slice(index));
      }
      return null;
    }

    let realPath;
    try {
      realPath = realpathSync.native(nextPath);
    } catch {
      return null;
    }
    if (!isPathWithinRoot(canonicalWorkspaceRoot, realPath)) {
      return null;
    }
    if (componentStat.isSymbolicLink()) {
      try {
        componentStat = lstatSync(realPath);
      } catch {
        return null;
      }
    }
    const isLeaf = index === segments.length - 1;
    if (!isLeaf && !componentStat.isDirectory()) {
      return null;
    }
    currentRealPath = realPath;
  }
  return currentRealPath;
}

const NODE_RUNTIME_ERROR_CODE_PATTERN = /\bERR_[A-Z0-9_]+\b/g;
const NODE_TEST_FAILURE_EVIDENCE_PATTERN = /\bnot ok\b|\bfail [1-9]\d*\b|✖|AssertionError|\bERR_ASSERTION\b/i;
const NODE_NO_TESTS_FOUND_PATTERN = /\bNo tests? found\b/i;
const UNIVERSAL_MODULE_NOT_FOUND_PATTERN = /(?:\bMODULE_NOT_FOUND\b|\bCannot find (?:module|package)\b)/i;
const UNIVERSAL_SYNTAX_ERROR_PATTERN = /\bSyntaxError:/;
const UNIVERSAL_CONFIGURATION_ERROR_PATTERN =
  /\b(?:failed to load config|error loading config|failed to load url|transform failed|validation error:|could not resolve|failed to resolve import)(?=$|\W)/i;
const UNCAUGHT_JS_RUNTIME_ERROR_PATTERN = /\b(?:Error|TypeError|ReferenceError|RangeError|SyntaxError|EvalError|URIError)(?::|\r?\n\s+at\s+)/;
const JS_STACK_TRACE_PATTERN = /\n\s+at\s+/;
const NODE_UNCAUGHT_BOOTSTRAP_VERSION_PATTERN = /\bNode\.js v\d+\.\d+\.\d+\b/;
const NODE_MODULE_LOADER_STACK_PATTERN = /\b(?:ModuleJob\.run|onImport\.tracePromise|asyncRunEntryPointWithESMLoader)\b/;
const JS_ASSERTION_FAILURE_EVIDENCE_PATTERN = /\b(?:AssertionError|ERR_ASSERTION|ERR_TEST_FAILURE)\b/;
const NODE_TEST_ASSERTION_FAILURE_EVIDENCE_PATTERN = /\b(?:AssertionError|ERR_ASSERTION)\b/;
const NODE_TEST_EXECUTION_EVIDENCE_PATTERN = /\b(?:fail|tests) [1-9]\d*\b/;

function hasNonAssertionNodeRuntimeError(rawOutput: string): boolean {
  for (const match of rawOutput.matchAll(NODE_RUNTIME_ERROR_CODE_PATTERN)) {
    if (match[0] !== "ERR_ASSERTION" && match[0] !== "ERR_TEST_FAILURE") {
      return true;
    }
  }
  return false;
}

function hasNodeTestBootstrapRuntimeError(rawOutput: string): boolean {
  if (
    !UNCAUGHT_JS_RUNTIME_ERROR_PATTERN.test(rawOutput) ||
    NODE_TEST_ASSERTION_FAILURE_EVIDENCE_PATTERN.test(rawOutput)
  ) {
    return false;
  }
  if (
    NODE_UNCAUGHT_BOOTSTRAP_VERSION_PATTERN.test(rawOutput) ||
    NODE_MODULE_LOADER_STACK_PATTERN.test(rawOutput)
  ) {
    return true;
  }
  return (
    JS_STACK_TRACE_PATTERN.test(rawOutput) &&
    !NODE_TEST_EXECUTION_EVIDENCE_PATTERN.test(rawOutput)
  );
}

const STRUCTURED_JS_RUNNER_NAMES = new Set(["vitest", "jest", "mocha"]);
const PACKAGE_MANAGER_RUNNER_NAMES = new Set(["npx", "npm", "pnpm", "yarn", "bun"]);

const CARGO_CONFIGURATION_ERROR_PATTERNS = [
  /error:\s*failed to parse manifest/i,
  /could not find `Cargo\.toml`/i,
  /error:\s*could not compile/i,
  /error\[E\d+\]/i,
  /failed to select a version/i,
  /no targets specified in the manifest/i,
  /error:\s*no matching package/i,
  /error:\s*the lock file/i,
  /error:\s*failed to load manifest/i,
] as const;
const CARGO_TEST_FAILURE_EVIDENCE_PATTERN =
  /\btest result:\s*FAILED\b|\btest\s+\S+\s+\.\.\.\s+FAILED\b/i;

const GO_CONFIGURATION_ERROR_PATTERNS = [
  /go\.mod file not found/i,
  /cannot find main module/i,
  /\[build failed\]/i,
  /\[setup failed\]/i,
  /no Go files in/i,
  /\bpattern\s+.+\s+matches no packages\b/i,
] as const;
const GO_TEST_FAILURE_EVIDENCE_PATTERN = /^--- FAIL:/m;

const PYTEST_CONFIGURATION_ERROR_PATTERN = /(?:ERROR collecting|INTERNALERROR|usage:\s*pytest)/i;
const PYTEST_NO_TESTS_FOUND_PATTERN = /(?:\bno tests ran\b|\bcollected 0 items\b)/i;
const PYTEST_TEST_FAILURE_EVIDENCE_PATTERN = /(?:^FAILED\s+|\b[1-9]\d*\s+failed\b)/im;

const JS_NO_TESTS_FOUND_PATTERN = /(?:\bNo test files found\b|\bNo tests found\b|\bTests\s+no tests\b)/i;
const JS_UNCAUGHT_BOOTSTRAP_ERROR_PATTERN =
  /(?:\bUncaught exception outside test\b|["']before all["'] hook in ["']\{root\}["'])/i;
const JS_CONFIGURATION_ERROR_PATTERNS = [
  /Failed to load url/i,
  /Transform failed/i,
  /Validation Error:/i,
  /ERR_PNPM_/i,
  /npm ERR! Missing script:/i,
  /Missing script:/i,
  /SyntaxError:/i,
] as const;
const JS_TEST_FAILURE_EVIDENCE_PATTERN =
  /(?:\bTests:?\s+[1-9]\d*\s+failed\b|\b[1-9]\d*\s+failing\b|^\s*[×✕]\s+|\bAssertionError\b|\bERR_ASSERTION\b)/im;

const BUILD_TOOL_RUNNER_NAMES = new Set(["dotnet", "mvn", "gradle", "ctest"]);
const BUILD_TOOL_NO_TESTS_FOUND_PATTERN =
  /\b(?:No tests (?:were )?found|No tests? to run|No tests were executed|No test matches)\b/i;
const BUILD_TOOL_CONFIGURATION_ERROR_PATTERNS = [
  /\bMSB\d+\s*:/i,
  /Project file does not exist/i,
  /Could not find a project/i,
] as const;
const BUILD_TOOL_BUILD_FAILURE_PATTERN = /(?:\bBUILD FAILURE\b|\bBuild FAILED\b)/i;
const BUILD_TOOL_TEST_FAILURE_EVIDENCE_PATTERNS = [
  /Failed!\s+- Failed:\s*[1-9]/i,
  /Tests run:.*(?:Failures|Errors):\s*[1-9]/i,
  /> Task :.*test FAILED/i,
  /\*\*\*Failed\b/i,
  /\b[1-9]\d*\s+tests? failed out of\b/i,
  /^\s*\d+\s+-\s+.+\((?:Failed|Timeout)\)/im,
  /FAILED\s+\(\d+/i,
] as const;

function matchesAnyPattern(patterns: readonly RegExp[], output: string): boolean {
  return patterns.some(pattern => pattern.test(output));
}

function normalizedRunnerExecutableName(rawExecutable: string | undefined): string {
  let executable = path.basename(rawExecutable ?? "").toLowerCase();
  while (/\.(?:exe|cmd|bat)$/.test(executable)) {
    executable = executable.replace(/\.(?:exe|cmd|bat)$/, "");
  }
  return executable;
}

function firstNestedStructuredRunner(args: readonly string[]): string | undefined {
  for (const argument of args) {
    if (argument === "--") {
      continue;
    }
    if (argument.startsWith("-")) {
      continue;
    }
    const runner = normalizedRunnerExecutableName(argument);
    return STRUCTURED_JS_RUNNER_NAMES.has(runner) ? runner : undefined;
  }
  return undefined;
}

function detectNestedStructuredRunner(
  argv: readonly string[],
  packageManager: string,
): string | undefined {
  const args = argv.slice(1);
  if (packageManager === "npx") {
    return firstNestedStructuredRunner(args);
  }
  const subcommand = args[0]?.toLowerCase();
  if (subcommand !== undefined && STRUCTURED_JS_RUNNER_NAMES.has(subcommand)) {
    return subcommand;
  }
  if (subcommand === "exec" || subcommand === "dlx") {
    return firstNestedStructuredRunner(args.slice(1));
  }
  return undefined;
}

function effectiveRunnerExecutable(argv: readonly string[]): string {
  const executable = normalizedRunnerExecutableName(argv[0]);
  if (!PACKAGE_MANAGER_RUNNER_NAMES.has(executable)) {
    return executable;
  }
  return detectNestedStructuredRunner(argv, executable) ?? executable;
}

function detectRunnerFailureReason(
  rawOutput: string,
  argv: readonly string[],
  exitCode?: number,
): string | undefined {
  const runner = effectiveRunnerExecutable(argv);
  const exitedNonZero = exitCode !== undefined && exitCode !== 0;

  if (UNIVERSAL_MODULE_NOT_FOUND_PATTERN.test(rawOutput)) {
    return "module_not_found";
  }
  if (UNIVERSAL_SYNTAX_ERROR_PATTERN.test(rawOutput)) {
    return "syntax_error";
  }
  if (UNIVERSAL_CONFIGURATION_ERROR_PATTERN.test(rawOutput)) {
    return "runner_configuration_error";
  }
  if (hasNonAssertionNodeRuntimeError(rawOutput)) {
    return "runner_runtime_error";
  }

  if (runner === "cargo") {
    if (matchesAnyPattern(CARGO_CONFIGURATION_ERROR_PATTERNS, rawOutput)) {
      return "runner_configuration_error";
    }
    if (exitedNonZero) {
      return CARGO_TEST_FAILURE_EVIDENCE_PATTERN.test(rawOutput)
        ? undefined
        : "runner_no_tests_executed";
    }
  }

  if (runner === "go") {
    if (matchesAnyPattern(GO_CONFIGURATION_ERROR_PATTERNS, rawOutput)) {
      return "runner_configuration_error";
    }
    if (exitedNonZero) {
      return GO_TEST_FAILURE_EVIDENCE_PATTERN.test(rawOutput)
        ? undefined
        : "runner_no_tests_executed";
    }
  }

  if (runner === "pytest") {
    if (exitCode === 5 || PYTEST_NO_TESTS_FOUND_PATTERN.test(rawOutput)) {
      return "no_tests_found";
    }
    if (
      (exitCode !== undefined && [2, 3, 4].includes(exitCode)) ||
      PYTEST_CONFIGURATION_ERROR_PATTERN.test(rawOutput)
    ) {
      return "runner_configuration_error";
    }
    if (exitedNonZero) {
      return PYTEST_TEST_FAILURE_EVIDENCE_PATTERN.test(rawOutput)
        ? undefined
        : "runner_no_tests_executed";
    }
  }

  if (STRUCTURED_JS_RUNNER_NAMES.has(runner) || PACKAGE_MANAGER_RUNNER_NAMES.has(runner)) {
    if (JS_NO_TESTS_FOUND_PATTERN.test(rawOutput)) {
      return "no_tests_found";
    }
    if (matchesAnyPattern(JS_CONFIGURATION_ERROR_PATTERNS, rawOutput)) {
      return "runner_configuration_error";
    }
    if (JS_UNCAUGHT_BOOTSTRAP_ERROR_PATTERN.test(rawOutput)) {
      return "runner_runtime_error";
    }
    if (exitedNonZero) {
      return JS_TEST_FAILURE_EVIDENCE_PATTERN.test(rawOutput)
        ? undefined
        : "runner_no_tests_executed";
    }
  }

  if (BUILD_TOOL_RUNNER_NAMES.has(runner)) {
    if (BUILD_TOOL_NO_TESTS_FOUND_PATTERN.test(rawOutput)) {
      return "no_tests_found";
    }
    if (matchesAnyPattern(BUILD_TOOL_CONFIGURATION_ERROR_PATTERNS, rawOutput)) {
      return "runner_configuration_error";
    }
    const hasTestFailureEvidence = matchesAnyPattern(BUILD_TOOL_TEST_FAILURE_EVIDENCE_PATTERNS, rawOutput);
    if (BUILD_TOOL_BUILD_FAILURE_PATTERN.test(rawOutput) && !hasTestFailureEvidence) {
      return "runner_configuration_error";
    }
    if (exitedNonZero) {
      return hasTestFailureEvidence
        ? undefined
        : "runner_no_tests_executed";
    }
  }

  if (runner === "node") {
    const parsed = parseNodeArgv(argv);
    if (parsed.ok && parsed.mode === "test_runner") {
      if (hasNodeTestBootstrapRuntimeError(rawOutput)) {
        return "runner_runtime_error";
      }
      if (NODE_NO_TESTS_FOUND_PATTERN.test(rawOutput)) {
        return "no_tests_found";
      }
      if (exitedNonZero) {
        return NODE_TEST_FAILURE_EVIDENCE_PATTERN.test(rawOutput)
          ? undefined
          : "runner_no_tests_executed";
      }
    }
    if (
      parsed.ok &&
      parsed.mode === "script" &&
      exitedNonZero &&
      UNCAUGHT_JS_RUNTIME_ERROR_PATTERN.test(rawOutput) &&
      JS_STACK_TRACE_PATTERN.test(rawOutput) &&
      !JS_ASSERTION_FAILURE_EVIDENCE_PATTERN.test(rawOutput)
    ) {
      return "runner_runtime_error";
    }
  }

  if (
    /\bCould not find\b/i.test(rawOutput) ||
    /\bCannot find file\b/i.test(rawOutput) ||
    /\bdoes not exist\b/i.test(rawOutput) ||
    /\bNo such file or directory\b/i.test(rawOutput)
  ) {
    return "test_target_not_found";
  }
  if (/\bNo test(?:s| files)? found\b/i.test(rawOutput) || /\bcollected 0 items\b/i.test(rawOutput)) {
    return "no_tests_found";
  }
  if (
    /\bInvalid (?:option|flag|argument|value)\b/i.test(rawOutput) ||
    /\bUnknown (?:option|flag|argument|command)\b/i.test(rawOutput) ||
    /\bUnrecognized (?:option|flag|argument)\b/i.test(rawOutput) ||
    /\bMissing required (?:argument|option)\b/i.test(rawOutput) ||
    /(?:bad option:|Missing script:|command not found|is not recognized as an internal or external command)/i.test(rawOutput) ||
    /\bUsage:\s/i.test(rawOutput)
  ) {
    return "invalid_runner_invocation";
  }
  if (/\b(?:ENOENT|EACCES|EPERM):/.test(rawOutput)) {
    return "io_error";
  }
  return undefined;
}

function runnerFailureResultFields(runnerFailureReason: string | undefined): {
  runnerFailureReason?: string;
} {
  return runnerFailureReason === undefined ? {} : { runnerFailureReason };
}

function scrubbedOutputSnippet(output: string): string {
  return scrubSensitiveOutput(output).slice(0, OUTPUT_SNIPPET_LIMIT);
}

function classifyProcessCapture(
  command: string,
  capture: CapturedExecFile,
  durationMs: number,
  argv: readonly string[],
): CommandExecutionResult {
  const outputSnippet = scrubbedOutputSnippet(capture.stdout + capture.stderr);
  if (capture.error === null) {
    return {
      command,
      launched: true,
      exitCode: 0,
      timedOut: false,
      durationMs,
      outputSnippet,
    };
  }

  const processError = capture.error as Error & {
    code?: string | number;
    killed?: boolean;
    signal?: string | null;
  };
  if (capture.synchronousFailure) {
    return {
      command,
      launched: false,
      exitCode: null,
      timedOut: false,
      durationMs,
      outputSnippet,
      runnerFailureReason: "invalid_runner_invocation",
    };
  }
  const timedOut =
    (processError.killed === true && processError.signal !== null && processError.signal !== undefined) ||
    processError.code === "ETIMEDOUT" ||
    processError.code === "ABORT_ERR" ||
    processError.name === "AbortError";
  if (timedOut) {
    return {
      command,
      launched: true,
      exitCode: null,
      timedOut: true,
      durationMs,
      outputSnippet,
    };
  }
  if (
    processError.code === "ENOENT" ||
    processError.code === "EACCES" ||
    processError.code === "EPERM"
  ) {
    return {
      command,
      launched: false,
      exitCode: null,
      timedOut: false,
      durationMs,
      outputSnippet,
      runnerFailureReason: "io_error",
    };
  }
  if (typeof processError.code === "number") {
    const runnerFailureReason = processError.code === 0
      ? undefined
      : detectRunnerFailureReason(capture.stdout + capture.stderr, argv, processError.code);
    return {
      command,
      launched: true,
      exitCode: processError.code,
      timedOut: false,
      durationMs,
      outputSnippet,
      ...runnerFailureResultFields(runnerFailureReason),
    };
  }
  return {
    command,
    launched: true,
    exitCode: null,
    timedOut: false,
    durationMs,
    outputSnippet,
  };
}

function totalTimeoutExceededResult(command: string): CommandExecutionResult {
  return {
    command,
    launched: false,
    exitCode: null,
    timedOut: true,
    durationMs: 0,
    outputSnippet: "tdd_total_timeout_exceeded",
  };
}

function missingNodeTestTargetResult(command: string): CommandExecutionResult {
  return {
    command,
    launched: false,
    exitCode: null,
    timedOut: false,
    durationMs: 0,
    outputSnippet: "test_target_not_found",
    runnerFailureReason: "test_target_not_found",
  };
}

function nodeTestTargetArguments(argv: readonly string[]): string[] {
  const parsed = parseNodeArgv(argv);
  return parsed.ok && parsed.mode === "test_runner" ? [...parsed.testTargets] : [];
}

function hasGlobWildcard(targetPath: string): boolean {
  return targetPath.includes("*") || targetPath.includes("?");
}

function resolveSafeTargetPath(
  canonicalWorkspaceRoot: string,
  cwd: string,
  targetPath: string,
): string | null {
  if (targetPath === "" || targetPath !== targetPath.trim() || targetPath.includes("\0")) {
    return null;
  }
  const resolvedPath = path.resolve(cwd, targetPath);
  if (!isPathWithinRoot(canonicalWorkspaceRoot, resolvedPath)) {
    return null;
  }
  if (!existsSync(resolvedPath)) {
    return resolvedPath;
  }
  try {
    const realPath = realpathSync.native(resolvedPath);
    if (!isPathWithinRoot(canonicalWorkspaceRoot, realPath)) {
      return null;
    }
  } catch {
    return null;
  }
  return resolvedPath;
}

function nodeRelativeScriptPath(argv: readonly string[]): string | undefined {
  const parsed = parseNodeArgv(argv);
  if (!parsed.ok || parsed.mode !== "script") {
    return undefined;
  }
  const scriptPath = parsed.scriptPath;
  if (scriptPath === undefined || scriptPath !== scriptPath.trim() || scriptPath === "") {
    return undefined;
  }
  const slashNormalized = scriptPath.replace(/\\/g, "/");
  if (
    path.isAbsolute(scriptPath) ||
    path.isAbsolute(slashNormalized) ||
    slashNormalized.startsWith("/") ||
    /^[A-Za-z]:/.test(slashNormalized) ||
    slashNormalized.split("/").some(segment => segment === "..")
  ) {
    return undefined;
  }
  return scriptPath;
}

function existingNodeScriptPathWithinWorkspace(
  canonicalWorkspaceRoot: string,
  cwd: string,
  scriptPath: string,
): string | null {
  const segments = scriptPath
    .replace(/\\/g, "/")
    .split("/")
    .filter(segment => segment !== "" && segment !== ".");
  const candidatePath = path.resolve(cwd, ...segments);
  if (!isPathWithinRoot(canonicalWorkspaceRoot, candidatePath) || !existsSync(candidatePath)) {
    return null;
  }
  try {
    const realPath = realpathSync.native(candidatePath);
    if (!isPathWithinRoot(canonicalWorkspaceRoot, realPath)) {
      return null;
    }
  } catch {
    return null;
  }
  return candidatePath;
}

async function runCommandSpec(
  check: TddCommandSpec,
  canonicalWorkspaceRoot: string,
  processOptions: ProcessExecutionOptions,
  remainingBudgetMs: () => number,
): Promise<CommandExecutionResult> {
  const command = scrubArgvForDisplay(check.argv);
  const validation = validateApprovedTddCommand(check.argv, {
    trustedExecutablePaths: [process.execPath],
  });
  if (!validation.ok) {
    return {
      command,
      launched: false,
      exitCode: null,
      timedOut: false,
      durationMs: 0,
      outputSnippet: scrubbedOutputSnippet("rejected_unapproved_command: " + validation.reason),
      runnerFailureReason: "unapproved_command: " + validation.reason,
    };
  }

  const cwd = resolveSafeCheckCwd(canonicalWorkspaceRoot, check.cwdRelative);
  if (cwd === null) {
    return {
      command,
      launched: false,
      exitCode: null,
      timedOut: false,
      durationMs: 0,
      outputSnippet: "",
    };
  }

  const parsedNodeArgv = validation.executable === "node" ? parseNodeArgv(check.argv) : null;
  if (parsedNodeArgv !== null && parsedNodeArgv.ok && parsedNodeArgv.mode === "test_runner") {
    for (const targetPath of nodeTestTargetArguments(check.argv)) {
      if (hasGlobWildcard(targetPath)) {
        continue;
      }
      const resolvedTargetPath = resolveSafeTargetPath(canonicalWorkspaceRoot, cwd, targetPath);
      if (resolvedTargetPath === null || !existsSync(resolvedTargetPath)) {
        return missingNodeTestTargetResult(command);
      }
    }
  }

  if (validation.executable === "node") {
    const scriptPath = nodeRelativeScriptPath(check.argv);
    if (
      scriptPath !== undefined &&
      existingNodeScriptPathWithinWorkspace(canonicalWorkspaceRoot, cwd, scriptPath) === null
    ) {
      return missingNodeTestTargetResult(command);
    }
  }

  const remainingMs = remainingBudgetMs();
  if (processOptions.signal?.aborted === true || remainingMs <= 0) {
    return totalTimeoutExceededResult(command);
  }
  const timeoutMs = clampTimeoutToBudget(check.timeoutMs, remainingMs);
  if (timeoutMs === null) {
    return totalTimeoutExceededResult(command);
  }

  const startedAt = Date.now();
  const capture = await captureExecFile(
    check.argv[0] as string,
    check.argv.slice(1),
    cwd,
    timeoutMs,
    processOptions,
  );
  const durationMs = Math.max(0, Date.now() - startedAt);
  return classifyProcessCapture(command, capture, durationMs, check.argv);
}

function refineGitFailureReasons(
  output: TddFailFirstHostOutput,
  params: {
    baseCommitSha: string;
    expectedBaseCommitSha?: string;
    baseCommitVerified: boolean;
  },
): TddFailFirstHostOutput {
  if (output.failureReasons === undefined) {
    return output;
  }
  const refinedReasons: string[] = [];
  for (const reason of output.failureReasons) {
    let refinedReason = reason;
    if (reason === "base_commit_unverified") {
      if (params.baseCommitSha === "no-git-head") {
        refinedReason = "missing_git_head";
      } else if (!params.baseCommitVerified && params.expectedBaseCommitSha !== undefined) {
        refinedReason = "base_commit_mismatch";
      }
    }
    if (!refinedReasons.includes(refinedReason)) {
      refinedReasons.push(refinedReason);
    }
  }
  return {
    ...output,
    summary: "runner_error: " + refinedReasons.join("; "),
    failureReasons: refinedReasons,
  };
}

export async function runTddFailFirstOnHost(
  input: TddFailFirstHostInput,
  options?: SpecHostRepoOptions,
): Promise<TddFailFirstHostOutput> {
  const logger = options?.logger ?? createLogger("SpecHostRepo");
  const parsedInput = tddFailFirstHostInputSchema.parse(input);
  const canonicalWorkspaceRoot = canonicalizeRoot(parsedInput.workspaceRoot);
  if (canonicalWorkspaceRoot === null) {
    logger.warn("runTddFailFirst", "Refused TDD fail-first run outside a valid workspace root", {
      reasonCode: "scope_violation",
    });
    scopeViolation("Rejected TDD fail-first run outside a valid workspace root.");
  }

  const totalTimeoutMs = parsedInput.totalTimeoutMs ?? DEFAULT_TDD_TOTAL_TIMEOUT_MS;
  const totalDeadlineMs = Date.now() + totalTimeoutMs;
  const remainingBudgetMs = () => totalDeadlineMs - Date.now();
  const processOptions: ProcessExecutionOptions = {
    env: buildSanitizedChildEnv(),
    signal: options?.signal,
  };

  const revParseTimeoutMs = clampTimeoutToBudget(GIT_REV_PARSE_TIMEOUT_MS, remainingBudgetMs());
  const baseCommitSha = revParseTimeoutMs === null || processOptions.signal?.aborted === true
    ? "no-git-head"
    : await resolveBaseCommitSha(canonicalWorkspaceRoot, revParseTimeoutMs, processOptions);

  let baseCommitVerified = false;
  if (baseCommitSha !== "no-git-head") {
    baseCommitVerified = parsedInput.expectedBaseCommitSha === undefined ||
      baseCommitSha === parsedInput.expectedBaseCommitSha;
  }

  let workingTreeClean = false;
  if (baseCommitSha !== "no-git-head") {
    const statusTimeoutMs = clampTimeoutToBudget(GIT_STATUS_TIMEOUT_MS, remainingBudgetMs());
    workingTreeClean = statusTimeoutMs === null || processOptions.signal?.aborted === true
      ? false
      : await resolveWorkingTreeClean(canonicalWorkspaceRoot, statusTimeoutMs, processOptions);
  }

  const requireCleanGit = parsedInput.requireCleanGit ?? true;
  const shouldLaunchChecks = !requireCleanGit || (baseCommitVerified && workingTreeClean);
  const shouldReportChecks = shouldLaunchChecks ||
    processOptions.signal?.aborted === true ||
    remainingBudgetMs() <= 0;
  const promiseChecks: TddPromiseCheckResult[] = [];
  if (shouldReportChecks) {
    for (const check of parsedInput.promiseChecks) {
      const result = await runCommandSpec(
        check,
        canonicalWorkspaceRoot,
        processOptions,
        remainingBudgetMs,
      );
      promiseChecks.push({
        promiseId: check.promiseId ?? "",
        command: result.command,
        argv: result.launched ? [...check.argv] : scrubArgvArrayForReceipt(check.argv),
        launched: result.launched,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        durationMs: result.durationMs,
        outputSnippet: result.outputSnippet,
        ...runnerFailureResultFields(result.runnerFailureReason),
      });
    }
  }

  const regressionChecks: TddRegressionCheckResult[] = [];
  if (shouldReportChecks) {
    for (const check of parsedInput.regressionChecks) {
      const result = await runCommandSpec(
        check,
        canonicalWorkspaceRoot,
        processOptions,
        remainingBudgetMs,
      );
      regressionChecks.push({
        label: check.label,
        command: result.command,
        argv: result.launched ? [...check.argv] : scrubArgvArrayForReceipt(check.argv),
        launched: result.launched,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        durationMs: result.durationMs,
        outputSnippet: result.outputSnippet,
        ...runnerFailureResultFields(result.runnerFailureReason),
      });
    }
  }

  const postRunClean = baseCommitSha === "no-git-head"
    ? undefined
    : await resolvePostRunClean(
      canonicalWorkspaceRoot,
      baseCommitSha,
      remainingBudgetMs,
      processOptions,
    );

  const output = refineGitFailureReasons(classifyTddFailFirstResult({
    baseCommitSha,
    promiseChecks,
    regressionChecks,
    baseCommitVerified,
    workingTreeClean,
    requireCleanGit,
    postRunClean,
  }), {
    baseCommitSha,
    expectedBaseCommitSha: parsedInput.expectedBaseCommitSha,
    baseCommitVerified,
  });
  logger.debug("runTddFailFirst", "TDD fail-first checks completed on host", {
    status: output.status,
    promiseCheckCount: promiseChecks.length,
    regressionCheckCount: regressionChecks.length,
  });
  return output;
}
