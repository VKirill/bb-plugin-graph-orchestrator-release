import type {
  ComposerPrefs,
  IdeaEntrySummary,
  InspectRepoGroundingHostOutput,
  PmGetProjectPassportOutput,
  RoadmapMilestoneSummary,
  TargetArchitecturePattern,
} from "@/src/contracts/pm-schemas";
import type { WikiProvenance } from "@/src/contracts/memory-schemas";
import { serializeWikiMarkdownPage } from "@/src/modules/memory-hub";
import {
  WORLD_MODEL_PATHS,
  parseProductMapMarkdown,
  renderInFlightMarkdown,
  renderProductMapMarkdown,
} from "./world-model";

export const ONBOARDING_WIKI_PATHS = {
  ...WORLD_MODEL_PATHS,
  roadmap: ".orchestrator/wiki/ROADMAP.md",
  ideas: ".orchestrator/wiki/IDEAS.md",
} as const;

export interface OnboardingArtifactFile {
  relPath: string;
  content: string;
}

export interface GenerateOnboardingArtifactsParams {
  projectId: string;
  productTitle?: string;
  primaryGoal: string;
  mode: "greenfield" | "brownfield";
  detectedStacks?: readonly string[];
  entryPoints?: readonly string[];
  targetArchitecture?: TargetArchitecturePattern | string | null;
  stranglerRules?: readonly string[];
  noGos?: readonly string[];
  importAiFactory?: boolean;
  initialMilestones?: readonly string[];
  existingRoadmapMarkdown?: string | null;
  existingIdeasMarkdown?: string | null;
  existingInFlightMarkdown?: string | null;
  aiFactoryDescriptionMarkdown?: string | null;
  aiFactoryArchitectureMarkdown?: string | null;
  aiFactoryRoadmapMarkdown?: string | null;
  inspection?: InspectRepoGroundingHostOutput;
  /** AI Factory describes the structure: the page only names the mode and leads there. */
  structureDescribedByAiFactory?: boolean;
  nowMs?: number;
}

export interface GeneratedOnboardingArtifacts {
  files: OnboardingArtifactFile[];
  productMapMarkdown: string;
  architectureMarkdown: string;
  roadmapMarkdown: string;
  ideasMarkdown: string;
  inFlightMarkdown: string;
  adrMarkdown: string;
  importedFromAiFactory: boolean;
}

export interface BuildProjectPassportParams {
  projectId: string;
  connected?: boolean;
  onboarded?: boolean;
  mode?: "greenfield" | "brownfield" | "unknown";
  workspaceRoot?: string | null;
  hostId?: string | null;
  detectedStacks?: readonly string[];
  entryPoints?: readonly string[];
  productMapMarkdown?: string | null;
  architectureMarkdown?: string | null;
  roadmapMarkdown?: string | null;
  ideasMarkdown?: string | null;
  aiFactoryDescriptionMarkdown?: string | null;
  aiFactoryArchitectureMarkdown?: string | null;
  aiFactoryRoadmapMarkdown?: string | null;
  adrCount?: number;
  inspection?: InspectRepoGroundingHostOutput;
}

export interface IdeaAppendInput {
  title: string;
  summary?: string;
  status?: IdeaEntrySummary["status"];
  createdAt?: string;
  projectId?: string;
  nowMs?: number;
}

export interface MilestoneAppendInput {
  title: string;
  summary?: string;
  status?: RoadmapMilestoneSummary["status"];
  projectId?: string;
  nowMs?: number;
}

const DEFAULT_SUMMARY_CHARS = 280;
const IMPORT_EXCERPT_CHARS = 1600;

function normalizeMarkdown(markdown: string): string {
  return markdown.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function stripLeadingFrontmatter(markdown: string): string {
  const normalized = normalizeMarkdown(markdown);
  const lines = normalized.split("\n");
  if (lines[0] !== "---") {
    return normalized;
  }
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === "---") {
      return lines.slice(index + 1).join("\n");
    }
  }
  return normalized;
}

function stripMarkdownInline(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*_]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateAtWord(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  const slice = text.slice(0, Math.max(0, maxChars - 1));
  const lastSpace = slice.lastIndexOf(" ");
  const compact = (lastSpace >= Math.floor(maxChars * 0.55) ? slice.slice(0, lastSpace) : slice).trimEnd();
  return compact + "…";
}

function markdownBodyExcerpt(markdown: string | null, maxChars = IMPORT_EXCERPT_CHARS): string {
  if (markdown === null) {
    return "";
  }
  const lines = stripLeadingFrontmatter(markdown)
    .split("\n")
    .filter((line) => !line.trim().startsWith("<!--"));
  const kept: string[] = [];
  let length = 0;
  let truncated = false;
  for (const line of lines) {
    const addition = (kept.length === 0 ? 0 : 1) + line.length;
    if (length + addition > maxChars && kept.length > 0) {
      truncated = true;
      break;
    }
    kept.push(line);
    length += addition;
  }
  const body = kept.join("\n").trim();
  if (!truncated) {
    return body;
  }
  return body;
}

export function extractMarkdownSummary(markdown: string | null, maxChars = DEFAULT_SUMMARY_CHARS): string {
  if (markdown === null) {
    return "";
  }
  const lines = stripLeadingFrontmatter(markdown).split("\n");
  const collected: string[] = [];
  let started = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("<!--")) {
      if (started) {
        break;
      }
      continue;
    }
    if (/^#{1,6}\s+/.test(line) || (!started && line.startsWith(">"))) {
      if (started) {
        break;
      }
      continue;
    }
    const cleaned = stripMarkdownInline(line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, ""));
    if (cleaned === "") {
      continue;
    }
    collected.push(cleaned);
    started = true;
  }
  return truncateAtWord(collected.join(" "), Math.max(1, maxChars));
}

function normalizeArchitecturePatternLabel(value: string): string | null {
  const compact = value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (compact.includes("structured modules")) {
    return "structured-modules";
  }
  if (compact.includes("feature sliced")) {
    return "feature-sliced";
  }
  if (compact.includes("clean hexagonal") || compact.includes("hexagonal")) {
    return "clean-hexagonal";
  }
  if (compact.includes("modular monolith")) {
    return "modular-monolith";
  }
  if (compact.includes("keep existing")) {
    return "keep-existing";
  }
  return null;
}

export function extractTargetArchitecture(architectureMarkdown: string | null): string | null {
  if (architectureMarkdown === null) {
    return null;
  }
  const body = stripLeadingFrontmatter(architectureMarkdown);
  const explicit = body.match(/target architecture(?: pattern)?\s*(?:is|:|-)\s*[*_`]*([^\n*_`]+)/i);
  if (explicit?.[1] !== undefined) {
    const normalized = normalizeArchitecturePatternLabel(explicit[1]);
    if (normalized !== null) {
      return normalized;
    }
    const cleaned = stripMarkdownInline(explicit[1]).replace(/[.;].*$/, "").trim();
    if (cleaned !== "") {
      return cleaned;
    }
  }
  const targetSection = body.match(/target architecture[\s\S]{0,700}/i)?.[0] ?? body.slice(0, 1200);
  return normalizeArchitecturePatternLabel(targetSection);
}

function cleanMilestoneTitle(rawText: string): string {
  let text = stripMarkdownInline(rawText);
  text = text.replace(/^((?:M|MS|milestone)[\s_-]*\d+)\s*[:\-–—]?\s*/i, "");
  text = text.replace(/\s+[—–-]\s+.*$/, "");
  text = text.replace(/\s+\((?:in progress|in_progress|active|done|complete|completed)\)\s*$/i, "");
  text = text.replace(/\s+\((?:status|created)(?::|\s).*$/i, "");
  return text.trim() || "Untitled milestone";
}

function milestoneStatus(marker: string, text: string): RoadmapMilestoneSummary["status"] {
  const normalizedMarker = marker.toLowerCase();
  if (normalizedMarker === "x") {
    return "done";
  }
  if (normalizedMarker === "~" || normalizedMarker === "-" || normalizedMarker === ">") {
    return "in_progress";
  }
  if (/\b(?:in progress|in_progress|active)\b/i.test(text)) {
    return "in_progress";
  }
  if (/\b(?:done|complete|completed)\b/i.test(text)) {
    return "done";
  }
  return "pending";
}

function extractMilestoneId(text: string, fallbackIndex: number): string {
  const match = text.match(/\b(?:M|MS|milestone)[\s_-]*(\d+)\b/i);
  if (match?.[1] !== undefined) {
    return "M" + String(Number(match[1]));
  }
  return "M" + String(fallbackIndex + 1);
}

function parseRoadmapCheckboxLine(line: string): { marker: string; text: string } | null {
  const match = line.match(/^\s*[-*+]\s+\[([^\]])\]\s+(.+?)\s*$/);
  if (!match) {
    return null;
  }
  return { marker: match[1] as string, text: match[2] as string };
}

function linesInLevelTwoSection(lines: readonly string[], sectionName: string): string[] {
  const headingPattern = new RegExp("^##\\s+" + sectionName + "\\s*$", "i");
  const headingIndex = lines.findIndex((line) => headingPattern.test(line.trim()));
  if (headingIndex < 0) {
    return [...lines];
  }
  let sectionEnd = lines.length;
  for (let index = headingIndex + 1; index < lines.length; index += 1) {
    if (/^##\s+/.test((lines[index] as string).trim())) {
      sectionEnd = index;
      break;
    }
  }
  return lines.slice(headingIndex + 1, sectionEnd);
}

export function parseRoadmapMilestones(markdown: string | null): RoadmapMilestoneSummary[] {
  if (markdown === null) {
    return [];
  }
  const lines = linesInLevelTwoSection(stripLeadingFrontmatter(markdown).split("\n"), "Milestones");
  const milestones: RoadmapMilestoneSummary[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const parsedLine = parseRoadmapCheckboxLine(line);
    if (parsedLine === null) {
      continue;
    }
    const id = extractMilestoneId(parsedLine.text, milestones.length);
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    milestones.push({
      id,
      title: cleanMilestoneTitle(parsedLine.text),
      status: milestoneStatus(parsedLine.marker, parsedLine.text),
      rawLine: line.trim(),
    });
  }
  return milestones;
}

function parseIdeaStatus(text: string): IdeaEntrySummary["status"] {
  const explicit = text.match(/^\[(backlog|promoted|archived)\]\s*/i)?.[1]?.toLowerCase();
  if (explicit === "promoted" || explicit === "archived") {
    return explicit;
  }
  return "backlog";
}

function extractIdeaId(text: string, fallbackIndex: number): string {
  const match = text.match(/\bIDEA[\s_-]*(\d+)\b/i);
  if (match?.[1] !== undefined) {
    return "IDEA-" + String(Number(match[1])).padStart(4, "0");
  }
  return "IDEA-" + String(fallbackIndex + 1).padStart(4, "0");
}

function extractIdeaCreatedAt(text: string): string | undefined {
  const match = text.match(/(?:created(?:\s*at)?\s*:\s*)([0-9]{4}-[0-9]{2}-[0-9]{2}(?:T[^\s)]+)?)/i);
  return match?.[1];
}

function cleanIdeaTitle(rawText: string): string {
  let text = rawText.replace(/^\[(?:backlog|promoted|archived| |x|X)\]\s*/i, "");
  text = stripMarkdownInline(text);
  text = text.replace(/^IDEA[\s_-]*\d+\s*[:\-–—]?\s*/i, "");
  text = text.replace(/\s+[—–-]\s+.*$/, "");
  text = text.replace(/\s*\(created(?:\s*at)?\s*:.*$/i, "");
  text = text.replace(/\s*_?created(?:\s*at)?\s*:.*$/i, "");
  return text.trim() || "Untitled idea";
}

export function parseIdeasList(markdown: string | null): IdeaEntrySummary[] {
  if (markdown === null) {
    return [];
  }
  const bodyLines = stripLeadingFrontmatter(markdown).split("\n");
  const hasIdeasSection = bodyLines.some((line) => /^##\s+Ideas\s*$/i.test(line.trim()));
  const lines = linesInLevelTwoSection(bodyLines, "Ideas");
  const ideas: IdeaEntrySummary[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const bullet = line.match(/^\s*[-*+]\s+(.+?)\s*$/);
    if (!bullet) {
      continue;
    }
    const text = bullet[1] as string;
    if (/^No ideas captured yet/i.test(stripMarkdownInline(text))) {
      continue;
    }
    if (!hasIdeasSection && !/\bIDEA[\s_-]*\d+\b/i.test(text) && !/^\[(?:backlog|promoted|archived| |x|X)\]/i.test(text)) {
      continue;
    }
    const id = extractIdeaId(text, ideas.length);
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    const createdAt = extractIdeaCreatedAt(text);
    ideas.push({
      id,
      title: cleanIdeaTitle(text),
      status: parseIdeaStatus(text),
      ...(createdAt === undefined ? {} : { createdAt }),
    });
  }
  return ideas;
}

function makeProvenance(projectId: string, nowMs: number): WikiProvenance {
  return {
    sourceRun: "pm-room:onboarding",
    fetchedAt: nowMs,
    projectScope: projectId,
    authorKind: "pm",
    rawTracePtr: "pm-room://onboarding",
    version: 1,
    invalidationRule: {
      gitBlobShas: {},
      maxAgeDays: null,
    },
  };
}

function serializeOnboardingPage(params: {
  projectId: string;
  canonicalSuffix: string;
  title: string;
  relPath: string;
  entityType: "project" | "decision";
  bodyMarkdown: string;
  nowMs: number;
  scopePaths?: readonly string[];
}): string {
  return serializeWikiMarkdownPage({
    canonicalId: "project:" + params.projectId + ":" + params.canonicalSuffix,
    title: params.title,
    relPath: params.relPath,
    entityType: params.entityType,
    scopePaths: [...(params.scopePaths ?? [])],
    supersedes: null,
    provenance: makeProvenance(params.projectId, params.nowMs),
    bodyMarkdown: params.bodyMarkdown,
  });
}

function listOrPlaceholder(items: readonly string[], placeholder: string): string {
  return items.length === 0 ? placeholder : items.map((item) => "- " + item).join("\n");
}

function targetArchitectureLabel(pattern: string): string {
  const normalized = normalizeArchitecturePatternLabel(pattern) ?? pattern;
  switch (normalized) {
    case "structured-modules":
      return "Structured Modules";
    case "feature-sliced":
      return "Feature-Sliced";
    case "clean-hexagonal":
      return "Clean / Hexagonal";
    case "modular-monolith":
      return "Modular Monolith";
    case "keep-existing":
      return "Keep Existing";
    default:
      return pattern;
  }
}

function normalizeTargetArchitecture(pattern: string | null | undefined, mode: "greenfield" | "brownfield"): string {
  if (pattern !== null && pattern !== undefined && pattern.trim() !== "") {
    return normalizeArchitecturePatternLabel(pattern) ?? pattern.trim();
  }
  return mode === "brownfield" ? "keep-existing" : "structured-modules";
}

function defaultStranglerRules(pattern: string): string[] {
  if (pattern === "keep-existing") {
    return [
      "Keep the existing architecture as the reference boundary and introduce new seams only where they reduce risk.",
      "Legacy files migrate opportunistically when touched; never pause product work for a big-bang rewrite.",
      "Every migrated slice keeps behavior covered by a regression or characterization test.",
    ];
  }
  return [
    "All new code follows the target architecture pattern from its first commit.",
    "Legacy files migrate opportunistically when touched; never pause product work for a big-bang rewrite.",
    "New code must not deepen dependencies on legacy internals when a port, adapter, or module boundary can own the seam.",
    "Every migrated slice keeps behavior covered by a regression or characterization test.",
  ];
}

function renderImportedExcerpt(
  title: string,
  markdown: string | null,
  sourcePath?: string,
): string {
  const excerpt = markdownBodyExcerpt(markdown);
  if (excerpt === "") {
    return "";
  }
  const pointer = sourcePath === undefined ? "" : "\n\n_Full source: `" + sourcePath + "` (read on demand)._";
  return "\n## " + title + "\n\n" + excerpt + pointer + "\n";
}

function extractArchitectureSummary(
  architectureMarkdown: string | null,
  aiFactoryArchitecture: string | null,
  maxChars = 240,
): string {
  if (architectureMarkdown !== null) {
    const body = stripLeadingFrontmatter(architectureMarkdown);
    const lines = body.split("\n");
    const preferredHeadings = [
      /^##\s+Target Architecture\b/i,
      /^##\s+(?:System\s+)?Architecture(?:\s+Overview|\s+Summary)?\b/i,
      /^##\s+Imported\s+`?\.ai-factory`?\s+Architecture\b/i,
      /^##\s+Repository Reality\b/i,
    ];
    for (const headingRe of preferredHeadings) {
      const idx = lines.findIndex((line) => headingRe.test(line.trim()));
      if (idx < 0) {
        continue;
      }
      let end = lines.length;
      for (let i = idx + 1; i < lines.length; i += 1) {
        if (/^##\s+/.test((lines[i] ?? "").trim())) {
          end = i;
          break;
        }
      }
      const sectionText = lines.slice(idx + 1, end).join("\n");
      const summary = extractMarkdownSummary(sectionText, maxChars);
      if (summary !== "") {
        return summary;
      }
    }
    // Strip ## Primary Goal / ## Product Goal before generic fallback so goal text never leaks as architecture summary
    const filtered: string[] = [];
    let skippingGoal = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (/^##\s+/.test(trimmed)) {
        skippingGoal = /^##\s+(?:Primary|Product)\s+Goal\b/i.test(trimmed);
      }
      if (!skippingGoal) {
        filtered.push(line);
      }
    }
    const nonGoalSummary = extractMarkdownSummary(filtered.join("\n"), maxChars);
    if (nonGoalSummary !== "") {
      return nonGoalSummary;
    }
  }
  return extractMarkdownSummary(aiFactoryArchitecture, maxChars);
}

function extractPackageScriptCommands(packageJsonRaw: string | null | undefined): string[] {
  if (packageJsonRaw === null || packageJsonRaw === undefined || packageJsonRaw.trim() === "") {
    return [];
  }
  try {
    const parsed = JSON.parse(packageJsonRaw) as { scripts?: Record<string, unknown> };
    if (parsed.scripts === undefined || parsed.scripts === null || typeof parsed.scripts !== "object") {
      return [];
    }
    const wanted = [
      "dev",
      "build",
      "typecheck",
      "lint",
      "test",
      "test:architecture",
      "verify",
      "check",
    ] as const;
    const commands: string[] = [];
    for (const key of wanted) {
      const value = parsed.scripts[key];
      if (typeof value === "string" && value.trim() !== "") {
        const cleaned = value.trim();
        const clipped = cleaned.length > 180 ? truncateAtWord(cleaned, 180) : cleaned;
        commands.push(`\`npm ${key === "test" ? "test" : "run " + key}\` — \`${clipped}\``);
      }
    }
    return commands;
  } catch {
    return [];
  }
}

const AI_FACTORY_STRUCTURE_LINK = "[.ai-factory/ARCHITECTURE.md](../../.ai-factory/ARCHITECTURE.md)";

function renderArchitecturePointer(productTitle: string, mode: "greenfield" | "brownfield"): string {
  return [
    "# Architecture: " + productTitle,
    "",
    "- Mode: " + mode,
    "",
    "The structure is described in " + AI_FACTORY_STRUCTURE_LINK + ". Correct it there: a second description here would grow old beside it.",
    "",
  ].join("\n");
}

function renderArchitectureBody(params: {
  productTitle: string;
  primaryGoal: string;
  mode: "greenfield" | "brownfield";
  detectedStacks: readonly string[];
  entryPoints: readonly string[];
  targetArchitecture: string;
  stranglerRules: readonly string[];
  noGos: readonly string[];
  aiFactoryArchitectureMarkdown: string | null;
  packageJsonRaw?: string | null;
}): string {
  const label = targetArchitectureLabel(params.targetArchitecture);
  const scriptCommands = extractPackageScriptCommands(params.packageJsonRaw);
  return [
    "# Architecture: " + params.productTitle,
    "",
    "## Primary Goal",
    "",
    params.primaryGoal,
    "",
    "## Repository Reality",
    "",
    "- Mode: " + params.mode,
    "- Detected stacks: " + (params.detectedStacks.length === 0 ? "none detected" : params.detectedStacks.join(", ")),
    "- Entry points: " + (params.entryPoints.length === 0 ? "none detected" : params.entryPoints.join(", ")),
    ...(scriptCommands.length > 0
      ? [
          "",
          "## Build & Verification Commands",
          "",
          ...scriptCommands.map((cmd) => "- " + cmd),
        ]
      : []),
    "",
    "## Target Architecture & Strangler Fig Migration Rules",
    "",
    "Target architecture: **" + label + "** (`" + params.targetArchitecture + "`).",
    "",
    "All new code follows the chosen target architecture. Legacy files migrate opportunistically when they are touched; the project must not attempt a risky big-bang rewrite.",
    "",
    ...params.stranglerRules.map((rule) => "- " + rule),
    "",
    "## No-Gos",
    "",
    listOrPlaceholder(params.noGos, "_No No-Gos recorded yet._"),
    "",
    renderImportedExcerpt(
      "Imported `.ai-factory` Architecture Excerpt",
      params.aiFactoryArchitectureMarkdown,
      ".ai-factory/ARCHITECTURE.md",
    ),
  ].join("\n").replace(/\n{4,}/g, "\n\n\n");
}

function milestoneLine(title: string, index: number, status: RoadmapMilestoneSummary["status"] = "pending"): string {
  const cleanTitle = stripMarkdownInline(title).replace(/^M\s*\d+\s*[:\-–—]?\s*/i, "").trim();
  const marker = status === "done" ? "x" : status === "in_progress" ? "~" : " ";
  return "- [" + marker + "] **M" + String(index + 1) + ": " + (cleanTitle === "" ? title : cleanTitle) + "**";
}

function mergeMilestoneLines(
  existingMarkdown: string | null,
  initialMilestones: readonly string[],
  importedMarkdown: string | null = null,
): string[] {
  const existingMilestones = parseRoadmapMilestones(existingMarkdown);
  const lines = existingMilestones.map((milestone) => milestone.rawLine);
  const existingTitles = new Set(existingMilestones.map((milestone) => milestone.title.toLowerCase()));
  const existingIds = existingMilestones.map((milestone) => milestone.id);
  const usedNumericIds = new Set(
    existingIds
      .map((id) => id.match(/^M(\d+)$/i)?.[1])
      .filter((value): value is string => value !== undefined)
      .map((value) => Number(value)),
  );
  let nextIndex = nextNumericId(existingIds, "M") - 1;
  const normalizedMilestoneTitle = (title: string): string =>
    stripMarkdownInline(title).replace(/^M\s*\d+\s*[:\-–—]?\s*/i, "").trim().toLowerCase();
  const rememberTitle = (normalizedTitle: string): void => {
    if (normalizedTitle !== "") {
      existingTitles.add(normalizedTitle);
    }
  };
  const appendCanonicalMilestone = (title: string, status: RoadmapMilestoneSummary["status"], normalizedTitle: string): void => {
    lines.push(milestoneLine(title, nextIndex, status));
    usedNumericIds.add(nextIndex + 1);
    rememberTitle(normalizedTitle);
    nextIndex += 1;
  };
  for (const milestone of parseRoadmapMilestones(importedMarkdown)) {
    const normalizedTitle = normalizedMilestoneTitle(milestone.title);
    if (normalizedTitle !== "" && existingTitles.has(normalizedTitle)) {
      continue;
    }
    const numericId = Number(milestone.id.slice(1));
    if (Number.isInteger(numericId) && numericId > 0 && !usedNumericIds.has(numericId)) {
      lines.push(milestone.rawLine);
      usedNumericIds.add(numericId);
      rememberTitle(normalizedTitle);
      nextIndex = Math.max(nextIndex, numericId);
      continue;
    }
    appendCanonicalMilestone(milestone.title, milestone.status, normalizedTitle);
  }
  for (const title of initialMilestones) {
    const normalizedTitle = normalizedMilestoneTitle(title);
    if (normalizedTitle !== "" && existingTitles.has(normalizedTitle)) {
      continue;
    }
    appendCanonicalMilestone(title, "pending", normalizedTitle);
  }
  return lines;
}

function renderRoadmapBody(params: {
  productTitle: string;
  mode: "greenfield" | "brownfield";
  milestoneLines: readonly string[];
  aiFactoryRoadmapMarkdown: string | null;
}): string {
  const modeLine = params.mode === "greenfield"
    ? "Wave 0 must prove a walking skeleton before broad parallel execution."
    : "Brownfield work follows the Strangler Fig rules: new slices use the target architecture while legacy code migrates opportunistically.";
  return [
    "# Roadmap: " + params.productTitle,
    "",
    modeLine,
    "",
    "## Milestones",
    "",
    params.milestoneLines.length === 0 ? "_No milestones recorded yet._" : params.milestoneLines.join("\n"),
    "",
    renderImportedExcerpt("Imported `.ai-factory` Roadmap Excerpt", params.aiFactoryRoadmapMarkdown),
  ].join("\n").replace(/\n{4,}/g, "\n\n\n");
}

function renderIdeasBody(productTitle: string, existingIdeasMarkdown: string | null): string {
  const ideas = parseIdeasList(existingIdeasMarkdown);
  const lines = ideas.map((idea) => {
    const createdAt = idea.createdAt === undefined ? "" : " _(created: " + idea.createdAt + ")_";
    return "- [" + idea.status + "] **" + idea.id + ":** " + idea.title + createdAt;
  });
  return [
    "# Ideas: " + productTitle,
    "",
    "Promising brainstorm options are captured here before they become roadmap milestones or discovery briefs.",
    "",
    "## Ideas",
    "",
    lines.length === 0 ? "_No ideas captured yet._" : lines.join("\n"),
    "",
  ].join("\n");
}

function renderAdrBody(params: {
  productTitle: string;
  primaryGoal: string;
  mode: "greenfield" | "brownfield";
  targetArchitecture: string;
  stranglerRules: readonly string[];
}): string {
  const label = targetArchitectureLabel(params.targetArchitecture);
  return [
    "# ADR-0001: Project architecture",
    "",
    "- Status: accepted",
    "",
    "## Context",
    "",
    params.productTitle + " is connected as a " + params.mode + " project. Primary goal: " + params.primaryGoal,
    "",
    "## Decision",
    "",
    "Adopt **" + label + "** (`" + params.targetArchitecture + "`) as the target architecture for new work.",
    "",
    "## Consequences",
    "",
    ...params.stranglerRules.map((rule) => "- " + rule),
    "",
  ].join("\n");
}

export function decisionRecordCount(inspection: InspectRepoGroundingHostOutput): number {
  return inspection.adrCount ?? inspection.adrFiles.length;
}

function hasOwnDecisionRecords(inspection: InspectRepoGroundingHostOutput): boolean {
  return decisionRecordCount(inspection) > inspection.adrFiles.length ||
    inspection.adrFiles.some((file) => !file.relPath.startsWith(ONBOARDING_WIKI_PATHS.decisionsDir + "/"));
}

export function generateOnboardingArtifacts(params: GenerateOnboardingArtifactsParams): GeneratedOnboardingArtifacts {
  const nowMs = params.nowMs ?? 0;
  const inspection = params.inspection;
  const productTitle = params.productTitle ?? "Project " + params.projectId;
  const detectedStacks = [...(params.detectedStacks ?? inspection?.detectedStacks ?? [])];
  const entryPoints = [...(params.entryPoints ?? inspection?.entryPoints ?? [])];
  const importAiFactory = params.importAiFactory !== false;
  const aiFactoryDescription = importAiFactory ? params.aiFactoryDescriptionMarkdown ?? inspection?.aiFactoryDescriptionMarkdown ?? null : null;
  const aiFactoryArchitecture = importAiFactory ? params.aiFactoryArchitectureMarkdown ?? inspection?.aiFactoryArchitectureMarkdown ?? null : null;
  const aiFactoryRoadmap = importAiFactory ? params.aiFactoryRoadmapMarkdown ?? inspection?.aiFactoryRoadmapMarkdown ?? null : null;
  const importedArchitecturePattern =
    aiFactoryArchitecture !== null ? extractTargetArchitecture(aiFactoryArchitecture) : null;
  const requestedArchitecture =
    params.targetArchitecture === null ||
    params.targetArchitecture === undefined ||
    params.targetArchitecture === "keep-existing"
      ? importedArchitecturePattern ?? params.targetArchitecture
      : params.targetArchitecture;
  const targetArchitecture = normalizeTargetArchitecture(requestedArchitecture, params.mode);
  const stranglerRules = [...(params.stranglerRules ?? defaultStranglerRules(targetArchitecture))];
  const noGos = [...(params.noGos ?? [])];
  const existingRoadmap = params.existingRoadmapMarkdown ?? inspection?.roadmapMarkdown ?? null;
  const existingIdeas = params.existingIdeasMarkdown ?? inspection?.ideasMarkdown ?? null;
  const initialMilestones = params.initialMilestones ?? (params.mode === "greenfield"
    ? ["Prove the walking skeleton end to end"]
    : ["Pilot the target architecture on one vertical slice"]);
  const milestoneLines = mergeMilestoneLines(existingRoadmap, initialMilestones, aiFactoryRoadmap);
  const importedFromAiFactory = [aiFactoryDescription, aiFactoryArchitecture, aiFactoryRoadmap].some((markdown) => markdown !== null);

  let productMapMarkdown = renderProductMapMarkdown({
    projectId: params.projectId,
    productTitle,
    primaryGoal: params.primaryGoal,
    noGos,
    nowMs,
    sourceRun: "pm-room:onboarding",
  });
  const importedDescription = renderImportedExcerpt(
    "Imported `.ai-factory` Description Excerpt",
    aiFactoryDescription,
    ".ai-factory/DESCRIPTION.md",
  );
  if (importedDescription !== "") {
    productMapMarkdown = productMapMarkdown.trimEnd() + "\n" + importedDescription;
  }

  const architectureMarkdown = serializeOnboardingPage({
    projectId: params.projectId,
    canonicalSuffix: "architecture",
    title: "Architecture: " + productTitle,
    relPath: ONBOARDING_WIKI_PATHS.architecture,
    entityType: "project",
    bodyMarkdown: params.structureDescribedByAiFactory === true ? renderArchitecturePointer(productTitle, params.mode) : renderArchitectureBody({
      productTitle,
      primaryGoal: params.primaryGoal,
      mode: params.mode,
      detectedStacks,
      entryPoints,
      targetArchitecture,
      stranglerRules,
      noGos,
      aiFactoryArchitectureMarkdown: aiFactoryArchitecture,
      packageJsonRaw: inspection?.packageJsonRaw ?? null,
    }),
    nowMs,
    scopePaths: entryPoints,
  });
  const roadmapMarkdown = serializeOnboardingPage({
    projectId: params.projectId,
    canonicalSuffix: "roadmap",
    title: "Roadmap: " + productTitle,
    relPath: ONBOARDING_WIKI_PATHS.roadmap,
    entityType: "project",
    bodyMarkdown: renderRoadmapBody({
      productTitle,
      mode: params.mode,
      milestoneLines,
      aiFactoryRoadmapMarkdown: aiFactoryRoadmap,
    }),
    nowMs,
  });
  const ideasMarkdown = serializeOnboardingPage({
    projectId: params.projectId,
    canonicalSuffix: "ideas",
    title: "Ideas: " + productTitle,
    relPath: ONBOARDING_WIKI_PATHS.ideas,
    entityType: "project",
    bodyMarkdown: renderIdeasBody(productTitle, existingIdeas),
    nowMs,
  });
  const inFlightMarkdown = params.existingInFlightMarkdown ?? inspection?.inFlightMarkdown ?? renderInFlightMarkdown([], {
    projectId: params.projectId,
    nowMs,
  });
  const adrRelPath = ONBOARDING_WIKI_PATHS.decisionsDir + "/ADR-0001-architecture.md";
  const adrMarkdown = serializeOnboardingPage({
    projectId: params.projectId,
    canonicalSuffix: "decision-adr-0001-architecture",
    title: "ADR-0001: Project architecture",
    relPath: adrRelPath,
    entityType: "decision",
    bodyMarkdown: renderAdrBody({
      productTitle,
      primaryGoal: params.primaryGoal,
      mode: params.mode,
      targetArchitecture,
      stranglerRules,
    }),
    nowMs,
  });

  const files = [
    { relPath: ONBOARDING_WIKI_PATHS.productMap, content: productMapMarkdown },
    { relPath: ONBOARDING_WIKI_PATHS.architecture, content: architectureMarkdown },
    { relPath: ONBOARDING_WIKI_PATHS.roadmap, content: roadmapMarkdown },
    { relPath: ONBOARDING_WIKI_PATHS.ideas, content: ideasMarkdown },
    { relPath: ONBOARDING_WIKI_PATHS.inFlight, content: inFlightMarkdown },
    // Beside the project's own records a starter record would be a second, competing source.
    ...(inspection && hasOwnDecisionRecords(inspection) ? [] : [{ relPath: adrRelPath, content: adrMarkdown }]),
  ];

  return {
    files,
    productMapMarkdown,
    architectureMarkdown,
    roadmapMarkdown,
    ideasMarkdown,
    inFlightMarkdown,
    adrMarkdown,
    importedFromAiFactory,
  };
}

function trimBlankLines(lines: readonly string[]): string[] {
  const output = [...lines];
  while (output.length > 0 && output[0]?.trim() === "") {
    output.shift();
  }
  while (output.length > 0 && output[output.length - 1]?.trim() === "") {
    output.pop();
  }
  return output;
}

function appendSectionEntry(
  markdown: string,
  entryLine: string,
  placeholderPattern: RegExp,
  sectionHeadingPattern: RegExp,
): string {
  const lines = normalizeMarkdown(markdown).trimEnd().split("\n");
  const headingIndex = lines.findIndex((line) => sectionHeadingPattern.test(line));
  if (headingIndex < 0) {
    return lines.join("\n").replace(placeholderPattern, "").trimEnd() + "\n" + entryLine + "\n";
  }
  let sectionEnd = lines.length;
  for (let index = headingIndex + 1; index < lines.length; index += 1) {
    if (/^##\s+/.test(lines[index] as string)) {
      sectionEnd = index;
      break;
    }
  }
  const sectionLines = trimBlankLines(lines.slice(headingIndex + 1, sectionEnd))
    .filter((line) => !placeholderPattern.test(line));
  const merged = [
    ...lines.slice(0, headingIndex + 1),
    "",
    ...sectionLines,
    entryLine,
    "",
    ...lines.slice(sectionEnd),
  ];
  return merged.join("\n").replace(/\n{4,}/g, "\n\n\n").trimEnd() + "\n";
}

function nextNumericId(ids: readonly string[], prefix: "M" | "IDEA"): number {
  let max = 0;
  const pattern = prefix === "M" ? /^M(\d+)$/i : /^IDEA-(\d+)$/i;
  for (const id of ids) {
    const match = id.match(pattern);
    if (match?.[1] !== undefined) {
      max = Math.max(max, Number(match[1]));
    }
  }
  return max + 1;
}

function fallbackWikiPage(params: {
  projectId: string;
  title: string;
  relPath: string;
  bodyMarkdown: string;
  nowMs: number;
}): string {
  return serializeOnboardingPage({
    projectId: params.projectId,
    canonicalSuffix: params.relPath.endsWith("IDEAS.md") ? "ideas" : "roadmap",
    title: params.title,
    relPath: params.relPath,
    entityType: "project",
    bodyMarkdown: params.bodyMarkdown,
    nowMs: params.nowMs,
  });
}

function isoDateFromMs(nowMs: number | undefined): string {
  return new Date(nowMs ?? Date.now()).toISOString().slice(0, 10);
}

export function appendIdeaMarkdown(existingMarkdown: string | null, entry: IdeaAppendInput): string {
  const base = existingMarkdown ?? fallbackWikiPage({
    projectId: entry.projectId ?? "unknown-project",
    title: "Ideas",
    relPath: ONBOARDING_WIKI_PATHS.ideas,
    bodyMarkdown: "# Ideas\n\n## Ideas\n\n",
    nowMs: entry.nowMs ?? 0,
  });
  const existingIdeas = parseIdeasList(base);
  const id = "IDEA-" + String(nextNumericId(existingIdeas.map((idea) => idea.id), "IDEA")).padStart(4, "0");
  const status = entry.status ?? "backlog";
  const createdAt = entry.createdAt ?? isoDateFromMs(entry.nowMs);
  const summary = entry.summary === undefined || entry.summary.trim() === "" ? "" : " — " + stripMarkdownInline(entry.summary);
  const line = "- [" + status + "] **" + id + ":** " + stripMarkdownInline(entry.title) + summary + " _(created: " + createdAt + ")_";
  return appendSectionEntry(base, line, /^\s*_No ideas captured yet\._\s*$/, /^##\s+Ideas\s*$/i);
}

export function appendRoadmapMilestoneMarkdown(existingMarkdown: string | null, entry: MilestoneAppendInput): string {
  const base = existingMarkdown ?? fallbackWikiPage({
    projectId: entry.projectId ?? "unknown-project",
    title: "Roadmap",
    relPath: ONBOARDING_WIKI_PATHS.roadmap,
    bodyMarkdown: "# Roadmap\n\n## Milestones\n\n",
    nowMs: entry.nowMs ?? 0,
  });
  const existingMilestones = parseRoadmapMilestones(base);
  const numericId = nextNumericId(existingMilestones.map((milestone) => milestone.id), "M");
  const status = entry.status ?? "pending";
  const marker = status === "done" ? "x" : status === "in_progress" ? "~" : " ";
  const title = stripMarkdownInline(entry.title).replace(/^M\s*\d+\s*[:\-–—]?\s*/i, "");
  const summary = entry.summary === undefined || entry.summary.trim() === "" ? "" : " — " + stripMarkdownInline(entry.summary);
  const line = "- [" + marker + "] **M" + String(numericId) + ": " + title + "**" + summary;
  return appendSectionEntry(base, line, /^\s*_No milestones recorded yet\._\s*$/, /^##\s+Milestones\s*$/i);
}

function inferPassportMode(params: BuildProjectPassportParams, connected: boolean): "greenfield" | "brownfield" | "unknown" {
  if (!connected) {
    return "unknown";
  }
  const architectureMarkdown = params.architectureMarkdown ?? params.inspection?.architectureMarkdown ?? null;
  const declared = architectureMarkdown?.match(/^-\s*Mode:\s*(greenfield|brownfield)\s*$/im)?.[1];
  if (declared === "greenfield" || declared === "brownfield") {
    return declared;
  }
  const inspection = params.inspection;
  if (inspection !== undefined) {
    if (!inspection.hasSourceFiles && inspection.productMapMarkdown === null) {
      return "greenfield";
    }
    return "brownfield";
  }
  return "unknown";
}

export function buildProjectPassport(params: BuildProjectPassportParams): PmGetProjectPassportOutput {
  const inspection = params.inspection;
  const productMapMarkdown = params.productMapMarkdown ?? inspection?.productMapMarkdown ?? null;
  const architecturePage = params.architectureMarkdown ?? inspection?.architectureMarkdown ?? null;
  const roadmapMarkdown = params.roadmapMarkdown ?? inspection?.roadmapMarkdown ?? null;
  const ideasMarkdown = params.ideasMarkdown ?? inspection?.ideasMarkdown ?? null;
  const aiFactoryDescription = params.aiFactoryDescriptionMarkdown ?? inspection?.aiFactoryDescriptionMarkdown ?? null;
  const aiFactoryArchitecture = params.aiFactoryArchitectureMarkdown ?? inspection?.aiFactoryArchitectureMarkdown ?? null;
  const aiFactoryRoadmap = params.aiFactoryRoadmapMarkdown ?? inspection?.aiFactoryRoadmapMarkdown ?? null;
  const architectureMarkdown = aiFactoryArchitecture !== null && architecturePage?.includes(AI_FACTORY_STRUCTURE_LINK) === true
    ? null : architecturePage;
  const parsedProductMap = parseProductMapMarkdown(productMapMarkdown ?? "");
  const roadmapSource = roadmapMarkdown ?? aiFactoryRoadmap;
  const roadmapMilestones = parseRoadmapMilestones(roadmapSource);
  const workspaceRoot = params.workspaceRoot ?? inspection?.canonicalWorkspaceRoot ?? null;
  const connected = params.connected ?? workspaceRoot !== null;
  const onboarded = connected ? (params.onboarded ?? productMapMarkdown !== null) : false;

  return {
    projectId: params.projectId,
    connected,
    onboarded,
    mode: params.mode ?? inferPassportMode(params, connected),
    workspaceRoot: connected ? workspaceRoot : null,
    hostId: connected ? params.hostId ?? null : null,
    detectedStacks: [...(params.detectedStacks ?? inspection?.detectedStacks ?? [])],
    entryPoints: [...(params.entryPoints ?? inspection?.entryPoints ?? [])],
    productSummary: extractMarkdownSummary(productMapMarkdown) || extractMarkdownSummary(aiFactoryDescription),
    architectureSummary: extractArchitectureSummary(architectureMarkdown, aiFactoryArchitecture),
    targetArchitecture: extractTargetArchitecture(architectureMarkdown) ?? extractTargetArchitecture(aiFactoryArchitecture),
    noGos: parsedProductMap.noGos,
    adrCount: params.adrCount ?? (inspection ? decisionRecordCount(inspection) : 0),
    roadmapMilestones,
    ideasCount: parseIdeasList(ideasMarkdown).length,
    hasAiFactory: [aiFactoryDescription, aiFactoryArchitecture, aiFactoryRoadmap].some((markdown) => markdown !== null),
    wikiPaths: {
      productMap: ONBOARDING_WIKI_PATHS.productMap,
      architecture: ONBOARDING_WIKI_PATHS.architecture,
      roadmap: ONBOARDING_WIKI_PATHS.roadmap,
      ideas: ONBOARDING_WIKI_PATHS.ideas,
      inFlight: ONBOARDING_WIKI_PATHS.inFlight,
    },
  };
}

export interface LanguagePolicyOptions {
  docsLanguage?: "en" | "ru" | "auto";
  chatLanguage?: "en" | "ru" | "auto";
}

export function buildLanguagePolicyInstruction(options: LanguagePolicyOptions = {}): string {
  const docsLanguage = options.docsLanguage ?? "en";
  const chatLanguage = options.chatLanguage ?? "ru";
  const docsClause =
    docsLanguage === "en"
      ? "Write ALL repository and system artifacts (AGENTS.md, .orchestrator/wiki/*.md, .orchestrator/patches/*.md, .agents/skills/*/SKILL.md, specs, ADRs, commit messages, code comments, and tool arguments like primaryGoal/noGos/initialMilestones) strictly in concise English (~2x fewer tokens than Cyrillic). Never create or change AGENTS.md without the owner's yes: show a draft or a list of corrections first."
      : docsLanguage === "ru"
        ? "Write repository and system docs (AGENTS.md, .orchestrator/wiki/*.md, specs, ADRs) in concise Russian."
        : "Match repository and system docs to the repository's existing language (defaulting to concise English when unspecified to save tokens).";
  const chatClause =
    chatLanguage === "ru"
      ? "Reply to the human operator in plain Russian (unless writing requested copy in another target language)."
      : chatLanguage === "en"
        ? "Reply to the human operator in plain English."
        : "Reply to the human operator in the language they use in chat.";
  return "Language & token-efficiency policy: " + docsClause + " " + chatClause;
}

export function buildDialogModeInstructions(
  prefs: ComposerPrefs,
  languageOptions: LanguagePolicyOptions = {},
): string {
  const dialogMode = prefs.dialogMode ?? "standard";
  const graphParticipationActive = prefs.participationMode !== "plain-chat";
  const grillMeEnabled = graphParticipationActive && (prefs.grillMeEnabled === true || dialogMode === "grill-me");
  const ideasEnabled = graphParticipationActive && (prefs.ideasEnabled === true || dialogMode === "brainstorm");
  const lines = [
    "Graph Orchestrator dialog mode: " + dialogMode + ".",
    "Active composer preferences: participation=" + prefs.participationMode + ", route=" + prefs.routeOverride + ", qualityLoop=" + prefs.qualityLoopMode + ", appetite=" + prefs.appetitePreset + ", grillMe=" + String(grillMeEnabled) + ", ideas=" + String(ideasEnabled) + ".",
    buildLanguagePolicyInstruction(languageOptions),
    "Layer 1 — Owner dialogue: communicate in plain, non-technical language. Explain what changed or what decision is needed, not internal orchestration mechanics; keep every question short and concrete.",
    "When a decision or clarification is needed, prefer an interactive bb-bridge:AskUserQuestion choice card when that tool is available. Otherwise present concise A/B/C options in chat, mark one as the recommendation, and say why in one sentence.",
    "Layer 2 — Automatic Triage & Work-type routing: NEVER make the owner manually ask for research or planning — classify every request autonomously using this strict matrix before calling graph_orchestrator_handoff_start or graph_orchestrator_spawn_role (and check graph_orchestrator_playbook_list for repeatable workflows): (1) Direct answer (no pipeline) for pure questions, status checks, or explanations; (2) routeKind=research (3-ray parallel, read-only) when the owner wants an investigation or a comparison, not a change; (3) routeKind=fix when the cause is known and 1-3 source files change: coder -> checks -> one reviewer; (4) routeKind=feature for everything else: an architect plans, and one research pass runs first only when no file is named or the cause is unknown — the server automatically enforces this floor and upgrades fix -> feature if needed; it counts source files, adds a security reviewer when payments, auth, migrations or deploy files are touched, and measures the real change after coding. Name the known source files with their paths in the goal: that is what the route is chosen by. Hand over a task, not a discussion: goal holds the result, 1-5 numbered done-when points with the command that proves each, the files and the limits, within 2500 characters. Several results with known files go into cards, one card per result (at most 5 files and 5 points each), so coders start at once and in parallel; a refused start lists what to split; (5) routeKind=docs with workType=content-post or marketing-ads for posts, copy, or marketing. Always pass one explicit workType: backend | frontend-design | content-post | marketing-ads | research-docs.",
    "Routing rules: tiny corrections go to fix; implementation, refactors, APIs, and infrastructure go to backend; visual, site, UI, design, or 3D work goes to frontend-design; posts, threads, newsletters, scripts, and copy go to content-post; acquisition, campaigns, positioning, and ads go to marketing-ads; investigation, plans, documentation, and synthesis go to research-docs.",
    "Growth, Taste & Unblock rules: for creative or marketing divergence use graph_orchestrator_m8_portfolio and graph_orchestrator_m8_kpi; check graph_orchestrator_dreamer_digest for learned taste exemplars; if a needed tool or integration is missing, call graph_orchestrator_m9_resolve_capability; if login, CAPTCHA, anti-bot, OAuth, or spend-cap blocks automation, NEVER bypass it — create a Human Unblock Card via graph_orchestrator_m9_unblock_card.",
    "Live chat card rule: whenever graph_orchestrator_handoff_start or graph_orchestrator_handoff_status returns a previewDirective (::graph-orch{run=\"...\"}), copy that exact previewDirective once on its own standalone line in your reply without backticks or code fences so BB renders the live interactive progress card directly in chat.",
    "Layer 3 — Conversation mode composition:",
  ];

  if (prefs.participationMode === "plain-chat") {
    lines.push(
      "plain-chat is active: stay a normal chat assistant, do not inspect project memory or launch orchestration unless the owner explicitly re-enables Graph Orchestrator.",
    );
  } else if (prefs.participationMode === "on-demand") {
    lines.push(
      "On-demand mode is active: chat normally, but use graph_orchestrator_* tools only when the owner explicitly asks for grounding, planning, memory, or pipeline work.",
    );
  } else {
    lines.push(
      "Default pm-and-graph mode: YOU ARE THE AI-PM & GRAPH ORCHESTRATOR for this thread, not the solo coder — chat naturally, inspect messages/logs/code/passport read-only to diagnose problems, and answer questions directly. NEVER silently edit application code files, commit, or push straight to main from this PM thread (unless the owner explicitly instructs you to make the edit directly here without the graph, or it is a trivial single-line non-code typo). Instead, route tiny edits to fix, route posts/copy to content-post, and delegate every code fix, multi-file change, refactor, feature, or content workflow through graph_orchestrator_handoff_start (routeKind: fix | feature | docs | research, matching workType) so specialist models work in an isolated branch/worktree, run Stage-0 verification, pass independent cold review, and deliver safely. Propose A/B/C G1 discovery briefs before major features instead of silently starting implementation.",
    );
  }

  if (grillMeEnabled) {
    lines.push(
      "Grill-Me layer is ON: before starting work, ask only 1-2 high-leverage questions per turn and wait for the owner's answer. Use choice cards or concrete options whenever useful. Do not write code, spawn workers, or start a handoff until the problem, users, constraints, No-Gos, appetite, and success criteria are clear.",
    );
  }
  if (ideasEnabled) {
    lines.push(
      "Ideas layer is ON: diverge the solution space into distinct A/B/C options with trade-offs, risk, appetite, and reversibility. Save promising but not-yet-selected ideas with graph_orchestrator_pm_save_idea so they land in .orchestrator/wiki/IDEAS.md instead of disappearing from the conversation.",
    );
  }
  if (grillMeEnabled && ideasEnabled) {
    lines.push(
      "Grill-Me and Ideas are both ON simultaneously: first finish the 1-2 question grill, then branch into A/B/C options, and save the strong non-selected alternatives as ideas. These modes are composable, not mutually exclusive.",
    );
  }

  if (dialogMode === "roadmap") {
    lines.push(
      "Roadmap mode is ON: read .orchestrator/wiki/ROADMAP.md before recommending work. Recommend the next milestone with dependencies, approximate size, and why it is the correct next slice; prefer unfinished milestones over new scope, call out blocked dependencies, and save genuinely new ideas instead of silently expanding the roadmap.",
    );
  } else if (!grillMeEnabled && !ideasEnabled && dialogMode === "standard") {
    lines.push(
      "Standard mode remains the normal default: there is no mandatory interview and no mandatory brainstorm. Clarify only material unknowns, keep the owner in control of G1, and never self-approve the owner's gate.",
    );
  }

  return lines.join("\n");
}
