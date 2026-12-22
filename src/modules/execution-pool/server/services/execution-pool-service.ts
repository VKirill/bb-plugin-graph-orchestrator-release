import {
  execDispatchNodeInputSchema,
  execGetPoolStatusInputSchema,
  execHeartbeatInputSchema,
  execReportArtifactConsumptionInputSchema,
  execResolveSpecDeltaInputSchema,
  execSpawnRoleThreadInputSchema,
  execSubmitSpecDeltaInputSchema,
  execTaintContainmentInputSchema,
  execWatchdogTickInputSchema,
  type ExecDispatchNodeCallInput,
  type ExecDispatchNodeOutput,
  type ExecGetPoolStatusCallInput,
  type ExecGetPoolStatusOutput,
  type ExecHeartbeatCallInput,
  type ExecHeartbeatOutput,
  type ExecReportArtifactConsumptionCallInput,
  type ExecReportArtifactConsumptionOutput,
  type ExecResolveSpecDeltaCallInput,
  type ExecResolveSpecDeltaOutput,
  type ExecSpawnRoleThreadCallInput,
  type ExecSpawnRoleThreadOutput,
  type ExecSubmitSpecDeltaCallInput,
  type ExecSubmitSpecDeltaOutput,
  type ExecTaintContainmentCallInput,
  type ExecTaintContainmentOutput,
  type ExecWatchdogTickCallInput,
  type ExecWatchdogTickOutput,
  type ProbeWorkerProcessHostCallInput,
  type ProbeWorkerProcessHostOutput,
  type PoolSchedulerLimits,
  type ProviderQuarantineRecord,
  type RunZeroLeakWorkerHostCallInput,
  type RunZeroLeakWorkerHostOutput,
} from "@/src/contracts/execution-schemas";
import { isTrustedOperatorCaller, type VkCallerInfo } from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import {
  canResolveSpecDelta,
  computeAirlockSelectiveContainment,
  evaluateDispatchEligibility,
  evaluateWatchdogTick,
  resolvePoolSchedulerLimits,
  selectAsymmetricUcbProvider,
  validateSpecDeltaProposal,
} from "@/src/modules/execution-pool";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type {
  ExecutionHostCallOptions,
  ExecutionHostCaller,
} from "../repositories/execution-host-client-repo";
import {
  WorkerSeatsExhaustedError,
  type ExecutionPoolSqliteRepo,
} from "../repositories/execution-pool-sqlite-repo";

export interface ResolvedRoleModelBinding {
  providerId: string;
  model: string;
  reasoningLevel?: string;
  serviceTier?: string;
}

export interface ExecutionPoolServiceDeps {
  sqliteRepo: ExecutionPoolSqliteRepo;
  hostCaller: ExecutionHostCaller;
  coreBridgeService: CoreBridgeService;
  resolveRoleModelBinding?: (roleKey: string) => Promise<ResolvedRoleModelBinding | null>;
  nowFn?: () => number;
  defaultLimits?: Partial<PoolSchedulerLimits>;
  logger?: StructuredLogger;
}

export interface ExecutionPoolService {
  dispatchNode(input: ExecDispatchNodeCallInput): ExecDispatchNodeOutput;
  heartbeatOrComplete(input: ExecHeartbeatCallInput): ExecHeartbeatOutput;
  runWatchdogTick(input: ExecWatchdogTickCallInput): ExecWatchdogTickOutput;
  reportArtifactConsumption(
    input: ExecReportArtifactConsumptionCallInput,
  ): ExecReportArtifactConsumptionOutput;
  runAirlockTaintContainment(input: ExecTaintContainmentCallInput): ExecTaintContainmentOutput;
  submitSpecDelta(input: ExecSubmitSpecDeltaCallInput): ExecSubmitSpecDeltaOutput;
  resolveSpecDelta(
    input: ExecResolveSpecDeltaCallInput,
    options?: { caller?: VkCallerInfo },
  ): ExecResolveSpecDeltaOutput;
  getPoolStatus(input: ExecGetPoolStatusCallInput): ExecGetPoolStatusOutput;
  spawnRoleThread(input: ExecSpawnRoleThreadCallInput): Promise<ExecSpawnRoleThreadOutput>;
  runZeroLeakWorker(
    input: RunZeroLeakWorkerHostCallInput,
    callOptions: ExecutionHostCallOptions,
  ): Promise<RunZeroLeakWorkerHostOutput>;
  probeWorkerProcess(
    input: ProbeWorkerProcessHostCallInput,
    callOptions: ExecutionHostCallOptions,
  ): Promise<ProbeWorkerProcessHostOutput>;
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function isActivelyQuarantined(provider: ProviderQuarantineRecord, nowMs: number): boolean {
  return provider.state === "quarantined" &&
    provider.quarantinedUntil !== null &&
    provider.quarantinedUntil > nowMs;
}

function isTerminalForRealtime(status: string): boolean {
  return status === "completed" ||
    status === "failed" ||
    status === "moot" ||
    status === "quarantined_taint" ||
    status === "stalled" ||
    status === "failover";
}

export function createExecutionPoolService(deps: ExecutionPoolServiceDeps): ExecutionPoolService {
  const logger = deps.logger ?? createLogger("ExecutionPoolService");
  const sqliteRepo = deps.sqliteRepo;
  const hostCaller = deps.hostCaller;
  const coreBridgeService = deps.coreBridgeService;
  const nowFn = deps.nowFn ?? (() => Date.now());
  const serverLimits = resolvePoolSchedulerLimits(deps.defaultLimits);

  function dispatchNode(input: ExecDispatchNodeCallInput): ExecDispatchNodeOutput {
    const parsed = execDispatchNodeInputSchema.parse(input);
    const now = nowFn();
    if (!sqliteRepo.runExists(parsed.runId)) {
      return {
        ok: false,
        reasonCode: "run_not_found",
        attempt: null,
        selectedProviderGroup: null,
        promotedProbingGroups: [],
      };
    }

    const limits = serverLimits;
    const snapshot = sqliteRepo.getPoolSnapshot(parsed.runId, limits);
    const compiledWave = sqliteRepo.getCompiledWaveContext(parsed.runId, parsed.waveIndex, parsed.nodeId);
    if (compiledWave.hasCompiledDag && (!compiledWave.waveExists || !compiledWave.nodeExists)) {
      return {
        ok: false,
        reasonCode: "node_not_in_compiled_dag",
        attempt: null,
        selectedProviderGroup: null,
        promotedProbingGroups: [],
      };
    }

    const wavePilotState = sqliteRepo.getWavePilotState(parsed.runId, parsed.waveIndex);
    let pilotNodeId: string | null;
    let effectiveIsPilot: boolean;
    if (compiledWave.hasCompiledDag) {
      pilotNodeId = compiledWave.pilotNodeId;
      effectiveIsPilot = compiledWave.pilotNodeId === parsed.nodeId;
    } else {
      pilotNodeId = wavePilotState.pilotNodeId;
      if (pilotNodeId !== null && parsed.isPilot && pilotNodeId !== parsed.nodeId) {
        return {
          ok: false,
          reasonCode: "pilot_already_assigned",
          attempt: null,
          selectedProviderGroup: null,
          promotedProbingGroups: [],
        };
      }
      effectiveIsPilot = pilotNodeId === parsed.nodeId || (pilotNodeId === null && parsed.isPilot);
    }
    const pilotClosed = wavePilotState.pilotClosed;
    const isTainted = sqliteRepo.listTaintedNodeIds(parsed.runId).includes(parsed.nodeId);
    const hasActiveAttemptOnNode = snapshot.attempts.some(attempt =>
      attempt.nodeId === parsed.nodeId && (attempt.status === "queued" || attempt.status === "running"));
    const effectiveActiveWorkerSeats = snapshot.activeSeats - (hasActiveAttemptOnNode ? 1 : 0);
    const eligibility = evaluateDispatchEligibility({
      nodeId: parsed.nodeId,
      waveIndex: parsed.waveIndex,
      pilotNodeId,
      pilotClosed,
      isPilot: effectiveIsPilot,
      isTainted,
      activeWorkerSeats: effectiveActiveWorkerSeats,
      activeReviewSlots: snapshot.activeReviewSlots,
      limits,
    });
    if (!eligibility.allowed) {
      return {
        ok: false,
        reasonCode: eligibility.reasonCode,
        attempt: null,
        selectedProviderGroup: null,
        promotedProbingGroups: [],
      };
    }

    const promotedProbingGroups = sqliteRepo.promoteExpiredQuarantines(now);
    const candidateList = parsed.candidateProviders ?? (parsed.providerGroup === undefined ? [] : [parsed.providerGroup]);
    if (candidateList.length > 0) {
      sqliteRepo.ensureProviders(candidateList, now);
    }
    const allProviders = sqliteRepo.listProviders();
    const candidateRecords = parsed.candidateProviders === undefined
      ? allProviders
      : allProviders.filter(provider => parsed.candidateProviders?.includes(provider.providerGroup) === true);

    let selectedProviderGroup: string | null;
    if (parsed.providerGroup !== undefined) {
      const explicitProvider = candidateRecords.find(provider => provider.providerGroup === parsed.providerGroup) ??
        allProviders.find(provider => provider.providerGroup === parsed.providerGroup);
      if (explicitProvider !== undefined && isActivelyQuarantined(explicitProvider, now)) {
        return {
          ok: false,
          reasonCode: "provider_quarantined",
          attempt: null,
          selectedProviderGroup: null,
          promotedProbingGroups,
        };
      }
      selectedProviderGroup = parsed.providerGroup;
    } else {
      selectedProviderGroup = selectAsymmetricUcbProvider({
        candidates: candidateRecords,
        nowMs: now,
      }).selectedProviderGroup;
    }

    if (selectedProviderGroup === null) {
      return {
        ok: false,
        reasonCode: parsed.providerGroup === undefined ? "no_healthy_provider" : "provider_quarantined",
        attempt: null,
        selectedProviderGroup: null,
        promotedProbingGroups,
      };
    }

    let attempt: ReturnType<ExecutionPoolSqliteRepo["createAttempt"]>;
    try {
      attempt = sqliteRepo.createAttempt({
        runId: parsed.runId,
        nodeId: parsed.nodeId,
        waveIndex: parsed.waveIndex,
        isPilot: effectiveIsPilot,
        providerGroup: selectedProviderGroup,
        modelId: parsed.modelId,
        worktreePath: parsed.worktreePath,
        branchName: parsed.branchName,
        baseSha: parsed.baseSha,
        maxActiveSeats: limits.maxConcurrentWorkers,
        nowMs: now,
      });
    } catch (error) {
      if (error instanceof WorkerSeatsExhaustedError) {
        return {
          ok: false,
          reasonCode: "worker_seats_exhausted",
          attempt: null,
          selectedProviderGroup: null,
          promotedProbingGroups,
        };
      }
      throw error;
    }
    coreBridgeService.publishRealtime("graph-orchestrator", {
      type: "exec.attempt.dispatched",
      runId: parsed.runId,
      attemptId: attempt.attemptId,
      nodeId: attempt.nodeId,
      providerGroup: attempt.providerGroup,
      isPilot: attempt.isPilot,
    });
    logger.info("dispatchNode", "Execution node dispatched", {
      runId: parsed.runId,
      nodeId: parsed.nodeId,
      attemptId: attempt.attemptId,
      providerGroup: selectedProviderGroup,
    });
    return {
      ok: true,
      reasonCode: "dispatched",
      attempt,
      selectedProviderGroup,
      promotedProbingGroups,
    };
  }

  function heartbeatOrComplete(input: ExecHeartbeatCallInput): ExecHeartbeatOutput {
    const parsed = execHeartbeatInputSchema.parse(input);
    const now = nowFn();
    const result = sqliteRepo.updateAttemptWithFencingToken({
      attemptId: parsed.attemptId,
      fencingToken: parsed.fencingToken,
      ...(parsed.nextStatus === undefined ? {} : { nextStatus: parsed.nextStatus }),
      heartbeatAt: now,
      ...(parsed.terminationReason === undefined ? {} : { terminationReason: parsed.terminationReason }),
    });
    if (!result.ok) {
      return { ok: false, reasonCode: result.reason, attempt: result.attempt };
    }
    if (parsed.nextStatus !== undefined && isTerminalForRealtime(parsed.nextStatus)) {
      coreBridgeService.publishRealtime("graph-orchestrator", {
        type: "exec.attempt.updated",
        runId: result.attempt.runId,
        attemptId: result.attempt.attemptId,
        nodeId: result.attempt.nodeId,
        providerGroup: result.attempt.providerGroup,
        status: result.attempt.status,
      });
    }
    return {
      ok: true,
      reasonCode: parsed.nextStatus === undefined ? "heartbeat_renewed" : "status_updated",
      attempt: result.attempt,
    };
  }

  function runWatchdogTick(input: ExecWatchdogTickCallInput): ExecWatchdogTickOutput {
    const parsed = execWatchdogTickInputSchema.parse(input);
    const now = nowFn();
    const limits = serverLimits;
    const attempts = sqliteRepo.listAttempts(parsed.runId);
    const providers = sqliteRepo.listProviders();
    const evaluation = evaluateWatchdogTick({
      attempts,
      providers,
      nowMs: now,
      limits,
      ...(parsed.reportedFailures === undefined ? {} : { reportedFailures: parsed.reportedFailures }),
    });

    const promotedFromDb = sqliteRepo.applyWatchdogTickAtomically({
      nowMs: now,
      actions: evaluation.actions,
    });

    if (evaluation.quarantinedProviders.length > 0) {
      coreBridgeService.publishRealtime("graph-orchestrator", {
        type: "exec.watchdog.quarantined",
        runId: parsed.runId,
        quarantinedProviders: evaluation.quarantinedProviders,
        actions: evaluation.actions.filter(action => action.action === "quarantine_and_failover"),
      });
    }
    logger.info("runWatchdogTick", "Execution watchdog tick evaluated", {
      runId: parsed.runId,
      evaluatedCount: evaluation.actions.length,
      quarantinedCount: evaluation.quarantinedProviders.length,
    });
    return {
      runId: parsed.runId,
      evaluatedCount: evaluation.actions.length,
      quarantinedProviders: evaluation.quarantinedProviders,
      promotedProbingGroups: sortedUnique([
        ...promotedFromDb,
        ...evaluation.promotedProbingGroups,
      ]),
      actions: evaluation.actions,
    };
  }

  function reportArtifactConsumption(
    input: ExecReportArtifactConsumptionCallInput,
  ): ExecReportArtifactConsumptionOutput {
    const parsed = execReportArtifactConsumptionInputSchema.parse(input);
    const edge = sqliteRepo.recordArtifactConsumption({
      runId: parsed.runId,
      consumerNodeId: parsed.consumerNodeId,
      producerNodeId: parsed.producerNodeId,
      artifactSha: parsed.artifactSha,
      nowMs: nowFn(),
    });
    return { ok: true, edge };
  }

  function runAirlockTaintContainment(input: ExecTaintContainmentCallInput): ExecTaintContainmentOutput {
    const parsed = execTaintContainmentInputSchema.parse(input);
    const now = nowFn();
    const edges = sqliteRepo.listArtifactConsumptions(parsed.runId);
    const attempts = sqliteRepo.listAttempts(parsed.runId);
    const waveNodeIds = parsed.waveNodeIds === undefined
      ? sortedUnique([...attempts.map(attempt => attempt.nodeId), parsed.alertNodeId])
      : sortedUnique([...parsed.waveNodeIds, parsed.alertNodeId]);
    const containment = computeAirlockSelectiveContainment({
      alertNodeId: parsed.alertNodeId,
      waveNodeIds,
      edges: edges.map(edge => ({
        producerNodeId: edge.producerNodeId,
        consumerNodeId: edge.consumerNodeId,
        artifactSha: edge.artifactSha,
      })),
    });
    const quarantinedAttemptIds = sqliteRepo.quarantineTaintedNodeAttempts(
      parsed.runId,
      containment.quarantinedNodeIds,
      parsed.reason ?? ("airlock_taint:" + parsed.alertNodeId),
      now,
    );
    coreBridgeService.publishRealtime("graph-orchestrator", {
      type: "exec.airlock.contained",
      runId: parsed.runId,
      alertNodeId: parsed.alertNodeId,
      quarantinedNodeIds: containment.quarantinedNodeIds,
      preservedHealthyNodeIds: containment.preservedHealthyNodeIds,
      quarantinedAttemptIds,
    });
    logger.info("runAirlockTaintContainment", "Airlock selective containment applied", {
      runId: parsed.runId,
      alertNodeId: parsed.alertNodeId,
      quarantinedNodeCount: containment.quarantinedNodeIds.length,
      quarantinedAttemptCount: quarantinedAttemptIds.length,
    });
    return { ok: true, containment, quarantinedAttemptIds };
  }

  function submitSpecDelta(input: ExecSubmitSpecDeltaCallInput): ExecSubmitSpecDeltaOutput {
    const parsed = execSubmitSpecDeltaInputSchema.parse(input);
    const sourceAttempt = sqliteRepo.getAttempt(parsed.sourceAttemptId);
    if (
      sourceAttempt === null ||
      sourceAttempt.runId !== parsed.runId ||
      sourceAttempt.nodeId !== parsed.nodeId
    ) {
      return {
        ok: false,
        errors: ["sourceAttemptId does not belong to the specified runId and nodeId."],
        proposal: null,
      };
    }
    const validation = validateSpecDeltaProposal({
      deltaKind: parsed.deltaKind,
      rationale: parsed.rationale,
      patch: parsed.patch,
    });
    if (!validation.valid) {
      return { ok: false, errors: validation.errors, proposal: null };
    }
    const proposal = sqliteRepo.insertSpecDeltaProposal({
      runId: parsed.runId,
      sourceAttemptId: parsed.sourceAttemptId,
      nodeId: parsed.nodeId,
      baseContractSha: parsed.baseContractSha,
      deltaKind: parsed.deltaKind,
      rationale: parsed.rationale,
      patch: parsed.patch,
      nowMs: nowFn(),
    });
    coreBridgeService.publishRealtime("graph-orchestrator", {
      type: "exec.spec_delta.proposed",
      runId: parsed.runId,
      proposalId: proposal.proposalId,
      nodeId: proposal.nodeId,
      deltaKind: proposal.deltaKind,
    });
    return { ok: true, errors: [], proposal };
  }

  function resolveSpecDelta(
    input: ExecResolveSpecDeltaCallInput,
    options?: { caller?: VkCallerInfo },
  ): ExecResolveSpecDeltaOutput {
    const parsed = execResolveSpecDeltaInputSchema.parse(input);
    const caller = options?.caller;
    let resolverAllowed = canResolveSpecDelta(parsed.resolverRole);
    if (caller !== undefined) {
      if (isTrustedOperatorCaller(caller)) {
        resolverAllowed = parsed.resolverRole === "pm_room" || parsed.resolverRole === "human";
      } else if (caller.role === "pm_room" || caller.role === "human") {
        resolverAllowed = caller.role === parsed.resolverRole;
      } else {
        resolverAllowed = false;
      }
    }
    if (!resolverAllowed) {
      return { ok: false, reasonCode: "resolver_role_forbidden", proposal: null };
    }
    const result = sqliteRepo.resolveSpecDeltaProposal({
      proposalId: parsed.proposalId,
      status: parsed.status,
      resolvedBy: parsed.resolvedBy,
      nowMs: nowFn(),
    });
    if (!result.ok) {
      return { ok: false, reasonCode: result.reason, proposal: result.proposal };
    }
    coreBridgeService.publishRealtime("graph-orchestrator", {
      type: "exec.spec_delta.resolved",
      runId: result.proposal.runId,
      proposalId: result.proposal.proposalId,
      nodeId: result.proposal.nodeId,
      status: result.proposal.status,
      resolvedBy: result.proposal.resolvedBy,
    });
    return { ok: true, reasonCode: "resolved", proposal: result.proposal };
  }

  function getPoolStatus(input: ExecGetPoolStatusCallInput): ExecGetPoolStatusOutput {
    const parsed = execGetPoolStatusInputSchema.parse(input);
    return sqliteRepo.getPoolSnapshot(parsed.runId, serverLimits);
  }

  async function spawnRoleThread(input: ExecSpawnRoleThreadCallInput): Promise<ExecSpawnRoleThreadOutput> {
    const parsed = execSpawnRoleThreadInputSchema.parse(input);
    const modelRole = parsed.modelRole ?? parsed.role;
    const configuredBinding =
      deps.resolveRoleModelBinding === undefined
        ? null
        : await deps.resolveRoleModelBinding(modelRole).catch(() => null);
    const providerId = parsed.providerId ?? configuredBinding?.providerId;
    const model = parsed.model ?? configuredBinding?.model;
    const reasoningLevel = parsed.reasoningLevel ?? configuredBinding?.reasoningLevel;
    const serviceTier = parsed.serviceTier ?? configuredBinding?.serviceTier;
    const extraMetadata: Record<string, unknown> = {
      modelRole,
      ...(parsed.runId !== undefined ? { runId: parsed.runId } : {}),
      ...(parsed.nodeId !== undefined ? { nodeId: parsed.nodeId } : {}),
      ...(parsed.stage !== undefined ? { stage: parsed.stage } : {}),
      ...(parsed.parentThreadId !== undefined ? { parentThreadId: parsed.parentThreadId } : {}),
      ...(providerId !== undefined ? { providerId } : {}),
      ...(model !== undefined ? { model } : {}),
    };
    const outcome = await coreBridgeService.spawnRoleThread({
      projectId: parsed.projectId,
      ...(parsed.environmentId !== undefined ? { environmentId: parsed.environmentId } : {}),
      ...(parsed.parentThreadId !== undefined ? { parentThreadId: parsed.parentThreadId } : {}),
      role: parsed.role,
      threadKey: parsed.threadKey,
      title: parsed.title,
      prompt: parsed.prompt,
      ...(providerId !== undefined ? { providerId } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(reasoningLevel !== undefined ? { reasoningLevel } : {}),
      ...(serviceTier !== undefined ? { serviceTier } : {}),
      ...(parsed.access !== undefined ? { access: parsed.access } : {}),
      extraMetadata,
    });
    coreBridgeService.publishRealtime("graph-orchestrator", {
      type: "exec.role_thread.spawned",
      role: parsed.role,
      modelRole,
      threadKey: parsed.threadKey,
      threadId: outcome.threadId,
      reused: outcome.reused,
      ...(providerId !== undefined ? { providerId } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(parsed.runId !== undefined ? { runId: parsed.runId } : {}),
      ...(parsed.nodeId !== undefined ? { nodeId: parsed.nodeId } : {}),
    });
    return {
      ok: true,
      threadId: outcome.threadId,
      reused: outcome.reused,
      role: parsed.role,
      modelRole,
      ...(providerId !== undefined ? { providerId } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(reasoningLevel !== undefined ? { reasoningLevel } : {}),
      policyEnforcement: outcome.policyEnforcement,
      via: outcome.via,
    };
  }

  return {
    dispatchNode,
    heartbeatOrComplete,
    runWatchdogTick,
    reportArtifactConsumption,
    runAirlockTaintContainment,
    submitSpecDelta,
    resolveSpecDelta,
    getPoolStatus,
    spawnRoleThread,
    runZeroLeakWorker(input, callOptions) {
      return hostCaller.runZeroLeakWorker(input, callOptions);
    },
    probeWorkerProcess(input, callOptions) {
      return hostCaller.probeWorkerProcess(input, callOptions);
    },
  };
}
