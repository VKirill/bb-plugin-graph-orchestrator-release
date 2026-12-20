import type {
  HandoffPipelineRecord,
  HandoffRouteKind,
  HandoffStageThreadRecord,
  HandoffWorkType,
} from "@/src/contracts/handoff-schemas";
import type { GitDeliverySettings } from "@/src/contracts/pm-schemas";

export interface ManagedWorktreeMetadata {
  managedEnvironmentId: string;
  worktreePath: string;
  baseWorkspaceRoot: string | null;
  branchName: string;
  hostId: string | null;
  cleanedUp: boolean;
  createdAt: number;
}

export interface GitDeliveryReceipt {
  ok: boolean;
  skipped: boolean;
  branchName: string | null;
  baseBranch: string | null;
  commitSha: string | null;
  pushed: boolean;
  prUrl: string | null;
  prCommented: boolean;
  mergedToBase: boolean;
  branchDeleted: boolean;
  worktreeCleaned: boolean;
  summary: string;
  error?: string;
}

const MAX_BRANCH_SLUG_CHARS = 42;

export function sanitizeGitBranchSegment(raw: string): string {
  const ascii = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_BRANCH_SLUG_CHARS)
    .replace(/-+$/g, "");
  return ascii === "" ? "task" : ascii;
}

export function normalizeBranchPrefix(prefix: string, routeKind: HandoffRouteKind): string {
  const cleaned = prefix
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .replace(/[^a-zA-Z0-9._/-]+/g, "-");
  if (cleaned !== "") {
    return cleaned.endsWith("/") ? cleaned : cleaned + "/";
  }
  if (routeKind === "fix") {
    return "fix/";
  }
  if (routeKind === "docs") {
    return "docs/";
  }
  return "feat/";
}

export function buildFeatureBranchName(
  prefix: string,
  routeKind: HandoffRouteKind,
  title: string,
  runId: string,
): string {
  const normalizedPrefix = normalizeBranchPrefix(prefix, routeKind);
  const slug = sanitizeGitBranchSegment(title);
  const suffix = sanitizeGitBranchSegment(runId).slice(-6) || "run";
  return normalizedPrefix + slug + "-" + suffix;
}

export function buildConventionalCommitMessage(
  routeKind: HandoffRouteKind,
  title: string,
  runId: string,
): string {
  const type = routeKind === "fix" ? "fix" : routeKind === "docs" ? "docs" : "feat";
  const singleLineTitle = title.replace(/\s+/g, " ").trim().slice(0, 72) || "autonomous orchestrator update";
  return `${type}(orchestrator): ${singleLineTitle}\n\nGraph-Orchestrator-Run: ${runId}`;
}

export function shouldIsolateWorktree(
  routeKind: HandoffRouteKind,
  workType: HandoffWorkType | undefined,
  policy: GitDeliverySettings | undefined,
): boolean {
  if (policy === undefined || policy.worktreeIsolation !== "managed-worktree") {
    return false;
  }
  if (routeKind === "research") {
    return false;
  }
  if (workType === "content-post" || workType === "research-docs") {
    return false;
  }
  return true;
}

export function shouldAutoCleanupWorktreeAfterDelivery(
  policy: GitDeliverySettings | undefined,
  receipt: Pick<GitDeliveryReceipt, "ok" | "pushed" | "mergedToBase">,
): boolean {
  if (policy === undefined || !policy.autoCleanupWorktree || !receipt.ok) {
    return false;
  }
  // Never destroy a managed worktree that holds unpushed, unmerged local-only commits.
  return receipt.pushed || receipt.mergedToBase;
}

export function buildPrBody(input: {
  pipeline: HandoffPipelineRecord;
  stageThreads: readonly HandoffStageThreadRecord[];
  branchName: string;
  baseBranch: string;
}): string {
  const lines = [
    `## Graph Orchestrator Autonomous Delivery`,
    ``,
    `- **Run ID:** \`${input.pipeline.runId}\``,
    `- **Route:** \`${input.pipeline.routeKind}\` / \`${input.pipeline.workType ?? "backend"}\``,
    `- **Branch:** \`${input.branchName}\` → \`${input.baseBranch}\``,
    ``,
    `### Goal`,
    input.pipeline.goal.slice(0, 1200),
    ``,
    `### Verification Ledger`,
  ];
  for (const stage of input.stageThreads) {
    const modelLabel = stage.model ?? stage.providerId ?? stage.role;
    const verdict = stage.verdict ?? stage.status;
    lines.push(`- **${stage.stage}** (\`${modelLabel}\`): \`${verdict}\``);
  }
  return lines.join("\n");
}

export function buildPrReviewComment(input: {
  pipeline: HandoffPipelineRecord;
  stageThreads: readonly HandoffStageThreadRecord[];
}): string {
  const lines = [
    `### Graph Orchestrator Evidence Summary (\`${input.pipeline.runId}\`)`,
    ``,
    `| Stage | Model / Actor | Verdict | Notes |`,
    `|---|---|---|---|`,
  ];
  for (const stage of input.stageThreads) {
    const actor = stage.model ?? stage.providerId ?? stage.role;
    const verdict = stage.verdict ?? stage.status;
    const note = (stage.summary ?? "").replace(/\s+/g, " ").trim().slice(0, 140).replace(/\|/g, "\\|") || "—";
    lines.push(`| \`${stage.stage}\` | \`${actor}\` | **${verdict}** | ${note} |`);
  }
  return lines.join("\n");
}
