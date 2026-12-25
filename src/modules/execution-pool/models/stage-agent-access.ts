import type { RouteKind } from "@/src/contracts/common-schemas";
import type { HandoffStage } from "@/src/contracts/handoff-schemas";
import type { ReviewChange, RunWorkspaceInput } from "@/src/contracts/run-workspace-schemas";
import { STAGES_THAT_CHANGE_FILES } from "@/src/contracts/stage-keys";
import type { AgentAccess } from "@/src/modules/core-bridge";

const REVIEWER_ROLES: ReadonlySet<string> = new Set(["spec-critic", "code-critic", "security-critic", "merge-judge"]);
const REVIEW_STAGES: ReadonlySet<string> = new Set<HandoffStage>(["review_fanout", "merge_judge"]);

/** Reviewers lose their shell only when the change lies ready in a file: without it they need git to see it. */
export function stageAgentAccess(
  stage: HandoffStage,
  modelRole: string,
  pipeline: { routeKind: RouteKind; reviewChange?: ReviewChange | null | undefined },
): AgentAccess {
  // Research works in the folder of the owner, so nobody in it may write, also not whoever repairs its answer.
  if (STAGES_THAT_CHANGE_FILES.has(stage)) return pipeline.routeKind === "research" ? "explore" : "change";
  const hasChangeFile = (pipeline.reviewChange ?? null) !== null;
  return REVIEW_STAGES.has(stage) && REVIEWER_ROLES.has(modelRole) && hasChangeFile ? "review" : "explore";
}

/**
 * The checked files a run's own copy must hold once its reviewers are done, or null when nothing may
 * be put back: a reviewer still works, or somebody was allowed to edit after the last checks.
 */
export function reviewedTreeToKeep(
  pipeline: { reviewChange?: ReviewChange | null | undefined; runWorkspace?: RunWorkspaceInput | null | undefined },
  records: readonly { stage: string; stageKey: string; status: string; createdAt: number; completedAt: number | null }[],
): string | null {
  const change = pipeline.reviewChange ?? null;
  const workspace = pipeline.runWorkspace ?? null;
  if (change === null || workspace?.mode !== "own" || (workspace.removedAt ?? null) !== null) return null;
  if (records.some((record) => record.status === "running")) return null;
  const checks = records
    .filter((record) => record.stage === "stage0_verify" && record.completedAt !== null)
    .sort((left, right) => left.completedAt! - right.completedAt!)
    .at(-1);
  // Checks that never ran to their end write no change file, so the stored one belongs to older files.
  if (checks === undefined || reviewRoundOf(checks.stageKey) !== change.round) return null;
  const editedLater = records.some((record) =>
    record.stage !== "stage0_verify" && !REVIEW_STAGES.has(record.stage) &&
      Math.max(record.createdAt, record.completedAt ?? 0) > checks.completedAt!);
  return editedLater ? null : change.tree;
}

/** The round a Stage-0 key names; its change file carries the same name. */
export function reviewRoundOf(stageKey: string): string {
  return (stageKey.split(":")[1] ?? "r0").toLowerCase();
}
