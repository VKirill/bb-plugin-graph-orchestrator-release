import { createHash } from "node:crypto";
import { z } from "zod";
import {
  wikiEntityTypeSchema,
  wikiProvenanceSchema,
} from "@/src/contracts/memory-schemas";
import type {
  WikiDriftStatus,
  WikiEntityType,
  WikiProvenance,
} from "@/src/contracts/memory-schemas";
import { scanAndSanitizeMemoryText } from "./injection-fence";

export interface WikiFrontmatterParseErrorDetails {
  code: string;
  field: string | null;
  relPath: string;
  message: string;
}

export class WikiFrontmatterParseError extends Error {
  readonly code: string;
  readonly field: string | null;
  readonly relPath: string;

  constructor(details: WikiFrontmatterParseErrorDetails) {
    super(details.message);
    this.name = "WikiFrontmatterParseError";
    this.code = details.code;
    this.field = details.field;
    this.relPath = details.relPath;
  }
}

export interface WikiPageDraft {
  canonicalId: string;
  title: string;
  relPath: string;
  entityType: WikiEntityType;
  scopePaths: string[];
  supersedes: string | null;
  provenance: WikiProvenance;
  bodyMarkdown: string;
}

export interface WikiPageParsed {
  canonicalId: string;
  title: string;
  relPath: string;
  entityType: WikiEntityType;
  scopePaths: string[];
  supersedes: string | null;
  provenance: WikiProvenance;
  bodyMarkdown: string;
  contentSha256: string;
}

export interface WikiDriftEvaluation {
  driftStatus: WikiDriftStatus;
  needsReverification: boolean;
  reasons: string[];
}

export interface EvaluateWikiPageDriftParams {
  provenance: WikiProvenance;
  isSuperseded: boolean;
  observedGitBlobShas: Readonly<Record<string, string | null>>;
  nowMs: number;
}

type YamlValue = string | number | null | YamlValue[] | { [key: string]: YamlValue };

interface YamlLine {
  indent: number;
  text: string;
}

interface KeyValueSplit {
  key: string;
  rest: string;
}

const wikiIdentifierSchema = z.string().min(1)
  .refine(value => !/[\u0000-\u001f]/.test(value), "must not contain ASCII control characters")
  // Agents get identifiers as they are, in a search and in a context pack.
  .refine(value => scanAndSanitizeMemoryText(value).matchedRuleIds.length === 0, "must not contain instructions or role tags");

const wikiOntologyHeaderSchema = z.strictObject({
  canonicalId: wikiIdentifierSchema,
  title: z.string().min(1),
  entityType: wikiEntityTypeSchema,
  scopePaths: z.array(z.string().min(1)),
  supersedes: wikiIdentifierSchema.nullable(),
});

const topLevelKeyAliases: Readonly<Record<string, string>> = {
  canonical_id: "canonicalId",
  canonicalId: "canonicalId",
  title: "title",
  entity_type: "entityType",
  entityType: "entityType",
  scope_paths: "scopePaths",
  scopePaths: "scopePaths",
  supersedes: "supersedes",
  source_run: "sourceRun",
  sourceRun: "sourceRun",
  fetched_at: "fetchedAt",
  fetchedAt: "fetchedAt",
  project_scope: "projectScope",
  projectScope: "projectScope",
  author_kind: "authorKind",
  authorKind: "authorKind",
  raw_trace_ptr: "rawTracePtr",
  rawTracePtr: "rawTracePtr",
  version: "version",
  invalidation_rule: "invalidationRule",
  invalidationRule: "invalidationRule",
};

const invalidationRuleKeyAliases: Readonly<Record<string, string>> = {
  git_blob_shas: "gitBlobShas",
  gitBlobShas: "gitBlobShas",
  max_age_days: "maxAgeDays",
  maxAgeDays: "maxAgeDays",
};

const requiredFrontmatterFields: ReadonlyArray<readonly [string, string]> = [
  ["canonicalId", "canonical_id"],
  ["title", "title"],
  ["entityType", "entity_type"],
  ["scopePaths", "scope_paths"],
  ["supersedes", "supersedes"],
  ["sourceRun", "source_run"],
  ["fetchedAt", "fetched_at"],
  ["projectScope", "project_scope"],
  ["authorKind", "author_kind"],
  ["rawTracePtr", "raw_trace_ptr"],
  ["version", "version"],
  ["invalidationRule", "invalidation_rule"],
];

function failParse(relPath: string, code: string, field: string | null, message: string): never {
  throw new WikiFrontmatterParseError({ code, field, relPath, message });
}

function isPlainYamlMap(value: YamlValue | unknown): value is { [key: string]: YamlValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseHexDigit(char: string): number | null {
  const code = char.charCodeAt(0);
  if (code >= 48 && code <= 57) {
    return code - 48;
  }
  if (code >= 65 && code <= 70) {
    return code - 55;
  }
  if (code >= 97 && code <= 102) {
    return code - 87;
  }
  return null;
}

function parseQuotedScalar(text: string, relPath: string): { value: string; end: number } {
  const quote = text[0];
  if (quote !== "\"" && quote !== "'") {
    failParse(relPath, "malformed_frontmatter", null, "Internal YAML scalar parser received an unquoted value.");
  }
  let out = "";
  let index = 1;
  while (index < text.length) {
    const char = text[index] as string;
    if (quote === "'") {
      if (char === "'") {
        if (text[index + 1] === "'") {
          out += "'";
          index += 2;
          continue;
        }
        return { value: out, end: index + 1 };
      }
      out += char;
      index += 1;
      continue;
    }
    if (char === "\"") {
      return { value: out, end: index + 1 };
    }
    if (char !== "\\") {
      out += char;
      index += 1;
      continue;
    }
    index += 1;
    if (index >= text.length) {
      break;
    }
    const escaped = text[index] as string;
    if (escaped === "n") {
      out += "\n";
    } else if (escaped === "r") {
      out += "\r";
    } else if (escaped === "t") {
      out += "\t";
    } else if (escaped === "b") {
      out += "\b";
    } else if (escaped === "f") {
      out += "\f";
    } else if (escaped === "\"" || escaped === "'" || escaped === "\\" || escaped === "/") {
      out += escaped;
    } else if (escaped === "u") {
      if (index + 4 >= text.length) {
        failParse(relPath, "malformed_frontmatter", null, "Truncated unicode escape in double-quoted scalar.");
      }
      let codePoint = 0;
      for (let offset = 1; offset <= 4; offset++) {
        const digit = parseHexDigit(text[index + offset] as string);
        if (digit === null) {
          failParse(relPath, "malformed_frontmatter", null, "Invalid unicode escape in double-quoted scalar.");
        }
        codePoint = codePoint * 16 + digit;
      }
      out += String.fromCharCode(codePoint);
      index += 4;
    } else {
      failParse(relPath, "malformed_frontmatter", null, "Unsupported escape sequence in double-quoted scalar.");
    }
    index += 1;
  }
  failParse(relPath, "malformed_frontmatter", null, "Unterminated quoted scalar in YAML frontmatter.");
}

function splitKeyValue(text: string, relPath: string): KeyValueSplit {
  let key: string;
  let colonIndex: number;
  if (text.startsWith("\"") || text.startsWith("'")) {
    const parsed = parseQuotedScalar(text, relPath);
    let cursor = parsed.end;
    while (cursor < text.length && text[cursor] === " ") {
      cursor += 1;
    }
    if (text[cursor] !== ":") {
      failParse(relPath, "malformed_frontmatter", null, "Expected ':' after quoted YAML frontmatter key.");
    }
    key = parsed.value;
    colonIndex = cursor;
  } else {
    colonIndex = text.indexOf(":");
    if (colonIndex < 0) {
      failParse(relPath, "malformed_frontmatter", null, "Expected 'key: value' line in YAML frontmatter.");
    }
    key = text.slice(0, colonIndex).trim();
  }
  if (key === "") {
    failParse(relPath, "malformed_frontmatter", null, "YAML frontmatter key must not be empty.");
  }
  return { key, rest: text.slice(colonIndex + 1) };
}

function splitInlineArrayItems(inner: string, relPath: string): string[] {
  const items: string[] = [];
  let current = "";
  let quote: string | null = null;
  let escaped = false;
  for (let index = 0; index < inner.length; index++) {
    const char = inner[index] as string;
    if (quote === "\"") {
      current += char;
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === "\"") {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      current += char;
      if (char === "'") {
        if (inner[index + 1] === "'") {
          current += inner[index + 1] as string;
          index += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if ((char === "\"" || char === "'") && current.trim() === "") {
      quote = char;
      current += char;
      continue;
    }
    if (char === ",") {
      items.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (quote !== null || escaped) {
    failParse(relPath, "malformed_frontmatter", null, "Unterminated quoted item in inline string array.");
  }
  items.push(current);
  return items;
}

function parseScalarValue(rawText: string, relPath: string): string | number | null {
  const text = rawText.trim();
  if (text === "") {
    return "";
  }
  const startsQuoted = text.startsWith("\"") || text.startsWith("'");
  if (startsQuoted) {
    const parsed = parseQuotedScalar(text, relPath);
    if (text.slice(parsed.end).trim() !== "") {
      failParse(relPath, "malformed_frontmatter", null, "Unexpected characters after quoted scalar.");
    }
    return parsed.value;
  }
  if (text.endsWith("\"") || text.endsWith("'")) {
    failParse(relPath, "malformed_frontmatter", null, "Quoted scalar must start and end with the same quote.");
  }
  if (text === "null" || text === "~") {
    return null;
  }
  if (/^-?[0-9]+$/.test(text)) {
    const parsed = Number(text);
    return Number.isSafeInteger(parsed) ? parsed : text;
  }
  return text;
}

function parseInlineValue(rawText: string, relPath: string): YamlValue {
  const text = rawText.trim();
  if (text.startsWith("[")) {
    if (!text.endsWith("]")) {
      failParse(relPath, "malformed_frontmatter", null, "Inline string array must end with ']'.");
    }
    const inner = text.slice(1, -1).trim();
    if (inner === "") {
      return [];
    }
    return splitInlineArrayItems(inner, relPath).map(item => {
      const trimmed = item.trim();
      if (trimmed === "") {
        failParse(relPath, "malformed_frontmatter", null, "Inline string array contains an empty item.");
      }
      return parseInlineValue(trimmed, relPath);
    });
  }
  if (text === "{}") {
    return {};
  }
  return parseScalarValue(text, relPath);
}

function isSequenceItem(text: string): boolean {
  return text === "-" || text.startsWith("- ");
}

function parseSequence(lines: readonly YamlLine[], startIndex: number, indent: number, relPath: string): [YamlValue[], number] {
  const values: YamlValue[] = [];
  let index = startIndex;
  while (index < lines.length) {
    const line = lines[index] as YamlLine;
    if (line.indent < indent) {
      break;
    }
    if (line.indent > indent) {
      failParse(relPath, "malformed_frontmatter", null, "Unexpected indentation inside YAML string array.");
    }
    if (!isSequenceItem(line.text)) {
      break;
    }
    const rest = line.text === "-" ? "" : line.text.slice(2).trim();
    if (rest === "") {
      failParse(relPath, "malformed_frontmatter", null, "Nested YAML sequence items are not supported; expected a string item.");
    }
    values.push(parseInlineValue(rest, relPath));
    index += 1;
  }
  return [values, index];
}

function parseMapping(lines: readonly YamlLine[], startIndex: number, indent: number, relPath: string): [{ [key: string]: YamlValue }, number] {
  const output: { [key: string]: YamlValue } = {};
  let index = startIndex;
  while (index < lines.length) {
    const line = lines[index] as YamlLine;
    if (line.indent < indent) {
      break;
    }
    if (line.indent > indent) {
      failParse(relPath, "malformed_frontmatter", null, "Unexpected nested indentation in YAML frontmatter.");
    }
    if (isSequenceItem(line.text)) {
      break;
    }
    const split = splitKeyValue(line.text, relPath);
    if (Object.prototype.hasOwnProperty.call(output, split.key)) {
      failParse(relPath, "duplicate_field", split.key, "Duplicate YAML frontmatter key '" + split.key + "'.");
    }
    index += 1;
    const inline = split.rest.trim();
    let value: YamlValue;
    if (inline !== "") {
      value = parseInlineValue(inline, relPath);
    } else if (index < lines.length && (lines[index] as YamlLine).indent > indent) {
      const childIndent = (lines[index] as YamlLine).indent;
      if (isSequenceItem((lines[index] as YamlLine).text)) {
        const parsedSequence = parseSequence(lines, index, childIndent, relPath);
        value = parsedSequence[0];
        index = parsedSequence[1];
      } else {
        const parsedMapping = parseMapping(lines, index, childIndent, relPath);
        value = parsedMapping[0];
        index = parsedMapping[1];
      }
    } else {
      value = null;
    }
    output[split.key] = value;
  }
  return [output, index];
}

function prepareYamlLines(rawLines: readonly string[], relPath: string): YamlLine[] {
  const output: YamlLine[] = [];
  for (let index = 0; index < rawLines.length; index++) {
    const rawLine = rawLines[index] as string;
    if (rawLine.trim() === "") {
      continue;
    }
    let indent = 0;
    while (indent < rawLine.length && rawLine[indent] === " ") {
      indent += 1;
    }
    if (rawLine[indent] === "\t") {
      failParse(relPath, "malformed_frontmatter", null, "Tabs are not supported for YAML frontmatter indentation.");
    }
    const text = rawLine.slice(indent);
    if (text.trimStart().startsWith("#")) {
      continue;
    }
    output.push({ indent, text });
  }
  return output;
}

function parseRestrictedYaml(frontmatterLines: readonly string[], relPath: string): { [key: string]: YamlValue } {
  const lines = prepareYamlLines(frontmatterLines, relPath);
  if (lines.length === 0) {
    return {};
  }
  if ((lines[0] as YamlLine).indent !== 0) {
    failParse(relPath, "malformed_frontmatter", null, "Top-level YAML frontmatter keys must not be indented.");
  }
  const parsed = parseMapping(lines, 0, 0, relPath);
  if (parsed[1] !== lines.length) {
    failParse(relPath, "malformed_frontmatter", null, "Malformed block structure in YAML frontmatter.");
  }
  return parsed[0];
}

function yamlKeyToCamel(key: string): string {
  return key.replace(/_([a-z])/g, (_match, char: string) => char.toUpperCase());
}

function canonicalYamlKey(key: string, aliases: Readonly<Record<string, string>>): string | null {
  const direct = aliases[key];
  if (direct !== undefined) {
    return direct;
  }
  const camel = yamlKeyToCamel(key);
  return aliases[camel] ?? null;
}

function normalizeYamlKeys(
  input: { [key: string]: YamlValue },
  aliases: Readonly<Record<string, string>>,
  relPath: string,
  fieldPrefix: string | null,
): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    const canonical = canonicalYamlKey(key, aliases);
    if (canonical === null) {
      const field = fieldPrefix === null ? key : fieldPrefix + "." + key;
      failParse(relPath, "unknown_field", field, "Unknown YAML frontmatter field '" + field + "'.");
    }
    if (Object.prototype.hasOwnProperty.call(output, canonical)) {
      const field = fieldPrefix === null ? canonical : fieldPrefix + "." + canonical;
      failParse(relPath, "duplicate_field", field, "Duplicate YAML frontmatter field after camelCase/snake_case normalization.");
    }
    output[canonical] = value;
  }
  return output;
}

function camelToSnake(key: string): string {
  return key.replace(/[A-Z]/g, char => "_" + char.toLowerCase());
}

function issueFieldPath(path: readonly unknown[]): string {
  const parts: string[] = [];
  for (const part of path) {
    if (typeof part === "string") {
      parts.push(camelToSnake(part));
    }
  }
  return parts.length === 0 ? "frontmatter" : parts.join(".");
}

function validateRawTracePtr(rawTracePtr: string, relPath: string): void {
  if (rawTracePtr.includes("\n")) {
    failParse(
      relPath,
      "invalid_raw_trace_ptr",
      "raw_trace_ptr",
      "raw_trace_ptr must be a pointer, not an inline multi-line raw trace dump.",
    );
  }
  if (rawTracePtr.length > 256) {
    failParse(
      relPath,
      "invalid_raw_trace_ptr",
      "raw_trace_ptr",
      "raw_trace_ptr must not exceed 256 characters.",
    );
  }
}

function validatePageFields(values: Record<string, unknown>, relPath: string): Omit<WikiPageParsed, "relPath" | "bodyMarkdown" | "contentSha256"> {
  for (const [camelKey, snakeKey] of requiredFrontmatterFields) {
    if (!Object.prototype.hasOwnProperty.call(values, camelKey)) {
      failParse(relPath, "missing_required_field", snakeKey, "Missing mandatory YAML frontmatter field '" + snakeKey + "'.");
    }
  }

  const ontologyResult = wikiOntologyHeaderSchema.safeParse({
    canonicalId: values.canonicalId,
    title: values.title,
    entityType: values.entityType,
    scopePaths: values.scopePaths,
    supersedes: values.supersedes,
  });
  if (!ontologyResult.success) {
    const issue = ontologyResult.error.issues[0];
    const field = issue === undefined ? "frontmatter" : issueFieldPath(issue.path);
    failParse(relPath, "invalid_field", field, "Invalid YAML frontmatter field '" + field + "'.");
  }

  let invalidationRuleInput = values.invalidationRule;
  if (isPlainYamlMap(invalidationRuleInput)) {
    invalidationRuleInput = normalizeYamlKeys(invalidationRuleInput, invalidationRuleKeyAliases, relPath, "invalidation_rule");
  }
  const provenanceResult = wikiProvenanceSchema.safeParse({
    sourceRun: values.sourceRun,
    fetchedAt: values.fetchedAt,
    projectScope: values.projectScope,
    authorKind: values.authorKind,
    rawTracePtr: values.rawTracePtr,
    version: values.version,
    invalidationRule: invalidationRuleInput,
  });
  if (!provenanceResult.success) {
    const issue = provenanceResult.error.issues[0];
    const field = issue === undefined ? "provenance" : issueFieldPath(issue.path);
    failParse(relPath, "invalid_field", field, "Invalid YAML frontmatter field '" + field + "'.");
  }
  validateRawTracePtr(provenanceResult.data.rawTracePtr, relPath);

  return {
    canonicalId: ontologyResult.data.canonicalId,
    title: ontologyResult.data.title,
    entityType: ontologyResult.data.entityType,
    scopePaths: ontologyResult.data.scopePaths,
    supersedes: ontologyResult.data.supersedes,
    provenance: provenanceResult.data,
  };
}

function serializeYamlString(value: string): string {
  return JSON.stringify(value) ?? "\"\"";
}

export function parseWikiMarkdownPage(rawMarkdown: string, relPath: string): WikiPageParsed {
  const normalizedMarkdown = rawMarkdown.replace(/\r\n/g, "\n");
  const lines = normalizedMarkdown.split("\n");
  if (lines[0] !== "---") {
    failParse(relPath, "missing_frontmatter", null, "Wiki page must start with a YAML frontmatter opening '---' line.");
  }
  let closingIndex = -1;
  for (let index = 1; index < lines.length; index++) {
    if (lines[index] === "---") {
      closingIndex = index;
      break;
    }
  }
  if (closingIndex < 0) {
    failParse(relPath, "missing_frontmatter", null, "Wiki page YAML frontmatter is missing its closing '---' line.");
  }
  const frontmatter = parseRestrictedYaml(lines.slice(1, closingIndex), relPath);
  const normalizedKeys = normalizeYamlKeys(frontmatter, topLevelKeyAliases, relPath, null);
  const validated = validatePageFields(normalizedKeys, relPath);
  const bodyMarkdown = lines.slice(closingIndex + 1).join("\n");
  return {
    ...validated,
    relPath,
    bodyMarkdown,
    contentSha256: createHash("sha256").update(normalizedMarkdown, "utf8").digest("hex"),
  };
}

export function serializeWikiMarkdownPage(page: WikiPageDraft): string {
  const validated = validatePageFields({
    canonicalId: page.canonicalId,
    title: page.title,
    entityType: page.entityType,
    scopePaths: page.scopePaths,
    supersedes: page.supersedes,
    sourceRun: page.provenance.sourceRun,
    fetchedAt: page.provenance.fetchedAt,
    projectScope: page.provenance.projectScope,
    authorKind: page.provenance.authorKind,
    rawTracePtr: page.provenance.rawTracePtr,
    version: page.provenance.version,
    invalidationRule: page.provenance.invalidationRule,
  }, page.relPath);
  const provenance = validated.provenance;
  const lines: string[] = [
    "canonical_id: " + serializeYamlString(validated.canonicalId),
    "title: " + serializeYamlString(validated.title),
    "entity_type: " + serializeYamlString(validated.entityType),
  ];
  if (validated.scopePaths.length === 0) {
    lines.push("scope_paths: []");
  } else {
    lines.push("scope_paths:");
    for (const scopePath of validated.scopePaths) {
      lines.push("  - " + serializeYamlString(scopePath));
    }
  }
  lines.push(
    "supersedes: " + (validated.supersedes === null ? "null" : serializeYamlString(validated.supersedes)),
    "source_run: " + serializeYamlString(provenance.sourceRun),
    "fetched_at: " + String(provenance.fetchedAt),
    "project_scope: " + serializeYamlString(provenance.projectScope),
    "author_kind: " + serializeYamlString(provenance.authorKind),
    "raw_trace_ptr: " + serializeYamlString(provenance.rawTracePtr),
    "version: " + String(provenance.version),
    "invalidation_rule:",
  );
  const gitBlobPaths = Object.keys(provenance.invalidationRule.gitBlobShas).sort();
  if (gitBlobPaths.length === 0) {
    lines.push("  git_blob_shas: {}");
  } else {
    lines.push("  git_blob_shas:");
    for (const path of gitBlobPaths) {
      const sha = provenance.invalidationRule.gitBlobShas[path] as string;
      lines.push("    " + serializeYamlString(path) + ": " + serializeYamlString(sha));
    }
  }
  lines.push(
    "  max_age_days: " + (provenance.invalidationRule.maxAgeDays === null ? "null" : String(provenance.invalidationRule.maxAgeDays)),
  );
  const bodyMarkdown = page.bodyMarkdown.replace(/\r\n/g, "\n");
  return "---\n" + lines.join("\n") + "\n---\n" + bodyMarkdown;
}

export function computeGitBlobSha1FromBytes(content: Uint8Array | string): string {
  const encoder = new TextEncoder();
  const bytes = typeof content === "string" ? encoder.encode(content) : content;
  const header = encoder.encode("blob " + String(bytes.byteLength) + "\0");
  const hash = createHash("sha1");
  hash.update(header);
  hash.update(bytes);
  return hash.digest("hex");
}

/** Age is no state that can be stored: a page grows old without anybody writing it. Every reading asks again. */
export function isWikiPageTooOld(provenance: WikiProvenance, atMs: number): boolean {
  const maxAgeDays = provenance.invalidationRule.maxAgeDays;
  return maxAgeDays !== null && atMs - provenance.fetchedAt > maxAgeDays * 86_400_000;
}

export function evaluateWikiPageDrift(params: EvaluateWikiPageDriftParams): WikiDriftEvaluation {
  const finish = (driftStatus: WikiDriftStatus, reasons: string[]): WikiDriftEvaluation => ({
    driftStatus,
    needsReverification: driftStatus !== "fresh",
    reasons,
  });

  if (params.isSuperseded === true) {
    return finish("superseded", ["superseded"]);
  }

  const groundingPaths = Object.keys(params.provenance.invalidationRule.gitBlobShas).sort();
  const missingPaths: string[] = [];
  for (const path of groundingPaths) {
    if (params.observedGitBlobShas[path] === null || params.observedGitBlobShas[path] === undefined) {
      missingPaths.push(path);
    }
  }
  if (missingPaths.length > 0) {
    return finish("missing_grounding", missingPaths.map(path => "missing_grounding:" + path));
  }

  const mismatchedPaths: string[] = [];
  for (const path of groundingPaths) {
    const expected = params.provenance.invalidationRule.gitBlobShas[path] as string;
    if (params.observedGitBlobShas[path] !== expected) {
      mismatchedPaths.push(path);
    }
  }
  if (mismatchedPaths.length > 0) {
    return finish("stale_sha", mismatchedPaths.map(path => "stale_sha:" + path));
  }

  if (isWikiPageTooOld(params.provenance, params.nowMs)) {
    return finish("stale_ttl", ["stale_ttl:max_age_days_exceeded"]);
  }

  return finish("fresh", []);
}
