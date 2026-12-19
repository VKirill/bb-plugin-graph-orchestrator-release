import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  computeIdentityManifestShaHostInputSchema,
  computeIdentityManifestShaHostOutputSchema,
  readEvolveBlockSkillHostInputSchema,
  readEvolveBlockSkillHostOutputSchema,
  writeEvolveBlockSkillHostInputSchema,
  writeEvolveBlockSkillHostOutputSchema,
  type ComputeIdentityManifestShaHostCallInput,
  type ComputeIdentityManifestShaHostOutput,
  type ReadEvolveBlockSkillHostCallInput,
  type ReadEvolveBlockSkillHostOutput,
  type WriteEvolveBlockSkillHostCallInput,
  type WriteEvolveBlockSkillHostOutput,
} from "@/src/contracts/distiller-schemas";
import {
  EVOLVE_BLOCK_MAX_CHARS,
  computeDeterministicManifestSha,
  spliceEvolveBlock,
  validateAndExtractEvolveBlock,
} from "@/src/modules/memory-hub";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";

const SKILLS_ROOT_POSIX = ".orchestrator/skills";
const SKILLS_ROOT_PREFIX = SKILLS_ROOT_POSIX + "/";
const MISSING_MANIFEST_FILE_SHA = "__MISSING__";

export interface DistillerHostRepoOptions {
  logger?: StructuredLogger;
}

export interface ConfinedHostPathResolution {
  canonicalRoot: string;
  relPath: string;
  absolutePath: string;
}

export class DistillerHostScopeViolationError extends Error {
  readonly reasonCode = "scope_violation";

  constructor(message: string) {
    super(message);
    this.name = "DistillerHostScopeViolationError";
  }
}

export class DistillerHostOperationError extends Error {
  readonly reasonCode: string;

  constructor(reasonCode: string, message: string) {
    super(message);
    this.name = "DistillerHostOperationError";
    this.reasonCode = reasonCode;
  }
}

function scopeViolation(message: string): never {
  throw new DistillerHostScopeViolationError(message);
}

function operationError(reasonCode: string, message: string): never {
  throw new DistillerHostOperationError(reasonCode, message);
}

function canonicalizeWorkspaceRoot(workspaceRoot: string): string {
  try {
    const canonicalRoot = realpathSync.native(workspaceRoot);
    if (!statSync(canonicalRoot).isDirectory()) {
      scopeViolation("Workspace root is not a directory.");
    }
    return canonicalRoot;
  } catch (error) {
    if (error instanceof DistillerHostScopeViolationError) {
      throw error;
    }
    scopeViolation("Workspace root cannot be canonicalized as a directory.");
  }
}

function isPathWithinRoot(canonicalRoot: string, candidatePath: string): boolean {
  const relative = path.relative(canonicalRoot, candidatePath);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative))
  );
}

function isPathStrictlyWithinRoot(canonicalRoot: string, candidatePath: string): boolean {
  const relative = path.relative(canonicalRoot, candidatePath);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(".." + path.sep) &&
    !path.isAbsolute(relative)
  );
}

function normalizeRelativeInput(inputPath: string, label: string): string {
  if (inputPath.trim().length === 0) {
    scopeViolation(label + " must not be empty.");
  }
  if (inputPath.includes("\0")) {
    scopeViolation(label + " must not contain NUL bytes.");
  }
  const slashNormalized = inputPath.replace(/\\/g, "/");
  if (
    path.isAbsolute(inputPath) ||
    path.isAbsolute(slashNormalized) ||
    slashNormalized.startsWith("/") ||
    /^[A-Za-z]:/.test(slashNormalized)
  ) {
    scopeViolation(label + " must be workspace-relative, not absolute.");
  }
  let normalized = slashNormalized;
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  if (normalized.length === 0) {
    scopeViolation(label + " must name a file below the workspace root.");
  }
  return normalized;
}

function validateRelativeSegments(normalizedPath: string, label: string): string[] {
  const segments = normalizedPath.split("/");
  if (
    segments.length === 0 ||
    segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")
  ) {
    scopeViolation(label + " contains an invalid or traversing path segment.");
  }
  return segments;
}

function normalizeSkillRelPath(skillRelPath: string): string {
  const withoutLeadingDot = normalizeRelativeInput(skillRelPath, "Skill path");
  let skillRelative = withoutLeadingDot;
  if (skillRelative.startsWith(SKILLS_ROOT_PREFIX)) {
    skillRelative = skillRelative.slice(SKILLS_ROOT_PREFIX.length);
    while (skillRelative.startsWith("./")) {
      skillRelative = skillRelative.slice(2);
    }
  }
  const segments = validateRelativeSegments(skillRelative, "Skill path");
  const leaf = segments[segments.length - 1] as string;
  if (!leaf.endsWith(".md")) {
    scopeViolation("Skill path must end in .md.");
  }
  return SKILLS_ROOT_PREFIX + segments.join("/");
}

function normalizeManifestRelPath(relPath: string): string {
  const normalized = normalizeRelativeInput(relPath, "Manifest path");
  return validateRelativeSegments(normalized, "Manifest path").join("/");
}

function inspectExistingPathChain(
  canonicalRoot: string,
  targetPath: string,
  rejectAnySymlink: boolean,
): boolean {
  const rootRelative = path.relative(canonicalRoot, targetPath);
  if (
    rootRelative === "" ||
    rootRelative === ".." ||
    rootRelative.startsWith(".." + path.sep) ||
    path.isAbsolute(rootRelative)
  ) {
    scopeViolation("Resolved path escapes the canonical workspace root.");
  }

  const segments = rootRelative.split(path.sep);
  let currentPath = canonicalRoot;
  for (let index = 0; index < segments.length; index += 1) {
    currentPath = path.join(currentPath, segments[index] as string);
    const isLeaf = index === segments.length - 1;
    let currentStat;
    try {
      currentStat = lstatSync(currentPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return false;
      }
      scopeViolation("Cannot inspect a confined path ancestor.");
    }

    if (currentStat.isSymbolicLink()) {
      if (rejectAnySymlink) {
        scopeViolation("Skill paths must not contain symlink components.");
      }
      try {
        const linkRealPath = realpathSync.native(currentPath);
        if (!isPathWithinRoot(canonicalRoot, linkRealPath)) {
          scopeViolation("Manifest path contains a symlink escaping the workspace root.");
        }
      } catch (error) {
        if (error instanceof DistillerHostScopeViolationError) {
          throw error;
        }
        scopeViolation("Manifest path contains a broken symlink component.");
      }
      if (!isLeaf) {
        try {
          if (!statSync(currentPath).isDirectory()) {
            scopeViolation("Manifest path traverses a non-directory component.");
          }
        } catch (error) {
          if (error instanceof DistillerHostScopeViolationError) {
            throw error;
          }
          scopeViolation("Cannot inspect a manifest path symlink ancestor.");
        }
      }
    } else if (!isLeaf && !currentStat.isDirectory()) {
      scopeViolation("Confined path traverses a non-directory component.");
    }

    try {
      const realPath = realpathSync.native(currentPath);
      if (!isPathWithinRoot(canonicalRoot, realPath)) {
        scopeViolation("Resolved path escapes the canonical workspace root.");
      }
    } catch (error) {
      if (error instanceof DistillerHostScopeViolationError) {
        throw error;
      }
      scopeViolation("Cannot resolve a confined path ancestor.");
    }
  }
  return true;
}

function assertExistingTargetWithinRoot(
  targetPath: string,
  boundaryRoot: string,
): void {
  let realPath: string;
  try {
    realPath = realpathSync.native(targetPath);
  } catch {
    scopeViolation("Cannot resolve the confined target path.");
  }
  if (!isPathStrictlyWithinRoot(boundaryRoot, realPath)) {
    scopeViolation("Resolved target path escapes its confined root.");
  }
}

export function resolveConfinedSkillPath(
  workspaceRoot: string,
  skillRelPath: string,
): ConfinedHostPathResolution {
  const canonicalRoot = canonicalizeWorkspaceRoot(workspaceRoot);
  const relPath = normalizeSkillRelPath(skillRelPath);
  const skillsRoot = path.join(canonicalRoot, ".orchestrator", "skills");
  const absolutePath = path.join(canonicalRoot, ...relPath.split("/"));
  if (!isPathStrictlyWithinRoot(skillsRoot, absolutePath)) {
    scopeViolation("Skill path escapes .orchestrator/skills.");
  }
  const targetExists = inspectExistingPathChain(canonicalRoot, absolutePath, true);
  if (targetExists) {
    assertExistingTargetWithinRoot(absolutePath, skillsRoot);
  }
  return { canonicalRoot, relPath, absolutePath };
}

export function resolveConfinedManifestPath(
  workspaceRoot: string,
  relPath: string,
): ConfinedHostPathResolution {
  const canonicalRoot = canonicalizeWorkspaceRoot(workspaceRoot);
  const normalizedRelPath = normalizeManifestRelPath(relPath);
  const absolutePath = path.join(canonicalRoot, ...normalizedRelPath.split("/"));
  if (!isPathStrictlyWithinRoot(canonicalRoot, absolutePath)) {
    scopeViolation("Manifest path escapes the canonical workspace root.");
  }
  const targetExists = inspectExistingPathChain(canonicalRoot, absolutePath, false);
  if (targetExists) {
    assertExistingTargetWithinRoot(absolutePath, canonicalRoot);
  }
  return { canonicalRoot, relPath: normalizedRelPath, absolutePath };
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function missingSkillOutput(relPath: string): ReadEvolveBlockSkillHostOutput {
  return readEvolveBlockSkillHostOutputSchema.parse({
    skillPath: relPath,
    exists: false,
    fullContent: "",
    markersValid: false,
    blockContent: "",
    sha256: "",
    error: "skill_file_not_found",
  });
}

export function readEvolveBlockSkillOnHost(
  input: ReadEvolveBlockSkillHostCallInput,
  options?: DistillerHostRepoOptions,
): ReadEvolveBlockSkillHostOutput {
  const logger = options?.logger ?? createLogger("DistillerHostRepo");
  const parsed = readEvolveBlockSkillHostInputSchema.parse(input);
  const resolution = resolveConfinedSkillPath(parsed.workspaceRoot, parsed.skillRelPath);

  let fileStat;
  try {
    fileStat = lstatSync(resolution.absolutePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      logger.debug("readEvolveBlockSkill", "Skill file is missing on host", {
        skillPath: resolution.relPath,
      });
      return missingSkillOutput(resolution.relPath);
    }
    throw error;
  }
  if (fileStat.isSymbolicLink()) {
    scopeViolation("Skill file must not be a symlink.");
  }
  if (!fileStat.isFile()) {
    operationError("skill_file_not_regular", "Skill path does not name a regular file.");
  }

  let bytes: Buffer;
  try {
    bytes = readFileSync(resolution.absolutePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return missingSkillOutput(resolution.relPath);
    }
    throw error;
  }
  const fullContent = bytes.toString("utf8");
  const validation = validateAndExtractEvolveBlock(fullContent);
  logger.debug("readEvolveBlockSkill", "Skill EVOLVE-BLOCK read on host", {
    skillPath: resolution.relPath,
    markersValid: validation.valid,
  });
  return readEvolveBlockSkillHostOutputSchema.parse({
    skillPath: resolution.relPath,
    exists: true,
    fullContent,
    markersValid: validation.valid,
    blockContent: validation.valid ? validation.blockContent : "",
    sha256: sha256Hex(bytes),
    error: validation.error,
  });
}

function renameAtomically(tempPath: string, targetPath: string): void {
  try {
    renameSync(tempPath, targetPath);
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EEXIST") {
      throw error;
    }
  }
  try {
    unlinkSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  renameSync(tempPath, targetPath);
}

function writeBytesAtomically(
  targetPath: string,
  bytes: Buffer,
  logger: StructuredLogger,
): void {
  const parentPath = path.dirname(targetPath);
  const tempPath = path.join(parentPath, ".evolve-block-write-" + randomUUID() + ".tmp");
  try {
    writeFileSync(tempPath, bytes, { flag: "wx" });
    renameAtomically(tempPath, targetPath);
  } finally {
    try {
      unlinkSync(tempPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        logger.warn("writeEvolveBlockSkill", "Could not remove temporary EVOLVE-BLOCK write file", {
          reasonCode: "io_error",
        });
      }
    }
  }
}

export function writeEvolveBlockSkillOnHost(
  input: WriteEvolveBlockSkillHostCallInput,
  options?: DistillerHostRepoOptions,
): WriteEvolveBlockSkillHostOutput {
  const logger = options?.logger ?? createLogger("DistillerHostRepo");
  const parsed = writeEvolveBlockSkillHostInputSchema.parse(input);
  if (parsed.newBlockBody.length > EVOLVE_BLOCK_MAX_CHARS) {
    operationError(
      "evolve_block_too_large",
      "New EVOLVE-BLOCK body exceeds the 8000-character cap.",
    );
  }
  const resolution = resolveConfinedSkillPath(parsed.workspaceRoot, parsed.skillRelPath);

  let fileStat;
  try {
    fileStat = lstatSync(resolution.absolutePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      operationError("skill_file_not_found", "Skill file must already exist before EVOLVE-BLOCK splicing.");
    }
    throw error;
  }
  if (fileStat.isSymbolicLink()) {
    scopeViolation("Skill file must not be a symlink.");
  }
  if (!fileStat.isFile()) {
    operationError("skill_file_not_regular", "Skill path does not name a regular file.");
  }

  const originalBytes = readFileSync(resolution.absolutePath);
  const originalText = originalBytes.toString("utf8");
  const originalValidation = validateAndExtractEvolveBlock(originalText);
  if (!originalValidation.valid) {
    operationError(
      "invalid_evolve_block_markers",
      "Skill file must already contain valid EVOLVE-BLOCK markers: " + (originalValidation.error ?? "unknown marker error"),
    );
  }
  const beforeSha256 = sha256Hex(originalBytes);
  const spliced = spliceEvolveBlock(originalText, parsed.newBlockBody);
  if (!spliced.ok || !spliced.outsideMarkersByteEqual) {
    operationError(
      "evolve_block_splice_failed",
      spliced.error ?? "EVOLVE-BLOCK splice failed closed.",
    );
  }

  const updatedBytes = Buffer.from(spliced.updatedMarkdown, "utf8");
  try {
    writeBytesAtomically(resolution.absolutePath, updatedBytes, logger);
  } catch (error) {
    operationError(
      "io_error",
      "Atomic EVOLVE-BLOCK write failed: " + (error instanceof Error ? error.message : String(error)),
    );
  }
  const afterSha256 = sha256Hex(updatedBytes);
  logger.debug("writeEvolveBlockSkill", "Skill EVOLVE-BLOCK written on host", {
    skillPath: resolution.relPath,
    beforeSha256,
    afterSha256,
  });
  return writeEvolveBlockSkillHostOutputSchema.parse({
    skillPath: resolution.relPath,
    beforeSha256,
    afterSha256,
    outsideMarkersByteEqual: true,
    charCount: parsed.newBlockBody.length,
  });
}

function compareBinaryStrings(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function readManifestFileBytesIfRegular(absolutePath: string): Buffer | null {
  let fileStat;
  try {
    fileStat = lstatSync(absolutePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }

  let regularFile = fileStat.isFile();
  if (fileStat.isSymbolicLink()) {
    try {
      regularFile = statSync(absolutePath).isFile();
    } catch {
      return null;
    }
  }
  if (!regularFile) {
    return null;
  }
  try {
    return readFileSync(absolutePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

export function computeIdentityManifestShaOnHost(
  input: ComputeIdentityManifestShaHostCallInput,
  options?: DistillerHostRepoOptions,
): ComputeIdentityManifestShaHostOutput {
  const logger = options?.logger ?? createLogger("DistillerHostRepo");
  const parsed = computeIdentityManifestShaHostInputSchema.parse(input);
  const canonicalRoot = canonicalizeWorkspaceRoot(parsed.workspaceRoot);
  const normalizedPaths = parsed.manifestRelPaths.map((relPath) => normalizeManifestRelPath(relPath));
  const uniqueSortedPaths = Array.from(new Set(normalizedPaths)).sort(compareBinaryStrings);
  const fileShas: Record<string, string> = {};
  const missingPaths: string[] = [];

  for (const relPath of uniqueSortedPaths) {
    const resolution = resolveConfinedManifestPath(parsed.workspaceRoot, relPath);
    if (resolution.canonicalRoot !== canonicalRoot) {
      scopeViolation("Workspace root changed while computing the identity manifest.");
    }
    let bytes: Buffer | null = null;
    try {
      lstatSync(resolution.absolutePath);
      assertExistingTargetWithinRoot(resolution.absolutePath, resolution.canonicalRoot);
      bytes = readManifestFileBytesIfRegular(resolution.absolutePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    if (bytes === null) {
      fileShas[resolution.relPath] = MISSING_MANIFEST_FILE_SHA;
      missingPaths.push(resolution.relPath);
      continue;
    }
    fileShas[resolution.relPath] = sha256Hex(bytes);
  }

  const manifestSha256 = computeDeterministicManifestSha(fileShas);
  logger.debug("computeIdentityManifestSha", "Identity manifest SHA computed on host", {
    pathCount: uniqueSortedPaths.length,
    missingCount: missingPaths.length,
  });
  return computeIdentityManifestShaHostOutputSchema.parse({
    manifestSha256,
    fileShas,
    missingPaths,
  });
}
