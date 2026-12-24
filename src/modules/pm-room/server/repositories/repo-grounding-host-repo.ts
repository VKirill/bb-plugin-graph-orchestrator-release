import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { experimental_spawnPortableOutputProcess } from "@get-bb/plugin-sdk/host";
import type {
  InspectRepoGroundingHostInput,
  InspectRepoGroundingHostOutput,
  NotesAbove,
  ProjectNotes,
  RepoGroundingAdrFile,
  PmPlanningArtifactFileInput,
  WritePmPlanningArtifactsHostInput,
  WritePmPlanningArtifactsHostOutput,
  WrittenPmPlanningArtifact,
} from "@/src/contracts/pm-schemas";
import { ARCHITECTURE_RULES_FILE } from "@/src/contracts/architecture-schemas";
import type { FindConnectedHostInput, FindConnectedHostOutput } from "@/src/contracts/section-schemas";
import { FOR_OWNER_FILE, type ForOwner, forOwnerSchema, PAGES_CHANGED } from "@/src/contracts/pm-schemas";
import { OWN_CHECKS_FILE } from "@/src/contracts/project-checks-schemas";
import { canonicalizeWorkspacePaths } from "@/src/shared/workspace-paths";
import { computeGitBlobSha1FromBytes } from "@/src/modules/memory-hub";
import { readAiFactoryNotes } from "@/src/shared/ai-factory-notes";
import { isPathWithinRoot, readContainedText, resolveContainedPath } from "@/src/shared/contained-file";
import { createLogger } from "@/src/shared/logger";
import { goalThatHolds } from "@/src/shared/notes-that-hold";
import { replaceFile } from "@/src/shared/replace-file";
import { repositoryAround, sectionPlaceOf } from "@/src/shared/repository-around";

export const DEFAULT_AST_GREP_CANDIDATES = [
  "/opt/homebrew/bin/ast-grep",
  "/usr/local/bin/ast-grep",
  "/usr/bin/ast-grep",
  "C:\\Program Files\\ast-grep\\ast-grep.exe",
  "C:\\Users\\lp-ci\\scoop\\shims\\ast-grep.exe",
] as const;

export interface RepoGroundingHostDeps {
  spawnFn?: (
    command: string,
    args: readonly string[],
    cwd: string,
    timeoutMs: number,
  ) => Promise<{ exitCode: number | null; stdout: string }>;
}

interface WalkedRepoFile {
  relPath: string;
}

type ResolvedWorkspacePath =
  | { status: "ok"; fullPath: string; isFile: boolean; isDirectory: boolean }
  | { status: "missing" | "invalid" | "scope_violation" };

const MAX_REPOSITORY_FILES = 500;
const MAX_SYMBOL_SOURCE_FILES = 25;
const MAX_SYMBOL_SOURCE_BYTES = 32 * 1024;
const MAX_SYMBOLS = 100;
const AST_GREP_VERSION_TIMEOUT_MS = 2000;
const OWN_DECISION_FOLDERS = ["docs/adr", "docs/adrs", "docs/decisions", "doc/adr"] as const;
const MAX_OWN_DECISION_RECORDS = 200;
const MAX_OWN_DECISION_CHARS = 16_000;
// One UTF-16 unit takes at most three UTF-8 bytes, so this prefix always holds the characters kept.
const MAX_OWN_DECISION_BYTES = MAX_OWN_DECISION_CHARS * 3;

const IGNORED_DIRECTORY_NAMES = new Set([
  ".agents",
  ".ai-factory",
  ".bb",
  ".claude",
  ".codex",
  ".cursor",
  ".git",
  ".gitnexus",
  ".next",
  ".nuxt",
  ".repowise",
  ".turbo",
  ".venv",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "reference",
  "target",
  "venv",
]);

const BETTER_SQLITE3_PACKAGE_NAME = ["better", "sqlite3"].join("-");
const PACKAGE_STACK_KEYS = new Set([
  BETTER_SQLITE3_PACKAGE_NAME,
  "eslint",
  "express",
  "fastify",
  "hono",
  "next",
  "nuxt",
  "react",
  "svelte",
  "tailwindcss",
  "typescript",
  "vite",
  "vitest",
  "vue",
  "zod",
]);

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".py", ".rs", ".go"]);
/** What a file of this name or ending says about the technology. Only a hint for agents: whether there is code is decided apart. */
const STACK_OF_NAME: Readonly<Record<string, string>> = {
  "package.json": "node", "tsconfig.json": "typescript", "pyproject.toml": "python", "requirements.txt": "python", "Cargo.toml": "rust",
  "go.mod": "go", "composer.json": "php", "Gemfile": "ruby", "Package.swift": "swift", "build.gradle": "gradle", "build.gradle.kts": "kotlin",
  "pom.xml": "java", "pubspec.yaml": "dart", "project.godot": "godot", "default.project.json": "roblox", "CMakeLists.txt": "cmake",
};
const STACK_OF_EXTENSION: Readonly<Record<string, string>> = {
  ".php": "php", ".luau": "luau", ".swift": "swift", ".cs": "csharp", ".csproj": "dotnet", ".sln": "dotnet", ".kt": "kotlin", ".java": "java",
  ".gd": "godot", ".vue": "vue", ".svelte": "svelte", ".rb": "ruby", ".html": "html",
};
/**
 * What may lie in a folder before anything is built: texts, pictures, tables, settings and archives. Everything else is
 * taken for a project that exists. A list of languages would never be complete.
 */
const NOT_BUILT_YET = new Set([
  "", ".md", ".mdx", ".txt", ".rst", ".adoc", ".rtf", ".pdf", ".doc", ".docx", ".odt", ".pages", ".xls", ".xlsx", ".ods", ".csv", ".tsv", ".ppt", ".pptx", ".key",
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".heic", ".svg", ".ico", ".bmp", ".tif", ".tiff", ".psd", ".ai", ".fig", ".sketch", ".drawio", ".excalidraw",
  ".mp3", ".wav", ".m4a", ".ogg", ".mp4", ".mov", ".webm", ".zip", ".rar", ".7z", ".gz", ".tar", ".url", ".webloc", ".lnk",
  ".json", ".jsonc", ".json5", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".lock", ".lockb", ".log", ".env", ".example", ".code-workspace", ".mod", ".sum",
]);
const PLANNING_PREFIXES = [
  ".orchestrator/wiki/",
  ".orchestrator/discovery/",
  ".orchestrator/patches/",
] as const;
const PLANNING_EXTENSIONS = new Set([".md", ".html", ".json"]);

function compareBinaryStrings(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function toPosixPath(value: string): string {
  return value.split(path.sep).join("/");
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

function isReadableDirectory(directory: string): boolean {
  try {
    readdirSync(directory);
    return true;
  } catch {
    return false;
  }
}

function resolveExistingWorkspacePath(canonicalRoot: string, relPath: string): ResolvedWorkspacePath {
  const segments = relPath.split("/").filter((segment) => segment.length > 0);
  let currentPath = canonicalRoot;
  for (let index = 0; index < segments.length; index += 1) {
    currentPath = path.join(currentPath, segments[index] as string);
    let componentStat;
    try {
      componentStat = lstatSync(currentPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { status: "missing" };
      }
      return { status: "invalid" };
    }
    if (componentStat.isSymbolicLink()) {
      try {
        const realPath = realpathSync.native(currentPath);
        if (!isPathWithinRoot(canonicalRoot, realPath)) {
          return { status: "scope_violation" };
        }
        currentPath = realPath;
        componentStat = lstatSync(currentPath);
      } catch {
        return { status: "invalid" };
      }
    }
    const isLeaf = index === segments.length - 1;
    if (!isLeaf && !componentStat.isDirectory()) {
      return { status: "invalid" };
    }
    if (isLeaf) {
      return {
        status: "ok",
        fullPath: currentPath,
        isFile: componentStat.isFile(),
        isDirectory: componentStat.isDirectory(),
      };
    }
  }
  return { status: "missing" };
}

function scanRepositoryFiles(canonicalRoot: string, maxFiles: number): WalkedRepoFile[] {
  const files: WalkedRepoFile[] = [];
  const visitedDirectoryRealPaths = new Set<string>([canonicalRoot]);

  const hasIgnoredPathSegment = (candidatePath: string): boolean => {
    const relative = path.relative(canonicalRoot, candidatePath);
    return relative
      .split(path.sep)
      .some((segment) => IGNORED_DIRECTORY_NAMES.has(segment.toLowerCase()));
  };

  const addRegularFile = (entryPath: string): void => {
    if (files.length >= maxFiles) {
      return;
    }
    const relPath = toPosixPath(path.relative(canonicalRoot, entryPath));
    if (
      relPath === "" ||
      relPath === ".." ||
      relPath.startsWith(".." + path.sep) ||
      path.isAbsolute(relPath)
    ) {
      return;
    }
    files.push({ relPath });
  };

  const inspectSymlink = (entryPath: string): { realPath: string; isDirectory: boolean; isFile: boolean } | null => {
    try {
      const realPath = realpathSync.native(entryPath);
      if (!isPathWithinRoot(canonicalRoot, realPath) || hasIgnoredPathSegment(realPath)) {
        return null;
      }
      const targetStat = lstatSync(realPath);
      return {
        realPath,
        isDirectory: targetStat.isDirectory(),
        isFile: targetStat.isFile(),
      };
    } catch {
      return null;
    }
  };

  // Breadth-first traversal so root manifests (package.json, pyproject.toml, Cargo.toml)
  // and top-level monorepo packages are always discovered before deep directories hit maxFiles.
  const directoryQueue: string[] = [canonicalRoot];
  let queueCursor = 0;

  while (queueCursor < directoryQueue.length && files.length < maxFiles) {
    const directoryPath = directoryQueue[queueCursor]!;
    queueCursor += 1;
    let entries;
    try {
      entries = readdirSync(directoryPath, { withFileTypes: true }).sort((left, right) =>
        compareBinaryStrings(left.name, right.name),
      );
    } catch {
      continue;
    }

    const childDirs: string[] = [];
    for (const entry of entries) {
      if (files.length >= maxFiles) {
        break;
      }
      if (IGNORED_DIRECTORY_NAMES.has(entry.name.toLowerCase())) {
        continue;
      }
      const entryPath = path.join(directoryPath, entry.name);
      let entryStat;
      try {
        entryStat = lstatSync(entryPath);
      } catch {
        continue;
      }

      if (entryStat.isSymbolicLink()) {
        const target = inspectSymlink(entryPath);
        if (target === null) {
          continue;
        }
        if (target.isDirectory) {
          if (!visitedDirectoryRealPaths.has(target.realPath)) {
            visitedDirectoryRealPaths.add(target.realPath);
            childDirs.push(target.realPath);
          }
          continue;
        }
        if (target.isFile) {
          addRegularFile(entryPath);
        }
        continue;
      }

      if (entryStat.isDirectory()) {
        let realDirectoryPath;
        try {
          realDirectoryPath = realpathSync.native(entryPath);
        } catch {
          continue;
        }
        if (!isPathWithinRoot(canonicalRoot, realDirectoryPath) || visitedDirectoryRealPaths.has(realDirectoryPath)) {
          continue;
        }
        visitedDirectoryRealPaths.add(realDirectoryPath);
        childDirs.push(entryPath);
        continue;
      }

      if (entryStat.isFile()) {
        addRegularFile(entryPath);
      }
    }

    for (const childDir of childDirs) {
      directoryQueue.push(childDir);
    }
  }

  return files;
}

function posixBasename(relPath: string): string {
  const index = relPath.lastIndexOf("/");
  return index === -1 ? relPath : relPath.slice(index + 1);
}

function posixExtension(relPath: string): string {
  const basename = posixBasename(relPath);
  const index = basename.lastIndexOf(".");
  return index <= 0 ? "" : basename.slice(index).toLowerCase();
}

function isInsideOrchestrator(relPath: string): boolean {
  return relPath === ".orchestrator" || relPath.startsWith(".orchestrator/");
}

function isSourceFile(relPath: string): boolean {
  return !isInsideOrchestrator(relPath) && SOURCE_EXTENSIONS.has(posixExtension(relPath));
}

/** Folders with a dot belong to tools, ours included. */
function showsAProject(relPath: string): boolean {
  return !relPath.split("/").some((part) => part.startsWith(".")) && !NOT_BUILT_YET.has(posixExtension(relPath)) || posixBasename(relPath) === "default.project.json";
}

function isEntryPoint(relPath: string): boolean {
  if (relPath === "server.ts" || relPath === "host.ts" || relPath === "app.tsx" || relPath === "index.ts") {
    return true;
  }
  const segments = relPath.split("/");
  const basename = posixBasename(relPath);
  const entrySourcePattern = /^(index|main)\.(ts|tsx|js|jsx|py|rs|go)$/;
  if (segments.length === 1 && /^main\.(ts|tsx|js|jsx|py|rs|go)$/.test(basename)) {
    return true;
  }
  return segments.length === 2 && segments[0] === "src" && entrySourcePattern.test(basename);
}

function readWorkspaceBytes(canonicalRoot: string, relPath: string, maxBytes?: number): Buffer | null {
  const resolved = resolveExistingWorkspacePath(canonicalRoot, relPath);
  if (resolved.status !== "ok" || !resolved.isFile) {
    return null;
  }
  try {
    if (typeof maxBytes !== "number") {
      return readFileSync(resolved.fullPath);
    }
    const fileStat = lstatSync(resolved.fullPath);
    if (fileStat.size <= maxBytes) {
      return readFileSync(resolved.fullPath);
    }
    const fileDescriptor = openSync(resolved.fullPath, "r");
    try {
      const buffer = Buffer.alloc(maxBytes);
      const bytesRead = readSync(fileDescriptor, buffer, 0, maxBytes, 0);
      return buffer.subarray(0, bytesRead);
    } finally {
      closeSync(fileDescriptor);
    }
  } catch {
    return null;
  }
}

function collectPackageStacks(canonicalRoot: string, file: WalkedRepoFile, stacks: Set<string>): void {
  const bytes = readWorkspaceBytes(canonicalRoot, file.relPath, 1024 * 1024);
  if (bytes === null) {
    return;
  }
  try {
    const parsed = JSON.parse(bytes.toString("utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return;
    }
    for (const dependencySection of ["dependencies", "devDependencies"] as const) {
      const dependencies = (parsed as Record<string, unknown>)[dependencySection];
      if (typeof dependencies !== "object" || dependencies === null || Array.isArray(dependencies)) {
        continue;
      }
      for (const dependencyName of Object.keys(dependencies as Record<string, unknown>)) {
        if (PACKAGE_STACK_KEYS.has(dependencyName)) {
          stacks.add(dependencyName);
        }
      }
    }
  } catch {
    return;
  }
}

function detectStacks(canonicalRoot: string, files: readonly WalkedRepoFile[]): string[] {
  const stacks = new Set<string>();
  for (const file of files) {
    const basename = posixBasename(file.relPath);
    for (const stack of [STACK_OF_NAME[basename], STACK_OF_EXTENSION[posixExtension(file.relPath)]]) {
      if (stack !== undefined) stacks.add(stack);
    }
    if (basename === "package.json") collectPackageStacks(canonicalRoot, file, stacks);
  }
  return [...stacks].sort(compareBinaryStrings);
}

function collectEntryPoints(files: readonly WalkedRepoFile[]): string[] {
  const entryPoints = new Set<string>();
  for (const file of files) {
    if (isEntryPoint(file.relPath)) {
      entryPoints.add(file.relPath);
    }
  }
  return [...entryPoints].sort(compareBinaryStrings);
}

function extractSymbolsFromText(relPath: string, text: string, symbols: Set<string>): void {
  const extension = posixExtension(relPath);
  if (extension === ".py") {
    for (const match of text.matchAll(/^(?:def|class) ([A-Za-z0-9_]+)/gm)) {
      if (typeof match[1] === "string") {
        symbols.add(match[1]);
      }
    }
    return;
  }
  if (![".ts", ".tsx", ".js", ".jsx"].includes(extension)) {
    return;
  }
  for (const match of text.matchAll(/export (?:async )?(?:function|const|class|interface|type) ([A-Za-z0-9_]+)/g)) {
    if (typeof match[1] === "string") {
      symbols.add(match[1]);
    }
  }
}

function extractSymbols(canonicalRoot: string, files: readonly WalkedRepoFile[], entryPoints: readonly string[]): string[] {
  const entryPointSet = new Set(entryPoints);
  const sourceFiles = files
    .filter((file) => isSourceFile(file.relPath))
    .sort((left, right) => {
      const leftEntry = entryPointSet.has(left.relPath) ? 0 : 1;
      const rightEntry = entryPointSet.has(right.relPath) ? 0 : 1;
      if (leftEntry !== rightEntry) {
        return leftEntry - rightEntry;
      }
      return compareBinaryStrings(left.relPath, right.relPath);
    })
    .slice(0, MAX_SYMBOL_SOURCE_FILES);
  const symbols = new Set<string>();
  for (const file of sourceFiles) {
    const bytes = readWorkspaceBytes(canonicalRoot, file.relPath, MAX_SYMBOL_SOURCE_BYTES);
    if (bytes === null) {
      continue;
    }
    extractSymbolsFromText(file.relPath, bytes.toString("utf8"), symbols);
  }
  return [...symbols].sort(compareBinaryStrings).slice(0, MAX_SYMBOLS);
}

function readRootPackageJson(canonicalRoot: string): string | null {
  const bytes = readWorkspaceBytes(canonicalRoot, "package.json", 16384);
  if (bytes === null) {
    return null;
  }
  return bytes.toString("utf8");
}

function isDecisionRecordName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".md") && lower !== "readme.md" && lower !== "index.md" && !lower.includes("template");
}

/** Count the first populated folder before limiting which files we read and return. */
function readOwnDecisionRecords(canonicalRoot: string): { records: RepoGroundingAdrFile[]; total: number } {
  for (const folder of OWN_DECISION_FOLDERS) {
    const resolved = resolveContainedPath(canonicalRoot, folder);
    if (resolved === null || !resolved.isDirectory) {
      continue;
    }
    let names: string[];
    try {
      names = readdirSync(resolved.fullPath, { withFileTypes: true })
        .filter((entry) => entry.isFile() && isDecisionRecordName(entry.name))
        .map((entry) => entry.name)
        .sort(compareBinaryStrings);
    } catch {
      continue;
    }
    if (names.length === 0) {
      continue;
    }
    const records: RepoGroundingAdrFile[] = [];
    for (const name of names.slice(-MAX_OWN_DECISION_RECORDS)) {
      const relPath = folder + "/" + name;
      const bytes = readWorkspaceBytes(canonicalRoot, relPath, MAX_OWN_DECISION_BYTES);
      if (bytes !== null) {
        records.push({ relPath, content: bytes.toString("utf8").slice(0, MAX_OWN_DECISION_CHARS) });
      }
    }
    return { records, total: names.length };
  }
  return { records: [], total: 0 };
}

function readForOwner(canonicalRoot: string): ForOwner | null {
  try {
    return forOwnerSchema.parse(JSON.parse(readContainedText(canonicalRoot, FOR_OWNER_FILE) ?? "null"));
  } catch {
    // Missing, or changed by hand into something else: the page shows the notes for agents then.
    return null;
  }
}

const PRODUCT_MAP_PAGE = ".orchestrator/wiki/PRODUCT-MAP.md";

function readProjectNotes(canonicalRoot: string): ProjectNotes {
  const productMapMarkdown = readContainedText(canonicalRoot, PRODUCT_MAP_PAGE);
  const architectureMarkdown = readContainedText(canonicalRoot, ".orchestrator/wiki/ARCHITECTURE.md");
  const roadmapMarkdown = readContainedText(canonicalRoot, ".orchestrator/wiki/ROADMAP.md");
  const ideasMarkdown = readContainedText(canonicalRoot, ".orchestrator/wiki/IDEAS.md");
  const rulesMarkdown = readContainedText(canonicalRoot, ".orchestrator/wiki/RULES.md");
  const aiFactory = readAiFactoryNotes(canonicalRoot);
  const own = readOwnDecisionRecords(canonicalRoot);
  const wikiRecords: RepoGroundingAdrFile[] = [];
  const decisionsPath = resolveContainedPath(canonicalRoot, ".orchestrator/wiki/DECISIONS");
  if (decisionsPath !== null && decisionsPath.isDirectory) {
    let entries: Array<{ name: string }> = [];
    try {
      entries = readdirSync(decisionsPath.fullPath, { withFileTypes: true }).sort((left, right) =>
        compareBinaryStrings(left.name, right.name),
      );
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!isDecisionRecordName(entry.name)) {
        continue;
      }
      const relPath = ".orchestrator/wiki/DECISIONS/" + entry.name;
      const content = readContainedText(canonicalRoot, relPath);
      if (content !== null) {
        wikiRecords.push({ relPath, content });
      }
    }
  }
  return {
    productMapMarkdown,
    architectureMarkdown,
    roadmapMarkdown,
    ideasMarkdown,
    rulesMarkdown,
    aiFactoryDescriptionMarkdown: aiFactory.descriptionMarkdown,
    aiFactoryArchitectureMarkdown: aiFactory.architectureMarkdown,
    aiFactoryRoadmapMarkdown: aiFactory.roadmapMarkdown,
    aiFactoryConfig: aiFactory.config,
    aiFactoryRules: aiFactory.rules,
    architectureRulesText: readContainedText(canonicalRoot, ARCHITECTURE_RULES_FILE),
    forOwner: readForOwner(canonicalRoot),
    adrFiles: [...own.records, ...wikiRecords],
    adrCount: own.total + wikiRecords.length,
  };
}

/** The same answer as in the passport of a folder, from two of its pages. */
function isConnected(folder: string): boolean {
  const canonicalRoot = canonicalizeRoot(folder);
  if (canonicalRoot === null) return false;
  const goalIn = (root: string) => ({
    productMapMarkdown: readContainedText(root, PRODUCT_MAP_PAGE), aiFactoryDescriptionMarkdown: readAiFactoryNotes(root).descriptionMarkdown,
  });
  const top = repositoryAround(canonicalRoot)?.top ?? canonicalRoot;
  return goalThatHolds(goalIn(canonicalRoot), top === canonicalRoot ? null : { way: "../", notes: goalIn(top) }).notes.productMapMarkdown !== null;
}

export function findConnectedOnHost({ folders }: FindConnectedHostInput): FindConnectedHostOutput {
  return { connected: folders.filter(isConnected) };
}

function readNotesAbove(canonicalRoot: string): NotesAbove | null {
  const top = repositoryAround(canonicalRoot)?.top ?? canonicalRoot;
  return top === canonicalRoot ? null : { folder: top, way: toPosixPath(path.relative(canonicalRoot, top)) + "/", notes: readProjectNotes(top) };
}

function executableCandidateExists(candidate: string): boolean {
  try {
    return existsSync(candidate);
  } catch {
    return false;
  }
}

export function resolveAstGrepBinary(customCandidates?: readonly string[]): string | null {
  const seen = new Set<string>();
  const homeDir = os.homedir();
  const userCandidates = homeDir
    ? [path.join(homeDir, ".cargo", "bin", "ast-grep"), path.join(homeDir, ".local", "bin", "ast-grep")]
    : [];
  for (const candidate of [...(customCandidates ?? []), ...DEFAULT_AST_GREP_CANDIDATES, ...userCandidates]) {
    if (candidate.trim() === "" || seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    if (executableCandidateExists(candidate)) {
      return candidate;
    }
  }

  let pathEnvironment = process.env["PATH"];
  if (typeof pathEnvironment !== "string") {
    const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path");
    pathEnvironment = pathKey === undefined ? undefined : process.env[pathKey];
  }
  if (typeof pathEnvironment !== "string" || pathEnvironment === "") {
    return null;
  }
  for (const directory of pathEnvironment.split(path.delimiter)) {
    if (directory.trim() === "") {
      continue;
    }
    for (const executableName of ["ast-grep", "ast-grep.exe"] as const) {
      const candidate = path.join(directory, executableName);
      if (!seen.has(candidate) && executableCandidateExists(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function spawnPortableWithTimeout(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ exitCode: number | null; stdout: string }> {
  return new Promise((resolve) => {
    let child;
    try {
      child = experimental_spawnPortableOutputProcess({
        command,
        args: [...args],
        cwd,
      });
    } catch {
      resolve({ exitCode: null, stdout: "" });
      return;
    }

    let stdout = "";
    let finished = false;
    const finish = (exitCode: number | null): void => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      resolve({ exitCode, stdout });
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch (error) {
        void error;
      }
      finish(null);
    }, timeoutMs);
    timer.unref();

    child.stdout.on("data", (chunk: unknown) => {
      if (stdout.length < 8192) {
        stdout += String(chunk);
      }
    });
    child.stderr.resume();
    child.on("error", () => finish(null));
    child.on("close", (exitCode) => finish(exitCode));
  });
}

async function detectAstGrepAvailability(
  input: InspectRepoGroundingHostInput,
  canonicalRoot: string,
  deps: RepoGroundingHostDeps | undefined,
): Promise<boolean> {
  if (input.disableAstGrep) {
    return false;
  }
  const binary = resolveAstGrepBinary(input.astGrepCandidates);
  if (binary === null) {
    return false;
  }
  try {
    const result = typeof deps?.spawnFn === "function"
      ? await deps.spawnFn(binary, ["--version"], canonicalRoot, AST_GREP_VERSION_TIMEOUT_MS)
      : await spawnPortableWithTimeout(binary, ["--version"], canonicalRoot, AST_GREP_VERSION_TIMEOUT_MS);
    return result.exitCode === 0;
  } catch {
    return false;
  }
}

function unavailableGroundingOutput(workspaceRoot: string): InspectRepoGroundingHostOutput {
  return {
    unavailable: "The folder " + workspaceRoot + " does not exist or cannot be read on this machine. Check the path and the machine.",
    canonicalWorkspaceRoot: path.resolve(workspaceRoot),
    section: null,
    hasSourceFiles: false,
    hasPackageOrBuildManifest: false,
    detectedStacks: [],
    entryPoints: [],
    symbols: [],
    astGrepAvailable: false,
    inspectedFileCount: 0,
    productMapMarkdown: null,
    architectureMarkdown: null,
    inFlightMarkdown: null,
    adrFiles: [],
    roadmapMarkdown: null,
    ideasMarkdown: null,
    rulesMarkdown: null,
    packageJsonRaw: null,
    aiFactoryDescriptionMarkdown: null,
    aiFactoryArchitectureMarkdown: null,
    aiFactoryRoadmapMarkdown: null,
    aiFactoryConfig: null,
    aiFactoryRules: [],
    architectureRulesText: null,
    forOwner: null,
    hasAgentsFile: false,
    above: null,
    repositoriesInside: [],
  };
}

/** Above the top of a repository, and above a folder that is in none, lie the texts of other projects. */
function hasAgentsFile(canonicalRoot: string): boolean {
  const has = (folder: string): boolean => existsSync(path.join(folder, "AGENTS.md"));
  const folders: string[] = [];
  for (let at = canonicalRoot; ; at = path.dirname(at)) {
    folders.push(at);
    if (existsSync(path.join(at, ".git"))) return folders.some(has);
    if (path.dirname(at) === at) return has(canonicalRoot);
  }
}

const NAMED_REPOSITORIES = 30;

/** Empty for a repository and for any folder inside one. Hidden folders and those of tools hold no project of the owner. */
function repositoriesInside(canonicalRoot: string): string[] {
  for (let at = canonicalRoot; ; at = path.dirname(at)) {
    if (existsSync(path.join(at, ".git"))) return [];
    if (path.dirname(at) === at) break;
  }
  const found: string[] = [];
  const look = (folder: string, name: string, levelsLeft: number): void => {
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((left, right) => compareBinaryStrings(left.name, right.name))) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || IGNORED_DIRECTORY_NAMES.has(entry.name.toLowerCase())) continue;
      if (found.length >= NAMED_REPOSITORIES) return;
      const inner = path.join(folder, entry.name);
      if (existsSync(path.join(inner, ".git"))) found.push(name + entry.name);
      else if (levelsLeft > 0) look(inner, name + entry.name + "/", levelsLeft - 1);
    }
  };
  look(canonicalRoot, "", 1);
  return found;
}

export async function inspectRepoGroundingOnHost(
  input: InspectRepoGroundingHostInput,
  deps?: RepoGroundingHostDeps,
): Promise<InspectRepoGroundingHostOutput> {
  const logger = createLogger("RepoGroundingHostRepo");
  const canonicalWorkspaceRoot = canonicalizeRoot(input.workspaceRoot);
  if (canonicalWorkspaceRoot === null || !isReadableDirectory(canonicalWorkspaceRoot)) {
    return unavailableGroundingOutput(input.workspaceRoot);
  }

  const requestedMaxFiles = Number.isFinite(input.maxFiles) ? Math.floor(input.maxFiles) : MAX_REPOSITORY_FILES;
  const maxFiles = Math.max(1, Math.min(MAX_REPOSITORY_FILES, requestedMaxFiles));
  const files = scanRepositoryFiles(canonicalWorkspaceRoot, maxFiles);
  const entryPoints = collectEntryPoints(files);
  const detectedStacks = detectStacks(canonicalWorkspaceRoot, files);
  const astGrepAvailable = await detectAstGrepAvailability(input, canonicalWorkspaceRoot, deps);
  const output: InspectRepoGroundingHostOutput = {
    canonicalWorkspaceRoot,
    section: sectionPlaceOf(canonicalWorkspaceRoot),
    hasSourceFiles: files.some((file) => showsAProject(file.relPath)),
    hasPackageOrBuildManifest: files.some((file) => STACK_OF_NAME[posixBasename(file.relPath)] !== undefined),
    detectedStacks,
    entryPoints,
    symbols: extractSymbols(canonicalWorkspaceRoot, files, entryPoints),
    astGrepAvailable,
    inspectedFileCount: files.length,
    ...readProjectNotes(canonicalWorkspaceRoot),
    inFlightMarkdown: readContainedText(canonicalWorkspaceRoot, ".orchestrator/wiki/IN-FLIGHT.md"),
    packageJsonRaw: readRootPackageJson(canonicalWorkspaceRoot),
    above: readNotesAbove(canonicalWorkspaceRoot),
    hasAgentsFile: hasAgentsFile(canonicalWorkspaceRoot),
    repositoriesInside: repositoriesInside(canonicalWorkspaceRoot),
  };
  logger.debug("inspectRepoGrounding", "Repository grounding inspected on host", {
    inspectedFileCount: output.inspectedFileCount,
    astGrepAvailable: output.astGrepAvailable,
    detectedStacks: output.detectedStacks,
  });
  return output;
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
    /^[A-Za-z]:/.test(slashNormalized)
  ) {
    return null;
  }
  const segments = slashNormalized.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0 || segments.some((segment) => segment === ".." || segment === ".")) {
    return null;
  }
  return segments.join("/");
}

function existingPlanningPathIsSymlinkFree(canonicalRoot: string, relPath: string): boolean {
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
    if (!isLeaf && !componentStat.isDirectory()) {
      return false;
    }
    if (isLeaf && !componentStat.isFile()) {
      return false;
    }
  }
  return true;
}

function isAllowedPlanningPath(relPath: string): boolean {
  if (relPath === ARCHITECTURE_RULES_FILE || relPath === FOR_OWNER_FILE || relPath === OWN_CHECKS_FILE) return true;
  if (!PLANNING_PREFIXES.some((prefix) => relPath.startsWith(prefix))) {
    return false;
  }
  return PLANNING_EXTENSIONS.has(posixExtension(relPath));
}

function planningScopeViolation(fileCount: number): WritePmPlanningArtifactsHostOutput {
  const logger = createLogger("RepoGroundingHostRepo");
  logger.warn("writePmPlanningArtifacts", "Refused planning artifact write outside the confined scope", {
    reasonCode: "scope_violation",
    fileCount,
  });
  return {
    ok: false,
    reasonCode: "scope_violation",
    canonicalWorkspaceRoot: null,
    writtenFiles: [],
  };
}

function validatePlanningArtifacts(
  canonicalWorkspaceRoot: string,
  input: WritePmPlanningArtifactsHostInput,
): PmPlanningArtifactFileInput[] | null {
  const logger = createLogger("RepoGroundingHostRepo");
  const normalizedPaths: string[] = [];
  for (const file of input.files) {
    const normalized = normalizedRelativePosixPath(file.relPath);
    if (normalized === null) {
      return null;
    }
    normalizedPaths.push(normalized);
  }

  const canonicalized = canonicalizeWorkspacePaths(
    { workspaceRoot: canonicalWorkspaceRoot, paths: normalizedPaths },
    { logger },
  );
  const validated: PmPlanningArtifactFileInput[] = [];
  for (let index = 0; index < input.files.length; index += 1) {
    const inputFile = input.files[index]!;
    const lexicalRelPath = normalizedPaths[index] as string;
    const entry = canonicalized.entries[index];
    if (entry === undefined || !entry.ok || entry.repoRelPosixPath === null) {
      return null;
    }
    const canonicalRelPath = entry.repoRelPosixPath;
    if (
      !isAllowedPlanningPath(canonicalRelPath) ||
      !existingPlanningPathIsSymlinkFree(canonicalWorkspaceRoot, lexicalRelPath) ||
      !existingPlanningPathIsSymlinkFree(canonicalWorkspaceRoot, canonicalRelPath)
    ) {
      return null;
    }
    validated.push({ ...inputFile, relPath: canonicalRelPath });
  }
  return validated;
}

function isStillWhatWasSeen(canonicalRoot: string, file: PmPlanningArtifactFileInput): boolean {
  if (file.basedOn === undefined) {
    return true;
  }
  let current: string;
  try {
    current = readFileSync(path.join(canonicalRoot, ...file.relPath.split("/")), "utf8");
  } catch (error) {
    // A page that is there and cannot be read was not seen, so it is not replaced either.
    return file.basedOn === null && (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  const unixLines = (text: string) => text.replace(/\r\n?/g, "\n");
  return file.basedOn !== null && unixLines(current) === unixLines(file.basedOn);
}

function ensurePlanningParentDirectory(canonicalRoot: string, relPath: string): boolean {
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

export function writePmPlanningArtifactsOnHost(
  input: WritePmPlanningArtifactsHostInput,
): WritePmPlanningArtifactsHostOutput {
  const logger = createLogger("RepoGroundingHostRepo");
  const canonicalWorkspaceRoot = canonicalizeRoot(input.workspaceRoot);
  if (canonicalWorkspaceRoot === null || input.files.length === 0) {
    return planningScopeViolation(input.files.length);
  }
  const validatedFiles = validatePlanningArtifacts(canonicalWorkspaceRoot, input);
  if (validatedFiles === null) {
    return planningScopeViolation(input.files.length);
  }

  // All pages are compared before the first is written, and nothing else runs in between.
  const changed = validatedFiles.filter((file) => !isStillWhatWasSeen(canonicalWorkspaceRoot, file));
  if (changed.length > 0) {
    logger.info("writePmPlanningArtifacts", "Pages changed since they were read; nothing was written", {
      relPaths: changed.map((file) => file.relPath),
    });
    return { ok: false, reasonCode: PAGES_CHANGED, canonicalWorkspaceRoot, writtenFiles: [] };
  }

  const writtenFiles: WrittenPmPlanningArtifact[] = [];
  try {
    for (const file of validatedFiles) {
      if (!ensurePlanningParentDirectory(canonicalWorkspaceRoot, file.relPath)) {
        throw new Error("Could not create confined planning artifact parent directory.");
      }
      const targetPath = path.join(canonicalWorkspaceRoot, ...file.relPath.split("/"));
      const parentPath = path.dirname(targetPath);
      const tempPath = path.join(parentPath, ".pm-artifact-write-" + randomUUID() + ".tmp");
      const normalizedContent = file.content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      const bytes = Buffer.from(normalizedContent, "utf8");
      try {
        writeFileSync(tempPath, bytes, { flag: "wx" });
        replaceFile(tempPath, targetPath);
      } finally {
        try {
          unlinkSync(tempPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            logger.warn("writePmPlanningArtifacts", "Could not remove temporary planning artifact file", {
              reasonCode: "io_error",
            });
          }
        }
      }
      writtenFiles.push({
        relPath: file.relPath,
        gitBlobSha1: computeGitBlobSha1FromBytes(bytes),
        contentSha256: createHash("sha256").update(bytes).digest("hex"),
      });
    }
  } catch {
    logger.warn("writePmPlanningArtifacts", "Planning artifact write failed on host", {
      reasonCode: "io_error",
      writtenFileCount: writtenFiles.length,
    });
    return {
      ok: false,
      reasonCode: "io_error",
      canonicalWorkspaceRoot,
      writtenFiles,
    };
  }

  logger.debug("writePmPlanningArtifacts", "Planning artifacts written on host", {
    writtenFileCount: writtenFiles.length,
  });
  return {
    ok: true,
    reasonCode: null,
    canonicalWorkspaceRoot,
    writtenFiles,
  };
}
