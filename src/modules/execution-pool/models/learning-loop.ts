import type {
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import { cardsOfRepair } from "@/src/contracts/stage-keys";
import type { Prevention, StageResult } from "@/src/contracts/stage-result-schemas";
import { REPAIRING_STAGES } from "./stage-instructions";
import { tasksByFinding } from "./stage-result";

export interface PostmortemPatchArtifact {
  relPath: string;
  title: string;
  preventionRule: string;
  content: string;
  tags: string[];
}

export interface ResolvedFixEpisode {
  stageName: string;
  resolvedByModel: string;
  blockers: string[];
  resolutionSummary: string;
  prevention: Prevention | null;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function slugifyPatch(raw: string): string {
  const clean = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  return clean === "" ? "fix" : clean;
}

// A terminator counts only before a space or the end, so "src/a.ts" and "1.10.0" stay whole.
// "e.g.", "i.e.", "vs.", "cf." and a leading list number ("1.") do not end a sentence.
const SENTENCE_END = /(?<=\S)(?<!\b(?:e\.g|i\.e|vs|cf))(?<!^\d{1,2})[.!?]+["'”’»)\]`]*(?=\s|$)/g;

/** A rule with a problem and its fix begins so, and quotes the problem in at most QUOTED_LIMIT characters. */
const QUOTING_RULE_START = 'Prevent recurrence of "';
const QUOTED_LIMIT = 120;

/** Fits `text` into `limit` characters: whole sentences first, else whole words and "…". */
export function cutLesson(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  // A sentence inside the quoted problem does not end the rule: the quote would stay open and the fix be lost.
  const quoteEnd = text.startsWith(QUOTING_RULE_START)
    ? text.lastIndexOf('": ', QUOTING_RULE_START.length + QUOTED_LIMIT)
    : -1;
  let sentenceEnd = 0;
  for (const match of text.matchAll(SENTENCE_END)) {
    const end = match.index + match[0].length;
    if (end > limit) {
      break;
    }
    if (end > quoteEnd) {
      sentenceEnd = end;
    }
  }
  if (sentenceEnd > 0) {
    return text.slice(0, sentenceEnd);
  }
  // One place is kept for "…"; the extra character shows whether the last word is complete.
  const head = text.slice(0, limit);
  const space = head.lastIndexOf(" ");
  // Without a space no whole word fits, and a part of one is not kept.
  const words = head.slice(0, Math.max(space, 0));
  return `${words.replace(/[\s.,;:…–—-]+$/u, "")}…`;
}

export function extractPreventionRuleFromBlockers(
  blockers: readonly string[],
  resolutionSummary: string,
): string {
  const primary = blockers[0]?.replace(/\s+/g, " ").trim() ?? "";
  const fixNote = resolutionSummary.replace(/\s+/g, " ").trim();
  if (primary !== "" && fixNote !== "") {
    return `${QUOTING_RULE_START}${cutLesson(primary, QUOTED_LIMIT)}": ${cutLesson(fixNote, 180)}`;
  }
  if (primary !== "") {
    return `Guard against: ${cutLesson(primary, 220)}`;
  }
  return `Verified fix pattern: ${cutLesson(fixNote, 220) || "run narrow verification before handoff"}`;
}

export function buildPostmortemPatchArtifact(input: {
  pipeline: HandoffPipelineRecord;
  blockers: readonly string[];
  resolutionSummary: string;
  resolvedByModel: string;
  stageName: string;
  /** What the repair handed in. Missing only in runs from before the field existed. */
  prevention?: Prevention | null;
  nowMs: number;
}): PostmortemPatchArtifact {
  const d = new Date(input.nowMs);
  const stamp =
    `${String(d.getUTCFullYear())}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}-` +
    `${pad2(d.getUTCHours())}.${pad2(d.getUTCMinutes())}`;
  const slug = slugifyPatch(input.pipeline.title + "-" + input.stageName);
  const relPath = `.orchestrator/patches/${stamp}-${slug}.md`;
  const prevention = input.prevention ?? null;
  const preventionRule = prevention?.how.replace(/\s+/g, " ").trim() ??
    extractPreventionRuleFromBlockers(input.blockers, input.resolutionSummary);
  const tags = [
    "#" + input.pipeline.routeKind,
    "#" + (input.pipeline.workType ?? "backend"),
    "#" + input.stageName.replace(/_/g, "-"),
  ];
  const content = [
    `# Patch: ${input.pipeline.title}`,
    "",
    `**Date:** ${d.toISOString()}`,
    `**Run ID:** \`${input.pipeline.runId}\``,
    `**Resolved By:** \`${input.stageName}\` (\`${input.resolvedByModel}\`)`,
    "",
    "## Problem / Blockers Caught",
    "",
    ...(input.blockers.length > 0
      ? input.blockers.map((b) => `- ${b.replace(/\s+/g, " ").trim()}`)
      : ["- Defect caught during automated review / Stage-0 verification."]),
    "",
    "## Resolution",
    "",
    input.resolutionSummary.trim() || "Applied root-cause fix and re-verified.",
    "",
    "## Prevention",
    "",
    ...(prevention === null ? [] : [`**Stage:** ${prevention.stage}`, ""]),
    `- ${preventionRule}`,
    ...(!prevention?.whyNotEarlier ? [] : [`- Why not earlier: ${prevention.whyNotEarlier}`]),
    "",
    "## Tags",
    "",
    tags.join(" "),
    "",
  ].join("\n");

  return {
    relPath,
    title: input.pipeline.title,
    preventionRule,
    content,
    tags,
  };
}

export function updateInFlightWikiAfterDelivery(
  existingInFlight: string | null,
  input: {
    runId: string;
    title: string;
    branchName: string | null;
    commitSha: string | null;
    completedAtMs: number;
  },
): string {
  const dateIso = new Date(input.completedAtMs).toISOString().slice(0, 16).replace("T", " ");
  const entryLine =
    `- [${dateIso} UTC] **${input.title}** (\`${input.runId}\`)` +
    (input.branchName ? ` · branch \`${input.branchName}\`` : "") +
    (input.commitSha ? ` · commit \`${input.commitSha}\`` : "");

  const base = existingInFlight !== null && existingInFlight.trim() !== ""
    ? existingInFlight
    : "# In-Flight Work\n\n## Active Runs\n\n_None._\n\n## Recently Completed Deliveries\n\n";

  // Remove any active lock bullet referencing this runId
  const filteredLines = base
    .split(/\r?\n/)
    .filter((line) => !line.includes(input.runId));
  const cleaned = filteredLines.join("\n").trimEnd();

  const recentHeading = "## Recently Completed Deliveries";
  const headingIdx = cleaned.indexOf(recentHeading);
  if (headingIdx >= 0) {
    const afterHeading = headingIdx + recentHeading.length;
    const before = cleaned.slice(0, afterHeading);
    const rest = cleaned.slice(afterHeading).trim();
    const existingEntries = rest
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.startsWith("- "))
      .slice(0, 14);
    return `${before}\n\n${[entryLine, ...existingEntries].join("\n")}\n`;
  }
  return `${cleaned}\n\n${recentHeading}\n\n${entryLine}\n`;
}

export function markRoadmapMilestoneDoneIfMatched(
  existingRoadmap: string | null,
  pipelineTitle: string,
): { updated: boolean; content: string | null } {
  if (existingRoadmap === null || existingRoadmap.trim() === "") {
    return { updated: false, content: null };
  }
  const normalizedTitle = pipelineTitle.toLowerCase().replace(/[^a-zа-яё0-9]+/giu, " ").trim();
  if (normalizedTitle.length < 6) {
    return { updated: false, content: null };
  }
  let changed = false;
  const lines = existingRoadmap.split(/\r?\n/).map((line) => {
    if (!/^\s*-\s*\[\s\]\s+/u.test(line)) {
      return line;
    }
    const normalizedLine = line.toLowerCase().replace(/[^a-zа-яё0-9]+/giu, " ").trim();
    if (normalizedLine.includes(normalizedTitle) || normalizedTitle.includes(normalizedLine.slice(0, 36))) {
      changed = true;
      return line.replace(/\[\s\]/, "[x]");
    }
    return line;
  });
  return {
    updated: changed,
    content: changed ? lines.join("\n") : null,
  };
}

/** Every repair that worked, with the problems it was about. Repairs of several cards run side by side, each with its own. */
export function collectResolvedFixEpisodes(
  stageThreads: readonly HandoffStageThreadRecord[],
  forms: ReadonlyMap<string, StageResult> = new Map(),
): ResolvedFixEpisode[] {
  const episodes: ResolvedFixEpisode[] = [];

  let open: Array<{ text: string; cards: readonly string[] | null }> = [];
  for (const record of stageThreads) {
    if (record.stage === "review_fanout" || record.stage === "stage0_verify") {
      const form = forms.get(record.threadId);
      const cardsOf = form === undefined ? null : tasksByFinding(form);
      open.push(...record.blockers.map((text) => ({ text, cards: cardsOf?.get(text) ?? null })));
    } else if (REPAIRING_STAGES.has(record.stage) && record.status === "completed" && record.verdict === "pass") {
      const repaired = cardsOfRepair(record.stageKey)?.nodeIds ?? null;
      const closed = open.filter(({ cards }) =>
        repaired === null || cards === null || cards.some((card) => repaired.includes(card)));
      episodes.push({
        stageName: record.stage,
        resolvedByModel: record.model ?? record.providerId ?? record.modelRole,
        blockers: [...new Set(closed.map(({ text }) => text))],
        resolutionSummary: record.summary ?? "Resolved verified blockers.",
        prevention: forms.get(record.threadId)?.prevention ?? null,
      });
      open = open.filter((problem) => !closed.includes(problem));
    }
  }
  return episodes;
}
