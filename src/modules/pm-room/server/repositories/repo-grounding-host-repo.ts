import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { experimental_spawnPortableOutputProcess } from "@get-bb/plugin-sdk/host";
import type {
  InspectRepoGroundingHostInput,
  InspectRepoGroundingHostOutput,
  RepoGroundingAdrFile,
  PmPlanningArtifactFileInput,
  WritePmPlanningArtifactsHostInput,
  WritePmPlanningArtifactsHostOutput,
  WrittenPmPlanningArtifact,
} from "@/src/contracts/pm-schemas";
import { PAGES_CHANGED } from "@/src/contracts/pm-schemas";
import { canonicalizeWorkspacePaths } from "@/src/modules/dag-engine/server/host";
import { computeGitBlobSha1FromBytes } from "@/src/modules/memory-hub";
import { createLogger } from "@/src/shared/logger";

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
const MANIFEST_BASENAMES = new Set([
  "package.json",
  "pyproject.toml",
  "Cargo.toml",
  "go.mod",
  "tsconfig.json",
]);
const PLANNING_PREFIXES = [
  ".orchestrator/wiki/",
  ".orchestrator/discovery/",
  ".orchestrator/patches/",
  ".agents/skills/",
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

function isPathWithinRoot(canonicalRoot: string, candidatePath: string): boolean {
  const relative = path.relative(canonicalRoot, candidatePath);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative))
  );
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

function resolveContainedPath(canonicalRoot: string, relPath: string): {
  fullPath: string;
  isFile: boolean;
  isDirectory: boolean;
} | null {
  const slashNormalized = relPath.replace(/\\/g, "/");
  if (
    slashNormalized.trim() === "" ||
    path.isAbsolute(relPath) ||
    path.isAbsolute(slashNormalized) ||
    slashNormalized.startsWith("/") ||
    /^[A-Za-z]:/.test(slashNormalized)
  ) {
    return null;
  }
  const segments = slashNormalized.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0 || segments.some((segment) => segment === "." || segment === "..")) {
    return null;
  }
  let currentPath = canonicalRoot;
  let leafStat = null;
  for (let index = 0; index < segments.length; index += 1) {
    currentPath = path.join(currentPath, segments[index] as string);
    try {
      leafStat = lstatSync(currentPath);
    } catch {
      return null;
    }
    if (leafStat.isSymbolicLink()) {
      return null;
    }
    const isLeaf = index === segments.length - 1;
    if (!isLeaf && !leafStat.isDirectory()) {
      return null;
    }
  }
  if (leafStat === null || !isPathWithinRoot(canonicalRoot, currentPath)) {
    return null;
  }
  return {
    fullPath: currentPath,
    isFile: leafStat.isFile(),
    isDirectory: leafStat.isDirectory(),
  };
}

function readContainedMarkdownFile(canonicalRoot: string, relPath: string): string | null {
  const contained = resolveContainedPath(canonicalRoot, relPath);
  if (contained === null || !contained.isFile) {
    return null;
  }
  try {
    return readFileSync(contained.fullPath, "utf8");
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
    if (basename === "package.json") {
      stacks.add("node");
      collectPackageStacks(canonicalRoot, file, stacks);
    } else if (basename === "tsconfig.json") {
      stacks.add("typescript");
    } else if (basename === "pyproject.toml") {
      stacks.add("python");
    } else if (basename === "Cargo.toml") {
      stacks.add("rust");
    } else if (basename === "go.mod") {
      stacks.add("go");
    }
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

function listProjectLocalSkillNames(canonicalRoot: string): string[] {
  const names = new Set<string>();
  for (const relDir of [".agents/skills", ".claude/skills"]) {
    const dir = resolveContainedPath(canonicalRoot, relDir);
    if (dir === null || !dir.isDirectory) {
      continue;
    }
    let entries: Array<{ name: string; isDirectory: () => boolean; isSymbolicLink: () => boolean }> = [];
    try {
      entries = readdirSync(dir.fullPath, { withFileTypes: true }).sort((a, b) =>
        compareBinaryStrings(a.name, b.name),
      );
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        const skillDoc = resolveContainedPath(canonicalRoot, relDir + "/" + entry.name + "/SKILL.md");
        if (skillDoc !== null && skillDoc.isFile) {
          names.add(entry.name);
        }
      }
    }
  }
  return [...names].sort(compareBinaryStrings).slice(0, 60);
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

function readWikiGroundingFiles(canonicalRoot: string): {
  productMapMarkdown: string | null;
  architectureMarkdown: string | null;
  inFlightMarkdown: string | null;
  roadmapMarkdown: string | null;
  ideasMarkdown: string | null;
  rulesMarkdown: string | null;
  projectLocalSkills: string[];
  packageJsonRaw: string | null;
  aiFactoryDescriptionMarkdown: string | null;
  aiFactoryArchitectureMarkdown: string | null;
  aiFactoryRoadmapMarkdown: string | null;
  adrFiles: RepoGroundingAdrFile[];
  adrCount: number;
} {
  const productMapMarkdown = readContainedMarkdownFile(canonicalRoot, ".orchestrator/wiki/PRODUCT-MAP.md");
  const architectureMarkdown = readContainedMarkdownFile(canonicalRoot, ".orchestrator/wiki/ARCHITECTURE.md");
  const inFlightMarkdown = readContainedMarkdownFile(canonicalRoot, ".orchestrator/wiki/IN-FLIGHT.md");
  const roadmapMarkdown = readContainedMarkdownFile(canonicalRoot, ".orchestrator/wiki/ROADMAP.md");
  const ideasMarkdown = readContainedMarkdownFile(canonicalRoot, ".orchestrator/wiki/IDEAS.md");
  const rulesMarkdown = readContainedMarkdownFile(canonicalRoot, ".orchestrator/wiki/RULES.md");
  const projectLocalSkills = listProjectLocalSkillNames(canonicalRoot);
  const packageJsonRaw = readRootPackageJson(canonicalRoot);
  const aiFactoryDescriptionMarkdown = readContainedMarkdownFile(canonicalRoot, ".ai-factory/DESCRIPTION.md");
  const aiFactoryArchitectureMarkdown = readContainedMarkdownFile(canonicalRoot, ".ai-factory/ARCHITECTURE.md");
  const aiFactoryRoadmapMarkdown = readContainedMarkdownFile(canonicalRoot, ".ai-factory/ROADMAP.md");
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
      const content = readContainedMarkdownFile(canonicalRoot, relPath);
      if (content !== null) {
        wikiRecords.push({ relPath, content });
      }
    }
  }
  return {
    productMapMarkdown,
    architectureMarkdown,
    inFlightMarkdown,
    roadmapMarkdown,
    ideasMarkdown,
    rulesMarkdown,
    projectLocalSkills,
    packageJsonRaw,
    aiFactoryDescriptionMarkdown,
    aiFactoryArchitectureMarkdown,
    aiFactoryRoadmapMarkdown,
    adrFiles: [...own.records, ...wikiRecords],
    adrCount: own.total + wikiRecords.length,
  };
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

function emptyGroundingOutput(workspaceRoot: string): InspectRepoGroundingHostOutput {
  return {
    canonicalWorkspaceRoot: path.resolve(workspaceRoot),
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
    projectLocalSkills: [],
    packageJsonRaw: null,
    aiFactoryDescriptionMarkdown: null,
    aiFactoryArchitectureMarkdown: null,
    aiFactoryRoadmapMarkdown: null,
  };
}

export async function inspectRepoGroundingOnHost(
  input: InspectRepoGroundingHostInput,
  deps?: RepoGroundingHostDeps,
): Promise<InspectRepoGroundingHostOutput> {
  const logger = createLogger("RepoGroundingHostRepo");
  const canonicalWorkspaceRoot = canonicalizeRoot(input.workspaceRoot);
  if (canonicalWorkspaceRoot === null) {
    return emptyGroundingOutput(input.workspaceRoot);
  }

  const requestedMaxFiles = Number.isFinite(input.maxFiles) ? Math.floor(input.maxFiles) : MAX_REPOSITORY_FILES;
  const maxFiles = Math.max(1, Math.min(MAX_REPOSITORY_FILES, requestedMaxFiles));
  const files = scanRepositoryFiles(canonicalWorkspaceRoot, maxFiles);
  const entryPoints = collectEntryPoints(files);
  const detectedStacks = detectStacks(canonicalWorkspaceRoot, files);
  const wikiFiles = readWikiGroundingFiles(canonicalWorkspaceRoot);
  const astGrepAvailable = await detectAstGrepAvailability(input, canonicalWorkspaceRoot, deps);
  const output: InspectRepoGroundingHostOutput = {
    canonicalWorkspaceRoot,
    hasSourceFiles: files.some((file) => isSourceFile(file.relPath)),
    hasPackageOrBuildManifest: files.some((file) => MANIFEST_BASENAMES.has(posixBasename(file.relPath))),
    detectedStacks,
    entryPoints,
    symbols: extractSymbols(canonicalWorkspaceRoot, files, entryPoints),
    astGrepAvailable,
    inspectedFileCount: files.length,
    ...wikiFiles,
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
        renameAtomically(tempPath, targetPath);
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
