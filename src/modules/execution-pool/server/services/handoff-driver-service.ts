/** Carries out what the planner decided. The parts are in ./handoff-driver; this file only joins them. */
import { createLogger } from "@/src/shared/logger";
import { createAgentResults } from "./handoff-driver/agent-results";
import { createAgentStart } from "./handoff-driver/agent-start";
import { createClosing } from "./handoff-driver/closing";
import type { HandoffDriverService, HandoffDriverServiceDeps } from "./handoff-driver/contract";
import { createDelivery } from "./handoff-driver/delivery";
import { createLiveChecks } from "./handoff-driver/live-checks";
import { createHostChecks } from "./handoff-driver/host-checks";
import { createHostConnection } from "./handoff-driver/host-connection";
import { createMachineWaits } from "./handoff-driver/machine-waits";
import { createOwedWork } from "./handoff-driver/owed-work";
import { createParentNotices } from "./handoff-driver/parent-notices";
import type { DriverBase, DriverParts } from "./handoff-driver/parts";
import { createPlannerActions } from "./handoff-driver/planner-actions";
import { createReconcile } from "./handoff-driver/reconcile";
import { createRelease } from "./handoff-driver/release";
import { createRunQueries } from "./handoff-driver/run-queries";
import { createRunQueue } from "./handoff-driver/run-queue";
import { createRunStart } from "./handoff-driver/run-start";

export type {
  HandoffDriverService,
  ConnectedHandoffDriverDeps,
  FastCoderSelfCheckResult,
  HandoffDriverServiceDeps,
  HandoffDriverSettings,
  HandoffStage0CheckInput,
  HandoffStage0CheckResult,
} from "./handoff-driver/contract";
export { boundedPrompt, hostCheckIsDue } from "./handoff-driver/shared";

export function createHandoffDriverService(deps: HandoffDriverServiceDeps): HandoffDriverService {
  const logger = deps.logger ?? createLogger("HandoffDriverService");
  const handoffRepo = deps.handoffRepo;
  const executionPoolService = deps.executionPoolService;
  const coreBridgeService = deps.coreBridgeService;
  const nowFn = deps.nowFn ?? (() => Date.now());
  const operationChains = new Map<string, Promise<void>>();
  const pendingLateResultThreadIds = new Set<string>();
  const activeSyntheticHostThreadIds = new Set<string>();
  const startingRunIds = new Set<string>();
  const askedToPause = new Set<string>();
  const base: DriverBase = {
    deps,
    logger,
    handoffRepo,
    executionPoolService,
    coreBridgeService,
    nowFn,
    operationChains,
    pendingLateResultThreadIds,
    activeSyntheticHostThreadIds,
    startingRunIds,
    askedToPause,
  };
  // The parts call each other through this object, so it has to exist before they do.
  const run = base as DriverParts;
  Object.assign(
    run,
    createHostConnection(run),
    createRunQueue(run),
    createPlannerActions(run),
    createAgentStart(run),
    createParentNotices(run),
    createHostChecks(run),
    createClosing(run),
    createDelivery(run),
    createLiveChecks(run),
    createRelease(run),
    createRunStart(run),
    createAgentResults(run),
    createRunQueries(run),
    createOwedWork(run),
    createMachineWaits(run),
    createReconcile(run),
  );

  return {
    startPipeline: run.startPipeline,
    isStarting: (runId) => startingRunIds.has(runId),
    submitStageResult: run.submitStageResult,
    submitStageResultAsync: run.submitStageResultAsync,
    handleThreadIdle: run.handleThreadIdle,
    handleThreadFailed: run.handleThreadFailed,
    handleThreadArchived: run.handleThreadArchived,
    handleParentThreadDeleted: run.handleParentThreadDeleted,
    getStatus: run.getStatus,
    listPipelines: run.listPipelines,
    listClaims: (projectId) => handoffRepo.listClaims(projectId),
    listRunNotes: run.listRunNotes,
    pauseOrResume: run.pauseOrResume,
    continuePipeline: run.continuePipeline,
    continue: run.continuePipeline,
    releaseRun: run.releaseRun,
    getSidebarThreadStatuses: run.getSidebarThreadStatuses,
    reconcileRunningPipelines: run.reconcileRunningPipelines,
  };
}
