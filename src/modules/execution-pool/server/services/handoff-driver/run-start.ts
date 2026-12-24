/** Takes a request in and stores the run. */
import {
  type HandoffStartPipelineCallInput,
  type HandoffStartPipelineInput,
  handoffStartPipelineInputSchema,
  type HandoffStartPipelineOutput,
} from "@/src/contracts/handoff-schemas";
import { MOST_FOLDERS_AT_ONCE, type SectionOrProject } from "@/src/contracts/section-schemas";
import {
  buildHandoffPreviewDirective,
  buildRoutePlan,
  cardsToWaveTasks,
  DEFAULT_RESEARCH_RAY,
  evaluateAutonomyTrackRecord,
  evaluateHandoffAutoTriage,
  unclearCostlyFile,
  explainRoutePlan,
  initialHandoffStageForRoute,
  pathsCardsRelyOn,
  pointsOfRequest,
  RESEARCH_FANOUT_RAYS,
  riskTierOfRun,
  WHOLE_REQUEST,
  WHOLE_REQUEST_POINT,
} from "@/src/modules/execution-pool";
import { redactForProject } from "@/src/shared/redaction";
import { sectionFrom } from "@/src/shared/sections";
import { notesFolderOf, sectionOfRun } from "../../../models/project-notes";
import type { PlaceInPlan } from "../run-workspace-service";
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
  startPipeline: (input: HandoffStartPipelineCallInput, ofPlan?: PlaceInPlan) => Promise<HandoffStartPipelineOutput>;
}

interface PlaceOfRun {
  environmentId: string | null;
  workspaceRoot: string | null;
  hostId: string | null;
}

export function createRunStart(run: DriverParts): RunStartPart {
  const { startingRunIds, handoffRepo, logger, coreBridgeService, deps } = run;

  async function startPipeline(input: HandoffStartPipelineCallInput, ofPlan?: PlaceInPlan): Promise<HandoffStartPipelineOutput> {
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
      return await startParsedPipeline(parsed, ofPlan);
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

  /** Whose settings and memory the run follows. A folder that is not there keeps its name; the preparation says so then. */
  async function sectionOfPlace(projectId: string, { workspaceRoot, hostId }: PlaceOfRun): Promise<SectionOrProject> {
    const asNamed = workspaceRoot === null ? null : { folder: workspaceRoot, top: null };
    if (deps.locateSections === undefined || hostId === null || workspaceRoot === null) return sectionFrom(projectId, hostId, asNamed);
    // Runs from before v1.22.0 are asked for in the same call: this run is the first to read what they left by section.
    const earlier = handoffRepo.listRunsWithoutSection(projectId, hostId).map((run) => ({ run, folder: notesFolderOf(run) }));
    const folders = [...new Set([workspaceRoot, ...earlier.flatMap(({ folder }) => folder ?? [])])].slice(0, MOST_FOLDERS_AT_ONCE);
    const answers = await deps.locateSections(hostId, folders);
    const sectionOf = new Map(folders.map((folder, index) => [folder, answers[index] ?? null]));
    for (const { run, folder } of earlier) {
      const found = folder === null ? null : sectionOf.get(folder) ?? null;
      if (found !== null) handoffRepo.noteSection(run.pipelineId, found);
    }
    return sectionFrom(projectId, hostId, sectionOf.get(workspaceRoot) ?? asNamed);
  }

  /** Trust in this section is read right after this, so work that was undone since the last run has to count by then. */
  async function noteReverts(projectId: string, workspacePath: string | null, hostId: string | null): Promise<void> {
    if (deps.findRevertedRuns === undefined || workspacePath === null || hostId === null) return;
    try {
      for (const { runId, ...revert } of await deps.findRevertedRuns({ workspacePath, hostId })) {
        const undone = handoffRepo.recordRevert(projectId, runId, revert);
        if (undone === null) continue;
        logger.info("startPipeline", "Work of an earlier run was undone", { runId, commit: revert.commit });
        deps.autonomyLedgerRepo?.recordRunOutcome({
          section: sectionOfRun(undone),
          workType: undone.workType ?? "backend",
          riskTier: riskTierOfRun(undone),
          outcome: "reverted",
        });
      }
    } catch (error) {
      logger.warn("startPipeline", "Could not look for undone work; the run starts without it", { error: normalizeError(error) });
    }
  }

  async function startParsedPipeline(parsed: HandoffStartPipelineInput, ofPlan: PlaceInPlan | undefined): Promise<HandoffStartPipelineOutput> {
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
    const place = await placeOfRun(parsed);
    let section: SectionOrProject;
    try {
      section = await sectionOfPlace(parsed.projectId, place);
    } catch (error) {
      // The settings of another folder could deliver the work in a way nobody agreed to here.
      return {
        ok: false, reasonCode: "machine_unavailable", pipeline: null,
        message: "The machine with " + String(place.workspaceRoot) + " did not answer: " + normalizeError(error) +
          ". Nothing was started; repeat the same call when the machine is online.",
      };
    }
    const settings = await run.resolveSettings(section);
    const qualityLoopMode = parsed.qualityLoopMode ?? settings.defaultQualityLoopMode ?? "blockers-only";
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
          ? DEFAULT_MAX_FIX_ROUNDS_ZERO_BUG
          : DEFAULT_MAX_FIX_ROUNDS_BLOCKERS);
    const request = {
      requestedRouteKind: parsed.routeKind,
      requestedWorkType: parsed.workType,
      title: parsed.title,
      goal: wholeGoal,
      waveTasks: givenTasks,
      fromCards,
      ofWholeProduct: ofPlan?.isWhole === true,
      slopFreeZones: settings.slopFreeZones,
      ...(parsed.parallelResearchEnabled !== undefined
        ? { parallelResearchEnabled: parsed.parallelResearchEnabled }
        : {}),
      ...(settings.parallelResearchEnabled !== undefined
        ? { defaultParallelResearchEnabled: settings.parallelResearchEnabled }
        : {}),
    };
    const unclear = unclearCostlyFile(request);
    if (unclear !== null) {
      return {
        ok: false, reasonCode: "costly_place_unclear", pipeline: null,
        message: "Nothing was started. A mistake in " + unclear + " is costly here, and a marketing run is read by nobody who looks after code. " +
          "When it is to be changed, ask for it as routeKind fix or feature with workType frontend-design or backend, or send a card with it in files. " +
          "When it is only read, send a card with it in readFirst, or say in the goal what it is without its path.",
      };
    }
    const triage = evaluateHandoffAutoTriage(request);
    const effectiveRouteKind = triage.effectiveRouteKind;
    const effectiveWorkType = triage.effectiveWorkType;
    const resolvedParallelResearch = triage.effectiveParallelResearch;
    const isDirect = triage.directToCoder === true;
    const firstStage = fromCards || isDirect ? "wave_exec" as const
      : initialHandoffStageForRoute(effectiveRouteKind, effectiveWorkType, resolvedParallelResearch === true);
    // One agent takes the request as it is, so its points are those of its only task. An architect divides them among several.
    // A feature without an architect has no plan unless the request is stored as its only task.
    const isOneTask = isDirect || (points.length > 0 && givenTasks.length === 0 && firstStage === "wave_exec" && (effectiveRouteKind === "fix" || effectiveRouteKind === "docs"));
    const startTasks = !isOneTask ? givenTasks : [{
      nodeId: WHOLE_REQUEST, title: parsed.title, prompt: "The goal is the whole task.", waveIndex: 0, ownsPaths: [], dependsOn: [], isPilot: true, doneWhen: points.length > 0 ? points : [WHOLE_REQUEST_POINT],
    }];
    const skippedStages = effectiveRouteKind !== "feature" || firstStage !== "wave_exec" ? [] : ["research_fanout", "spec_architect", "plan_critic"];
    logger.info("startPipeline", "[AutoTriage.classify] The route of the run is chosen", {
      runId: parsed.runId,
      mode: fromCards ? "cards" : isDirect ? "direct" : firstStage,
      firstStage,
      skippedStages,
      routeKind: effectiveRouteKind,
      routeSize: triage.routeSize ?? null,
      riskTier: triage.riskTier,
      ofWholeProduct: request.ofWholeProduct,
    });
    logger.debug("startPipeline", "[AutoTriage.classify] What the route was chosen by", {
      runId: parsed.runId, reasons: triage.reasons, signals: triage.signals,
    });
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
      section,
      routeKind: effectiveRouteKind,
      workType: effectiveWorkType,
      title: parsed.title,
      taskText: wholeGoal,
      sourcePath: place.workspaceRoot,
      hostId: place.hostId,
      uncommittedChanges: parsed.uncommittedChanges,
      startRef: ofPlan?.branch ?? parsed.startRef,
      expectedPaths: pathsCardsRelyOn(cards),
      ofPlan,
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
      section: section.folder === null ? null : { folder: section.folder, top: section.top },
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
        riskZones: settings.slopFreeZones,
        researchRays: !resolvedParallelResearch
          ? []
          : parsed.parallelResearchEnabled === true ? RESEARCH_FANOUT_RAYS : [DEFAULT_RESEARCH_RAY],
        fromCards,
        direct: isDirect,
        repair: parsed.routeKind === "fix",
      }),
      quickLoopEligible: (() => {
        if (triage.quickLoopEligible !== true || deps.autonomyLedgerRepo === undefined) {
          return false;
        }
        const track = deps.autonomyLedgerRepo.getTrackRecord(
          section,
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
      // A part of a plan goes nowhere but into the branch of the plan. The yes of the owner belongs to the whole.
      allowGreenAutoAdvance: (ofPlan !== undefined && !ofPlan.isWhole) || (settings.allowGreenAutoAdvance ?? true),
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
        ...(fromCards ? run.earlierNotesOn(section, startTasks.flatMap(task => task.ownsPaths)) : []),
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
