import { createHash } from "node:crypto";
import type {
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import {
  NIGHT_LESSON_FIELD_MAX_LENGTHS,
  type NightLessonDraft,
} from "@/src/contracts/night-reviewer-schemas";
import { redactDreamerText } from "@/src/modules/memory-hub";

const EVIDENCE_LINE_MAX_CHARS = 1200;
export const NIGHT_REVIEW_EVIDENCE_MAX_CHARS = 150000;
const JSON_ARRAY_LINE_PATTERN =
  /^\[\s*(?:[\[{"\]]|(?:true|false|null|-?\d+(?:\.\d+)?)\s*(?:,|\]$))/;

export interface NightReviewEvidenceInput {
  pipeline: HandoffPipelineRecord;
  stageThreads: readonly HandoffStageThreadRecord[];
}

export interface BuildEvidenceOptions {
  maxChars?: number;
}

export interface NightReviewEvidence {
  text: string;
  ids: Map<string, string>;
  realRemarks: number;
  hash: string;
  needsReview: boolean;
}

export type NightLessonValidationCandidate = Pick<
  NightLessonDraft,
  "title" | "when" | "cause" | "rule" | "ownerRu" | "target" | "scope"
> & {
  evidence?: readonly string[];
  mistake?: string;
};

function compactWhitespace(value: unknown): string {
  return String(value ?? "")
    .replace(/\u001b?\[\d+m/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function redactValue(value: unknown, maxChars = EVIDENCE_LINE_MAX_CHARS): string {
  return redactDreamerText(compactWhitespace(value), maxChars);
}

function redactFullValue(value: unknown): string {
  return redactDreamerText(compactWhitespace(value), Number.MAX_SAFE_INTEGER);
}

export function redactEvidenceLines(text: string, maxCharsPerLine = EVIDENCE_LINE_MAX_CHARS): string {
  return text
    .split("\n")
    .map((line) => redactDreamerText(line, maxCharsPerLine))
    .join("\n");
}

const KEY_VALUE_LINE_PATTERN = /^("?)([A-Za-z_$][\w$]*)\1\s*:\s*(.*)$/;

function isJsonValueText(value: string): boolean {
  if (!/^(?:["\[{\d-]|true\b|false\b|null\b)/.test(value)) return false;
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

// A stored remark is a line of the stage's own JSON output when it is a JSON
// property line. A quoted key is always JSON. An unquoted key ("Regression:")
// is ordinary prose unless what follows the colon is itself JSON: an opening
// bracket or a complete JSON value with an optional trailing comma.
function isJsonPropertyLine(text: string): boolean {
  const match = KEY_VALUE_LINE_PATTERN.exec(text);
  if (!match) return false;
  if (match[1] === '"') return true;
  const value = (match[3] ?? "").replace(/,\s*$/, "").trim();
  if (value === "{" || value === "[") return true;
  return isJsonValueText(value);
}

export function isRealRemark(text: unknown): boolean {
  const normalized = compactWhitespace(text);
  if (normalized.length < 25) return false;
  if (
    /^[\]{}",]/.test(normalized) ||
    JSON_ARRAY_LINE_PATTERN.test(normalized) ||
    isJsonPropertyLine(normalized) ||
    /^HANDOFF_[A-Z_]+/.test(normalized)
  ) {
    return false;
  }
  return normalized.split(" ").length >= 4;
}

interface StageEvidenceEntry {
  id: string;
  value: string;
  line: string;
  hashValue?: string;
}

interface StageEvidenceBlock {
  stageId: string;
  headerLine: string;
  summaryValue: string;
  summaryLine: string | null;
  errorEntry: StageEvidenceEntry | null;
  blockerEntries: StageEvidenceEntry[];
  junkEntry: StageEvidenceEntry | null;
}

function redactSingleLine(line: string): string {
  return redactDreamerText(line, EVIDENCE_LINE_MAX_CHARS);
}

function joinedLength(lines: readonly string[]): number {
  if (lines.length === 0) return 0;
  let total = lines.length - 1;
  for (const line of lines) {
    total += line.length;
  }
  return total;
}

function omittedRemarksNote(omittedCount: number): string {
  return `  ... (${omittedCount} more remarks omitted to fit the model input limit)`;
}

function omittedStagesNote(omittedCount: number, omittedRemarkCount = 0): string {
  const remarksDetail = omittedRemarkCount > 0 ? `, including ${omittedRemarkCount} remarks` : "";
  return `... (${omittedCount} earlier stages omitted to fit the model input limit${remarksDetail})`;
}

function countStageRemarks(stages: readonly StageEvidenceBlock[]): number {
  return stages.reduce((total, stage) => total + stage.blockerEntries.length, 0);
}

function baseStageLines(stage: StageEvidenceBlock, includeSummary: boolean): string[] {
  const lines = [stage.headerLine];
  if (includeSummary && stage.summaryLine !== null) {
    lines.push(stage.summaryLine);
  }
  if (stage.errorEntry !== null) {
    lines.push(stage.errorEntry.line);
  }
  if (stage.junkEntry !== null) {
    lines.push(stage.junkEntry.line);
  }
  return lines;
}

function fitStagesWithinBudget(
  stages: readonly StageEvidenceBlock[],
  budget: number,
  includeSummary: boolean,
  omittedEarlierStages: number,
  omittedEarlierRemarks: number,
): { lines: string[]; keptBlockerCounts: number[] } | null {
  if (stages.length === 0) {
    return { lines: [], keptBlockerCounts: [] };
  }
  const prefixLine =
    omittedEarlierStages > 0 ? omittedStagesNote(omittedEarlierStages, omittedEarlierRemarks) : null;
  const initialLines: string[] = prefixLine === null ? [] : [prefixLine];
  for (const stage of stages) {
    initialLines.push(...baseStageLines(stage, includeSummary));
    if (stage.blockerEntries.length > 0) {
      initialLines.push(omittedRemarksNote(stage.blockerEntries.length));
    }
  }
  let currentLength = joinedLength(initialLines);
  if (currentLength > budget) {
    return null;
  }

  const keptBlockerCounts = stages.map(() => 0);
  let addedAny = true;
  while (addedAny) {
    addedAny = false;
    for (let index = 0; index < stages.length; index += 1) {
      const stage = stages[index];
      const kept = keptBlockerCounts[index];
      if (stage === undefined || kept === undefined || kept >= stage.blockerEntries.length) {
        continue;
      }
      const nextBlocker = stage.blockerEntries[kept];
      if (nextBlocker === undefined) {
        continue;
      }
      const oldRemaining = stage.blockerEntries.length - kept;
      const newRemaining = oldRemaining - 1;
      const oldNoteDelta = oldRemaining > 0 ? 1 + omittedRemarksNote(oldRemaining).length : 0;
      const newNoteDelta = newRemaining > 0 ? 1 + omittedRemarksNote(newRemaining).length : 0;
      const delta = 1 + nextBlocker.line.length - oldNoteDelta + newNoteDelta;
      if (currentLength + delta <= budget) {
        keptBlockerCounts[index] = kept + 1;
        currentLength += delta;
        addedAny = true;
      }
    }
  }

  const lines: string[] = prefixLine === null ? [] : [prefixLine];
  stages.forEach((stage, index) => {
    const kept = keptBlockerCounts[index] ?? 0;
    lines.push(stage.headerLine);
    if (includeSummary && stage.summaryLine !== null) {
      lines.push(stage.summaryLine);
    }
    if (stage.errorEntry !== null) {
      lines.push(stage.errorEntry.line);
    }
    for (let blockerIndex = 0; blockerIndex < kept; blockerIndex += 1) {
      const entry = stage.blockerEntries[blockerIndex];
      if (entry !== undefined) {
        lines.push(entry.line);
      }
    }
    const omitted = stage.blockerEntries.length - kept;
    if (omitted > 0) {
      lines.push(omittedRemarksNote(omitted));
    }
    if (stage.junkEntry !== null) {
      lines.push(stage.junkEntry.line);
    }
  });
  return { lines, keptBlockerCounts };
}

function redactedEvidenceFingerprint(runErrorHashText: string | null, stages: readonly StageEvidenceBlock[]): string {
  return JSON.stringify({
    version: 1,
    runError: runErrorHashText,
    stages: stages.map((stage) => ({
      stageId: stage.stageId,
      error: stage.errorEntry === null ? null : (stage.errorEntry.hashValue ?? stage.errorEntry.value),
      remarks: stage.blockerEntries.map((entry) => ({ id: entry.id, value: entry.hashValue ?? entry.value })),
    })),
  });
}

function entryIsFullyVisible(entry: StageEvidenceEntry): boolean {
  return (entry.hashValue ?? entry.value) === entry.value;
}

function textCoversAllRedactedRemarksAndErrors(
  fullEvidenceFits: boolean,
  runErrorText: string | null,
  runErrorHashText: string | null,
  stages: readonly StageEvidenceBlock[],
): boolean {
  if (!fullEvidenceFits) {
    return false;
  }
  if (runErrorText !== null && runErrorText !== runErrorHashText) {
    return false;
  }
  return stages.every((stage) =>
    (stage.errorEntry === null || entryIsFullyVisible(stage.errorEntry)) &&
    stage.blockerEntries.every(entryIsFullyVisible));
}

function hashEvidenceText(text: string, fullEvidenceFingerprint: string | null): string {
  const hash = createHash("sha256");
  hash.update(text);
  if (fullEvidenceFingerprint !== null) {
    hash.update("\n[night-review-full-redacted-evidence-v1]\n");
    hash.update(fullEvidenceFingerprint);
  }
  return hash.digest("hex").slice(0, 16);
}

function collectStageIds(
  ids: Map<string, string>,
  stages: readonly StageEvidenceBlock[],
  keptBlockerCounts: readonly number[],
): void {
  stages.forEach((stage, index) => {
    const kept = keptBlockerCounts[index] ?? stage.blockerEntries.length;
    ids.set(stage.stageId, stage.summaryValue);
    if (stage.errorEntry !== null) {
      ids.set(stage.errorEntry.id, stage.errorEntry.value);
    }
    for (let blockerIndex = 0; blockerIndex < kept; blockerIndex += 1) {
      const entry = stage.blockerEntries[blockerIndex];
      if (entry !== undefined) {
        ids.set(entry.id, entry.value);
      }
    }
    if (stage.junkEntry !== null) {
      ids.set(stage.junkEntry.id, stage.junkEntry.value);
    }
  });
}

export function buildEvidence(
  inspect: NightReviewEvidenceInput,
  options?: BuildEvidenceOptions,
): NightReviewEvidence {
  const pipeline = inspect.pipeline;
  const maxChars = Math.max(256, options?.maxChars ?? NIGHT_REVIEW_EVIDENCE_MAX_CHARS);
  const ids = new Map<string, string>();
  const headerLines: string[] = [
    redactSingleLine(
      `RUN ${pipeline.runId} | route ${pipeline.routeKind}/${pipeline.workType ?? "backend"} | status ${pipeline.status}`,
    ),
    redactSingleLine(`TITLE ${compactWhitespace(pipeline.title)}`),
    redactSingleLine(`GOAL ${redactValue(pipeline.goal, 700)}`),
  ];

  let runErrorText: string | null = null;
  let runErrorHashText: string | null = null;
  if (pipeline.error) {
    runErrorText = redactValue(pipeline.error, 500);
    runErrorHashText = redactFullValue(pipeline.error);
    headerLines.push(redactSingleLine(`[run.error] ${runErrorText}`));
  }

  // What came out after the run had ended: the strongest sign that something was missed.
  const unseen = (pipeline.liveChecks ?? []).filter(({ state }) => state === "not_seen").map(({ look, note }) => `${look} ${note ?? ""}`.trim());
  const afterwards: Array<[id: string, text: string]> = [
    ...(pipeline.revert ? [["run.undone", redactValue(`This work was undone later: ${pipeline.revert.message}`, 500)] as [string, string]] : []),
    ...(unseen.length === 0 ? [] : [["run.live", redactValue(`Delivered, but never seen live (${String(unseen.length)}): ` + unseen.join(" | "), 1500)] as [string, string]]),
  ];
  for (const [id, text] of afterwards) {
    ids.set(id, text);
    headerLines.push(redactSingleLine(`[${id}] ${text}`));
  }

  let realRemarks = 0;
  let hasStageError = false;
  const stageBlocks: StageEvidenceBlock[] = [];

  inspect.stageThreads.forEach((stage, index) => {
    const stageId = `s${index + 1}`;
    const allBlockers = stage.blockers ?? [];
    const realBlockers = allBlockers.filter(isRealRemark);
    const junkCount = allBlockers.length - realBlockers.length;
    const verdict = stage.verdict ?? stage.status;

    const headerLine = redactSingleLine(`[${stageId}] ${stage.stageKey} verdict=${verdict}`);
    const summary = compactWhitespace(stage.summary);
    const summaryValue = redactValue(summary, 600);
    const interesting =
      realBlockers.length > 0 ||
      stage.verdict !== "pass" ||
      /fixer|recovery|judge|spec_architect/.test(stage.stageKey);
    const summaryLine = summary && interesting ? redactSingleLine(`  summary: ${summaryValue}`) : null;

    let errorEntry: StageEvidenceEntry | null = null;
    if (stage.error) {
      hasStageError = true;
      const errorText = redactValue(stage.error, 300);
      errorEntry = {
        id: `${stageId}.error`,
        value: errorText,
        line: redactSingleLine(`  [${stageId}.error] ${errorText}`),
        hashValue: redactFullValue(stage.error),
      };
    }

    const blockerEntries: StageEvidenceEntry[] = [];
    realRemarks += realBlockers.length;
    realBlockers.forEach((blocker, blockerIndex) => {
      const evidenceId = `${stageId}.b${blockerIndex + 1}`;
      const blockerText = redactValue(blocker, 480);
      blockerEntries.push({
        id: evidenceId,
        value: blockerText,
        line: redactSingleLine(`  [${evidenceId}] ${blockerText}`),
        hashValue: redactFullValue(blocker),
      });
    });

    let junkEntry: StageEvidenceEntry | null = null;
    if (junkCount > 2) {
      const containsPlan = allBlockers.some((blocker) => /nodeId|HANDOFF_WAVE_TASKS/.test(blocker));
      junkEntry = {
        id: `${stageId}.junk`,
        value: "malformed",
        line: redactSingleLine(
          `  [${stageId}.junk] note from the log reader: ${junkCount} of ${allBlockers.length} entries stored as remarks are lines of the stage's own JSON output` +
            (containsPlan
              ? ". They contain the task list (nodeId, ownsPaths), so the stage did write its plan and the orchestrator stored it in the wrong field"
              : ""),
        ),
      };
    }

    stageBlocks.push({
      stageId,
      headerLine,
      summaryValue,
      summaryLine,
      errorEntry,
      blockerEntries,
      junkEntry,
    });
  });

  if (runErrorText !== null) {
    ids.set("run.error", runErrorText);
  }

  const fullLines: string[] = [...headerLines];
  for (const stage of stageBlocks) {
    fullLines.push(stage.headerLine);
    if (stage.summaryLine !== null) {
      fullLines.push(stage.summaryLine);
    }
    if (stage.errorEntry !== null) {
      fullLines.push(stage.errorEntry.line);
    }
    for (const blocker of stage.blockerEntries) {
      fullLines.push(blocker.line);
    }
    if (stage.junkEntry !== null) {
      fullLines.push(stage.junkEntry.line);
    }
  }

  const fullEvidenceFits = joinedLength(fullLines) <= maxChars;
  let text: string;
  if (fullEvidenceFits) {
    collectStageIds(ids, stageBlocks, stageBlocks.map((stage) => stage.blockerEntries.length));
    text = fullLines.join("\n");
  } else {
    const headerLength = joinedLength(headerLines);
    const stageBudget = Math.max(0, maxChars - headerLength - 1);
    let fitted =
      fitStagesWithinBudget(stageBlocks, stageBudget, true, 0, 0) ??
      fitStagesWithinBudget(stageBlocks, stageBudget, false, 0, 0);
    let keptStages: readonly StageEvidenceBlock[] = stageBlocks;

    if (fitted === null && stageBlocks.length > 0) {
      const prefixRemarkCounts: number[] = [0];
      stageBlocks.forEach((stage, index) => {
        prefixRemarkCounts[index + 1] = (prefixRemarkCounts[index] ?? 0) + stage.blockerEntries.length;
      });

      let suffixStart = stageBlocks.length;
      let suffixBaseLength = 0;
      for (let index = stageBlocks.length - 1; index >= 0; index -= 1) {
        const stage = stageBlocks[index];
        if (stage === undefined) continue;
        const candidateLines = [
          ...baseStageLines(stage, false),
          ...(stage.blockerEntries.length > 0 ? [omittedRemarksNote(stage.blockerEntries.length)] : []),
        ];
        const stageCost = joinedLength(candidateLines);
        const omittedCount = index;
        const noteCost =
          omittedCount > 0 ? omittedStagesNote(omittedCount, prefixRemarkCounts[index] ?? 0).length + 1 : 0;
        const separatorCost = suffixStart < stageBlocks.length ? 1 : 0;
        if (noteCost + suffixBaseLength + separatorCost + stageCost <= stageBudget) {
          suffixBaseLength += separatorCost + stageCost;
          suffixStart = index;
        } else {
          break;
        }
      }
      keptStages = stageBlocks.slice(suffixStart);
      if (keptStages.length > 0) {
        fitted = fitStagesWithinBudget(
          keptStages,
          stageBudget,
          false,
          suffixStart,
          prefixRemarkCounts[suffixStart] ?? 0,
        );
      }
    }

    if (fitted !== null) {
      collectStageIds(ids, keptStages, fitted.keptBlockerCounts);
      const combined = [...headerLines, ...fitted.lines].join("\n");
      text = combined.length <= maxChars ? combined : combined.slice(0, maxChars);
    } else {
      const headerWithNote = `${headerLines.join("\n")}\n${omittedStagesNote(stageBlocks.length, countStageRemarks(stageBlocks))}`;
      text = headerWithNote.length <= maxChars ? headerWithNote : headerWithNote.slice(0, maxChars);
    }
  }

  const textHashCoversEveryRemarkAndError = textCoversAllRedactedRemarksAndErrors(
    fullEvidenceFits,
    runErrorText,
    runErrorHashText,
    stageBlocks,
  );
  const fullEvidenceFingerprint = textHashCoversEveryRemarkAndError
    ? null
    : redactedEvidenceFingerprint(runErrorHashText, stageBlocks);
  return {
    text,
    ids,
    realRemarks,
    hash: hashEvidenceText(text, fullEvidenceFingerprint),
    needsReview: realRemarks > 0 || Boolean(pipeline.error) || hasStageError || afterwards.length > 0,
  };
}

const RUN_SPECIFIC_DETAIL_PATTERN = new RegExp(
  [
    "\\b[\\w-]+(?:/[\\w.@+-]+)+\\.[A-Za-z0-9]{1,5}\\b",
    "(?:^|[\\s(\\[])/(?:[\\w.@+-]+/)*[\\w.@+-]+",
    "\\b[A-Za-z]:[\\\\/][^\\s,;)]*",
    "\\b[\\w.-]+\\.[A-Za-z0-9]{1,5}(?::\\d+|#L?\\d+)\\b",
    "#L\\d+\\b",
    "\\b(?:line|lines)\\s+\\d+\\b",
    ":\\d{2,5}\\b",
    "\\b(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\\b",
    "\\bs\\d+\\.b\\d+\\b",
  ].join("|"),
  "i",
);
const PATH_ROOT_SEGMENT_PATTERN =
  /^(?:\.{1,2}|~|\.[\w-]+|src|lib|libs|test|tests|spec|specs|doc|docs|app|apps|packages|scripts|dist|build|node_modules|config|bin|public|assets|modules)$/i;
const PATH_SEGMENT_PATTERN = /^[\w.@+-]+$/;
const TOKEN_SPLIT_PATTERN = /[\s,;()"'`<>[\]{}]+/;

// True for a token that names a location in one repository: any backslash
// path, a relative path that starts at a typical source root, or a slash path
// whose segments look like file or folder names (dots, dashes, underscores).
// Plain word pairs such as "agent/orchestrator" or "pass/fail" stay allowed.
function isPathLikeToken(rawToken: string): boolean {
  const token = rawToken.replace(/[.:!?]+$/, "");
  if (/\w\\[\w.]/.test(token)) return true;
  if (!token.includes("/")) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(token)) return false;
  const segments = token.split("/");
  if (segments.length < 2 || segments.some((segment) => segment.length === 0)) return false;
  if (!segments.every((segment) => PATH_SEGMENT_PATTERN.test(segment))) return false;
  if (PATH_ROOT_SEGMENT_PATTERN.test(segments[0] ?? "")) return true;
  return segments.some((segment) => /[._]|\w-\w/.test(segment));
}

export function hasRunSpecificDetail(text: string): boolean {
  if (RUN_SPECIFIC_DETAIL_PATTERN.test(text)) return true;
  return text.split(TOKEN_SPLIT_PATTERN).some((token) => token.length > 0 && isPathLikeToken(token));
}

function isMostlyCyrillic(value: string): boolean {
  const letters = value.match(/\p{L}/gu) ?? [];
  if (letters.length === 0) return false;
  const cyrillicLetters = value.match(/\p{Script=Cyrillic}/gu) ?? [];
  return cyrillicLetters.length > letters.length / 2;
}

function evidenceIdSet(ids: ReadonlyMap<string, unknown> | ReadonlySet<string> | readonly string[]): Set<string> {
  if (ids instanceof Map) return new Set((ids as ReadonlyMap<string, unknown>).keys());
  if (ids instanceof Set) return new Set((ids as ReadonlySet<string>).values());
  return new Set(ids as readonly string[]);
}

export function validateLesson(
  lesson: NightLessonValidationCandidate,
  ids: ReadonlyMap<string, unknown> | ReadonlySet<string> | readonly string[],
): string[] {
  const errors: string[] = [];
  for (const field of ["title", "when", "cause", "rule", "ownerRu"] as const) {
    const value = lesson[field];
    if (typeof value !== "string" || value.trim().length < 8) {
      errors.push(`missing ${field}`);
    }
  }
  if ((lesson.title ?? "").length > NIGHT_LESSON_FIELD_MAX_LENGTHS.title) errors.push("title too long");
  if ((lesson.when ?? "").length > NIGHT_LESSON_FIELD_MAX_LENGTHS.when) errors.push("when too long");
  if ((lesson.cause ?? "").length > NIGHT_LESSON_FIELD_MAX_LENGTHS.cause) errors.push("cause too long");
  if ((lesson.rule ?? "").length > NIGHT_LESSON_FIELD_MAX_LENGTHS.rule) errors.push("rule too long");
  if ((lesson.ownerRu ?? "").length > NIGHT_LESSON_FIELD_MAX_LENGTHS.ownerRu) errors.push("ownerRu too long");

  const evidence = Array.isArray(lesson.evidence) ? lesson.evidence : [];
  const knownIds = evidenceIdSet(ids);
  const unknown = evidence.filter((id) => !knownIds.has(id));
  if (evidence.length === 0) errors.push("no evidence");
  if (unknown.length > 0) errors.push("unknown evidence " + unknown.join(","));

  const englishFields = [lesson.mistake, lesson.title, lesson.when, lesson.cause, lesson.rule];
  if (englishFields.some((value) => typeof value === "string" && isMostlyCyrillic(value))) {
    errors.push("not in English");
  }
  if (!/[\u0400-\u04ff]{4,}/.test(lesson.ownerRu ?? "")) errors.push("ownerRu not in Russian");
  if (!["agent", "orchestrator"].includes(lesson.target)) errors.push("bad target");
  if (!["universal", "stack", "project"].includes(lesson.scope)) errors.push("bad scope");
  if (lesson.scope !== "project" && hasRunSpecificDetail(`${lesson.title} ${lesson.rule}`)) {
    errors.push("run-specific detail in reusable lesson");
  }
  return errors;
}

export const validateNightLesson = validateLesson;
