/**
 * The short list of changed files that Stage-0 puts into its evidence: which files, how much in each, and how to read
 * one. Raw diffs stay out.
 */

export interface Stage0ChangeManifestInput {
  hostId: string;
  workspaceRoot: string;
  headSha?: string | null;
  branchName?: string | null;
  commitRange?: string | null;
  numstatStdout?: string;
  untrackedStdout?: string;
  incomplete?: boolean;
  maxListedFiles?: number;
}

const DEFAULT_STAGE0_MANIFEST_FILE_LIMIT = 15;
const STAGE0_MANIFEST_MAX_CHARS = 1800;

interface ParsedNumstatEntry {
  path: string;
  added: number | null;
  deleted: number | null;
  untracked: boolean;
}

function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const suffix = "…[truncated]";
  return value.slice(0, Math.max(0, maxChars - suffix.length)) + suffix;
}

export function formatStage0ChangeManifest(input: Stage0ChangeManifestInput): string {
  const limit = Math.max(1, Math.min(50, input.maxListedFiles ?? DEFAULT_STAGE0_MANIFEST_FILE_LIMIT));
  const headText = input.headSha !== undefined && input.headSha !== null && input.headSha.trim() !== ""
    ? input.headSha.trim().slice(0, 12)
    : "unknown";
  const entriesByPath = new Map<string, ParsedNumstatEntry>();
  let totalAdded = 0;
  let totalDeleted = 0;

  for (const rawLine of (input.numstatStdout ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "") {
      continue;
    }
    const parts = line.split("\t");
    if (parts.length < 3) {
      continue;
    }
    const addedRaw = parts[0] ?? "";
    const deletedRaw = parts[1] ?? "";
    const filePath = parts.slice(2).join("\t").trim();
    if (filePath === "") {
      continue;
    }
    const added = addedRaw === "-" ? null : Number.parseInt(addedRaw, 10);
    const deleted = deletedRaw === "-" ? null : Number.parseInt(deletedRaw, 10);
    const validAdded = added !== null && Number.isFinite(added) ? added : null;
    const validDeleted = deleted !== null && Number.isFinite(deleted) ? deleted : null;
    if (validAdded !== null) {
      totalAdded += validAdded;
    }
    if (validDeleted !== null) {
      totalDeleted += validDeleted;
    }
    entriesByPath.set(filePath, {
      path: filePath,
      added: validAdded,
      deleted: validDeleted,
      untracked: false,
    });
  }

  let untrackedCount = 0;
  for (const rawLine of (input.untrackedStdout ?? "").split(/\r?\n/)) {
    const filePath = rawLine.trim();
    if (filePath === "" || entriesByPath.has(filePath)) {
      continue;
    }
    untrackedCount += 1;
    entriesByPath.set(filePath, {
      path: filePath,
      added: null,
      deleted: null,
      untracked: true,
    });
  }

  const allEntries = [...entriesByPath.values()].sort((a, b) => {
    const churnA = (a.added ?? 0) + (a.deleted ?? 0);
    const churnB = (b.added ?? 0) + (b.deleted ?? 0);
    if (churnB !== churnA) {
      return churnB - churnA;
    }
    if (a.untracked !== b.untracked) {
      return a.untracked ? 1 : -1;
    }
    return a.path.localeCompare(b.path);
  });

  const branchPart = input.branchName !== undefined && input.branchName !== null && input.branchName.trim() !== ""
    ? ", branch " + input.branchName.trim()
    : "";
  const rangePart = input.commitRange !== undefined && input.commitRange !== null && input.commitRange.trim() !== ""
    ? ", range " + input.commitRange.trim()
    : "";
  const header =
    "Stage-0 Zero-Leak host check passed (git diff --check exit 0 on " +
    input.hostId +
    branchPart +
    ", HEAD " +
    headText +
    rangePart +
    ", workspace " +
    input.workspaceRoot +
    ").";

  if (allEntries.length === 0) {
    return truncateText(
      header + (input.incomplete
        ? "\nChanged files manifest: incomplete, file count unknown."
        : "\nChanged files manifest: 0 modified or untracked files."),
      STAGE0_MANIFEST_MAX_CHARS,
    );
  }

  const listed = allEntries.slice(0, limit).map((entry) => {
    if (entry.untracked) {
      return "  - " + entry.path + " (untracked)";
    }
    if (entry.added === null || entry.deleted === null) {
      return "  - " + entry.path + " (binary)";
    }
    return "  - " + entry.path + " (+" + String(entry.added) + "/-" + String(entry.deleted) + ")";
  });
  const remainder = allEntries.length - listed.length;
  const inspectCmd = input.commitRange !== undefined && input.commitRange !== null && input.commitRange.trim() !== ""
    ? "git diff " + input.commitRange.trim() + " -- <path>"
    : "git diff -- <path>";
  const lines = [
    header,
    (input.incomplete ? "Changed files manifest: partial, at least " : "Changed files manifest: ") +
      String(allEntries.length) +
      " files (+" +
      String(totalAdded) +
      "/-" +
      String(totalDeleted) +
      (untrackedCount > 0 ? ", " + String(untrackedCount) + " untracked" : "") +
      "). Inspect directly inside the shared workspace via " + inspectCmd + ", ast-grep outline, or read_file; raw multi-file diffs are intentionally omitted.",
    ...listed,
    ...(remainder > 0
      ? ["  ... and " + String(remainder) + " more files (run git diff --stat in workspace to list all)."]
      : []),
  ];
  return truncateText(lines.join("\n"), STAGE0_MANIFEST_MAX_CHARS);
}
