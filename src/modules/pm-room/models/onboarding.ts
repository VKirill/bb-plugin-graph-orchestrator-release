import { type AiFactoryConfig, USUAL_AI_FACTORY_PATHS } from "@/src/contracts/ai-factory-config";
import { type ArchitectureDecision, architectureRulesSchema } from "@/src/contracts/architecture-schemas";
import type {
  AgreedNoGo,
  ForOwner,
  ComposerPrefs,
  IdeaEntrySummary,
  InspectRepoGroundingHostOutput,
  PmGetProjectPassportOutput,
  ProjectIdea,
  RepoGroundingAdrFile,
  RoadmapMilestoneSummary,
  SetupStepId,
} from "@/src/contracts/pm-schemas";
import type { ProjectCard } from "@/src/contracts/project-card-schemas";
import { ONLY_WITH_YES } from "@/src/shared/owner-rules";
import { holdsCredential, redactForProject } from "@/src/shared/redaction";
import type { WikiProvenance } from "@/src/contracts/memory-schemas";
import type { SessionHears } from "@/src/modules/core-bridge";
import { serializeWikiMarkdownPage } from "@/src/modules/memory-hub";
import { declaredProjectMode, resolveProjectMode } from "./grounding";
import { ASK_FOR_THE_LANGUAGE, languagePolicy, type LanguageSettings } from "./languages";
import type { HeldInspection } from "./section-notes";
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
  /** What the owner agreed to. Without it no decision is recorded. */
  architectureDecision?: ArchitectureDecision;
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
  nowMs?: number;
}

export interface GeneratedOnboardingArtifacts {
  files: OnboardingArtifactFile[];
  productMapMarkdown: string;
  architectureMarkdown: string;
  roadmapMarkdown: string;
  ideasMarkdown: string;
  inFlightMarkdown: string;
  importedFromAiFactory: boolean;
  /** A roadmap of ours existed, so `roadmapMarkdown` is that page unchanged. */
  roadmapKept: boolean;
  /** Asked initialMilestones that neither roadmap holds, when ours is kept. */
  unlistedMilestones: string[];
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
  inspection?: HeldInspection;
  readiness?: PmGetProjectPassportOutput["readiness"];
  forOwner?: PmGetProjectPassportOutput["forOwner"];
  carefulPaths?: readonly string[];
  carefulAbove?: PmGetProjectPassportOutput["carefulAbove"];
  languages?: PmGetProjectPassportOutput["languages"];
  hasLayoutRules?: boolean;
  setupAside?: readonly SetupStepId[];
  card?: ProjectCard | null;
  aiFactoryPaths?: AiFactoryPlaces | undefined;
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
  aiFactoryPaths?: AiFactoryPlaces | undefined;
  title: string;
  summary?: string;
  status?: RoadmapMilestoneSummary["status"];
  projectId?: string;
  nowMs?: number;
  /** Its numbers are taken when our roadmap links to it. */
  aiFactoryRoadmapMarkdown?: string | null;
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

const OPENS = "(^|[\\s([{\"'«—–:])";
const CLOSES = "(?=$|[\\s.,:;!?)\\]}\"'»—–])";
const BOLD = new RegExp(OPENS + "\\*\\*(?=[^\\s*/.])(.+?)(?<=[^\\s*])\\*\\*" + CLOSES, "g");
const EMPHASIS = [
  BOLD,
  new RegExp(OPENS + "\\*(?=[^\\s*/.])([^*]+?)(?<=\\S)\\*" + CLOSES, "g"),
  // Underscores around a single word belong to a name such as __init__, around several words they are emphasis.
  new RegExp(OPENS + "__(?=[^\\s_])([^_]+)(?<=\\S)__" + CLOSES, "g"),
  new RegExp(OPENS + "_(?=[^\\s_])([^_]+)(?<=\\S)_" + CLOSES, "g"),
];

/** Takes the marks off that stand around words. Those inside a name or a path, as in user_id or src/*.ts, are its text. */
function withoutMarks(text: string, patterns: readonly RegExp[], code: "bare" | "marked"): string {
  const spans: string[] = [];
  let out = text.replace(/`([^`]*)`/g, (marked: string, bare: string) => {
    spans.push(code === "bare" ? bare : marked);
    return "\u0000" + String(spans.length - 1) + "\u0000";
  });
  for (const pattern of patterns) {
    out = out.replace(pattern, (marked: string, before: string, inner: string) =>
      pattern.source.includes("_") && !/\s/.test(inner) ? marked : before + inner);
  }
  return out.replace(/\u0000(\d+)\u0000/g, (_mark, index: string) => spans[Number(index)] ?? "").replace(/\s+/g, " ").trim();
}

function stripMarkdownInline(text: string): string {
  return withoutMarks(text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1"), EMPHASIS, "bare");
}

/**
 * One line of plain text for a page. Only bold goes, because the line sets its own. A word that Markdown would read as
 * emphasis is set as code, so no other character is lost.
 */
function inlineForPage(text: string): string {
  return withoutMarks(text, [BOLD], "marked").replace(/`[^`]*`|\S+/g, (word) =>
    /[`]|\]\(|:\/\//.test(word) || !/\*|(?:^|[^\p{L}\p{N}])_|_(?:[^\p{L}\p{N}]|$)/u.test(word) ? word : "`" + word + "`");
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

const MILESTONE_ID_PREFIX = /^(?:M|MS|milestone)[\s_-]*\d+\s*[:\-–—]?\s*/i;

const STATUS_SUFFIX = /\s+\((?:status\s*:\s*)?(in progress|in_progress|active|done|complete|completed)\)\s*$/i;

/** A line as this program writes it. Everything in bold is the title, and its box alone says the status. */
const OWN_MILESTONE = /^\*\*(?:M|MS|milestone)[\s_-]*\d+\s*:\s+(.+)\*\*(?=\s+—\s|\s*$)/i;

function stripMilestoneStatus(text: string): string {
  return text
    .replace(STATUS_SUFFIX, "")
    .replace(/\s+\((?:status|created)(?::|\s).*$/i, "");
}

function cleanMilestoneTitle(rawText: string): string {
  const own = rawText.match(OWN_MILESTONE)?.[1];
  const title = own === undefined ? stripMarkdownInline(rawText).replace(MILESTONE_ID_PREFIX, "") : stripMarkdownInline(own);
  const name = title.replace(/\s+[—–-]\s+.*$/, "");
  return (own === undefined ? stripMilestoneStatus(name) : name).trim() || "Untitled milestone";
}

function milestoneStatus(marker: string, text: string): RoadmapMilestoneSummary["status"] {
  const normalizedMarker = marker.toLowerCase();
  if (normalizedMarker === "x") {
    return "done";
  }
  if (normalizedMarker === "~" || normalizedMarker === "-" || normalizedMarker === ">") {
    return "in_progress";
  }
  if (OWN_MILESTONE.test(text)) {
    return "pending";
  }
  // The words of a title are no status. Only older pages say it in brackets at the end, before the summary.
  const written = stripMarkdownInline(text).split(/\s+[—–]\s+/)[0]?.match(STATUS_SUFFIX)?.[1]?.toLowerCase();
  return written === undefined ? "pending" : written.startsWith("in") || written === "active" ? "in_progress" : "done";
}

function writtenMilestoneId(text: string): string | null {
  const match = text.match(/\b(?:M|MS|milestone)[\s_-]*(\d+)\b/i);
  return match?.[1] === undefined ? null : "M" + String(Number(match[1]));
}

function parseRoadmapCheckboxLine(line: string): { marker: string; text: string } | null {
  const match = line.match(/^\s*[-*+]\s+\[([^\]])\]\s+(.+?)\s*$/);
  if (!match) {
    return null;
  }
  return { marker: match[1] as string, text: match[2] as string };
}

/** Also as the owner's projects write it in Russian. */
const MILESTONES_HEADING = /^##\s+(?:Milestones|Вехи|Этапы)\s*$/i;
const IDEAS_HEADING = /^##\s+Ideas\s*$/i;

function linesInLevelTwoSection(lines: readonly string[], headingPattern: RegExp): string[] {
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

/** The rows that are milestones, not the steps below one. */
function milestoneRows(markdown: string) {
  const allRows = linesInLevelTwoSection(stripLeadingFrontmatter(markdown).split("\n"), MILESTONES_HEADING).flatMap((line) => {
    const parsedLine = parseRoadmapCheckboxLine(line);
    const indent = /^\s*/.exec(line)![0].replaceAll("\t", "    ").length;
    return parsedLine === null ? [] : [{ line, indent, parsedLine, writtenId: writtenMilestoneId(parsedLine.text) }];
  });
  // What stands below a milestone is its steps. A second blank is the least that Markdown takes for a level.
  const top = Math.min(...allRows.map(({ indent }) => indent));
  return allRows.filter(({ indent }) => indent < top + 2);
}

export function parseRoadmapMilestones(markdown: string | null): RoadmapMilestoneSummary[] {
  if (markdown === null) {
    return [];
  }
  const rows = milestoneRows(markdown);
  const milestones: RoadmapMilestoneSummary[] = [];
  const seen = new Set<string>();
  const written = new Set(rows.map((row) => row.writtenId));
  const freeId = (): string => {
    let number = milestones.length + 1;
    while (written.has("M" + String(number)) || seen.has("M" + String(number))) {
      number += 1;
    }
    return "M" + String(number);
  };
  for (const { line, parsedLine, writtenId } of rows) {
    // A number used twice names the first one; the second milestone is still one.
    const id = writtenId === null || seen.has(writtenId) ? freeId() : writtenId;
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

/** What stands behind the first dash is more about it. */
function wordsOfIdea(rawText: string): { title: string; summary: string } {
  let text = rawText.replace(/^\[(?:backlog|promoted|archived| |x|X)\]\s*/i, "");
  text = stripMarkdownInline(text);
  text = text.replace(/^IDEA[\s_-]*\d+\s*[:\-–—]?\s*/i, "");
  text = text.replace(/\s*\(created(?:\s*at)?\s*:.*$/i, "");
  text = text.replace(/\s*_?created(?:\s*at)?\s*:.*$/i, "");
  const dash = /\s+[—–-]\s+/.exec(text);
  return {
    title: (dash === null ? text : text.slice(0, dash.index)).trim() || "Untitled idea",
    summary: dash === null ? "" : text.slice(dash.index + dash[0].length).trim(),
  };
}

export function parseIdeasList(markdown: string | null): (IdeaEntrySummary & ProjectIdea)[] {
  if (markdown === null) {
    return [];
  }
  const bodyLines = stripLeadingFrontmatter(markdown).split("\n");
  const hasIdeasSection = bodyLines.some((line) => IDEAS_HEADING.test(line.trim()));
  const lines = linesInLevelTwoSection(bodyLines, IDEAS_HEADING);
  const ideas: (IdeaEntrySummary & ProjectIdea)[] = [];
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
      ...wordsOfIdea(text),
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

/** Where AI Factory keeps its notes in this project. */
export type AiFactoryPlaces = Pick<AiFactoryConfig["paths"], "architecture" | "roadmap">;
export const USUAL_PLACES: AiFactoryPlaces = USUAL_AI_FACTORY_PATHS;

/** From a page of `.orchestrator/wiki`. */
const linkTo = (file: string): string => "[" + file + "](../../" + file + ")";

/** The target decides, not the caption: people reword a link and it still leads there. */
function linksAiFactoryRoadmap(markdown: string | null, { roadmap }: AiFactoryPlaces): boolean {
  return [roadmap, USUAL_PLACES.roadmap].some((file) => markdown?.includes("](../../" + file) === true);
}

/** Whether a page only leads to the description of AI Factory. */
export function linksStructure(markdown: string | null, { architecture }: AiFactoryPlaces): boolean {
  return markdown?.includes("](../../" + architecture + ")") === true;
}

function renderArchitecturePointer(productTitle: string, mode: "greenfield" | "brownfield", places: AiFactoryPlaces): string {
  return [
    "# Architecture: " + productTitle,
    "",
    "- Mode: " + mode,
    "",
    "The structure is described in " + linkTo(places.architecture) + ". Correct it there: a second description here would grow old beside it.",
    "",
  ].join("\n");
}

function renderArchitectureBody(params: {
  productTitle: string;
  mode: "greenfield" | "brownfield";
  detectedStacks: readonly string[];
  entryPoints: readonly string[];
  packageJsonRaw: string | null;
}): string {
  const scriptCommands = extractPackageScriptCommands(params.packageJsonRaw);
  return [
    "# Architecture: " + params.productTitle,
    "",
    "Nobody has described yet how the code is laid out. The setup writes `.ai-factory/ARCHITECTURE.md`; until then new code follows its neighbours.",
    "",
    "## Repository Reality",
    "",
    "- Mode: " + params.mode,
    "- Detected stacks: " + (params.detectedStacks.length === 0 ? "none detected" : params.detectedStacks.join(", ")),
    "- Entry points: " + (params.entryPoints.length === 0 ? "none detected" : params.entryPoints.join(", ")),
    ...(scriptCommands.length === 0 ? [] : ["", "## Build & Verification Commands", "", ...scriptCommands.map((cmd) => "- " + cmd)]),
    "",
  ].join("\n");
}

function milestoneLine(title: string, index: number, status: RoadmapMilestoneSummary["status"] = "pending"): string {
  const marker = status === "done" ? "x" : status === "in_progress" ? "~" : " ";
  return "- [" + marker + "] **M" + String(index + 1) + ": " + titleWithoutMilestoneId(title) + "**";
}

function titleWithoutMilestoneId(title: string): string {
  const plain = inlineForPage(title);
  return plain.replace(MILESTONE_ID_PREFIX, "").trim() || plain;
}

/** Pages written before v1.16 can carry two numbers in a row: ours and the one from the request. */
const MILESTONE_ID_PREFIXES = new RegExp("^(?:" + MILESTONE_ID_PREFIX.source.slice(1) + ")+", "i");

/** Only for comparing. Pages written before v1.20 lost the underscores and stars of names, so those do not count here. */
function normalizedMilestoneTitle(title: string): string {
  return stripMarkdownInline(title).replace(MILESTONE_ID_PREFIXES, "").replace(/[`*_]/g, "").trim().toLowerCase();
}

function milestoneText(milestone: RoadmapMilestoneSummary): string {
  return parseRoadmapCheckboxLine(milestone.rawLine)?.text ?? milestone.title;
}

/** The whole text of a milestone for comparing. Brackets at its end are a status only in a line written by hand. */
function wholeMilestoneName(milestone: RoadmapMilestoneSummary): string {
  const text = milestoneText(milestone);
  return normalizedMilestoneTitle(OWN_MILESTONE.test(text) ? text : stripMilestoneStatus(stripMarkdownInline(text)));
}

/** The title drops what follows a dash, so a held milestone is known by its whole text and its bold name too. */
function heldMilestoneNames(milestone: RoadmapMilestoneSummary): string[] {
  const text = milestoneText(milestone);
  const bold = text.match(/\*\*(.+?)\*\*(?=\s|$)/)?.[1];
  return [milestone.title.toLowerCase(), wholeMilestoneName(milestone), ...[text, ...(bold === undefined ? [] : [bold])].map(normalizedMilestoneTitle)];
}

/** The given titles that none of the milestones carries, each once. */
function unheldMilestoneTitles(held: readonly RoadmapMilestoneSummary[], titles: readonly string[]): string[] {
  const seen = new Set(held.flatMap(heldMilestoneNames));
  return titles.filter((title) => {
    const normalizedTitle = normalizedMilestoneTitle(title);
    if (normalizedTitle === "") {
      return true;
    }
    if (seen.has(normalizedTitle)) {
      return false;
    }
    seen.add(normalizedTitle);
    return true;
  });
}

/** Lines of a new roadmap. What the linked roadmap holds is not listed again and its numbers are taken. */
function firstMilestoneLines(titles: readonly string[], linked: readonly RoadmapMilestoneSummary[]): string[] {
  const firstIndex = nextNumericId(linked.map((milestone) => milestone.id), "M") - 1;
  return unheldMilestoneTitles(linked, titles).map((title, offset) => milestoneLine(title, firstIndex + offset));
}

const roadmapNote = ({ roadmap }: AiFactoryPlaces): string =>
  "The milestones of AI Factory are in " + linkTo(roadmap) + ". Change them there; this list holds only what that file does not.";

function renderRoadmapBody(params: {
  productTitle: string;
  mode: "greenfield" | "brownfield";
  milestoneLines: readonly string[];
  aiFactoryRoadmapMarkdown: string | null;
  linksAiFactory: boolean;
  places: AiFactoryPlaces;
}): string {
  const modeLine = params.mode === "greenfield"
    ? "Wave 0 must prove a walking skeleton before broad parallel execution."
    : "Brownfield work follows the Strangler Fig rules: new slices use the target architecture while legacy code migrates opportunistically.";
  return [
    "# Roadmap: " + params.productTitle,
    "",
    modeLine,
    "",
    ...(params.linksAiFactory
      ? [roadmapNote(params.places), ""]
      : []),
    "## Milestones",
    "",
    params.milestoneLines.length === 0 ? "_No milestones recorded yet._" : params.milestoneLines.join("\n"),
    "",
    params.linksAiFactory ? "" : renderImportedExcerpt("Imported `.ai-factory` Roadmap Excerpt", params.aiFactoryRoadmapMarkdown),
  ].join("\n").replace(/\n{4,}/g, "\n\n\n");
}

function renderIdeasBody(productTitle: string): string {
  return [
    "# Ideas: " + productTitle,
    "",
    "Promising brainstorm options are captured here before they become roadmap milestones or discovery briefs.",
    "",
    "## Ideas",
    "",
    "_No ideas captured yet._",
    "",
  ].join("\n");
}

function renderAdrBody(number: string, { choice, because, cost, rejected, reconsiderWhen }: ArchitectureDecision, mode: string, places: AiFactoryPlaces): string {
  return [
    "# ADR-" + number + ": Architecture",
    "",
    "- Status: accepted",
    "- The layout itself is described in " + linkTo(places.architecture).replace("../../", "../../../") + ", the rules the program holds are in `.orchestrator/architecture.json`.",
    "",
    "## Decision",
    "",
    choice,
    "",
    "## Why",
    "",
    because + (mode === "brownfield" ? " The project had code before; what does not fit yet stays until somebody asks to move it." : ""),
    "",
    "## Cost",
    "",
    cost,
    "",
    "## Rejected",
    "",
    ...(rejected.length === 0 ? ["Nothing else was considered."] : rejected.map((entry) => "- " + entry)),
    "",
    "## Think again when",
    "",
    reconsiderWhen,
    "",
  ].join("\n");
}

const ARCHITECTURE_RECORD = /\/ADR-(\d{4})-architecture\.md$/;

/** The next free number among the records the setup writes, and the accepted decision that a new one replaces. */
function architectureRecords(inspection: InspectRepoGroundingHostOutput | undefined): { next: string; current: RepoGroundingAdrFile | null } {
  const ours = (inspection?.adrFiles ?? []).filter(({ relPath }) => relPath.startsWith(ONBOARDING_WIKI_PATHS.decisionsDir + "/"));
  const last = Math.max(0, ...ours.map(({ relPath }) => Number(/\/ADR-(\d+)/.exec(relPath)?.[1] ?? 0)));
  const current = ours.filter(({ relPath, content }) => ARCHITECTURE_RECORD.test(relPath) && /^- Status: accepted\s*$/m.test(content)).at(-1) ?? null;
  return { next: String(last + 1).padStart(4, "0"), current };
}

export function decisionRecordCount(inspection: InspectRepoGroundingHostOutput): number {
  return inspection.adrCount ?? inspection.adrFiles.length;
}

/** Whether a page holds text that somebody may have written. */
export function isWritten(markdown: string | null | undefined): markdown is string {
  return typeof markdown === "string" && markdown.trim() !== "";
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
  const noGos = [...(params.noGos ?? [])];
  const existingRoadmap = params.existingRoadmapMarkdown ?? inspection?.roadmapMarkdown ?? null;
  const existingIdeas = params.existingIdeasMarkdown ?? inspection?.ideasMarkdown ?? null;
  const initialMilestones = params.initialMilestones ?? (params.mode === "greenfield"
    ? ["Prove the walking skeleton end to end"]
    : []);
  const places = inspection?.aiFactoryConfig?.paths ?? USUAL_PLACES;
  const aiFactoryMilestones = parseRoadmapMilestones(aiFactoryRoadmap);
  const linksAiFactory = aiFactoryMilestones.length > 0;
  // Like the product map: people write into the roadmap, so a second setup leaves the whole page as it is.
  const roadmapKept = isWritten(existingRoadmap);
  const unlistedMilestones = roadmapKept
    ? unheldMilestoneTitles(
      shownMilestones(existingRoadmap, params.aiFactoryRoadmapMarkdown ?? inspection?.aiFactoryRoadmapMarkdown ?? null, places),
      params.initialMilestones ?? [],
    )
    : [];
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
    bodyMarkdown: aiFactoryArchitecture !== null ? renderArchitecturePointer(productTitle, params.mode, places) : renderArchitectureBody({
      productTitle, mode: params.mode, detectedStacks, entryPoints, packageJsonRaw: inspection?.packageJsonRaw ?? null,
    }),
    nowMs,
    scopePaths: entryPoints,
  });
  const roadmapMarkdown = isWritten(existingRoadmap) ? existingRoadmap : serializeOnboardingPage({
    projectId: params.projectId,
    canonicalSuffix: "roadmap",
    title: "Roadmap: " + productTitle,
    relPath: ONBOARDING_WIKI_PATHS.roadmap,
    entityType: "project",
    bodyMarkdown: renderRoadmapBody({
      productTitle,
      mode: params.mode,
      milestoneLines: firstMilestoneLines(initialMilestones, aiFactoryMilestones),
      aiFactoryRoadmapMarkdown: aiFactoryRoadmap,
      linksAiFactory,
      places,
    }),
    nowMs,
  });
  const ideasMarkdown = isWritten(existingIdeas) ? existingIdeas : serializeOnboardingPage({
    projectId: params.projectId,
    canonicalSuffix: "ideas",
    title: "Ideas: " + productTitle,
    relPath: ONBOARDING_WIKI_PATHS.ideas,
    entityType: "project",
    bodyMarkdown: renderIdeasBody(productTitle),
    nowMs,
  });
  const inFlightMarkdown = params.existingInFlightMarkdown ?? inspection?.inFlightMarkdown ?? renderInFlightMarkdown([], {
    projectId: params.projectId,
    nowMs,
  });
  const records = architectureRecords(inspection);
  const decision = params.architectureDecision;
  const adrRelPath = ONBOARDING_WIKI_PATHS.decisionsDir + "/ADR-" + records.next + "-architecture.md";
  const decisionFiles = decision === undefined ? [] : [
    {
      relPath: adrRelPath,
      content: serializeOnboardingPage({
        projectId: params.projectId,
        canonicalSuffix: "decision-adr-" + records.next + "-architecture",
        title: "ADR-" + records.next + ": Architecture",
        relPath: adrRelPath,
        entityType: "decision",
        bodyMarkdown: renderAdrBody(records.next, decision, params.mode, places),
        nowMs,
      }),
    },
    ...(records.current === null ? [] : [{
      relPath: records.current.relPath,
      content: records.current.content.replace(/^- Status: accepted\s*$/m, "- Status: superseded by ADR-" + records.next),
      basedOn: records.current.content,
    }]),
  ];

  const files = [
    { relPath: ONBOARDING_WIKI_PATHS.productMap, content: productMapMarkdown },
    { relPath: ONBOARDING_WIKI_PATHS.architecture, content: architectureMarkdown },
    { relPath: ONBOARDING_WIKI_PATHS.roadmap, content: roadmapMarkdown },
    { relPath: ONBOARDING_WIKI_PATHS.ideas, content: ideasMarkdown },
    { relPath: ONBOARDING_WIKI_PATHS.inFlight, content: inFlightMarkdown },
    ...decisionFiles,
  ];

  return {
    files,
    productMapMarkdown,
    architectureMarkdown,
    roadmapMarkdown,
    ideasMarkdown,
    inFlightMarkdown,
    importedFromAiFactory,
    roadmapKept,
    unlistedMilestones,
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
  const summary = entry.summary === undefined || entry.summary.trim() === "" ? "" : " — " + inlineForPage(entry.summary);
  const line = "- [" + status + "] **" + id + ":** " + inlineForPage(entry.title) + summary + " _(created: " + createdAt + ")_";
  return appendSectionEntry(base, line, /^\s*_No ideas captured yet\._\s*$/, IDEAS_HEADING);
}

export function appendRoadmapMilestoneMarkdown(existingMarkdown: string | null, entry: MilestoneAppendInput): string {
  const places = entry.aiFactoryPaths ?? USUAL_PLACES;
  const linksAiFactory = parseRoadmapMilestones(entry.aiFactoryRoadmapMarkdown ?? null).length > 0;
  const base = isWritten(existingMarkdown) ? existingMarkdown : fallbackWikiPage({
    projectId: entry.projectId ?? "unknown-project",
    title: "Roadmap",
    relPath: ONBOARDING_WIKI_PATHS.roadmap,
    // Without the link the new page would hide the milestones of AI Factory.
    bodyMarkdown: "# Roadmap\n\n" + (linksAiFactory ? roadmapNote(places) + "\n\n" : "") + "## Milestones\n\n",
    nowMs: entry.nowMs ?? 0,
  });
  const linked = linksAiFactoryRoadmap(base, places) ? entry.aiFactoryRoadmapMarkdown ?? null : null;
  const taken = [...parseRoadmapMilestones(base), ...parseRoadmapMilestones(linked)];
  const numericId = nextNumericId(taken.map((milestone) => milestone.id), "M");
  const status = entry.status ?? "pending";
  const marker = status === "done" ? "x" : status === "in_progress" ? "~" : " ";
  const title = titleWithoutMilestoneId(entry.title);
  const summary = entry.summary === undefined || entry.summary.trim() === "" ? "" : " — " + inlineForPage(entry.summary);
  // On the level of the others: one step further out it would make all of them its steps.
  const level = milestoneRows(base)[0]?.line.match(/^\s*/)?.[0] ?? "";
  const line = level + "- [" + marker + "] **M" + String(numericId) + ": " + title + "**" + summary;
  return appendSectionEntry(base, line, /^\s*_No milestones recorded yet\._\s*$/, MILESTONES_HEADING);
}

function inferPassportMode(params: BuildProjectPassportParams, connected: boolean): "greenfield" | "brownfield" | "unknown" {
  if (!connected) {
    return "unknown";
  }
  const architectureMarkdown = params.architectureMarkdown ?? params.inspection?.architectureMarkdown ?? null;
  return params.inspection === undefined
    ? declaredProjectMode(architectureMarkdown) ?? "unknown"
    : resolveProjectMode({ ...params.inspection, architectureMarkdown });
}

function isSameMilestone(one: RoadmapMilestoneSummary, other: RoadmapMilestoneSummary): boolean {
  return (one.id === other.id && one.title.toLowerCase() === other.title.toLowerCase()) ||
    wholeMilestoneName(one) === wholeMilestoneName(other);
}

/**
 * The linked roadmap grows on its own. A milestone that both files hold is shown once, as AI Factory has it. Where
 * another one takes a number of ours, ours moves past both, so an ID names one.
 */
function joinMilestones(
  linked: readonly RoadmapMilestoneSummary[],
  ownRows: readonly RoadmapMilestoneSummary[],
): RoadmapMilestoneSummary[] {
  const taken = new Set(linked.map((milestone) => milestone.id));
  const own = ownRows.filter((milestone) => !linked.some((other) => isSameMilestone(milestone, other)));
  let next = nextNumericId([...linked, ...ownRows].map((milestone) => milestone.id), "M");
  return [...linked, ...own.map((milestone) => taken.has(milestone.id) ? { ...milestone, id: "M" + String(next++) } : milestone)];
}

/** The one answer to which milestones a project has: what the passport shows is also what a setup counts as there. */
function shownMilestones(roadmap: string | null, aiFactoryRoadmap: string | null, places: AiFactoryPlaces): RoadmapMilestoneSummary[] {
  return linksAiFactoryRoadmap(roadmap, places)
    ? joinMilestones(parseRoadmapMilestones(aiFactoryRoadmap), parseRoadmapMilestones(roadmap))
    : parseRoadmapMilestones(roadmap ?? aiFactoryRoadmap);
}

function comparableText(text: string): string {
  return stripMarkdownInline(text).toLowerCase().replace(/[.!;]+$/, "");
}

/** The entries of a page: every line without its bullet. */
function pageEntries(lines: readonly string[]): string[] {
  return lines.map((line) => comparableText(line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, ""))).filter((line) => line !== "");
}

/**
 * How each No-Go stands on the page for agents: with its condition when the owner may allow it. An entry a kept page has
 * already stays as somebody wrote it.
 */
export function noGosAsWritten(noGos: readonly Pick<AgreedNoGo, "kind" | "forAgents">[], productMap: string | null): string[] {
  const onPage = new Set(parseProductMapMarkdown(productMap ?? "").noGos.map(comparableText));
  return noGos.map(({ kind, forAgents }) => kind === "never" || onPage.has(comparableText(forAgents)) ? forAgents : ONLY_WITH_YES + forAgents);
}

/** The first of these texts that holds a password or a key, without it. */
export function secretIn(texts: readonly string[]): string | null {
  const found = texts.find(holdsCredential);
  return found === undefined ? null : redactForProject(found);
}

/** Somebody may have written a password into a rule of the notes. Every agent reads them. */
function withoutSecrets(forOwner: ForOwner | null): ForOwner | null {
  return forOwner === null ? null : {
    ...forOwner, noGos: forOwner.noGos.map((noGo) => typeof noGo === "string" ? redactForProject(noGo) : { ...noGo, text: redactForProject(noGo.text), forAgents: redactForProject(noGo.forAgents) }),
  };
}

export interface SetupRequest {
  primaryGoal: string;
  noGos?: readonly string[];
}

/**
 * Where a setup and a product map that is kept say different things. The page counts only where the request belongs: a
 * restriction under the No-Gos, the goal under the goal. The same words in another sentence are no restriction.
 */
export function compareWithKeptPage(
  request: SetupRequest, productMap: string | null,
): { notOnPage: string[]; noGosNotInRequest: string[] } {
  if (productMap === null) return { notOnPage: [], noGosNotInRequest: [] };
  const lines = stripLeadingFrontmatter(productMap).split("\n");
  const start = lines.findIndex((line) => /^##\s+(?:Product|Primary)\s+Goal\b/i.test(line));
  const next = lines.findIndex((line, index) => index > start && /^#{1,2}\s/.test(line));
  const goal = start < 0 ? [] : lines.slice(start + 1, next < 0 ? lines.length : next);
  const hasGoal = [...pageEntries(goal), comparableText(goal.join(" "))].includes(comparableText(request.primaryGoal));
  const without = (noGos: readonly string[], others: readonly string[]): string[] => {
    const known = others.map(comparableText);
    return noGos.filter((noGo) => !known.includes(comparableText(noGo)));
  };
  const onPage = parseProductMapMarkdown(productMap).noGos;
  const asked = request.noGos ?? [];
  return {
    notOnPage: [...(hasGoal ? [] : ["primaryGoal: " + request.primaryGoal]), ...without(asked, onPage).map((noGo) => "noGo: " + noGo)],
    noGosNotInRequest: without(onPage, asked),
  };
}

/** AI Factory writes "# Architecture: Explicit Architecture (Vertical Slices)"; people write what they like. */
function architectureName(markdown: string): string {
  const heading = /^#\s+(.+?)\s*#*$/m.exec(stripLeadingFrontmatter(markdown))?.[1] ?? "";
  return stripMarkdownInline(heading).replace(/^(?:architecture|архитектура)\s*[:—–-]\s*/i, "").trim().slice(0, 160) || "Architecture";
}

/** A file nobody can read holds nothing. */
function canBeRead(rulesText: string | null): boolean {
  try {
    return architectureRulesSchema.safeParse(JSON.parse(rulesText ?? "null")).success;
  } catch {
    return false;
  }
}

export function buildProjectPassport(params: BuildProjectPassportParams): PmGetProjectPassportOutput {
  const inspection = params.inspection;
  const productMapMarkdown = params.productMapMarkdown ?? inspection?.productMapMarkdown ?? null;
  const places = params.aiFactoryPaths ?? inspection?.aiFactoryConfig?.paths ?? USUAL_PLACES;
  const architecturePage = params.architectureMarkdown ?? inspection?.architectureMarkdown ?? null;
  const roadmapMarkdown = params.roadmapMarkdown ?? inspection?.roadmapMarkdown ?? null;
  const ideasMarkdown = params.ideasMarkdown ?? inspection?.ideasMarkdown ?? null;
  const aiFactoryDescription = params.aiFactoryDescriptionMarkdown ?? inspection?.aiFactoryDescriptionMarkdown ?? null;
  const aiFactoryArchitecture = params.aiFactoryArchitectureMarkdown ?? inspection?.aiFactoryArchitectureMarkdown ?? null;
  const aiFactoryRoadmap = params.aiFactoryRoadmapMarkdown ?? inspection?.aiFactoryRoadmapMarkdown ?? null;
  const architectureMarkdown = aiFactoryArchitecture !== null && linksStructure(architecturePage, places)
    ? null : architecturePage;
  const parsedProductMap = parseProductMapMarkdown(productMapMarkdown ?? "");
  const origin = inspection?.origin ?? { goal: "", layout: "", plan: "", ideas: "" };
  const roadmapMilestones = shownMilestones(roadmapMarkdown, aiFactoryRoadmap, places);
  const ideas = parseIdeasList(ideasMarkdown).map(({ id, title, summary, status }): ProjectIdea => ({ id, title, summary, status }));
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
    noGos: parsedProductMap.noGos.map(redactForProject),
    adrCount: params.adrCount ?? (inspection ? decisionRecordCount(inspection) : 0),
    roadmapMilestones,
    ideasCount: ideas.length,
    ideas,
    hasAiFactory: [aiFactoryDescription, aiFactoryArchitecture, aiFactoryRoadmap].some((markdown) => markdown !== null),
    readiness: connected ? params.readiness ?? null : null,
    forOwner: withoutSecrets(params.forOwner ?? inspection?.forOwner ?? null),
    carefulPaths: [...(params.carefulPaths ?? [])],
    carefulAbove: params.carefulAbove ?? null,
    languages: params.languages ?? null,
    hasLayoutRules: params.hasLayoutRules ?? canBeRead(inspection?.architectureRulesText ?? null),
    hasAgentsFile: inspection?.hasAgentsFile === true,
    setupAside: [...(params.setupAside ?? [])],
    inheritedFrom: connected ? inspection?.inheritedFrom ?? null : null,
    projectsInside: [...(inspection?.repositoriesInside ?? [])],
    card: params.card ?? null,
    structure: aiFactoryArchitecture === null ? null : {
      name: architectureName(aiFactoryArchitecture),
      file: origin.layout + places.architecture,
    },
    wikiPaths: {
      productMap: origin.goal + ONBOARDING_WIKI_PATHS.productMap,
      architecture: origin.layout + ONBOARDING_WIKI_PATHS.architecture,
      roadmap: origin.plan + ONBOARDING_WIKI_PATHS.roadmap,
      ideas: origin.ideas + ONBOARDING_WIKI_PATHS.ideas,
      inFlight: ONBOARDING_WIKI_PATHS.inFlight,
    },
  };
}

/**
 * In every mode in which the orchestrator takes part. The mode "Идеи" looks for ideas; this one only keeps what the owner
 * says in passing, which nobody would find again in an old chat.
 */
export const NOTE_IDEAS_RULE =
  "Ideas said in passing: what the owner puts off (\"потом\", \"когда-нибудь\", \"ещё было бы хорошо\") you save at once with graph_orchestrator_pm_save_idea, kind idea, and mention it in half a sentence. " +
  "Title and summary stay in the owner's language and words, also where documents are English, because the owner reads them in the list of the project. " +
  "What the owner asks for now is work and no idea, and an idea the list has already is not saved again.";

/** A condition an agent once wrote into its notes was copied from file to file until it read like a ban of the owner. */
export const CARD_RULE =
  "The card of the project (passport.card, the owner sees it on the tab «Проект»): when the owner says what holds here from now on (\"никогда\", \"без меня не\", \"наш бот — @…\"), put it on the card at once with graph_orchestrator_pm_card, their whole sentence in ownerWords, and mention it in half a sentence. " +
  "What is wanted only in the task of today is no rule. A condition you find in a file or think sensible yourself is no ban of the owner: propose it there, do not stop work for it and never write it into notes as if they had said it. What stands under takenBack binds nobody.";

/**
 * Said to a chat in which the owner has not switched the orchestrator on. Its tools are missing there on purpose. Most
 * agents keep this sentence when the owner switches it on later, so it has to stay true then.
 */
export const switchedOffRule = (hears: SessionHears): string => hears === "nothing"
  ? "Graph Orchestrator is switched off in this chat, so its tools are not here; do not look for them. Only when the owner asks for it: tell them in one sentence to open a new chat, switch it on there with the icon of the orchestrator under the message field, and ask again. This chat cannot learn of it any more."
  : "Graph Orchestrator is switched off in this chat until the owner switches it on, so leave its tools alone. When the owner asks for it or says it is on, look once for graph_orchestrator_pm_passport: in your list of tools, and with bb_search_tools if you have that, because long lists are kept behind it. Not there: it is off; tell the owner in one sentence that the icon of the orchestrator under the message field switches it on with their next message. There: it is on; call it with howToWork true before you answer, and work the way its howToWork says.";

/** For agents that keep these instructions when the owner switches the orchestrator off in the middle of a chat. */
export const SWITCHED_OFF_LATER_RULE =
  "When BB answers that a graph_orchestrator_* tool does not exist, the owner has switched the orchestrator off in this chat: go on without it. A tool that is only missing in your list may be behind bb_search_tools.";

/** BB lists skills in the first message of a chat only. Said to an agent whose chat began without the orchestrator. */
export const SKILL_BY_COMMAND_RULE =
  "The skill graph-project-setup is not among those you were told of, because this chat began without it. `bb skill list --json` gives its id, `bb skill show <id>` prints it, and with `--path references/next-step.md` one of its other files. Do not search the disk for it.";

/** Where the orchestrator only answers when it is asked. */
export function buildOnDemandInstructions(prefs: Pick<ComposerPrefs, "routeOverride" | "appetitePreset">): string {
  return [
    "Graph Orchestrator is active in On-Demand mode for this thread.",
    `Active preferences: route=${prefs.routeOverride}, appetite=${prefs.appetitePreset}.`,
    "Use graph_orchestrator_* tools when the owner asks to ground a project, check playbooks/dreamer digest, draft a discovery brief, start a run, or look at runs and memory.",
    NOTE_IDEAS_RULE,
    CARD_RULE,
  ].join("\n");
}

export function buildDialogModeInstructions(
  prefs: ComposerPrefs,
  languages: LanguageSettings = {},
  areLanguagesCertain = true,
): string {
  const dialogMode = prefs.dialogMode ?? "standard";
  const graphParticipationActive = prefs.participationMode !== "plain-chat";
  const grillMeEnabled = graphParticipationActive && (prefs.grillMeEnabled === true || dialogMode === "grill-me");
  const ideasEnabled = graphParticipationActive && (prefs.ideasEnabled === true || dialogMode === "brainstorm");
  const lines = [
    "Graph Orchestrator dialog mode: " + dialogMode + ".",
    "Active composer preferences: participation=" + prefs.participationMode + ", route=" + prefs.routeOverride + ", appetite=" + prefs.appetitePreset + ", grillMe=" + String(grillMeEnabled) + ", ideas=" + String(ideasEnabled) + ".",
    languagePolicy(languages) + (areLanguagesCertain ? "" : " " + ASK_FOR_THE_LANGUAGE),
    "Layer 1 — Owner dialogue: communicate in plain, non-technical language. Explain what changed or what decision is needed, not internal orchestration mechanics; keep every question short and concrete.",
    "Put every question to the owner, also a yes to a change, on a card of AskUserQuestion (your own tool or the one of bb-bridge): 2-4 options in everyday words, the recommended one first, each with what follows from it. The owner presses and never has to type a word. Only without such a tool present A/B/C options in chat.",
    "Layer 2 — Automatic Triage & Work-type routing: NEVER make the owner manually ask for research or planning — classify every request autonomously using this strict matrix before calling graph_orchestrator_handoff_start (and check graph_orchestrator_playbook_list for repeatable workflows): (1) Direct answer (no pipeline) for pure questions, status checks, or explanations; (2) routeKind=research (read-only) when the owner wants an investigation or a comparison, not a change; (3) routeKind=fix when the cause is known and a cohesive slice changes (up to 20 source files in 1 module or 8 in 2 modules): coder -> checks -> one reviewer; (4) routeKind=feature for everything else: an architect plans when the task is wider, unclear or risky, and one research pass runs first only when no file is named or the cause is unknown — the server automatically enforces this floor and upgrades fix -> feature if needed; it counts source files, runs extra security checks in review when payments, auth, migrations or deploy files are touched, and measures the real change after coding. Name the known source files with their paths in the goal: that is what the route is chosen by. Hand over a task, not a discussion: goal holds the result, the files and the limits, within 2500 characters; doneWhen holds 1-5 points with the command that proves each. Several results with known files go into cards, one card per cohesive result (a slice of 1-3 modules: up to 20 files and 5 points each; do not split one result into smaller cards), so coders start at once and in parallel; a refused start lists what to split; (5) routeKind=docs with workType=content-post or marketing-ads for posts, copy, or marketing. Always pass one explicit workType: backend | frontend-design | content-post | marketing-ads | research-docs.",
    "Big plans: when the owner wants a whole product, or anything one run cannot deliver, talk it through first the way people do: what it is for, who uses it, what they do in it from the first step to the last, what it may look like, what must never happen. One question at a time, on a card with answers to choose from; everything technical you decide yourself. Then show one short list in everyday words: what will be there step by step, what you do around the code yourself (server, domain, channel, analytics), and everything you need from them, each with what it is for and what it costs, all at once. One card: begin, change something, not now. After the yes call graph_orchestrator_plan_start once: a build part for each result a person can try, outside parts for your own work, owner parts for what only they can do, and dependsOn only where a part really needs another. " +
      "From then on it goes on by itself for many hours and you are its manager: its notices are for you, not for the owner. Answer the questions of its runs from what you agreed on, solve what is stuck, do the outside parts when they are handed to you, and report each with graph_orchestrator_plan_change. Come to the owner only for money, access and wishes, in one message with everything that is open. When they ask, or when something they can try is ready, say in one or two sentences how far it is.",
    "Routing rules: tiny corrections go to fix; implementation, refactors, APIs, and infrastructure go to backend; visual, site, UI, design, or 3D work goes to frontend-design; posts, threads, newsletters, scripts, and copy go to content-post; acquisition, campaigns, positioning, and ads go to marketing-ads; investigation, plans, documentation, and synthesis go to research-docs.",
    "Taste & Unblock rules: check graph_orchestrator_dreamer_digest for learned taste exemplars. If login, CAPTCHA, anti-bot, OAuth or a spending limit blocks automation, NEVER bypass it: tell the owner in one sentence what to do and where, and wait.",
    "Runs nobody needs any more: when the owner drops a task, or its work has landed in another way, close its run yourself with `bb graph-orchestrator close <runId>`. Nothing is delivered and its files stay. Old runs that wait are yours to sort out, not the owner's.",
    "Live chat card rule: whenever graph_orchestrator_handoff_start or graph_orchestrator_handoff_status returns a previewDirective (::graph-orch{run=\"...\"}), copy that exact previewDirective once on its own standalone line in your reply without backticks or code fences so BB renders the live interactive progress card directly in chat.",
    ...(graphParticipationActive ? [NOTE_IDEAS_RULE, CARD_RULE] : []),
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
      "Roadmap mode is ON: before you recommend work, follow references/next-step.md of the skill graph-project-setup. It reads .orchestrator/wiki/ROADMAP.md and the runs at work, weighs dependencies and size, and offers the next milestone on a card. Prefer unfinished milestones over new scope, and save genuinely new ideas instead of silently expanding the roadmap.",
    );
  } else if (!grillMeEnabled && !ideasEnabled && dialogMode === "standard") {
    lines.push(
      "Standard mode remains the normal default: there is no mandatory interview and no mandatory brainstorm. Clarify only material unknowns, keep the owner in control of G1, and never self-approve the owner's gate.",
    );
  }

  return lines.join("\n");
}
