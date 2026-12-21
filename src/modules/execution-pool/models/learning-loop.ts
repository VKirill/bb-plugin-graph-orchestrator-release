import type {
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";

export interface PostmortemPatchArtifact {
  relPath: string;
  title: string;
  preventionRule: string;
  content: string;
  tags: string[];
}

export interface DistilledRuleEntry {
  ruleId: string;
  text: string;
  sourcePatch: string;
}

const MAX_DISTILLED_RULES = 25;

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

export function extractPreventionRuleFromBlockers(
  blockers: readonly string[],
  resolutionSummary: string,
): string {
  const primary = blockers[0]?.replace(/\s+/g, " ").trim() ?? "";
  const fixNote = resolutionSummary.replace(/\s+/g, " ").trim();
  if (primary !== "" && fixNote !== "") {
    return `Prevent recurrence of "${primary.slice(0, 120)}": ${fixNote.slice(0, 180)}`;
  }
  if (primary !== "") {
    return `Guard against: ${primary.slice(0, 220)}`;
  }
  return `Verified fix pattern: ${fixNote.slice(0, 220) || "run narrow verification before handoff"}`;
}

export function buildPostmortemPatchArtifact(input: {
  pipeline: HandoffPipelineRecord;
  blockers: readonly string[];
  resolutionSummary: string;
  resolvedByModel: string;
  stageName: string;
  nowMs: number;
}): PostmortemPatchArtifact {
  const d = new Date(input.nowMs);
  const stamp =
    `${String(d.getUTCFullYear())}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}-` +
    `${pad2(d.getUTCHours())}.${pad2(d.getUTCMinutes())}`;
  const slug = slugifyPatch(input.pipeline.title + "-" + input.stageName);
  const relPath = `.orchestrator/patches/${stamp}-${slug}.md`;
  const preventionRule = extractPreventionRuleFromBlockers(input.blockers, input.resolutionSummary);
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
    `- ${preventionRule}`,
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

export function mergeDistilledRulesIntoMarkdown(
  existingRulesMarkdown: string | null,
  newRules: readonly string[],
  productTitle = "Project",
): string {
  const startMarker = "<!-- distilled-rules:start -->";
  const endMarker = "<!-- distilled-rules:end -->";
  const base = existingRulesMarkdown !== null && existingRulesMarkdown.trim() !== ""
    ? existingRulesMarkdown
    : [
        `# Project Engineering Rules — ${productTitle}`,
        "",
        "## Distilled Prevention Rules (Auto-Updated from Patches)",
        "",
        startMarker,
        endMarker,
        "",
      ].join("\n");

  const startIdx = base.indexOf(startMarker);
  const endIdx = base.indexOf(endMarker);
  const existingLines: string[] = [];
  if (startIdx >= 0 && endIdx > startIdx) {
    const inner = base.slice(startIdx + startMarker.length, endIdx);
    for (const line of inner.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith("- ")) {
        existingLines.push(trimmed.slice(2).trim());
      }
    }
  }

  const seenNormalized = new Set<string>();
  const combined: string[] = [];
  for (const candidate of [...newRules, ...existingLines]) {
    const clean = candidate.replace(/\s+/g, " ").trim().slice(0, 260);
    if (clean === "") {
      continue;
    }
    const key = clean.toLowerCase().replace(/[^a-zа-яё0-9]+/giu, " ").trim().slice(0, 90);
    if (key === "" || seenNormalized.has(key)) {
      continue;
    }
    seenNormalized.add(key);
    combined.push(clean);
    if (combined.length >= MAX_DISTILLED_RULES) {
      break;
    }
  }

  const bodyBlock = combined.length > 0
    ? combined.map((rule) => `- ${rule}`).join("\n")
    : "_No distilled prevention rules recorded yet._";

  if (startIdx >= 0 && endIdx > startIdx) {
    return (
      base.slice(0, startIdx + startMarker.length) +
      "\n" +
      bodyBlock +
      "\n" +
      base.slice(endIdx)
    );
  }
  return (
    base.trimEnd() +
    "\n\n## Distilled Prevention Rules (Auto-Updated from Patches)\n\n" +
    startMarker +
    "\n" +
    bodyBlock +
    "\n" +
    endMarker +
    "\n"
  );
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

export function collectResolvedFixEpisodes(
  stageThreads: readonly HandoffStageThreadRecord[],
): Array<{
  stageName: string;
  resolvedByModel: string;
  blockers: string[];
  resolutionSummary: string;
}> {
  const episodes: Array<{
    stageName: string;
    resolvedByModel: string;
    blockers: string[];
    resolutionSummary: string;
  }> = [];

  let accumulatedBlockers: string[] = [];
  for (const record of stageThreads) {
    if (
      (record.stage === "review_fanout" || record.stage === "stage0_verify") &&
      record.blockers.length > 0
    ) {
      accumulatedBlockers.push(...record.blockers);
    } else if (
      (record.stage === "fixer" || record.stage === "recovery_architect") &&
      record.status === "completed" &&
      record.verdict === "pass"
    ) {
      episodes.push({
        stageName: record.stage,
        resolvedByModel: record.model ?? record.providerId ?? record.modelRole,
        blockers: [...new Set(accumulatedBlockers)],
        resolutionSummary: record.summary ?? "Resolved verified blockers.",
      });
      accumulatedBlockers = [];
    }
  }
  return episodes;
}
