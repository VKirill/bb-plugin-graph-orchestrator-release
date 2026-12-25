import type { RouteKind } from "@/src/contracts/common-schemas";
import type { ReviewChange } from "@/src/contracts/run-workspace-schemas";
import type { RunWorkspaceTarget } from "../run-workspace-service";

/** What Stage-0 has to know of a run. */
export interface Stage0RunView extends RunWorkspaceTarget {
  routeKind: RouteKind;
  /** The chat that started the run; asked for the machine of a folder the run names no machine for. */
  parentThreadId: string | null;
  /** Repairs made so far. From the first one on a reviewer also reads what changed since the last review. */
  fixRound: number;
}

export interface RunStage0Input {
  run: Stage0RunView;
  /** The part after the first ":" names the round; the change file carries the same name. */
  stageKey: string;
  /** The checks run on what delivery has committed: the last look, at everything, and nobody reads a patch. */
  committed?: boolean;
  /** Called once with the change file, before the first check runs. The checks do not wait for it. */
  onChangeReady?: (change: ReviewChange) => void;
}

export interface RunStage0Result {
  ok: boolean;
  summary?: string;
  blockers?: string[];
  /** Why the checks have no answer. No defect of the code. */
  error?: string;
  /** The change file written for the reviewers. */
  reviewChange?: ReviewChange | null;
}
