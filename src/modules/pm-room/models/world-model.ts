import type { RouteKind } from "@/src/contracts/dag-schemas";
import type { WikiProvenance } from "@/src/contracts/memory-schemas";
import type { AdrSummary } from "@/src/contracts/pm-schemas";
import { serializeWikiMarkdownPage } from "@/src/modules/memory-hub";

export const WORLD_MODEL_PATHS = {
  productMap: ".orchestrator/wiki/PRODUCT-MAP.md",
  architecture: ".orchestrator/wiki/ARCHITECTURE.md",
  inFlight: ".orchestrator/wiki/IN-FLIGHT.md",
  decisionsDir: ".orchestrator/wiki/DECISIONS",
} as const;

export interface ProductFeatureEntry {
  featureId: string;
  title: string;
}

export interface ParsedProductMap {
  featureIds: string[];
  features: ProductFeatureEntry[];
  noGos: string[];
}

export interface InFlightWorkEntry {
  runId: string;
  briefId: string | null;
  title: string;
  routeKind: RouteKind;
  claimedPaths: string[];
  updatedAt: number;
}

export interface RenderProductMapMarkdownInput {
  projectId?: string;
  productTitle?: string;
  title?: string;
  primaryGoal?: string;
  features?: readonly ProductFeatureEntry[];
  noGos?: readonly string[];
  nowMs?: number;
  sourceRun?: string;
  version?: number;
}

export interface GreenfieldWorldModelSeedFile {
  relPath: string;
  content: string;
}

export interface GreenfieldWorldModelSeed {
  files: GreenfieldWorldModelSeedFile[];
  productMapMarkdown: string;
  architectureMarkdown: string;
  initialAdrMarkdown: string;
  inFlightMarkdown: string;
  walkingSkeletonSlice: {
    nodeId: "wave0-walking-skeleton";
    waveIndex: 0;
    tracer: true;
    title: string;
  };
}

type AdrStatus = "proposed" | "accepted" | "superseded";

const ROUTE_KINDS = new Set<RouteKind>(["feature", "fix", "docs", "research"]);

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

function cleanInlineText(text: string): string {
  let out = text.replace(/\s+/g, " ").trim();
  out = out.replace(/^\[(?: |x|X)\]\s*/, "");
  while (
    (out.startsWith("**") && out.endsWith("**") && out.length > 4) ||
    (out.startsWith("__") && out.endsWith("__") && out.length > 4) ||
    (out.startsWith("`") && out.endsWith("`") && out.length > 2)
  ) {
    out = out.slice(out.startsWith("`") ? 1 : 2, out.endsWith("`") ? -1 : -2).trim();
  }
  return out;
}

function cleanFeatureTitle(text: string): string {
  let out = cleanInlineText(text);
  out = out.replace(/^[\])\s]+/, "").replace(/^[:\-–—]\s*/, "").trim();
  return out === "" ? "Untitled feature" : out;
}

function normalizeFeatureId(raw: string): string {
  return raw.trim().toUpperCase();
}

function isNoGoSectionHeading(heading: string): boolean {
  const normalized = heading.trim().toLowerCase();
  return normalized.includes("no-go") || normalized.includes("taste guardrail");
}

function addFeature(features: ProductFeatureEntry[], seen: Set<string>, featureIdRaw: string, titleRaw: string): void {
  const featureId = normalizeFeatureId(featureIdRaw);
  if (featureId === "" || seen.has(featureId)) {
    return;
  }
  seen.add(featureId);
  features.push({ featureId, title: cleanFeatureTitle(titleRaw) });
}

export function parseProductMapMarkdown(md: string): ParsedProductMap {
  const body = stripLeadingFrontmatter(md);
  const lines = body.split("\n");
  const features: ProductFeatureEntry[] = [];
  const seenFeatureIds = new Set<string>();
  const noGos: string[] = [];
  let inNoGoSection = false;

  for (const line of lines) {
    const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (headingMatch) {
      const level = (headingMatch[1] as string).length;
      const heading = headingMatch[2] as string;
      if (level <= 2) {
        inNoGoSection = level === 2 && isNoGoSectionHeading(heading);
      }
      const featureHeading = line.match(/^###\s+\[?(FEAT-[A-Za-z0-9][A-Za-z0-9-]*)\]?\s*(?:[:\-–—]\s*)?(.*)$/i);
      if (featureHeading) {
        addFeature(features, seenFeatureIds, featureHeading[1] as string, featureHeading[2] as string);
      }
      continue;
    }

    const featureBullet = line.match(/^\s*[-*+]\s+\*\*(FEAT-[A-Za-z0-9][A-Za-z0-9-]*)\*\*\s*[:\-–—]?\s*(.+?)\s*$/i);
    if (featureBullet) {
      addFeature(features, seenFeatureIds, featureBullet[1] as string, featureBullet[2] as string);
      continue;
    }

    if (inNoGoSection) {
      const bullet = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(.+?)\s*$/);
      if (bullet) {
        const noGo = cleanInlineText(bullet[1] as string);
        if (noGo !== "" && !noGos.includes(noGo)) {
          noGos.push(noGo);
        }
      }
    }
  }

  return {
    featureIds: features.map(feature => feature.featureId),
    features,
    noGos,
  };
}

function makeProvenance(projectId: string, nowMs: number, sourceRun: string, version = 1): WikiProvenance {
  return {
    sourceRun,
    fetchedAt: nowMs,
    projectScope: projectId,
    authorKind: "pm",
    rawTracePtr: "pm-room://world-model",
    version,
    invalidationRule: {
      gitBlobShas: {},
      maxAgeDays: null,
    },
  };
}

function serializeWorldModelPage(params: {
  canonicalId: string;
  title: string;
  relPath: string;
  entityType: "project" | "module" | "decision" | "skill" | "pitfall" | "metric";
  scopePaths?: readonly string[];
  projectId: string;
  nowMs: number;
  sourceRun?: string;
  version?: number;
  bodyMarkdown: string;
}): string {
  return serializeWikiMarkdownPage({
    canonicalId: params.canonicalId,
    title: params.title,
    relPath: params.relPath,
    entityType: params.entityType,
    scopePaths: [...(params.scopePaths ?? [])],
    supersedes: null,
    provenance: makeProvenance(
      params.projectId,
      params.nowMs,
      params.sourceRun ?? "pm-room:world-model",
      params.version ?? 1,
    ),
    bodyMarkdown: params.bodyMarkdown,
  });
}

function renderFeatureSections(features: readonly ProductFeatureEntry[]): string {
  if (features.length === 0) {
    return "_No features recorded yet._";
  }
  return features
    .map(feature => "### [" + feature.featureId + "] " + feature.title)
    .join("\n\n");
}

function renderNoGoSection(noGos: readonly string[]): string {
  if (noGos.length === 0) {
    return "_No No-Gos recorded yet._";
  }
  return noGos.map(noGo => "- " + noGo).join("\n");
}

export function renderProductMapMarkdown(input: RenderProductMapMarkdownInput): string {
  const projectId = input.projectId ?? "unknown-project";
  const productTitle = input.productTitle ?? input.title ?? "Untitled Product";
  const nowMs = input.nowMs ?? 0;
  const features = input.features ?? [];
  const noGos = input.noGos ?? [];
  const goalBlock = input.primaryGoal === undefined || input.primaryGoal.trim() === ""
    ? ""
    : "## Product Goal\n\n" + input.primaryGoal.trim() + "\n\n";
  const bodyMarkdown = [
    "# Product Map: " + productTitle,
    "",
    goalBlock + "## Features",
    "",
    renderFeatureSections(features),
    "",
    "## No-Gos",
    "",
    renderNoGoSection(noGos),
    "",
  ].join("\n");

  return serializeWorldModelPage({
    canonicalId: "project:" + projectId + ":product-map",
    title: "Product Map: " + productTitle,
    relPath: WORLD_MODEL_PATHS.productMap,
    entityType: "project",
    projectId,
    nowMs,
    sourceRun: input.sourceRun,
    version: input.version,
    bodyMarkdown,
  });
}

function encodeNullableString(value: string | null): string {
  return value === null ? "null" : JSON.stringify(value) ?? "\"\"";
}

function encodeString(value: string): string {
  return JSON.stringify(value) ?? "\"\"";
}

function decodeNullableString(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "null" || trimmed === "") {
    return null;
  }
  if (trimmed.startsWith("\"")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return typeof parsed === "string" ? parsed : null;
    } catch {
      return trimmed;
    }
  }
  return trimmed.replace(/^`+|`+$/g, "");
}

function decodeRequiredString(raw: string): string | null {
  const decoded = decodeNullableString(raw);
  return decoded === null || decoded === "" ? null : decoded;
}

function parseStringArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "[]") {
    return [];
  }
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === "string");
      }
    } catch {
      return [];
    }
  }
  return trimmed
    .split(",")
    .map(item => cleanInlineText(item.replace(/^`+|`+$/g, "")))
    .filter(item => item !== "");
}

function normalizeInFlightKey(key: string): string {
  return key.replace(/_/g, "").toLowerCase();
}

function parseInFlightBlock(lines: readonly string[]): InFlightWorkEntry | null {
  const values = new Map<string, string>();
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string;
    const field = line.match(/^\s*-\s*([A-Za-z][A-Za-z0-9_]*)\s*:\s*(.*)$/);
    if (!field) {
      continue;
    }
    const key = normalizeInFlightKey(field[1] as string);
    let value = (field[2] as string).trim();
    if (key === "claimedpaths" && value === "") {
      const nested: string[] = [];
      for (let nestedIndex = index + 1; nestedIndex < lines.length; nestedIndex += 1) {
        const nestedLine = lines[nestedIndex] as string;
        const nestedItem = nestedLine.match(/^\s+-\s+(.+?)\s*$/);
        if (!nestedItem) {
          break;
        }
        nested.push(decodeNullableString(nestedItem[1] as string) ?? "");
      }
      value = JSON.stringify(nested.filter(item => item !== ""));
    }
    values.set(key, value);
  }

  const runId = decodeRequiredString(values.get("runid") ?? "");
  const title = decodeRequiredString(values.get("title") ?? "");
  const routeRaw = decodeRequiredString(values.get("routekind") ?? values.get("route") ?? "");
  const updatedAtRaw = (values.get("updatedat") ?? "").trim();
  const updatedAt = /^-?\d+$/.test(updatedAtRaw) ? Number(updatedAtRaw) : Number.NaN;
  if (
    runId === null ||
    title === null ||
    routeRaw === null ||
    !ROUTE_KINDS.has(routeRaw as RouteKind) ||
    !Number.isSafeInteger(updatedAt) ||
    updatedAt < 0
  ) {
    return null;
  }

  return {
    runId,
    briefId: decodeNullableString(values.get("briefid") ?? "null"),
    title,
    routeKind: routeRaw as RouteKind,
    claimedPaths: parseStringArray(values.get("claimedpaths") ?? "[]"),
    updatedAt,
  };
}

function collectInFlightBlocks(lines: readonly string[]): InFlightWorkEntry[] {
  const entries: InFlightWorkEntry[] = [];
  let current: string[] | null = null;
  const finishCurrent = (): void => {
    if (current === null) {
      return;
    }
    const parsed = parseInFlightBlock(current);
    if (parsed !== null) {
      entries.push(parsed);
    }
    current = null;
  };

  for (const line of lines) {
    if (/^###\s+/.test(line)) {
      finishCurrent();
      current = [];
      continue;
    }
    if (/^##\s+/.test(line)) {
      finishCurrent();
      continue;
    }
    if (current !== null) {
      current.push(line);
    }
  }
  finishCurrent();
  return entries;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let current = "";
  let escaped = false;
  for (const char of trimmed) {
    if (escaped) {
      current += char;
      escaped = false;
    } else if (char === "\\") {
      escaped = true;
    } else if (char === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  cells.push(current.trim());
  return cells;
}

function normalizeTableHeader(cell: string): string {
  return cell.replace(/[`_*\s-]+/g, "").toLowerCase();
}

function parseInFlightTables(lines: readonly string[]): InFlightWorkEntry[] {
  const entries: InFlightWorkEntry[] = [];
  for (let index = 0; index + 1 < lines.length; index += 1) {
    const headerLine = lines[index] as string;
    const separatorLine = lines[index + 1] as string;
    if (!headerLine.trim().startsWith("|") || !/^\s*\|?[\s:|-]+\|?\s*$/.test(separatorLine)) {
      continue;
    }
    const headers = splitTableRow(headerLine).map(normalizeTableHeader);
    const runIdIndex = headers.findIndex(header => header === "runid" || header === "run");
    const titleIndex = headers.findIndex(header => header === "title");
    const routeIndex = headers.findIndex(header => header === "routekind" || header === "route");
    const updatedIndex = headers.findIndex(header => header === "updatedat" || header === "updated");
    if (runIdIndex < 0 || titleIndex < 0 || routeIndex < 0 || updatedIndex < 0) {
      continue;
    }
    const briefIndex = headers.findIndex(header => header === "briefid" || header === "brief");
    const pathsIndex = headers.findIndex(header => header === "claimedpaths" || header === "paths");
    for (let rowIndex = index + 2; rowIndex < lines.length; rowIndex += 1) {
      const rowLine = lines[rowIndex] as string;
      if (!rowLine.trim().startsWith("|")) {
        break;
      }
      const cells = splitTableRow(rowLine);
      const routeKind = cleanInlineText(cells[routeIndex] ?? "") as RouteKind;
      const updatedAt = Number(cleanInlineText(cells[updatedIndex] ?? ""));
      if (!ROUTE_KINDS.has(routeKind) || !Number.isSafeInteger(updatedAt) || updatedAt < 0) {
        continue;
      }
      entries.push({
        runId: cleanInlineText(cells[runIdIndex] ?? ""),
        briefId: briefIndex < 0 ? null : decodeNullableString(cells[briefIndex] ?? "null"),
        title: cleanInlineText(cells[titleIndex] ?? ""),
        routeKind,
        claimedPaths: pathsIndex < 0 ? [] : parseStringArray(cells[pathsIndex] ?? ""),
        updatedAt,
      });
    }
  }
  return entries.filter(entry => entry.runId !== "" && entry.title !== "");
}

export function parseInFlightMarkdown(md: string): InFlightWorkEntry[] {
  const body = stripLeadingFrontmatter(md);
  const lines = body.split("\n");
  return [
    ...collectInFlightBlocks(lines),
    ...parseInFlightTables(lines),
  ];
}

export function renderInFlightMarkdown(
  entries: readonly InFlightWorkEntry[],
  meta: { projectId?: string; nowMs?: number } = {},
): string {
  const projectId = meta.projectId ?? "unknown-project";
  const nowMs = meta.nowMs ?? 0;
  const scopePaths: string[] = [];
  for (const entry of entries) {
    for (const claimedPath of entry.claimedPaths) {
      if (!scopePaths.includes(claimedPath)) {
        scopePaths.push(claimedPath);
      }
    }
  }
  const entriesMarkdown = entries.length === 0
    ? "_No active runs._"
    : entries.map(entry => [
      "### Run",
      "",
      "- run_id: " + encodeString(entry.runId),
      "- brief_id: " + encodeNullableString(entry.briefId),
      "- title: " + encodeString(entry.title),
      "- route_kind: " + entry.routeKind,
      "- updated_at: " + String(entry.updatedAt),
      "- claimed_paths: " + JSON.stringify(entry.claimedPaths),
    ].join("\n")).join("\n\n");
  const bodyMarkdown = [
    "# In-Flight Work",
    "",
    "## Active Runs",
    "",
    entriesMarkdown,
    "",
  ].join("\n");

  return serializeWorldModelPage({
    canonicalId: "project:" + projectId + ":in-flight",
    title: "In-Flight Work",
    relPath: WORLD_MODEL_PATHS.inFlight,
    entityType: "project",
    scopePaths,
    projectId,
    nowMs,
    bodyMarkdown,
  });
}

function frontmatterLines(markdown: string): string[] {
  const normalized = normalizeMarkdown(markdown);
  const lines = normalized.split("\n");
  if (lines[0] !== "---") {
    return [];
  }
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === "---") {
      return lines.slice(1, index);
    }
  }
  return [];
}

function readFrontmatterScalar(markdown: string, keys: readonly string[]): string | null {
  const wanted = new Set(keys.map(key => key.toLowerCase()));
  for (const line of frontmatterLines(markdown)) {
    const match = line.match(/^([A-Za-z][A-Za-z0-9_]*)\s*:\s*(.+?)\s*$/);
    if (!match || !wanted.has((match[1] as string).toLowerCase())) {
      continue;
    }
    return decodeNullableString(match[2] as string);
  }
  return null;
}

function extractAdrId(text: string): string | null {
  const match = text.match(/\bADR[-_ ]?(\d{1,6})\b/i);
  if (!match) {
    return null;
  }
  return "ADR-" + (match[1] as string).padStart(4, "0");
}

function humanizeAdrFilename(relPath: string): string {
  const basename = relPath.split("/").pop() ?? relPath;
  return basename
    .replace(/\.md$/i, "")
    .replace(/^ADR[-_ ]?\d+[-_ ]?/i, "")
    .split(/[-_]+/)
    .filter(part => part !== "")
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ") || basename;
}

function stripAdrIdFromTitle(title: string): string {
  return title
    .replace(/^\[?ADR[-_ ]?\d{1,6}\]?\s*[:\-–—]?\s*/i, "")
    .trim();
}

function parseAdrStatus(markdown: string): AdrStatus {
  const text = normalizeMarkdown(markdown);
  // A Status section outranks a `status:` line, which may be an example further down the record.
  const section = text.match(/(?:^|\n)#{1,6}[ \t]+status[ \t]*\n\s*(?:[-*+]\s+)?[*_`]*(?:status[*_`]*\s*:[*_`]*\s*)?[*_`]*([A-Za-z]+)/i);
  const line = text.match(/(?:^|\n)\s*(?:[-*+]\s*)?(?:\*\*)?status(?:\*\*)?\s*:(?:\*\*)?\s*[*_`]*([A-Za-z]+)/i);
  const rawStatus = (section?.[1] ?? line?.[1] ?? readFrontmatterScalar(markdown, ["status"]) ?? "proposed").toLowerCase();
  if (rawStatus.startsWith("accepted")) {
    return "accepted";
  }
  if (rawStatus.startsWith("superseded")) {
    return "superseded";
  }
  return "proposed";
}

export function parseAdrSummary(md: string, relPath: string): AdrSummary {
  const normalized = normalizeMarkdown(md);
  const explicitId = readFrontmatterScalar(normalized, ["adr_id", "adrId", "id"]);
  const canonicalId = readFrontmatterScalar(normalized, ["canonical_id", "canonicalId"]);
  const headingMatch = normalized.match(/^#\s+(.+?)\s*$/m);
  const heading = headingMatch?.[1] ?? "";
  const adrId = extractAdrId(explicitId ?? "") ??
    extractAdrId(canonicalId ?? "") ??
    extractAdrId(heading) ??
    extractAdrId(relPath) ??
    humanizeAdrFilename(relPath);
  const rawTitle = readFrontmatterScalar(normalized, ["title"]) ?? heading;
  const title = stripAdrIdFromTitle(rawTitle) || humanizeAdrFilename(relPath);

  return {
    adrId,
    title,
    status: parseAdrStatus(normalized),
    relPath,
  };
}

function renderArchitectureSeedMarkdown(params: {
  productTitle: string;
  primaryGoal: string;
  stackTags: readonly string[];
  noGos: readonly string[];
}): string {
  const stack = params.stackTags.length === 0
    ? "_Stack not selected yet._"
    : params.stackTags.map(tag => "- " + tag).join("\n");
  const noGos = params.noGos.length === 0
    ? "_No No-Gos recorded yet._"
    : params.noGos.map(noGo => "- " + noGo).join("\n");
  return [
    "# Architecture: " + params.productTitle,
    "",
    "## Primary Goal",
    "",
    params.primaryGoal,
    "",
    "## Initial Stack",
    "",
    stack,
    "",
    "## Domain Map",
    "",
    "- Wave 0 establishes the walking skeleton before domain expansion.",
    "",
    "## Path Risk Tiers",
    "",
    "- Low risk: documentation, product wiki, and isolated UI copy.",
    "- High risk: authentication, billing, migrations, and owner instructions.",
    "",
    "## No-Gos",
    "",
    noGos,
    "",
  ].join("\n");
}

function renderInitialAdrMarkdown(params: {
  productTitle: string;
  primaryGoal: string;
  stackTags: readonly string[];
}): string {
  const stack = params.stackTags.length === 0 ? "No stack tags selected yet." : params.stackTags.join(", ");
  return [
    "# ADR-0001: Initial stack",
    "",
    "- Status: proposed",
    "",
    "## Context",
    "",
    params.productTitle + " starts as a greenfield product. Primary goal: " + params.primaryGoal,
    "",
    "## Decision",
    "",
    "Start with the declared initial stack: " + stack + ".",
    "",
    "## Consequences",
    "",
    "Wave 0 must prove a walking skeleton end to end before parallel feature waves are planned.",
    "",
  ].join("\n");
}

export function buildGreenfieldWorldModelSeed(params: {
  projectId: string;
  productTitle: string;
  primaryGoal: string;
  stackTags: readonly string[];
  noGos: readonly string[];
  nowMs: number;
}): GreenfieldWorldModelSeed {
  const productMapMarkdown = renderProductMapMarkdown({
    projectId: params.projectId,
    productTitle: params.productTitle,
    primaryGoal: params.primaryGoal,
    noGos: params.noGos,
    nowMs: params.nowMs,
    sourceRun: "pm-room:greenfield-seed",
  });
  const architectureMarkdown = serializeWorldModelPage({
    canonicalId: "project:" + params.projectId + ":architecture",
    title: "Architecture: " + params.productTitle,
    relPath: WORLD_MODEL_PATHS.architecture,
    entityType: "project",
    projectId: params.projectId,
    nowMs: params.nowMs,
    sourceRun: "pm-room:greenfield-seed",
    bodyMarkdown: renderArchitectureSeedMarkdown(params),
  });
  const initialAdrRelPath = WORLD_MODEL_PATHS.decisionsDir + "/ADR-0001-initial-stack.md";
  const initialAdrMarkdown = serializeWorldModelPage({
    canonicalId: "project:" + params.projectId + ":decision-adr-0001-initial-stack",
    title: "ADR-0001: Initial stack",
    relPath: initialAdrRelPath,
    entityType: "decision",
    projectId: params.projectId,
    nowMs: params.nowMs,
    sourceRun: "pm-room:greenfield-seed",
    bodyMarkdown: renderInitialAdrMarkdown(params),
  });
  const inFlightMarkdown = renderInFlightMarkdown([], {
    projectId: params.projectId,
    nowMs: params.nowMs,
  });
  const files: GreenfieldWorldModelSeedFile[] = [
    { relPath: WORLD_MODEL_PATHS.productMap, content: productMapMarkdown },
    { relPath: WORLD_MODEL_PATHS.architecture, content: architectureMarkdown },
    { relPath: initialAdrRelPath, content: initialAdrMarkdown },
    { relPath: WORLD_MODEL_PATHS.inFlight, content: inFlightMarkdown },
  ];

  return {
    files,
    productMapMarkdown,
    architectureMarkdown,
    initialAdrMarkdown,
    inFlightMarkdown,
    walkingSkeletonSlice: {
      nodeId: "wave0-walking-skeleton",
      waveIndex: 0,
      tracer: true,
      title: "Walking Skeleton: " + params.productTitle,
    },
  };
}
