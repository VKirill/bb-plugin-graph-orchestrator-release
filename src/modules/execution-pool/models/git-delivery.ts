import { createHash } from "node:crypto";
import type { RouteKind } from "@/src/contracts/common-schemas";
import type { GitDeliverySettings } from "@/src/contracts/pm-schemas";
import type { ReviewChange, RunWorkspaceInput } from "@/src/contracts/run-workspace-schemas";
import type { SectionPlace } from "@/src/contracts/section-schemas";
import { redactForProject } from "@/src/shared/redaction";
import { joinRelated } from "./join-related";
import { handoffOwnsPathsOverlap, ownedPathRoot } from "./owned-paths";

export interface GitDeliveryReceipt {
  ok: boolean;
  skipped: boolean;
  branchName: string | null;
  baseBranch: string | null;
  commitSha: string | null;
  /** The run's own commit when `commitSha` is the merge that took it into another branch. */
  runCommitSha?: string | null;
  pushed: boolean;
  prUrl: string | null;
  prCommented: boolean;
  mergedToBase: boolean;
  branchDeleted: boolean;
  worktreeCleaned: boolean;
  summary: string;
  error?: string;
}

/** One part of a run that gets a commit of its own when the work is divided. */
export interface DeliveryCard {
  nodeId: string;
  title: string;
  /** Files and folders it owns, relative to the project folder. */
  ownsPaths: string[];
  waveIndex: number;
}

/** What delivery reads of a run. */
export interface DeliveryRunView {
  runId: string;
  projectId: string;
  routeKind: RouteKind;
  workType?: string | undefined;
  title: string;
  goal: string;
  /** The parts of the run, in the order of the plan. */
  waveTasks?: readonly DeliveryCard[] | undefined;
  hostId: string | null;
  /** The folder agents worked in. */
  workspaceRoot: string | null;
  /** Whose settings hold. Left out for a run that only knows its folder. */
  section?: SectionPlace | null | undefined;
  runWorkspace?: RunWorkspaceInput | null | undefined;
  reviewChange?: ReviewChange | null | undefined;
}

/** What delivery reads of one stage: what it says in the pull request, and whether the checked files are still the last ones. */
export interface DeliveryStageView {
  /** The checks of the program are "stage0_verify"; reviews are "review_fanout". */
  stage: string;
  stageKey: string;
  role: string;
  providerId: string | null;
  model: string | null;
  status: string;
  verdict?: string | null | undefined;
  summary?: string | null | undefined;
  createdAt: number;
  completedAt: number | null;
}

const MAX_BRANCH_SLUG_CHARS = 42;
const MAX_RUN_NAME_CHARS = 80;

export function sanitizeGitBranchSegment(raw: string): string {
  const ascii = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_BRANCH_SLUG_CHARS)
    .replace(/-+$/g, "");
  return ascii === "" ? "task" : ascii;
}

export function normalizeBranchPrefix(prefix: string, routeKind: RouteKind): string {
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

const IS_LETTER_BEYOND_ASCII = /(?![a-zA-Z])\p{L}/u;

/** A name an agent gave in Russian letters is told by its hash, for git takes no empty one. */
function branchNameOfRun(runId: string): string {
  const name = runId.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(-MAX_RUN_NAME_CHARS).replace(/^-+|-+$/g, "");
  if (name !== "" && !IS_LETTER_BEYOND_ASCII.test(runId)) return name;
  return (name === "" ? "run" : name) + "-" + createHash("sha256").update(runId).digest("hex").slice(0, 8);
}

export function buildFeatureBranchName(
  prefix: string,
  routeKind: RouteKind,
  title: string,
  runId: string,
): string {
  const normalizedPrefix = normalizeBranchPrefix(prefix, routeKind);
  // Of a Russian title only stray digits would be left, the same for two parts of one plan. The run has a name of its own.
  if (IS_LETTER_BEYOND_ASCII.test(title)) return normalizedPrefix + branchNameOfRun(runId);
  const slug = sanitizeGitBranchSegment(title);
  const suffix = sanitizeGitBranchSegment(runId).slice(-6) || "run";
  return normalizedPrefix + slug + "-" + suffix;
}

export function buildConventionalCommitMessage(
  routeKind: RouteKind,
  title: string,
  runId: string,
  details: {
    cards?: ReadonlyArray<{ nodeId: string; title: string }>;
    passportPath?: string | null;
    /** The cards this commit was made for, when it holds only their files. */
    onlyFor?: readonly string[];
  } = {},
): string {
  const type = routeKind === "fix" ? "fix" : routeKind === "docs" ? "docs" : "feat";
  const singleLineTitle = redactForProject(title).replace(/\s+/g, " ").trim().slice(0, 72) || "autonomous orchestrator update";
  // One card says what the title says already.
  const cards = (details.cards ?? []).length < 2 ? [] : details.cards!.slice(0, 30)
    .map((card) => redactForProject(`- ${card.nodeId}: ${card.title.replace(/\s+/g, " ").trim()}`));
  return [
    `${type}(orchestrator): ${singleLineTitle}`,
    ...(cards.length === 0 ? [] : [cards.join("\n")]),
    `Graph-Orchestrator-Run: ${runId}` +
      (details.onlyFor === undefined ? "" : `\nGraph-Orchestrator-Card: ${redactForProject(details.onlyFor.join(", ")).replace(/\s+/g, " ")}`) +
      (details.passportPath ? `\nRun-Passport: ${details.passportPath}` : ""),
  ].join("\n\n");
}

/** Files of one commit and its message. */
export interface CardCommit {
  roots: string[];
  message: string;
}

/**
 * One commit per card, in the order of the plan. Cards that own the same file share one: nobody can tell afterwards
 * which of them wrote which line. Empty when there is nothing to divide.
 */
export function cardCommitsOf(
  run: Pick<DeliveryRunView, "waveTasks" | "routeKind" | "runId">,
  passportPath: string | null,
): CardCommit[] {
  const inOrder = [...run.waveTasks ?? []].sort((left, right) => left.waveIndex - right.waveIndex);
  const groups = joinRelated<DeliveryCard[]>(
    inOrder.map(task => [task]),
    (left, right) => left.some(a => right.some(b => handoffOwnsPathsOverlap(a.ownsPaths, b.ownsPaths))),
    group => group.flat(),
  );
  const commits = groups.flatMap((cards) => {
    const roots = [...new Set(cards.flatMap((card) => card.ownsPaths.map(ownedPathRoot)).filter((root) => root !== ""))];
    return roots.length === 0 ? [] : [{
      roots,
      message: buildConventionalCommitMessage(run.routeKind, cards.map(({ title }) => title).join("; "), run.runId, {
        cards, passportPath, onlyFor: cards.map(({ nodeId }) => nodeId),
      }),
    }];
  });
  return commits.length < 2 ? [] : commits;
}

/** Research ends in a text. Nothing of it is committed or sent. */
export function endsInText(routeKind: RouteKind): boolean {
  return routeKind === "research";
}

export function shouldIsolateWorktree(
  routeKind: RouteKind,
  workType: string | undefined,
  policy: GitDeliverySettings | undefined,
): boolean {
  if (policy === undefined || policy.worktreeIsolation !== "managed-worktree") {
    return false;
  }
  // Asked before the plan exists, so it goes by what the route may write, not by what the request sounds like.
  if (endsInText(routeKind)) return false;
  return workType !== "research-docs" || routeKind !== "docs";
}

export function shouldAutoCleanupWorktreeAfterDelivery(
  policy: GitDeliverySettings | undefined,
  receipt: Pick<GitDeliveryReceipt, "ok" | "pushed" | "mergedToBase">,
): boolean {
  if (policy === undefined || !policy.autoCleanupWorktree || !receipt.ok) {
    return false;
  }
  // Until the work left this machine or reached the base branch, its folder is the place to look at it.
  return receipt.pushed || receipt.mergedToBase;
}

export function buildPrBody(input: {
  pipeline: Pick<DeliveryRunView, "runId" | "routeKind" | "workType" | "goal">;
  stageThreads: readonly DeliveryStageView[];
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
    redactForProject(input.pipeline.goal).slice(0, 1200),
    ``,
    `### Verification Ledger`,
  ];
  for (const stage of input.stageThreads) {
    const modelLabel = stage.model ?? stage.providerId ?? stage.role;
    const verdict = stage.verdict ?? stage.status;
    lines.push(`- **${stage.stage}** (\`${modelLabel}\`): \`${verdict}\``);
  }
  return redactForProject(lines.join("\n"));
}

export function buildPrReviewComment(input: {
  pipeline: Pick<DeliveryRunView, "runId">;
  stageThreads: readonly DeliveryStageView[];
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
    const note = redactForProject(stage.summary ?? "").replace(/\s+/g, " ").trim().slice(0, 140).replace(/\|/g, "\\|") || "—";
    lines.push(`| \`${stage.stage}\` | \`${actor}\` | **${verdict}** | ${note} |`);
  }
  return redactForProject(lines.join("\n"));
}
