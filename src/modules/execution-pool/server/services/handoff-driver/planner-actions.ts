/** Asks the planner and carries out what it decided. */
import type {
  HandoffLiveCheck,
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
  HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import type { LivePageAnswer } from "@/src/contracts/run-workspace-schemas";
import type { StageResult } from "@/src/contracts/stage-result-schemas";
import {
  closingRoundsUsed,
  evaluateAutonomyTrackRecord,
  type GitDeliveryReceipt,
  type HandoffPlannerAction,
  type HandoffPlannerEvent,
  missingDecisionRecord,
  remindersAfterDelivery,
  notedFindings,
  numbersOfNoted,
  outcomeOfFinishedRun,
  planNextHandoffTransition,
  pointLines,
  pointsNotShown,
  riskTierOfRun,
  tasksByFinding,
  trustAfterLooking,
} from "@/src/modules/execution-pool";
import { answersThatCount } from "../../../models/handoff/owner-stops";
import type { ProjectContext } from "../project-context-service";
import { sectionOfRun } from "../../../models/project-notes";
import { TAKEN_IN_RUN } from "../../repositories/autonomy-ledger-sqlite-repo";
import type { DriverParts } from "./parts";
import { normalizeError, shortened } from "./shared";

/** What the other parts and the service use of this one. */
export interface PlannerActionsPart {
  executeMarkStatus: (
    pipeline: HandoffPipelineRecord,
    action: Extract<HandoffPlannerAction, { type: "mark_status" }>,
  ) => Promise<HandoffPipelineRecord>;
  planActionsForPipeline: (
    pipeline: HandoffPipelineRecord,
    event: HandoffPlannerEvent,
  ) => Promise<HandoffPlannerAction[]>;
  formsOf: (stageThreads: readonly HandoffStageThreadRecord[]) => Map<string, StageResult>;
  /** Counts a run that is over, once everything about its end is known. */
  recordTrust: (pipeline: HandoffPipelineRecord, ended: "completed" | "failed") => void;
  executeActions: (
    initialPipeline: HandoffPipelineRecord,
    actions: readonly HandoffPlannerAction[],
  ) => Promise<void>;
}

export function createPlannerActions(run: DriverParts): PlannerActionsPart {
  const { handoffRepo, deps, logger } = run;

  async function executeMarkStatus(
    pipeline: HandoffPipelineRecord,
    action: Extract<HandoffPlannerAction, { type: "mark_status" }>,
  ): Promise<HandoffPipelineRecord> {
    const storedPipeline = handoffRepo.getPipelineById(pipeline.pipelineId);
    const storedStage = storedPipeline?.stage ?? pipeline.stage;
    // Another question changes the run as well, and after it an answer that was cut off would look like one that was taken.
    if (action.ownerNeed !== undefined && action.status === undefined && storedPipeline?.status === "awaiting_human") {
      handoffRepo.saveOwnerAnswers(pipeline.pipelineId, answersThatCount(storedPipeline));
    }
    const leavingStage = action.stage !== undefined && action.stage !== storedStage;
    if (
      action.status !== "failed" &&
      (
        leavingStage ||
        (action.status !== undefined && action.status !== "running" && action.status !== "paused")
      )
    ) {
      // A stage change or a stop supersedes any spawn intent of the previous stage.
      // A failure does not: manual.retry replays it.
      handoffRepo.clearPendingSpawn(pipeline.pipelineId);
    }
    let nextInfrastructureWaits = action.infrastructureWaits === undefined
      ? undefined
      : { ...action.infrastructureWaits };
    if (action.status !== "failed" && leavingStage && nextInfrastructureWaits === undefined) {
      const existingWaits = Object.entries(storedPipeline?.infrastructureWaits ?? pipeline.infrastructureWaits ?? {});
      const matchingWaits = existingWaits.filter(([, wait]) => wait.stage === action.stage);
      if (matchingWaits.length < existingWaits.length) {
        nextInfrastructureWaits = Object.fromEntries(matchingWaits);
      }
    }
    const updated = handoffRepo.updatePipelineState({
      pipelineId: pipeline.pipelineId,
      ...(action.stage === undefined ? {} : { stage: action.stage }),
      ...(action.status === undefined ? {} : { status: action.status }),
      ...(action.fixRound === undefined ? {} : { fixRound: action.fixRound }),
      ...(action.currentWaveIndex === undefined ? {} : { currentWaveIndex: action.currentWaveIndex }),
      ...(action.closingRound === undefined ? {} : { closingRound: action.closingRound }),
      ...(action.closingHistory === undefined ? {} : { closingHistory: [...action.closingHistory] }),
      ...(nextInfrastructureWaits === undefined ? {} : { infrastructureWaits: nextInfrastructureWaits }),
      ...(action.infrastructureInterruptionCounts === undefined
        ? {}
        : { infrastructureInterruptionCounts: { ...action.infrastructureInterruptionCounts } }),
      ...(action.humanStopReason === undefined ? {} : { humanStopReason: action.humanStopReason }),
      ...(action.ownerNeed === undefined ? {} : { ownerNeed: action.ownerNeed }),
      ...(action.waveTasks === undefined ? {} : { waveTasks: action.waveTasks as HandoffWaveTask[] }),
      ...(action.setAside === undefined ? {} : { setAside: action.setAside }),
      ...(action.error === undefined ? {} : { error: action.error }),
    });
    run.publishPipelineUpdated(pipeline.pipelineId);
    return updated ?? pipeline;
  }

  async function planActionsForPipeline(
    pipeline: HandoffPipelineRecord,
    event: HandoffPlannerEvent,
  ): Promise<HandoffPlannerAction[]> {
    let project: ProjectContext = { ownerRules: null, summary: null, structure: null };
    if (deps.resolveProjectContext !== undefined) {
      try {
        project = await deps.resolveProjectContext(pipeline);
      } catch (error) {
        logger.warn("projectContext", "Project context lookup failed; prompt continues without it", {
          pipelineId: pipeline.pipelineId,
          error: normalizeError(error),
        });
      }
    }
    const acceptedFindings = deps.autonomyLedgerRepo?.listAcceptedFindings(sectionOfRun(pipeline)) ?? [];
    const directQuickLoopDelivery = (() => {
      if (pipeline.quickLoopEligible !== true || deps.autonomyLedgerRepo === undefined) {
        return false;
      }
      const riskTier = pipeline.riskTier ?? "low";
      const track = deps.autonomyLedgerRepo.getTrackRecord(
        sectionOfRun(pipeline),
        pipeline.workType ?? "backend",
        riskTier,
      );
      if (track === null) {
        return false;
      }
      return evaluateAutonomyTrackRecord({
        riskTier,
        cleanStreak: track.cleanStreak,
        totalClean: track.totalClean,
        totalFailures: track.totalFailures,
        totalReverts: track.totalReverts,
      }).directStage0DeliveryEligible;
    })();
    const stageThreads = handoffRepo.listStageThreads(pipeline.pipelineId);
    const lastPlan = pipeline.stage === "spec_architect"
      ? stageThreads.filter(record => record.stage === "spec_architect").at(-1)
      : undefined;
    const reviews = new Map([...formsOf(stageThreads.filter(({ stage }) => stage === "review_fanout"))]
      .map(([threadId, form]) => [threadId, { tasksByFinding: tasksByFinding(form), noted: notedFindings(form), notedNumbers: numbersOfNoted(form) }] as const));
    const planCheckedByForm = lastPlan !== undefined && handoffRepo.readStageResult(lastPlan.threadId).result !== null;
    return planNextHandoffTransition(
      pipeline,
      stageThreads,
      event,
      {
        ...(planCheckedByForm ? { planCheckedByForm } : {}),
        reviews,
        ...(project.ownerRules === null ? {} : { ownerRules: project.ownerRules }),
        ...(project.summary === null ? {} : { projectContextSummary: project.summary }),
        ...(project.structure === null ? {} : { projectStructure: project.structure }),
        ...(acceptedFindings.length === 0 ? {} : {
          acceptedFindings, acceptedFindingIds: new Set(acceptedFindings.map(({ findingId }) => findingId)),
        }),
        ...(directQuickLoopDelivery ? { directQuickLoopDelivery: true } : {}),
      },
    );
  }

  function formsOf(stageThreads: readonly HandoffStageThreadRecord[]): Map<string, StageResult> {
    return new Map(stageThreads.flatMap((thread) => {
      const { result } = handoffRepo.readStageResult(thread.threadId);
      return result === null ? [] : [[thread.threadId, result] as const];
    }));
  }

  function recordTrust(pipeline: HandoffPipelineRecord, ended: "completed" | "failed"): void {
    // Trust is earned only by work that passed the first time; a repaired run says nothing about it.
    if (ended === "completed" && (pipeline.fixRound > 0 || closingRoundsUsed(pipeline) > 0)) return;
    try {
      deps.autonomyLedgerRepo?.recordRunOutcome({
        section: sectionOfRun(pipeline),
        workType: pipeline.workType ?? "backend",
        riskTier: riskTierOfRun(pipeline),
        outcome: ended === "completed" ? outcomeOfFinishedRun(handoffRepo.listStageThreads(pipeline.pipelineId)) : "failed",
      });
    } catch (error) {
      logger.warn("autonomyLedger", "Failed to record autonomy track record outcome", {
        pipelineId: pipeline.pipelineId,
        error: normalizeError(error),
      });
    }
  }

  async function executeActions(
    initialPipeline: HandoffPipelineRecord,
    actions: readonly HandoffPlannerAction[],
  ): Promise<void> {
    let pipeline = initialPipeline;
    let deliverySummarySuffix = "";
    let latestDeliveryReceipt: GitDeliveryReceipt | null = null;
    let livePagesBefore: ReadonlyMap<string, LivePageAnswer> = new Map();
    let liveChecks: HandoffLiveCheck[] = [];
    const infrastructureWaitStartedAtByKey = new Map(
      Object.entries(initialPipeline.infrastructureWaits ?? {})
        .map(([stageKey, wait]) => [stageKey, wait.startedAt] as const),
    );
    for (const action of actions) {
      if (action.type === "mark_status") {
        if (action.status === "completed" && (run.askedToPause.has(pipeline.pipelineId) || deps.isPlanPaused?.(pipeline) === true)) {
          // Everything it knows is stored, so the end is planned again when it is resumed.
          handoffRepo.updatePipelineState({ pipelineId: pipeline.pipelineId, status: "paused" });
          run.publishPipelineUpdated(pipeline.pipelineId);
          return;
        }
        if (action.status === "completed" && deps.deliverAndCleanup !== undefined) {
          livePagesBefore = await run.readLivePagesOf(pipeline);
          const delivery = await run.executeGitDeliveryWithRecovery(pipeline);
          pipeline = delivery.pipeline;
          latestDeliveryReceipt = delivery.receipt;
          if (!delivery.canComplete) {
            return;
          }
        }
        if (action.status === "completed") {
          // What the reviewers left open does not depend on whether git had anything to deliver.
          const stageThreads = handoffRepo.listStageThreads(pipeline.pipelineId);
          const forms = formsOf(stageThreads);
          const missing = missingDecisionRecord(stageThreads, forms);
          const notShown = pointLines(pointsNotShown(pipeline, stageThreads, forms));
          const parts = [
            // That a part went into the branch of its plan says nothing to anybody.
            ...(latestDeliveryReceipt === null || latestDeliveryReceipt.skipped || pipeline.runWorkspace?.delivery?.ofPlan === "part" ? [] : [latestDeliveryReceipt.summary]),
            ...(missing === null ? [] : ["a decision record is still missing: " + missing]),
            ...(notShown.length === 0 ? [] : ["nobody could show these points, tell the owner: " + notShown.join("; ")]),
          ];
          deliverySummarySuffix = parts.length === 0 ? "" : " | " + parts.join(" · ");
          deliverySummarySuffix += remindersAfterDelivery(handoffRepo.getPipelineById(pipeline.pipelineId) ?? pipeline);
          // Not every run has a chat that is told: the last one of a big plan speaks through its plan.
          if (deliverySummarySuffix !== "") handoffRepo.saveOutcome(pipeline.pipelineId, deliverySummarySuffix.replace(/^ [|·] /, ""));
        }
        // Stored before the end of the run: after it nothing would come back to a check that was never written down.
        if (action.status === "completed") liveChecks = run.startLiveChecks(pipeline, latestDeliveryReceipt, livePagesBefore);
        pipeline = await executeMarkStatus(pipeline, action);
        const trust = action.status === "completed" ? trustAfterLooking(liveChecks, latestDeliveryReceipt?.mergedToBase === true)
          : action.status === "failed" ? "failed" : null;
        if (trust !== null) recordTrust(pipeline, trust);
        if (
          (action.status === "completed" || action.status === "failed") &&
          deps.onPipelineSettled !== undefined
        ) {
          try {
            const stageThreads = handoffRepo.listStageThreads(pipeline.pipelineId);
            await deps.onPipelineSettled({
              pipeline,
              stageThreads,
              deliveryReceipt: latestDeliveryReceipt,
              forms: formsOf(stageThreads),
            });
          } catch (error) {
            logger.warn("onPipelineSettled", "Post-run learning/wiki hook failed gracefully", {
              pipelineId: pipeline.pipelineId,
              error: normalizeError(error),
            });
          }
        }
      } else if (action.type === "spawn_threads") {
        await run.executeSpawnThreads(pipeline, action);
      } else if (action.type === "notify_parent") {
        await run.executeNotifyParent(
          pipeline,
          deliverySummarySuffix !== ""
            ? { ...action, body: shortened(action.body) + deliverySummarySuffix, whole: true }
            : action,
        );
      } else if (action.type === "run_content_ai_detect") {
        await run.executeRunContentAiDetect(pipeline, action);
      } else if (action.type === "accept_findings") {
        for (const blockerText of action.findings) {
          deps.autonomyLedgerRepo?.recordFindingDecision({
            section: sectionOfRun(pipeline), blockerText, disposition: "accepted_risk", reason: TAKEN_IN_RUN + pipeline.runId,
          });
        }
      } else if (action.type === "run_host_stage0") {
        await run.executeRunHostStage0(
          pipeline,
          action,
          infrastructureWaitStartedAtByKey.get(action.stageKey),
        );
      } else {
        // A new kind of action has to be carried out here before it compiles.
        action satisfies never;
      }
    }
    await run.tellLiveChecks(pipeline, liveChecks);
    // A merge also holds what others changed since the start; only the run's own commit speaks about the run.
    const delivered = latestDeliveryReceipt?.runCommitSha ?? latestDeliveryReceipt?.commitSha;
    if (pipeline.status === "completed" && delivered) await run.notifyAboutProjectRules(pipeline, delivered);
  }

  return {
    executeMarkStatus,
    planActionsForPipeline,
    formsOf,
    recordTrust,
    executeActions,
  };
}
