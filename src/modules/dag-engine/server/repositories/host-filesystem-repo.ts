import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  CanonicalizePathsInput,
  CanonicalizePathsOutput,
  CanonicalizedPathEntry,
  ObservedDiskFile,
  VerifyArtifactReceiptHostInput,
  VerifyArtifactReceiptHostOutput,
} from "@/src/contracts/dag-schemas";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";

export interface HostFilesystemOptions {
  logger?: StructuredLogger;
}

type CanonicalizeErrorCode = NonNullable<CanonicalizedPathEntry["errorCode"]>;

function failEntry(
  rawPath: string,
  errorCode: CanonicalizeErrorCode,
  message: string,
): CanonicalizedPathEntry {
  return {
    rawPath,
    ok: false,
    repoRelPosixPath: null,
    collisionKey: null,
    errorCode,
    message,
  };
}

function okEntry(rawPath: string, repoRelPosixPath: string): CanonicalizedPathEntry {
  return {
    rawPath,
    ok: true,
    repoRelPosixPath,
    collisionKey: repoRelPosixPath.toLowerCase(),
    errorCode: null,
    message: null,
  };
}

function flipFirstAlphaCase(name: string): string {
  const index = name.search(/[a-zA-Z]/);
  if (index === -1) {
    return name;
  }
  const ch = name[index];
  const flipped = ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase();
  return name.slice(0, index) + flipped + name.slice(index + 1);
}

export function detectCaseSensitiveVolume(canonicalRoot: string): boolean {
  try {
    const probeDir = existsSync(canonicalRoot) ? canonicalRoot : tmpdir();
    const entries = readdirSync(probeDir);
    const sample = entries.find((name) => /[a-zA-Z]/.test(name));
    if (sample === undefined) {
      return true;
    }
    const flipped = flipFirstAlphaCase(sample);
    if (flipped === sample) {
      return true;
    }
    const flippedPath = path.join(probeDir, flipped);
    if (!existsSync(flippedPath)) {
      return true;
    }
    const sampleReal = realpathSync.native(path.join(probeDir, sample));
    const flippedReal = realpathSync.native(flippedPath);
    return sampleReal !== flippedReal;
  } catch {
    return true;
  }
}

export function isWithinRoot(
  canonicalRoot: string,
  candidatePath: string,
  caseSensitive: boolean,
): boolean {
  const fold = (value: string): string => (caseSensitive ? value : value.toLowerCase());
  const root = fold(path.resolve(canonicalRoot));
  const candidate = fold(path.resolve(candidatePath));
  if (candidate === root) {
    return true;
  }
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return candidate.startsWith(prefix);
}

function invalidRootOutput(
  workspaceRoot: string,
  paths: readonly string[],
): CanonicalizePathsOutput {
  return {
    canonicalWorkspaceRoot: path.resolve(workspaceRoot),
    caseSensitiveVolume: true,
    entries: paths.map((rawPath) =>
      failEntry(rawPath, "invalid_workspace_root", "Invalid workspace root: " + workspaceRoot),
    ),
  };
}

function canonicalizeOnePath(
  rawPath: string,
  canonicalWorkspaceRoot: string,
  caseSensitive: boolean,
): CanonicalizedPathEntry {
  if (rawPath.length === 0 || rawPath.trim().length === 0) {
    return failEntry(rawPath, "empty_path", "Path is empty.");
  }
  const normalizedInput = rawPath.replace(/\\/g, "/");
  const looksAbsolute =
    path.isAbsolute(rawPath) || path.isAbsolute(normalizedInput) || /^[A-Za-z]:\//.test(normalizedInput);
  const resolvedTarget = looksAbsolute
    ? path.resolve(normalizedInput)
    : path.resolve(canonicalWorkspaceRoot, normalizedInput);

  const lexicalRel = path.relative(canonicalWorkspaceRoot, resolvedTarget);
  if (
    lexicalRel === ".." ||
    lexicalRel.startsWith(".." + path.sep) ||
    path.isAbsolute(lexicalRel)
  ) {
    return failEntry(
      rawPath,
      "outside_workspace_root",
      "Path escapes workspace root: " + rawPath,
    );
  }

  const segments = lexicalRel === "" ? [] : lexicalRel.split(path.sep);
  let currentRealPath = canonicalWorkspaceRoot;
  for (let index = 0; index < segments.length; index += 1) {
    const seg = segments[index];
    if (seg === "" || seg === "." || seg === "..") {
      return failEntry(
        rawPath,
        "outside_workspace_root",
        "Path escapes workspace root: " + rawPath,
      );
    }
    const rest = segments.slice(index + 1);
    const nextPath = path.join(currentRealPath, seg);
    let entryStat;
    try {
      entryStat = lstatSync(nextPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        try {
          if (!statSync(currentRealPath).isDirectory()) {
            return failEntry(
              rawPath,
              "non_directory_ancestor",
              "Ancestor is not a directory: " + currentRealPath,
            );
          }
        } catch {
          return failEntry(rawPath, "io_error", "Cannot stat ancestor: " + currentRealPath);
        }
        const suffix = [seg, ...rest];
        for (const suffixSeg of suffix) {
          if (suffixSeg === "" || suffixSeg === "." || suffixSeg === "..") {
            return failEntry(
              rawPath,
              "outside_workspace_root",
              "Path escapes workspace root: " + rawPath,
            );
          }
        }
        currentRealPath = path.join(currentRealPath, ...suffix);
        if (!isWithinRoot(canonicalWorkspaceRoot, currentRealPath, caseSensitive)) {
          return failEntry(
            rawPath,
            "outside_workspace_root",
            "Path escapes workspace root: " + rawPath,
          );
        }
        break;
      }
      return failEntry(rawPath, "io_error", "Cannot stat path: " + nextPath);
    }

    if (entryStat.isSymbolicLink()) {
      let linkReal: string;
      try {
        linkReal = realpathSync.native(nextPath);
      } catch {
        return failEntry(rawPath, "broken_symlink", "Broken symlink: " + rawPath);
      }
      if (!isWithinRoot(canonicalWorkspaceRoot, linkReal, caseSensitive)) {
        return failEntry(
          rawPath,
          "outside_workspace_root",
          "Symlink escapes workspace root: " + rawPath,
        );
      }
      if (rest.length > 0) {
        try {
          if (!statSync(linkReal).isDirectory()) {
            return failEntry(
              rawPath,
              "non_directory_ancestor",
              "Symlink target is not a directory: " + rawPath,
            );
          }
        } catch {
          return failEntry(rawPath, "io_error", "Cannot stat symlink target: " + rawPath);
        }
      }
      currentRealPath = linkReal;
      continue;
    }

    if (rest.length > 0) {
      if (!entryStat.isDirectory()) {
        return failEntry(
          rawPath,
          "non_directory_ancestor",
          "Ancestor is not a directory: " + nextPath,
        );
      }
      try {
        currentRealPath = realpathSync.native(nextPath);
      } catch {
        return failEntry(rawPath, "io_error", "Cannot resolve path: " + nextPath);
      }
      continue;
    }

    try {
      currentRealPath = realpathSync.native(nextPath);
    } catch {
      return failEntry(rawPath, "io_error", "Cannot resolve path: " + nextPath);
    }
  }

  if (!isWithinRoot(canonicalWorkspaceRoot, currentRealPath, caseSensitive)) {
    return failEntry(
      rawPath,
      "outside_workspace_root",
      "Path escapes workspace root: " + rawPath,
    );
  }
  const repoRelPosixPath = path
    .relative(canonicalWorkspaceRoot, currentRealPath)
    .split(path.sep)
    .join("/");
  if (
    repoRelPosixPath === "" ||
    repoRelPosixPath === ".." ||
    repoRelPosixPath.startsWith("../") ||
    path.isAbsolute(repoRelPosixPath)
  ) {
    return failEntry(
      rawPath,
      "outside_workspace_root",
      "Path escapes workspace root: " + rawPath,
    );
  }
  return okEntry(rawPath, repoRelPosixPath);
}

export function canonicalizeWorkspacePaths(
  input: CanonicalizePathsInput,
  options?: HostFilesystemOptions,
): CanonicalizePathsOutput {
  const logger = options?.logger ?? createLogger("HostFilesystemRepo");
  let canonicalWorkspaceRoot: string;
  try {
    const rootStat = statSync(input.workspaceRoot);
    if (!rootStat.isDirectory()) {
      return invalidRootOutput(input.workspaceRoot, input.paths);
    }
    canonicalWorkspaceRoot = realpathSync.native(input.workspaceRoot);
  } catch {
    return invalidRootOutput(input.workspaceRoot, input.paths);
  }

  const caseSensitive = detectCaseSensitiveVolume(canonicalWorkspaceRoot);
  const entries = input.paths.map((rawPath) =>
    canonicalizeOnePath(rawPath, canonicalWorkspaceRoot, caseSensitive),
  );
  const rejectedCount = entries.filter((entry) => !entry.ok).length;
  for (const entry of entries) {
    if (
      !entry.ok &&
      (entry.errorCode === "outside_workspace_root" || entry.errorCode === "broken_symlink")
    ) {
      logger.warn("canonicalize", "Refused unsafe path", {
        rawPath: entry.rawPath,
        errorCode: entry.errorCode,
      });
    }
  }
  logger.debug("canonicalize", "Workspace paths canonicalized", {
    workspaceRoot: canonicalWorkspaceRoot,
    inputCount: entries.length,
    rejectedCount,
  });
  return {
    canonicalWorkspaceRoot,
    caseSensitiveVolume: caseSensitive,
    entries,
  };
}

export function verifyDiskArtifactReceipt(
  input: VerifyArtifactReceiptHostInput,
  options?: HostFilesystemOptions,
): VerifyArtifactReceiptHostOutput {
  const logger = options?.logger ?? createLogger("HostFilesystemRepo");
  const declaredPaths = input.declaredFiles.map((file) => file.path);
  const combined = canonicalizeWorkspacePaths(
    { workspaceRoot: input.workspaceRoot, paths: [...declaredPaths, ...input.modifiedPaths] },
    { logger },
  );
  const declaredEntries = combined.entries.slice(0, declaredPaths.length);
  const modifiedEntries = combined.entries.slice(declaredPaths.length);

  const observedDiskFiles: ObservedDiskFile[] = input.declaredFiles.map((declared, index) => {
    const entry = declaredEntries[index];
    if (entry === undefined || !entry.ok || entry.repoRelPosixPath === null) {
      const errorCode = entry?.errorCode ?? "invalid_workspace_root";
      return {
        path: declared.path,
        rawPath: declared.path,
        exists: false,
        sha256: null,
        sizeBytes: null,
        outsideWorkspace: errorCode === "outside_workspace_root",
        errorCode,
      };
    }
    const fullPath = path.join(
      combined.canonicalWorkspaceRoot,
      ...entry.repoRelPosixPath.split("/"),
    );
    try {
      const fileStat = statSync(fullPath);
      if (!fileStat.isFile()) {
        return {
          path: entry.repoRelPosixPath,
          rawPath: declared.path,
          exists: false,
          sha256: null,
          sizeBytes: null,
          outsideWorkspace: false,
          errorCode: "missing",
        };
      }
      const bytes = readFileSync(fullPath);
      return {
        path: entry.repoRelPosixPath,
        rawPath: declared.path,
        exists: true,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        sizeBytes: bytes.byteLength,
        outsideWorkspace: false,
        errorCode: null,
      };
    } catch {
      return {
        path: entry.repoRelPosixPath,
        rawPath: declared.path,
        exists: false,
        sha256: null,
        sizeBytes: null,
        outsideWorkspace: false,
        errorCode: "missing",
      };
    }
  });

  const canonicalModifiedPaths: string[] = [];
  const rejectedModifiedPaths: CanonicalizedPathEntry[] = [];
  for (const entry of modifiedEntries) {
    if (entry.ok && entry.repoRelPosixPath !== null) {
      canonicalModifiedPaths.push(entry.repoRelPosixPath);
    } else {
      rejectedModifiedPaths.push(entry);
    }
  }

  const hashedFileCount = observedDiskFiles.filter((file) => file.exists).length;
  const missingCount = observedDiskFiles.length - hashedFileCount;
  logger.info("verifyReceipt", "Disk artifact receipt verified", {
    workspaceRoot: combined.canonicalWorkspaceRoot,
    hashedFileCount,
    missingCount,
    rejectedModifiedCount: rejectedModifiedPaths.length,
  });
  return {
    canonicalWorkspaceRoot: combined.canonicalWorkspaceRoot,
    observedDiskFiles,
    canonicalModifiedPaths,
    rejectedModifiedPaths,
  };
}
