export {
  AIRLOCK_TAINT_PRODUCER_SENTINEL,
  EXECUTION_POOL_MIGRATION_STATEMENTS,
  WorkerSeatsExhaustedError,
  createExecutionPoolSqliteRepo,
  type ApplyWatchdogTickAtomicallyInput,
  type CompiledWaveContext,
  type CreateExecutionAttemptInput,
  type ExecutionPoolSqliteRepo,
  type ExecutionPoolSqliteRepoOptions,
  type InsertSpecDeltaProposalInput,
  type QuarantineProviderAndFailoverInput,
  type QuarantineProviderAndFailoverResult,
  type RecordArtifactConsumptionInput,
  type ResolveSpecDeltaProposalInput,
  type ResolveSpecDeltaProposalResult,
  type UpdateAttemptWithFencingTokenInput,
  type UpdateAttemptWithFencingTokenResult,
  type WavePilotState,
} from "./repositories/execution-pool-sqlite-repo";
export {
  createExecutionHostCaller,
  createExecutionHostClientRepo,
  type ExecutionHostCallOptions,
  type ExecutionHostCaller,
  type ExecutionHostClientRepoOptions,
} from "./repositories/execution-host-client-repo";
export { createGeminiDecisionsRepo, type GeminiDecisionsRepo } from "./repositories/gemini-decisions-repo";
export {
  createShadowDecisionsSqliteRepo,
  SHADOW_DECISIONS_MIGRATION_STATEMENTS,
  type ShadowDecisionsSqliteRepo,
} from "./repositories/shadow-decisions-sqlite-repo";
export { createShadowDecisionsService, type ShadowDecisionsService } from "./services/shadow-decisions-service";
export {
  createExecutionPoolService,
  type ExecutionPoolService,
  type ExecutionPoolServiceDeps,
} from "./services/execution-pool-service";
export {
  createGitDeliveryService,
  type DeliverPipelineInput,
  type GitDeliveryService,
  type GitDeliveryServiceDeps,
} from "./services/git-delivery-service";
export {
  createRunWorkspaceService,
  type PreparedRunWorkspace,
  type PrepareRunWorkspaceInput,
  type ReleaseFinishedRunWorkspacesResult,
  type RunWorkspaceService,
  type RunWorkspaceServiceDeps,
} from "./services/run-workspace-service";
export {
  createLearningLoopService,
  type LearningLoopDistillerPort,
  type LearningLoopMemoryPort,
  type LearningLoopPmHostPort,
  type LearningLoopService,
  type LearningLoopServiceDeps,
  type RecordRunLearningInput,
  type RecordRunLearningResult,
} from "./services/learning-loop-service";
export {
  createExecutionRpcHandlers,
  type ExecutionRpcHandlers,
  type ExecutionRpcHandlersDeps,
} from "./handlers/execution-rpc";
export {
  EXECUTION_POOL_TOOL_NAMES,
  registerExecutionTools,
  type ExecutionPoolToolName,
  type ExecutionToolsDeps,
} from "./handlers/execution-tools";
export {
  HANDOFF_MIGRATION_STATEMENTS,
  HANDOFF_NOTICE_OUTBOX_MIGRATION_STATEMENTS,
  HANDOFF_PENDING_SPAWN_MIGRATION_STATEMENTS,
  HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
  HANDOFF_DROPPED_CHATS_MIGRATION_STATEMENTS,
  HANDOFF_STAGE_RESULT_MIGRATION_STATEMENTS,
  HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
  createHandoffSqliteRepo,
  type CompleteHandoffStageThreadInput,
  type CreateHandoffPipelineInput,
  type HandoffNoticeOutboxRecord,
  type HandoffSpawnRecoveryState,
  type HandoffSqliteRepo,
  type HandoffSqliteRepoOptions,
  type InsertHandoffStageThreadInput,
  type ListHandoffPipelinesInput,
  type RecordHandoffNoticeOutboxAttemptInput,
  type RecordHandoffSpawnRecoveryFailureInput,
  type UpdateHandoffPipelineStateInput,
  type UpsertHandoffNoticeOutboxInput,
} from "./repositories/handoff-sqlite-repo";
export {
  HANDOFF_V160_MIGRATION_STATEMENTS,
  createAutonomyLedgerSqliteRepo,
  type AutonomyLedgerSqliteRepo,
  type AutonomyLedgerSqliteRepoOptions,
  type FindingDecisionRecord,
  type FrictionLogRecord,
} from "./repositories/autonomy-ledger-sqlite-repo";
export {
  boundedPrompt,
  createHandoffDriverService,
  hostCheckIsDue,
  type HandoffDriverService,
  type HandoffDriverServiceDeps,
  type HandoffDriverSettings,
  type HandoffStage0CheckInput,
  type HandoffStage0CheckResult,
} from "./services/handoff-driver-service";
export {
  createHandoffRpcHandlers,
  handoffRpcContract,
  handoffRpcEndpoints,
  type HandoffRpcContract,
  type HandoffRpcHandlers,
  type HandoffRpcHandlersDeps,
} from "./handlers/handoff-rpc";
export {
  HANDOFF_TOOL_NAMES,
  registerHandoffTools,
  type HandoffToolName,
  type HandoffToolsDeps,
} from "./handlers/handoff-tools";
export {
  registerHandoffCli,
  type HandoffCliDeps,
} from "./handlers/handoff-cli";
