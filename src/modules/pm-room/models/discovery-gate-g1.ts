import type { CreateDagRunInput } from "@/src/contracts/dag-schemas";
import type { DiscoveryBriefCore } from "@/src/contracts/pm-schemas";
import { computeContractSha } from "@/src/modules/dag-engine";
import { validateAbcBrainstorm } from "./brainstorm-abc";

export const BRIEF_AUTHORITY_KEYS = [
  "approved",
  "approvedBy",
  "approvedAt",
  "gateStatus",
  "handoffRunId",
  "approvedBriefSha",
] as const;

export type BriefAuthorityKey = (typeof BRIEF_AUTHORITY_KEYS)[number];

export function stripBriefAuthorityFields(raw: Record<string, unknown>): {
  sanitized: Record<string, unknown>;
  strippedKeys: string[];
} {
  const sanitized: Record<string, unknown> = {};
  const strippedKeys: string[] = [];
  for (const key of Object.keys(raw)) {
    if ((BRIEF_AUTHORITY_KEYS as readonly string[]).includes(key)) {
      strippedKeys.push(key);
    } else {
      sanitized[key] = raw[key];
    }
  }
  return { sanitized, strippedKeys };
}

export function computeDiscoveryBriefSha(brief: DiscoveryBriefCore): string {
  return computeContractSha({
    title: brief.title,
    problemStatement: brief.problemStatement,
    mode: brief.mode,
    routeKind: brief.routeKind,
    appetite: brief.appetite,
    noGos: brief.noGos,
    options: brief.options,
    selectedOptionId: brief.selectedOptionId,
    rollbackStrategy: brief.rollbackStrategy,
    touchesUi: brief.touchesUi,
    sketchRelPath: brief.sketchRelPath,
    walkingSkeletonRequired: brief.walkingSkeletonRequired,
    targetPaths: brief.targetPaths,
  });
}

export interface DiscoveryGateG1Evaluation {
  passed: boolean;
  briefSha: string;
  blockingReasons: string[];
  strippedAuthorityKeys: string[];
}

export function evaluateDiscoveryGateG1(params: {
  brief: DiscoveryBriefCore;
  sketchExistsOnDisk: boolean;
  ownerApproval: { approvedByOwner: boolean; approvedBriefSha: string } | null;
  strippedAuthorityKeys?: readonly string[];
}): DiscoveryGateG1Evaluation {
  const { brief } = params;
  const briefSha = computeDiscoveryBriefSha(brief);
  const blockingReasons: string[] = [];
  const addBlockingReason = (reason: string): void => {
    if (!blockingReasons.includes(reason)) {
      blockingReasons.push(reason);
    }
  };

  if (brief.problemStatement.trim() === "" || brief.rollbackStrategy.trim() === "") {
    addBlockingReason("missing_problem_or_rollback");
  }

  const brainstormValidation = validateAbcBrainstorm({
    routeKind: brief.routeKind,
    appetite: brief.appetite,
    noGos: brief.noGos,
    options: brief.options,
  });
  for (const reason of brainstormValidation.reasons) {
    addBlockingReason(reason);
  }

  const selectedOption = brief.selectedOptionId === null
    ? undefined
    : brief.options.find(option => option.id === brief.selectedOptionId);
  if (brief.selectedOptionId === null || selectedOption === undefined) {
    addBlockingReason("invalid_selected_option");
  } else if (
    selectedOption.estimatedMinutes > brief.appetite.maxMinutes ||
    selectedOption.estimatedWaves > brief.appetite.maxWaves
  ) {
    addBlockingReason("selected_option_exceeds_appetite");
  }

  if (brief.mode === "greenfield" && brief.routeKind === "feature" && !brief.walkingSkeletonRequired) {
    addBlockingReason("missing_greenfield_walking_skeleton");
  }

  if (brief.touchesUi && (!brief.sketchRelPath || !params.sketchExistsOnDisk)) {
    addBlockingReason("missing_ui_sketch_artifact");
  }

  if (params.ownerApproval === null || !params.ownerApproval.approvedByOwner) {
    addBlockingReason("awaiting_owner_approval");
  } else if (params.ownerApproval.approvedBriefSha !== briefSha) {
    addBlockingReason("stale_or_mismatched_brief_sha");
  }

  return {
    passed: blockingReasons.length === 0,
    briefSha,
    blockingReasons,
    strippedAuthorityKeys: [...(params.strippedAuthorityKeys ?? [])],
  };
}

function yamlScalar(value: string | null): string {
  if (value === null) {
    return "null";
  }
  if (/^[A-Za-z0-9._-]+$/.test(value)) {
    return value;
  }
  return JSON.stringify(value);
}

function inlineText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function blockText(value: string, emptyLabel: string): string {
  const trimmed = value.trim();
  return trimmed === "" ? emptyLabel : trimmed;
}

function markdownList(items: readonly string[], emptyLabel: string): string {
  if (items.length === 0) {
    return "  - " + emptyLabel;
  }
  return items.map(item => "  - " + inlineText(item)).join("\n");
}

export function renderDiscoveryBriefMarkdown(
  brief: DiscoveryBriefCore & { briefId?: string },
  evaluation: DiscoveryGateG1Evaluation,
): string {
  const selectedOption = brief.selectedOptionId === null
    ? undefined
    : brief.options.find(option => option.id === brief.selectedOptionId);
  const optionsMarkdown = brief.options.length === 0
    ? "No options evaluated."
    : brief.options.map(option => {
      const tradeOffs = option.tradeOffs.length === 0
        ? "  - None declared"
        : option.tradeOffs.map(item => "  - " + inlineText(item)).join("\n");
      const touchedPaths = option.touchedPaths.length === 0
        ? "  - None declared"
        : option.touchedPaths.map(item => "  - `" + inlineText(item) + "`").join("\n");
      return [
        "### Option " + option.id + ": " + inlineText(option.title),
        "",
        "- Summary: " + inlineText(option.summary),
        "- Recommended: " + (option.recommended ? "yes" : "no"),
        "- Estimate: " + String(option.estimatedMinutes) + " minutes, " + String(option.estimatedWaves) + " waves",
        "- Risk tier: " + option.riskTier,
        "- Touched paths:",
        touchedPaths,
        "- Trade-offs:",
        tradeOffs,
      ].join("\n");
    }).join("\n\n");
  const targetPaths = brief.targetPaths.length === 0
    ? "  - None declared"
    : brief.targetPaths.map(item => "  - `" + inlineText(item) + "`").join("\n");
  const selectedSummary = selectedOption === undefined
    ? "No valid option selected."
    : "Option " + selectedOption.id + ": " + inlineText(selectedOption.title);
  const sketchLine = !brief.touchesUi
    ? "UI is not touched by this brief."
    : !brief.sketchRelPath
      ? "Sketch artifact is not attached."
      : "Sketch artifact: `" + inlineText(brief.sketchRelPath) + "`";

  return [
    "---",
    "brief_id: " + yamlScalar(brief.briefId ?? null),
    "brief_sha: " + yamlScalar(evaluation.briefSha),
    "mode: " + yamlScalar(brief.mode),
    "route_kind: " + yamlScalar(brief.routeKind),
    "selected_option: " + yamlScalar(brief.selectedOptionId),
    "gate_status: " + yamlScalar(evaluation.passed ? "passed" : "blocked"),
    "---",
    "",
    "# Discovery Brief: " + inlineText(brief.title),
    "",
    "## Problem",
    "",
    blockText(brief.problemStatement, "_Missing problem statement._"),
    "",
    "## Appetite & No-Gos",
    "",
    "- Preset: `" + brief.appetite.preset + "`",
    "- Maximum time: " + String(brief.appetite.maxMinutes) + " minutes",
    "- Maximum waves: " + String(brief.appetite.maxWaves),
    "- Token budget: " + String(brief.appetite.tokenBudget),
    "- No-Gos:",
    markdownList(brief.noGos, "None declared"),
    "",
    "## Evaluated Options A/B/C",
    "",
    optionsMarkdown,
    "",
    "## Selected Direction & Touched Paths",
    "",
    "- Selected direction: " + selectedSummary,
    "- Walking skeleton required: " + (brief.walkingSkeletonRequired ? "yes" : "no"),
    "- Target paths:",
    targetPaths,
    "",
    "## Rollback Strategy",
    "",
    blockText(brief.rollbackStrategy, "_Missing rollback strategy._"),
    "",
    "## UI Sketch Link",
    "",
    sketchLine,
    "",
  ].join("\n");
}

export function buildDagRunHandoffFromBrief(
  brief: DiscoveryBriefCore & { projectId: string },
): CreateDagRunInput {
  return {
    projectId: brief.projectId,
    title: brief.title,
    routeKind: brief.routeKind,
    projectMode: brief.mode,
  };
}
