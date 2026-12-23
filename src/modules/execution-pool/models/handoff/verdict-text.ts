/** Reads the answer of an agent that handed in no form. Do not add patterns here: agents answer through the form. */
import {
  type HandoffHumanStopReason,
  type HandoffStage,
  type HandoffVerdictStatus,
  type HandoffWaveTask,
  plannedWaveTaskSchema,
} from "@/src/contracts/handoff-schemas";
import { MISSING_STATUS_BLOCKER, type StructuredHandoffVerdict } from "./types";

export function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map(value => value.trim()).filter(value => value !== ""))];
}

const HANDOFF_MARKER_LINE_RE =
  /^(?:[#>*`_\-\s]*)(HANDOFF_[A-Z_]+)(?:[*`]*)\s*(?::\s*(.*)|$)/i;

/**
 * One of the required lines in its plain spelling, null for any other line. Models also write
 * `**HANDOFF_STATUS:** pass`, `**HANDOFF_BLOCKERS: []**` or put a line in backticks.
 */
function plainMarkerLine(line: string): string | null {
  const match = line.trim().match(HANDOFF_MARKER_LINE_RE);
  if (match === null) return null;
  const name = match[1]!;
  const start = line.toUpperCase().indexOf(name.toUpperCase());
  const isOpened = /[*_`]/.test(line.slice(0, start));
  const isClosedAtName = /^[*_`]+\s*:/.test(line.slice(start + name.replace(/_+$/, "").length));
  const written = (match[2] ?? "").trim();
  const value = written.replace(/^[*_`]+(?=\s|$)/, "").trim();
  return name.replace(/_+$/, "").toUpperCase() + ": " +
    (isOpened && !isClosedAtName && value === written ? value.replace(/[*_`]+$/, "").trim() : value);
}

function plainMarkerLines(text: string): string {
  return text.split(/\r?\n/).map(line => plainMarkerLine(line) ?? line).join("\n");
}

/** What an agent wrote before its required lines, for example the text of a post. */
export function textBeforeHandoffStatus(text: string | null): string {
  if (text === null) return "";
  const lines = text.split("\n");
  const end = lines.findIndex(line => /^HANDOFF_STATUS:\s*[*_`]*(?:pass|fail|blocked)[*_`.\s]*$/i.test(plainMarkerLine(line) ?? ""));
  if (end < 0) return text.trim();
  const kept = lines.slice(0, end).join("\n").trimEnd().split("\n");
  // A fence that was opened for the required lines belongs to them.
  const isFence = (line: string): boolean => line.trimStart().startsWith("```");
  if (isFence(kept[kept.length - 1]!) && kept.filter(isFence).length % 2 === 1) kept.pop();
  return kept.join("\n").trim();
}

function stripMarkdownFence(value: string): string {
  const trimmed = value.trim();
  const exactFence = trimmed.match(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/i);
  if (exactFence?.[1] !== undefined) {
    return exactFence[1].trim();
  }
  const embeddedFence = trimmed.match(/```(?:json)?\s*\n([\s\S]*?)\n?```/i);
  if (embeddedFence?.[1] !== undefined) {
    return embeddedFence[1].trim();
  }
  return trimmed;
}

function collectMarkerPayload(text: string, marker: string): string {
  const targetKey = marker.replace(/:$/, "").trim().toUpperCase();
  const lines = text.split(/\r?\n/);
  const collected: string[] = [];
  let inside = false;
  for (const line of lines) {
    const markerMatch = line.trimStart().match(HANDOFF_MARKER_LINE_RE);
    const matchedKey = markerMatch?.[1]?.toUpperCase() ?? null;
    if (!inside && matchedKey === targetKey) {
      inside = true;
      const inlineRemainder = (markerMatch?.[2] ?? "").trim();
      if (inlineRemainder !== "") {
        collected.push(inlineRemainder);
      }
      continue;
    }
    if (inside && matchedKey !== null && matchedKey !== targetKey) {
      break;
    }
    if (inside) {
      collected.push(line.trimEnd());
    }
  }
  return collected.join("\n").trim();
}

function parseJsonValue(raw: string): unknown | null {
  const candidate = stripMarkdownFence(raw);
  if (candidate === "") {
    return null;
  }
  try {
    return JSON.parse(candidate) as unknown;
  } catch {
    return null;
  }
}

/** The array at the start of a text; whatever a model adds behind it is no finding. */
function leadingStringArray(text: string): string[] | null {
  if (!text.startsWith("[")) return null;
  let depth = 0;
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (inString) {
      if (char === "\\") index += 1;
      else if (char === "\"") inString = false;
    } else if (char === "\"") {
      inString = true;
    } else if (char === "[") {
      depth += 1;
    } else if (char === "]" && (depth -= 1) === 0) {
      const parsed = parseJsonValue(text.slice(0, index + 1));
      return Array.isArray(parsed) && parsed.every(item => typeof item === "string") ? parsed : null;
    }
  }
  return null;
}

const NO_BLOCKERS_RE =
  /^\(?(?:\[\s*\]|none|nothing|n\/a|no (?:open |new )?(?:blockers?|findings?|defects?|issues?)(?: found)?)\)?\.?$/i;

function parseBlockers(text: string): string[] {
  const lines = collectMarkerPayload(text, "HANDOFF_BLOCKERS:")
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line !== "" && !line.startsWith("```"));
  if (lines.length === 0) return [];
  const isBullet = (line: string): boolean => /^[-*]\s+/.test(line);
  const withoutBullet = (line: string): string => line.replace(/^[-*]\s+/, "");
  const withoutEmphasis = (line: string): string => line.replace(/^([*_`]+)(.+?)\1$/, "$2").trim();
  const saysNothing = (line: string): boolean => NO_BLOCKERS_RE.test(withoutEmphasis(withoutBullet(line)));
  const array = leadingStringArray([withoutEmphasis(lines[0]!), ...lines.slice(1)].join("\n"));
  if (array !== null) return uniqueStrings(array.filter(item => !saysNothing(item)));
  // "none" and then a remark is an empty list; only a list that follows after all is taken seriously.
  const items = saysNothing(lines[0]!) ? lines.slice(1).filter(isBullet) : lines;
  return uniqueStrings(items.filter(item => !saysNothing(item)).map(withoutBullet));
}

function parseWaveTasks(text: string): HandoffWaveTask[] {
  const raw = collectMarkerPayload(text, "HANDOFF_WAVE_TASKS:");
  if (raw === "") {
    return [];
  }
  const parsed = parseJsonValue(raw);
  const candidateArray = Array.isArray(parsed)
    ? parsed
    : typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { waveTasks?: unknown }).waveTasks)
      ? (parsed as { waveTasks: unknown[] }).waveTasks
      : null;
  if (candidateArray === null) {
    return [];
  }
  const tasks: HandoffWaveTask[] = [];
  for (const candidate of candidateArray) {
    const parsedTask = plannedWaveTaskSchema.safeParse(candidate);
    // Leaving one task out would lose its part of the goal without a word, so half a plan is no plan.
    if (!parsedTask.success) return [];
    tasks.push(parsedTask.data);
  }
  return tasks;
}

function parseOwnerNeed(text: string): string | null {
  const match = text.match(/^HANDOFF_OWNER_NEED:\s*(.+?)\s*$/im);
  const value = match?.[1]?.trim() ?? "";
  if (value === "" || /^none\.?$/i.test(value)) {
    return null;
  }
  return value;
}

/** The word after a marker; models also write `**HANDOFF_LANE:** green`. An echoed list of choices is no answer. */
function markerWord<T extends string>(text: string, marker: string, words: readonly T[]): T | undefined {
  const plain = new RegExp("^" + marker + ":\\s*(" + words.join("|") + ")\\s*$", "im").exec(text)?.[1];
  const written = plain ?? (collectMarkerPayload(text, marker).split("\n")[0] ?? "").replace(/[*_`\s.]+$|^[*_`\s]+/g, "");
  return words.find(word => word === written.toLowerCase());
}

const DECIDING_STAGES: ReadonlySet<HandoffStage | undefined> = new Set(["merge_judge", "review_fanout", "plan_critic", "content_voice_review"]);

/**
 * Reviewers and judges decide about the work of others, so half an answer from them is none: a bare
 * `HANDOFF_STATUS: pass` may be the end of a text that was cut off.
 */
function decisionIsCut(text: string, stage: HandoffStage | undefined, verdict: {
  status: HandoffVerdictStatus | undefined; blockers: readonly string[]; summary: string | null; lane: string | undefined;
  stopReason: string | undefined;
}): boolean {
  if (verdict.blockers.length > 0 || verdict.stopReason === "owner_input" || verdict.stopReason === "no_go") return false;
  if (stage === "merge_judge" && verdict.lane === undefined) return true;
  if (!DECIDING_STAGES.has(stage)) return false;
  return verdict.status === "pass"
    ? collectMarkerPayload(text, "HANDOFF_BLOCKERS:").trim() === ""
    : verdict.summary === null;
}

/** `stage` is the stage that wrote the text; a decision is held to more than a report. */
export function extractStructuredHandoffVerdict(assistantText: string | null, stage?: HandoffStage): StructuredHandoffVerdict {
  if (assistantText === null || assistantText.trim() === "") {
    return {
      status: "blocked",
      blockers: [MISSING_STATUS_BLOCKER],
      summary: null,
      waveTasks: [],
      mergeLane: null,
      stopReason: null,
      ownerNeed: null,
    };
  }
  const text = plainMarkerLines(assistantText);
  const statusValue = markerWord(text, "HANDOFF_STATUS", ["pass", "fail", "blocked"] as const);
  const summaryMatch = text.match(/^HANDOFF_SUMMARY:\s*(.+?)\s*$/im);
  const lane = markerWord(text, "HANDOFF_LANE", ["green", "yellow", "red"] as const) ??
    markerWord(text, "HANDOFF_MERGE_LANE", ["green", "yellow", "red"] as const);
  const stopReasonMatch = text.match(/^HANDOFF_STOP_REASON:\s*(none|no_progress|owner_input|no_go)\s*$/im);
  const explicitStatus: HandoffVerdictStatus | undefined = statusValue;
  const summary = summaryMatch?.[1]?.trim() ?? null;
  const listed = parseBlockers(text);
  const missingStatus = explicitStatus === undefined ||
    decisionIsCut(text, stage, {
      status: explicitStatus, blockers: listed, summary, lane, stopReason: stopReasonMatch?.[1]?.toLowerCase(),
    });
  // A reviewer that refuses without a list says why in its summary; that sentence is its finding.
  const blockers = listed.length === 0 && !missingStatus && explicitStatus !== "pass" && summary !== null &&
      (stage === "review_fanout" || stage === "plan_critic")
    ? [summary]
    : listed;
  const parsedStopReason = stopReasonMatch?.[1]?.toLowerCase() as HandoffHumanStopReason | undefined;
  const ownerNeed = parseOwnerNeed(text);
  // The form refuses such an answer. In words nobody can be asked again, so the part that holds the run counts.
  const asksTheOwner = parsedStopReason === "owner_input" || parsedStopReason === "no_go";
  const takesItBack = explicitStatus === "pass" && (asksTheOwner || listed.length > 0);
  return {
    status: missingStatus || (takesItBack && asksTheOwner) ? "blocked" : takesItBack ? "fail" : explicitStatus,
    // Listed items are an answer even without the status line; the marker is nothing anyone could repair.
    blockers: missingStatus && blockers.length === 0 ? [MISSING_STATUS_BLOCKER] : blockers,
    summary,
    waveTasks: parseWaveTasks(text),
    mergeLane: lane ?? null,
    stopReason: parsedStopReason ?? null,
    ownerNeed,
  };
}
