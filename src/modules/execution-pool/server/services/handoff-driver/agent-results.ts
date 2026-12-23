/** Takes what an agent handed in, and notices when its chat ended or broke off. */
import { stageResultInputSchema, type StageResultOutput } from "@/src/contracts/stage-result-schemas";
import {
  boundResearchReport,
  classifyInfrastructureInterruption,
  extractHandoffFrictionEntries,
  extractStructuredHandoffVerdict,
  type HandoffPlannerEvent,
  ownerStopOfVerdict,
  RESEARCH_REPORT_STORED_CHARS,
  stageResultAccepted,
  stageResultProblems,
  stageResultShapeProblems,
  textBeforeHandoffStatus,
  verdictOfStageResult,
} from "@/src/modules/execution-pool";
import type { DriverParts } from "./parts";
import { evidencePreservingReportSummary, hasLaterRetryThread, normalizeError } from "./shared";

/** What the other parts and the service use of this one. */
export interface AgentResultsPart {
  submitStageResult: (threadId: string, form: unknown) => StageResultOutput;
  handleThreadIdle: (input: { threadId: string; lastAssistantText: string | null }) => Promise<void>;
  handleThreadFailed: (input: { threadId: string; error: string | null }) => Promise<void>;
  handleThreadArchived: (input: { threadId: string }) => Promise<void>;
  handleParentThreadDeleted: (input: { threadId: string }) => Promise<{ cleanedPipelines: number }>;
}

export function createAgentResults(run: DriverParts): AgentResultsPart {
  const { handoffRepo, pendingLateResultThreadIds, deps, logger, nowFn } = run;

  function submitStageResult(threadId: string, form: unknown): StageResultOutput {
    const record = handoffRepo.findStageThreadByThreadId(threadId);
    const pipeline = record === null ? null : handoffRepo.getPipelineById(record.pipelineId);
    if (record === null || pipeline === null) {
      return {
        ok: false,
        message: "This chat is not known as a stage yet. Call again once; if this answer stays, end your message with the lines your instructions name for that case.",
      };
    }
    if (!handoffRepo.takesStageResult(threadId)) {
      return { ok: false, stage: record.stage, message: "This stage is already closed or was given to another agent. Nothing more to do: end here." };
    }
    const parsed = stageResultInputSchema.safeParse(form);
    const problems = parsed.success
      ? stageResultProblems(record.stage, parsed.data, pipeline, handoffRepo.readStageResult(threadId).refusals)
      : stageResultShapeProblems(parsed.error);
    if (!parsed.success || problems.length > 0) {
      handoffRepo.saveStageResult({ threadId, pipelineId: record.pipelineId, result: null, misshapen: !parsed.success });
      return {
        ok: false,
        stage: record.stage,
        message: "Not taken. Correct this and call again:\n" + problems.map((problem) => "- " + problem).join("\n"),
      };
    }
    handoffRepo.saveStageResult({ threadId, pipelineId: record.pipelineId, result: parsed.data });
    if (record.stage === "review_fanout") deps.shadowDecisions?.findings(pipeline, threadId, parsed.data.findings ?? []);
    return { ok: true, stage: record.stage, message: stageResultAccepted(record.stage) };
  }

  async function handleThreadIdle(input: { threadId: string; lastAssistantText: string | null }): Promise<void> {
    const existing = handoffRepo.findStageThreadByThreadId(input.threadId);
    if (existing === null || (existing.status !== "running" && existing.status !== "failed")) {
      return;
    }
    pendingLateResultThreadIds.add(input.threadId);
    await run.enqueuePipelineOp(existing.pipelineId, async () => {
      try {
      const current = handoffRepo.findStageThreadByThreadId(input.threadId);
      if (current === null) {
        return;
      }
      if (
        current.status !== "running" &&
        (
          current.status !== "failed" ||
          hasLaterRetryThread(handoffRepo.listStageThreads(current.pipelineId), current.stageKey)
        )
      ) {
        return;
      }
      const submitted = handoffRepo.readStageResult(input.threadId).result;
      const verdict = submitted === null
        ? extractStructuredHandoffVerdict(input.lastAssistantText, current.stage)
        : verdictOfStageResult(current.stage, submitted);
      const reportText = textBeforeHandoffStatus(input.lastAssistantText);
      const draftText =
        current.stage === "content_draft" ||
        current.stage === "content_revise" ||
        current.stage === "research_fanout"
          ? reportText
          : "";
      const preservesReportEvidence =
        current.stage === "wave_exec" ||
        current.stage === "fixer" ||
        current.stage === "recovery_architect";
      const summaryText =
        draftText !== ""
          ? current.stage === "research_fanout"
            ? boundResearchReport(draftText, RESEARCH_REPORT_STORED_CHARS)
            : draftText
          : preservesReportEvidence
            ? evidencePreservingReportSummary(reportText, verdict.summary)
            : verdict.summary;
      const stored = handoffRepo.completeStageThread({
        threadId: input.threadId,
        status: "completed",
        verdict: verdict.status,
        mergeLane: verdict.mergeLane,
        summary: summaryText,
        blockers: verdict.blockers,
        waveTasks: verdict.waveTasks,
        ownerStop: ownerStopOfVerdict(verdict),
        error: null,
      });
      // The run has moved on without this answer.
      if (stored?.status !== "completed") return;
      if (current.stage === "merge_judge" && verdict.stopReason !== null) {
        handoffRepo.updatePipelineState({
          pipelineId: existing.pipelineId,
          humanStopReason: verdict.stopReason,
          ownerNeed: verdict.ownerNeed,
        });
      }
      if (deps.autonomyLedgerRepo !== undefined) {
        const frictionEntries = submitted === null
          ? extractHandoffFrictionEntries(input.lastAssistantText)
          : submitted.friction ?? [];
        if (frictionEntries.length > 0) {
          const owningPipeline = handoffRepo.getPipelineById(existing.pipelineId);
          if (owningPipeline !== null) {
            try {
              deps.autonomyLedgerRepo.recordFrictionEntries({
                projectId: owningPipeline.projectId,
                runId: owningPipeline.runId,
                stageKey: current.stageKey,
                entries: frictionEntries,
              });
            } catch (error) {
              logger.warn("frictionLog", "Failed to persist HANDOFF_FRICTION entries", {
                pipelineId: existing.pipelineId,
                error: normalizeError(error),
              });
            }
          }
        }
      }
      run.publishPipelineUpdated(existing.pipelineId);
      await run.putReviewedFilesBackAfter(current);
      await run.planAndExecute(existing.pipelineId, {
        type: "thread.idle",
        threadId: input.threadId,
        lastAssistantText: input.lastAssistantText,
        ...(submitted === null ? {} : { verdict }),
      });
      } finally {
        pendingLateResultThreadIds.delete(input.threadId);
      }
    });
  }

  async function handleThreadFailed(input: { threadId: string; error: string | null }): Promise<void> {
    const existing = handoffRepo.findStageThreadByThreadId(input.threadId);
    if (existing === null || existing.status !== "running") {
      return;
    }
    await run.enqueuePipelineOp(existing.pipelineId, async () => {
      const current = handoffRepo.findStageThreadByThreadId(input.threadId);
      if (current === null || current.status !== "running") {
        return;
      }
      if (pendingLateResultThreadIds.has(input.threadId)) {
        logger.info("handleThreadFailed", "Deferred failure handling because a late thread result is already queued", {
          pipelineId: existing.pipelineId,
          threadId: input.threadId,
        });
        return;
      }
      handoffRepo.completeStageThread({
        threadId: input.threadId,
        status: "failed",
        error: input.error,
      });
      run.publishPipelineUpdated(existing.pipelineId);
      await run.putReviewedFilesBackAfter(current);
      const pipeline = handoffRepo.getPipelineById(existing.pipelineId);
      const infrastructureKind = classifyInfrastructureInterruption(input.error);
      if (pipeline === null) {
        return;
      }
      const event: HandoffPlannerEvent = infrastructureKind === null
        ? {
            type: "thread.failed",
            threadId: input.threadId,
            error: input.error,
          }
        : {
            type: "thread.infrastructure_interrupted",
            threadId: input.threadId,
            error: input.error,
            kind: infrastructureKind,
            hostConnected: pipeline.status !== "paused" && await run.resolveHostConnected(pipeline, infrastructureKind),
            now: nowFn(),
          };
      const work = await run.planOwedWork(pipeline.pipelineId, event);
      if (work === null) return;
      if (pendingLateResultThreadIds.has(input.threadId)) {
        logger.info("handleThreadFailed", "Suppressed retry spawn because a late thread result arrived before the retry started", {
          pipelineId: existing.pipelineId,
          threadId: input.threadId,
        });
        return;
      }
      try {
        await run.executeActions(work.pipeline, work.actions);
      } catch (error) {
        if (infrastructureKind === null) {
          throw error;
        }
        await run.preserveInfrastructureWaitAfterStartFailure(work.pipeline, current, infrastructureKind, error);
      }
    });
  }

  async function handleThreadArchived(input: { threadId: string }): Promise<void> {
    const existing = handoffRepo.findStageThreadByThreadId(input.threadId);
    if (existing === null || existing.status !== "running") {
      return;
    }
    await run.enqueuePipelineOp(existing.pipelineId, async () => {
      const current = handoffRepo.findStageThreadByThreadId(input.threadId);
      if (current === null || current.status !== "running") {
        return;
      }
      handoffRepo.completeStageThread({
        threadId: input.threadId,
        status: "archived",
        error: "thread archived while running",
      });
      run.publishPipelineUpdated(existing.pipelineId);
      await run.putReviewedFilesBackAfter(current);
      await run.planAndExecute(existing.pipelineId, {
        type: "thread.archived",
        threadId: input.threadId,
      });
    });
  }

  async function handleParentThreadDeleted(input: { threadId: string }): Promise<{ cleanedPipelines: number }> {
    const candidates = handoffRepo
      .listPipelines({ limit: 200 })
      .filter(
        (p) =>
          p.parentThreadId === input.threadId &&
          (p.status === "running" || p.status === "paused" || p.status === "awaiting_human"),
      );
    let cleanedPipelines = 0;
    for (const pipeline of candidates) {
      await run.enqueuePipelineOp(pipeline.pipelineId, async () => {
        const latest = handoffRepo.getPipelineById(pipeline.pipelineId);
        if (latest === null || latest.status === "completed" || latest.status === "failed") {
          return;
        }
        handoffRepo.updatePipelineState({
          pipelineId: latest.pipelineId,
          stage: "failed",
          status: "failed",
          error: "Parent thread was deleted; pipeline stopped.",
        });
        run.publishPipelineUpdated(latest.pipelineId);
        if (deps.releaseRunWorkspace !== undefined) {
          try {
            await deps.releaseRunWorkspace(latest);
          } catch (error) {
            logger.warn("handleParentThreadDeleted", "Working copy was not removed after parent thread deletion", {
              pipelineId: latest.pipelineId,
              error: normalizeError(error),
            });
          }
        }
        cleanedPipelines += 1;
      });
    }
    return { cleanedPipelines };
  }

  return {
    submitStageResult,
    handleThreadIdle,
    handleThreadFailed,
    handleThreadArchived,
    handleParentThreadDeleted,
  };
}
