/** Takes a request in and stores the run. */
import {
  type HandoffStartPipelineCallInput,
  type HandoffStartPipelineInput,
  handoffStartPipelineInputSchema,
  type HandoffStartPipelineOutput,
} from "@/src/contracts/handoff-schemas";
import {
  buildHandoffPreviewDirective,
  buildRoutePlan,
  cardsToWaveTasks,
  DEFAULT_RESEARCH_RAY,
  evaluateAutonomyTrackRecord,
  evaluateHandoffAutoTriage,
  explainRoutePlan,
  initialHandoffStageForRoute,
  pathsCardsRelyOn,
  RESEARCH_FANOUT_RAYS,
  riskTierOfRun,
} from "@/src/modules/execution-pool";
import type { DriverParts } from "./parts";
import {
  DEFAULT_AUTO_ESCALATE_FAILURES,
  DEFAULT_MAX_FIX_ROUNDS_BLOCKERS,
  DEFAULT_MAX_FIX_ROUNDS_ZERO_BUG,
  DEFAULT_MAX_PARALLEL_WORKERS,
  normalizeError,
  refuseCards,
} from "./shared";

/** What the other parts and the service use of this one. */
export interface RunStartPart {
  startPipeline: (input: HandoffStartPipelineCallInput) => Promise<HandoffStartPipelineOutput>;
}

export function createRunStart(run: DriverParts): RunStartPart {
  const { startingRunIds, handoffRepo, logger, coreBridgeService, deps } = run;

  async function startPipeline(input: HandoffStartPipelineCallInput): Promise<HandoffStartPipelineOutput> {
    const parsed = handoffStartPipelineInputSchema.parse(input);
    // Creating the working copy takes seconds; a repeated call must not build the same copy twice.
    if (startingRunIds.has(parsed.runId)) {
      return {
        ok: false,
        reasonCode: "start_in_progress",
        pipeline: null,
        message: "An earlier call is still starting this run. Check it with graph_orchestrator_handoff_status.",
      };
    }
    startingRunIds.add(parsed.runId);
    try {
      return await startParsedPipeline(parsed);
    } finally {
      startingRunIds.delete(parsed.runId);
    }
  }

  /** Trust in this project is read right after this, so work that was undone since the last run has to count by then. */
  async function noteReverts(projectId: string, workspacePath: string | null, hostId: string | null): Promise<void> {
    if (deps.findRevertedRuns === undefined || workspacePath === null || hostId === null) return;
    try {
      for (const { runId, ...revert } of await deps.findRevertedRuns({ workspacePath, hostId })) {
        const undone = handoffRepo.recordRevert(projectId, runId, revert);
        if (undone === null) continue;
        logger.info("startPipeline", "Work of an earlier run was undone", { runId, commit: revert.commit });
        deps.autonomyLedgerRepo?.recordRunOutcome({
          projectId: undone.projectId,
          workType: undone.workType ?? "backend",
          riskTier: riskTierOfRun(undone),
          outcome: "reverted",
        });
      }
    } catch (error) {
      logger.warn("startPipeline", "Could not look for undone work; the run starts without it", { error: normalizeError(error) });
    }
  }

  async function startParsedPipeline(parsed: HandoffStartPipelineInput): Promise<HandoffStartPipelineOutput> {
    const existing = handoffRepo.getPipelineByRunId(parsed.runId);
    if (existing !== null) {
      return {
        ok: false,
        reasonCode: "pipeline_already_exists",
        pipeline: existing,
      };
    }
    const cards = parsed.cards ?? [];
    const cardRefusal = refuseCards(parsed);
    if (cardRefusal !== null) {
      logger.info("startPipeline", "Task cards were sent back", { runId: parsed.runId, reasonCode: cardRefusal.reasonCode });
      return { ok: false, pipeline: null, ...cardRefusal };
    }
    const fromCards = cards.length > 0;
    const startTasks = fromCards ? cardsToWaveTasks(cards) : parsed.waveTasks ?? [];
    const settings = await run.resolveSettings();
    const qualityLoopMode = parsed.qualityLoopMode ?? "blockers-only";
    let resolvedEnvironmentId = parsed.environmentId ?? null;
    let resolvedWorkspaceRoot = parsed.workspaceRoot ?? null;
    let resolvedHostId = parsed.hostId ?? null;
    if (parsed.environmentId !== undefined) {
      try {
        const target = await coreBridgeService.resolveEnvironmentWorkspace?.({ environmentId: parsed.environmentId });
        if (target && (target.projectId === null || target.projectId === parsed.projectId)) {
          resolvedHostId = target.hostId ?? resolvedHostId;
          resolvedWorkspaceRoot = target.workspacePath ?? resolvedWorkspaceRoot;
        }
      } catch (error) {
        logger.warn("startPipeline", "[FIX:B4] Explicit environment lookup deferred to Stage-0", {
          environmentId: parsed.environmentId, error: normalizeError(error),
        });
      }
    } else if (
      parsed.parentThreadId !== undefined &&
      typeof coreBridgeService.resolveThreadWorkspace === "function"
    ) {
      try {
        const ws = await coreBridgeService.resolveThreadWorkspace({ threadId: parsed.parentThreadId });
        const sameProject = ws.projectId === null || ws.projectId === parsed.projectId;
        if (sameProject) {
          resolvedEnvironmentId = resolvedEnvironmentId ?? ws.environmentId;
          resolvedWorkspaceRoot = resolvedWorkspaceRoot ?? ws.workspacePath;
          resolvedHostId = resolvedHostId ?? ws.hostId;
        } else {
          logger.info("startPipeline", "Skipped inheriting parent thread workspace from a different project", {
            parentThreadId: parsed.parentThreadId,
            parentProjectId: ws.projectId,
            targetProjectId: parsed.projectId,
          });
        }
      } catch (error) {
        logger.warn("startPipeline", "Failed to resolve parent thread workspace; proceeding with explicit inputs", {
          parentThreadId: parsed.parentThreadId,
          error: normalizeError(error),
        });
      }
    }
    if (resolvedWorkspaceRoot === null || resolvedHostId === null) {
      // Nobody named the place. The project knows it; the chat may sit on another machine with a folder of the same name.
      const known = await coreBridgeService.locateProjectFolder?.({
        projectId: parsed.projectId, folder: resolvedWorkspaceRoot, hostId: resolvedHostId, environmentId: parsed.environmentId ?? null,
      }).catch((error: unknown) => {
        logger.warn("startPipeline", "The folder of the project could not be looked up", { projectId: parsed.projectId, error: normalizeError(error) });
        return null;
      });
      if (known) {
        if (resolvedWorkspaceRoot === null || resolvedWorkspaceRoot === known.workspacePath || known.environmentId === parsed.environmentId) {
          resolvedWorkspaceRoot = known.workspacePath;
          resolvedEnvironmentId = resolvedEnvironmentId ?? known.environmentId;
        }
        resolvedHostId = known.hostId;
      }
    }
    const useTwoTierFixer =
      parsed.coderFixAttempts !== undefined ||
      parsed.fixerEscalationAttempts !== undefined ||
      (parsed.maxFixRounds === undefined &&
        (settings.coderFixAttempts !== undefined || settings.fixerEscalationAttempts !== undefined));
    const resolvedCoderFixAttempts = useTwoTierFixer
      ? (parsed.coderFixAttempts ?? settings.coderFixAttempts ?? 1)
      : undefined;
    const resolvedFixerEscalationAttempts = useTwoTierFixer
      ? (parsed.fixerEscalationAttempts ?? settings.fixerEscalationAttempts ?? 1)
      : undefined;
    const resolvedMaxFixRounds =
      parsed.maxFixRounds ??
      (useTwoTierFixer
        ? Math.max(1, (resolvedCoderFixAttempts ?? 0) + (resolvedFixerEscalationAttempts ?? 0))
        : qualityLoopMode === "zero-bug-hunt"
          ? settings.maxFixRoundsZeroBug ?? DEFAULT_MAX_FIX_ROUNDS_ZERO_BUG
          : settings.maxFixRoundsBlockers ?? DEFAULT_MAX_FIX_ROUNDS_BLOCKERS);
    const triage = evaluateHandoffAutoTriage({
      requestedRouteKind: parsed.routeKind,
      requestedWorkType: parsed.workType,
      title: parsed.title,
      goal: parsed.goal,
      waveTasks: startTasks,
      fromCards,
      slopFreeZones: settings.slopFreeZones ?? [],
      ...(parsed.parallelResearchEnabled !== undefined
        ? { parallelResearchEnabled: parsed.parallelResearchEnabled }
        : {}),
      ...(settings.parallelResearchEnabled !== undefined
        ? { defaultParallelResearchEnabled: settings.parallelResearchEnabled }
        : {}),
    });
    const effectiveRouteKind = triage.effectiveRouteKind;
    const effectiveWorkType = triage.effectiveWorkType;
    const resolvedParallelResearch = triage.effectiveParallelResearch;
    if (triage.upgraded) {
      logger.info("startPipeline", "Auto-triage escalated pipeline route before start", {
        runId: parsed.runId,
        requestedRouteKind: triage.requestedRouteKind,
        effectiveRouteKind,
        requestedWorkType: triage.requestedWorkType,
        effectiveWorkType,
        sizeTier: triage.sizeTier,
        riskTier: triage.riskTier,
        reasons: triage.reasons,
      });
    }
    const prepared = await deps.prepareRunWorkspace?.({
      runId: parsed.runId,
      projectId: parsed.projectId,
      routeKind: effectiveRouteKind,
      workType: effectiveWorkType,
      title: parsed.title,
      taskText: parsed.goal,
      sourcePath: resolvedWorkspaceRoot,
      hostId: resolvedHostId,
      uncommittedChanges: parsed.uncommittedChanges,
      startRef: parsed.startRef,
      expectedPaths: pathsCardsRelyOn(cards),
    });
    if (prepared?.kind === "refused") {
      return {
        ok: false,
        reasonCode: prepared.reasonCode,
        pipeline: null,
        message: prepared.message,
        ...(prepared.uncommittedFiles === undefined ? {} : { uncommittedFiles: prepared.uncommittedFiles }),
      };
    }
    await noteReverts(parsed.projectId, prepared?.own?.workspacePath ?? resolvedWorkspaceRoot, prepared?.own?.hostId ?? resolvedHostId);
    const pipeline = handoffRepo.createPipeline({
      runId: parsed.runId,
      projectId: parsed.projectId,
      environmentId: prepared?.own?.environmentId ?? resolvedEnvironmentId,
      workspaceRoot: prepared?.own?.workspacePath ?? resolvedWorkspaceRoot,
      hostId: prepared?.own?.hostId ?? resolvedHostId,
      runWorkspace: prepared?.runWorkspace ?? null,
      parentThreadId: parsed.parentThreadId ?? null,
      routeKind: effectiveRouteKind,
      workType: effectiveWorkType,
      title: parsed.title,
      goal: parsed.goal,
      qualityLoopMode,
      maxFixRounds: resolvedMaxFixRounds,
      ...(resolvedCoderFixAttempts !== undefined ? { coderFixAttempts: resolvedCoderFixAttempts } : {}),
      ...(resolvedFixerEscalationAttempts !== undefined
        ? { fixerEscalationAttempts: resolvedFixerEscalationAttempts }
        : {}),
      autoEscalateFailures: parsed.autoEscalateFailures ??
        settings.autoEscalateFailures ?? DEFAULT_AUTO_ESCALATE_FAILURES,
      maxParallelWorkers: parsed.maxParallelWorkers ??
        settings.maxParallelWorkers ?? DEFAULT_MAX_PARALLEL_WORKERS,
      pilotFirstRequired: parsed.pilotFirstRequired ?? false,
      ...(resolvedParallelResearch !== undefined
        ? { parallelResearchEnabled: resolvedParallelResearch }
        : {}),
      riskTier: triage.riskTier,
      routePlan: buildRoutePlan({
        routeKind: effectiveRouteKind,
        workType: effectiveWorkType,
        size: triage.routeSize ?? "normal",
        knownPaths: triage.knownPaths ?? [],
        riskTags: triage.signals.highRiskHits,
        riskZones: settings.slopFreeZones ?? [],
        researchRays: !resolvedParallelResearch
          ? []
          : parsed.parallelResearchEnabled === true ? RESEARCH_FANOUT_RAYS : [DEFAULT_RESEARCH_RAY],
        fromCards,
      }),
      quickLoopEligible: (() => {
        if (triage.quickLoopEligible !== true || deps.autonomyLedgerRepo === undefined) {
          return false;
        }
        const track = deps.autonomyLedgerRepo.getTrackRecord(
          parsed.projectId,
          effectiveWorkType,
          triage.riskTier,
        );
        if (track === null) {
          return false;
        }
        return evaluateAutonomyTrackRecord({
          riskTier: triage.riskTier,
          cleanStreak: track.cleanStreak,
          totalClean: track.totalClean,
          totalFailures: track.totalFailures,
          totalReverts: track.totalReverts,
        }).autoMergeEligible;
      })(),
      allowGreenAutoAdvance: settings.allowGreenAutoAdvance ?? true,
      stage: fromCards
        ? "wave_exec"
        : initialHandoffStageForRoute(effectiveRouteKind, effectiveWorkType, resolvedParallelResearch === true),
      waveTasks: startTasks,
    });
    if (triage.routeSize !== undefined) deps.shadowDecisions?.route(pipeline, { size: triage.routeSize, risk: triage.riskTier });
    // Entered synchronously right after the insert, so a reconcile sweep cannot plan the first agent too.
    return run.enqueuePipelineOp(pipeline.pipelineId, async () => {
      run.publishPipelineUpdated(pipeline.pipelineId);
      await run.planAndExecute(pipeline.pipelineId, { type: "pipeline.started" });
      logger.info("startPipeline", "Autonomous handoff pipeline started", {
        pipelineId: pipeline.pipelineId,
        runId: pipeline.runId,
        routeKind: pipeline.routeKind,
      });
      const current = handoffRepo.getPipelineById(pipeline.pipelineId);
      const startNotes = [
        ...(prepared?.message === undefined ? [] : [prepared.message]),
        ...(pipeline.routePlan === null || pipeline.routePlan === undefined
          ? []
          : [explainRoutePlan(pipeline.routeKind, pipeline.routePlan, pipeline.waveTasks.length)]),
        ...(fromCards ? run.earlierNotesOn(pipeline.projectId, startTasks.flatMap(task => task.ownsPaths)) : []),
      ];
      return {
        ok: true,
        reasonCode: "started",
        pipeline: current,
        previewDirective: buildHandoffPreviewDirective(pipeline.runId),
        triage,
        ...(startNotes.length === 0 ? {} : { message: startNotes.join(" ") }),
      };
    });
  }

  return {
    startPipeline,
  };
}
