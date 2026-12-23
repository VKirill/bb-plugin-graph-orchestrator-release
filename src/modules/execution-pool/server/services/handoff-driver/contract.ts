/** What the driver needs from outside and what it offers. */
import type {
  HandoffGetStatusCallInput,
  HandoffGetStatusOutput,
  HandoffListPipelinesCallInput,
  HandoffListPipelinesOutput,
  HandoffPauseOrResumeCallInput,
  HandoffPauseOrResumeOutput,
  HandoffPipelineRecord,
  HandoffSetAside,
  HandoffSidebarThreadStatusesCallInput,
  HandoffSidebarThreadStatusesOutput,
  HandoffStageThreadRecord,
  HandoffStartPipelineCallInput,
  HandoffStartPipelineOutput,
} from "@/src/contracts/handoff-schemas";
import type { LivePageAnswer, ReviewChange, RunRevert } from "@/src/contracts/run-workspace-schemas";
import type { StageResult, StageResultOutput } from "@/src/contracts/stage-result-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import type { AiSlopAnalysisResult, GitDeliveryReceipt } from "@/src/modules/execution-pool";
import type { StructuredLogger } from "@/src/shared/logger";
import type { RunNote } from "../../../models/run-notes";
import type { AutonomyLedgerSqliteRepo } from "../../repositories/autonomy-ledger-sqlite-repo";
import type { HandoffSqliteRepo } from "../../repositories/handoff-sqlite-repo";
import type { ExecutionPoolService } from "../execution-pool-service";
import type { ShadowDecisionsService } from "../shadow-decisions-service";
import type { PreparedRunWorkspace, PrepareRunWorkspaceInput, RestoredFiles } from "../run-workspace-service";

export interface HandoffDriverSettings {
  maxParallelWorkers?: number;
  autoEscalateFailures?: number;
  coderFixAttempts?: number;
  fixerEscalationAttempts?: number;
  parentChatNotifications?: "errors-and-human" | "all" | "off";
  parallelResearchEnabled?: boolean;
  slopFreeZones?: readonly string[];
  maxFixRoundsBlockers?: number;
  maxFixRoundsZeroBug?: number;
  allowGreenAutoAdvance?: boolean;
}

export interface HandoffStage0CheckInput {
  pipeline: HandoffPipelineRecord;
  stageKey: string;
  waveIndex: number;
  round: number;
  /** Called once with the change file, before the first check runs. The checks do not wait for it. */
  onChangeReady?: (change: ReviewChange) => void;
}

export interface HandoffStage0CheckResult {
  ok: boolean;
  summary?: string;
  blockers?: string[];
  error?: string;
  /** The change file written for the reviewers. */
  reviewChange?: ReviewChange | null;
}

export interface HandoffDriverServiceDeps {
  handoffRepo: HandoffSqliteRepo;
  executionPoolService: Pick<ExecutionPoolService, "spawnRoleThread">;
  coreBridgeService: Pick<CoreBridgeService, "notifyThread" | "publishRealtime"> &
    Partial<Pick<CoreBridgeService, "resolveThreadWorkspace" | "inspectThreadCompletion" | "resolveEnvironmentWorkspace" | "locateProjectFolder">>;
  runStage0Check?: (input: HandoffStage0CheckInput) => Promise<HandoffStage0CheckResult> | HandoffStage0CheckResult;
  resolveProjectContext?: (pipeline: HandoffPipelineRecord) => Promise<string | null>;
  runContentAiDetect?: (text: string) => Promise<AiSlopAnalysisResult>;
  /** Decides where a run works and creates its own working copy, before the run is stored. */
  prepareRunWorkspace?: (input: PrepareRunWorkspaceInput) => Promise<PreparedRunWorkspace>;
  deliverAndCleanup?: (input: {
    pipeline: HandoffPipelineRecord;
    stageThreads: readonly HandoffStageThreadRecord[];
    passport?: { path: string; text: string } | null;
  }) => Promise<GitDeliveryReceipt>;
  releaseRunWorkspace?: (pipeline: HandoffPipelineRecord) => Promise<unknown>;
  /** Stores the plan where the stages that judge it can read it in full; throws when that did not work. */
  writePlan?: (pipeline: HandoffPipelineRecord) => Promise<void>;
  /** Takes the files of tasks that left the run out of its copy; throws when that did not work. */
  takeOutTaskFiles?: (pipeline: HandoffPipelineRecord, entry: HandoffSetAside) => Promise<{ branchName: string; files: string[] }>;
  /** Puts the run's own copy back to the checked files; throws when that did not work. */
  restoreReviewedFiles?: (pipeline: HandoffPipelineRecord, tree: string) => Promise<RestoredFiles>;
  /** Names the files of the copy that differ from the checked ones and leaves them alone. */
  findUncheckedFiles?: (pipeline: HandoffPipelineRecord, tree: string) => Promise<string[]>;
  /** Opens a page of the running product from the machine of the project. */
  readLivePage?: (page: { url: string; expect: string }, hostId: string) => Promise<LivePageAnswer>;
  /** What a delivered run left wrong in AGENTS.md, as one sentence for the owner's chat. */
  checkProjectRules?: (pipeline: HandoffPipelineRecord, commit: string) => Promise<string | null>;
  autonomyLedgerRepo?: AutonomyLedgerSqliteRepo;
  /** Compares today's rules with a fast model. Nothing here waits for it or reads its answers. */
  shadowDecisions?: Pick<ShadowDecisionsService, "route" | "findings">;
  /** Runs whose delivered work was undone in the history of this folder; throws when that could not be read. */
  findRevertedRuns?: (input: { workspacePath: string; hostId: string }) => Promise<ReadonlyArray<RunRevert & { runId: string }>>;
  isHostConnected?: (input: {
    hostId: string | null;
    signal?: AbortSignal;
  }) => Promise<boolean | null> | boolean | null;
  probeHost?: (hostId: string, signal?: AbortSignal) => Promise<void>;
  staleThreadTimeoutMs?: number;
  onPipelineSettled?: (input: {
    pipeline: HandoffPipelineRecord;
    stageThreads: readonly HandoffStageThreadRecord[];
    deliveryReceipt?: GitDeliveryReceipt | null;
    forms?: ReadonlyMap<string, StageResult>;
  }) => Promise<unknown> | unknown;
  getSettings?: () => Promise<HandoffDriverSettings> | HandoffDriverSettings;
  nowFn?: () => number;
  logger?: StructuredLogger;
}

export interface HandoffDriverService {
  startPipeline(input: HandoffStartPipelineCallInput): Promise<HandoffStartPipelineOutput>;
  handleThreadIdle(input: { threadId: string; lastAssistantText: string | null }): Promise<void>;
  /** Takes the form of a stage agent, or says what to correct while the agent still works. */
  submitStageResult(threadId: string, form: unknown): StageResultOutput;
  handleThreadFailed(input: { threadId: string; error: string | null }): Promise<void>;
  handleThreadArchived(input: { threadId: string }): Promise<void>;
  handleParentThreadDeleted(input: { threadId: string }): Promise<{ cleanedPipelines: number }>;
  getStatus(input: HandoffGetStatusCallInput): HandoffGetStatusOutput;
  listPipelines(input?: HandoffListPipelinesCallInput): HandoffListPipelinesOutput;
  /** The notes reviewers left in the last `limit` finished runs. */
  listRunNotes(input: { projectId?: string; limit: number }): RunNote[];
  pauseOrResume(input: HandoffPauseOrResumeCallInput): Promise<HandoffPauseOrResumeOutput>;
  continuePipeline(input: { runId: string }): Promise<HandoffPauseOrResumeOutput>;
  "continue"(input: { runId: string }): Promise<HandoffPauseOrResumeOutput>;
  getSidebarThreadStatuses(input: HandoffSidebarThreadStatusesCallInput): HandoffSidebarThreadStatusesOutput;
  reconcileRunningPipelines(signal?: AbortSignal): Promise<{ checkedPipelines: number; reconciledThreads: number }>;
}
