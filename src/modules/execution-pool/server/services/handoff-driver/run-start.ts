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
  pointsOfRequest,
  RESEARCH_FANOUT_RAYS,
  riskTierOfRun,
  WHOLE_REQUEST,
} from "@/src/modules/execution-pool";
import { redactForProject } from "@/src/shared/redaction";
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

interface PlaceOfRun {
  environmentId: string | null;
  workspaceRoot: string | null;
  hostId: string | null;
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

  /**
   * Where a run works. Machine, folder and environment name one place, so they are taken together from one source: what the
   * caller named, the environment it named, its chat, or the project. Two sources are never mixed: a folder of one machine
   * may exist on another one and hold something else there.
   */
  async function placeOfRun(
    given: Pick<HandoffStartPipelineInput, "projectId" | "environmentId" | "workspaceRoot" | "hostId" | "parentThreadId">,
  ): Promise<PlaceOfRun> {
    const named: PlaceOfRun = { environmentId: given.environmentId ?? null, workspaceRoot: given.workspaceRoot ?? null, hostId: given.hostId ?? null };
    /** The source as a whole, when it says everything and contradicts nothing the caller named. */
    const fits = (source: PlaceOfRun): boolean => source.workspaceRoot !== null && source.hostId !== null &&
      (named.workspaceRoot === null || named.workspaceRoot === source.workspaceRoot) && (named.hostId === null || named.hostId === source.hostId);
    const ask = async <T>(what: string, question: () => Promise<T> | undefined): Promise<T | null> => {
      try {
        return await question() ?? null;
      } catch (error) {
        logger.warn("placeOfRun", what + " could not be asked for its place", { projectId: given.projectId, error: normalizeError(error) });
        return null;
      }
    };
    if (given.environmentId !== undefined) {
      const target = await ask("The environment", () => coreBridgeService.resolveEnvironmentWorkspace?.({ environmentId: given.environmentId! }));
      if (target !== null && (target.projectId === null || target.projectId === given.projectId) && target.workspacePath !== null && target.hostId !== null) {
        return { environmentId: given.environmentId, workspaceRoot: target.workspacePath, hostId: target.hostId };
      }
    } else if (given.parentThreadId !== undefined) {
      const chat = await ask("The chat", () => coreBridgeService.resolveThreadWorkspace?.({ threadId: given.parentThreadId! }));
      if (chat !== null && (chat.projectId === null || chat.projectId === given.projectId)) {
        const source = { environmentId: chat.environmentId, workspaceRoot: chat.workspacePath, hostId: chat.hostId };
        if (fits(source)) return source;
      }
    }
    if (named.workspaceRoot !== null && named.hostId !== null) return named;
    // The project knows it, and says nothing as soon as that is not certain.
    const known = await ask("The project", () => coreBridgeService.locateProjectFolder?.({
      projectId: given.projectId, folder: named.workspaceRoot, hostId: named.hostId, environmentId: given.environmentId ?? null,
    }));
    if (known === null) return named;
    const isNamed = given.environmentId !== undefined && known.environmentId === given.environmentId;
    // A folder inside the one BB knows is still the one the caller meant.
    const folder = isNamed ? known.workspacePath : named.workspaceRoot ?? known.workspacePath;
    return { environmentId: named.environmentId ?? (folder === known.workspacePath ? known.environmentId : null), workspaceRoot: folder, hostId: known.hostId };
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
    const givenTasks = fromCards ? cardsToWaveTasks(cards) : parsed.waveTasks ?? [];
    const points = pointsOfRequest(parsed.doneWhen ?? []);
    const wholeGoal = points.length === 0 ? parsed.goal
      : parsed.goal + "\n\nDone when:\n" + points.map((point, index) => String(index + 1) + ". " + point).join("\n");
    const settings = await run.resolveSettings(parsed.projectId);
    const qualityLoopMode = parsed.qualityLoopMode ?? settings.defaultQualityLoopMode ?? "blockers-only";
    const place = await placeOfRun(parsed);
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
      goal: wholeGoal,
      waveTasks: givenTasks,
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
    const firstStage = fromCards ? "wave_exec" as const
      : initialHandoffStageForRoute(effectiveRouteKind, effectiveWorkType, resolvedParallelResearch === true);
    // One agent takes the request as it is, so its points are those of its only task. An architect divides them among several.
    const isOneTask = points.length > 0 && givenTasks.length === 0 && firstStage === "wave_exec" && (effectiveRouteKind === "fix" || effectiveRouteKind === "docs");
    const startTasks = !isOneTask ? givenTasks : [{
      nodeId: WHOLE_REQUEST, title: parsed.title, prompt: "The goal is the whole task.", waveIndex: 0, ownsPaths: [], dependsOn: [], isPilot: true, doneWhen: points,
    }];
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
      taskText: wholeGoal,
      sourcePath: place.workspaceRoot,
      hostId: place.hostId,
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
        ...(prepared.uncommittedFileCount === undefined ? {} : { uncommittedFileCount: prepared.uncommittedFileCount }),
      };
    }
    await noteReverts(parsed.projectId, prepared?.own?.workspacePath ?? place.workspaceRoot, prepared?.own?.hostId ?? place.hostId);
    const pipeline = handoffRepo.createPipeline({
      runId: parsed.runId,
      projectId: parsed.projectId,
      environmentId: prepared?.own?.environmentId ?? place.environmentId,
      workspaceRoot: prepared?.own?.workspacePath ?? place.workspaceRoot,
      hostId: prepared?.own?.hostId ?? place.hostId,
      runWorkspace: prepared?.runWorkspace ?? null,
      parentThreadId: parsed.parentThreadId ?? null,
      routeKind: effectiveRouteKind,
      workType: effectiveWorkType,
      title: parsed.title,
      goal: isOneTask ? parsed.goal : wholeGoal,
      ownerWords: parsed.ownerWords === undefined ? null : redactForProject(parsed.ownerWords),
      milestone: parsed.milestone ?? null,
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
        repair: parsed.routeKind === "fix",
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
      stage: firstStage,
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
