/** What goes into the planner and what comes out of it. */
import type { AcceptedFinding } from "../autonomy-and-feedback";
import type {
  HandoffClosingHistoryEntry,
  HandoffHumanStopReason,
  HandoffInfrastructureInterruptionKind,
  HandoffInfrastructureWait,
  HandoffMergeLane,
  HandoffPipelineRecord,
  HandoffPipelineStatus,
  HandoffSetAside,
  HandoffStage,
  HandoffStageThreadRecord,
  HandoffVerdictStatus,
  HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import type { HandoffFinding } from "../handoff-prompts";

export interface StructuredHandoffVerdict {
  status: HandoffVerdictStatus;
  blockers: string[];
  summary: string | null;
  waveTasks: HandoffWaveTask[];
  mergeLane: HandoffMergeLane | null;
  stopReason: HandoffHumanStopReason | null;
  ownerNeed: string | null;
}

export interface SelectNextWaveTasksToDispatchParams {
  tasks: readonly HandoffWaveTask[];
  waveIndex: number;
  completedNodeIds: readonly string[];
  runningNodeIds?: readonly string[];
  maxParallelWorkers: number;
  pilotFirstRequired: boolean;
}

export type HandoffPlannerEvent =
  | { type: "pipeline.started" }
  /** `verdict` comes from the form the agent handed in; without one its text is read. */
  | { type: "thread.idle"; threadId: string; lastAssistantText: string | null; verdict?: StructuredHandoffVerdict | null }
  | { type: "thread.failed"; threadId: string; error: string | null }
  | { type: "thread.archived"; threadId: string }
  | {
      type: "thread.infrastructure_interrupted";
      threadId: string;
      error: string | null;
      kind: HandoffInfrastructureInterruptionKind;
      hostConnected: boolean;
      now: number;
    }
  | {
      type: "infrastructure.wait_check";
      hostConnected: boolean;
      now: number;
    }
  /** What stayed open gets one more repair: the owner said "continue", or the delivery failed. */
  | { type: "manual.repair"; openItems: readonly string[]; origin?: { stage: HandoffStage; nodeId?: string | null } }
  /** The checks are about to run on files whose change file is already written. */
  | { type: "stage0.started" }
  | {
      type: "stage0.completed";
      ok: boolean;
      summary?: string;
      blockers?: string[];
      error?: string;
    }
  | {
      type: "content_ai_detect.completed";
      stageKey: string;
      score: number;
      threshold: number;
      passed: boolean;
      flags: string[];
      draftText: string;
    }
  | { type: "manual.resume" }
  /** With `moreWork` the owner wants open remarks worked on instead of taking the result as it is. */
  | { type: "manual.advance"; moreWork?: boolean }
  | { type: "manual.retry" };

export interface HandoffSpawnThreadPlan {
  stageKey: string;
  threadKey: string;
  role: "pm-readonly" | "research-readonly" | "docs-writer" | "code-worker" | "critic";
  modelRole: string;
  title: string;
  prompt: string;
  waveIndex: number | null;
  nodeId: string | null;
  promptContext?: HandoffPromptContext;
  promptPipeline?: HandoffPipelineRecord;
}

export type HandoffPlannerAction =
  | {
      type: "spawn_threads";
      stage: HandoffStage;
      threads: HandoffSpawnThreadPlan[];
    }
  | {
      type: "run_host_stage0";
      stageKey: string;
      waveIndex: number;
      round: number;
    }
  | {
      type: "run_content_ai_detect";
      stageKey: string;
      draftText: string;
    }
  | {
      /** The owner took the result with these. They do not hold a later run of the project. */
      type: "accept_findings";
      findings: readonly string[];
    }
  | {
      type: "notify_parent";
      /** A notice with a key is never lost: it is sent again until the chat takes it, for a run of a plan the chat of that plan. */
      eventKey?: string;
      /** What the owner has to answer, or where the work went. Everything else may be shortened. */
      whole?: true;
      level: "info" | "warn" | "error";
      title: string;
      body: string;
    }
  | {
      type: "mark_status";
      stage?: HandoffStage;
      status?: HandoffPipelineStatus;
      fixRound?: number;
      currentWaveIndex?: number;
      closingRound?: number;
      closingHistory?: HandoffClosingHistoryEntry[];
      infrastructureWaits?: Record<string, HandoffInfrastructureWait>;
      infrastructureInterruptionCounts?: Record<string, number>;
      humanStopReason?: HandoffHumanStopReason | null;
      ownerNeed?: string | null;
      waveTasks?: HandoffWaveTask[];
      setAside?: HandoffSetAside[];
      error?: string | null;
    };

export interface HandoffInfrastructureRetryContext {
  predecessorThreadId: string;
  predecessorStageKey: string;
  kind: HandoffInfrastructureInterruptionKind;
  error: string | null;
  partialEditsInTree: true;
}

/** A repair of some cards while other agents may repair the others. */
export interface HandoffCardRepair {
  tasks: readonly HandoffWaveTask[];
  others: readonly HandoffWaveTask[];
}

export interface HandoffPromptContext {
  role?: HandoffSpawnThreadPlan["role"];
  task?: HandoffWaveTask;
  criticKind?: string;
  researchRay?: string;
  planRevisionRound?: number;
  blockers?: readonly string[];
  previousFindings?: readonly HandoffFinding[];
  notedFindings?: readonly string[];
  acceptedFindings?: readonly AcceptedFinding[];
  closedFindings?: readonly HandoffFinding[];
  unconfirmedFindings?: readonly HandoffFinding[];
  error?: string;
  stage0Summary?: string;
  upstreamStageThreads?: readonly HandoffStageThreadRecord[];
  projectContextSummary?: string;
  /** The rules of the owner, whole. */
  ownerRules?: string;
  /** How the code of the project is laid out, already cut to its room. */
  projectStructure?: string;
  infrastructureRetry?: HandoffInfrastructureRetryContext;
  /** The first, second, ... repair of the same thing. */
  repairAttempt?: number;
  cardRepair?: HandoffCardRepair;
  /** The one task a repair is about, when the coders were still at work. */
  repairedNodeId?: string;
}

export const MAX_PLAN_REVISION_ROUNDS = 2;
export const MAX_CLOSING_ROUNDS = 4;
export const MAX_TRANSIENT_RETRIES_PER_STAGE = 2;
/** Agents a run may start in all; a plan of many cards may start more. */
export const MIN_AGENT_LIMIT = 48;
export const AGENTS_BESIDE_CARDS = 24;
export const AGENTS_PER_CARD = 6;

export { MISSING_STATUS_BLOCKER } from "@/src/contracts/stage-keys";

export interface HandoffReviewForm {
  /** The tasks of every finding that holds the run, by its stored text. */
  tasksByFinding: ReadonlyMap<string, readonly string[]>;
  /** Findings that hold nothing. */
  noted: readonly string[];
  /** The numbers of those that were found before and held the run then. */
  notedNumbers?: readonly string[];
}

export interface HandoffTransitionRuntimeContext {
  projectContextSummary?: string;
  /** The rules of the owner, whole. */
  ownerRules?: string;
  /** How the code of the project is laid out, already cut to its room. */
  projectStructure?: string;
  acceptedFindingIds?: ReadonlySet<string>;
  acceptedFindings?: readonly AcceptedFinding[];
  directQuickLoopDelivery?: boolean;
  /** What the reviewers handed in, by chat. */
  reviews?: ReadonlyMap<string, HandoffReviewForm>;
  /** The architect handed in this plan as a form, so its size was already dealt with while the agent worked. */
  planCheckedByForm?: boolean;
}
