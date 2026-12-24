/** What the driver needs from outside and what it offers. */
import type {
  HandoffGetStatusCallInput,
  HandoffGetStatusOutput,
  HandoffListPipelinesCallInput,
  HandoffListPipelinesOutput,
  HandoffPauseOrResumeCallInput,
  HandoffPauseOrResumeOutput,
  HandoffPipelineRecord,
  HandoffReleaseInput,
  HandoffSetAside,
  HandoffSidebarThreadStatusesCallInput,
  HandoffSidebarThreadStatusesOutput,
  HandoffStageThreadRecord,
  HandoffStartPipelineCallInput,
  HandoffStartPipelineOutput,
} from "@/src/contracts/handoff-schemas";
import type { LivePageAnswer, ReviewChange, RunPullRequest, RunRevert } from "@/src/contracts/run-workspace-schemas";
import type { SectionOrProject, SectionPlace } from "@/src/contracts/section-schemas";
import type { StageResult, StageResultOutput } from "@/src/contracts/stage-result-schemas";
import type { CoreBridgeService, ThreadTokenUsageSummary } from "@/src/modules/core-bridge/server";
import type { AiSlopAnalysisResult, GitDeliveryReceipt } from "@/src/modules/execution-pool";
import type { RoleModel } from "@/src/shared/model-maker";
import type { StructuredLogger } from "@/src/shared/logger";
import type { RunNote } from "../../../models/run-notes";
import type { AutonomyLedgerSqliteRepo } from "../../repositories/autonomy-ledger-sqlite-repo";
import type { HandoffSqliteRepo } from "../../repositories/handoff-sqlite-repo";
import type { ProjectContext } from "../project-context-service";
import type { ExecutionPoolService } from "../execution-pool-service";
import type { CommittedCheck } from "../git-delivery-service";
import type { ReleaseOutcome } from "../release-service";
import type { ShadowDecisionsService } from "../shadow-decisions-service";
import type { PlaceInPlan, ReadingCopy, PreparedRunWorkspace, PrepareRunWorkspaceInput, RestoredFiles } from "../run-workspace-service";

export interface HandoffDriverSettings {
  maxParallelWorkers?: number;
  defaultQualityLoopMode?: HandoffPipelineRecord["qualityLoopMode"];
  autoEscalateFailures?: number;
  coderFixAttempts?: number;
  fixerEscalationAttempts?: number;
  parentChatNotifications?: "errors-and-human" | "all" | "off";
  parallelResearchEnabled?: boolean;
  /** Always said: a list that was forgotten would look like a project without costly places. */
  slopFreeZones: readonly string[];
  allowGreenAutoAdvance?: boolean;
}

export interface HandoffStage0CheckInput {
  pipeline: HandoffPipelineRecord;
  stageKey: string;
  waveIndex: number;
  round: number;
  /** The checks run on what delivery has committed: the last look, at everything, and nobody reads a patch. */
  committed?: boolean;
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

export interface FastCoderSelfCheckResult {
  ok: boolean;
  tree: string | null;
  /** Snapshot state after the check; differs from `tree` when workspace files changed during await. */
  afterTree?: string | null;
  blockers: string[];
  summary?: string;
}

export interface HandoffDriverServiceDeps {
  handoffRepo: HandoffSqliteRepo;
  executionPoolService: Pick<ExecutionPoolService, "spawnRoleThread">;
  coreBridgeService: Pick<CoreBridgeService, "notifyThread" | "publishRealtime"> &
    Partial<Pick<CoreBridgeService, "resolveThreadWorkspace" | "inspectThreadCompletion" | "resolveEnvironmentWorkspace" | "locateProjectFolder" | "continueThread">>;
  /** Asks a machine for the sections of folders. A folder that is not there has none; a silent machine throws. */
  locateSections?: (hostId: string, folders: readonly string[]) => Promise<readonly (SectionPlace | null)[]>;
  /** The model the owner chose for a role, or null when the choice is left to BB. */
  resolveRoleModel?: (modelRole: string, section: SectionOrProject) => Promise<RoleModel | null>;
  runStage0Check?: (input: HandoffStage0CheckInput) => Promise<HandoffStage0CheckResult> | HandoffStage0CheckResult;
  resolveProjectContext?: (pipeline: HandoffPipelineRecord) => Promise<ProjectContext>;
  /** Left out, the texts are judged by the rules of the plugin itself. */
  runContentAiDetect?: (text: string) => Promise<AiSlopAnalysisResult>;
  /** Decides where a run works and creates its own working copy, before the run is stored. */
  /** Told of every change of a run, after it is stored. */
  onRunChanged?: (runId: string) => void;
  prepareRunWorkspace?: (input: PrepareRunWorkspaceInput) => Promise<PreparedRunWorkspace>;
  deliverAndCleanup?: (input: {
    pipeline: HandoffPipelineRecord;
    stageThreads: readonly HandoffStageThreadRecord[];
    passport?: { path: string; text: string } | null;
    checkCommitted?: () => Promise<CommittedCheck>;
    onPullRequest: (pullRequest: RunPullRequest) => void;
    onDelivered: () => void;
  }) => Promise<GitDeliveryReceipt>;
  releaseRunWorkspace?: (pipeline: HandoffPipelineRecord) => Promise<unknown>;
  /** Puts the reviewed pull request of a finished run into the main branch. */
  releasePullRequest?: (pipeline: HandoffPipelineRecord, pullRequest: RunPullRequest) => Promise<ReleaseOutcome>;
  /** Stores the plan where the stages that judge it can read it in full; throws when that did not work. */
  writePlan?: (pipeline: HandoffPipelineRecord) => Promise<void>;
  /** Takes the files of tasks that left the run out of its copy; throws when that did not work. */
  takeOutTaskFiles?: (pipeline: HandoffPipelineRecord, entry: HandoffSetAside) => Promise<{ branchName: string; files: string[] }>;
  /** Puts the run's own copy back to the checked files; throws when that did not work. */
  restoreReviewedFiles?: (pipeline: HandoffPipelineRecord, tree: string) => Promise<RestoredFiles>;
  /** Lays the files under review out in a folder of their own, or null when the reviewers read in the run's copy. */
  openReadingCopy?: (pipeline: HandoffPipelineRecord) => Promise<ReadingCopy | null>;
  /** Names the files of the copy that differ from the checked ones and leaves them alone. */
  findUncheckedFiles?: (pipeline: HandoffPipelineRecord, tree: string) => Promise<string[]>;
  /** Opens a page of the running product from the machine of the project. */
  readLivePage?: (page: { url: string; expect: string }, hostId: string) => Promise<LivePageAnswer>;
  /** What a delivered run left wrong in AGENTS.md, as one sentence for the owner's chat. */
  checkProjectRules?: (pipeline: HandoffPipelineRecord, commit: string) => Promise<string | null>;
  /** The chat a run stands under in the list of BB when it has none of its own: that of its big plan. Told there is only what comes after the end of the run. */
  chatOfPlan?: (pipeline: HandoffPipelineRecord) => string | null;
  /** The big plan of this run is paused. The run hears of it later when it is in the middle of a step. */
  isPlanPaused?: (pipeline: HandoffPipelineRecord) => boolean;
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
  /** How long a result on its way is waited for before the agent is asked for it again. */
  missingStatusGraceMs?: number;
  /** Quick checks of a coder's copy while the coder can still repair. `ok` also when nothing could be told. */
  runFastCoderSelfCheck?: (input: { pipeline: HandoffPipelineRecord; record: HandoffStageThreadRecord }) =>
    Promise<FastCoderSelfCheckResult>;
  onPipelineSettled?: (input: {
    pipeline: HandoffPipelineRecord;
    stageThreads: readonly HandoffStageThreadRecord[];
    deliveryReceipt?: GitDeliveryReceipt | null;
    forms?: ReadonlyMap<string, StageResult>;
  }) => Promise<unknown> | unknown;
  getSettings?: (section: SectionOrProject) => Promise<HandoffDriverSettings> | HandoffDriverSettings;
  nowFn?: () => number;
  logger?: StructuredLogger;
}

/**
 * What the plugin itself has to hand over. A part that is optional for a test is easily written and never connected: the
 * check after a delivery and the memory of accepted findings were. Here a missing one does not compile.
 */
export type ConnectedHandoffDriverDeps = Required<Omit<HandoffDriverServiceDeps, "logger" | "nowFn" | "staleThreadTimeoutMs" | "missingStatusGraceMs" | "runContentAiDetect">> &
  Pick<HandoffDriverServiceDeps, "nowFn">;

/** A chat that has ended or broken off. */
export interface ThreadEnd {
  threadId: string;
  /** For whoever looked at the chat a while ago: the work it did then. A chat may have been given other work since. */
  stageKey?: string;
}

export interface HandoffDriverService {
  /** `ofPlan` is for the conductor of big plans; no agent and no screen can name it. */
  startPipeline(input: HandoffStartPipelineCallInput, ofPlan?: PlaceInPlan): Promise<HandoffStartPipelineOutput>;
  /** A start is preparing the working copy; the run is not stored yet. */
  isStarting(runId: string): boolean;
  handleThreadIdle(input: ThreadEnd & { lastAssistantText: string | null; tokenUsage?: ThreadTokenUsageSummary }): Promise<void>;
  /** Takes the form of a stage agent, or says what to correct while the agent still works. */
  submitStageResult(threadId: string, form: unknown): StageResultOutput;
  /** The same, after the quick checks of a coder that says it has finished. */
  submitStageResultAsync(threadId: string, form: unknown): Promise<StageResultOutput>;
  handleThreadFailed(input: ThreadEnd & { error: string | null }): Promise<void>;
  handleThreadArchived(input: ThreadEnd): Promise<void>;
  handleParentThreadDeleted(input: { threadId: string }): Promise<{ cleanedPipelines: number }>;
  getStatus(input: HandoffGetStatusCallInput): HandoffGetStatusOutput;
  listPipelines(input?: HandoffListPipelinesCallInput): HandoffListPipelinesOutput;
  /** Every run of a project that claims a step of its plan, however old. */
  listClaims(projectId: string): HandoffListPipelinesOutput;
  /** The notes reviewers left in the last `limit` finished runs. */
  listRunNotes(input: { projectId?: string; limit: number }): RunNote[];
  pauseOrResume(input: HandoffPauseOrResumeCallInput): Promise<HandoffPauseOrResumeOutput>;
  continuePipeline(input: { runId: string }): Promise<HandoffPauseOrResumeOutput>;
  /** Only for the screen of the owner: whoever offers this to an agent takes the decision away from the owner. */
  releaseRun(input: HandoffReleaseInput): Promise<HandoffPauseOrResumeOutput>;
  "continue"(input: { runId: string }): Promise<HandoffPauseOrResumeOutput>;
  getSidebarThreadStatuses(input: HandoffSidebarThreadStatusesCallInput): HandoffSidebarThreadStatusesOutput;
  reconcileRunningPipelines(signal?: AbortSignal): Promise<{ checkedPipelines: number; reconciledThreads: number }>;
}
