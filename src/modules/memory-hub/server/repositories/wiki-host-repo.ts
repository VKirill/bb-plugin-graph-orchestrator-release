import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type {
  ComputeGitBlobShasHostInput,
  ComputeGitBlobShasHostOutput,
  ReadWikiDirectoryHostInput,
  ReadWikiDirectoryHostOutput,
  WikiDirectoryFile,
  WriteWikiPageHostInput,
  WriteWikiPageHostOutput,
} from "@/src/contracts/memory-schemas";
import { canonicalizeWorkspacePaths } from "@/src/modules/dag-engine/server/host";
import { computeGitBlobSha1FromBytes } from "@/src/modules/memory-hub";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";

const WIKI_ROOT_POSIX = ".orchestrator/wiki";
const WIKI_ROOT_PREFIX = WIKI_ROOT_POSIX + "/";
const MAX_WIKI_FILES = 250;
const MAX_WIKI_BYTES_PER_FILE = 262_144;

export interface WikiHostRepoOptions {
  logger?: StructuredLogger;
}

export class WikiHostScopeViolationError extends Error {
  readonly reasonCode = "scope_violation";

  constructor(message: string) {
    super(message);
    this.name = "WikiHostScopeViolationError";
  }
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

function compareBinaryStrings(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

type WikiContainerState = "ok" | "missing" | "invalid" | "scope_violation";

function inspectWikiContainer(componentPath: string, canonicalRoot: string): WikiContainerState {
  let componentStat;
  try {
    componentStat = lstatSync(componentPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return "missing";
    }
    return "invalid";
  }
  if (componentStat.isSymbolicLink()) {
    return "scope_violation";
  }
  if (!componentStat.isDirectory()) {
    return "invalid";
  }
  try {
    const realPath = realpathSync.native(componentPath);
    if (!isPathWithinRoot(canonicalRoot, realPath)) {
      return "scope_violation";
    }
  } catch {
    return "invalid";
  }
  return "ok";
}

function toPosixPath(value: string): string {
  return value.split(path.sep).join("/");
}

interface WikiScanResult {
  files: WikiDirectoryFile[];
  scanComplete: boolean;
  skippedFileCount: number;
}

function scanWikiMarkdownFiles(
  canonicalRoot: string,
  wikiRootPath: string,
): WikiScanResult {
  const files: WikiDirectoryFile[] = [];
  let scanComplete = true;
  let skippedFileCount = 0;

  const markSkipped = (): void => {
    scanComplete = false;
    skippedFileCount += 1;
  };

  const walk = (directoryPath: string): void => {
    let entries;
    try {
      entries = readdirSync(directoryPath, { withFileTypes: true }).sort((left, right) =>
        compareBinaryStrings(left.name, right.name),
      );
    } catch {
      markSkipped();
      return;
    }

    for (const entry of entries) {
      const entryPath = path.join(directoryPath, entry.name);
      let entryStat;
      try {
        entryStat = lstatSync(entryPath);
      } catch {
        markSkipped();
        continue;
      }
      if (entryStat.isSymbolicLink()) {
        markSkipped();
        continue;
      }
      if (entryStat.isDirectory()) {
        try {
          const realPath = realpathSync.native(entryPath);
          if (!isPathWithinRoot(canonicalRoot, realPath)) {
            markSkipped();
            continue;
          }
        } catch {
          markSkipped();
          continue;
        }
        walk(entryPath);
        continue;
      }
      if (!entryStat.isFile() || !entry.name.endsWith(".md")) {
        continue;
      }
      if (files.length >= MAX_WIKI_FILES) {
        markSkipped();
        continue;
      }
      if (entryStat.size > MAX_WIKI_BYTES_PER_FILE) {
        markSkipped();
        continue;
      }
      try {
        const bytes = readFileSync(entryPath);
        if (bytes.byteLength > MAX_WIKI_BYTES_PER_FILE) {
          markSkipped();
          continue;
        }
        const relPath = toPosixPath(path.relative(canonicalRoot, entryPath));
        if (!relPath.startsWith(WIKI_ROOT_PREFIX)) {
          markSkipped();
          continue;
        }
        files.push({
          relPath,
          content: bytes.toString("utf8"),
          gitBlobSha1: computeGitBlobSha1FromBytes(bytes),
        });
      } catch {
        markSkipped();
        continue;
      }
    }
  };

  walk(wikiRootPath);
  files.sort((left, right) => compareBinaryStrings(left.relPath, right.relPath));
  return { files, scanComplete, skippedFileCount };
}

export function readWikiDirectoryOnHost(
  input: ReadWikiDirectoryHostInput,
  options?: WikiHostRepoOptions,
): ReadWikiDirectoryHostOutput {
  const logger = options?.logger ?? createLogger("WikiHostRepo");
  const canonicalWorkspaceRoot = canonicalizeRoot(input.workspaceRoot);
  if (canonicalWorkspaceRoot === null) {
    logger.warn("readWikiDirectory", "Refused wiki scan outside a valid workspace root", {
      reasonCode: "scope_violation",
    });
    return {
      canonicalWorkspaceRoot: path.resolve(input.workspaceRoot),
      exists: false,
      files: [],
      scanComplete: false,
      skippedFileCount: 1,
    };
  }

  const orchestratorPath = path.join(canonicalWorkspaceRoot, ".orchestrator");
  const wikiRootPath = path.join(orchestratorPath, "wiki");
  const orchestratorState = inspectWikiContainer(orchestratorPath, canonicalWorkspaceRoot);
  const wikiState = orchestratorState === "ok"
    ? inspectWikiContainer(wikiRootPath, canonicalWorkspaceRoot)
    : orchestratorState;
  if (wikiState !== "ok") {
    if (wikiState === "scope_violation") {
      logger.warn("readWikiDirectory", "Refused wiki scan through a symlinked wiki ancestor", {
        reasonCode: "scope_violation",
      });
    }
    const cleanlyMissing = wikiState === "missing";
    return {
      canonicalWorkspaceRoot,
      exists: false,
      files: [],
      scanComplete: cleanlyMissing,
      skippedFileCount: cleanlyMissing ? 0 : 1,
    };
  }

  const scan = scanWikiMarkdownFiles(canonicalWorkspaceRoot, wikiRootPath);
  logger.debug("readWikiDirectory", "Wiki directory scanned on host", {
    fileCount: scan.files.length,
    scanComplete: scan.scanComplete,
    skippedFileCount: scan.skippedFileCount,
  });
  return {
    canonicalWorkspaceRoot,
    exists: true,
    files: scan.files,
    scanComplete: scan.scanComplete,
    skippedFileCount: scan.skippedFileCount,
  };
}

export function computeGitBlobShasOnHost(
  input: ComputeGitBlobShasHostInput,
  options?: WikiHostRepoOptions,
): ComputeGitBlobShasHostOutput {
  const logger = options?.logger ?? createLogger("WikiHostRepo");
  const canonicalized = canonicalizeWorkspacePaths(
    { workspaceRoot: input.workspaceRoot, paths: input.paths },
    { logger },
  );
  const rejected = canonicalized.entries.find((entry) => !entry.ok);
  if (rejected !== undefined) {
    logger.warn("computeGitBlobShas", "Refused blob SHA request outside the workspace scope", {
      reasonCode: "scope_violation",
      errorCode: rejected.errorCode,
    });
    throw new WikiHostScopeViolationError(
      "Rejected a path outside the confined workspace scope.",
    );
  }

  const shaEntries: Array<readonly [string, string | null]> = [];
  let missingCount = 0;
  for (let index = 0; index < input.paths.length; index += 1) {
    const inputPath = input.paths[index] as string;
    const entry = canonicalized.entries[index];
    let gitBlobSha1: string | null = null;
    if (entry !== undefined && entry.ok && entry.repoRelPosixPath !== null) {
      const fullPath = path.join(
        canonicalized.canonicalWorkspaceRoot,
        ...entry.repoRelPosixPath.split("/"),
      );
      try {
        const fileStat = lstatSync(fullPath);
        if (fileStat.isFile() && !fileStat.isSymbolicLink()) {
          const bytes = readFileSync(fullPath);
          gitBlobSha1 = computeGitBlobSha1FromBytes(bytes);
        }
      } catch {
        gitBlobSha1 = null;
      }
    }
    if (gitBlobSha1 === null) {
      missingCount += 1;
    }
    shaEntries.push([inputPath, gitBlobSha1]);
  }

  logger.debug("computeGitBlobShas", "Git blob SHAs computed on host", {
    pathCount: input.paths.length,
    missingCount,
  });
  return {
    canonicalWorkspaceRoot: canonicalized.canonicalWorkspaceRoot,
    shas: Object.fromEntries(shaEntries),
  };
}

function normalizedRelativePosixPath(inputPath: string): string | null {
  if (inputPath.trim().length === 0) {
    return null;
  }
  const slashNormalized = inputPath.replace(/\\/g, "/");
  if (
    path.isAbsolute(inputPath) ||
    path.isAbsolute(slashNormalized) ||
    slashNormalized.startsWith("/") ||
    /^[A-Za-z]:\//.test(slashNormalized)
  ) {
    return null;
  }
  const segments = slashNormalized.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0 || segments.some((segment) => segment === ".." || segment === ".")) {
    return null;
  }
  return segments.join("/");
}

function existingWikiPathIsSymlinkFree(canonicalRoot: string, relPath: string): boolean {
  const segments = relPath.split("/");
  let currentPath = canonicalRoot;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] as string;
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
    if (componentStat.isSymbolicLink()) {
      return false;
    }
    const isLeaf = index === segments.length - 1;
    if (!isLeaf && !componentStat.isDirectory()) {
      return false;
    }
    if (isLeaf && !componentStat.isFile()) {
      return false;
    }
  }
  return true;
}

function ensureWikiParentDirectory(canonicalRoot: string, relPath: string): boolean {
  const parentSegments = relPath.split("/").slice(0, -1);
  let currentPath = canonicalRoot;
  for (const segment of parentSegments) {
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
  }
  return true;
}

function failedWikiWrite(
  reasonCode: string,
  canonicalWorkspaceRoot: string | null,
  relPath: string | null,
): WriteWikiPageHostOutput {
  return {
    ok: false,
    reasonCode,
    canonicalWorkspaceRoot,
    relPath,
    gitBlobSha1: null,
    contentSha256: null,
  };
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

export function writeWikiPageOnHost(
  input: WriteWikiPageHostInput,
  options?: WikiHostRepoOptions,
): WriteWikiPageHostOutput {
  const logger = options?.logger ?? createLogger("WikiHostRepo");
  const canonicalWorkspaceRoot = canonicalizeRoot(input.workspaceRoot);
  const lexicalRelPath = normalizedRelativePosixPath(input.relPath);
  if (canonicalWorkspaceRoot === null || lexicalRelPath === null) {
    logger.warn("writeWikiPage", "Refused wiki page write outside the confined wiki scope", {
      reasonCode: "scope_violation",
    });
    return failedWikiWrite("scope_violation", null, null);
  }

  const canonicalized = canonicalizeWorkspacePaths(
    { workspaceRoot: canonicalWorkspaceRoot, paths: [input.relPath] },
    { logger },
  );
  const entry = canonicalized.entries[0];
  const relPath = entry?.ok === true ? entry.repoRelPosixPath : null;
  if (
    relPath === null ||
    !relPath.startsWith(WIKI_ROOT_PREFIX) ||
    !relPath.endsWith(".md") ||
    !existingWikiPathIsSymlinkFree(canonicalWorkspaceRoot, lexicalRelPath) ||
    !existingWikiPathIsSymlinkFree(canonicalWorkspaceRoot, relPath)
  ) {
    logger.warn("writeWikiPage", "Refused wiki page write outside the confined wiki scope", {
      reasonCode: "scope_violation",
    });
    return failedWikiWrite("scope_violation", null, null);
  }

  const targetPath = path.join(canonicalWorkspaceRoot, ...relPath.split("/"));
  const parentPath = path.dirname(targetPath);
  const tempPath = path.join(parentPath, ".wiki-write-" + randomUUID() + ".tmp");
  try {
    if (!ensureWikiParentDirectory(canonicalWorkspaceRoot, relPath)) {
      logger.warn("writeWikiPage", "Refused wiki page write through a symlinked wiki ancestor", {
        reasonCode: "scope_violation",
      });
      return failedWikiWrite("scope_violation", null, null);
    }
    if (!existingWikiPathIsSymlinkFree(canonicalWorkspaceRoot, relPath)) {
      logger.warn("writeWikiPage", "Refused wiki page write through a symlinked wiki path", {
        reasonCode: "scope_violation",
      });
      return failedWikiWrite("scope_violation", null, null);
    }

    const normalizedContent = input.content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const bytes = Buffer.from(normalizedContent, "utf8");
    try {
      writeFileSync(tempPath, bytes, { flag: "wx" });
      renameAtomically(tempPath, targetPath);
    } finally {
      try {
        unlinkSync(tempPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          logger.warn("writeWikiPage", "Could not remove temporary wiki write file", {
            reasonCode: "io_error",
          });
        }
      }
    }

    const gitBlobSha1 = computeGitBlobSha1FromBytes(bytes);
    const contentSha256 = createHash("sha256").update(bytes).digest("hex");
    logger.debug("writeWikiPage", "Wiki page written on host", {
      relPath,
      gitBlobSha1,
    });
    return {
      ok: true,
      reasonCode: null,
      canonicalWorkspaceRoot,
      relPath,
      gitBlobSha1,
      contentSha256,
    };
  } catch {
    logger.warn("writeWikiPage", "Wiki page write failed on host", {
      reasonCode: "io_error",
      relPath,
    });
    return failedWikiWrite("io_error", canonicalWorkspaceRoot, relPath);
  }
}
